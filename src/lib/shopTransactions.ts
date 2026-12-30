import type { Character, GameItem, InventoryItem, PkmAchievementEntry } from '@/types/game';
import { hasPendingProgression } from './progression';
import {
  canBuyItem,
  canRepairItem,
  canSellItem,
  UNEQUIP_BEFORE_SELL_MSG,
} from './itemPolicy';
import {
  applyItemRepairToInstance,
  calculateEffectiveMaxHp,
  calculatePotionHealAmount,
  clampHpToEffectiveMax,
  computeHpAfterEquipmentChange,
  INSUFFICIENT_HP_EQUIPMENT_CHANGE_MSG,
  isBrokenWeaponInstance,
  itemHasCombatBuffs,
  itemHasHeal,
  resolveItemDurability,
} from './gameStats';
import {
  ACHIEVEMENT_LOG_ITEM_ID,
  ensureAchievementLogItem,
  getMissingEncounterAchievements,
  getMissingLevelMilestoneAchievements,
  recalculateAllPkmCodes,
  type EncounterAchievementSource,
} from './pkm';
import {
  BattleLockCheckContext,
  checkBattleLockForExternalOp,
} from './battleLock';

export const PENDING_PROGRESSION_SHOP_MSG =
  'New progress is waiting on the World Map. Return to the map to continue before trading.';

export type EquipmentSlotKey = keyof NonNullable<Character['equipment']>;

export type ShopTxRejectionReason =
  | 'battle_in_progress'
  | 'pending_progression'
  | 'policy_blocked'
  | 'insufficient_gold'
  | 'item_missing'
  | 'definition_missing'
  | 'not_repairable'
  | 'broken'
  | 'already_pristine'
  | 'invalid_slot'
  | 'already_empty'
  | 'insufficient_hp'
  | 'combat_only'
  | 'full_hp'
  | 'invalid_pkm_id'
  | 'no_changes';

export type TxBuildOutcome<TResult> =
  | {
      ok: true;
      data: Record<string, unknown>;
      result: TResult;
    }
  | {
      ok: false;
      reason: ShopTxRejectionReason;
      message: string;
    };

function readInventory(raw: Record<string, unknown>): InventoryItem[] {
  return Array.isArray(raw.inventory) ? (raw.inventory as InventoryItem[]) : [];
}

function readGold(raw: Record<string, unknown>): number {
  return typeof raw.gold === 'number' && Number.isFinite(raw.gold) ? raw.gold : 0;
}

function readEquipment(raw: Record<string, unknown>): Character['equipment'] {
  const base: Character['equipment'] = { mainHand: null, offHand: null, armor: null, head: null };
  if (raw.equipment && typeof raw.equipment === 'object' && !Array.isArray(raw.equipment)) {
    return { ...base, ...(raw.equipment as Partial<Character['equipment']>) };
  }
  return base;
}

function readBaseMaxHp(raw: Record<string, unknown>): number {
  return typeof raw.maxHp === 'number' && Number.isFinite(raw.maxHp) ? raw.maxHp : 0;
}

function readCurrentHp(raw: Record<string, unknown>): number {
  if (typeof raw.hp === 'number' && Number.isFinite(raw.hp)) return raw.hp;
  return readBaseMaxHp(raw);
}

/**
 * Exact existing sell pricing formula:
 * - Broken weapon (0 durability): 10% of original price (minimum 1)
 * - Standard item: 50% of original price (minimum 1)
 */
export function getAuthoritativeSellPrice(inv: InventoryItem, def?: GameItem): number {
  const basePrice = def?.price ?? def?.goldValue ?? 10;
  if (isBrokenWeaponInstance(inv, def)) {
    return Math.max(1, Math.floor(basePrice * 0.1));
  }
  return Math.max(1, Math.floor(basePrice * 0.5));
}

/**
 * Exact existing repair pricing formula:
 * - 50% of original price rounded up (minimum 1)
 */
export function getAuthoritativeRepairCost(def?: GameItem): number {
  const basePrice = def?.price ?? def?.goldValue ?? 10;
  return Math.max(1, Math.ceil(basePrice * 0.5));
}

export interface BuyItemTxResult {
  newGold: number;
  newInventory: InventoryItem[];
  newItem: InventoryItem;
  price: number;
}

