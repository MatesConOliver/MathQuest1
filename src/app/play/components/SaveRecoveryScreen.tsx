import { GameIcon } from '@/components/GameIcon';
import {
  BATTLE_LOCK_LOST_MSG,
  BATTLE_LOCK_LOST_TITLE,
  BATTLE_RESULT_CHECK_AGAIN_LABEL,
  BATTLE_RESULT_CHECKING_MSG,
  BATTLE_RESULT_UNCONFIRMED_MSG,
} from '@/lib/battleLock';
import {
  STALE_RUN_DESCRIPTION,
  STALE_RUN_RETURN_LABEL,
  STALE_RUN_TITLE,
} from '@/lib/characterRun';

interface SaveRecoveryScreenProps {
  outcome: 'win' | 'loss' | 'escape';
  variant?: 'save_error' | 'sync_error' | 'stale_run' | 'ownership_lost' | 'checking_result';
  isRetrying: boolean;
  retryFailed: boolean;
  onRetry: () => void;
  onReturnToMap?: () => void;
}

export function SaveRecoveryScreen({
  outcome,
  variant = 'save_error',
  isRetrying,
  retryFailed,
  onRetry,
  onReturnToMap,
}: SaveRecoveryScreenProps) {
  const isStaleRun = variant === 'stale_run';
  const isOwnershipLost = variant === 'ownership_lost';
  const isCheckingResult = variant === 'checking_result';
  const isSyncError = variant === 'sync_error';
  const isVictory = outcome === 'win';
  const isEscape = outcome === 'escape';

  const mainBgClass =
    isStaleRun || isOwnershipLost || isCheckingResult
      ? 'bg-amber-50 dark:bg-gray-900'
      : isSyncError
      ? 'bg-emerald-50 dark:bg-gray-900'
      : isVictory
      ? 'bg-yellow-50 dark:bg-gray-900'
      : 'bg-red-50 dark:bg-gray-900';
  const cardBorderClass =
    isStaleRun || isOwnershipLost || isCheckingResult
      ? 'border-amber-500 dark:border-amber-600'
      : isSyncError
      ? 'border-emerald-500 dark:border-emerald-600'
      : isVictory
      ? 'border-yellow-400 dark:border-yellow-600'
      : 'border-red-500 dark:border-red-600';
  const titleColorClass =
    isStaleRun || isOwnershipLost || isCheckingResult
      ? 'text-amber-700 dark:text-amber-400'
      : isSyncError
      ? 'text-emerald-700 dark:text-emerald-400'
      : isVictory
      ? 'text-yellow-700 dark:text-yellow-400'
      : 'text-red-600 dark:text-red-400';

  const iconName =
    isStaleRun || isOwnershipLost || isCheckingResult
      ? 'map'
      : isVictory
      ? 'victory'
      : isEscape
      ? 'escape'
      : 'defeat';
  const iconFallback =
    isStaleRun || isOwnershipLost
      ? '🗺️'
      : isCheckingResult
      ? '⏳'
      : isVictory
      ? '🏆'
      : isEscape
      ? '🏃'
      : '💀';

  if (isCheckingResult) {
    return (
      <main
        className={`min-h-screen flex flex-col items-center justify-center p-4 transition-colors ${mainBgClass}`}
      >
        <div
          className={`bg-white dark:bg-gray-800 dark:text-gray-100 p-8 rounded-3xl shadow-xl border-4 text-center max-w-sm w-full space-y-5 animate-in zoom-in duration-300 ${cardBorderClass}`}
        >
          <div className="flex justify-center text-6xl">
            <GameIcon name={iconName} fallback={iconFallback} size={64} />
          </div>

          <div className="space-y-2">
            <h1 className={`text-2xl font-black uppercase tracking-wide ${titleColorClass}`}>
              {isRetrying ? BATTLE_RESULT_CHECKING_MSG : 'Checking battle status'}
            </h1>
            <p className="text-sm font-bold text-gray-700 dark:text-gray-200">
              {isRetrying ? BATTLE_RESULT_CHECKING_MSG : BATTLE_RESULT_UNCONFIRMED_MSG}
            </p>
          </div>

          {!isRetrying && retryFailed && (
            <div className="pt-2">
              <button
                type="button"
                onClick={onRetry}
                className="w-full bg-gray-900 text-white hover:bg-black dark:bg-white dark:text-black dark:hover:bg-gray-200 py-4 rounded-xl font-bold text-lg transition-all shadow-lg flex items-center justify-center gap-2.5"
              >
                <span>{BATTLE_RESULT_CHECK_AGAIN_LABEL}</span>
              </button>
            </div>
          )}

          {isRetrying && (
            <div className="flex justify-center pt-2">
              <span
                aria-hidden="true"
                className="inline-block w-6 h-6 border-2 border-amber-600 border-t-transparent rounded-full animate-spin"
              />
            </div>
          )}
        </div>
      </main>
    );
  }

  if (isStaleRun || isOwnershipLost) {
    const title = isOwnershipLost ? BATTLE_LOCK_LOST_TITLE : STALE_RUN_TITLE;
    const description = isOwnershipLost ? BATTLE_LOCK_LOST_MSG : STALE_RUN_DESCRIPTION;
    return (
      <main
        className={`min-h-screen flex flex-col items-center justify-center p-4 transition-colors ${mainBgClass}`}
      >
        <div
          className={`bg-white dark:bg-gray-800 dark:text-gray-100 p-8 rounded-3xl shadow-xl border-4 text-center max-w-sm w-full space-y-5 animate-in zoom-in duration-300 ${cardBorderClass}`}
        >
          <div className="flex justify-center text-6xl">
            <GameIcon name={iconName} fallback={iconFallback} size={64} />
          </div>

          <div className="space-y-2">
            <h1 className={`text-2xl font-black uppercase tracking-wide ${titleColorClass}`}>
              {title}
            </h1>
            <p className="text-sm font-bold text-gray-700 dark:text-gray-200">
              {description}
            </p>
          </div>

          <div className="pt-2">
            <button
              type="button"
              onClick={onReturnToMap || onRetry}
              className="w-full bg-gray-900 text-white hover:bg-black dark:bg-white dark:text-black dark:hover:bg-gray-200 py-4 rounded-xl font-bold text-lg transition-all shadow-lg flex items-center justify-center gap-2.5"
            >
              <span>{STALE_RUN_RETURN_LABEL}</span>
            </button>
          </div>
        </div>
      </main>
    );
  }

  return (
    <main
      className={`min-h-screen flex flex-col items-center justify-center p-4 transition-colors ${mainBgClass}`}
    >
      <div
        className={`bg-white dark:bg-gray-800 dark:text-gray-100 p-8 rounded-3xl shadow-xl border-4 text-center max-w-sm w-full space-y-5 animate-in zoom-in duration-300 ${cardBorderClass}`}
      >
        <div className="flex justify-center text-6xl">
          <GameIcon name={iconName} fallback={iconFallback} size={64} />
        </div>

        <div className="space-y-2">
          <h1 className={`text-2xl font-black uppercase tracking-wide ${titleColorClass}`}>
            {isSyncError ? (
              'Your progress has been saved!'
            ) : (
              <>Your progress couldn&apos;t be saved</>
            )}
          </h1>
          <p className="text-sm font-bold text-gray-700 dark:text-gray-200">
            {isSyncError
              ? "We saved your battle result, but we couldn't update your character on this device."
              : isVictory
              ? "You won the battle, but we couldn't save your rewards."
              : "The battle is over, but we couldn't save your progress."}
          </p>
        </div>

        <div className="bg-gray-100 dark:bg-gray-700/50 p-4 rounded-xl border border-gray-200 dark:border-gray-600 space-y-2 text-sm text-gray-700 dark:text-gray-200">
          <p className="font-semibold">
            Check your internet connection and try again. You don&apos;t need to repeat the battle.
          </p>
        </div>

        {!isSyncError && (
          <div
            role="alert"
            className="bg-amber-100 dark:bg-amber-900/40 border-2 border-amber-400 dark:border-amber-600 rounded-xl p-3 text-sm font-black text-amber-900 dark:text-amber-200"
          >
            Please don&apos;t refresh or close this page.
          </div>
        )}

        {retryFailed && !isRetrying && (
          <p
            role="status"
            className="text-sm font-bold text-red-700 dark:text-red-300 bg-red-100 dark:bg-red-900/40 border border-red-300 dark:border-red-700 rounded-xl p-3"
          >
            {isSyncError ? (
              <>We still couldn&apos;t update your character on this device. Please check your connection and try again.</>
            ) : (
              <>We still couldn&apos;t save your progress. Please check your connection and try again.</>
            )}
          </p>
        )}

        <div className="pt-2">
          <button
            type="button"
            onClick={onRetry}
            disabled={isRetrying}
            className="w-full bg-gray-900 text-white hover:bg-black disabled:opacity-70 disabled:cursor-not-allowed dark:bg-white dark:text-black dark:hover:bg-gray-200 py-4 rounded-xl font-bold text-lg transition-all shadow-lg flex items-center justify-center gap-2.5"
          >
            {isRetrying ? (
              <>
                <span
                  aria-hidden="true"
                  className="inline-block w-5 h-5 border-2 border-current border-t-transparent rounded-full animate-spin"
                />
                <span>{isSyncError ? 'Updating your character...' : 'Saving your progress...'}</span>
              </>
            ) : (
              <span>{isSyncError ? 'Update my character' : 'Try saving again'}</span>
            )}
          </button>
        </div>
      </div>
    </main>
  );
}
