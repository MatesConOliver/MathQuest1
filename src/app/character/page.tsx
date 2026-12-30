"use client";

import { useEffect, useRef, useState, useMemo } from "react";
import { createPortal } from "react-dom";
import { auth, callApi, db, updateCharacterIfRunMatches } from "@/lib/firebase";
import {
  isStaleRunError,
  LOAD_TIMEOUTS,
  normalizeRunId,
  runIdsMatch,
  STALE_RUN_ACTION_MSG,
  StaleRunError,
} from "@/lib/characterRun";
import { onAuthStateChanged, User } from "firebase/auth";
import { arrayUnion, doc, deleteField, onSnapshot, collection, getDocs, increment, runTransaction } from "firebase/firestore";
import { GameItem, InventoryItem, Character, StoryEvent } from "@/types/game";
import { useAudio } from "@/context/AudioContext";
import { BlockMath } from 'react-katex';
import Link from "next/link";
import { HealthBar } from "@/app/play/components/shared/Bars";
import { GameIcon } from "@/components/GameIcon";
import { StoryPlayer } from "@/components/StoryPlayer";
import {
  applyAuthoritativeStoryPatchToCharacter,
  buildStoryCompletionTransaction,
} from "@/lib/storyRewards";
import {
  advanceStoryQueue,
  createEmptyStoryQueue,
  enqueueStories,
  getLevelsGainedList,
  StoryQueueState,
} from "@/lib/storyQueue";
import { isSameStoryOrigin, StoryOrigin } from "@/lib/progression";
import { Copy, Check, X } from "lucide-react";
import { ACHIEVEMENT_LOG_ITEM_ID, ensureAchievementLogItem, getMissingLevelMilestoneAchievements } from "@/lib/pkm";
import {
  calculateEffectiveBattleStats,
  clampHpToEffectiveMax,
  getFactorPercentBonus,
  getHealPercentFraction,
  isBrokenWeaponInstance,
  resolveItemDurability,
} from "@/lib/gameStats";
import { canSellItem, isAchievementLogItem as isLogItem, isAdminProtectedItem, isGmGiftConsumable } from "@/lib/itemPolicy";
import {
  calculateXpToNextLevel,
  isRareCandyItem,
  mergePkmAchievements,
  resolveRareCandyProgression,
} from "@/lib/levelProgression";
import {
  BATTLE_LOCK_INVENTORY_BLOCKED_MSG,
  checkBattleLockForExternalOp,
  evaluateBattleLock,
} from "@/lib/battleLock";
import {
  buildAchievementLogSyncTransaction,
  buildConsumeGiftTransaction,
  buildConsumePotionTransaction,
  buildEquipItemTransaction,
  buildSellItemTransaction,
  buildUnequipItemTransaction,
  type EquipmentSlotKey,
  type TxBuildOutcome,
} from "@/lib/shopTransactions";

// --- COMPONENTS ---

// Durability Bar with exact Health Bar color palette & logic
function DurabilityBar({ current, max }: { current: number; max: number }) {
  const safeMax = max > 0 ? max : 1;
  const pct = Math.max(0, Math.min(100, (current / safeMax) * 100));
  const isBroken = current <= 0;

  // Exact health bar palette & logic: >50% green, 20-50% orange/yellow, <=20% red/pulsing, 0% dark red
  let colorClass = "bg-green-500";
  if (pct <= 50) colorClass = "bg-yellow-500";
  if (pct <= 20) colorClass = "bg-red-500 animate-pulse";
  if (isBroken) colorClass = "bg-red-700";

  return (
    <div className="w-full space-y-0.5">
      <div className="flex justify-between items-center text-[9px] font-bold">
        <span className="text-gray-500 dark:text-gray-400 uppercase tracking-tighter">Durability</span>
        <span className={isBroken ? "text-red-500 font-black animate-pulse" : "text-gray-700 dark:text-gray-300 font-mono"}>
          {current}/{max} {isBroken ? "• BROKEN" : ""}
        </span>
      </div>
      <div className="w-full h-1.5 bg-gray-200 dark:bg-gray-700 rounded-full overflow-hidden border border-gray-300/40 dark:border-gray-600/40">
        <div 
          className={`h-full ${colorClass} transition-all duration-300`} 
          style={{ width: `${pct}%` }} 
        />
      </div>
    </div>
  );
}

// Hover Tooltip that shows all item stats cleanly (with correct percentage bonus calculations)
function ItemStatsTooltip({
  def,
  isFirstRow,
  anchorRef,
  isOpen = false,
}: {
  def: GameItem;
  isFirstRow?: boolean;
  anchorRef?: React.RefObject<HTMLDivElement>;
  isOpen?: boolean;
}) {
  const s = def.stats || {};
  const tooltipRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null);

  useEffect(() => {
    if (!anchorRef || !isOpen) return;

    const updatePosition = () => {
      const anchor = anchorRef.current;
      const tooltip = tooltipRef.current;
      if (!anchor || !tooltip) return;

      const anchorRect = anchor.getBoundingClientRect();
      const tooltipRect = tooltip.getBoundingClientRect();
      const margin = 8;
      const left = anchorRect.right + tooltipRect.width + margin <= window.innerWidth
        ? anchorRect.right + margin
        : anchorRect.left - tooltipRect.width - margin;
      const top = Math.min(
        Math.max(margin, anchorRect.top + anchorRect.height / 2 - tooltipRect.height / 2),
        Math.max(margin, window.innerHeight - tooltipRect.height - margin)
      );

      setPosition({
        top,
        left: Math.min(Math.max(margin, left), Math.max(margin, window.innerWidth - tooltipRect.width - margin)),
      });
    };

    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [anchorRef, isOpen]);

  const isAchievementLog = def.id === 'achievement_log' || def.name?.toLowerCase() === 'achievement log';

  const tooltipContent = isAchievementLog ? (
    <div>
      <div className="font-bold border-b border-purple-500/40 pb-1 mb-1.5 text-purple-300 uppercase tracking-widest text-[10px] flex items-center gap-1.5">
        <span>📜</span>
        <span>{def.name}</span>
      </div>
      <p className="text-gray-200 text-xs leading-relaxed">
        {def.description || "An official record of your earned Pokemáticos achievement reward codes."}
      </p>
    </div>
  ) : (
    <>
      <div className="font-bold border-b border-gray-700 pb-1 mb-1.5 text-gray-300 uppercase tracking-widest text-[10px]">
        {def.name} Stats
      </div>
      <div className="space-y-1">
        {s.a && <div>🟥 Mastery (A): <span className="text-red-300 font-bold">+{s.a}</span></div>}
        {s.b && <div>🟧 Insight (B): <span className="text-orange-300 font-bold">+{s.b}</span></div>}
        {s.c && <div>🟦 Understanding (C): <span className="text-blue-300 font-bold">+{s.c}</span></div>}
        {s.d && <div>🟩 Focus (D): <span className="text-green-300 font-bold">+{s.d}{def.type === 'potion' ? ' during battle' : ''}</span></div>}
        {s.xBonus && <div>✖️ Difficulty / Damage (x): <span className="text-indigo-300 font-bold">+{s.xBonus}{def.type === 'potion' ? ' during battle' : ''}</span></div>}

        {s.damage?.mult && (
          <div>💥 Damage Multiplier (k): <span className="text-purple-300 font-bold">
            {s.damage.mult > 1 ? `+${Math.round((s.damage.mult - 1) * 100)}%` : `${s.damage.mult > 0 ? '+' : ''}${Math.round(s.damage.mult * 100)}%`}{def.type === 'potion' ? ' during battle' : ''}
          </span></div>
        )}

        {s.maxHp?.flat && <div className="flex items-center gap-1.5"><GameIcon name="hp" fallback="❤️" size="sm" /> Max HP: <span className="text-pink-300 font-bold">+{s.maxHp.flat} Max HP</span></div>}
        {getFactorPercentBonus(s.maxHp?.mult) !== 0 && (
          <div className="flex items-center gap-1.5"><GameIcon name="hp" fallback="❤️" size="sm" /> Max HP: <span className="text-pink-300 font-bold">
            {getFactorPercentBonus(s.maxHp?.mult) >= 0 ? '+' : ''}{Math.round(getFactorPercentBonus(s.maxHp?.mult) * 100)}% Max HP
          </span></div>
        )}

        {s.heal?.flat && <div className="flex items-center gap-1.5"><GameIcon name="potion" fallback="🧪" size="sm" /> Healing: <span className="text-green-300 font-bold">+{s.heal.flat} HP</span></div>}
        {getHealPercentFraction(s.heal?.mult) !== 0 && (
          <div className="flex items-center gap-1.5"><GameIcon name="potion" fallback="🧪" size="sm" /> Healing: <span className="text-green-300 font-bold">
            +{Math.round(getHealPercentFraction(s.heal?.mult) * 100)}% Max HP Healing
          </span></div>
        )}

        {s.time?.flat && <div className="flex items-center gap-1.5"><GameIcon name="timer" fallback="⏳" size="sm" /> Question Time: <span className="text-yellow-300 font-bold">+{s.time.flat}s{def.type === 'potion' ? ' (this question)' : ''}</span></div>}
        {getFactorPercentBonus(s.time?.mult) !== 0 && (
          <div className="flex items-center gap-1.5"><GameIcon name="timer" fallback="⏳" size="sm" /> Question Time: <span className="text-yellow-300 font-bold">
            {getFactorPercentBonus(s.time?.mult) >= 0 ? '+' : ''}{Math.round(getFactorPercentBonus(s.time?.mult) * 100)}% Question Time{def.type === 'potion' ? ' (this question)' : ''}
          </span></div>
        )}

        {!def.stats && <div className="italic text-gray-400">No special stats.</div>}
      </div>
    </>
  );

  if (anchorRef) {
    if (!isOpen || typeof document === "undefined") return null;

    return createPortal(
      <div
        ref={tooltipRef}
        className="fixed z-[100] w-64 max-w-[calc(100vw-1rem)] max-h-[calc(100vh-1rem)] overflow-y-auto p-3 rounded-xl shadow-2xl pointer-events-none border border-white/20 bg-gray-900/95 dark:bg-black/95 text-white text-xs backdrop-blur-md"
        style={{ top: position?.top ?? 0, left: position?.left ?? 0, visibility: position ? "visible" : "hidden" }}
      >
        {tooltipContent}
      </div>,
      document.body
    );
  }

  return (
    <div className={`hidden group-hover:block absolute z-50 left-0 w-64 p-3 rounded-xl shadow-2xl pointer-events-none animate-in fade-in zoom-in duration-200 border border-white/20 bg-gray-900/95 dark:bg-black/95 text-white text-xs backdrop-blur-md ${
      isFirstRow ? "top-full mt-2" : "bottom-full mb-2"
    }`}>
      {tooltipContent}
    </div>
  );
}