export function buildBuyItemTransaction(
  currentData: Record<string, unknown>,
  params: { item: GameItem; newItem: InventoryItem; battleLock?: BattleLockCheckContext }
): TxBuildOutcome<BuyItemTxResult> {
  const { item, newItem, battleLock } = params;
  const lockCheck = checkBattleLockForExternalOp(currentData, battleLock);
  if (!lockCheck.allowed) {
    return {
      ok: false,
      reason: 'battle_in_progress',
      message: lockCheck.message,
    };
  }
  if (hasPendingProgression(currentData as unknown as Character)) {
    return {
      ok: false,
      reason: 'pending_progression',
      message: PENDING_PROGRESSION_SHOP_MSG,
    };
  }

  const buyPolicy = canBuyItem(item);
  if (!buyPolicy.allowed) {
    return {
      ok: false,
      reason: 'policy_blocked',
      message: buyPolicy.reason || 'This item cannot be purchased.',
    };
  }

  const currentGold = readGold(currentData);
  const price = typeof item.price === 'number' && Number.isFinite(item.price) ? item.price : 0;
  if (currentGold < price) {
    return {
      ok: false,
      reason: 'insufficient_gold',
      message: 'Insufficient gold',
    };
  }

  const currentInventory = readInventory(currentData);
  const newGold = currentGold - price;
  const newInventory = [...currentInventory, newItem];

  return {
    ok: true,
    data: {
      gold: newGold,
      inventory: newInventory,
      ...lockCheck.cleanupFields,
    },
    result: {
      newGold,
      newInventory,
      newItem,
      price,
    },
  };
}

export interface SellItemTxResult {
  newGold: number;
  newInventory: InventoryItem[];
  sellPrice: number;
  isBroken: boolean;
  itemName: string;
  soldItem: InventoryItem;
}

export function buildSellItemTransaction(
  currentData: Record<string, unknown>,
  params: {
    instanceId: string;
    gameItems: Record<string, GameItem>;
    checkPendingProgression?: boolean;
    requireDefinition?: boolean;
    battleLock?: BattleLockCheckContext;
  }
): TxBuildOutcome<SellItemTxResult> {
  const {
    instanceId,
    gameItems,
    checkPendingProgression = false,
    requireDefinition = false,
    battleLock,
  } = params;

  const lockCheck = checkBattleLockForExternalOp(currentData, battleLock);
  if (!lockCheck.allowed) {
    return {
      ok: false,
      reason: 'battle_in_progress',
      message: lockCheck.message,
    };
  }

  if (checkPendingProgression && hasPendingProgression(currentData as unknown as Character)) {
    return {
      ok: false,
      reason: 'pending_progression',
      message: PENDING_PROGRESSION_SHOP_MSG,
    };
  }

  const currentInventory = readInventory(currentData);
  const target = currentInventory.find((i) => i.instanceId === instanceId);
  if (!target) {
    return {
      ok: false,
      reason: 'item_missing',
      message: 'This item is no longer in your inventory.',
    };
  }

  const def = gameItems[target.itemId];
  if (requireDefinition && !def) {
    return {
      ok: false,
      reason: 'definition_missing',
      message: 'This item cannot be sold right now.',
    };
  }

  const currentEquipment = readEquipment(currentData);
  const sellPolicy = canSellItem(target, def, currentEquipment);
  if (!sellPolicy.allowed) {
    return {
      ok: false,
      reason: 'policy_blocked',
      message: sellPolicy.reason || UNEQUIP_BEFORE_SELL_MSG,
    };
  }

  const isBroken = isBrokenWeaponInstance(target, def);
  const sellPrice = getAuthoritativeSellPrice(target, def);
  const newGold = readGold(currentData) + sellPrice;
  const newInventory = currentInventory.filter((i) => i.instanceId !== instanceId);
  const itemName = def?.name || target.customData?.title || 'Item';

  return {
    ok: true,
    data: {
      gold: newGold,
      inventory: newInventory,
      ...lockCheck.cleanupFields,
    },
    result: {
      newGold,
      newInventory,
      sellPrice,
      isBroken,
      itemName,
      soldItem: target,
    },
  };
}

export interface RepairItemTxResult {
  newGold: number;
  newInventory: InventoryItem[];
  repairCost: number;
  repairedItem: InventoryItem;
  itemName: string;
}

