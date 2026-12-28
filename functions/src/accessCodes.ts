export type AccessCodeDestinationType = 'location' | 'subArea';

export const GM_EMAILS = ['oliveru1996@gmail.com'];

export const ACCESS_CODE_MIN_LENGTH = 4;
export const ACCESS_CODE_MAX_LENGTH = 40;
export const ACCESS_CODE_PATTERN = /^[A-Z0-9][A-Z0-9 _-]*[A-Z0-9]$/;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;

export function isAuthorizedGMEmail(email?: string | null): boolean {
  if (!email || typeof email !== 'string') return false;
  return GM_EMAILS.includes(email.trim().toLowerCase());
}

export function normalizeAccessCode(raw: string): string {
  return raw.trim().toUpperCase();
}

export type AccessCodeValidationResult =
  | { valid: true; displayCode: string; normalizedCode: string }
  | { valid: false; reason: 'empty' | 'control_chars' | 'too_short' | 'too_long' | 'invalid_format' };

export function validateAccessCodeInput(raw: unknown): AccessCodeValidationResult {
  if (typeof raw !== 'string') {
    return { valid: false, reason: 'empty' };
  }
  if (CONTROL_CHAR_PATTERN.test(raw)) {
    return { valid: false, reason: 'control_chars' };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { valid: false, reason: 'empty' };
  }
  if (trimmed.length < ACCESS_CODE_MIN_LENGTH) {
    return { valid: false, reason: 'too_short' };
  }
  if (trimmed.length > ACCESS_CODE_MAX_LENGTH) {
    return { valid: false, reason: 'too_long' };
  }
  const normalizedCode = normalizeAccessCode(trimmed);
  if (!ACCESS_CODE_PATTERN.test(normalizedCode)) {
    return { valid: false, reason: 'invalid_format' };
  }
  return { valid: true, displayCode: normalizedCode, normalizedCode };
}

/**
 * Minimal Firestore-like store abstraction so all server-side access-code
 * transactions can be exercised identically in unit/integration tests and
 * inside Firebase Admin Cloud Functions.
 */
export interface DocSnapLike {
  exists: boolean;
  id: string;
  data(): Record<string, unknown> | undefined;
}

export interface DocRefLike {
  id: string;
  path: string;
}

export interface TransactionLike {
  get(ref: DocRefLike): Promise<DocSnapLike>;
  set(ref: DocRefLike, data: Record<string, unknown>): void;
  update(ref: DocRefLike, data: Record<string, unknown>): void;
  delete(ref: DocRefLike): void;
}

export interface AccessCodeStoreAdapter {
  doc(path: string): DocRefLike;
  createDocRef(collectionPath: string): DocRefLike;
  getDoc(ref: DocRefLike): Promise<DocSnapLike>;
  listCollection(collectionPath: string): Promise<DocSnapLike[]>;
  deleteCollectionDocs(collectionPath: string): Promise<number>;
  deleteMatchingDocs?(
    collectionPath: string,
    predicate: (docSnap: DocSnapLike) => boolean
  ): Promise<number>;
  /**
   * Conditional batch delete that MUST re-verify `predicate` (or document updateTime precondition)
   * so a document replaced with a newer runId between query and delete is NEVER removed.
   */
  deleteMatchingDocsSafely?(
    collectionPath: string,
    predicate: (docSnap: DocSnapLike) => boolean
  ): Promise<number>;
  deleteDoc?(ref: DocRefLike): Promise<void>;
  runTransaction<T>(fn: (tx: TransactionLike) => Promise<T>): Promise<T>;
  serverTimestamp(): unknown;
  increment(value: number): unknown;
}

export function normalizeRunId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function buildGrantDocId(codeId: string, runId: string | null): string {
  return runId ? `${codeId}__${runId}` : codeId;
}

export interface CreateAccessCodeCoreParams {
  store: AccessCodeStoreAdapter;
  actorUid: string;
  rawCode: unknown;
  destinationType: unknown;
  locationId: unknown;
  subAreaId?: unknown;
  active?: unknown;
}

