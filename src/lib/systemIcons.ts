/**
 * Pure resolution, account-isolated caching, and subscription lifecycle helpers
 * for shared custom system icons.
 *
 * Source precedence (evaluated independently for EACH icon key):
 *   1. Valid nonempty primary global value (`system_settings/icons`)
 *   2. Valid nonempty legacy global value (`locations/system_icons`)
 *   3. Valid nonempty character fallback value (`characters/{uid}.customSystemIcons`)
 *   4. Default emoji (omitted from resolved icon map)
 *
 * Guarantees:
 * - Zero automatic Firestore writes during initialization, auth changes,
 *   snapshots, cache reads, missing documents, or error recovery.
 * - No cross-account leakage of character-specific fallback icons via memory
 *   or `localStorage`.
 * - Preserves valid URL/path strings verbatim without rewriting case,
 *   special characters, encoded segments, or query strings.
 */

export const SYSTEM_ICONS_CACHE_KEY = 'mq_system_icons_cache';

export type IconSourceName = 'primary' | 'legacy' | 'character';
export type IconSourceStatus = 'loading' | 'loaded' | 'missing' | 'error';

export interface IconSourceState {
  status: IconSourceStatus;
  data: Record<string, string>;
}

export type IconSourcesMap = Record<IconSourceName, IconSourceState>;

export interface SystemIconsCacheEnvelope {
  v: 2;
  /** Strictly shared global icons (`primary` + `legacy`). Never contains character fallbacks. */
  global: Record<string, string>;
  /** Strictly UID-scoped character fallback icons. */
  byUid: Record<string, Record<string, string>>;
}

export interface IconStorageAdapter {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}

export interface SystemIconsSnapshot {
  exists: boolean;
  data?: unknown;
}

export interface SystemIconsManagerState {
  icons: Record<string, string>;
  isLoading: boolean;
  hasPermissionNotice: boolean;
}

export interface SystemIconsMutationResult {
  success: boolean;
  permissionNotice: boolean;
  partialFailure?: boolean;
}

export interface SystemIconsUnsubscribe {
  (): void;
}

export interface SystemIconsAuthUser {
  uid: string;
}

export interface SystemIconsManagerDeps {
  subscribePrimary: (
    onNext: (snapshot: SystemIconsSnapshot) => void,
    onError: (error?: unknown) => void
  ) => SystemIconsUnsubscribe;
  subscribeLegacy: (
    onNext: (snapshot: SystemIconsSnapshot) => void,
    onError: (error?: unknown) => void
  ) => SystemIconsUnsubscribe;
  subscribeCharacter: (
    uid: string,
    onNext: (snapshot: SystemIconsSnapshot) => void,
    onError: (error?: unknown) => void
  ) => SystemIconsUnsubscribe;
  subscribeAuth: (onChange: (user: SystemIconsAuthUser | null) => void) => SystemIconsUnsubscribe;
  getCurrentUser?: () => SystemIconsAuthUser | null;
  writePrimarySet: (mapping: Record<string, string>) => Promise<void>;
  writeLegacySet: (mapping: Record<string, string>) => Promise<void>;
  writeCharacterSet: (uid: string, mapping: Record<string, string>) => Promise<void>;
  writePrimaryDelete: (key: string) => Promise<void>;
  writeLegacyDelete: (key: string) => Promise<void>;
  writeCharacterDelete: (uid: string, key: string) => Promise<void>;
  storage?: IconStorageAdapter | null;
  onStateChange: (state: SystemIconsManagerState) => void;
}

export interface SystemIconsManager {
  start: () => void;
  stop: () => void;
  getState: () => SystemIconsManagerState;
  updateIcon: (key: string, url: string) => Promise<SystemIconsMutationResult>;
  resetIcon: (key: string) => Promise<SystemIconsMutationResult>;
  setMultipleIcons: (mapping: Record<string, string>) => Promise<void>;
}

/**
 * Validates an icon URL/path value without altering valid strings.
 * Rejects null, undefined, non-strings, empty strings, and whitespace-only strings.
 */
