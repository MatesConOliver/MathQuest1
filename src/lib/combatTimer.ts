import { getFactorPercentBonus } from './gameStats';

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
  /** True once timeout has already fired for this question instance. */
  timedOut: boolean;
  /** True once any answer / skip / timeout has been accepted for this question instance. */
  answered: boolean;
}

export interface TimeConsumableBonus {
  flatSeconds?: number;
  multFactor?: number;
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
  const pct =
    typeof phase2SpeedPercent === 'number' && Number.isFinite(phase2SpeedPercent)
      ? Math.max(0, phase2SpeedPercent)
      : 25;
  return 1 + pct / 100;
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
      lastWallMs: synced.state.timedOut ? null : nowMs,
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
 * Handles throttled/backgrounded tabs accurately and triggers timeout at most once.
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
  nowMs: number
): ActiveQuestionTimerState {
  const paused = pauseQuestionTimer(state, nowMs);
  return {
    ...paused.state,
    answered: true,
    lastWallMs: null,
  };
}

/**
 * Applies a time consumable ONLY to the currently active question.
 * - First flushes elapsed time so elapsed progress is never reset.
 * - Flat bonus adds directly to remaining time (seconds).
 * - Percent bonus (factor convention, e.g. 1.1 => +10%) is calculated off this question's
 *   IMMUTABLE initialEffectiveSeconds (non-compounding across successive consumables).
 * - Does NOT alter initialEffectiveSeconds or future questions or damage variable x.
 */
export function applyTimeConsumableToActiveQuestion(
  state: ActiveQuestionTimerState,
  bonus: TimeConsumableBonus,
  nowMs: number
): { state: ActiveQuestionTimerState; addedSeconds: number; displaySeconds: number } {
  const wasRunning = state.lastWallMs !== null;
  const synced = wasRunning ? syncQuestionTimer(state, nowMs).state : state;

  const flatSeconds =
    typeof bonus.flatSeconds === 'number' && Number.isFinite(bonus.flatSeconds)
      ? bonus.flatSeconds
      : 0;
  const pctBonus = getFactorPercentBonus(bonus.multFactor);
  const pctSeconds = pctBonus !== 0 ? Math.round(synced.initialEffectiveSeconds * pctBonus) : 0;
  const addedSeconds = Math.round(flatSeconds + pctSeconds);

  const nextRemainingMs = Math.max(0, synced.remainingGameMs + addedSeconds * 1000);
  const nextState: ActiveQuestionTimerState = {
    ...synced,
    remainingGameMs: nextRemainingMs,
    lastWallMs: wasRunning && !synced.answered && !synced.timedOut ? nowMs : null,
  };

  return {
    state: nextState,
    addedSeconds,
    displaySeconds: getTimerDisplaySeconds(nextState),
  };
}
