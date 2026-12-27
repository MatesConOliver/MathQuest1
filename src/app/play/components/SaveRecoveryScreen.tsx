import { GameIcon } from '@/components/GameIcon';

interface SaveRecoveryScreenProps {
  outcome: 'win' | 'loss';
  isRetrying: boolean;
  retryFailed: boolean;
  onRetry: () => void;
}

export function SaveRecoveryScreen({
  outcome,
  isRetrying,
  retryFailed,
  onRetry,
}: SaveRecoveryScreenProps) {
  const isVictory = outcome === 'win';
  const mainBgClass = isVictory
    ? 'bg-yellow-50 dark:bg-gray-900'
    : 'bg-red-50 dark:bg-gray-900';
  const cardBorderClass = isVictory
    ? 'border-yellow-400 dark:border-yellow-600'
    : 'border-red-500 dark:border-red-600';
  const titleColorClass = isVictory
    ? 'text-yellow-700 dark:text-yellow-400'
    : 'text-red-600 dark:text-red-400';

  return (
    <main
      className={`min-h-screen flex flex-col items-center justify-center p-4 transition-colors ${mainBgClass}`}
    >
      <div
        className={`bg-white dark:bg-gray-800 dark:text-gray-100 p-8 rounded-3xl shadow-xl border-4 text-center max-w-sm w-full space-y-5 animate-in zoom-in duration-300 ${cardBorderClass}`}
      >
        <div className="flex justify-center text-6xl">
          <GameIcon name={isVictory ? 'victory' : 'defeat'} fallback={isVictory ? '🏆' : '💀'} size={64} />
        </div>

        <div className="space-y-2">
          <h1 className={`text-2xl font-black uppercase tracking-wide ${titleColorClass}`}>
            Your progress couldn&apos;t be saved
          </h1>
          <p className="text-sm font-bold text-gray-700 dark:text-gray-200">
            {isVictory
              ? "You won the battle, but we couldn't save your rewards."
              : "The battle is over, but we couldn't save your progress."}
          </p>
        </div>

        <div className="bg-gray-100 dark:bg-gray-700/50 p-4 rounded-xl border border-gray-200 dark:border-gray-600 space-y-2 text-sm text-gray-700 dark:text-gray-200">
          <p className="font-semibold">
            Check your internet connection and try again. You don&apos;t need to repeat the battle.
          </p>
        </div>

        <div
          role="alert"
          className="bg-amber-100 dark:bg-amber-900/40 border-2 border-amber-400 dark:border-amber-600 rounded-xl p-3 text-sm font-black text-amber-900 dark:text-amber-200"
        >
          Please don&apos;t refresh or close this page.
        </div>

        {retryFailed && !isRetrying && (
          <p
            role="status"
            className="text-sm font-bold text-red-700 dark:text-red-300 bg-red-100 dark:bg-red-900/40 border border-red-300 dark:border-red-700 rounded-xl p-3"
          >
            We still couldn&apos;t save your progress. Please check your connection and try again.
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
                <span>Saving your progress...</span>
              </>
            ) : (
              <span>Try saving again</span>
            )}
          </button>
        </div>
      </div>
    </main>
  );
}