export type CreateAccessCodeCoreResult =
  | {
      ok: true;
      code: {
        id: string;
        code: string;
        normalizedCode: string;
        destinationType: AccessCodeDestinationType;
        locationId: string;
        subAreaId: string | null;
        active: boolean;
        redemptionCount: number;
        destinationName: string;
        locationName: string;
        missingDestination: boolean;
      };
    }
  | {
      ok: false;
      httpStatus: number;
      errorCode:
        | 'invalid_code'
        | 'invalid_destination_type'
        | 'missing_location'
        | 'missing_sub_area'
        | 'sub_area_mismatch'
        | 'duplicate_code';
      message: string;
    };

export async function createAccessCodeCore(
  params: CreateAccessCodeCoreParams
): Promise<CreateAccessCodeCoreResult> {
  const { store, actorUid } = params;
  const validated = validateAccessCodeInput(params.rawCode);
  if (!validated.valid) {
    return {
      ok: false,
      httpStatus: 400,
      errorCode: 'invalid_code',
      message: 'Please enter a valid access code (4-40 letters, numbers, hyphens, underscores, or spaces).',
    };
  }

  if (params.destinationType !== 'location' && params.destinationType !== 'subArea') {
    return {
      ok: false,
      httpStatus: 400,
      errorCode: 'invalid_destination_type',
      message: 'Destination type must be location or subArea.',
    };
  }
  const destinationType: AccessCodeDestinationType = params.destinationType;

  const locationId = typeof params.locationId === 'string' ? params.locationId.trim() : '';
  if (!locationId) {
    return {
      ok: false,
      httpStatus: 400,
      errorCode: 'missing_location',
      message: 'Please select a valid location.',
    };
  }

  const subAreaId =
    destinationType === 'subArea'
      ? typeof params.subAreaId === 'string'
        ? params.subAreaId.trim()
        : ''
      : null;

  if (destinationType === 'subArea' && !subAreaId) {
    return {
      ok: false,
      httpStatus: 400,
      errorCode: 'missing_sub_area',
      message: 'Please select a valid sub-area.',
    };
  }

  const active = params.active !== false;
  const codeRef = store.createDocRef('accessCodes');
  const keyRef = store.doc(`accessCodeKeys/${validated.normalizedCode}`);
  const locRef = store.doc(`locations/${locationId}`);
  const subRef =
    destinationType === 'subArea' && subAreaId
      ? store.doc(`subAreas/${subAreaId}`)
      : null;

  return store.runTransaction(async (tx) => {
    const existingKey = await tx.get(keyRef);
    if (existingKey.exists) {
      return {
        ok: false,
        httpStatus: 409,
        errorCode: 'duplicate_code',
        message: 'An access code with this value already exists.',
      } as const;
    }

    const locSnap = await tx.get(locRef);
    if (!locSnap.exists) {
      return {
        ok: false,
        httpStatus: 400,
        errorCode: 'missing_location',
        message: 'The selected location does not exist.',
      } as const;
    }
    const locData = locSnap.data() || {};
    const locationName =
      typeof locData.name === 'string' && locData.name.trim() ? locData.name.trim() : locationId;

    let destinationName = locationName;
    if (subRef && subAreaId) {
      const subSnap = await tx.get(subRef);
      if (!subSnap.exists) {
        return {
          ok: false,
          httpStatus: 400,
          errorCode: 'missing_sub_area',
          message: 'The selected sub-area does not exist.',
        } as const;
      }
      const subData = subSnap.data() || {};
      if (subData.locationId !== locationId) {
        return {
          ok: false,
          httpStatus: 400,
          errorCode: 'sub_area_mismatch',
          message: 'The selected sub-area does not belong to the chosen location.',
        } as const;
      }
      destinationName =
        typeof subData.name === 'string' && subData.name.trim() ? subData.name.trim() : subAreaId;
    }

    const now = store.serverTimestamp();
    tx.set(keyRef, {
      codeId: codeRef.id,
      createdAt: now,
    });
    tx.set(codeRef, {
      code: validated.displayCode,
      normalizedCode: validated.normalizedCode,
      destinationType,
      locationId,
      subAreaId,
      active,
      redemptionCount: 0,
      createdAt: now,
      updatedAt: now,
      createdByUid: actorUid,
    });

    return {
      ok: true,
      code: {
        id: codeRef.id,
        code: validated.displayCode,
        normalizedCode: validated.normalizedCode,
        destinationType,
        locationId,
        subAreaId,
        active,
        redemptionCount: 0,
        destinationName,
        locationName,
        missingDestination: false,
      },
    } as const;
  });
}

