/**
 * Shared run-isolation, stale-write protection, and read-timeout helpers.
 *
 * Keeps ordinary gameplay writes strictly scoped to the adventure (`runId`)
 * that originated them, while preserving compatibility with legacy characters
 * that do not yet carry a server-managed `runId`.
 */

export const STALE_RUN_TITLE = 'Your adventure has changed';
export const STALE_RUN_DESCRIPTION =
  'A new game was started in another tab or device. This result belongs to your previous adventure and cannot be saved.';
export const STALE_RUN_RETURN_LABEL = 'Return to World Map';
export const STALE_RUN_ACTION_MSG =
  'A new game was started in another tab or device. Please return to the World Map to continue your new adventure.';

export const LOAD_TIMEOUTS = {
  ESSENTIAL_MS: 15_000,
  ACCESS_GRANTS_MS: 5_000,
  STORY_MS: 5_000,
  PROGRESSION_STORY_MS: 15_000,
  GM_PANEL_MS: 15_000,
} as const;

export function normalizeRunId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Explicit runId match rule (no wildcard undefined allowed):
 * - (A, A) -> true
 * - (A, B) -> false
 * - (A, null) -> false
 * - (null, null) -> true (legacy compatibility)
 * - (null, B) -> false
 */
export function runIdsMatch(
  expectedRunId: string | null,
  actualRunId: string | null
): boolean {
  if (expectedRunId === null && actualRunId === null) return true;
  if (expectedRunId === null || actualRunId === null) return false;
  return expectedRunId === actualRunId;
}

export class StaleRunError extends Error {
  readonly code: 'stale_run' | 'missing_character';
  readonly expectedRunId: string | null;
  readonly actualRunId: string | null;

  constructor(
    code: 'stale_run' | 'missing_character',
    expectedRunId: string | null,
    actualRunId: string | null,
    message?: string
  ) {
    super(
      message ??
        (code === 'missing_character'
          ? 'Character document no longer exists.'
          : STALE_RUN_DESCRIPTION)
    );
    this.name = 'StaleRunError';
    this.code = code;
    this.expectedRunId = expectedRunId;
    this.actualRunId = actualRunId;
  }
}

export function isStaleRunError(err: unknown): err is StaleRunError {
  if (err instanceof StaleRunError) return true;
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { name?: unknown; code?: unknown };
  return (
    candidate.name === 'StaleRunError' ||
    candidate.code === 'stale_run' ||
    candidate.code === 'missing_character'
  );
}

export interface RunGuardDocSnapLike {
  exists: () => boolean;
  data: () => Record<string, unknown> | undefined;
}

export interface RunGuardTransactionLike<TRef> {
  get: (ref: TRef) => Promise<RunGuardDocSnapLike>;
  update: (ref: TRef, data: Record<string, unknown>) => void;
}

export interface UpdateCharacterIfRunMatchesCoreParams<TRef, TResult = void> {
  charRef: TRef;
  expectedRunId: string | null;
  runTransaction: <R>(fn: (tx: RunGuardTransactionLike<TRef>) => Promise<R>) => Promise<R>;
  /**
   * Builds the update payload strictly from the authoritative snapshot read inside
   * the transaction. Must be pure (no React state mutations or random reward generation)
   * because Firestore may retry transaction callbacks on contention.
   * Return `null` to skip writing without error.
   */
  updates:
    | Record<string, unknown>
    | ((currentData: Record<string, unknown>) => {
        data: Record<string, unknown>;
        result?: TResult;
      } | null);
}

/**
 * Atomically verifies that `characters/{uid}` still exists and carries the exact
 * `expectedRunId` before applying any progress/inventory/reward update.
 *
 * NOTE: Caller MUST pass an explicit `string | null` for `expectedRunId` (never `undefined`).
 */
export async function updateCharacterIfRunMatchesCore<TRef, TResult = void>(
  params: UpdateCharacterIfRunMatchesCoreParams<TRef, TResult>
): Promise<{ applied: boolean; result?: TResult; actualRunId: string | null }> {
  const { charRef, expectedRunId, runTransaction, updates } = params;
  const normalizedExpected = expectedRunId === null ? null : normalizeRunId(expectedRunId);

  return runTransaction(async (tx) => {
    const snap = await tx.get(charRef);
    if (!snap.exists()) {
      throw new StaleRunError('missing_character', normalizedExpected, null);
    }

    const currentData = snap.data() || {};
    const actualRunId = normalizeRunId(currentData.runId);
    if (!runIdsMatch(normalizedExpected, actualRunId)) {
      throw new StaleRunError('stale_run', normalizedExpected, actualRunId);
    }

    if (typeof updates === 'function') {
      const built = updates(currentData);
      if (!built) {
        return { applied: false, actualRunId };
      }
      tx.update(charRef, built.data);
      return { applied: true, result: built.result, actualRunId };
    }

    tx.update(charRef, updates);
    return { applied: true, actualRunId };
  });
}

export class TimeoutError extends Error {
  readonly code = 'timeout' as const;
  readonly label: string;
  readonly timeoutMs: number;

  constructor(label: string, timeoutMs: number) {
    super(`${label} timed out after ${timeoutMs}ms`);
    this.name = 'TimeoutError';
    this.label = label;
    this.timeoutMs = timeoutMs;
  }
}

export function isTimeoutError(err: unknown): err is TimeoutError {
  if (err instanceof TimeoutError) return true;
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { name?: unknown; code?: unknown };
  return candidate.name === 'TimeoutError' || candidate.code === 'timeout';
}

export interface CancellablePromise<T> {
  promise: Promise<T>;
  cancel: () => void;
}

/**
 * Wraps an async read operation with a bounded timeout and AbortController.
 * Always clears its timer on resolve, reject, timeout, or explicit `cancel()`.
 *
 * WARNING: Use ONLY for read/query operations — never wrap non-idempotent writes
 * whose server commit outcome could be ambiguous.
 */
export function withTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  label = 'Request'
): CancellablePromise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let settled = false;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const promise = new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      timer = null;
      const err = new TimeoutError(label, timeoutMs);
      controller.abort(err);
      reject(err);
    }, timeoutMs);

    Promise.resolve()
      .then(() => operation(controller.signal))
      .then(
        (value) => {
          if (settled) return;
          settled = true;
          clearTimer();
          resolve(value);
        },
        (err) => {
          if (settled) return;
          settled = true;
          clearTimer();
          reject(err);
        }
      );
  });

  const cancel = () => {
    if (settled) return;
    settled = true;
    clearTimer();
    controller.abort();
  };

  return { promise, cancel };
}

/**
 * Convenience helper for optional reads that must fail fast without throwing
 * or blocking ordinary play.
 */
export async function runWithTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  label: string
): Promise<T> {
  const handle = withTimeout(operation, timeoutMs, label);
  return handle.promise;
}
