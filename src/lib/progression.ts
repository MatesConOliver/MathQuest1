import type { Character, GameLocation } from '@/types/game';
import { isTimeoutError, LOAD_TIMEOUTS, runIdsMatch, withTimeout } from './characterRun';
import { getUnlockStatus } from './unlock';

export const STORY_RECOVERY_TITLE = 'Your story is waiting';
export const STORY_RECOVERY_DESC =
  "Your victory and rewards have been saved, but we couldn't load the next part of your adventure. Check your internet connection and try again to continue.";
export const STORY_RECOVERY_DESC_GENERIC =
  "We couldn't load the next part of your adventure. Check your internet connection and try again to continue.";
export const STORY_RECOVERY_RETRY_LABEL = 'Try again';
export const STORY_RECOVERY_LOADING_LABEL = 'Loading your story...';
export const STORY_RECOVERY_SAVING_LABEL = 'Saving your progress...';
export const STORY_RECOVERY_RETRY_FAILED_MSG =
  "We still couldn't load your story. Please check your connection and try again.";
export const STORY_SAVE_FAILED_MSG =
  "We couldn't save your story progress. Your rewards are safe. Try again to continue.";
export const STORY_STALE_RUN_TITLE = 'Your adventure has changed';
export const STORY_STALE_RUN_DESC =
  'A new game was started in another tab or device. Return to your current adventure to continue.';
export const STORY_STALE_RUN_BUTTON = 'Return to Adventure';

/**
 * Explicit identity of the character adventure that originated a story event.
 * - `null` (at the container level) means no active story / unknown origin.
 * - `{ uid, runId: null }` means a legacy character without `runId`.
 * - `{ uid, runId: string }` means a versioned character run.
 */
export interface StoryOrigin {
  uid: string;
  runId: string | null;
}

export function isSameStoryOrigin(
  origin: StoryOrigin | null,
  uid: string | null,
  runId: string | null
): boolean {
  if (!origin || !uid || origin.uid !== uid) return false;
  return runIdsMatch(origin.runId, runId);
}

export function shouldInvalidateStoryOrigin(
  previous: StoryOrigin | null,
  nextUid: string | null,
  nextRunId: string | null
): boolean {
  if (previous === null) return false;
  return !isSameStoryOrigin(previous, nextUid, nextRunId);
}

export type StoryLookupErrorReason =
  | 'timeout'
  | 'network'
  | 'auth'
  | 'permission'
  | 'http'
  | 'invalid_response'
  | 'invalid_story'
  | 'unknown';

export type StoryLookupResult<
  TStory extends { id: string; scenes?: unknown[] } = { id: string; scenes?: unknown[] }
> =
  | { status: 'found'; story: TStory }
  | { status: 'none' }
  | { status: 'stale' }
  | { status: 'error'; reason: StoryLookupErrorReason; error?: unknown };

function isStoryLookupResult<TStory extends { id: string; scenes?: unknown[] }>(
  value: unknown
): value is StoryLookupResult<TStory> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const status = (value as { status?: unknown }).status;
  return status === 'found' || status === 'none' || status === 'stale' || status === 'error';
}

function isUsableStoryScene(scene: unknown): boolean {
  return (
    typeof scene === 'object' &&
    scene !== null &&
    !Array.isArray(scene) &&
    Object.keys(scene as Record<string, unknown>).length > 0
  );
}

/**
 * Classifies a raw response from `getStoryForTrigger` into an explicit contract.
 * Only `null` means "confirmed no story exists". Undefined, malformed payloads,
 * or story documents without usable scenes are treated as recoverable errors.
 */
export function classifyStoryLookupResponse<
  TStory extends { id: string; scenes?: unknown[] } = { id: string; scenes?: unknown[] }
>(raw: unknown): StoryLookupResult<TStory> {
  if (raw === null) {
    return { status: 'none' };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { status: 'error', reason: 'invalid_response' };
  }
  const candidate = raw as { id?: unknown; scenes?: unknown };
  if (typeof candidate.id !== 'string' || !candidate.id.trim()) {
    return { status: 'error', reason: 'invalid_response' };
  }
  if (
    !Array.isArray(candidate.scenes) ||
    candidate.scenes.length === 0 ||
    !candidate.scenes.every(isUsableStoryScene)
  ) {
    return { status: 'error', reason: 'invalid_story' };
  }
  return { status: 'found', story: raw as TStory };
}