export async function setAccessCodeStatusCore(params: {
  store: AccessCodeStoreAdapter;
  codeId: unknown;
  active: unknown;
}): Promise<{ ok: true; active: boolean } | { ok: false; httpStatus: number; message: string }> {
  const codeId = typeof params.codeId === 'string' ? params.codeId.trim() : '';
  if (!codeId || typeof params.active !== 'boolean') {
    return { ok: false, httpStatus: 400, message: 'Invalid codeId or active status.' };
  }
  const codeRef = params.store.doc(`accessCodes/${codeId}`);
  const active = params.active;

  return params.store.runTransaction(async (tx) => {
    const snap = await tx.get(codeRef);
    if (!snap.exists) {
      return { ok: false, httpStatus: 404, message: 'Access code not found.' } as const;
    }
    tx.update(codeRef, {
      active,
      updatedAt: params.store.serverTimestamp(),
    });
    return { ok: true, active } as const;
  });
}

export async function deleteAccessCodeCore(params: {
  store: AccessCodeStoreAdapter;
  codeId: unknown;
}): Promise<{ ok: true } | { ok: false; httpStatus: number; message: string }> {
  const codeId = typeof params.codeId === 'string' ? params.codeId.trim() : '';
  if (!codeId) {
    return { ok: false, httpStatus: 400, message: 'Invalid codeId.' };
  }
  const codeRef = params.store.doc(`accessCodes/${codeId}`);

  return params.store.runTransaction(async (tx) => {
    const snap = await tx.get(codeRef);
    if (!snap.exists) {
      return { ok: false, httpStatus: 404, message: 'Access code not found.' } as const;
    }
    const normalizedCode = snap.data()?.normalizedCode;
    if (typeof normalizedCode === 'string' && normalizedCode.trim()) {
      const keyRef = params.store.doc(`accessCodeKeys/${normalizedCode}`);
      const keySnap = await tx.get(keyRef);
      if (keySnap.exists && keySnap.data()?.codeId === codeId) {
        tx.delete(keyRef);
      }
    }
    tx.delete(codeRef);
    return { ok: true } as const;
  });
}

export interface CatalogLocationSummary {
  id: string;
  name: string;
  order: number;
}

export interface CatalogSubAreaSummary {
  id: string;
  locationId: string;
  name: string;
  order: number;
}

