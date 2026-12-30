
import { useState } from "react";
import { Character } from "@/types/game";
import { GameIcon } from "@/components/GameIcon";
import { EarnedPkmReward } from "../hooks/useBattle";
import { FIRST_VICTORY_FIGHT_AGAIN_DISABLED_MSG } from "@/lib/battleResolution";
import { BATTLE_VICTORY_SAVED_NO_DETAILS_MSG } from "@/lib/battleLock";
import type { GrantedLootDisplayItem } from "@/lib/encounterLoot";
import type { ClaimedPendingStoryRewardsSummary } from "@/lib/storyRewards";

interface VictoryScreenProps {
  character: Character | null;
  levelUpData: { oldLvl: number, newLvl: number, hpGain: number, pointsGain: number } | null;
  lootDrops: string[];
  lootItems?: GrantedLootDisplayItem[];
  claimedManualStoryRewards?: ClaimedPendingStoryRewardsSummary | null;
  onFightAgain: () => void;
  onReturnToMap: () => void;
  xpReward: number;
  goldReward: number;
  skillGains: {[key: string]: number} | null;
  earnedPkmReward?: EarnedPkmReward | null;
  levelUpPkmRewards?: EarnedPkmReward[];
  fightAgainDisabled?: boolean;
  fightAgainDisabledReason?: string;
  confirmedWithoutDetails?: boolean;
  pendingNotice?: string;
  returnDisabled?: boolean;
}