export function classifyStoryLookupError(error: unknown): StoryLookupErrorReason {
  if (isTimeoutError(error)) return 'timeout';
  if (!error || typeof error !== 'object') return 'unknown';

  const errObj = error as { status?: unknown; code?: unknown; name?: unknown; message?: unknown };
  const message = typeof errObj.message === 'string' ? errObj.message : '';
  const code = typeof errObj.code === 'string' ? errObj.code.toLowerCase() : '';
  const numericStatus =
    typeof errObj.status === 'number'
      ? errObj.status
      : (() => {
          const match = message.match(/status\s+(\d{3})/i);
          return match ? Number(match[1]) : null;
        })();

  if (numericStatus === 401 || code.includes('unauthenticated') || code.includes('auth/')) {
    return 'auth';
  }
  if (numericStatus === 403 || code.includes('permission-denied') || code.includes('permission')) {
    return 'permission';
  }
  if (numericStatus !== null && numericStatus >= 400 && numericStatus < 600) {
    return 'http';
  }
  if (
    errObj.name === 'TypeError' ||
    /network|fetch|offline|failed to fetch|load failed/i.test(message)
  ) {
    return 'network';
  }
  return 'unknown';
}

/**
 * Executes a mandatory progression story lookup with a bounded end-to-end timeout
 * (covering auth token retrieval as well as HTTP transport), cancellation checks,
 * and strict distinction between "no story" and any error/timeout/invalid payload.
 */
export async function fetchMandatoryProgressionStory<
  TStory extends { id: string; scenes?: unknown[] } = { id: string; scenes?: unknown[] }
>(params: {
  fetchStory: (signal: AbortSignal) => Promise<unknown>;
  isStale?: () => boolean;
  timeoutMs?: number;
  label?: string;
}): Promise<StoryLookupResult<TStory>> {
  const {
    fetchStory,
    isStale,
    timeoutMs = LOAD_TIMEOUTS.STORY_MS,
    label = 'Story lookup',
  } = params;

  if (isStale?.()) {
    return { status: 'stale' };
  }

  const handle = withTimeout((signal) => fetchStory(signal), timeoutMs, label);
  try {
    const raw = await handle.promise;
    if (isStale?.()) {
      return { status: 'stale' };
    }
    return classifyStoryLookupResponse<TStory>(raw);
  } catch (error) {
    if (isStale?.()) {
      return { status: 'stale' };
    }
    return {
      status: 'error',
      reason: classifyStoryLookupError(error),
      error,
    };
  }
}

export function isStaleRunApiError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const errObj = error as { status?: unknown; code?: unknown; message?: unknown };
  if (errObj.status === 409) return true;
  if (errObj.code === 'stale-run' || errObj.code === 'stale_run') return true;
  const message = typeof errObj.message === 'string' ? errObj.message : '';
  return /status\s+409|stale-run|stale_run|adventure has changed/i.test(message);
}

const isStoryLocked = (character: Character, location: GameLocation): boolean => {
  const status = getUnlockStatus(location, character);
  return status.locked && status.reason === 'story';
};

/**
 * Returns the next legitimately persisted progression flag awaiting map processing.
 * Strictly ignores `sessionStorage.pendingStoryFlag` so navigation or stale browser
 * storage can never grant victory progression on its own.
 */
export function getNextPendingProgressionFlag(character: Character | null | undefined): string | null {
  const first = character?.pendingProgressionFlags?.[0];
  return typeof first === 'string' && first.trim().length > 0 ? first : null;
}

export function hasPendingProgression(character: Character | null | undefined): boolean {
  return getNextPendingProgressionFlag(character) !== null;
}

/**
 * Returns locations that transition from story-locked to story-unlocked when `pendingFlag`
 * is applied. Skill requirements remain enforced separately by `getUnlockStatus`.
 */
export function getLocationsUnlockedByPendingFlag(
  locations: GameLocation[],
  character: Character,
  pendingFlag: string
): GameLocation[] {
  const currentFlags = character.storyFlags || [];
  const beforeCharacter: Character = {
    ...character,
    storyFlags: currentFlags.filter((flag) => flag !== pendingFlag),
  };
  const afterCharacter: Character = {
    ...character,
    storyFlags: [...new Set([...currentFlags, pendingFlag])],
  };

  return locations.filter(
    (location) =>
      location.unlockRequirements?.storyFlags?.includes(pendingFlag) &&
      isStoryLocked(beforeCharacter, location) &&
      !isStoryLocked(afterCharacter, location)
  );
}

/**
 * Checks whether a location should stay hidden behind fog while the first persisted
 * pending progression flag is still awaiting map animation/finalization.
 */
export function isLocationPendingUnlock(
  location: GameLocation,
  character: Character
): boolean {
  const pendingFlag = getNextPendingProgressionFlag(character);
  if (!pendingFlag) return false;
  if (!location.unlockRequirements?.storyFlags?.includes(pendingFlag)) return false;
  if (isStoryLocked(character, location)) return false;

  const withoutPending: Character = {
    ...character,
    storyFlags: (character.storyFlags || []).filter((flag) => flag !== pendingFlag),
  };
  return isStoryLocked(withoutPending, location);
}

/**
 * Applies a persisted pending progression flag into `storyFlags` locally without
 * removing other queued flags or existing story progress.
 */