export async function listAccessCodesWithCatalogCore(store: AccessCodeStoreAdapter) {
  const [codeDocs, locDocs, subDocs] = await Promise.all([
    store.listCollection('accessCodes'),
    store.listCollection('locations'),
    store.listCollection('subAreas'),
  ]);

  const locMap = new Map<string, Record<string, unknown>>();
  const locations: CatalogLocationSummary[] = [];
  for (const d of locDocs) {
    const data = d.data() || {};
    locMap.set(d.id, data);
    const hasName = typeof data.name === 'string' && data.name.trim().length > 0;
    const hasOrder = typeof data.order === 'number' && Number.isFinite(data.order);
    if (hasName && hasOrder) {
      locations.push({
        id: d.id,
        name: (data.name as string).trim(),
        order: data.order as number,
      });
    }
  }
  locations.sort((a, b) => a.order - b.order);

  const subMap = new Map<string, Record<string, unknown>>();
  const subAreas: CatalogSubAreaSummary[] = [];
  for (const d of subDocs) {
    const data = d.data() || {};
    subMap.set(d.id, data);
    const locId = typeof data.locationId === 'string' ? data.locationId : '';
    if (locId) {
      subAreas.push({
        id: d.id,
        locationId: locId,
        name: typeof data.name === 'string' && data.name.trim() ? data.name.trim() : d.id,
        order: typeof data.order === 'number' && Number.isFinite(data.order) ? data.order : 0,
      });
    }
  }
  subAreas.sort((a, b) => {
    if (a.locationId !== b.locationId) return a.locationId.localeCompare(b.locationId);
    return a.order - b.order;
  });

  const codes = codeDocs.map((d) => {
    const data = d.data() || {};
    const destinationType = data.destinationType === 'subArea' ? 'subArea' : 'location';
    const locationId = typeof data.locationId === 'string' ? data.locationId : '';
    const subAreaId = typeof data.subAreaId === 'string' ? data.subAreaId : null;
    const loc = locMap.get(locationId);
    const sub = subAreaId ? subMap.get(subAreaId) : undefined;
    const missingDestination =
      destinationType === 'subArea'
        ? !loc || !sub || sub.locationId !== locationId
        : !loc;

    const locationName =
      loc && typeof loc.name === 'string' && loc.name.trim()
        ? loc.name.trim()
        : locationId || 'Unknown location';

    const destinationName =
      destinationType === 'subArea'
        ? sub && typeof sub.name === 'string' && sub.name.trim()
          ? sub.name.trim()
          : subAreaId || 'Unknown sub-area'
        : locationName;

    return {
      id: d.id,
      code: typeof data.code === 'string' ? data.code : '',
      normalizedCode: typeof data.normalizedCode === 'string' ? data.normalizedCode : '',
      destinationType,
      locationId,
      subAreaId,
      active: data.active === true,
      redemptionCount:
        typeof data.redemptionCount === 'number' && Number.isFinite(data.redemptionCount)
          ? data.redemptionCount
          : 0,
      createdAt: data.createdAt ?? null,
      updatedAt: data.updatedAt ?? null,
      createdByUid: typeof data.createdByUid === 'string' ? data.createdByUid : undefined,
      locationName,
      destinationName,
      missingDestination,
    };
  });

  return { codes, locations, subAreas };
}

export async function listAccessCodesCore(store: AccessCodeStoreAdapter) {
  const { codes } = await listAccessCodesWithCatalogCore(store);
  return codes;
}

export interface RedeemAccessCodeCoreResult {
  status:
    | 'redeemed'
    | 'already-redeemed'
    | 'invalid'
    | 'destination-unavailable'
    | 'missing-character'
    | 'stale-run';
  grant?: {
    codeId: string;
    destinationType: AccessCodeDestinationType;
    locationId: string;
    subAreaId: string | null;
    grantedAt?: unknown;
    runId?: string | null;
  };
  destinationType?: AccessCodeDestinationType;
  destinationName?: string;
  locationName?: string;
}

/**
 * Atomically redeems an explicit GM-created Access Code inside a single transaction:
 * - O(1) lookup via accessCodeKeys/{normalizedCode} -> accessCodes/{codeId}.
 * - Scopes grants to the character's server-managed `runId` so New Game resets never
 *   leak or inherit old grants, and active codes can be redeemed cleanly in a new run.
 * - Rejects stale redemptions if `expectedRunId` no longer matches the live character.
 * - Never writes storyFlags, pendingProgressionFlags, XP, gold, skills, items, or wins.
 */