export function buildRepairItemTransaction(
  currentData: Record<string, unknown>,
  params: {
    instanceId: string;
    gameItems: Record<string, GameItem>;
    checkPendingProgression?: boolean;
    battleLock?: BattleLockCheckContext;
  }
): TxBuildOutcome<RepairItemTxResult> {
  const { instanceId, gameItems, checkPendingProgression = false, battleLock } = params;

  const lockCheck = checkBattleLockForExternalOp(currentData, battleLock);
  if (!lockCheck.allowed) {
    return {
      ok: false,
      reason: 'battle_in_progress',
      message: lockCheck.message,
    };
  }

  if (checkPendingProgression && hasPendingProgression(currentData as unknown as Character)) {
    return {
      ok: false,
      reason: 'pending_progression',
      message: PENDING_PROGRESSION_SHOP_MSG,
    };
  }

  const currentInventory = readInventory(currentData);
  const target = currentInventory.find((i) => i.instanceId === instanceId);
  if (!target) {
    return {
      ok: false,
      reason: 'item_missing',
      message: 'This item is no longer in your inventory.',
    };
  }

  const def = gameItems[target.itemId];
  const repairPolicy = canRepairItem(target, def);
  if (!repairPolicy.allowed) {
    return {
      ok: false,
      reason: 'policy_blocked',
      message: repairPolicy.reason || 'This item cannot be repaired.',
    };
  }

  const durability = resolveItemDurability(target, def);
  if (!durability.hasDurability || durability.maxDurability === null) {
    return {
      ok: false,
      reason: 'not_repairable',
      message: 'This item does not need repairs.',
    };
  }
  if (durability.isBroken) {
    return {
      ok: false,
      reason: 'broken',
      message: 'Broken weapons cannot be repaired! You can only sell them for scrap.',
    };
  }
  if (durability.isPristine) {
    return {
      ok: false,
      reason: 'already_pristine',
      message: 'This weapon is already at maximum durability.',
    };
  }

  const repairCost = getAuthoritativeRepairCost(def);
  const currentGold = readGold(currentData);
  if (currentGold < repairCost) {
    return {
      ok: false,
      reason: 'insufficient_gold',
      message: 'Insufficient gold for repairs.',
    };
  }

  const repairedItem = applyItemRepairToInstance(target, def);
  if (!repairedItem) {
    return {
      ok: false,
      reason: 'not_repairable',
      message: 'This item cannot be repaired.',
    };
  }

  const newGold = currentGold - repairCost;
  const newInventory = currentInventory.map((i) =>
    i.instanceId === instanceId ? repairedItem : i
  );
  const itemName = def?.name || 'weapon';

  return {
    ok: true,
    data: {
      gold: newGold,
      inventory: newInventory,
      ...lockCheck.cleanupFields,
    },
    result: {
      newGold,
      newInventory,
      repairCost,
      repairedItem,
      itemName,
    },
  };
}

export interface EquipItemTxResult {
  slot: EquipmentSlotKey;
  newEquipment: Character['equipment'];
  newHp: number;
  itemName: string;
}

export function resolveEquipmentSlot(def?: GameItem | null): EquipmentSlotKey | null {
  if (!def) return null;
  if (def.slot) return def.slot as EquipmentSlotKey;
  const typeStr = def.type as string;
  if (typeStr === 'armor') return 'armor';
  if (typeStr === 'mainHand' || typeStr === 'weapon') return 'mainHand';
  if (typeStr === 'offHand' || typeStr === 'shield') return 'offHand';
  if (typeStr === 'head') return 'head';
  return null;
}