const InventoryItemCard = ({ 
  item, 
  def, 
  isEquipped, 
  isBattleLocked = false,
  onEquip, 
  onUse, 
  onSell 
}: {
  item: InventoryItem;
  def: GameItem;
  isEquipped: boolean;
  isBattleLocked?: boolean;
  onEquip: (i: InventoryItem) => void;
  onUse: (i: InventoryItem) => void;
  onSell: (i: InventoryItem) => void;
}) => {
  const cardRef = useRef<HTMLDivElement>(null);
  const [isTooltipOpen, setIsTooltipOpen] = useState(false);
  const isGoldPouch = isGmGiftConsumable(item, def);
  const isGmNoteOnly = item.itemId === 'gift_gm_note' || item.customData?.goldAmount === 0;
  const isAchievementLog = isLogItem(item, def);
  const isProtected = isAdminProtectedItem(item, def);
  const goldAmount = item.customData?.goldAmount ?? (def.goldValue ?? 0);
  const displayName = isAchievementLog ? "Achievement Log" : (item.customData?.title || def.name);

  const isWeapon = def.slot === "mainHand" || def.slot === "offHand" || def.type === "weapon";
  const isBroken = isBrokenWeaponInstance(item, def);
  const isGear = !isAchievementLog && (def.slot || ["armor", "head", "mainHand", "offHand", "weapon", "shield"].includes(def.type as string));

  // Sell Price: Usual = 50% of original price, Broken = 10% of original price (20% of usual sell price)
  const usualSellPrice = Math.max(1, Math.floor(def.price * 0.5));
  const sellValue = isBroken ? Math.max(1, Math.floor(def.price * 0.1)) : usualSellPrice;

  return (
    <div
      ref={cardRef}
      onMouseEnter={() => setIsTooltipOpen(true)}
      onMouseLeave={() => setIsTooltipOpen(false)}
      className={`group relative p-3 rounded-xl flex flex-col gap-2 transition-all ${
      isGoldPouch
        ? (isGmNoteOnly 
            ? "bg-indigo-50/80 border-2 border-indigo-400 dark:bg-indigo-950/40 dark:border-indigo-500/70 shadow-[0_0_12px_rgba(99,102,241,0.2)]"
            : "bg-amber-50/80 border-2 border-amber-400 dark:bg-amber-950/40 dark:border-amber-500/70 shadow-[0_0_12px_rgba(245,158,11,0.2)]")
        : isBroken 
        ? "bg-red-950/30 border-2 border-red-600/70 dark:bg-red-950/40 dark:border-red-600/80 shadow-[0_0_12px_rgba(220,38,38,0.25)]" 
        : "border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800/80 hover:bg-gray-50 dark:hover:bg-gray-700/50"
      }`}
    >
      
      {/* HOVER TOOLTIP */}
      <ItemStatsTooltip def={def} anchorRef={cardRef} isOpen={isTooltipOpen} />

      {/* CARD CONTENT */}
      <div className="flex justify-between items-start gap-2">
          <div className="flex-1 min-w-0">
              <div className="font-bold text-sm text-gray-900 dark:text-gray-100 truncate">
                  {displayName} 
                  {isGoldPouch && (
                    <span className={`text-[10px] px-1.5 py-0.5 rounded ml-1 font-black border ${
                      isGmNoteOnly 
                        ? "bg-indigo-100 text-indigo-800 dark:bg-indigo-900/50 dark:text-indigo-300 border-indigo-300 dark:border-indigo-700" 
                        : "bg-amber-100 text-amber-800 dark:bg-amber-900/50 dark:text-amber-300 border-amber-300 dark:border-amber-700"
                    }`}>
                      {isGmNoteOnly ? "REPLY" : "GIFT"}
                    </span>
                  )}
                  {isAchievementLog && <span className="text-[10px] bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300 px-1.5 py-0.5 rounded ml-1 font-semibold border border-gray-200 dark:border-gray-600">LOG</span>}
                  {isEquipped && <span className="text-[10px] bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400 px-1 rounded ml-1 border border-green-200 dark:border-green-800">EQUIPPED</span>}
                  {isBroken && <span className="text-[10px] bg-red-100 text-red-600 dark:bg-red-900/40 dark:text-red-400 px-1 rounded ml-1 font-black border border-red-200 dark:border-red-800 animate-pulse">BROKEN</span>}
              </div>
              <div className="text-[10px] text-gray-500 dark:text-gray-400 uppercase">
                {isGoldPouch ? (isGmNoteOnly ? "GM Response Scroll (0 Gold)" : `Consumable Gift (+${goldAmount} Gold)`) : isAchievementLog ? "JOURNAL" : def.slot || (def.type as string)}
              </div>
              {!isAchievementLog && item.customData?.reason && (
                <div className="mt-1.5 p-2 rounded-lg bg-amber-100/90 dark:bg-amber-950/60 border border-amber-300 dark:border-amber-700/60 text-[11px] text-amber-950 dark:text-amber-200 leading-snug shadow-inner">
                  <div className="font-black flex items-center gap-1 text-[9px] uppercase tracking-wider text-amber-800 dark:text-amber-400 mb-0.5">
                    <span>📜</span>
                    <span>{isGmNoteOnly ? "GM Answer & Explanation:" : "Note from GM:"}</span>
                  </div>
                  <div className="italic break-words">&ldquo;{item.customData.reason}&rdquo;</div>
                </div>
              )}
                
              {(() => {
                if (!isWeapon) return null;
                const dur = resolveItemDurability(item, def);
                if (!dur.hasDurability || dur.maxDurability === null || dur.currentDurability === null) {
                  return null;
                }
                return (
                  <div className="mt-2 w-full max-w-[130px]">
                    <DurabilityBar current={dur.currentDurability} max={dur.maxDurability} />
                  </div>
                );
              })()}
          </div>
          {def.imageUrl ? (
            <img 
              src={def.imageUrl} 
              className="w-10 h-10 rounded-lg bg-gray-200 dark:bg-gray-700 object-cover shrink-0 border border-gray-300 dark:border-gray-600" 
              alt={displayName}
            />
          ) : isGoldPouch ? (
            <div className="w-10 h-10 rounded-lg bg-amber-100 dark:bg-amber-950 flex items-center justify-center text-xl shrink-0 border border-amber-300">
              🎁
            </div>
          ) : isAchievementLog ? (
            <div className="w-10 h-10 rounded-lg bg-gray-100 dark:bg-gray-700/60 flex items-center justify-center text-xl shrink-0 border border-gray-200 dark:border-gray-600">
              📜
            </div>
          ) : null}
      </div>

      {/* BUTTONS */}
      <div className="flex gap-2 mt-auto pt-1">
          <button 
            onClick={isAchievementLog ? () => onUse(item) : (isGear ? () => onEquip(item) : () => onUse(item))}
            disabled={!isAchievementLog && (isBattleLocked || isEquipped || (isGear && isBroken))}
            className={`flex-1 py-1.5 text-xs rounded-lg font-bold transition-all active:scale-95 ${
              !isAchievementLog && (isBattleLocked || isEquipped || (isGear && isBroken))
                ? "bg-gray-100 text-gray-400 dark:bg-gray-700 dark:text-gray-500 cursor-not-allowed"
                : isGoldPouch
                ? "bg-gradient-to-r from-amber-500 to-yellow-500 hover:from-amber-400 hover:to-yellow-400 text-black font-black shadow-md"
                : "bg-blue-100 text-blue-700 hover:bg-blue-200 dark:bg-blue-900/30 dark:text-blue-300 dark:hover:bg-blue-900/50"
            }`}
          >
            {isAchievementLog
              ? "View Codes"
              : isBattleLocked
              ? "In Battle"
              : isGoldPouch
              ? `Open Pouch (+${goldAmount}G)`
              : isEquipped
              ? "Equipped"
              : isGear && isBroken
              ? "Needs Repair"
              : isGear
              ? "Equip"
              : "Use"}
          </button>

          {!isProtected && (
            <button 
              onClick={() => onSell(item)}
              disabled={isEquipped || isBattleLocked}
              className={`px-3 py-1.5 text-xs rounded-lg font-bold border transition-colors ${
                isEquipped || isBattleLocked
                  ? "bg-gray-100 text-gray-300 border-gray-200 dark:bg-gray-700 dark:text-gray-500 dark:border-gray-600 cursor-not-allowed"
                  : "bg-red-50 text-red-600 border-red-100 hover:bg-red-100 dark:bg-red-900/20 dark:text-red-300 dark:border-red-900/40 dark:hover:bg-red-900/40"
              }`}
            >
              {isEquipped ? "In Use" : `Sell ${sellValue}G`}
            </button>
          )}
      </div>
    </div>
  );
};

function StatUpgradeBox({ 
  label, flavor, value, pending, locked, unlockLevel, 
  canAfford, onIncrement, onDecrement, color 
}: any) {
  
  // Corrected logic to prevent double-counting
  const baseValue = value - pending;
  const isChanged = pending > 0;

  return (
    <div className={`p-3 border rounded-xl flex flex-col justify-between h-28 transition-all 
      ${locked 
        ? "opacity-50 bg-gray-100 dark:bg-gray-800/50 border-gray-200 dark:border-gray-700" 
        : "bg-white dark:bg-gray-700/30 border-gray-200 dark:border-gray-600 relative overflow-hidden"
      }`}>
      
      {/* Pending Indicator */}
      {isChanged && <div className="absolute top-0 right-0 w-8 h-8 bg-yellow-400/30 dark:bg-yellow-400/20 rounded-bl-full z-0"></div>}

      <div className="flex justify-between items-start z-10">
        <div>
           <span className="text-[10px] font-black uppercase tracking-tighter block text-gray-700 dark:text-gray-300">{label}</span>
           {/* THIS IS THE FLAVOR TEXT, NOW ADDED BACK IN */}
           <p className="text-[10px] text-gray-500 dark:text-gray-400 leading-tight">{flavor}</p>
        </div>
        
        <div className="text-right">
           <span className={`text-xl font-black ${color}`}>
             {baseValue}
             {isChanged && (
               <span className="text-green-500 ml-1">+{pending}</span>
             )}
           </span>
           {isChanged && <div className="text-[9px] text-green-600 dark:text-green-400 font-bold">Pending</div>}
        </div>
      </div>

      <div className="mt-auto flex items-center justify-between gap-2 z-10">
        {locked ? (
           <div className="w-full text-center text-[10px] bg-gray-200 dark:bg-gray-800 rounded py-1 font-bold text-gray-500 dark:text-gray-400">UNLOCK AT LVL {unlockLevel}</div>
        ) : (
          <>
            <button 
              onClick={onDecrement} disabled={pending === 0}
              className="w-8 h-6 flex items-center justify-center bg-gray-200 dark:bg-gray-600 rounded text-gray-600 dark:text-gray-200 font-bold hover:bg-gray-300 dark:hover:bg-gray-500 disabled:opacity-30 transition-colors"
            >-</button>
            <button 
              onClick={onIncrement} disabled={!canAfford}
              className={`flex-1 h-6 flex items-center justify-center text-[10px] font-bold rounded transition-colors ${
                 !canAfford 
                   ? "bg-gray-100 text-gray-400 dark:bg-gray-800 dark:text-gray-600" 
                   : "bg-black text-white dark:bg-white dark:text-black hover:opacity-80 shadow-md"
              }`}
            >
              UPGRADE
            </button>
          </>
        )}
      </div>
    </div>
  );
}