export async function redeemAccessCodeCore(params: {
  store: AccessCodeStoreAdapter;
  uid: string;
  rawCode: unknown;
  expectedRunId?: unknown;
}): Promise<RedeemAccessCodeCoreResult> {
  const { store, uid } = params;
  const validated = validateAccessCodeInput(params.rawCode);
  if (!validated.valid) {
    return { status: 'invalid' };
  }

  const hasExpectedRunId = params.expectedRunId !== undefined;
  const expectedRunId = hasExpectedRunId ? normalizeRunId(params.expectedRunId) : undefined;

  const keyRef = store.doc(`accessCodeKeys/${validated.normalizedCode}`);
  const characterRef = store.doc(`characters/${uid}`);

  return store.runTransaction(async (tx) => {
    const keySnap = await tx.get(keyRef);
    if (!keySnap.exists) {
      return { status: 'invalid' } as const;
    }

    const codeId = keySnap.data()?.codeId;
    if (typeof codeId !== 'string' || !codeId.trim()) {
      return { status: 'invalid' } as const;
    }

    const codeRef = store.doc(`accessCodes/${codeId}`);
    const codeSnap = await tx.get(codeRef);
    if (!codeSnap.exists) {
      return { status: 'invalid' } as const;
    }

    const codeData = codeSnap.data() || {};
    const charSnap = await tx.get(characterRef);
    if (!charSnap.exists) {
      return { status: 'missing-character' } as const;
    }

    const charRunId = normalizeRunId(charSnap.data()?.runId);
    // Reject stale redemptions when expectedRunId mismatches OR when an older client
    // omits expectedRunId entirely against a versioned character that carries a runId.
    if (hasExpectedRunId) {
      if (charRunId !== expectedRunId) {
        return { status: 'stale-run' } as const;
      }
    } else if (charRunId !== null) {
      return { status: 'stale-run' } as const;
    }

    const grantDocId = buildGrantDocId(codeId, charRunId);
    const grantRef = store.doc(`characters/${uid}/accessGrants/${grantDocId}`);
    const grantSnap = await tx.get(grantRef);

    const destinationType: AccessCodeDestinationType =
      codeData.destinationType === 'subArea' ? 'subArea' : 'location';
    const locationId = typeof codeData.locationId === 'string' ? codeData.locationId : '';
    const subAreaId =
      destinationType === 'subArea' && typeof codeData.subAreaId === 'string'
        ? codeData.subAreaId
        : null;

    // Idempotent recovery: if already redeemed in this character run, return existing grant
    // even if the code was later deactivated, without incrementing redemptionCount.
    if (grantSnap.exists) {
      const existing = grantSnap.data() || {};
      const existingDestType: AccessCodeDestinationType =
        existing.destinationType === 'subArea' ? 'subArea' : 'location';
      const existingLocId = typeof existing.locationId === 'string' ? existing.locationId : locationId;
      const existingSubId =
        existingDestType === 'subArea' && typeof existing.subAreaId === 'string'
          ? existing.subAreaId
          : null;

      return {
        status: 'already-redeemed',
        grant: {
          codeId,
          destinationType: existingDestType,
          locationId: existingLocId,
          subAreaId: existingSubId,
          grantedAt: existing.grantedAt ?? null,
          runId: normalizeRunId(existing.runId),
        },
        destinationType: existingDestType,
      } as const;
    }

    if (codeData.active !== true) {
      return { status: 'invalid' } as const;
    }

    if (!locationId || (destinationType === 'subArea' && !subAreaId)) {
      return { status: 'destination-unavailable' } as const;
    }

    const locSnap = await tx.get(store.doc(`locations/${locationId}`));
    if (!locSnap.exists) {
      return { status: 'destination-unavailable' } as const;
    }
    const locData = locSnap.data() || {};
    const locationName =
      typeof locData.name === 'string' && locData.name.trim() ? locData.name.trim() : locationId;

    let destinationName = locationName;
    if (destinationType === 'subArea' && subAreaId) {
      const subSnap = await tx.get(store.doc(`subAreas/${subAreaId}`));
      if (!subSnap.exists || subSnap.data()?.locationId !== locationId) {
        return { status: 'destination-unavailable' } as const;
      }
      const subData = subSnap.data() || {};
      destinationName =
        typeof subData.name === 'string' && subData.name.trim() ? subData.name.trim() : subAreaId;
    }

    const now = store.serverTimestamp();
    const grantRecord: {
      codeId: string;
      destinationType: AccessCodeDestinationType;
      locationId: string;
      subAreaId: string | null;
      grantedAt: unknown;
      runId?: string;
    } = {
      codeId,
      destinationType,
      locationId,
      subAreaId,
      grantedAt: now,
    };
    if (charRunId) {
      grantRecord.runId = charRunId;
    }

    tx.set(grantRef, grantRecord);
    tx.update(codeRef, {
      redemptionCount: store.increment(1),
      updatedAt: now,
    });

    return {
      status: 'redeemed',
      grant: {
        ...grantRecord,
        runId: charRunId,
      },
      destinationType,
      destinationName,
      locationName,
    } as const;
  });
}

