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
export const STORY_APPLY_FLAG_FAILED_MSG =
  "Your victory and rewards are safe, but we couldn't unlock the next area yet. Check your internet connection and try again to continue.";
export const STORY_SAVE_FAILED_MSG =
  "We couldn't save your story progress. Your rewards are safe. Try again to continue.";
export const STORY_FINALIZE_NO_STORY_FAILED_MSG =
  "We couldn't finish saving your progress. Your victory and rewards are safe. Try again to continue.";
export const STORY_STALE_RUN_TITLE = 'Your adventure has changed';
export const STORY_STALE_RUN_DESC =
  'A new game was started in another tab or device. Return to your current adventure to continue.';
export const STORY_STALE_RUN_BUTTON = 'Return to Adventure';
export const STORY_EMPTY_RESPONSE_ERROR = 'Empty response received from server.';

/**
 * Explicit stage that failed during mandatory map progression processing.
 * - `apply_flag_error`: writing `pendingFlag` into `storyFlags` failed before story lookup.
 * - `load_story_error`: `storyFlags` was applied (if needed), but fetching/validating the story failed.
 * - `finalize_story_error`: saving completion (`pendingProgressionFlags` removal / `completedStoryEvents`) failed.
 */
export type StoryRecoveryKind =
  | 'apply_flag_error'
  | 'load_story_error'
  | 'finalize_story_error';

export interface StoryRecoveryState {
  kind: StoryRecoveryKind;
  flag: string;
  storyId?: string;
  origin: StoryOrigin;
  isRetrying: boolean;
  retryFailed: boolean;
}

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

export type StoryValidationFailure =
  | 'invalid_response'
  | 'invalid_story_id'
  | 'empty_scenes'
  | 'invalid_scene'
  | 'missing_scene_id'
  | 'duplicate_scene_id'
  | 'invalid_next_scene'
  | 'invalid_choices'
  | 'invalid_choice_target';

export type StoryValidationResult =
  | { valid: true }
  | { valid: false; reason: 'invalid_response' | 'invalid_story'; detail: StoryValidationFailure };

/**
 * Strictly validates that a story event can be played cleanly from its initial scene
 * without silently completing on missing IDs, duplicates, or broken scene references.
 * Preserves legitimate visual-only, video, choice, PROMPT_NAME, END, and terminal scenes.
 */
export function validateStoryEvent(raw: unknown): StoryValidationResult {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { valid: false, reason: 'invalid_response', detail: 'invalid_response' };
  }
  const candidate = raw as { id?: unknown; scenes?: unknown };
  if (typeof candidate.id !== 'string' || candidate.id.trim().length === 0) {
    return { valid: false, reason: 'invalid_response', detail: 'invalid_story_id' };
  }
  if (!Array.isArray(candidate.scenes) || candidate.scenes.length === 0) {
    return { valid: false, reason: 'invalid_story', detail: 'empty_scenes' };
  }

  const sceneIds = new Set<string>();
  const scenes: Array<Record<string, unknown>> = [];

  for (const scene of candidate.scenes) {
    if (typeof scene !== 'object' || scene === null || Array.isArray(scene)) {
      return { valid: false, reason: 'invalid_story', detail: 'invalid_scene' };
    }
    const sceneObj = scene as Record<string, unknown>;
    const rawId = sceneObj.id;
    if (typeof rawId !== 'string' || rawId.trim().length === 0) {
      return { valid: false, reason: 'invalid_story', detail: 'missing_scene_id' };
    }
    const trimmedId = rawId.trim();
    if (sceneIds.has(trimmedId)) {
      return { valid: false, reason: 'invalid_story', detail: 'duplicate_scene_id' };
    }
    sceneIds.add(trimmedId);
    scenes.push(sceneObj);
  }

  for (const sceneObj of scenes) {
    const rawNext = sceneObj.nextSceneId;
    if (rawNext !== undefined && rawNext !== null) {
      if (typeof rawNext !== 'string') {
        return { valid: false, reason: 'invalid_story', detail: 'invalid_next_scene' };
      }
      const nextId = rawNext.trim();
      if (nextId.length > 0 && nextId !== 'END' && !sceneIds.has(nextId)) {
        return { valid: false, reason: 'invalid_story', detail: 'invalid_next_scene' };
      }
    }

    const rawChoices = sceneObj.choices;
    if (rawChoices !== undefined && rawChoices !== null) {
      if (!Array.isArray(rawChoices)) {
        return { valid: false, reason: 'invalid_story', detail: 'invalid_choices' };
      }
      for (const choice of rawChoices) {
        if (typeof choice !== 'object' || choice === null || Array.isArray(choice)) {
          return { valid: false, reason: 'invalid_story', detail: 'invalid_choices' };
        }
        const target = (choice as Record<string, unknown>).nextSceneId;
        if (typeof target !== 'string' || target.trim().length === 0) {
          return { valid: false, reason: 'invalid_story', detail: 'invalid_choice_target' };
        }
        const trimmedTarget = target.trim();
        if (trimmedTarget !== 'END' && !sceneIds.has(trimmedTarget)) {
          return { valid: false, reason: 'invalid_story', detail: 'invalid_choice_target' };
        }
      }
    }
  }

  return { valid: true };
}