export function normalizeIconUrlValue(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (value.trim().length === 0) return null;
  return value;
}

/**
 * Extracts only valid nonempty string icon entries from an unknown record.
 * Invalid values are ignored so they never suppress valid lower-priority sources.
 */
export function sanitizeIconRecord(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const valid = normalizeIconUrlValue(value);
    if (valid !== null) {
      clean[key] = valid;
    }
  }
  return clean;
}

function emptyCacheEnvelope(): SystemIconsCacheEnvelope {
  return { v: 2, global: {}, byUid: {} };
}

/**
 * Reads the account-isolated v2 cache envelope from storage.
 * - Malformed JSON, non-objects, and unavailable storage return an empty envelope.
 * - Legacy unattributed flat v1 caches are discarded safely so personal icons from
 *   a previous account cannot leak into another account.
 */
export function readSystemIconsCache(
  storage: IconStorageAdapter | null | undefined
): SystemIconsCacheEnvelope {
  if (!storage) return emptyCacheEnvelope();
  try {
    const raw = storage.getItem(SYSTEM_ICONS_CACHE_KEY);
    if (!raw) return emptyCacheEnvelope();
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return emptyCacheEnvelope();
    }
    const obj = parsed as Record<string, unknown>;
    if (obj.v !== 2) {
      // Unattributed legacy flat cache cannot safely guarantee account isolation
      return emptyCacheEnvelope();
    }
    const global = sanitizeIconRecord(obj.global);
    const byUid: Record<string, Record<string, string>> = {};
    if (obj.byUid && typeof obj.byUid === 'object' && !Array.isArray(obj.byUid)) {
      for (const [uid, map] of Object.entries(obj.byUid as Record<string, unknown>)) {
        if (!uid) continue;
        const cleanMap = sanitizeIconRecord(map);
        if (Object.keys(cleanMap).length > 0) {
          byUid[uid] = cleanMap;
        }
      }
    }
    return { v: 2, global, byUid };
  } catch {
    return emptyCacheEnvelope();
  }
}

export function writeSystemIconsCache(
  storage: IconStorageAdapter | null | undefined,
  envelope: SystemIconsCacheEnvelope
): void {
  if (!storage) return;
  try {
    storage.setItem(SYSTEM_ICONS_CACHE_KEY, JSON.stringify(envelope));
  } catch {
    // Ignore storage quota or privacy-mode unavailability
  }
}

/**
 * Resolves shared global icons only (`primary` > `legacy`).
 * Never includes character-specific fallback values.
 */
export function resolveGlobalOnlyIcons(sources: Pick<IconSourcesMap, 'primary' | 'legacy'>): Record<string, string> {
  const merged: Record<string, string> = {};
  const primary = sanitizeIconRecord(sources.primary.data);
  const legacy = sanitizeIconRecord(sources.legacy.data);
  const keys = new Set([...Object.keys(legacy), ...Object.keys(primary)]);
  for (const key of keys) {
    if (key in primary) {
      merged[key] = primary[key];
    } else if (key in legacy) {
      merged[key] = legacy[key];
    }
  }
  return merged;
}

/**
 * Resolves icon URLs independently per key with strict precedence:
 *   1. Valid nonempty `primary` value
 *   2. Valid nonempty `legacy` value
 *   3. Valid nonempty `character` value
 *   4. Omitted (consumer uses default emoji)
 */
export function resolveSystemIcons(sources: IconSourcesMap): Record<string, string> {
  const merged: Record<string, string> = {};
  const primary = sanitizeIconRecord(sources.primary.data);
  const legacy = sanitizeIconRecord(sources.legacy.data);
  const character = sanitizeIconRecord(sources.character.data);
  const keys = new Set([
    ...Object.keys(character),
    ...Object.keys(legacy),
    ...Object.keys(primary),
  ]);
  for (const key of keys) {
    if (key in primary) {
      merged[key] = primary[key];
    } else if (key in legacy) {
      merged[key] = legacy[key];
    } else if (key in character) {
      merged[key] = character[key];
    }
  }
  return merged;
}