/**
 * Atomically replaces characters/{uid} with a brand-new character carrying a fresh
 * server-managed `runId` and deletes activeEncounters/{uid}.
 *
 * CRITICAL: No subcollection docs are deleted BEFORE this transaction commits, so a
 * failed reset never strips an existing character's access grants or unlocked sub-areas.
 */
export async function resetCharacterRunCore(params: {
  store: AccessCodeStoreAdapter;
  uid: string;
  newRunId: string;
  buildNewCharacter: (runId: string) => Record<string, unknown>;
}): Promise<{ ok: true; runId: string; previousRunId: string | null; character: Record<string, unknown> }> {
  const { store, uid, newRunId, buildNewCharacter } = params;
  const charRef = store.doc(`characters/${uid}`);
  const activeEncRef = store.doc(`activeEncounters/${uid}`);

  return store.runTransaction(async (tx) => {
    const prevSnap = await tx.get(charRef);
    const previousRunId = prevSnap.exists ? normalizeRunId(prevSnap.data()?.runId) : null;

    const freshChar = {
      ...buildNewCharacter(newRunId),
      runId: newRunId,
    };
    tx.set(charRef, freshChar);
    tx.delete(activeEncRef);

    return {
      ok: true,
      runId: newRunId,
      previousRunId,
      character: freshChar,
    } as const;
  });
}

/**
 * Idempotent initial character creation (used by login provisioning).
 * Atomically creates `characters/{uid}` with a fresh `runId` ONLY when no character
 * document exists yet. Never overwrites or resets an existing character.
 */
export async function createInitialCharacterIfMissingCore(params: {
  store: AccessCodeStoreAdapter;
  uid: string;
  newRunId: string;
  buildNewCharacter: (runId: string) => Record<string, unknown>;
}): Promise<{
  ok: true;
  created: boolean;
  runId: string | null;
  character: Record<string, unknown>;
}> {
  const { store, uid, newRunId, buildNewCharacter } = params;
  const charRef = store.doc(`characters/${uid}`);

  return store.runTransaction(async (tx) => {
    const existingSnap = await tx.get(charRef);
    if (existingSnap.exists) {
      const existingData = existingSnap.data() || {};
      return {
        ok: true,
        created: false,
        runId: normalizeRunId(existingData.runId),
        character: existingData,
      } as const;
    }

    const freshChar = {
      ...buildNewCharacter(newRunId),
      runId: newRunId,
    };
    tx.set(charRef, freshChar);

    return {
      ok: true,
      created: true,
      runId: newRunId,
      character: freshChar,
    } as const;
  });
}

export interface UpdateCharacterNameCoreResult {
  ok: boolean;
  status: 'updated' | 'invalid-name' | 'missing-character' | 'stale-run';
}

/**
 * Atomically updates `characters/{uid}.name` only if the character still exists
 * and matches `expectedRunId`. Rejects omitted `expectedRunId` against versioned
 * characters carrying a server-managed `runId`, while keeping legacy compatibility
 * when both character and request have no `runId`.
 */