export function applyPendingFlagToCharacter(
  prev: Character | null,
  pendingFlag: string
): Character | null {
  if (!prev) return null;
  return {
    ...prev,
    storyFlags: [...new Set([...(prev.storyFlags || []), pendingFlag])],
  };
}

/**
 * Removes only the processed `flag` from `pendingProgressionFlags` and optionally
 * records `storyId` in `completedStoryEvents`. Preserves all other flags and events.
 */
export function applyFinalizedProgressionToCharacter(
  prev: Character | null,
  flag: string,
  storyId?: string
): Character | null {
  if (!prev) return null;
  return {
    ...prev,
    pendingProgressionFlags: (prev.pendingProgressionFlags || []).filter(
      (pendingFlag) => pendingFlag !== flag
    ),
    ...(storyId
      ? {
          completedStoryEvents: [...new Set([...(prev.completedStoryEvents || []), storyId])],
        }
      : {}),
  };
}

export interface ProcessPendingProgressionResult {
  processed: boolean;
  status: 'idle' | 'story_ready' | 'completed' | 'error' | 'stale';
  flag: string | null;
  unlockedLocationIds: string[];
  storyTriggered: boolean;
  errorReason?: StoryLookupErrorReason;
  error?: unknown;
}

/**
 * Executes the map-side progression step for the next persisted pending flag using
 * injectable persistence/story trigger callbacks so integration tests can verify
 * the exact production pipeline end to end.
 *
 * Strictly preserves `pendingProgressionFlags` whenever story lookup fails,
 * times out, returns an invalid payload, or belongs to a stale run.
 */
export async function processNextPendingMapProgression(params: {
  character: Character;
  locations: GameLocation[];
  persistStoryFlag: (flag: string) => Promise<void>;
  fetchStoryForFlag: (
    flag: string
  ) => Promise<
    | StoryLookupResult<{ id: string; scenes?: unknown[] }>
    | { id: string; scenes?: unknown[] }
    | null
  >;
  finalizeFlag: (flag: string, storyId?: string) => Promise<void>;
  onUnlockAnimation?: (unlockedLocations: GameLocation[]) => Promise<void>;
  onStoryReady?: (story: { id: string; scenes?: unknown[] }, flag: string) => void;
  onStoryLookupError?: (
    flag: string,
    reason: StoryLookupErrorReason,
    error?: unknown
  ) => void;
  skipUnlockAnimation?: boolean;
}): Promise<ProcessPendingProgressionResult> {
  const pendingFlag = getNextPendingProgressionFlag(params.character);
  if (!pendingFlag) {
    return {
      processed: false,
      status: 'idle',
      flag: null,
      unlockedLocationIds: [],
      storyTriggered: false,
    };
  }

  const unlockedLocations = getLocationsUnlockedByPendingFlag(
    params.locations,
    params.character,
    pendingFlag
  );
  const alreadyAppliedFlag = (params.character.storyFlags || []).includes(pendingFlag);

  if (
    !params.skipUnlockAnimation &&
    !alreadyAppliedFlag &&
    unlockedLocations.length > 0 &&
    params.onUnlockAnimation
  ) {
    await params.onUnlockAnimation(unlockedLocations);
  }

  if (!alreadyAppliedFlag) {
    await params.persistStoryFlag(pendingFlag);
  }

  let lookupResult: StoryLookupResult<{ id: string; scenes?: unknown[] }>;
  try {
    const raw = await params.fetchStoryForFlag(pendingFlag);
    lookupResult = isStoryLookupResult(raw)
      ? raw
      : classifyStoryLookupResponse<{ id: string; scenes?: unknown[] }>(raw);
  } catch (error) {
    lookupResult = {
      status: 'error',
      reason: classifyStoryLookupError(error),
      error,
    };
  }

  if (lookupResult.status === 'stale') {
    return {
      processed: false,
      status: 'stale',
      flag: pendingFlag,
      unlockedLocationIds: [],
      storyTriggered: false,
    };
  }

  if (lookupResult.status === 'error') {
    params.onStoryLookupError?.(pendingFlag, lookupResult.reason, lookupResult.error);
    return {
      processed: false,
      status: 'error',
      flag: pendingFlag,
      unlockedLocationIds: unlockedLocations.map((l) => l.id),
      storyTriggered: false,
      errorReason: lookupResult.reason,
      error: lookupResult.error,
    };
  }

  if (lookupResult.status === 'found') {
    params.onStoryReady?.(lookupResult.story, pendingFlag);
    return {
      processed: true,
      status: 'story_ready',
      flag: pendingFlag,
      unlockedLocationIds: unlockedLocations.map((l) => l.id),
      storyTriggered: true,
    };
  }

  await params.finalizeFlag(pendingFlag);
  return {
    processed: true,
    status: 'completed',
    flag: pendingFlag,
    unlockedLocationIds: unlockedLocations.map((l) => l.id),
    storyTriggered: false,
  };
}
