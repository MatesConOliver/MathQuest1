import { getFactorPercentBonus } from './gameStats';

export type QuestionResolutionKind = 'answered' | 'skipped' | 'timeout';

export interface ActiveQuestionTimerState {
  /** Monotonic per-question presentation ID (distinguishes repeated question IDs and restarts). */
  instanceId: number;
  /** Initial effective time in integer seconds when this question started. Immutable for % consumables. */
  initialEffectiveSeconds: number;
  /** Remaining game-time in milliseconds (may exceed initialEffectiveSeconds * 1000 after a consumable). */
  remainingGameMs: number;
  /** Wall-clock timestamp (ms) when the timer last synced, or null while paused. */
  lastWallMs: number | null;
  /** Current clock consumption rate (1.0 normal, 1.25 for +25% faster Phase 2). */
  speedMultiplier: number;
  /** True once timeout has been detected for this question instance (may still be awaiting resolution). */
  timedOut: boolean;
  /** True once any answer / skip / timeout has been finalized for this question instance. */
  answered: boolean;
  /** Exact terminal resolution kind once finalized, or null while unresolved. */
  resolution?: QuestionResolutionKind | null;
}

export interface TimeConsumableBonus {
  flatSeconds?: number;
  multFactor?: number;
}

export interface QuestionActionResolution {
  accepted: boolean;
  reason: QuestionResolutionKind | 'already_resolved' | 'stale_instance' | 'not_expired' | 'paused';
  state: ActiveQuestionTimerState;
  displaySeconds: number;
  effectiveChoiceIndex: number | null;
}

export interface ConsumableTimerValidation {
  allowed: boolean;
  expired: boolean;
  reason?: 'already_resolved' | 'expired' | 'inactive';
  state: ActiveQuestionTimerState;
  displaySeconds: number;
}

export interface TimeConsumableResult {
  applied: boolean;
  expired: boolean;
  reason?: 'already_resolved' | 'expired' | 'inactive';
  state: ActiveQuestionTimerState;
  addedSeconds: number;
  displaySeconds: number;
}

/**
 * Resolves Phase 2 timer speed-up percentage (default 25%, preserves explicit 0%).
 */
export function resolvePhase2SpeedPercent(phase2SpeedPercent?: number | null): number {
  return typeof phase2SpeedPercent === 'number' && Number.isFinite(phase2SpeedPercent)
    ? Math.max(0, phase2SpeedPercent)
    : 25;
}

/**
 * Validates GM Phase 2 speed input (0..100 inclusive).
 * - Empty / null / undefined => valid default 25 (never silently coerced to 0).
 * - Explicit 0 => valid 0.
 * - Out-of-range or non-finite => invalid with user-facing error message.
 */
export function parsePhase2SpeedInput(
  raw: string | number | null | undefined
): { valid: boolean; value: number; error?: string } {
  if (raw === null || raw === undefined) {
    return { valid: true, value: 25 };
  }
  if (typeof raw === 'string' && raw.trim() === '') {
    return { valid: true, value: 25 };
  }
  const num = typeof raw === 'number' ? raw : Number(raw.trim());
  if (!Number.isFinite(num) || num < 0 || num > 100) {
    return {
      valid: false,
      value: 25,
      error: 'Phase 2 speed must be a number between 0% and 100%.',
    };
  }
  return { valid: true, value: resolvePhase2SpeedPercent(num) };
}

/**
 * Computes Phase 2 timer consumption rate (e.g. 25 => 1.25x faster clock).
 * Applies to real-time consumption rate only, never mutates initialEffectiveSeconds.
 */
export function resolveClockSpeedMultiplier(
  isPhase2: boolean,
  phase2SpeedPercent?: number | null
): number {
  if (!isPhase2) return 1;
  return 1 + resolvePhase2SpeedPercent(phase2SpeedPercent) / 100;
}

/**
 * Initializes a brand-new question timer state.
 */
export function createQuestionTimerState(
  instanceId: number,
  effectiveSeconds: number,
  speedMultiplier = 1
): ActiveQuestionTimerState {
  const safeSeconds = Math.max(1, Math.round(Number.isFinite(effectiveSeconds) ? effectiveSeconds : 30));
  const safeSpeed = Number.isFinite(speedMultiplier) && speedMultiplier > 0 ? speedMultiplier : 1;
  return {
    instanceId,
    initialEffectiveSeconds: safeSeconds,
    remainingGameMs: safeSeconds * 1000,
    lastWallMs: null,
    speedMultiplier: safeSpeed,
    timedOut: false,
    answered: false,
    resolution: null,
  };
}

/**
 * Converts remaining game milliseconds into display integer seconds.
 */