// Equipped Gear Row: Shows item image, slot, name, durability bar with health bar colors, and stats on hover only
function EquipRow({ slotName, slotKey, equippedId, gameItems, inventory, onUnequip, isBattleLocked = false }: any) {
  const instance = equippedId && inventory 
      ? inventory.find((i: any) => i.instanceId === equippedId) 
      : null;

  const def = instance ? gameItems[instance.itemId] : null;
  const isWeaponSlot = slotKey === "mainHand" || slotKey === "offHand";
  const isBroken = isWeaponSlot && instance ? isBrokenWeaponInstance(instance, def) : false;

  const slotIcons: Record<string, { name: string; fallback: string }> = {
    mainHand: { name: "equippedMainHand", fallback: "⚔️" },
    offHand: { name: "equippedOffHand", fallback: "🛡️" },
    armor: { name: "equippedArmor", fallback: "🥋" },
    head: { name: "equippedHead", fallback: "👑" },
  };

  return (
    <div className={`group relative flex items-center justify-between p-3 border rounded-xl transition-all ${
      isBroken 
        ? "bg-red-950/30 border-2 border-red-600/70 dark:bg-red-950/40 dark:border-red-600/80 shadow-[0_0_15px_rgba(220,38,38,0.25)]" 
        : "bg-white dark:bg-gray-800/80 border-gray-200 dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-700/40"
    }`}>
      {/* HOVER TOOLTIP (Stats shown ONLY when hovering over equipped gear) */}
      {def && <ItemStatsTooltip def={def} />}

      {/* LEFT: IMAGE + SLOT + NAME + DURABILITY BAR */}
      <div className="flex items-center gap-3 flex-1 min-w-0 pr-3">
        {/* Item image or slot icon placeholder */}
        <div className="w-12 h-12 rounded-lg bg-gray-100 dark:bg-gray-700/60 border border-gray-200 dark:border-gray-600 shrink-0 flex items-center justify-center overflow-hidden shadow-inner">
          {def?.imageUrl ? (
            <img src={def.imageUrl} alt={def.name} className="w-full h-full object-cover" />
          ) : (
            <GameIcon
              name={slotIcons[slotKey]?.name || "inventory"}
              fallback={slotIcons[slotKey]?.fallback || "📦"}
              size="xl"
              className="opacity-50"
            />
          )}
        </div>

        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-[9px] font-black bg-gray-200 dark:bg-gray-700 px-1.5 py-0.5 rounded uppercase tracking-wider text-gray-700 dark:text-gray-300">
              {slotName}
            </span>
            <span className={`text-xs sm:text-sm font-bold truncate ${def ? (isBroken ? "text-red-400 font-black" : "text-gray-900 dark:text-gray-100") : "text-gray-400 italic"}`}>
              {def ? def.name : "Empty"}
            </span>
          </div>

          {/* NO other stats displayed directly, ONLY durability bar for weapons with valid durability */}
          {(() => {
            if (isWeaponSlot && instance) {
              const dur = resolveItemDurability(instance, def);
              if (dur.hasDurability && dur.maxDurability !== null && dur.currentDurability !== null) {
                return (
                  <div className="mt-1.5 max-w-[180px]">
                    <DurabilityBar current={dur.currentDurability} max={dur.maxDurability} />
                  </div>
                );
              }
            }
            return def ? (
              <div className="text-[10px] text-gray-400 dark:text-gray-500 italic mt-0.5">
                Hover to view stats
              </div>
            ) : null;
          })()}
        </div>
      </div>

      {/* UNEQUIP BUTTON */}
      {def && (
        <button 
          onClick={onUnequip}
          disabled={isBattleLocked}
          className={`text-xs font-bold px-2.5 py-1.5 rounded-lg transition-colors shrink-0 ${
            isBattleLocked
              ? "text-gray-400 dark:text-gray-500 cursor-not-allowed"
              : "text-red-600 hover:text-red-800 dark:text-red-400 dark:hover:text-red-300 hover:bg-red-50 dark:hover:bg-red-900/30"
          }`}
        >
          Unequip
        </button>
      )}
    </div>
  );
}

const SkillCircle = ({
  name,
  value,
  color,
}: {
  name: string;
  value: number;
  color: string;
}) => {
  // Normalize progress between 0 and 1 (maximum is 100)
  const progress = Math.min(Math.max(value || 0, 0), 100) / 100;

  // Define HSL colors for easier programmatic manipulation
  const colorConfig: { [key: string]: { hsl: string } } = {
    red:    { hsl: '0, 84%, 60%' },    // approx. text-red-500
    green:  { hsl: '142, 71%, 45%' },  // approx. text-green-500
    blue:   { hsl: '217, 91%, 60%' },  // approx. text-blue-500
    yellow: { hsl: '48, 96%, 50%' },   // approx. text-yellow-500
    violet: { hsl: '255, 90%, 68%' },  // approx. text-violet-400
  };

  const { hsl } = colorConfig[color as keyof typeof colorConfig] || { hsl: '217, 91%, 60%' };

  // At 0: completely transparent, no glow at all.
  // Above 0: subtly glows brighter and becomes less transparent as it approaches 100.
  const circleBgColor = progress === 0 ? 'transparent' : `hsla(${hsl}, ${progress * 0.22})`;
  const borderColor   = progress === 0 ? 'rgba(156, 163, 175, 0.25)' : `hsla(${hsl}, ${0.2 + progress * 0.65})`;
  const textColor     = progress === 0 ? 'rgba(156, 163, 175, 0.5)' : `hsla(${hsl}, ${0.5 + progress * 0.5})`;
  const boxShadow     = progress === 0 
    ? 'none' 
    : `0 0 ${Math.round(6 + progress * 16)}px ${Math.round(progress * 2)}px hsla(${hsl}, ${progress * 0.45}), inset 0 0 ${Math.round(4 + progress * 10)}px hsla(${hsl}, ${progress * 0.2})`;
  const textShadow    = progress === 0 
    ? 'none' 
    : `0 0 ${Math.round(progress * 8)}px hsla(${hsl}, ${progress * 0.4})`;

  return (
    <div className="relative text-center flex flex-col items-center gap-2">
      <div
        className="relative w-24 h-24 rounded-full flex items-center justify-center transition-all duration-500"
        style={{
          backgroundColor: circleBgColor,
          borderColor: borderColor,
          borderWidth: '2px',
          boxShadow: boxShadow,
        }}
      >
        <div className="z-10">
          <div
            className="font-black text-3xl transition-all duration-500"
            style={{
              color: textColor,
              textShadow: textShadow,
            }}
          >
            {value}
          </div>
        </div>
        <div className="absolute -bottom-6 text-xs font-bold uppercase tracking-wider text-gray-600 dark:text-gray-300">
          {name}
        </div>
      </div>
    </div>
  );
};

// --- MAIN PAGE ---