export function buildEquipItemTransaction(
  currentData: Record<string, unknown>,
  params: {
    instanceId: string;
    gameItems: Record<string, GameItem>;
    battleLock?: BattleLockCheckContext;
  }
): TxBuildOutcome<EquipItemTxResult> {
  const { instanceId, gameItems, battleLock } = params;
  const lockCheck = checkBattleLockForExternalOp(currentData, battleLock);
  if (!lockCheck.allowed) {
    return {
      ok: false,
      reason: 'battle_in_progress',
      message: lockCheck.message,
    };
  }

  const currentInventory = readInventory(currentData);
  const target = currentInventory.find((i) => i.instanceId === instanceId);
  if (!target) {
    return {
      ok: false,
      reason: 'item_missing',
      message: 'This item is no longer in your inventory.',
    };
  }

  const def = gameItems[target.itemId];
  if (!def) {
    return {
      ok: false,
      reason: 'definition_missing',
      message: 'This item cannot be equipped.',
    };
  }

  const slot = resolveEquipmentSlot(def);
  if (!slot) {
    return {
      ok: false,
      reason: 'invalid_slot',
      message: 'This item cannot be equipped.',
    };
  }

  if (isBrokenWeaponInstance(target, def)) {
    return {
      ok: false,
      reason: 'broken',
      message: 'Broken weapons cannot be equipped.',
    };
  }

  const currentEquipment = readEquipment(currentData);
  const newEquipment: Character['equipment'] = { ...currentEquipment, [slot]: target.instanceId };
  const hpResult = computeHpAfterEquipmentChange(
    readBaseMaxHp(currentData),
    readCurrentHp(currentData),
    currentEquipment,
    newEquipment,
    currentInventory,
    gameItems
  );
  if (!hpResult.allowed || hpResult.proposedHp === null) {
    return {
      ok: false,
      reason: 'insufficient_hp',
      message: hpResult.reason || INSUFFICIENT_HP_EQUIPMENT_CHANGE_MSG,
    };
  }

  return {
    ok: true,
    data: {
      [`equipment.${slot}`]: target.instanceId,
      hp: hpResult.proposedHp,
      ...lockCheck.cleanupFields,
    },
    result: {
      slot,
      newEquipment,
      newHp: hpResult.proposedHp,
      itemName: def.name,
    },
  };
}

export interface UnequipItemTxResult {
  slot: EquipmentSlotKey;
  newEquipment: Character['equipment'];
  newHp: number;
}

export function buildUnequipItemTransaction(
  currentData: Record<string, unknown>,
  params: {
    slot: EquipmentSlotKey;
    gameItems: Record<string, GameItem>;
    battleLock?: BattleLockCheckContext;
  }
): TxBuildOutcome<UnequipItemTxResult> {
  const { slot, gameItems, battleLock } = params;
  const lockCheck = checkBattleLockForExternalOp(currentData, battleLock);
  if (!lockCheck.allowed) {
    return {
      ok: false,
      reason: 'battle_in_progress',
      message: lockCheck.message,
    };
  }

  const currentInventory = readInventory(currentData);
  const currentEquipment = readEquipment(currentData);
  if (!currentEquipment[slot]) {
    return {
      ok: false,
      reason: 'already_empty',
      message: `No item equipped in ${slot}.`,
    };
  }

  const newEquipment: Character['equipment'] = { ...currentEquipment, [slot]: null };
  const hpResult = computeHpAfterEquipmentChange(
    readBaseMaxHp(currentData),
    readCurrentHp(currentData),
    currentEquipment,
    newEquipment,
    currentInventory,
    gameItems
  );
  if (!hpResult.allowed || hpResult.proposedHp === null) {
    return {
      ok: false,
      reason: 'insufficient_hp',
      message: hpResult.reason || INSUFFICIENT_HP_EQUIPMENT_CHANGE_MSG,
    };
  }

  return {
    ok: true,
    data: {
      [`equipment.${slot}`]: null,
      hp: hpResult.proposedHp,
      ...lockCheck.cleanupFields,
    },
    result: {
      slot,
      newEquipment,
      newHp: hpResult.proposedHp,
    },
  };
}

export interface ConsumePotionTxResult {
  newHp: number;
  effectiveMaxHp: number;
  healAmt: number;
  newInventory: InventoryItem[];
  itemName: string;
}