/**
 * Computes effective icons combining live sources with strictly scoped provisional cache.
 * - `cache.global` is consulted only while an applicable global source is still `loading`,
 *   or when all applicable global sources errored. Once live cloud sources resolve, stale
 *   cached global icons are dropped.
 * - `cache.byUid[activeUid]` is consulted only for the matching authenticated UID while
 *   that user's character source is still `loading`. Never leaks across accounts.
 */
export function resolveEffectiveSystemIcons(
  sources: IconSourcesMap,
  cache: SystemIconsCacheEnvelope,
  activeUid: string | null
): Record<string, string> {
  const primary = sanitizeIconRecord(sources.primary.data);
  const legacy = sanitizeIconRecord(sources.legacy.data);
  const character = sanitizeIconRecord(sources.character.data);

  const anyGlobalLoading =
    sources.primary.status === 'loading' ||
    (activeUid !== null && sources.legacy.status === 'loading');

  const allGlobalErrored =
    activeUid !== null
      ? sources.primary.status === 'error' && sources.legacy.status === 'error'
      : sources.primary.status === 'error';

  const useGlobalCache = anyGlobalLoading || allGlobalErrored;
  const globalCache = useGlobalCache ? sanitizeIconRecord(cache.global) : {};

  const useCharCache = activeUid !== null && sources.character.status === 'loading';
  const charCache = useCharCache && cache.byUid[activeUid]
    ? sanitizeIconRecord(cache.byUid[activeUid])
    : {};

  const keys = new Set([
    ...Object.keys(charCache),
    ...Object.keys(character),
    ...Object.keys(globalCache),
    ...Object.keys(legacy),
    ...Object.keys(primary),
  ]);

  const merged: Record<string, string> = {};
  for (const key of keys) {
    if (key in primary) {
      merged[key] = primary[key];
    } else if (key in legacy) {
      merged[key] = legacy[key];
    } else if (key in globalCache) {
      merged[key] = globalCache[key];
    } else if (key in character) {
      merged[key] = character[key];
    } else if (key in charCache) {
      merged[key] = charCache[key];
    }
  }
  return merged;
}

function mapsEqual(a: Record<string, string>, b: Record<string, string>): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

function createInitialSources(): IconSourcesMap {
  return {
    primary: { status: 'loading', data: {} },
    legacy: { status: 'missing', data: {} },
    character: { status: 'missing', data: {} },
  };
}

function extractCharacterCustomIcons(data: unknown): Record<string, string> {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
  return sanitizeIconRecord((data as Record<string, unknown>).customSystemIcons);
}

/**
 * Headless manager coordinating independent Firestore icon subscriptions,
 * auth/account lifecycle, stale-callback rejection, account-isolated caching,
 * and explicit GM write/reset operations.
 */