export function getTimerDisplaySeconds(state: ActiveQuestionTimerState): number {
  return Math.max(0, Math.ceil(state.remainingGameMs / 1000));
}

/**
 * Starts or resumes ticking from `nowMs` without resetting elapsed time.
 */
export function resumeQuestionTimer(
  state: ActiveQuestionTimerState,
  nowMs: number,
  speedMultiplier?: number
): ActiveQuestionTimerState {
  const nextSpeed =
    typeof speedMultiplier === 'number' && Number.isFinite(speedMultiplier) && speedMultiplier > 0
      ? speedMultiplier
      : state.speedMultiplier;
  if (state.lastWallMs !== null) {
    const synced = syncQuestionTimer(state, nowMs);
    return {
      ...synced.state,
      speedMultiplier: nextSpeed,
      lastWallMs: synced.state.timedOut || synced.state.answered ? null : nowMs,
    };
  }
  return {
    ...state,
    speedMultiplier: nextSpeed,
    lastWallMs: state.timedOut || state.answered ? null : nowMs,
  };
}

/**
 * Synchronizes remaining game time with wall-clock time `nowMs`.
 * Handles throttled/backgrounded tabs accurately and triggers timeout detection at most once.
 */
export function syncQuestionTimer(
  state: ActiveQuestionTimerState,
  nowMs: number
): { state: ActiveQuestionTimerState; displaySeconds: number; justTimedOut: boolean } {
  if (state.lastWallMs === null || state.answered || state.timedOut) {
    return {
      state,
      displaySeconds: getTimerDisplaySeconds(state),
      justTimedOut: false,
    };
  }

  const elapsedRealMs = Math.max(0, nowMs - state.lastWallMs);
  const elapsedGameMs = elapsedRealMs * state.speedMultiplier;
  const remainingGameMs = Math.max(0, state.remainingGameMs - elapsedGameMs);
  const displaySeconds = Math.max(0, Math.ceil(remainingGameMs / 1000));
  const hitZero = remainingGameMs <= 0;

  const nextState: ActiveQuestionTimerState = {
    ...state,
    remainingGameMs,
    lastWallMs: hitZero ? null : nowMs,
    timedOut: hitZero ? true : state.timedOut,
  };

  return {
    state: nextState,
    displaySeconds,
    justTimedOut: hitZero,
  };
}

/**
 * Pauses the timer cleanly after flushing elapsed time up to `nowMs`.
 */
export function pauseQuestionTimer(
  state: ActiveQuestionTimerState,
  nowMs: number
): { state: ActiveQuestionTimerState; displaySeconds: number } {
  const synced = syncQuestionTimer(state, nowMs);
  return {
    state: { ...synced.state, lastWallMs: null },
    displaySeconds: synced.displaySeconds,
  };
}

/**
 * Marks the active question as answered/resolved so neither timeout nor duplicate answers can fire.
 */
export function markQuestionTimerAnswered(
  state: ActiveQuestionTimerState,
  nowMs: number,
  resolution: QuestionResolutionKind = 'answered'
): ActiveQuestionTimerState {
  const paused = pauseQuestionTimer(state, nowMs);
  return {
    ...paused.state,
    answered: true,
    lastWallMs: null,
    resolution,
  };
}

/**
 * Atomically resolves a requested player/timeout action against real wall-clock time.
 * Guarantees at most one terminal outcome per question instance and ensures any action
 * attempted at or after the deadline resolves strictly as timeout (-1).
 */
export function resolveQuestionAction(
  state: ActiveQuestionTimerState,
  requestedChoiceIndex: number,
  nowMs: number,
  options?: { expectedInstanceId?: number; isPaused?: boolean }
): QuestionActionResolution {
  if (
    options?.expectedInstanceId !== undefined &&
    state.instanceId !== options.expectedInstanceId
  ) {
    return {
      accepted: false,
      reason: 'stale_instance',
      state,
      displaySeconds: getTimerDisplaySeconds(state),
      effectiveChoiceIndex: null,
    };
  }

  if (state.answered) {
    return {
      accepted: false,
      reason: 'already_resolved',
      state,
      displaySeconds: getTimerDisplaySeconds(state),
      effectiveChoiceIndex: null,
    };
  }

  if (options?.isPaused) {
    return {
      accepted: false,
      reason: 'paused',
      state,
      displaySeconds: getTimerDisplaySeconds(state),
      effectiveChoiceIndex: null,
    };
  }

  const synced = syncQuestionTimer(state, nowMs);
  const isExpired = synced.state.timedOut || synced.state.remainingGameMs <= 0;

  if (isExpired) {
    const resolvedState: ActiveQuestionTimerState = {
      ...synced.state,
      remainingGameMs: 0,
      lastWallMs: null,
      timedOut: true,
      answered: true,
      resolution: 'timeout',
    };
    return {
      accepted: true,
      reason: 'timeout',
      state: resolvedState,
      displaySeconds: 0,
      effectiveChoiceIndex: -1,
    };
  }

  if (requestedChoiceIndex === -1) {
    return {
      accepted: false,
      reason: 'not_expired',
      state: synced.state,
      displaySeconds: synced.displaySeconds,
      effectiveChoiceIndex: null,
    };
  }

  const resolution: QuestionResolutionKind = requestedChoiceIndex === -2 ? 'skipped' : 'answered';
  const resolvedState: ActiveQuestionTimerState = {
    ...synced.state,
    lastWallMs: null,
    answered: true,
    resolution,
  };
  return {
    accepted: true,
    reason: resolution,
    state: resolvedState,
    displaySeconds: synced.displaySeconds,
    effectiveChoiceIndex: requestedChoiceIndex,
  };
}