export async function updateCharacterNameCore(params: {
  store: AccessCodeStoreAdapter;
  uid: string;
  name: unknown;
  expectedRunId?: unknown;
}): Promise<UpdateCharacterNameCoreResult> {
  const { store, uid, name } = params;
  if (!name || typeof name !== 'string' || name.trim().length === 0 || name.length > 50) {
    return { ok: false, status: 'invalid-name' };
  }

  const trimmedName = name.trim();
  const hasExpectedRunId = params.expectedRunId !== undefined;
  const expectedRunId = hasExpectedRunId ? normalizeRunId(params.expectedRunId) : undefined;
  const charRef = store.doc(`characters/${uid}`);

  return store.runTransaction(async (tx) => {
    const charSnap = await tx.get(charRef);
    if (!charSnap.exists) {
      return { ok: false, status: 'missing-character' } as const;
    }

    const charRunId = normalizeRunId(charSnap.data()?.runId);
    if (hasExpectedRunId) {
      if (charRunId !== expectedRunId) {
        return { ok: false, status: 'stale-run' } as const;
      }
    } else if (charRunId !== null) {
      return { ok: false, status: 'stale-run' } as const;
    }

    tx.update(charRef, {
      name: trimmedName,
      updatedAt: store.serverTimestamp(),
    });

    return { ok: true, status: 'updated' } as const;
  });
}

export interface CleanupStaleRunOptions {
  /**
   * The exact runId replaced by this New Game transition (`null` for legacy -> versioned).
   * When provided, cleanup deletes ONLY documents carrying this exact runId (never docs
   * belonging to a newer/unknown run such as C during a suspended B cleanup).
   */
  previousRunId?: string | null;
  targetRunId?: string | null;
}

/**
 * Post-commit cleanup for `accessGrants` and `unlockedSubAreas`.
 *
 * Race-safe design:
 * - When `options.previousRunId` is provided (always done by `newGame`), ONLY docs whose
 *   `runId` strictly equals `previousRunId` (and never equals the live `runId`) are eligible.
 *   Documents belonging to any subsequent run (e.g. C created while B's cleanup is suspended)
 *   are NEVER deleted.
 * - Uses conditional delete (`deleteMatchingDocsSafely` with Firestore `lastUpdateTime`
 *   preconditions or transactional re-read fallback) so a doc replaced at the exact same ID
 *   between list and delete is NEVER removed.
 */
export async function cleanupStaleRunSubcollections(
  store: AccessCodeStoreAdapter,
  uid: string,
  options?: CleanupStaleRunOptions
): Promise<{ liveRunId: string | null; deletedGrants: number; deletedUnlockedSubAreas: number }> {
  const charRef = store.doc(`characters/${uid}`);
  const charSnap = await store.getDoc(charRef);
  if (!charSnap.exists) {
    return { liveRunId: null, deletedGrants: 0, deletedUnlockedSubAreas: 0 };
  }
  const liveRunId = normalizeRunId(charSnap.data()?.runId);
  if (!liveRunId) {
    // Legacy character without runId: never mass-delete docs during stale cleanup.
    return { liveRunId: null, deletedGrants: 0, deletedUnlockedSubAreas: 0 };
  }

  const hasExplicitPrevious =
    options !== undefined && Object.prototype.hasOwnProperty.call(options, 'previousRunId');
  const explicitPreviousRunId = hasExplicitPrevious ? normalizeRunId(options?.previousRunId) : undefined;

  if (hasExplicitPrevious && explicitPreviousRunId !== null && explicitPreviousRunId === liveRunId) {
    // Safety net: never delete documents belonging to the live run.
    return { liveRunId, deletedGrants: 0, deletedUnlockedSubAreas: 0 };
  }

  const isStale = (docSnap: DocSnapLike) => {
    const docRunId = normalizeRunId(docSnap.data()?.runId);
    if (hasExplicitPrevious) {
      // Strictly target ONLY the exact replaced run (or legacy null -> versioned transition).
      return docRunId === explicitPreviousRunId && docRunId !== liveRunId;
    }
    // Legacy 2-argument fallback: only target docs that don't match liveRunId.
    return docRunId !== liveRunId;
  };

  if (store.deleteMatchingDocsSafely) {
    const [deletedGrants, deletedUnlockedSubAreas] = await Promise.all([
      store.deleteMatchingDocsSafely(`characters/${uid}/accessGrants`, isStale),
      store.deleteMatchingDocsSafely(`characters/${uid}/unlockedSubAreas`, isStale),
    ]);
    return { liveRunId, deletedGrants, deletedUnlockedSubAreas };
  }

  // Fallback for generic/in-memory adapters without deleteMatchingDocsSafely:
  // list candidates, then re-verify BOTH live character runId and candidate doc runId
  // inside a transaction before deleting each doc (prevents B->C and same-ID replacement races).
  const safeDeleteCollection = async (collectionPath: string): Promise<number> => {
    const docs = await store.listCollection(collectionPath);
    let deleted = 0;
    for (const d of docs) {
      if (!isStale(d)) continue;
      const docRef = store.doc(`${collectionPath}/${d.id}`);
      const didDelete = await store.runTransaction(async (tx) => {
        const latestChar = await tx.get(charRef);
        if (!latestChar.exists) return false;
        const latestLiveRunId = normalizeRunId(latestChar.data()?.runId);
        if (!latestLiveRunId) return false;
        const latestDoc = await tx.get(docRef);
        if (!latestDoc.exists) return false;
        const latestDocRunId = normalizeRunId(latestDoc.data()?.runId);
        if (hasExplicitPrevious) {
          if (latestDocRunId !== explicitPreviousRunId || latestDocRunId === latestLiveRunId) {
            return false;
          }
        } else if (latestDocRunId === latestLiveRunId) {
          return false;
        }
        tx.delete(docRef);
        return true;
      });
      if (didDelete) deleted += 1;
    }
    return deleted;
  };

  const [deletedGrants, deletedUnlockedSubAreas] = await Promise.all([
    safeDeleteCollection(`characters/${uid}/accessGrants`),
    safeDeleteCollection(`characters/${uid}/unlockedSubAreas`),
  ]);
  return { liveRunId, deletedGrants, deletedUnlockedSubAreas };
}