export function buildConsumePotionTransaction(
  currentData: Record<string, unknown>,
  params: {
    instanceId: string;
    gameItems: Record<string, GameItem>;
    battleLock?: BattleLockCheckContext;
  }
): TxBuildOutcome<ConsumePotionTxResult> {
  const { instanceId, gameItems, battleLock } = params;
  const lockCheck = checkBattleLockForExternalOp(currentData, battleLock);
  if (!lockCheck.allowed) {
    return {
      ok: false,
      reason: 'battle_in_progress',
      message: lockCheck.message,
    };
  }

  const currentInventory = readInventory(currentData);
  const target = currentInventory.find((i) => i.instanceId === instanceId);
  if (!target) {
    return {
      ok: false,
      reason: 'item_missing',
      message: 'This potion is no longer in your inventory.',
    };
  }

  const def = gameItems[target.itemId];
  if (!def) {
    return {
      ok: false,
      reason: 'definition_missing',
      message: 'Could not use potion. Please try again.',
    };
  }

  const hasHeal = itemHasHeal(def);
  const hasCombatBuffs = itemHasCombatBuffs(def);
  if (hasCombatBuffs && !hasHeal) {
    return {
      ok: false,
      reason: 'combat_only',
      message: `⚔️ ${def.name} provides temporary combat buffs! Use it during battle.`,
    };
  }

  const currentEquipment = readEquipment(currentData);
  const effectiveMaxHp = calculateEffectiveMaxHp(
    readBaseMaxHp(currentData),
    currentEquipment,
    currentInventory,
    gameItems
  );
  const liveHp = clampHpToEffectiveMax(readCurrentHp(currentData), effectiveMaxHp);
  if (liveHp >= effectiveMaxHp) {
    return {
      ok: false,
      reason: 'full_hp',
      message: hasCombatBuffs
        ? `⚔️ Health is already full! Save ${def.name} for battle buffs.`
        : 'Health is already full!',
    };
  }

  const healAmt = calculatePotionHealAmount(def, effectiveMaxHp);
  const newHp = Math.min(effectiveMaxHp, liveHp + healAmt);
  const newInventory = currentInventory.filter((i) => i.instanceId !== instanceId);

  return {
    ok: true,
    data: {
      hp: newHp,
      inventory: newInventory,
      ...lockCheck.cleanupFields,
    },
    result: {
      newHp,
      effectiveMaxHp,
      healAmt,
      newInventory,
      itemName: def.name,
    },
  };
}

export interface ConsumeGiftTxResult {
  newGold: number;
  goldAmt: number;
  newInventory: InventoryItem[];
  title: string;
  gmNote: string;
}

export function buildConsumeGiftTransaction(
  currentData: Record<string, unknown>,
  params: {
    instanceId?: string;
    itemId: string;
    gameItems: Record<string, GameItem>;
    battleLock?: BattleLockCheckContext;
  }
): TxBuildOutcome<ConsumeGiftTxResult> {
  const { instanceId, itemId, gameItems, battleLock } = params;
  const lockCheck = checkBattleLockForExternalOp(currentData, battleLock);
  if (!lockCheck.allowed) {
    return {
      ok: false,
      reason: 'battle_in_progress',
      message: lockCheck.message,
    };
  }

  const currentInventory = readInventory(currentData);
  const targetIdx = currentInventory.findIndex((i) =>
    instanceId ? i.instanceId === instanceId : i.itemId === itemId
  );
  if (targetIdx === -1) {
    return {
      ok: false,
      reason: 'item_missing',
      message: 'This item is no longer in your inventory.',
    };
  }

  const target = currentInventory[targetIdx];
  const def = gameItems[target.itemId];
  const goldAmt = target.customData?.goldAmount ?? (def?.goldValue ?? 0);
  const newGold = readGold(currentData) + goldAmt;
  const newInventory = currentInventory.filter((_, idx) => idx !== targetIdx);
  const title = target.customData?.title || def?.name || (goldAmt > 0 ? 'Gold Bounty Pouch' : 'GM Message Scroll');
  const gmNote = target.customData?.reason ? ` • "${target.customData.reason}"` : '';

  return {
    ok: true,
    data: {
      ...(goldAmt > 0 ? { gold: newGold } : {}),
      inventory: newInventory,
      ...lockCheck.cleanupFields,
    },
    result: {
      newGold,
      goldAmt,
      newInventory,
      title,
      gmNote,
    },
  };
}

export interface AchievementLogSyncTxResult {
  newInventory?: InventoryItem[];
  missingMilestones: Record<string, PkmAchievementEntry>;
  missingEncounterAchievements: Record<string, PkmAchievementEntry>;
}