/**
 * Validates whether a consumable may be used on the currently active question.
 * Syncs with real wall-clock time so expired questions cannot accept potions/consumables.
 */
export function validateActiveQuestionForConsumable(
  state: ActiveQuestionTimerState,
  nowMs: number
): ConsumableTimerValidation {
  if (state.answered) {
    return {
      allowed: false,
      expired: state.timedOut || state.remainingGameMs <= 0,
      reason: 'already_resolved',
      state,
      displaySeconds: getTimerDisplaySeconds(state),
    };
  }

  if (state.timedOut || state.remainingGameMs <= 0) {
    const expiredState: ActiveQuestionTimerState = {
      ...state,
      remainingGameMs: 0,
      lastWallMs: null,
      timedOut: true,
    };
    return {
      allowed: false,
      expired: true,
      reason: 'expired',
      state: expiredState,
      displaySeconds: 0,
    };
  }

  if (state.lastWallMs === null) {
    return {
      allowed: false,
      expired: false,
      reason: 'inactive',
      state,
      displaySeconds: getTimerDisplaySeconds(state),
    };
  }

  const synced = syncQuestionTimer(state, nowMs);
  if (synced.state.timedOut || synced.state.remainingGameMs <= 0) {
    return {
      allowed: false,
      expired: true,
      reason: 'expired',
      state: synced.state,
      displaySeconds: 0,
    };
  }

  return {
    allowed: true,
    expired: false,
    state: synced.state,
    displaySeconds: synced.displaySeconds,
  };
}

/**
 * Applies a time consumable ONLY to the currently active, unexpired, running question.
 * - First validates and flushes elapsed time so expired/resolved/inactive timers cannot reactivate.
 * - Flat bonus adds directly to remaining time (seconds).
 * - Percent bonus (factor convention, e.g. 1.1 => +10%) is calculated off this question's
 *   IMMUTABLE initialEffectiveSeconds (non-compounding across successive consumables).
 * - Does NOT alter initialEffectiveSeconds or future questions or damage variable x.
 */
export function applyTimeConsumableToActiveQuestion(
  state: ActiveQuestionTimerState,
  bonus: TimeConsumableBonus,
  nowMs: number
): TimeConsumableResult {
  const validation = validateActiveQuestionForConsumable(state, nowMs);
  if (!validation.allowed) {
    return {
      applied: false,
      expired: validation.expired,
      reason: validation.reason,
      state: validation.state,
      addedSeconds: 0,
      displaySeconds: validation.displaySeconds,
    };
  }

  const synced = validation.state;
  const flatSeconds =
    typeof bonus.flatSeconds === 'number' && Number.isFinite(bonus.flatSeconds)
      ? bonus.flatSeconds
      : 0;
  const pctBonus = getFactorPercentBonus(bonus.multFactor);
  const pctSeconds = pctBonus !== 0 ? Math.round(synced.initialEffectiveSeconds * pctBonus) : 0;
  const addedSeconds = Math.round(flatSeconds + pctSeconds);

  const nextRemainingMs = Math.max(0, synced.remainingGameMs + addedSeconds * 1000);
  const hitZero = nextRemainingMs <= 0;
  const nextState: ActiveQuestionTimerState = {
    ...synced,
    remainingGameMs: nextRemainingMs,
    lastWallMs: hitZero ? null : nowMs,
    timedOut: hitZero ? true : synced.timedOut,
  };

  return {
    applied: true,
    expired: hitZero,
    state: nextState,
    addedSeconds,
    displaySeconds: getTimerDisplaySeconds(nextState),
  };
}
