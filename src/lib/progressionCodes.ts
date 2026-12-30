import type { AccessGrant, Character, EncounterDoc, GameLocation } from '@/types/game';
import { isStaleRunError, normalizeRunId, runIdsMatch } from './characterRun';
import { normalizeFlag } from './flagLogic';
import { getUnlockStatus } from './unlock';

export const UNIFIED_CODE_PLACEHOLDER = 'Enter code';
export const UNIFIED_CODE_ARIA_LABEL = 'Enter code';
export const UNIFIED_CODE_BUTTON_LABEL = 'Unlock';
export const UNIFIED_CODE_CHECKING_LABEL = 'Checking...';

export const CODE_MSG_ACCEPTED = 'Code accepted!';
export const CODE_MSG_ALREADY_UNLOCKED = 'Already unlocked.';
export const CODE_MSG_INVALID = 'Invalid code.';
export const CODE_MSG_CONNECTION_ERROR = 'Connection error. Try again.';
export const CODE_MSG_STALE_RUN = 'Please enter the code again.';

export const PROGRESSION_CODE_CACHE_TTL_MS = 5 * 60 * 1000;
export const MAX_PROGRESSION_ENCOUNTER_DOCS = 500;

const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;

export type ProgressionCodeValidationError = 'empty' | 'control_chars';

export type ProgressionCodeValidationResult =
  | { valid: true; trimmed: string; normalizedKey: string }
  | { valid: false; reason: ProgressionCodeValidationError };

/**
 * Validates raw progression code input without imposing teacher access code
 * character restrictions so legitimate configured flags such as `(n-1)_glyph`,
 * `$-glyph`, or `S_n-glyph` are preserved.
 */
export function validateProgressionCodeInput(raw: unknown): ProgressionCodeValidationResult {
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
  return {
    valid: true,
    trimmed,
    normalizedKey: normalizeFlag(trimmed),
  };
}

/**
 * Extracts the canonical configured `winRewardStoryFlag` from an eligible
 * battle encounter document.
 *
 * - Supports `encounterType === 'battle'` and legacy encounters omitting `encounterType`.
 * - Explicitly excludes `encounterType === 'shop'`.
 * - Rejects empty, whitespace-only, non-string, or control-character values.
 */
