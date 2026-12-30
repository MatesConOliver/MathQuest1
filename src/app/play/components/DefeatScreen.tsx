
import { useRouter } from "next/navigation";
import { GameIcon } from "@/components/GameIcon";

interface DefeatScreenProps {
  msg: string;
  onTryAgain: () => void;
  onReturnToMap?: () => void;
  tryAgainDisabled?: boolean;
  tryAgainDisabledReason?: string;
  pendingNotice?: string;
  returnDisabled?: boolean;
}

export function DefeatScreen({
  msg,
  onTryAgain,
  onReturnToMap,
  tryAgainDisabled = false,
  tryAgainDisabledReason = "Complete the upcoming story event before trying again.",
  pendingNotice,
  returnDisabled,
}: DefeatScreenProps) {
  const router = useRouter();

  const handleReturn = () => {
    if (onReturnToMap) {
      onReturnToMap();
    } else {
      const locId = typeof window !== 'undefined' ? sessionStorage.getItem('lastActiveLocationId') : null;
      router.push(locId ? `/map?locationId=${locId}` : "/map");
    }
  };

  return (
    <main className="min-h-screen flex flex-col items-center justify-center p-4 bg-red-50 dark:bg-gray-900 transition-colors">
      <div className="bg-white dark:bg-gray-800 dark:text-gray-100 p-8 rounded-3xl shadow-xl border-4 border-red-500 dark:border-red-600 text-center max-w-sm w-full space-y-6 animate-in zoom-in duration-300">
        <div className="flex justify-center text-6xl animate-pulse">
          <GameIcon name="defeat" fallback="💀" size={64} />
        </div>
        <div className="text-center">
          <h1 className="text-4xl font-black text-red-600 dark:text-red-500 uppercase tracking-widest drop-shadow-md">Defeat</h1>
          <p className="text-gray-500 dark:text-gray-400 font-bold mt-2 italic">&ldquo;You have fallen...&rdquo;</p>
        </div>
        <div className="bg-gray-100 dark:bg-gray-700/50 p-4 rounded-xl border border-gray-200 dark:border-gray-600">
           <p className="font-bold text-gray-500 dark:text-gray-400 text-xs uppercase mb-2">Outcome</p>
           <p className="font-bold text-gray-700 dark:text-gray-200">{msg || "HP Critical. Retreating to camp."}</p>
        </div>
        <div className="pt-4 flex flex-col gap-2">
          <button 
            onClick={handleReturn}
            disabled={returnDisabled ?? Boolean(pendingNotice)}
            className="w-full bg-gray-900 text-white hover:bg-black dark:bg-white dark:text-black dark:hover:bg-gray-200 py-4 rounded-xl font-bold text-xl hover:scale-105 transition-transform shadow-lg flex items-center justify-center gap-2 disabled:opacity-70 disabled:hover:scale-100"
          >
            <span>Return to Location</span>
            <GameIcon name="map" fallback="🗺️" size="md" />
          </button>
          {pendingNotice && (
            <p className="text-xs font-medium text-gray-500 dark:text-gray-400">
              {pendingNotice}
            </p>
          )}
          <button 
            type="button"
            disabled={tryAgainDisabled}
            onClick={() => {
              if (!tryAgainDisabled) onTryAgain();
            }}
            className={
              tryAgainDisabled
                ? "w-full bg-gray-100 text-gray-400 border border-gray-300 dark:bg-gray-800 dark:text-gray-500 dark:border-gray-700 py-2 rounded-xl font-bold text-md cursor-not-allowed"
                : "w-full bg-gray-200 text-gray-700 hover:bg-gray-300 dark:bg-gray-700 dark:text-gray-200 dark:hover:bg-gray-600 py-2 rounded-xl font-bold text-md transition-transform"
            }
          >
            Try Again
          </button>
          {tryAgainDisabled && tryAgainDisabledReason && (
            <p className="text-xs font-medium text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-700/50 rounded-lg px-3 py-2 leading-snug">
              {tryAgainDisabledReason}
            </p>
          )}
        </div>
      </div>
    </main>
  );
}