export function VictoryScreen({
  character,
  levelUpData,
  lootDrops,
  lootItems,
  claimedManualStoryRewards,
  onFightAgain,
  onReturnToMap,
  xpReward,
  goldReward,
  skillGains,
  earnedPkmReward,
  levelUpPkmRewards = [],
  fightAgainDisabled = false,
  fightAgainDisabledReason = FIRST_VICTORY_FIGHT_AGAIN_DISABLED_MSG,
  confirmedWithoutDetails = false,
  pendingNotice,
  returnDisabled,
}: VictoryScreenProps) {
  const [copiedPkmCode, setCopiedPkmCode] = useState(false);
  const [copiedMilestoneId, setCopiedMilestoneId] = useState<string | null>(null);
  const data = levelUpData as any;

  const hpGain = data?.hpGain || 0;
  
  return (
    <main className="min-h-screen flex flex-col items-center justify-center p-4 bg-yellow-50 dark:bg-gray-900 transition-colors">
      <div className="bg-white dark:bg-gray-800 dark:text-gray-100 p-8 rounded-3xl shadow-xl border-4 border-yellow-400 dark:border-yellow-600 text-center max-w-sm w-full space-y-6 animate-in zoom-in duration-300">
        <div className="flex justify-center text-6xl animate-bounce">
          <GameIcon name="victory" fallback="🎉" size={64} />
        </div>
        <div className="text-center">
          <h1 className="text-4xl font-black text-yellow-600 dark:text-yellow-400 uppercase tracking-widest drop-shadow-sm">Victory!</h1>
          <p className="text-gray-500 dark:text-gray-400 font-bold mt-2 uppercase text-sm tracking-tighter">Level {character?.level || 1}</p>
        </div>

        {confirmedWithoutDetails ? (
          <div className="bg-yellow-50 dark:bg-yellow-900/20 rounded-xl p-4 border border-yellow-200 dark:border-yellow-700/50 text-center">
            <p className="font-bold text-gray-700 dark:text-gray-200 text-sm">
              {BATTLE_VICTORY_SAVED_NO_DETAILS_MSG}
            </p>
          </div>
        ) : (
        <div className="bg-yellow-50 dark:bg-yellow-900/20 rounded-xl p-4 border border-yellow-200 dark:border-yellow-700/50 space-y-2 text-left">
            <div className="font-bold text-yellow-800 dark:text-yellow-200 uppercase text-xs tracking-wider mb-2 text-center">Rewards</div>
            <div className="flex justify-between items-center px-2">
                <span className="font-bold text-gray-600 dark:text-gray-400">XP Gained</span>
                <span className="font-bold text-blue-600 dark:text-blue-400 text-lg flex items-center gap-1.5">
                  <GameIcon name="xp" fallback="⭐" size="md" /> +{xpReward}
                </span>
            </div>
            <div className="flex justify-between items-center px-2">
                <span className="font-bold text-gray-600 dark:text-gray-400">Gold Found</span>
                <span className="font-bold text-yellow-600 dark:text-yellow-400 text-lg flex items-center gap-1.5">
                  <GameIcon name="gold" fallback="🪙" size="md" /> +{goldReward}
                </span>
            </div>
            {skillGains && Object.keys(skillGains).length > 0 && (
                <div className="pt-1">
                    <div className="font-bold text-gray-500 dark:text-gray-400 text-xs px-2">Skill Gains</div>
                    {Object.entries(skillGains).map(([skill, value]) => (
                        <div className="flex justify-between items-center px-2 text-sm" key={skill}>
                            <span className="text-gray-500 dark:text-gray-300 capitalize">{skill.replace(/([A-Z])/g, ' $1')}</span>
                            <span className="font-semibold text-purple-500 dark:text-purple-400">+{value}</span>
                        </div>
                    ))}
                </div>
            )}
        </div>
        )}

        {data?.newLvl > data?.oldLvl && (
          <div className="bg-yellow-50 dark:bg-yellow-900/20 rounded-xl p-4 border border-yellow-200 dark:border-yellow-700/50 space-y-3">
              <div className="font-bold text-yellow-800 dark:text-yellow-200 uppercase text-xs tracking-wider mb-2">Level Up Bonuses</div>
              <div className="flex justify-between items-center px-4">
                <span className="font-bold text-gray-600 dark:text-gray-400">Max Health</span>
                <span className="font-black text-green-600 dark:text-green-400 text-xl flex items-center gap-1.5">+{hpGain} <GameIcon name="hp" fallback="💚" size="md" /></span>
              </div>
              <div className="flex justify-between items-center px-4 bg-yellow-100 dark:bg-yellow-800/30 rounded-lg py-2">
                <span className="font-bold text-gray-700 dark:text-gray-300">Upgrade Points</span>
                <span className="font-black text-yellow-700 dark:text-yellow-400 text-xl">+{data.pointsGain} 🆙</span>
              </div>
              {levelUpPkmRewards.length > 0 && (
                <div className="space-y-2 pt-2 border-t border-yellow-200 dark:border-yellow-700/50">
                  {levelUpPkmRewards.map((reward) => (
                    <div key={reward.activityId} className="bg-gradient-to-r from-purple-100 via-indigo-50 to-purple-100 dark:from-purple-950/60 dark:via-indigo-950/50 dark:to-purple-950/60 rounded-xl p-3 border border-purple-400 dark:border-purple-600 space-y-1.5 text-center">
                      <div className="text-[11px] font-black uppercase tracking-wider text-purple-700 dark:text-purple-300">
                        🏆 {reward.activityName}
                      </div>
                      <div className="bg-white/90 dark:bg-black/60 px-2 py-1 rounded-lg border border-purple-300 dark:border-purple-700 font-mono font-black text-xs tracking-wider text-purple-900 dark:text-purple-200 select-all break-all">
                        {reward.code}
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          if (typeof navigator !== 'undefined' && navigator.clipboard) {
                            navigator.clipboard.writeText(reward.code);
                            setCopiedMilestoneId(reward.activityId);
                            setTimeout(() => setCopiedMilestoneId(null), 2500);
                          }
                        }}
                        className="w-full py-1 px-2.5 rounded-lg text-[11px] font-bold transition-all active:scale-95 bg-purple-600 hover:bg-purple-500 text-white shadow-sm"
                      >
                        {copiedMilestoneId === reward.activityId ? '✓ Copied!' : '📋 Copy Milestone Code'}
                      </button>
                    </div>
                  ))}
                </div>
              )}
              <div className="text-[10px] text-center text-gray-400 italic">Visit Character Page to spend points!</div>
          </div>
        )}
        
        {claimedManualStoryRewards &&
          (claimedManualStoryRewards.xpGain > 0 ||
            claimedManualStoryRewards.goldGain > 0 ||
            claimedManualStoryRewards.storyFlags.length > 0) && (
            <div className="text-xs font-semibold text-indigo-800 dark:text-indigo-200 bg-indigo-50 dark:bg-indigo-950/40 border border-indigo-200 dark:border-indigo-700/50 rounded-xl px-3 py-2">
              Story reward unlocked and included in your totals above.
            </div>
          )}

        {(lootItems && lootItems.length > 0) ? (
          <div className="bg-gray-100 dark:bg-gray-700/70 p-3 rounded-xl space-y-2 text-left">
            <div className="text-xs font-bold uppercase tracking-wider text-gray-500 dark:text-gray-300 text-center">
              Items Found
            </div>
            <div className="flex flex-wrap justify-center gap-2">
              {lootItems.map((item, idx) => (
                <div
                  key={`${item.itemId}-${idx}`}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-600 px-2.5 py-1 text-xs font-bold text-gray-800 dark:text-gray-100 shadow-sm"
                >
                  {item.imageUrl ? (
                    <img
                      src={item.imageUrl}
                      alt={item.name}
                      className="h-5 w-5 rounded object-cover"
                    />
                  ) : (
                    <span>{item.isKeyItem ? '🔑' : '🎁'}</span>
                  )}
                  <span>{item.name}</span>
                  {item.isKeyItem && (
                    <span className="text-[10px] font-black uppercase text-amber-700 dark:text-amber-300">
                      Key
                    </span>
                  )}
                </div>
              ))}
            </div>
          </div>
        ) : (
          lootDrops.length > 0 && (
            <div className="text-sm font-bold text-gray-500 dark:text-gray-300 bg-gray-100 dark:bg-gray-700 p-2 rounded">
              Found: {lootDrops.join(", ")}
            </div>
          )
        )}

        {earnedPkmReward && (
          <div className="bg-gradient-to-r from-purple-100 via-indigo-50 to-purple-100 dark:from-purple-950/60 dark:via-indigo-950/50 dark:to-purple-950/60 rounded-2xl p-4 border-2 border-purple-400 dark:border-purple-600 shadow-md space-y-2.5 text-center">
            <div className="flex items-center justify-center gap-1.5 text-xs font-black uppercase tracking-wider text-purple-700 dark:text-purple-300">
              <span className="text-base">🏆</span>
              <span>Pokemáticos Achievement!</span>
            </div>
            <div className="text-xs font-bold text-gray-900 dark:text-white truncate">
              {earnedPkmReward.activityName}
            </div>
            <div className="bg-white/90 dark:bg-black/60 px-2.5 py-1.5 rounded-xl border border-purple-300 dark:border-purple-700 font-mono font-black text-xs sm:text-sm tracking-wider text-purple-900 dark:text-purple-200 select-all break-all">
              {earnedPkmReward.code}
            </div>
            <button
              type="button"
              onClick={() => {
                if (typeof navigator !== 'undefined' && navigator.clipboard) {
                  navigator.clipboard.writeText(earnedPkmReward.code);
                  setCopiedPkmCode(true);
                  setTimeout(() => setCopiedPkmCode(false), 2500);
                }
              }}
              className="w-full py-1.5 px-3 rounded-lg text-xs font-bold transition-all active:scale-95 bg-purple-600 hover:bg-purple-500 text-white shadow-sm flex items-center justify-center gap-1.5"
            >
              {copiedPkmCode ? '✓ Copied to Clipboard!' : '📋 Copy Reward Code'}
            </button>
            <p className="text-[10px] text-gray-500 dark:text-gray-400">
              Saved to your <span className="font-bold text-purple-700 dark:text-purple-300">Achievement Log</span> in your backpack.
            </p>
          </div>
        )}

        <div className="pt-4 flex flex-col gap-2">
          <button 
            type="button"
            onClick={onReturnToMap}
            disabled={returnDisabled ?? Boolean(pendingNotice)}
            className="w-full bg-black text-white hover:bg-gray-800 dark:bg-white dark:text-black dark:hover:bg-gray-200 py-4 rounded-xl font-bold text-xl hover:scale-105 transition-transform shadow-lg disabled:opacity-70 disabled:hover:scale-100"
          >
            Collect Loot & Return ➡️
          </button>
          {pendingNotice && (
            <p className="text-xs font-medium text-gray-500 dark:text-gray-400">
              {pendingNotice}
            </p>
          )}
          <button 
            type="button"
            onClick={() => {
              if (!fightAgainDisabled) onFightAgain();
            }}
            disabled={fightAgainDisabled}
            aria-disabled={fightAgainDisabled}
            aria-describedby={fightAgainDisabled && fightAgainDisabledReason ? 'fight-again-disabled-reason' : undefined}
            className={
              fightAgainDisabled
                ? "w-full bg-gray-100 text-gray-400 border border-gray-300 dark:bg-gray-800 dark:text-gray-500 dark:border-gray-700 py-2 rounded-xl font-bold text-md cursor-not-allowed"
                : "w-full bg-gray-200 text-gray-700 hover:bg-gray-300 dark:bg-gray-700 dark:text-gray-200 dark:hover:bg-gray-600 py-2 rounded-xl font-bold text-md transition-transform"
            }
          >
            Fight Again
          </button>
          {fightAgainDisabled && fightAgainDisabledReason && (
            <p
              id="fight-again-disabled-reason"
              className="text-xs font-medium text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-700/50 rounded-lg px-3 py-2 leading-snug"
            >
              {fightAgainDisabledReason}
            </p>
          )}
        </div>
      </div>
    </main>
  );
}