export function buildAchievementLogSyncTransaction(
  currentData: Record<string, unknown>,
  params?: {
    battleLock?: BattleLockCheckContext;
    encounters?: EncounterAchievementSource[];
  }
): TxBuildOutcome<AchievementLogSyncTxResult> {
  const lockCheck = checkBattleLockForExternalOp(currentData, params?.battleLock);
  if (!lockCheck.allowed) {
    return {
      ok: false,
      reason: 'battle_in_progress',
      message: lockCheck.message,
    };
  }

  const charData = currentData as Partial<Character>;
  const existingAchievements = charData.pkmAchievements || {};
  const hasPkmContext =
    Boolean(charData.pkmStudentId) || Object.keys(existingAchievements).length > 0;
  if (!hasPkmContext) {
    return { ok: false, reason: 'no_changes', message: '' };
  }

  const currentInventory = readInventory(currentData);
  const hasLog = currentInventory.some((i) => i.itemId === ACHIEVEMENT_LOG_ITEM_ID);
  const missingMilestones = charData.pkmStudentId
    ? getMissingLevelMilestoneAchievements(
        charData.level || 1,
        charData.pkmStudentId,
        existingAchievements
      )
    : {};
  const missingEncounterAchievements =
    charData.pkmStudentId && params?.encounters
      ? getMissingEncounterAchievements({
          encounterWins: charData.encounterWins,
          encounters: params.encounters,
          studentId: charData.pkmStudentId,
          existingAchievements: { ...existingAchievements, ...missingMilestones },
        })
      : {};
  const hasMissingMilestones = Object.keys(missingMilestones).length > 0;
  const hasMissingEncounters = Object.keys(missingEncounterAchievements).length > 0;

  if (hasLog && !hasMissingMilestones && !hasMissingEncounters) {
    return { ok: false, reason: 'no_changes', message: '' };
  }

  const data: Record<string, unknown> = {
    ...lockCheck.cleanupFields,
  };
  let newInventory: InventoryItem[] | undefined;
  if (!hasLog) {
    newInventory = ensureAchievementLogItem(currentInventory);
    data.inventory = newInventory;
  }
  for (const [actId, entry] of Object.entries(missingMilestones)) {
    data[`pkmAchievements.${actId}`] = entry;
  }
  for (const [actId, entry] of Object.entries(missingEncounterAchievements)) {
    data[`pkmAchievements.${actId}`] = entry;
  }

  return {
    ok: true,
    data,
    result: {
      newInventory,
      missingMilestones,
      missingEncounterAchievements,
    },
  };
}

export interface SavePkmIdTxResult {
  pkmStudentId: string;
  pkmAchievements: Record<string, PkmAchievementEntry>;
  newInventory: InventoryItem[];
}

/**
 * Authoritatively updates a character's Pokemáticos Public ID, recalculates all saved
 * codes from the live transaction snapshot, and ensures the Achievement Log item is
 * present without overwriting concurrent inventory changes or bypassing an active battle lock.
 */
export function buildSavePkmIdTransaction(
  currentData: Record<string, unknown>,
  params: {
    pkmStudentId: string;
    battleLock?: BattleLockCheckContext;
    encounters?: EncounterAchievementSource[];
  }
): TxBuildOutcome<SavePkmIdTxResult> {
  const cleanId = typeof params.pkmStudentId === 'string' ? params.pkmStudentId.trim() : '';
  if (!cleanId) {
    return {
      ok: false,
      reason: 'invalid_pkm_id',
      message: 'Please enter a valid Pokemáticos Public ID.',
    };
  }

  const lockCheck = checkBattleLockForExternalOp(currentData, params.battleLock);
  if (!lockCheck.allowed) {
    return {
      ok: false,
      reason: 'battle_in_progress',
      message: lockCheck.message,
    };
  }

  const charData = currentData as Partial<Character>;
  const oldAchievements = charData.pkmAchievements || {};
  const recalculatedAchievements = recalculateAllPkmCodes(oldAchievements, cleanId);
  const missingMilestones = getMissingLevelMilestoneAchievements(
    charData.level || 1,
    cleanId,
    recalculatedAchievements
  );
  const mergedWithMilestones: Record<string, PkmAchievementEntry> = {
    ...recalculatedAchievements,
    ...missingMilestones,
  };
  const missingEncounterAchievements = params.encounters
    ? getMissingEncounterAchievements({
        encounterWins: charData.encounterWins,
        encounters: params.encounters,
        studentId: cleanId,
        existingAchievements: mergedWithMilestones,
      })
    : {};
  const updatedAchievements: Record<string, PkmAchievementEntry> = {
    ...mergedWithMilestones,
    ...missingEncounterAchievements,
  };
  const updatedInventory = ensureAchievementLogItem(readInventory(currentData));

  return {
    ok: true,
    data: {
      pkmStudentId: cleanId,
      pkmAchievements: updatedAchievements,
      inventory: updatedInventory,
      ...lockCheck.cleanupFields,
    },
    result: {
      pkmStudentId: cleanId,
      pkmAchievements: updatedAchievements,
      newInventory: updatedInventory,
    },
  };
}