/**
 * Cleans up character subcollections (`accessGrants` and `unlockedSubAreas`)
 * for full account deletion.
 */
export async function cleanupCharacterAccessSubcollections(
  store: AccessCodeStoreAdapter,
  uid: string
): Promise<{ deletedGrants: number; deletedUnlockedSubAreas: number }> {
  const [deletedGrants, deletedUnlockedSubAreas] = await Promise.all([
    store.deleteCollectionDocs(`characters/${uid}/accessGrants`),
    store.deleteCollectionDocs(`characters/${uid}/unlockedSubAreas`),
  ]);
  return { deletedGrants, deletedUnlockedSubAreas };
}

/**
 * Safe, idempotent account deletion sequence across two non-transactional services
 * (Firebase Auth and Firestore):
 * 1. Deletes the Firebase Auth user FIRST (treating auth/user-not-found as already done)
 *    so a Firestore failure can NEVER leave an active account stripped of its accesses.
 * 2. Cleans up accessGrants, unlockedSubAreas, activeEncounters, submissions, and characters/{uid}.
 */
export async function deleteUserAccountCore(params: {
  store: AccessCodeStoreAdapter;
  uid: string;
  deleteAuthUser: (uid: string) => Promise<void>;
  deleteUserSubmissions: (uid: string) => Promise<number>;
}): Promise<{
  authDeleted: boolean;
  firestoreCleaned: boolean;
  deletedGrants: number;
  deletedUnlockedSubAreas: number;
  deletedSubmissions: number;
}> {
  const { store, uid, deleteAuthUser, deleteUserSubmissions } = params;
  try {
    await deleteAuthUser(uid);
  } catch (err: unknown) {
    const code = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : '';
    if (code !== 'auth/user-not-found') {
      throw err;
    }
  }

  const [{ deletedGrants, deletedUnlockedSubAreas }, deletedSubmissions] = await Promise.all([
    cleanupCharacterAccessSubcollections(store, uid),
    deleteUserSubmissions(uid),
  ]);

  if (store.deleteDoc) {
    await Promise.all([
      store.deleteDoc(store.doc(`activeEncounters/${uid}`)),
      store.deleteDoc(store.doc(`characters/${uid}`)),
    ]);
  }

  return {
    authDeleted: true,
    firestoreCleaned: true,
    deletedGrants,
    deletedUnlockedSubAreas,
    deletedSubmissions,
  };
}