/**
 * Classifies a raw response from `getStoryForTrigger` into an explicit contract.
 * Only strict JSON `null` means "confirmed no story exists". Undefined, empty/truncated
 * payloads, malformed objects, or stories with invalid scenes/references are treated as
 * recoverable errors so mandatory progression is never silently skipped.
 */
export function classifyStoryLookupResponse<
  TStory extends { id: string; scenes?: unknown[] } = { id: string; scenes?: unknown[] }
>(raw: unknown): StoryLookupResult<TStory> {
  if (raw === null) {
    return { status: 'none' };
  }
  const validation = validateStoryEvent(raw);
  if (!validation.valid) {
    return { status: 'error', reason: validation.reason };
  }
  return { status: 'found', story: raw as TStory };
}

export function classifyStoryLookupError(error: unknown): StoryLookupErrorReason {
  if (isTimeoutError(error)) return 'timeout';
  if (!error || typeof error !== 'object') return 'unknown';

  const errObj = error as { status?: unknown; code?: unknown; name?: unknown; message?: unknown };
  const message = typeof errObj.message === 'string' ? errObj.message : '';
  const code = typeof errObj.code === 'string' ? errObj.code.toLowerCase() : '';

  if (code === 'empty-response' || message === STORY_EMPTY_RESPONSE_ERROR) {
    return 'invalid_response';
  }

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
 * Only transient timeout and connectivity failures qualify for a single silent
 * automatic retry during mandatory progression story lookup.
 */
export function isRetryableStoryLookupError(reason: StoryLookupErrorReason): boolean {
  return reason === 'timeout' || reason === 'network';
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
 * Records a manually entered progression flag locally so exceptional location
 * access reflects immediately before the next Firestore snapshot arrives.
 */
export function applyManualProgressionFlagToCharacter(
  prev: Character | null,
  flag: string
): Character | null {
  if (!prev) return null;
  return {
    ...prev,
    manualProgressionFlags: [...new Set([...(prev.manualProgressionFlags || []), flag])],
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
  errorStage?: StoryRecoveryKind;
  errorReason?: StoryLookupErrorReason;
  error?: unknown;
}

/**
 * Executes the map-side progression step for the next persisted pending flag using
 * injectable persistence/story trigger callbacks so integration tests can verify
 * the exact production pipeline end to end.
 *
 * Strictly distinguishes:
 * - `apply_flag_error`: persisting `pendingFlag` into `storyFlags` failed (never queries story or finalizes).
 * - `load_story_error`: story lookup failed/timed out/returned invalid payload or scenes (keeps flag pending).
 * - `finalize_story_error`: saving completion failed after confirmed `null` (keeps flag pending).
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
  onProgressionError?: (
    stage: StoryRecoveryKind,
    flag: string,
    error: unknown,
    storyId?: string
  ) => void;
  onLookupStatusChange?: (isPending: boolean) => void;
  isStale?: () => boolean;
  skipUnlockAnimation?: boolean;
  autoRetryTransientErrors?: boolean;
}): Promise<ProcessPendingProgressionResult> {
  if (params.isStale?.()) {
    return {
      processed: false,
      status: 'stale',
      flag: null,
      unlockedLocationIds: [],
      storyTriggered: false,
    };
  }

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
  const willPlayUnlockAnimation =
    !params.skipUnlockAnimation &&
    !alreadyAppliedFlag &&
    unlockedLocations.length > 0 &&
    Boolean(params.onUnlockAnimation);

  const runStoryLookupOnce = async (
    flag: string
  ): Promise<StoryLookupResult<{ id: string; scenes?: unknown[] }>> => {
    try {
      const raw = await params.fetchStoryForFlag(flag);
      return isStoryLookupResult(raw)
        ? raw
        : classifyStoryLookupResponse<{ id: string; scenes?: unknown[] }>(raw);
    } catch (error) {
      return {
        status: 'error',
        reason: classifyStoryLookupError(error),
        error,
      };
    }
  };

  const runStoryLookup = async (
    flag: string
  ): Promise<StoryLookupResult<{ id: string; scenes?: unknown[] }>> => {
    params.onLookupStatusChange?.(true);
    try {
      let result = await runStoryLookupOnce(flag);
      if (params.isStale?.() || result.status === 'stale') {
        return { status: 'stale' };
      }
      if (
        params.autoRetryTransientErrors &&
        result.status === 'error' &&
        isRetryableStoryLookupError(result.reason)
      ) {
        result = await runStoryLookupOnce(flag);
        if (params.isStale?.() || result.status === 'stale') {
          return { status: 'stale' };
        }
      }
      return result;
    } finally {
      params.onLookupStatusChange?.(false);
    }
  };

  // Start read-only mandatory story lookup concurrently with unlock animation so
  // fast/null responses settle without adding sequential waiting. The story is never
  // displayed and the flag is never finalized until persistStoryFlag succeeds.
  const prefetchedLookupPromise = willPlayUnlockAnimation
    ? runStoryLookup(pendingFlag)
    : null;

  if (willPlayUnlockAnimation && params.onUnlockAnimation) {
    await params.onUnlockAnimation(unlockedLocations);
    if (params.isStale?.()) {
      return {
        processed: false,
        status: 'stale',
        flag: pendingFlag,
        unlockedLocationIds: [],
        storyTriggered: false,
      };
    }
  }

  if (!alreadyAppliedFlag) {
    try {
      await params.persistStoryFlag(pendingFlag);
    } catch (error) {
      if (params.isStale?.()) {
        return {
          processed: false,
          status: 'stale',
          flag: pendingFlag,
          unlockedLocationIds: [],
          storyTriggered: false,
        };
      }
      params.onProgressionError?.('apply_flag_error', pendingFlag, error);
      return {
        processed: false,
        status: 'error',
        flag: pendingFlag,
        unlockedLocationIds: unlockedLocations.map((l) => l.id),
        storyTriggered: false,
        errorStage: 'apply_flag_error',
        error,
      };
    }
  }

  if (params.isStale?.()) {
    return {
      processed: false,
      status: 'stale',
      flag: pendingFlag,
      unlockedLocationIds: [],
      storyTriggered: false,
    };
  }

  const lookupResult = prefetchedLookupPromise
    ? await prefetchedLookupPromise
    : await runStoryLookup(pendingFlag);

  if (params.isStale?.() || lookupResult.status === 'stale') {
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
    params.onProgressionError?.('load_story_error', pendingFlag, lookupResult.error);
    return {
      processed: false,
      status: 'error',
      flag: pendingFlag,
      unlockedLocationIds: unlockedLocations.map((l) => l.id),
      storyTriggered: false,
      errorStage: 'load_story_error',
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

  try {
    await params.finalizeFlag(pendingFlag);
  } catch (error) {
    if (params.isStale?.()) {
      return {
        processed: false,
        status: 'stale',
        flag: pendingFlag,
        unlockedLocationIds: [],
        storyTriggered: false,
      };
    }
    params.onProgressionError?.('finalize_story_error', pendingFlag, error);
    return {
      processed: false,
      status: 'error',
      flag: pendingFlag,
      unlockedLocationIds: unlockedLocations.map((l) => l.id),
      storyTriggered: false,
      errorStage: 'finalize_story_error',
      error,
    };
  }

  return {
    processed: true,
    status: 'completed',
    flag: pendingFlag,
    unlockedLocationIds: unlockedLocations.map((l) => l.id),
    storyTriggered: false,
  };
}

/**
 * Shared retry executor used by the map recovery modal's "Try again" button.
 * Reuses `processNextPendingMapProgression` directly for `apply_flag_error` and
 * `load_story_error`, and retries ONLY `finalizeFlag` for `finalize_story_error`.
 */
export async function executeStoryRecoveryRetry(params: {
  recovery: StoryRecoveryState;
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
  onProgressionError?: (
    stage: StoryRecoveryKind,
    flag: string,
    error: unknown,
    storyId?: string
  ) => void;
  isStale?: () => boolean;
  skipUnlockAnimation?: boolean;
}): Promise<ProcessPendingProgressionResult> {
  const { recovery } = params;

  if (params.isStale?.()) {
    return {
      processed: false,
      status: 'stale',
      flag: recovery.flag,
      unlockedLocationIds: [],
      storyTriggered: false,
    };
  }

  if (!(params.character.pendingProgressionFlags || []).includes(recovery.flag)) {
    return {
      processed: false,
      status: 'idle',
      flag: null,
      unlockedLocationIds: [],
      storyTriggered: false,
    };
  }

  // Only a finalize_story_error may retry finalizeFlag directly — preserving storyId if watched.
  if (recovery.kind === 'finalize_story_error') {
    try {
      await params.finalizeFlag(recovery.flag, recovery.storyId);
      return {
        processed: true,
        status: 'completed',
        flag: recovery.flag,
        unlockedLocationIds: [],
        storyTriggered: Boolean(recovery.storyId),
      };
    } catch (error) {
      if (params.isStale?.()) {
        return {
          processed: false,
          status: 'stale',
          flag: recovery.flag,
          unlockedLocationIds: [],
          storyTriggered: false,
        };
      }
      params.onProgressionError?.(
        'finalize_story_error',
        recovery.flag,
        error,
        recovery.storyId
      );
      return {
        processed: false,
        status: 'error',
        flag: recovery.flag,
        unlockedLocationIds: [],
        storyTriggered: Boolean(recovery.storyId),
        errorStage: 'finalize_story_error',
        error,
      };
    }
  }

  // For apply_flag_error (applies flag -> fetches story -> plays or finalizes)
  // and load_story_error (flag already applied -> re-fetches story without repeating unlock animation).
  return processNextPendingMapProgression({
    character: params.character,
    locations: params.locations,
    persistStoryFlag: params.persistStoryFlag,
    fetchStoryForFlag: params.fetchStoryForFlag,
    finalizeFlag: params.finalizeFlag,
    onUnlockAnimation: params.onUnlockAnimation,
    onStoryReady: params.onStoryReady,
    onStoryLookupError: params.onStoryLookupError,
    onProgressionError: params.onProgressionError,
    isStale: params.isStale,
    skipUnlockAnimation:
      params.skipUnlockAnimation ?? recovery.kind === 'load_story_error',
  });
}

/* -------------------------------------------------------------------------- */
/*  Story asset preloading with bounded timeout & stale cleanup               */
/* -------------------------------------------------------------------------- */

export const STORY_PRELOAD_TIMEOUT_MS = 6_000;

export type StoryAssetKind = 'image' | 'video' | 'audio' | 'other';

export interface StoryPreloadAsset {
  url: string;
  kind: StoryAssetKind;
  essential: boolean;
}

export interface StoryPreloadSummary {
  completed: boolean;
  stale: boolean;
  timedOutUrls: string[];
  failedDecorativeUrls: string[];
  failedEssentialUrls: string[];
}

export function classifyStoryAssetKind(url: string): StoryAssetKind {
  const cleanUrl = url.split('?')[0].split('#')[0].toLowerCase();
  if (/\.(jpeg|jpg|gif|png|svg|webp|avif)$/.test(cleanUrl)) return 'image';
  if (/\.(mp4|webm|mov|m4v)$/.test(cleanUrl)) return 'video';
  if (/\.(mp3|wav|ogg|m4a|aac)$/.test(cleanUrl)) return 'audio';
  return 'other';
}

/**
 * Extracts unique preloadable assets from story scenes.
 * Music, backgrounds, and sprites are treated as decorative so a transient audio/sprite
 * error never locks readable dialogue. Video URLs in video-only scenes (no text and no
 * fallback background image) are marked essential.
 */
export function collectStoryPreloadAssets(
  scenes: Array<{
    text?: string;
    videoUrl?: string;
    backgroundUrl?: string;
    speakerSprite?: string;
    musicUrl?: string;
  }>
): StoryPreloadAsset[] {
  const byUrl = new Map<string, StoryPreloadAsset>();
  const register = (url: string | undefined, kindHint: StoryAssetKind, essential: boolean) => {
    if (!url || typeof url !== 'string' || !url.trim()) return;
    const trimmed = url.trim();
    const detected = classifyStoryAssetKind(trimmed);
    const kind = detected === 'other' ? kindHint : detected;
    const existing = byUrl.get(trimmed);
    if (existing) {
      existing.essential = existing.essential || essential;
    } else {
      byUrl.set(trimmed, { url: trimmed, kind, essential });
    }
  };

  for (const scene of scenes) {
    const hasReadableText = typeof scene.text === 'string' && scene.text.trim().length > 0;
    const hasFallbackBg =
      typeof scene.backgroundUrl === 'string' && scene.backgroundUrl.trim().length > 0;
    const videoIsEssential = Boolean(scene.videoUrl) && !hasReadableText && !hasFallbackBg;

    register(scene.videoUrl, 'video', videoIsEssential);
    register(scene.backgroundUrl, 'image', false);
    register(scene.speakerSprite, 'image', false);
    register(scene.musicUrl, 'audio', false);
  }

  return Array.from(byUrl.values());
}

/**
 * Preloads story assets under a bounded timeout and AbortSignal.
 * Guarantees resolution even if an asset promise never settles, cleans up timers,
 * and distinguishes decorative vs essential failures without auto-completing stories.
 */
export async function preloadStoryAssetsWithTimeout(params: {
  assets: StoryPreloadAsset[];
  loadAsset: (asset: StoryPreloadAsset, signal: AbortSignal) => Promise<void>;
  timeoutMs?: number;
  signal?: AbortSignal;
  isStale?: () => boolean;
}): Promise<StoryPreloadSummary> {
  const {
    assets,
    loadAsset,
    timeoutMs = STORY_PRELOAD_TIMEOUT_MS,
    signal,
    isStale,
  } = params;

  const timedOutUrls: string[] = [];
  const failedDecorativeUrls: string[] = [];
  const failedEssentialUrls: string[] = [];

  if (assets.length === 0 || isStale?.() || signal?.aborted) {
    return {
      completed: !isStale?.() && !signal?.aborted,
      stale: Boolean(isStale?.() || signal?.aborted),
      timedOutUrls,
      failedDecorativeUrls,
      failedEssentialUrls,
    };
  }

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;

  const onExternalAbort = () => {
    controller.abort(signal?.reason);
  };
  if (signal) {
    if (signal.aborted) {
      controller.abort(signal.reason);
    } else {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const settledUrls = new Set<string>();

  const perAssetPromises = assets.map((asset) =>
    Promise.resolve()
      .then(() => loadAsset(asset, controller.signal))
      .then(
        () => {
          settledUrls.add(asset.url);
        },
        () => {
          settledUrls.add(asset.url);
          if (controller.signal.aborted || isStale?.()) return;
          if (asset.essential) {
            failedEssentialUrls.push(asset.url);
          } else {
            failedDecorativeUrls.push(asset.url);
          }
        }
      )
  );

  const timeoutPromise = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      for (const asset of assets) {
        if (!settledUrls.has(asset.url)) {
          timedOutUrls.push(asset.url);
          if (asset.essential) {
            failedEssentialUrls.push(asset.url);
          } else {
            failedDecorativeUrls.push(asset.url);
          }
        }
      }
      controller.abort();
      resolve('timeout');
    }, timeoutMs);
  });

  const abortPromise = new Promise<'aborted'>((resolve) => {
    if (controller.signal.aborted) {
      resolve('aborted');
      return;
    }
    controller.signal.addEventListener('abort', () => resolve('aborted'), { once: true });
  });

  try {
    await Promise.race([
      Promise.allSettled(perAssetPromises),
      timeoutPromise,
      abortPromise,
    ]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (signal) {
      signal.removeEventListener('abort', onExternalAbort);
    }
  }

  const stale = Boolean(isStale?.() || (signal?.aborted && !timedOut));
  return {
    completed: !stale,
    stale,
    timedOutUrls,
    failedDecorativeUrls,
    failedEssentialUrls,
  };
}