export function createSystemIconsManager(deps: SystemIconsManagerDeps): SystemIconsManager {
  let cache: SystemIconsCacheEnvelope = readSystemIconsCache(deps.storage);
  let sources: IconSourcesMap = createInitialSources();
  let activeUid: string | null = null;
  let authResolved = false;
  let hasPermissionNotice = false;
  let started = false;
  let isActive = false;
  let mountGeneration = 0;
  let authGeneration = 0;

  let primaryUnsub: SystemIconsUnsubscribe | null = null;
  let legacyUnsub: SystemIconsUnsubscribe | null = null;
  let charUnsub: SystemIconsUnsubscribe | null = null;
  let authUnsub: SystemIconsUnsubscribe | null = null;

  // Tracks explicitly reset (source, key -> old value) so late pre-reset snapshots
  // cannot resurrect an icon the GM just deleted.
  const resetTombstones: Record<IconSourceName, Map<string, string>> = {
    primary: new Map(),
    legacy: new Map(),
    character: new Map(),
  };

  let state: SystemIconsManagerState = {
    icons: resolveEffectiveSystemIcons(sources, cache, activeUid),
    isLoading: true,
    hasPermissionNotice: false,
  };

  const computeIsLoading = (): boolean => {
    if (sources.primary.status === 'loading') return true;
    if (!authResolved) return false;
    if (activeUid !== null && sources.legacy.status === 'loading') return true;
    return false;
  };

  const persistCacheIfAuthoritative = () => {
    let dirty = false;

    const anyGlobalLoading =
      sources.primary.status === 'loading' ||
      (activeUid !== null && sources.legacy.status === 'loading');
    const allGlobalErrored =
      activeUid !== null
        ? sources.primary.status === 'error' && sources.legacy.status === 'error'
        : sources.primary.status === 'error';

    if (!anyGlobalLoading && !allGlobalErrored) {
      const nextGlobal = resolveGlobalOnlyIcons(sources);
      if (!mapsEqual(cache.global, nextGlobal)) {
        cache = { ...cache, global: nextGlobal };
        dirty = true;
      }
    }

    if (
      activeUid !== null &&
      (sources.character.status === 'loaded' || sources.character.status === 'missing')
    ) {
      const nextChar = sanitizeIconRecord(sources.character.data);
      const prevChar = cache.byUid[activeUid] || {};
      if (!mapsEqual(prevChar, nextChar)) {
        const nextByUid = { ...cache.byUid };
        if (Object.keys(nextChar).length > 0) {
          nextByUid[activeUid] = nextChar;
        } else {
          delete nextByUid[activeUid];
        }
        cache = { ...cache, byUid: nextByUid };
        dirty = true;
      }
    }

    if (dirty) {
      writeSystemIconsCache(deps.storage, cache);
    }
  };

  const emit = () => {
    const nextIcons = resolveEffectiveSystemIcons(sources, cache, activeUid);
    const nextLoading = computeIsLoading();
    const iconsUnchanged = mapsEqual(state.icons, nextIcons);
    if (
      iconsUnchanged &&
      state.isLoading === nextLoading &&
      state.hasPermissionNotice === hasPermissionNotice
    ) {
      return;
    }
    state = {
      icons: iconsUnchanged ? state.icons : nextIcons,
      isLoading: nextLoading,
      hasPermissionNotice,
    };
    deps.onStateChange(state);
  };

  const filterTombstones = (
    sourceName: IconSourceName,
    incoming: Record<string, string>
  ): Record<string, string> => {
    const tombstones = resetTombstones[sourceName];
    if (tombstones.size === 0) return incoming;
    const filtered = { ...incoming };
    for (const [key, oldVal] of tombstones.entries()) {
      if (filtered[key] === oldVal) {
        // Stale pre-reset snapshot still carrying deleted value; ignore for this key
        delete filtered[key];
      } else {
        // Server confirmed deletion or stored a genuinely new value; clear tombstone
        tombstones.delete(key);
      }
    }
    return filtered;
  };

  const cleanupUserListeners = () => {
    if (legacyUnsub) {
      legacyUnsub();
      legacyUnsub = null;
    }
    if (charUnsub) {
      charUnsub();
      charUnsub = null;
    }
  };

  const handleAuthChange = (user: SystemIconsAuthUser | null, myMountGen: number) => {
    if (!isActive || myMountGen !== mountGeneration) return;
    authResolved = true;
    const nextUid = user?.uid ?? null;

    if (nextUid === activeUid) {
      if (nextUid !== null && legacyUnsub && charUnsub) {
        emit();
        return;
      }
      if (nextUid === null) {
        cleanupUserListeners();
        sources.legacy = { status: 'missing', data: {} };
        sources.character = { status: 'missing', data: {} };
        resetTombstones.legacy.clear();
        resetTombstones.character.clear();
        emit();
        return;
      }
    }

    // Account switched, logged out, or first authenticated session: invalidate stale callbacks
    authGeneration += 1;
    const myAuthGen = authGeneration;
    cleanupUserListeners();
    activeUid = nextUid;
    resetTombstones.character.clear();

    if (!nextUid) {
      resetTombstones.legacy.clear();
      sources.legacy = { status: 'missing', data: {} };
      sources.character = { status: 'missing', data: {} };
      persistCacheIfAuthoritative();
      emit();
      return;
    }

    // Start fresh for the newly authenticated user without leaking prior user's character icons
    sources.legacy = { status: 'loading', data: {} };
    sources.character = { status: 'loading', data: {} };
    emit();

    // Legacy global listener MUST start for every authenticated session,
    // completely independent of whether `primary` succeeded, missed, or errored.
    legacyUnsub = deps.subscribeLegacy(
      (snap) => {
        if (!isActive || myMountGen !== mountGeneration || myAuthGen !== authGeneration || activeUid !== nextUid) {
          return;
        }
        if (snap.exists) {
          const clean = filterTombstones('legacy', sanitizeIconRecord(snap.data));
          sources.legacy = { status: 'loaded', data: clean };
        } else {
          filterTombstones('legacy', {});
          sources.legacy = { status: 'missing', data: {} };
        }
        persistCacheIfAuthoritative();
        emit();
      },
      () => {
        if (!isActive || myMountGen !== mountGeneration || myAuthGen !== authGeneration || activeUid !== nextUid) {
          return;
        }
        sources.legacy = { status: 'error', data: {} };
        persistCacheIfAuthoritative();
        emit();
      }
    );

    // Character-specific fallback listener scoped strictly to the authenticated user
    charUnsub = deps.subscribeCharacter(
      nextUid,
      (snap) => {
        if (!isActive || myMountGen !== mountGeneration || myAuthGen !== authGeneration || activeUid !== nextUid) {
          return;
        }
        if (snap.exists) {
          const clean = filterTombstones('character', extractCharacterCustomIcons(snap.data));
          sources.character = { status: 'loaded', data: clean };
        } else {
          filterTombstones('character', {});
          sources.character = { status: 'missing', data: {} };
        }
        persistCacheIfAuthoritative();
        emit();
      },
      () => {
        if (!isActive || myMountGen !== mountGeneration || myAuthGen !== authGeneration || activeUid !== nextUid) {
          return;
        }
        sources.character = { status: 'error', data: {} };
        persistCacheIfAuthoritative();
        emit();
      }
    );
  };

  const start = () => {
    if (started) return;
    started = true;
    isActive = true;
    mountGeneration += 1;
    const myMountGen = mountGeneration;

    cache = readSystemIconsCache(deps.storage);
    sources = createInitialSources();
    activeUid = null;
    authResolved = false;

    emit();

    // Primary listener runs independently of authentication and legacy source.
    primaryUnsub = deps.subscribePrimary(
      (snap) => {
        if (!isActive || myMountGen !== mountGeneration) return;
        if (snap.exists) {
          const clean = filterTombstones('primary', sanitizeIconRecord(snap.data));
          sources.primary = { status: 'loaded', data: clean };
        } else {
          filterTombstones('primary', {});
          sources.primary = { status: 'missing', data: {} };
        }
        persistCacheIfAuthoritative();
        emit();
      },
      () => {
        if (!isActive || myMountGen !== mountGeneration) return;
        sources.primary = { status: 'error', data: {} };
        persistCacheIfAuthoritative();
        emit();
      }
    );

    authUnsub = deps.subscribeAuth((user) => {
      handleAuthChange(user, myMountGen);
    });
  };

  const stop = () => {
    isActive = false;
    started = false;
    mountGeneration += 1;
    authGeneration += 1;
    if (primaryUnsub) {
      primaryUnsub();
      primaryUnsub = null;
    }
    cleanupUserListeners();
    if (authUnsub) {
      authUnsub();
      authUnsub = null;
    }
    activeUid = null;
  };

  const updateIcon = async (key: string, url: string): Promise<SystemIconsMutationResult> => {
    const validUrl = normalizeIconUrlValue(url);
    if (!key || validUrl === null) {
      return { success: false, permissionNotice: false };
    }

    let legacyWritten = false;
    let primaryWritten = false;
    let charWritten = false;

    // 1. Legacy global document (`locations/system_icons`)
    try {
      await deps.writeLegacySet({ [key]: validUrl });
      legacyWritten = true;
      resetTombstones.legacy.delete(key);
      sources.legacy = {
        status: sources.legacy.status === 'loading' ? 'loaded' : sources.legacy.status,
        data: { ...sources.legacy.data, [key]: validUrl },
      };
    } catch {
      // Continue trying primary target
    }

    // 2. Primary global document (`system_settings/icons`)
    try {
      await deps.writePrimarySet({ [key]: validUrl });
      primaryWritten = true;
      resetTombstones.primary.delete(key);
      sources.primary = {
        status: sources.primary.status === 'loading' ? 'loaded' : sources.primary.status,
        data: { ...sources.primary.data, [key]: validUrl },
      };
    } catch {
      // Handled below
    }

    // 3. Character fallback for current user (if signed in)
    const currentUser = deps.getCurrentUser ? deps.getCurrentUser() : activeUid ? { uid: activeUid } : null;
    if (currentUser?.uid) {
      try {
        await deps.writeCharacterSet(currentUser.uid, { [key]: validUrl });
        charWritten = true;
        if (activeUid === currentUser.uid) {
          resetTombstones.character.delete(key);
          sources.character = {
            status: sources.character.status === 'loading' ? 'loaded' : sources.character.status,
            data: { ...sources.character.data, [key]: validUrl },
          };
        }
      } catch {
        // Handled below
      }
    }

    const globalWritten = legacyWritten || primaryWritten;
    const anyWritten = globalWritten || charWritten;
    const primaryConflicts =
      !primaryWritten && key in sources.primary.data && sources.primary.data[key] !== validUrl;
    const partialFailure = anyWritten && (!legacyWritten || !primaryWritten);
    const permissionNotice = !globalWritten || primaryConflicts;
    hasPermissionNotice = permissionNotice;

    // Update cache strictly according to which targets actually persisted
    if (globalWritten && !primaryConflicts) {
      const nextGlobal = { ...cache.global, [key]: validUrl };
      cache = { ...cache, global: nextGlobal };
      writeSystemIconsCache(deps.storage, cache);
    }
    if (charWritten && currentUser?.uid) {
      const nextByUid = {
        ...cache.byUid,
        [currentUser.uid]: { ...(cache.byUid[currentUser.uid] || {}), [key]: validUrl },
      };
      cache = { ...cache, byUid: nextByUid };
      writeSystemIconsCache(deps.storage, cache);
    }

    if (anyWritten) {
      emit();
    } else if (state.hasPermissionNotice !== hasPermissionNotice) {
      emit();
    }

    return {
      success: anyWritten && !primaryConflicts,
      permissionNotice,
      ...(partialFailure ? { partialFailure: true } : {}),
    };
  };

  const resetIcon = async (key: string): Promise<SystemIconsMutationResult> => {
    if (!key) {
      return { success: false, permissionNotice: false };
    }

    const prevPrimaryVal = sources.primary.data[key];
    const prevLegacyVal = sources.legacy.data[key];
    const prevCharVal = sources.character.data[key];

    let legacyDeleted = false;
    let primaryDeleted = false;
    let charDeleted = false;

    // 1. Legacy global document
    try {
      await deps.writeLegacyDelete(key);
      legacyDeleted = true;
      if (prevLegacyVal) {
        resetTombstones.legacy.set(key, prevLegacyVal);
      }
      if (key in sources.legacy.data) {
        const nextLegacy = { ...sources.legacy.data };
        delete nextLegacy[key];
        sources.legacy = { ...sources.legacy, data: nextLegacy };
      }
    } catch {
      // Continue trying primary target
    }

    // 2. Primary global document
    try {
      await deps.writePrimaryDelete(key);
      primaryDeleted = true;
      if (prevPrimaryVal) {
        resetTombstones.primary.set(key, prevPrimaryVal);
      }
      if (key in sources.primary.data) {
        const nextPrimary = { ...sources.primary.data };
        delete nextPrimary[key];
        sources.primary = { ...sources.primary, data: nextPrimary };
      }
    } catch {
      // Handled below
    }

    // 3. Character fallback document
    const currentUser = deps.getCurrentUser ? deps.getCurrentUser() : activeUid ? { uid: activeUid } : null;
    if (currentUser?.uid) {
      try {
        await deps.writeCharacterDelete(currentUser.uid, key);
        charDeleted = true;
        if (activeUid === currentUser.uid) {
          if (prevCharVal) {
            resetTombstones.character.set(key, prevCharVal);
          }
          if (key in sources.character.data) {
            const nextChar = { ...sources.character.data };
            delete nextChar[key];
            sources.character = { ...sources.character, data: nextChar };
          }
        }
      } catch {
        // Handled below
      }
    }

    const globalDeleted = legacyDeleted || primaryDeleted;
    const anyDeleted = globalDeleted || charDeleted;
    const primaryStillHoldsKey = !primaryDeleted && key in sources.primary.data;
    const legacyStillHoldsKey = !legacyDeleted && key in sources.legacy.data;
    const charStillHoldsKey = !charDeleted && key in sources.character.data;
    const stillActiveAnywhere = primaryStillHoldsKey || legacyStillHoldsKey || charStillHoldsKey;
    const partialFailure = anyDeleted && (!legacyDeleted || !primaryDeleted);
    const permissionNotice = !globalDeleted || primaryStillHoldsKey;
    hasPermissionNotice = permissionNotice;

    // Purge deleted key from cache so it cannot reappear from stale localStorage
    if (globalDeleted && !primaryStillHoldsKey && !legacyStillHoldsKey && key in cache.global) {
      const nextGlobal = { ...cache.global };
      delete nextGlobal[key];
      cache = { ...cache, global: nextGlobal };
      writeSystemIconsCache(deps.storage, cache);
    }
    if (charDeleted && currentUser?.uid && cache.byUid[currentUser.uid] && key in cache.byUid[currentUser.uid]) {
      const nextUserMap = { ...cache.byUid[currentUser.uid] };
      delete nextUserMap[key];
      const nextByUid = { ...cache.byUid };
      if (Object.keys(nextUserMap).length > 0) {
        nextByUid[currentUser.uid] = nextUserMap;
      } else {
        delete nextByUid[currentUser.uid];
      }
      cache = { ...cache, byUid: nextByUid };
      writeSystemIconsCache(deps.storage, cache);
    }

    if (anyDeleted || state.hasPermissionNotice !== hasPermissionNotice) {
      emit();
    }

    return {
      success: anyDeleted && !stillActiveAnywhere,
      permissionNotice,
      ...(partialFailure ? { partialFailure: true } : {}),
    };
  };

  const setMultipleIcons = async (mapping: Record<string, string>): Promise<void> => {
    const clean = sanitizeIconRecord(mapping);
    if (Object.keys(clean).length === 0) return;

    try {
      await deps.writePrimarySet(clean);
      for (const key of Object.keys(clean)) {
        resetTombstones.primary.delete(key);
      }
      sources.primary = {
        status: sources.primary.status === 'loading' ? 'loaded' : sources.primary.status,
        data: { ...sources.primary.data, ...clean },
      };
      cache = { ...cache, global: { ...cache.global, ...clean } };
      writeSystemIconsCache(deps.storage, cache);
      hasPermissionNotice = false;
      emit();
    } catch {
      // Do not claim cloud success or overwrite shared cache when write fails
      hasPermissionNotice = true;
      emit();
    }
  };

  return {
    start,
    stop,
    getState: () => state,
    updateIcon,
    resetIcon,
    setMultipleIcons,
  };
}