export function extractEligibleEncounterStoryFlag(
  encounter: Partial<Pick<EncounterDoc, 'encounterType' | 'winRewardStoryFlag'>> | null | undefined
): string | null {
  if (!encounter || typeof encounter !== 'object') return null;
  if (encounter.encounterType === 'shop') return null;
  if (encounter.encounterType !== undefined && encounter.encounterType !== 'battle') {
    return null;
  }
  const raw = encounter.winRewardStoryFlag;
  if (typeof raw !== 'string' || CONTROL_CHAR_PATTERN.test(raw)) return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export interface ProgressionCodeIndex {
  byNormalized: Map<string, string>;
  ambiguousKeys: Set<string>;
  truncated: boolean;
  loadedAtMs: number;
}

/**
 * Builds an in-memory normalized lookup index strictly from eligible encounter
 * `winRewardStoryFlag` values.
 *
 * - Identical duplicate configured flags collapse to one canonical value.
 * - Distinct stored strings that collide under case-insensitive normalization
 *   are marked ambiguous so redemption fails safely instead of guessing.
 */
export function buildProgressionCodeIndex(
  encounters: Array<Partial<Pick<EncounterDoc, 'encounterType' | 'winRewardStoryFlag'>> | null | undefined>,
  options?: { truncated?: boolean; loadedAtMs?: number }
): ProgressionCodeIndex {
  const candidates = new Map<string, Set<string>>();

  for (const enc of encounters) {
    const flag = extractEligibleEncounterStoryFlag(enc);
    if (!flag) continue;
    const key = normalizeFlag(flag);
    let set = candidates.get(key);
    if (!set) {
      set = new Set<string>();
      candidates.set(key, set);
    }
    set.add(flag);
  }

  const byNormalized = new Map<string, string>();
  const ambiguousKeys = new Set<string>();

  for (const [key, values] of candidates.entries()) {
    if (values.size === 1) {
      const [canonical] = values;
      byNormalized.set(key, canonical);
    } else if (values.size > 1) {
      ambiguousKeys.add(key);
    }
  }

  return {
    byNormalized,
    ambiguousKeys,
    truncated: Boolean(options?.truncated),
    loadedAtMs: options?.loadedAtMs ?? Date.now(),
  };
}

export type IndexLookupResult =
  | { status: 'found'; canonicalFlag: string }
  | { status: 'ambiguous' }
  | { status: 'not-found' }
  | { status: 'incomplete-index' };

export function resolveProgressionCodeFromIndex(
  index: ProgressionCodeIndex,
  validated: Extract<ProgressionCodeValidationResult, { valid: true }>
): IndexLookupResult {
  if (index.ambiguousKeys.has(validated.normalizedKey)) {
    return { status: 'ambiguous' };
  }
  const canonical = index.byNormalized.get(validated.normalizedKey);
  if (canonical) {
    return { status: 'found', canonicalFlag: canonical };
  }
  if (index.truncated) {
    return { status: 'incomplete-index' };
  }
  return { status: 'not-found' };
}

export interface ProgressionCodeCache {
  getIndex: (
    uid: string,
    loader: () => Promise<{
      encounters: Array<Partial<Pick<EncounterDoc, 'encounterType' | 'winRewardStoryFlag'>> | null | undefined>;
      truncated?: boolean;
    }>
  ) => Promise<ProgressionCodeIndex>;
  invalidate: () => void;
}

/**
 * Lazy, bounded, in-memory cache for eligible encounter progression flags.
 * - Never reads or writes localStorage / sessionStorage.
 * - Deduplicates concurrent submissions via a single shared in-flight promise.
 * - Scoped to the active authenticated UID and invalidated on logout / switch.
 * - Never logs submitted or configured codes, UIDs, or tokens.
 */
export function createProgressionCodeCache(options?: {
  ttlMs?: number;
  now?: () => number;
}): ProgressionCodeCache {
  const ttlMs = options?.ttlMs ?? PROGRESSION_CODE_CACHE_TTL_MS;
  const now = options?.now ?? (() => Date.now());

  let cachedUid: string | null = null;
  let cachedIndex: ProgressionCodeIndex | null = null;
  let inFlightUid: string | null = null;
  let inFlightPromise: Promise<ProgressionCodeIndex> | null = null;
  let generation = 0;

  const invalidate = () => {
    generation += 1;
    cachedUid = null;
    cachedIndex = null;
    inFlightUid = null;
    inFlightPromise = null;
  };

  const getIndex: ProgressionCodeCache['getIndex'] = async (uid, loader) => {
    if (cachedUid !== uid && inFlightUid !== uid) {
      invalidate();
    }

    if (
      cachedUid === uid &&
      cachedIndex &&
      now() - cachedIndex.loadedAtMs < ttlMs
    ) {
      return cachedIndex;
    }

    if (inFlightUid === uid && inFlightPromise) {
      return inFlightPromise;
    }

    const activeGen = generation;
    inFlightUid = uid;
    const promise = loader()
      .then((res) => {
        const index = buildProgressionCodeIndex(res.encounters, {
          truncated: res.truncated,
          loadedAtMs: now(),
        });
        if (generation === activeGen) {
          cachedUid = uid;
          cachedIndex = index;
        }
        return index;
      })
      .finally(() => {
        if (generation === activeGen && inFlightPromise === promise) {
          inFlightUid = null;
          inFlightPromise = null;
        }
      });

    inFlightPromise = promise;
    return promise;
  };

  return { getIndex, invalidate };
}

export type ProgressionSkillOutcome =
  | 'unlocked-or-none'
  | 'partial-skill-locked'
  | 'all-skill-locked';

/**
 * Evaluates whether adding `canonicalFlag` transitions any location from
 * story-locked to skill-locked so the student receives accurate feedback
 * without claiming skill-gated regions are immediately accessible.
 */
export function classifyProgressionCodeSkillOutcome(
  locations: GameLocation[],
  character: Character,
  canonicalFlag: string,
  accessGrants?: AccessGrant[]
): ProgressionSkillOutcome {
  if (!locations || locations.length === 0) return 'unlocked-or-none';

  const targetKey = normalizeFlag(canonicalFlag);
  const currentFlags = Array.isArray(character.storyFlags) ? character.storyFlags : [];
  const beforeCharacter: Character = {
    ...character,
    storyFlags: currentFlags.filter((f) => typeof f === 'string' && normalizeFlag(f) !== targetKey),
  };
  const afterCharacter: Character = {
    ...character,
    storyFlags: [...new Set([...currentFlags, canonicalFlag])],
  };

  let newlyUnlockedCount = 0;
  let newlySkillLockedCount = 0;

  for (const loc of locations) {
    const beforeStatus = getUnlockStatus(loc, beforeCharacter, undefined, accessGrants);
    if (!(beforeStatus.locked && beforeStatus.reason === 'story')) continue;

    const afterStatus = getUnlockStatus(loc, afterCharacter, undefined, accessGrants);
    if (afterStatus.locked && afterStatus.reason === 'story') continue;

    if (afterStatus.locked && afterStatus.reason === 'skills') {
      newlySkillLockedCount += 1;
    } else {
      newlyUnlockedCount += 1;
    }
  }

  if (newlySkillLockedCount === 0) return 'unlocked-or-none';
  if (newlyUnlockedCount === 0) return 'all-skill-locked';
  return 'partial-skill-locked';
}

export type PendingProgressionQueueOutcome =
  | 'queued'
  | 'granted-manual-access'
  | 'already-unlocked'
  | 'already-pending';

/**
 * Builds the pure atomic transaction update payload for redeeming a validated
 * canonical encounter `winRewardStoryFlag` manually on the World Map.
 *
 * - Checks live `manualProgressionFlags`, `storyFlags`, and `pendingProgressionFlags`
 *   case-insensitively.
 * - If already recorded in `manualProgressionFlags`, skips with zero writes.
 * - If already earned automatically (`storyFlags`) or already queued
 *   (`pendingProgressionFlags`), records `manualProgressionFlags` ONLY so no
 *   duplicate story, first-victory animation, or reward is ever triggered.
 * - If never earned before, atomically queues `pendingProgressionFlags` AND
 *   records `manualProgressionFlags`.
 * - Never writes `storyFlags`, `encounterWins`, XP, gold, items, skills, HP,
 *   Pokemáticos entries, or teacher access grants.
 */
export function buildPendingProgressionFlagTransactionUpdate(
  currentData: Record<string, unknown>,
  canonicalFlag: string,
  buildArrayUnion: (value: string) => unknown
): {
  action: 'skip' | 'update';
  status: PendingProgressionQueueOutcome;
  data?: Record<string, unknown>;
} {
  const targetKey = normalizeFlag(canonicalFlag);

  const manualFlags = Array.isArray(currentData.manualProgressionFlags)
    ? currentData.manualProgressionFlags
    : [];
  const hasManual = manualFlags.some(
    (f) => typeof f === 'string' && normalizeFlag(f) === targetKey
  );

  const pendingFlags = Array.isArray(currentData.pendingProgressionFlags)
    ? currentData.pendingProgressionFlags
    : [];
  const hasPending = pendingFlags.some(
    (f) => typeof f === 'string' && normalizeFlag(f) === targetKey
  );

  const storyFlags = Array.isArray(currentData.storyFlags) ? currentData.storyFlags : [];
  const hasStory = storyFlags.some(
    (f) => typeof f === 'string' && normalizeFlag(f) === targetKey
  );

  if (hasManual) {
    return {
      action: 'skip',
      status: hasPending ? 'already-pending' : 'already-unlocked',
    };
  }

  if (hasStory || hasPending) {
    return {
      action: 'update',
      status: 'granted-manual-access',
      data: {
        manualProgressionFlags: buildArrayUnion(canonicalFlag),
      },
    };
  }

  return {
    action: 'update',
    status: 'queued',
    data: {
      pendingProgressionFlags: buildArrayUnion(canonicalFlag),
      manualProgressionFlags: buildArrayUnion(canonicalFlag),
    },
  };
}

export type RedeemProgressionCodeStatus =
  | 'queued'
  | 'granted-manual-access'
  | 'already-unlocked'
  | 'already-pending'
  | 'invalid'
  | 'ambiguous'
  | 'stale-run'
  | 'service-unavailable'
  | 'network-error';

export interface RedeemProgressionCodeResult {
  status: RedeemProgressionCodeStatus;
  canonicalFlag?: string;
  skillOutcome?: ProgressionSkillOutcome;
}

/**
 * Returns the short, jargon-free student message for a progression code outcome.
 */
export function getProgressionCodeStudentMessage(
  result: RedeemProgressionCodeResult
): { message: string; isSuccess: boolean } {
  switch (result.status) {
    case 'queued':
    case 'granted-manual-access':
      return {
        message: CODE_MSG_ACCEPTED,
        isSuccess: true,
      };
    case 'already-unlocked':
    case 'already-pending':
      return {
        message: CODE_MSG_ALREADY_UNLOCKED,
        isSuccess: true,
      };
    case 'stale-run':
      return {
        message: CODE_MSG_STALE_RUN,
        isSuccess: false,
      };
    case 'service-unavailable':
    case 'network-error':
      return {
        message: CODE_MSG_CONNECTION_ERROR,
        isSuccess: false,
      };
    case 'ambiguous':
    case 'invalid':
    default:
      return {
        message: CODE_MSG_INVALID,
        isSuccess: false,
      };
  }
}

export interface RedeemProgressionCodeCoreParams {
  rawInput: string;
  uid: string;
  expectedRunId: string | null;
  cache: ProgressionCodeCache;
  loadEncounters: () => Promise<{
    encounters: Array<Partial<Pick<EncounterDoc, 'encounterType' | 'winRewardStoryFlag'>> | null | undefined>;
    truncated?: boolean;
  }>;
  lookupExactFlag?: (
    exactValue: string
  ) => Promise<Array<Partial<Pick<EncounterDoc, 'encounterType' | 'winRewardStoryFlag'>> | null | undefined>>;
  persistPendingFlag: (
    uid: string,
    expectedRunId: string | null,
    canonicalFlag: string
  ) => Promise<PendingProgressionQueueOutcome>;
  getCurrentOrigin?: () => { uid: string | null; runId: string | null };
  locations?: GameLocation[];
  character?: Character | null;
  accessGrants?: AccessGrant[];
}

/**
 * End-to-end manual progression code redemption core.
 *
 * - Never logs submitted codes, configured flags, UIDs, or tokens.
 * - Verifies active user/run origin before and after every asynchronous step.
 * - Reuses the existing run-guarded `pendingProgressionFlags` pipeline exclusively.
 */
export async function redeemProgressionCodeCore(
  params: RedeemProgressionCodeCoreParams
): Promise<RedeemProgressionCodeResult> {
  const {
    rawInput,
    uid,
    expectedRunId,
    cache,
    loadEncounters,
    lookupExactFlag,
    persistPendingFlag,
    getCurrentOrigin,
    locations,
    character,
    accessGrants,
  } = params;

  const validated = validateProgressionCodeInput(rawInput);
  if (!validated.valid) {
    return { status: 'invalid' };
  }

  const normalizedExpectedRunId = expectedRunId === null ? null : normalizeRunId(expectedRunId);
  const isOriginCurrent = () => {
    if (!getCurrentOrigin) return true;
    const live = getCurrentOrigin();
    return live.uid === uid && runIdsMatch(normalizedExpectedRunId, live.runId);
  };

  if (!uid || !isOriginCurrent()) {
    return { status: 'stale-run' };
  }

  let canonicalFlag: string | null = null;
  try {
    const index = await cache.getIndex(uid, loadEncounters);
    if (!isOriginCurrent()) {
      return { status: 'stale-run' };
    }

    const lookup = resolveProgressionCodeFromIndex(index, validated);
    if (lookup.status === 'ambiguous') {
      return { status: 'ambiguous' };
    }
    if (lookup.status === 'found') {
      canonicalFlag = lookup.canonicalFlag;
    } else if (lookup.status === 'incomplete-index' && lookupExactFlag) {
      const exactMatches = await lookupExactFlag(validated.trimmed);
      if (!isOriginCurrent()) {
        return { status: 'stale-run' };
      }
      const exactIndex = buildProgressionCodeIndex(exactMatches, { truncated: false });
      const exactLookup = resolveProgressionCodeFromIndex(exactIndex, validated);
      if (exactLookup.status === 'ambiguous') {
        return { status: 'ambiguous' };
      }
      if (exactLookup.status === 'found') {
        canonicalFlag = exactLookup.canonicalFlag;
      } else {
        // Index was truncated and exact query did not match — cannot prove invalidity across mixed-case docs.
        return { status: 'service-unavailable' };
      }
    } else if (lookup.status === 'incomplete-index') {
      return { status: 'service-unavailable' };
    } else {
      return { status: 'invalid' };
    }
  } catch {
    if (!isOriginCurrent()) {
      return { status: 'stale-run' };
    }
    return { status: 'service-unavailable' };
  }

  if (!canonicalFlag) {
    return { status: 'invalid' };
  }

  if (!isOriginCurrent()) {
    return { status: 'stale-run' };
  }

  try {
    const queueOutcome = await persistPendingFlag(uid, normalizedExpectedRunId, canonicalFlag);
    if (!isOriginCurrent()) {
      return { status: 'stale-run' };
    }
    const skillOutcome =
      queueOutcome === 'queued' && locations && character
        ? classifyProgressionCodeSkillOutcome(locations, character, canonicalFlag, accessGrants)
        : undefined;
    return {
      status: queueOutcome,
      canonicalFlag,
      ...(skillOutcome ? { skillOutcome } : {}),
    };
  } catch (err) {
    if (isStaleRunError(err) || !isOriginCurrent()) {
      return { status: 'stale-run' };
    }
    return { status: 'network-error' };
  }
}