export default function CharacterPage() {
  const { playTrack, playSfx } = useAudio()!; 

  useEffect(() => {
    playTrack("/the-minstrels-return-loopable-fantasy-medieval-rpg-music-447849.mp3");
  }, [playTrack]);

  const [user, setUser] = useState<User | null>(null);
  const [char, setChar] = useState<Character | null>(null);
  const [gameItems, setGameItems] = useState<Record<string, GameItem>>({});
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState("");
  const [showFormula, setShowFormula] = useState(false);
  const [pendingUpgrades, setPendingUpgrades] = useState({ a: 0, b: 0, c: 0, d: 0 });
  const [isSaving, setIsSaving] = useState(false);
  const [previewX, setPreviewX] = useState(1);
  const [showAchievementLogModal, setShowAchievementLogModal] = useState(false);
  const [copiedCodeId, setCopiedCodeId] = useState<string | null>(null);
  const [uiClockMs, setUiClockMs] = useState(() => Date.now());
  const rareCandyInFlightRef = useRef<Set<string>>(new Set());
  const inventoryActionInFlightRef = useRef(false);
  const deferredLogSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [levelStoryQueue, setLevelStoryQueue] = useState<StoryQueueState>(() => createEmptyStoryQueue());
  const levelStoryQueueRef = useRef(levelStoryQueue);
  levelStoryQueueRef.current = levelStoryQueue;
  const [levelStorySaveError, setLevelStorySaveError] = useState("");
  const activeCharOriginRef = useRef<StoryOrigin | null>(null);

  useEffect(() => {
    if (!user || !char) {
      activeCharOriginRef.current = null;
      return;
    }
    const nextOrigin: StoryOrigin = { uid: user.uid, runId: normalizeRunId(char.runId) };
    if (
      activeCharOriginRef.current &&
      !isSameStoryOrigin(activeCharOriginRef.current, nextOrigin.uid, nextOrigin.runId)
    ) {
      setLevelStoryQueue(createEmptyStoryQueue());
      setLevelStorySaveError("");
    }
    activeCharOriginRef.current = nextOrigin;
  }, [user, char]);

  const checkLevelUpStoriesForCharacter = async (
    oldLevel: number,
    newLevel: number,
    origin: StoryOrigin,
    excludeIds: string[] = []
  ) => {
    const levels = getLevelsGainedList(oldLevel, newLevel);
    if (levels.length === 0) return;
    const seen = new Set(excludeIds);
    const found: Array<{ story: StoryEvent; origin: StoryOrigin; eventKey: string; source: 'level_up' }> = [];
    for (const lvl of levels) {
      try {
        const story = await callApi<StoryEvent | null>(
          'getStoryForTrigger',
          {
            trigger: 'ON_LEVEL_UP',
            triggerCondition: String(lvl),
            excludeStoryIds: Array.from(seen),
          },
          { timeoutMs: LOAD_TIMEOUTS.STORY_MS, rejectEmptyResponse: true }
        );
        if (
          story &&
          story.id &&
          !seen.has(story.id) &&
          isSameStoryOrigin(activeCharOriginRef.current, origin.uid, origin.runId)
        ) {
          seen.add(story.id);
          found.push({
            story,
            origin,
            eventKey: `level_up:${lvl}:${story.id}`,
            source: 'level_up',
          });
        }
      } catch (err) {
        console.warn(`Could not load ON_LEVEL_UP story for level ${lvl}:`, err);
      }
    }
    if (found.length > 0 && isSameStoryOrigin(activeCharOriginRef.current, origin.uid, origin.runId)) {
      setLevelStoryQueue((prev) => enqueueStories(prev, found));
    }
  };

  const handleCompleteLevelStory = async () => {
    const activeQueued = levelStoryQueueRef.current.active;
    if (!activeQueued || !user) return;
    const { story, origin } = activeQueued;
    if (!isSameStoryOrigin(activeCharOriginRef.current, origin.uid, origin.runId)) {
      setLevelStoryQueue(createEmptyStoryQueue());
      return;
    }
    setLevelStorySaveError("");
    try {
      const txOutcome = await updateCharacterIfRunMatches(
        user.uid,
        origin.runId,
        (currentData) => {
          const built = buildStoryCompletionTransaction(currentData, {
            story,
            gameItems,
            buildArrayUnion: (...vals) => arrayUnion(...vals),
            buildIncrement: (val) => increment(val),
          });
          return { data: built.data, result: built.result };
        }
      );
      if (
        txOutcome.applied &&
        txOutcome.result &&
        isSameStoryOrigin(activeCharOriginRef.current, origin.uid, origin.runId)
      ) {
        const { plan, authoritativePatch } = txOutcome.result;
        setChar((prev) =>
          prev && normalizeRunId(prev.runId) === origin.runId
            ? applyAuthoritativeStoryPatchToCharacter(prev, authoritativePatch)
            : prev
        );
        setLevelStoryQueue((prev) => advanceStoryQueue(prev, origin));
        if (plan.newLevel > plan.oldLevel) {
          void checkLevelUpStoriesForCharacter(plan.oldLevel, plan.newLevel, origin, [story.id]);
        }
      } else {
        setLevelStoryQueue((prev) => advanceStoryQueue(prev, origin));
      }
    } catch (err) {
      if (isStaleRunError(err)) {
        setLevelStoryQueue(createEmptyStoryQueue());
        setMsg(STALE_RUN_ACTION_MSG);
        return;
      }
      console.error("Could not save level-up story completion:", err);
      setLevelStorySaveError("Could not save story reward. Please try again.");
    }
  };

  const battleLockEval = useMemo(
    () => evaluateBattleLock(char?.activeBattleLock, uiClockMs),
    [char?.activeBattleLock, uiClockMs]
  );
  const isBattleLocked = battleLockEval.status === 'active';

  useEffect(() => {
    if (!isBattleLocked || battleLockEval.remainingMs <= 0) return;
    const waitMs = Math.min(battleLockEval.remainingMs + 250, 2147483647);
    const timer = setTimeout(() => {
      setUiClockMs(Date.now());
    }, waitMs);
    return () => clearTimeout(timer);
  }, [isBattleLocked, battleLockEval.remainingMs]);

  useEffect(() => {
    const clearDeferredSync = () => {
      if (deferredLogSyncTimerRef.current) {
        clearTimeout(deferredLogSyncTimerRef.current);
        deferredLogSyncTimerRef.current = null;
      }
    };

    const runAchievementLogSync = (uid: string, charData: Character) => {
      if (!charData.pkmStudentId && !(charData.pkmAchievements && Object.keys(charData.pkmAchievements).length > 0)) {
        clearDeferredSync();
        return;
      }
      const hasLog = charData.inventory?.some(i => i.itemId === ACHIEVEMENT_LOG_ITEM_ID);
      const missingMilestones = charData.pkmStudentId
        ? getMissingLevelMilestoneAchievements(
            charData.level || 1,
            charData.pkmStudentId,
            charData.pkmAchievements || {}
          )
        : {};
      const hasMissingMilestones = Object.keys(missingMilestones).length > 0;
      if (hasLog && !hasMissingMilestones) {
        clearDeferredSync();
        return;
      }

      const lockEval = evaluateBattleLock(charData.activeBattleLock, Date.now());
      if (lockEval.status === 'active') {
        // Silently defer background Achievement Log sync while a battle is active.
        clearDeferredSync();
        const waitMs = Math.min(Math.max(1000, lockEval.remainingMs + 500), 2147483647);
        deferredLogSyncTimerRef.current = setTimeout(() => {
          deferredLogSyncTimerRef.current = null;
          runAchievementLogSync(uid, charData);
        }, waitMs);
        return;
      }

      clearDeferredSync();
      const syncRunId = normalizeRunId(charData.runId);
      const outcomeBox: { current: { reason?: string; remainingMs?: number } | null } = { current: null };
      updateCharacterIfRunMatches(uid, syncRunId, (currentData) => {
        const step = buildAchievementLogSyncTransaction(currentData, {
          battleLock: { nowMs: Date.now(), buildDeleteField: () => deleteField() },
        });
        if (!step.ok) {
          outcomeBox.current = { reason: step.reason };
          return null;
        }
        outcomeBox.current = null;
        return { data: step.data, result: step.result };
      })
        .then((res) => {
          if (!res.applied && outcomeBox.current?.reason === 'battle_in_progress') {
            setUiClockMs(Date.now());
          }
        })
        .catch((syncErr) => {
          if (!isStaleRunError(syncErr)) {
            console.error(syncErr);
          }
        });
    };

    const unsub = onAuthStateChanged(auth, (u) => {
      if (!u) {
        clearDeferredSync();
        setLoading(false);
        // Optional: redirect to login if you have a router setup
        // router.push('/login'); 
        return;
      }
      setUser(u);

      const unsubChar = onSnapshot(doc(db, "characters", u.uid), async (charSnap) => {
        if (charSnap.exists()) {
          const charData = charSnap.data() as Character;
          runAchievementLogSync(u.uid, charData);
          setChar(charData);
          setUiClockMs(Date.now());
        } else {
          // This handles the case where the character document might not be created yet.
          console.log("Character document not found.");
        }
        setLoading(false);
      });

      return () => {
        clearDeferredSync();
        unsubChar();
      };
    });

    // Separately load game items once.
    const fetchItems = async () => {
        const itemsMap: Record<string, GameItem> = {};
        try {
            const itemsSnap = await getDocs(collection(db, "items"));
            itemsSnap.forEach((doc) => { itemsMap[doc.id] = doc.data() as GameItem; });
            setGameItems(itemsMap);
        } catch (e) { console.error("Error loading items", e); }
    };
    fetchItems();

    return () => {
      clearDeferredSync();
      unsub();
    };
  }, []);

  // --- STATS CALCULATION ---
  const derivedStats = useMemo(() => {
    // 1. SAFETY CHECK: Return safe defaults if data isn't loaded
    if (!char) return { 
        a: 0, b: 0, c: 0, d: 0, 
        k: 1, xBonus: 0, 
        maxHp: 0, 
        baseA: 0, baseB: 0, baseC: 0, baseD: 0,
        currentPower: 0, minPower: 0, maxPower: 0
    };

    // 2. Base Stats
    const baseA = char.stats?.a || 0;
    const baseB = char.stats?.b || 0;
    const baseC = char.stats?.c || 0;
    const baseD = char.stats?.d || 0;

    // 3. Compute effective stats using shared helper (factor convention for maxHp.mult)
    const effective = calculateEffectiveBattleStats(char, char.inventory, gameItems);

    // 4. Add pending upgrades
    const finalTotalA = effective.a + pendingUpgrades.a;
    const finalTotalB = effective.b + pendingUpgrades.b;
    const finalTotalC = effective.c + pendingUpgrades.c;
    const finalTotalD = effective.d + pendingUpgrades.d;
    const finalMaxHp = effective.maxHp;
    const totalK = effective.k;

    // 5. Dynamic Power Function
    const calculatePower = (xVal: number) => {
      const termA = (finalTotalA / 400) * Math.pow(xVal, 3);
      const termB = (finalTotalB / 40) * Math.pow(xVal, 2);
      const termC = (1 + (finalTotalC / 10)) * xVal;
      const termD = (finalTotalD / 2);
      return totalK * (termA + termB + termC + termD);
    };

    return { 
        a: finalTotalA, baseA,
        b: finalTotalB, baseB,
        c: finalTotalC, baseC,
        d: finalTotalD, baseD,
        xBonus: effective.xBonus,
        k: totalK,
        maxHp: finalMaxHp,
        currentPower: calculatePower(previewX),
        minPower: calculatePower(1),
        maxPower: calculatePower(15)
    };
  }, [char, gameItems, pendingUpgrades, previewX]);  

  // --- HANDLERS FOR STAT UPGRADES ---

  const handlePendingChange = (stat: 'a'|'b'|'c'|'d', delta: number) => {
    setPendingUpgrades(prev => {
      const newVal = prev[stat] + delta;
      const currentSpent = prev.a + prev.b + prev.c + prev.d;
      
      // Prevent negative pending or spending more than you have
      if (delta > 0 && currentSpent >= (char?.unspentPoints || 0)) return prev;
      if (newVal < 0) return prev;
      
      return { ...prev, [stat]: newVal };
    });
  };

  const commitUpgrades = async () => {
    if(!char || !user || isSaving) return; // Prevent multiple clicks
    
    const { a, b, c, d } = pendingUpgrades;
    const totalCost = a + b + c + d;
    
    if(totalCost === 0) return;
    if (totalCost > (char.unspentPoints || 0)) {
      setMsg("Not enough points.");
      return;
    }

    setIsSaving(true); // Disable the button immediately
    const expectedRunId = normalizeRunId(char.runId);
    try {
      await updateCharacterIfRunMatches(user.uid, expectedRunId, {
          "stats.a": increment(a),
          "stats.b": increment(b),
          "stats.c": increment(c),
          "stats.d": increment(d),
          "unspentPoints": increment(-totalCost)
      });
      
      setPendingUpgrades({ a:0, b:0, c:0, d:0 }); 
      setMsg("Stats Saved!");
      playSfx("/upgrade-sfx.mp3");

    } catch (error) {
      if (isStaleRunError(error)) {
        setMsg(STALE_RUN_ACTION_MSG);
        setPendingUpgrades({ a:0, b:0, c:0, d:0 });
        return;
      }
      console.error("Error upgrading stats:", error);
      setMsg("Error saving stats.");
      setPendingUpgrades({ a:0, b:0, c:0, d:0 });
    } finally {
      setIsSaving(false); // Re-enable the button
    }
  };

  
  // --- HANDLERS ---

  const handleEquip = async (item: InventoryItem) => {
    if (!char || !user || inventoryActionInFlightRef.current) return;
    const expectedRunId = normalizeRunId(char.runId);
    inventoryActionInFlightRef.current = true;
    const outcomeBox: { current: TxBuildOutcome<ReturnType<typeof buildEquipItemTransaction> extends infer U ? U extends { ok: true; result: infer R } ? R : never : never> | null } = { current: null };
    try {
      const res = await updateCharacterIfRunMatches(user.uid, expectedRunId, (currentData) => {
        const step = buildEquipItemTransaction(currentData, {
          instanceId: item.instanceId,
          gameItems,
          battleLock: { nowMs: Date.now(), buildDeleteField: () => deleteField() },
        });
        outcomeBox.current = step;
        return step.ok ? { data: step.data, result: step.result } : null;
      });
      if (!res.applied || !res.result) {
        const rejected = outcomeBox.current && !outcomeBox.current.ok ? outcomeBox.current : null;
        if (rejected?.reason === 'invalid_slot') {
          alert(rejected.message);
        } else if (rejected?.reason === 'battle_in_progress') {
          setUiClockMs(Date.now());
          setMsg(rejected.message || BATTLE_LOCK_INVENTORY_BLOCKED_MSG);
        } else if (rejected?.message) {
          setMsg(rejected.message);
        }
        return;
      }
      const committed = res.result;
      setChar(prev => prev && normalizeRunId(prev.runId) === expectedRunId ? { ...prev, equipment: committed.newEquipment, hp: committed.newHp, activeBattleLock: null } : prev);
      setMsg(`⚔️ Equipped ${committed.itemName}!`);
    } catch (e) {
      setMsg(isStaleRunError(e) ? STALE_RUN_ACTION_MSG : "Error equipping item.");
    } finally {
      inventoryActionInFlightRef.current = false;
    }
  };

  const handleUnequip = async (slot: string) => {
    if (!char || !user || inventoryActionInFlightRef.current) return;
    const expectedRunId = normalizeRunId(char.runId);
    inventoryActionInFlightRef.current = true;
    const outcomeBox: { current: TxBuildOutcome<ReturnType<typeof buildUnequipItemTransaction> extends infer U ? U extends { ok: true; result: infer R } ? R : never : never> | null } = { current: null };
    try {
      const res = await updateCharacterIfRunMatches(user.uid, expectedRunId, (currentData) => {
        const step = buildUnequipItemTransaction(currentData, {
          slot: slot as EquipmentSlotKey,
          gameItems,
          battleLock: { nowMs: Date.now(), buildDeleteField: () => deleteField() },
        });
        outcomeBox.current = step;
        return step.ok ? { data: step.data, result: step.result } : null;
      });
      if (!res.applied || !res.result) {
        const rejected = outcomeBox.current && !outcomeBox.current.ok ? outcomeBox.current : null;
        if (rejected?.reason === 'battle_in_progress') {
          setUiClockMs(Date.now());
          setMsg(rejected.message || BATTLE_LOCK_INVENTORY_BLOCKED_MSG);
        } else if (rejected?.message && rejected.reason !== 'already_empty') {
          setMsg(rejected.message);
        }
        return;
      }
      const committed = res.result;
      setChar(prev => prev && normalizeRunId(prev.runId) === expectedRunId ? { ...prev, equipment: committed.newEquipment, hp: committed.newHp, activeBattleLock: null } : prev);
      setMsg(`Un-equipped item from ${slot}.`);
    } catch (e) {
      setMsg(isStaleRunError(e) ? STALE_RUN_ACTION_MSG : "Error unequipping item.");
    } finally {
      inventoryActionInFlightRef.current = false;
    }
  };

  const handleSell = async (item: InventoryItem) => {
    if (!char || !user || inventoryActionInFlightRef.current) return;
    const def = gameItems[item.itemId];

    const sellPolicy = canSellItem(item, def, char.equipment);
    if (!sellPolicy.allowed) {
      setMsg(`⚠️ ${sellPolicy.reason || "This item cannot be sold."}`);
      setTimeout(() => setMsg(""), 2500);
      return;
    }
    if (!def) return;

    const expectedRunId = normalizeRunId(char.runId);
    inventoryActionInFlightRef.current = true;
    const outcomeBox: { current: TxBuildOutcome<ReturnType<typeof buildSellItemTransaction> extends infer U ? U extends { ok: true; result: infer R } ? R : never : never> | null } = { current: null };
    try {
      const res = await updateCharacterIfRunMatches(user.uid, expectedRunId, (currentData) => {
        const step = buildSellItemTransaction(currentData, {
          instanceId: item.instanceId,
          gameItems,
          requireDefinition: true,
          battleLock: { nowMs: Date.now(), buildDeleteField: () => deleteField() },
        });
        outcomeBox.current = step;
        return step.ok ? { data: step.data, result: step.result } : null;
      });
      if (!res.applied || !res.result) {
        const rejected = outcomeBox.current && !outcomeBox.current.ok ? outcomeBox.current : null;
        if (rejected?.reason === 'battle_in_progress') {
          setUiClockMs(Date.now());
          setMsg(rejected.message || BATTLE_LOCK_INVENTORY_BLOCKED_MSG);
          setTimeout(() => setMsg(""), 4000);
          return;
        }
        setMsg(rejected?.reason === 'policy_blocked' ? `⚠️ ${rejected.message}` : (rejected?.message || "Error selling item."));
        setTimeout(() => setMsg(""), 2500);
        return;
      }
      const committed = res.result;
      setChar(prev => prev && normalizeRunId(prev.runId) === expectedRunId ? { ...prev, inventory: committed.newInventory, gold: committed.newGold, activeBattleLock: null } : prev);
      playSfx("/item-sold.mp3");
      setMsg(`💰 Sold ${committed.itemName}${committed.isBroken ? ' (Broken)' : ''} for ${committed.sellPrice} G!`);
      setTimeout(() => setMsg(""), 2500);
    } catch (e) {
      setMsg(isStaleRunError(e) ? STALE_RUN_ACTION_MSG : "Error selling item.");
      setTimeout(() => setMsg(""), 2500);
    } finally {
      inventoryActionInFlightRef.current = false;
    }
  };

  const handleCopyCode = async (activityId: string, code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopiedCodeId(activityId);
      setTimeout(() => setCopiedCodeId(null), 2500);
    } catch (err) {
      console.error("Failed to copy code", err);
    }
  };

  const handleUse = async (item: InventoryItem) => {
    if (!char || !user) return;
    const def = gameItems[item.itemId];

    // Achievement Log
    if (item.itemId === 'achievement_log' || def?.id === 'achievement_log' || def?.name.toLowerCase() === 'achievement log') {
      setShowAchievementLogModal(true);
      return;
    }

    // Gold Bounty Pouch / GM Message Consumable
    if (item.itemId === 'gift_gold_bounty' || item.itemId === 'gift_gm_note' || item.customData?.goldAmount !== undefined || def?.goldValue) {
        if (inventoryActionInFlightRef.current) return;
        const expectedRunId = normalizeRunId(char.runId);
        inventoryActionInFlightRef.current = true;
        const outcomeBox: { current: TxBuildOutcome<ReturnType<typeof buildConsumeGiftTransaction> extends infer U ? U extends { ok: true; result: infer R } ? R : never : never> | null } = { current: null };

        try {
          const res = await updateCharacterIfRunMatches(user.uid, expectedRunId, (currentData) => {
            const step = buildConsumeGiftTransaction(currentData, {
              instanceId: item.instanceId,
              itemId: item.itemId,
              gameItems,
              battleLock: { nowMs: Date.now(), buildDeleteField: () => deleteField() },
            });
            outcomeBox.current = step;
            return step.ok ? { data: step.data, result: step.result } : null;
          });
          if (!res.applied || !res.result) {
            const rejected = outcomeBox.current && !outcomeBox.current.ok ? outcomeBox.current : null;
            if (rejected?.reason === 'battle_in_progress') {
              setUiClockMs(Date.now());
            }
            setMsg(rejected?.message || "Could not open item. Please try again.");
            setTimeout(() => setMsg(""), 4000);
            return;
          }
          const committed = res.result;
          setChar(prev => prev && normalizeRunId(prev.runId) === expectedRunId ? { ...prev, gold: committed.newGold, inventory: committed.newInventory, activeBattleLock: null } : prev);
          playSfx("/item-sold.mp3");
          if (committed.goldAmt > 0) {
            setMsg(`💰 Opened ${committed.title}! Claimed +${committed.goldAmt} Gold!${committed.gmNote}`);
          } else {
            setMsg(`📜 Read ${committed.title}!${committed.gmNote}`);
          }
          setTimeout(() => setMsg(""), 6000);
        } catch (err) {
          setMsg(isStaleRunError(err) ? STALE_RUN_ACTION_MSG : "Could not open item. Please try again.");
          setTimeout(() => setMsg(""), 4000);
        } finally {
          inventoryActionInFlightRef.current = false;
        }
        return;
    }

    if (!def) return;

    // Rare Candy (atomic transaction granting identical permanent benefits as XP level-up)
    if (isRareCandyItem(item, def)) {
        if (!item.instanceId || rareCandyInFlightRef.current.has(item.instanceId)) {
          return;
        }
        if (!char.inventory.some(i => i.instanceId === item.instanceId)) {
          return;
        }

        const expectedRunId = normalizeRunId(char.runId);
        rareCandyInFlightRef.current.add(item.instanceId);
        try {
          const charRef = doc(db, "characters", user.uid);
          const committed = await runTransaction(db, async (tx) => {
            const snap = await tx.get(charRef);
            if (!snap.exists()) {
              return null;
            }
            const currentData = snap.data() as Character;
            const actualRunId = normalizeRunId(currentData.runId);
            if (!runIdsMatch(expectedRunId, actualRunId)) {
              throw new StaleRunError('stale_run', expectedRunId, actualRunId);
            }
            const lockCheck = checkBattleLockForExternalOp(
              currentData as unknown as Record<string, unknown>,
              { nowMs: Date.now(), buildDeleteField: () => deleteField() }
            );
            if (!lockCheck.allowed) {
              return { blocked: true as const, message: lockCheck.message };
            }
            const currentInv = Array.isArray(currentData.inventory) ? currentData.inventory : [];
            if (!currentInv.some(i => i.instanceId === item.instanceId)) {
              return null;
            }

            const progression = resolveRareCandyProgression({
              level: currentData.level || 1,
              xp: currentData.xp || 0,
              baseMaxHp: currentData.maxHp || 0,
              currentHp: currentData.hp ?? currentData.maxHp ?? 0,
              unspentPoints: currentData.unspentPoints,
              equipment: currentData.equipment,
              inventory: currentInv,
              gameItems,
            });

            let nextInventory = currentInv.filter(i => i.instanceId !== item.instanceId);
            const missingMilestones = currentData.pkmStudentId
              ? getMissingLevelMilestoneAchievements(
                  progression.newLevel,
                  currentData.pkmStudentId,
                  currentData.pkmAchievements || {}
                )
              : {};
            const hasNewMilestone = Object.keys(missingMilestones).length > 0;
            if (hasNewMilestone) {
              nextInventory = ensureAchievementLogItem(nextInventory);
            }

            const updatedAchievements = mergePkmAchievements(
              currentData.pkmAchievements,
              null,
              missingMilestones
            );

            const candyUpdates: Record<string, unknown> = {
              ...lockCheck.cleanupFields,
              level: progression.newLevel,
              xp: progression.newXp,
              maxHp: progression.newBaseMaxHp,
              hp: progression.newHp,
              unspentPoints: progression.newUnspentPoints,
              inventory: nextInventory,
            };
            for (const [actId, entry] of Object.entries(missingMilestones)) {
              candyUpdates[`pkmAchievements.${actId}`] = entry;
            }

            tx.update(charRef, candyUpdates);

            return {
              blocked: false as const,
              progression,
              nextInventory,
              hasNewMilestone,
              updatedAchievements,
            };
          });

          if (!committed) {
            return;
          }
          if (committed.blocked) {
            setUiClockMs(Date.now());
            setMsg(committed.message);
            setTimeout(() => setMsg(""), 4000);
            return;
          }

          setChar(prev => {
            if (!prev) return null;
            return {
              ...prev,
              level: committed.progression.newLevel,
              xp: committed.progression.newXp,
              maxHp: committed.progression.newBaseMaxHp,
              hp: committed.progression.newHp,
              unspentPoints: committed.progression.newUnspentPoints,
              inventory: committed.nextInventory,
              activeBattleLock: null,
              ...(committed.updatedAchievements
                ? { pkmAchievements: committed.updatedAchievements }
                : {}),
            };
          });

          playSfx("/upgrade-sfx.mp3");
          const hpText = `+${committed.progression.effectiveHpGain} HP`;
          const baseMsg = `✨ LEVEL UP! +${committed.progression.hpGain} Max HP, ${hpText} and +${committed.progression.pointsGain} Attribute Point!`;
          setMsg(
            committed.hasNewMilestone
              ? `${baseMsg} Earned Pokemáticos Level ${committed.progression.newLevel} code in your Achievement Log!`
              : baseMsg
          );
          setTimeout(() => setMsg(""), committed.hasNewMilestone ? 4500 : 3000);

          if (committed.progression.newLevel > committed.progression.oldLevel) {
            void checkLevelUpStoriesForCharacter(
              committed.progression.oldLevel,
              committed.progression.newLevel,
              { uid: user.uid, runId: expectedRunId }
            );
          }
        } catch (error) {
          if (isStaleRunError(error)) {
            setMsg(STALE_RUN_ACTION_MSG);
            setTimeout(() => setMsg(""), 4000);
            return;
          }
          console.error("Error using Rare Candy:", error);
          setMsg("Could not use Rare Candy. Please try again.");
          setTimeout(() => setMsg(""), 3000);
        } finally {
          rareCandyInFlightRef.current.delete(item.instanceId);
        }
        return;
    }

    // Potion / Healing Consumable
    if (def.type === 'potion' || !!def.stats?.heal || def.name.toLowerCase().includes('potion')) {
        if (inventoryActionInFlightRef.current) return;
        const expectedRunId = normalizeRunId(char.runId);
        inventoryActionInFlightRef.current = true;
        const outcomeBox: { current: TxBuildOutcome<ReturnType<typeof buildConsumePotionTransaction> extends infer U ? U extends { ok: true; result: infer R } ? R : never : never> | null } = { current: null };
        try {
          const res = await updateCharacterIfRunMatches(user.uid, expectedRunId, (currentData) => {
            const step = buildConsumePotionTransaction(currentData, {
              instanceId: item.instanceId,
              gameItems,
              battleLock: { nowMs: Date.now(), buildDeleteField: () => deleteField() },
            });
            outcomeBox.current = step;
            return step.ok ? { data: step.data, result: step.result } : null;
          });
          if (!res.applied || !res.result) {
            const rejected = outcomeBox.current && !outcomeBox.current.ok ? outcomeBox.current : null;
            if (rejected?.reason === 'battle_in_progress') {
              setUiClockMs(Date.now());
            }
            setMsg(rejected?.message || "Could not use potion. Please try again.");
            setTimeout(() => setMsg(""), rejected?.reason === 'combat_only' || rejected?.reason === 'battle_in_progress' ? 4000 : 2500);
            return;
          }
          const committed = res.result;
          setChar(prev => prev && normalizeRunId(prev.runId) === expectedRunId ? { ...prev, inventory: committed.newInventory, hp: committed.newHp, activeBattleLock: null } : prev);
          playSfx("/potion-drink.mp3");
          setMsg(`🧪 Drank ${committed.itemName}! Restored health to ${committed.newHp}/${committed.effectiveMaxHp} HP`);
          setTimeout(() => setMsg(""), 3000);
        } catch (err) {
          setMsg(isStaleRunError(err) ? STALE_RUN_ACTION_MSG : "Could not use potion. Please try again.");
          setTimeout(() => setMsg(""), 3000);
        } finally {
          inventoryActionInFlightRef.current = false;
        }
        return;
    }

    // Fallback: Equip if it is gear
    if (["armor", "mainHand", "offHand", "head", "weapon", "shield"].includes(def.type) || def.slot) {
        handleEquip(item);
        return;
    }

    setMsg(`Cannot use ${def.name}.`);
    setTimeout(() => setMsg(""), 2000);
  };

  const upgradeStat = async (key: 'a' | 'b' | 'c' | 'd') => {
    if (!char || !user) return;
    
    const points = char.unspentPoints || 0;
    if (points <= 0) {
        alert("No upgrade points.");
        return;
    }

    if (key === 'a' && char.level < 50) { alert("Unlocks at Level 50!"); return; }
    if (key === 'b' && char.level < 20) { alert("Unlocks at Level 20!"); return; }

    const currentVal = char.stats?.[key] || 0;
    const newStats = { ...(char.stats || {}), [key]: currentVal + 1 };
    const expectedRunId = normalizeRunId(char.runId);

    try {
        await updateCharacterIfRunMatches(user.uid, expectedRunId, {
            [`stats.${key}`]: increment(1),
            unspentPoints: increment(-1)
        });
        setChar(prev => prev && normalizeRunId(prev.runId) === expectedRunId ? { 
            ...prev, 
            stats: newStats as any, 
            unspentPoints: points - 1 
        } : prev);
        playSfx("/upgrade-sfx.mp3");
        setMsg(`Upgraded Stat ${key.toUpperCase()}!`);
    } catch (e) {
        setMsg(isStaleRunError(e) ? STALE_RUN_ACTION_MSG : "Error saving stats.");
    }
  };

  if (loading) return <div className="p-10 text-center">Loading Character...</div>;
  if (!char) return <div className="p-10 text-center">No character found. <Link href="/login" className="underline">Return to login</Link></div>;

  return (
    <main className="min-h-screen p-6 max-w-4xl mx-auto space-y-8">
      {/* HEADER */}
      <header className="flex justify-between items-end border-b border-gray-200 dark:border-gray-700 pb-4">
        <div>  
          <div>
            <h1 className="text-4xl font-black uppercase tracking-tighter text-gray-900 dark:text-white">{char.name}</h1>
            <div className="text-sm text-gray-500 dark:text-gray-400 mb-2">• Level {char.level} •</div>
          </div>

          {/* XP BAR SECTION START */}
          {(() => {
            const nextLevelXp = calculateXpToNextLevel(char.level);
            const xpPercent = Math.min(100, Math.max(0, (char.xp / nextLevelXp) * 100));

            return (
              <div className="w-full max-w-[220px] mt-1 group">
                <div className="flex justify-between items-center text-[10px] font-bold text-gray-600 dark:text-gray-300 mb-0.5 uppercase tracking-wide">
                  <span>XP Progress: </span>
                  <span className="group-hover:text-indigo-600 dark:group-hover:text-indigo-400 transition-colors">
                    {char.xp} / {nextLevelXp}
                  </span>
                </div>
                <div className="h-2 w-full bg-gray-200 dark:bg-gray-700 rounded-full overflow-hidden">
                  <div 
                    className="h-full bg-indigo-500 dark:bg-indigo-400 rounded-full transition-all duration-500 ease-out shadow-[0_0_10px_rgba(99,102,241,0.5)]"
                    style={{ width: `${xpPercent}%` }}
                  />
                </div>
              </div>
            );
          })()}
          {/* XP BAR SECTION END */}

        </div>

        <div className="flex flex-col items-end gap-2">
          <div className="text-2xl font-bold text-yellow-600 dark:text-yellow-500 flex items-center gap-2">
            <GameIcon name="gold" fallback="🪙" size="xl" /> {char.gold} G
          </div>
          <nav aria-label="Page navigation" className="flex flex-wrap justify-end gap-2">
            <Link href="/map" className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-gray-300 bg-white px-3 py-1.5 text-sm font-bold text-gray-800 transition-colors hover:bg-gray-100 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100 dark:hover:bg-gray-700">
              <GameIcon name="map" fallback="🗺️" size="sm" /> Map
            </Link>
            <Link href="/" className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-gray-300 bg-white px-3 py-1.5 text-sm font-bold text-gray-800 transition-colors hover:bg-gray-100 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100 dark:hover:bg-gray-700">
              <GameIcon name="home" fallback="🏠" size="sm" /> Main menu
            </Link>
          </nav>
        </div>
      </header>

      {/* STATUS MESSAGE POPUP */}
      {msg && <div className="bg-blue-50 dark:bg-blue-900/30 text-blue-800 dark:text-blue-200 p-3 rounded-xl text-center font-bold animate-pulse border border-blue-200 dark:border-blue-800">{msg}</div>}

      {isBattleLocked && (
        <div
          role="status"
          className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-xl border border-amber-300 bg-amber-50 p-3.5 text-xs font-medium text-amber-900 dark:border-amber-700 dark:bg-amber-950/50 dark:text-amber-100"
        >
          <span>{BATTLE_LOCK_INVENTORY_BLOCKED_MSG}</span>
          <button
            type="button"
            onClick={() => setUiClockMs(Date.now())}
            className="shrink-0 rounded-lg border border-amber-400 bg-amber-100 px-3 py-1.5 text-[11px] font-bold text-amber-900 hover:bg-amber-200 dark:border-amber-600 dark:bg-amber-900/60 dark:text-amber-100 dark:hover:bg-amber-800/70"
          >
            Check again
          </button>
        </div>
      )}

      <div className="grid md:grid-cols-2 gap-8">
        
        {/* LEFT COL: STATS & GEAR */}
        <div className="space-y-6">
          
          {/* NEW INTERACTIVE STATS SECTION */}
          <section className="bg-white dark:bg-gray-800 dark:text-gray-100 p-6 rounded-2xl shadow-sm border border-gray-200 dark:border-gray-700 space-y-4 transition-colors">
            
            {/* Stats Header with Save Button */}
            <div className="flex justify-between items-center">
                <h2 className="text-xl font-bold">Character Stats</h2>
                <div className="flex gap-2 items-center">
                   <div className="bg-yellow-100 text-yellow-800 dark:bg-yellow-900/40 dark:text-yellow-200 px-3 py-1 rounded-full text-xs font-bold border border-yellow-200 dark:border-yellow-700/50">
                      PTS: {(char.unspentPoints || 0) - (pendingUpgrades.a + pendingUpgrades.b + pendingUpgrades.c + pendingUpgrades.d)}
                   </div>
                   {(pendingUpgrades.a + pendingUpgrades.b + pendingUpgrades.c + pendingUpgrades.d) > 0 && (
                       <button 
                       onClick={commitUpgrades} 
                       disabled={isSaving}
                       className="bg-green-600 text-white dark:bg-green-500 dark:text-white text-xs px-3 py-1 rounded font-bold hover:bg-green-500 dark:hover:bg-green-400 shadow-lg disabled:bg-gray-400 dark:disabled:bg-gray-600 transition-colors"
                     >
                       {isSaving ? "SAVING..." : "CONFIRM ✔"}
                     </button>
                   )}
                </div>
            </div>

            {/* STAT BOXES GRID */}
            <div className="grid grid-cols-2 gap-3">
              {/* 1. HEALTH BOX */}
              {(() => {
                  const maxHp = derivedStats.maxHp;
                  const currentHp = clampHpToEffectiveMax(char.hp ?? char.maxHp, maxHp);
                  
                  return (
                      <div className="p-3 border rounded-xl flex flex-col justify-between h-28 bg-white dark:bg-gray-700/30 border-gray-200 dark:border-gray-600">
                      <HealthBar label="Health" current={currentHp} max={maxHp} />
                      </div>
                  );
              })()}

              {/* 2. MULTIPLIER (K) BOX */}
              <div className="p-3 border rounded-xl flex flex-col justify-between h-28 bg-white dark:bg-gray-700/30 border-gray-200 dark:border-gray-600">
                  <span className="text-[10px] font-black uppercase tracking-tighter text-gray-500 dark:text-gray-400">Multiplier (k)</span>
                  <span className="text-xl font-black text-purple-600 dark:text-purple-400">
                      x{derivedStats.k.toFixed(2)}
                  </span>
                  <div className="mt-auto text-[9px] font-bold text-gray-600 dark:text-gray-300 text-right">
                      GEAR BONUS
                  </div>
              </div>
              <StatUpgradeBox 
                label="Mastery (a)" 
                flavor="Massively boosts damage on the hardest challenges."
                value={derivedStats.a} 
                pending={pendingUpgrades.a}
                locked={char.level < 50} 
                unlockLevel={50}
                canAfford={((char.unspentPoints || 0) - (pendingUpgrades.a + pendingUpgrades.b + pendingUpgrades.c + pendingUpgrades.d)) > 0}
                onIncrement={() => handlePendingChange('a', 1)}
                onDecrement={() => handlePendingChange('a', -1)}
                color="text-red-600 dark:text-red-400"
              />
              <StatUpgradeBox 
                label="Insight (b)" 
                flavor="Greatly increases damage on difficult questions."
                value={derivedStats.b}
                pending={pendingUpgrades.b}
                locked={char.level < 20} 
                unlockLevel={20}
                canAfford={((char.unspentPoints || 0) - (pendingUpgrades.a + pendingUpgrades.b + pendingUpgrades.c + pendingUpgrades.d)) > 0}
                onIncrement={() => handlePendingChange('b', 1)}
                onDecrement={() => handlePendingChange('b', -1)}
                color="text-orange-600 dark:text-orange-400"
              />
              <StatUpgradeBox 
                label="Understanding (c)" 
                flavor="Improves your damage consistently on all questions."
                value={derivedStats.c} 
                pending={pendingUpgrades.c}
                locked={false}
                canAfford={((char.unspentPoints || 0) - (pendingUpgrades.a + pendingUpgrades.b + pendingUpgrades.c + pendingUpgrades.d)) > 0}
                onIncrement={() => handlePendingChange('c', 1)}
                onDecrement={() => handlePendingChange('c', -1)}
                color="text-blue-600 dark:text-blue-400"
              />
              <StatUpgradeBox 
                label="Focus (d)" 
                flavor="Increases the minimum damage you deal, especially on easy questions."
                value={derivedStats.d} 
                pending={pendingUpgrades.d}
                locked={false}
                canAfford={((char.unspentPoints || 0) - (pendingUpgrades.a + pendingUpgrades.b + pendingUpgrades.c + pendingUpgrades.d)) > 0}
                onIncrement={() => handlePendingChange('d', 1)}
                onDecrement={() => handlePendingChange('d', -1)}
                color="text-green-600 dark:text-green-400"
              />
            </div>
            
            {/* DAMAGE FORMULA TOGGLE & PREVIEW */}
            <div className="space-y-2">
              <button 
                onClick={() => setShowFormula(!showFormula)}
                className="w-full py-3 px-4 bg-purple-50 dark:bg-purple-900/20 border border-purple-200 dark:border-purple-800 rounded-xl text-purple-700 dark:text-purple-300 text-xs font-bold flex justify-between items-center hover:bg-purple-100 dark:hover:bg-purple-900/40 transition-colors shadow-sm"
              >
                <div className="flex items-center gap-2">
                  <span>{showFormula ? "▼ HIDE" : "▶ VIEW"} DAMAGE FUNCTION</span>
                </div>
                <span className="font-mono text-sm bg-white dark:bg-black/50 px-2 py-1 rounded border border-purple-100 dark:border-purple-800">
                  {derivedStats.currentPower.toFixed(2)} Dmg
                </span>
              </button>

              {showFormula && (
                <div className="p-4 bg-gray-900 dark:bg-black text-gray-100 rounded-xl space-y-3 border border-transparent dark:border-gray-800 shadow-inner animate-in slide-in-from-top-2 fade-in duration-300">
                  <div className="text-center text-xs text-gray-400 mb-1 font-mono uppercase tracking-widest">Damage Formula</div>
                  
                  {/* Math Formula */}
                  <div className="text-[10px] md:text-xs overflow-x-auto text-center text-purple-300 py-2">
                      <BlockMath math="y = k \cdot [ \frac{a}{400}x^3 + \frac{b}{40}x^2 + (1 + \frac{c}{10})x + \frac{d}{2} ]" />
                  </div>
                  
                  {/* Slider and Results */}
                  <div className="border-t border-gray-700 dark:border-gray-800 pt-3 mt-3">
                      <div className="flex justify-between text-xs font-bold text-gray-400 mb-2">
                        <span>DIFFICULTY (x): <span className="text-purple-300 text-lg ml-2">{previewX} min</span></span>
                        <span>DAMAGE: <span className="text-white text-lg ml-2">{derivedStats.currentPower.toFixed(2)}</span></span>
                      </div>
                      
                      <input 
                        type="range" min="1" max="15" step="1" 
                        value={previewX} 
                        onChange={(e) => setPreviewX(parseInt(e.target.value))}
                        className="w-full h-2 bg-gray-700 rounded-lg appearance-none cursor-pointer accent-purple-500 dark:accent-purple-400"
                      />
                      
                      <div className="flex justify-between text-[10px] text-gray-500 dark:text-gray-300 mt-1 font-mono">
                        <span>x=1 (Trivial)</span>
                        <span>x=15 (VERY Hard)</span>
                      </div>
                  </div>
                </div>
              )}
            </div>
            
            <div className="pt-2 border-t border-gray-100 dark:border-gray-700 text-center text-xs text-gray-600 dark:text-gray-300 italic">
                Values shown include equipment bonuses.
            </div>
          </section>

          {/* EQUIPPED GEAR SECTION */}
          <section className="bg-white dark:bg-gray-800 dark:text-gray-100 p-6 rounded-2xl shadow-sm border border-gray-200 dark:border-gray-700 space-y-4">
            <h2 className="text-xl font-bold flex items-center gap-2.5">
              <GameIcon name="equippedGear" fallback="🎒" size="md" /> Equipped Gear
            </h2>
            <div className="space-y-2">
            <EquipRow slotName="Main Hand" slotKey="mainHand" equippedId={char.equipment?.mainHand} gameItems={gameItems} inventory={char.inventory} onUnequip={() => handleUnequip('mainHand')} isBattleLocked={isBattleLocked} />
            <EquipRow slotName="Off Hand" slotKey="offHand" equippedId={char.equipment?.offHand} gameItems={gameItems} inventory={char.inventory} onUnequip={() => handleUnequip('offHand')} isBattleLocked={isBattleLocked} />
            <EquipRow slotName="Armor" slotKey="armor" equippedId={char.equipment?.armor} gameItems={gameItems} inventory={char.inventory} onUnequip={() => handleUnequip('armor')} isBattleLocked={isBattleLocked} />
            <EquipRow slotName="Head" slotKey="head" equippedId={char.equipment?.head} gameItems={gameItems} inventory={char.inventory} onUnequip={() => handleUnequip('head')} isBattleLocked={isBattleLocked} />
            </div>
          </section>
        </div>

        {/* RIGHT COL: SKILLS & BACKPACK */}
        <div className="space-y-6">

            {/* BACKPACK INVENTORY */}
            <div className="bg-white dark:bg-gray-800 dark:text-gray-100 p-6 rounded-2xl shadow-sm border border-gray-200 dark:border-gray-700 h-fit transition-colors">
                <div className="flex justify-between items-center mb-4">
                    <h2 className="text-xl font-bold flex items-center gap-2.5">
                      <GameIcon name="inventory" fallback="🎒" size="md" /> Backpack ({char.inventory.length})
                    </h2>
                </div>
                
                <div className="grid grid-cols-2 gap-3 max-h-[500px] overflow-y-auto pr-2 custom-scrollbar">
                    {char.inventory.length === 0 && (
                    <p className="col-span-2 text-gray-600 dark:text-gray-300 text-center py-8">Your bag is empty.</p>
                    )}
                    
                    {char.inventory.map((item) => {
                        const def = gameItems[item.itemId] || (item.itemId === 'achievement_log' ? {
                            id: 'achievement_log',
                            name: 'Achievement Log',
                            type: 'misc' as const,
                            price: 0,
                            description: 'An official record of your earned Pokemáticos achievement reward codes.',
                        } : null);
                        if (!def) return null; 
                        const isEquipped = Object.values(char.equipment || {}).includes(item.instanceId);

                        return (
                        <InventoryItemCard 
                            key={item.instanceId}
                            item={item}
                            def={def}
                            isEquipped={isEquipped}
                            isBattleLocked={isBattleLocked}
                            onEquip={handleEquip}
                            onUse={handleUse}
                            onSell={handleSell}
                        />
                        );
                    })}
                </div>
            </div>

            {/* SKILLS SECTION */}
            <section className="bg-white dark:bg-gray-800 dark:text-gray-100 p-6 rounded-2xl shadow-sm border border-gray-200 dark:border-gray-700 space-y-6">
                <h2 className="text-xl font-bold">Skills</h2>
                <div className="flex flex-wrap justify-around items-center gap-y-12 gap-x-4 pt-8">
                    <SkillCircle
                        name="Number and Algebra"
                        color="red"
                        value={char.skills?.algebra || 0}
                    />
                    <SkillCircle
                        name="Functions"
                        color="green"
                        value={char.skills?.functions || 0}
                    />
                    <SkillCircle
                        name="Geometry and Trigonometry"
                        color="blue"
                        value={char.skills?.geometry || 0}
                    />
                    <SkillCircle
                        name="Statistics and Probability"
                        color="yellow"
                        value={char.skills?.probabilityAndStatistics || 0}
                    />
                    <SkillCircle
                        name="Calculus"
                        color="violet"
                        value={char.skills?.calculus || 0}
                    />
                </div>
            </section>
        </div>
      </div>

      {/* ACHIEVEMENT LOG MODAL */}
      {showAchievementLogModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm animate-in fade-in duration-200">
          <div className="relative w-full max-w-2xl bg-white dark:bg-gray-900 border border-purple-500/40 rounded-2xl shadow-2xl p-6 overflow-hidden flex flex-col max-h-[85vh]">
            
            {/* Modal Header */}
            <div className="flex items-center justify-between pb-4 border-b border-gray-200 dark:border-gray-800">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-purple-100 dark:bg-purple-950/60 border border-purple-300 dark:border-purple-700 flex items-center justify-center text-xl shrink-0">
                  📜
                </div>
                <div>
                  <h3 className="text-xl font-black text-gray-900 dark:text-white flex items-center gap-2">
                    Achievement Log
                    <span className="text-xs px-2 py-0.5 rounded-full font-bold bg-purple-100 text-purple-700 dark:bg-purple-900/50 dark:text-purple-300 border border-purple-300 dark:border-purple-700">
                      Pokemáticos
                    </span>
                  </h3>
                  <p className="text-xs text-gray-500 dark:text-gray-400">
                    Your earned Pokemáticos achievement reward codes
                  </p>
                </div>
              </div>
              <button
                onClick={() => setShowAchievementLogModal(false)}
                className="p-1.5 rounded-lg text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors"
                title="Close"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Student ID Info Banner */}
            <div className="my-4 p-3.5 rounded-xl bg-purple-50 dark:bg-purple-950/30 border border-purple-200 dark:border-purple-800/60 text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <span className="text-gray-500 dark:text-gray-400 font-semibold uppercase text-[10px] tracking-wider block">
                  Linked Pokemáticos ID
                </span>
                <span className="font-mono font-bold text-sm text-purple-900 dark:text-purple-200">
                  {char?.pkmStudentId || "None registered"}
                </span>
              </div>
              {!char?.pkmStudentId ? (
                <div className="text-[11px] text-amber-600 dark:text-amber-400 font-medium">
                  Configure your ID in Main Menu &gt; Settings to link new achievements.
                </div>
              ) : (
                <div className="text-[11px] text-green-700 dark:text-green-400 font-medium flex items-center gap-1">
                  <Check className="w-3.5 h-3.5" /> Synchronized with Pokemáticos
                </div>
              )}
            </div>

            {/* Achievement Codes List */}
            <div className="flex-1 overflow-y-auto space-y-3 pr-1 custom-scrollbar">
              {(!char?.pkmAchievements || Object.keys(char.pkmAchievements).length === 0) ? (
                <div className="py-12 text-center text-gray-500 dark:text-gray-400 space-y-2">
                  <div className="text-3xl">🏆</div>
                  <p className="font-semibold text-sm">No achievement codes earned yet.</p>
                  <p className="text-xs max-w-sm mx-auto text-gray-400">
                    Defeat designated bosses and trials in combat to earn official Pokemáticos achievement codes!
                  </p>
                </div>
              ) : (
                Object.values(char.pkmAchievements).map((entry) => (
                  <div
                    key={entry.activityId}
                    className="p-4 rounded-xl border border-gray-200 dark:border-gray-800 bg-gray-50/70 dark:bg-gray-800/50 hover:border-purple-400/50 transition-all flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                  >
                    <div className="space-y-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-bold text-sm text-gray-900 dark:text-white">
                          {entry.activityName || entry.activityId}
                        </span>
                        <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-gray-200 dark:bg-gray-700 text-gray-700 dark:text-gray-300">
                          {entry.activityId}
                        </span>
                      </div>
                      {entry.earnedAt && (
                        <div className="text-[11px] text-gray-500 dark:text-gray-400">
                          Earned: {new Date(entry.earnedAt).toLocaleString()}
                        </div>
                      )}
                      <div className="font-mono font-bold text-xs sm:text-sm text-purple-700 dark:text-purple-300 tracking-wider select-all pt-1">
                        {entry.code}
                      </div>
                    </div>

                    <button
                      onClick={() => handleCopyCode(entry.activityId, entry.code)}
                      className={`px-3 py-2 rounded-lg text-xs font-bold shrink-0 flex items-center justify-center gap-1.5 transition-all active:scale-95 ${
                        copiedCodeId === entry.activityId
                          ? "bg-green-600 text-white shadow-md shadow-green-600/30"
                          : "bg-purple-600 hover:bg-purple-500 text-white shadow-md shadow-purple-600/20"
                      }`}
                    >
                      {copiedCodeId === entry.activityId ? (
                        <>
                          <Check className="w-3.5 h-3.5" /> Copied!
                        </>
                      ) : (
                        <>
                          <Copy className="w-3.5 h-3.5" /> Copy Code
                        </>
                      )}
                    </button>
                  </div>
                ))
              )}
            </div>

            {/* Modal Footer */}
            <div className="pt-4 mt-4 border-t border-gray-200 dark:border-gray-800 flex justify-end">
              <button
                onClick={() => setShowAchievementLogModal(false)}
                className="px-4 py-2 rounded-xl text-xs font-bold bg-gray-100 hover:bg-gray-200 dark:bg-gray-800 dark:hover:bg-gray-700 text-gray-800 dark:text-gray-200 transition-colors"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
      {levelStoryQueue.active && levelStorySaveError && (
        <div className="fixed inset-0 z-[120] flex items-center justify-center bg-black/80 p-4">
          <div className="max-w-sm w-full rounded-2xl border border-amber-500/40 bg-gray-900 text-white p-6 text-center space-y-4">
            <h2 className="text-lg font-bold">Could not save story reward</h2>
            <p className="text-sm text-gray-300">{levelStorySaveError}</p>
            <div className="flex flex-col gap-2">
              <button
                type="button"
                onClick={() => void handleCompleteLevelStory()}
                className="w-full rounded-lg bg-amber-500 px-4 py-2.5 text-sm font-bold text-gray-950 hover:bg-amber-400"
              >
                Retry Save
              </button>
              <button
                type="button"
                onClick={() => {
                  setLevelStorySaveError("");
                  setLevelStoryQueue((prev) => advanceStoryQueue(prev, activeCharOriginRef.current));
                }}
                className="w-full rounded-lg border border-white/15 bg-white/5 px-4 py-2 text-sm font-semibold text-gray-200 hover:bg-white/10"
              >
                Continue
              </button>
            </div>
          </div>
        </div>
      )}
      {levelStoryQueue.active && !levelStorySaveError && (
        <div className="fixed inset-0 z-[120]">
          <StoryPlayer
            story={levelStoryQueue.active.story}
            origin={levelStoryQueue.active.origin}
            onComplete={() => void handleCompleteLevelStory()}
            onStaleRun={() => setLevelStoryQueue(createEmptyStoryQueue())}
            onInvalidStory={() => setLevelStoryQueue((prev) => advanceStoryQueue(prev, activeCharOriginRef.current))}
          />
        </div>
      )}
    </main>
  );
}