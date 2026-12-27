import type { Character, GameItem, InventoryItem } from '@/types/game';

export const HP_FLOOR_EPSILON = 1e-9;
export const DEFAULT_QUESTION_TIME_SECONDS = 30;
export const DEFAULT_TIME_MULTIPLIER = 1;

export interface EquipmentHpModifiers {
  flat: number;
  pctBonus: number;
}

export interface EquipmentTimeModifiers {
  flat: number;
  pctBonus: number;
}

export interface EffectiveBattleStats {
  a: number;
  b: number;
  c: number;
  d: number;
  k: number;
  xBonus: number;
  maxHp: number;
  timeFlat: number;
  timePctBonus: number;
}

export interface StatDisplayEntry {
  key: string;
  label: string;
  value: string;
  category: 'poly' | 'x' | 'k' | 'maxHp' | 'heal' | 'time' | 'durability';
}

export interface CombatStatBuffInput {
  a?: number;
  b?: number;
  c?: number;
  d?: number;
  xBonus?: number;
  kBonus?: number;
  maxHpFlat?: number;
  maxHpPctBonus?: number;
}

/**
 * Converts a multiplier factor into its additive percentage bonus.
 * Confirmed factor convention for `stats.maxHp.mult` and `stats.time.mult`:
 *   1.00 -> 0 (0%)
 *   1.05 -> 0.05 (+5%)
 *   1.10 -> 0.10 (+10%)
 *   1.50 -> 0.50 (+50%)
 * Returns 0 for undefined, null, non-finite, or non-positive values.
 */
export function getFactorPercentBonus(factor?: number | null): number {
  if (typeof factor !== 'number' || !Number.isFinite(factor) || factor <= 0) {
    return 0;
  }
  return factor - 1;
}

/**
 * Returns the fractional Max HP healing ratio for `stats.heal.mult`.
 * Preserves the confirmed fraction convention (0.10 = 10%, 0.25 = 25% of effective max HP).
 */
export function getHealPercentFraction(mult?: number | null): number {
  if (typeof mult !== 'number' || !Number.isFinite(mult) || mult <= 0) {
    return 0;
  }
  return mult > 1 ? mult - 1 : mult;
}

export interface ResolvedItemDurability {
  isWeapon: boolean;
  hasDurability: boolean;
  maxDurability: number | null;
  currentDurability: number | null;
  isBroken: boolean;
  isPristine: boolean;
  canRepair: boolean;
}

export interface CreateInventoryInstanceOptions {
  instanceId?: string;
  obtainedAt?: number;
  idGenerator?: () => string;
  customData?: InventoryItem['customData'];
}

function isPositiveFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isArmorOrHeadDefinition(def?: GameItem | null): boolean {
  return def?.slot === 'armor' || def?.slot === 'head' || def?.type === 'armor';
}

function isWeaponSlotDefinition(def?: GameItem | null): boolean {
  return def?.slot === 'mainHand' || def?.slot === 'offHand';
}

function isExplicitNonWeaponDefinition(def?: GameItem | null): boolean {
  if (!def) return false;
  if (isArmorOrHeadDefinition(def)) return true;
  if (!isWeaponSlotDefinition(def) && (def.type === 'potion' || def.type === 'misc')) {
    return true;
  }
  return false;
}

function isWeaponDefinition(def?: GameItem | null): boolean {
  return isWeaponSlotDefinition(def) || def?.type === 'weapon';
}

function generateDefaultInstanceId(): string {
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Checks whether an item represents a weapon (mainHand / offHand / type === 'weapon').
 * Armor, head gear, potions, and misc items without explicit weapon slots are never
 * classified as weapons even if legacy definitions/instances contain residual durability fields.
 */
export function isWeaponItem(def?: GameItem | null, inv?: InventoryItem | null): boolean {
  if (!def && !inv) return false;
  if (isExplicitNonWeaponDefinition(def)) return false;
  if (isWeaponDefinition(def)) return true;
  if (isPositiveFiniteNumber(def?.maxDurability)) return true;
  if (!def && isPositiveFiniteNumber(inv?.maxDurability)) return true;
  return false;
}

/**
 * Resolves effective durability for any inventory instance using instance-first priority
 * and catalog definition fallback. Never mutates inputs, never invents durability, and
 * never assigns durability to armor, head gear, potions, or misc items.
 */
export function resolveItemDurability(
  inv?: InventoryItem | null,
  def?: GameItem | null
): ResolvedItemDurability {
  const isWeapon = isWeaponItem(def, inv);
  if (!isWeapon || isExplicitNonWeaponDefinition(def)) {
    return {
      isWeapon: false,
      hasDurability: false,
      maxDurability: null,
      currentDurability: null,
      isBroken: false,
      isPristine: false,
      canRepair: false,
    };
  }

  const maxDurability = isPositiveFiniteNumber(inv?.maxDurability)
    ? inv.maxDurability
    : isPositiveFiniteNumber(def?.maxDurability)
    ? def.maxDurability
    : null;

  if (maxDurability === null) {
    return {
      isWeapon: true,
      hasDurability: false,
      maxDurability: null,
      currentDurability: null,
      isBroken: false,
      isPristine: false,
      canRepair: false,
    };
  }

  const rawCurrent =
    typeof inv?.durability === 'number' && Number.isFinite(inv.durability)
      ? inv.durability
      : maxDurability;
  const currentDurability = Math.max(0, Math.min(maxDurability, rawCurrent));
  const isBroken = currentDurability <= 0;
  const isPristine = currentDurability >= maxDurability;

  return {
    isWeapon: true,
    hasDurability: true,
    maxDurability,
    currentDurability,
    isBroken,
    isPristine,
    canRepair: !isBroken && !isPristine,
  };
}

/**
 * Creates a standardized, independent InventoryItem instance for conventional catalog items.
 * - Weapons with valid positive catalog maxDurability start pristine (durability = maxDurability).
 * - Non-weapon items (armor, head, potions, misc) never receive artificial durability fields.
 * - Missing catalog definitions still yield a safe minimal instance without crashing rewards.
 * - Never writes undefined properties (safe for Firestore).
 */
export function createInventoryItemInstance(
  itemId: string,
  def?: GameItem | null,
  options?: CreateInventoryInstanceOptions
): InventoryItem {
  const instanceId = options?.instanceId ?? (options?.idGenerator ? options.idGenerator() : generateDefaultInstanceId());
  const obtainedAt = options?.obtainedAt ?? Date.now();
  const instance: InventoryItem = {
    itemId,
    instanceId,
    obtainedAt,
  };

  if (def && !isExplicitNonWeaponDefinition(def) && isWeaponDefinition(def) && isPositiveFiniteNumber(def.maxDurability)) {
    instance.durability = def.maxDurability;
    instance.maxDurability = def.maxDurability;
  }

  if (options?.customData !== undefined) {
    instance.customData = { ...options.customData };
  }

  return instance;
}

/**
 * Applies combat durability wear for a single resolved question.
 * - mainHand: loses 1 durability ONLY on correct answers.
 * - offHand: loses 1 durability on EVERY resolved action (correct, wrong, timeout, skip).
 * - armor, head, and unequipped instances NEVER lose durability.
 * - Matches strictly by instanceId and never mutates the input array or instances.
 * - Supports legacy weapons missing maxDurability/durability by resolving from the catalog.
 */
export function applyCombatDurabilityWear(
  inventory: InventoryItem[],
  equipment: Character['equipment'] | undefined,
  gameItems: Record<string, GameItem>,
  options: { correct: boolean }
): InventoryItem[] {
  if (!equipment || inventory.length === 0) return inventory;
  const mainHandId = equipment.mainHand;
  const offHandId = equipment.offHand;
  if (!mainHandId && !offHandId) return inventory;

  let changed = false;
  const next = inventory.map((item) => {
    const isMainHand = options.correct && Boolean(mainHandId) && item.instanceId === mainHandId;
    const isOffHand = Boolean(offHandId) && item.instanceId === offHandId;
    if (!isMainHand && !isOffHand) return item;

    const resolved = resolveItemDurability(item, gameItems[item.itemId]);
    if (
      !resolved.hasDurability ||
      resolved.maxDurability === null ||
      resolved.currentDurability === null ||
      resolved.isBroken
    ) {
      return item;
    }

    changed = true;
    return {
      ...item,
      durability: Math.max(0, resolved.currentDurability - 1),
      maxDurability: resolved.maxDurability,
    };
  });

  return changed ? next : inventory;
}

/**
 * Returns a repaired copy of an inventory weapon restored to its effective max durability
 * (including legacy instances whose maxDurability comes from the catalog), or null if unrepairable.
 */
export function applyItemRepairToInstance(
  inv: InventoryItem,
  def?: GameItem | null
): InventoryItem | null {
  const resolved = resolveItemDurability(inv, def);
  if (!resolved.hasDurability || resolved.maxDurability === null || !resolved.canRepair) {
    return null;
  }
  return {
    ...inv,
    durability: resolved.maxDurability,
    maxDurability: resolved.maxDurability,
  };
}

/**
 * Checks whether a weapon instance is broken (0 durability).
 * Armor and head gear never break.
 * When `durability` is omitted on an item with valid `maxDurability > 0`, it is treated as pristine.
 */
export function isBrokenWeaponInstance(
  inv?: InventoryItem | null,
  def?: GameItem | null
): boolean {
  if (!inv) return false;
  return resolveItemDurability(inv, def).isBroken;
}

/**
 * Returns true if an item definition grants any non-healing combat or utility buff.
 */
export function itemHasCombatBuffs(def?: GameItem | null): boolean {
  const s = def?.stats;
  if (!s) return false;
  return Boolean(
    (s.a ?? 0) !== 0 ||
      (s.b ?? 0) !== 0 ||
      (s.c ?? 0) !== 0 ||
      (s.d ?? 0) !== 0 ||
      (s.xBonus ?? 0) !== 0 ||
      (s.damage?.mult ?? 0) !== 0 ||
      (s.maxHp?.flat ?? 0) !== 0 ||
      getFactorPercentBonus(s.maxHp?.mult) !== 0 ||
      (s.time?.flat ?? 0) !== 0 ||
      getFactorPercentBonus(s.time?.mult) !== 0
  );
}

/**
 * Returns true if an item definition grants flat or percentage healing.
 */
export function itemHasHeal(def?: GameItem | null): boolean {
  const s = def?.stats;
  if (!s?.heal) return false;
  return (s.heal.flat ?? 0) > 0 || getHealPercentFraction(s.heal.mult) > 0;
}

/**
 * Resolves equipped non-broken item definitions from a character's equipment map.
 */
function forEachActiveEquippedItem(
  equipment: Character['equipment'] | undefined,
  inventory: InventoryItem[],
  gameItems: Record<string, GameItem>,
  callback: (def: GameItem, instance: InventoryItem) => void
): void {
  if (!equipment) return;
  for (const equippedInstanceId of Object.values(equipment)) {
    if (!equippedInstanceId) continue;
    const instance = inventory.find((i) => i.instanceId === equippedInstanceId);
    if (!instance) continue;
    const def = gameItems[instance.itemId];
    if (!def || !def.stats) continue;
    if (isBrokenWeaponInstance(instance, def)) continue;
    callback(def, instance);
  }
}

/**
 * Aggregates flat and percentage Max HP modifiers from active equipped items.
 * Percentages are additive bonuses derived from factor values (e.g. 1.05 + 1.05 => +0.10).
 */
export function calculateEquipmentHpModifiers(
  equipment: Character['equipment'] | undefined,
  inventory: InventoryItem[],
  gameItems: Record<string, GameItem>
): EquipmentHpModifiers {
  let flat = 0;
  let pctBonus = 0;

  forEachActiveEquippedItem(equipment, inventory, gameItems, (def) => {
    const maxHpStats = def.stats?.maxHp;
    if (!maxHpStats) return;
    if (typeof maxHpStats.flat === 'number' && Number.isFinite(maxHpStats.flat)) {
      flat += maxHpStats.flat;
    }
    pctBonus += getFactorPercentBonus(maxHpStats.mult);
  });

  return { flat, pctBonus };
}

/**
 * Computes effective Max HP:
 *   floor((baseMaxHp + totalFlatHpBonus) * (1 + totalPercentageHpBonus) + epsilon)
 * Flat bonuses are added before applying the summed percentage bonus.
 * Factors are never multiplied together.
 */
export function calculateEffectiveMaxHp(
  baseMaxHp: number,
  equipment: Character['equipment'] | undefined,
  inventory: InventoryItem[],
  gameItems: Record<string, GameItem>,
  extraFlat = 0,
  extraPctBonus = 0
): number {
  const safeBase = Number.isFinite(baseMaxHp) ? baseMaxHp : 0;
  const equipMods = calculateEquipmentHpModifiers(equipment, inventory, gameItems);
  const totalFlat = equipMods.flat + (Number.isFinite(extraFlat) ? extraFlat : 0);
  const totalPctBonus = equipMods.pctBonus + (Number.isFinite(extraPctBonus) ? extraPctBonus : 0);
  const raw = (safeBase + totalFlat) * (1 + totalPctBonus);
  return Math.max(0, Math.floor(raw + HP_FLOOR_EPSILON));
}

/**
 * Clamps HP so it never exceeds effective Max HP without raising injured HP.
 */
export function clampHpToEffectiveMax(hp: number, effectiveMaxHp: number): number {
  const safeMax = Math.max(0, Number.isFinite(effectiveMaxHp) ? effectiveMaxHp : 0);
  const safeHp = Number.isFinite(hp) ? hp : 0;
  return Math.max(0, Math.min(safeHp, safeMax));
}

export const INSUFFICIENT_HP_EQUIPMENT_CHANGE_MSG =
  "You don't have enough HP to change this equipment. Heal before trying again.";

export interface EquipmentHpChangeResult {
  allowed: boolean;
  oldMax: number;
  newMax: number;
  proposedHp: number | null;
  rawProposedHp: number;
  reason?: string;
}

/**
 * Resolves proposed HP after an equipment change (symmetric delta using clamped current HP).
 * Never lets HP exceed the new effective max HP or generate phantom HP from stale saves.
 * Any change that would reduce HP to 0 or below is strictly blocked (no 1 HP fallback).
 */
export function computeHpAfterEquipmentChange(
  baseMaxHp: number,
  currentHp: number,
  oldEquipment: Character['equipment'] | undefined,
  newEquipment: Character['equipment'] | undefined,
  inventory: InventoryItem[],
  gameItems: Record<string, GameItem>
): EquipmentHpChangeResult {
  const oldMax = calculateEffectiveMaxHp(baseMaxHp, oldEquipment, inventory, gameItems);
  const newMax = calculateEffectiveMaxHp(baseMaxHp, newEquipment, inventory, gameItems);
  const delta = newMax - oldMax;
  const clampedCurrent = clampHpToEffectiveMax(currentHp, oldMax);
  const rawProposed = clampedCurrent + delta;
  if (rawProposed <= 0) {
    return {
      allowed: false,
      oldMax,
      newMax,
      proposedHp: null,
      rawProposedHp: rawProposed,
      reason: INSUFFICIENT_HP_EQUIPMENT_CHANGE_MSG,
    };
  }
  return {
    allowed: true,
    oldMax,
    newMax,
    proposedHp: Math.min(newMax, rawProposed),
    rawProposedHp: rawProposed,
  };
}

/**
 * Aggregates flat and percentage Question Time modifiers from active equipped items.
 * Broken weapons (durability <= 0) contribute zero bonus.
 */
export function calculateEquipmentTimeModifiers(
  equipment: Character['equipment'] | undefined,
  inventory: InventoryItem[],
  gameItems: Record<string, GameItem>
): EquipmentTimeModifiers {
  let flat = 0;
  let pctBonus = 0;

  forEachActiveEquippedItem(equipment, inventory, gameItems, (def) => {
    const timeStats = def.stats?.time;
    if (!timeStats) return;
    if (typeof timeStats.flat === 'number' && Number.isFinite(timeStats.flat)) {
      flat += timeStats.flat;
    }
    pctBonus += getFactorPercentBonus(timeStats.mult);
  });

  return { flat, pctBonus };
}

/**
 * Computes effective Question Time in integer seconds following the exact order:
 *   1. Original question.timeLimit (default 30s)
 *   2. Multiply by encounter.timeMultiplier (default 1.0)
 *   3. Add equipment stats.time.flat
 *   4. Apply summed equipment stats.time percentage bonus (1 + sum(factor - 1))
 *   5. Round ONCE to the nearest integer second (minimum 1s)
 */
export function calculateEffectiveQuestionTime(
  originalTimeLimit: number | undefined | null,
  encounterTimeMultiplier: number | undefined | null,
  equipmentTimeMods: EquipmentTimeModifiers
): number {
  const baseSeconds =
    typeof originalTimeLimit === 'number' && Number.isFinite(originalTimeLimit) && originalTimeLimit > 0
      ? originalTimeLimit
      : DEFAULT_QUESTION_TIME_SECONDS;
  const encMult =
    typeof encounterTimeMultiplier === 'number' && Number.isFinite(encounterTimeMultiplier) && encounterTimeMultiplier > 0
      ? encounterTimeMultiplier
      : DEFAULT_TIME_MULTIPLIER;

  const afterFlat = baseSeconds * encMult + equipmentTimeMods.flat;
  const afterPct = afterFlat * (1 + equipmentTimeMods.pctBonus);
  return Math.max(1, Math.round(afterPct));
}

/**
 * Computes the damage formula variable `x` from the ORIGINAL question timeLimit
 * plus explicit `stats.xBonus`. Equipment time bonuses and encounter timeMultiplier
 * intentionally NEVER affect `x` or damage.
 */
export function calculateQuestionX(
  originalTimeLimit: number | undefined | null,
  totalXBonus = 0
): number {
  const baseSeconds =
    typeof originalTimeLimit === 'number' && Number.isFinite(originalTimeLimit) && originalTimeLimit > 0
      ? originalTimeLimit
      : DEFAULT_QUESTION_TIME_SECONDS;
  const baseX = Math.max(1, baseSeconds / 60);
  const safeBonus = Number.isFinite(totalXBonus) ? totalXBonus : 0;
  return baseX + safeBonus;
}

/**
 * Computes player attack damage using the unchanged polynomial formula.
 */
export function calculateDamageFromStats(params: {
  a: number;
  b: number;
  c: number;
  d: number;
  k: number;
  x: number;
}): number {
  const { a, b, c, d, k, x } = params;
  const safeX = Number.isFinite(x) ? x : 1;
  const termA = (a / 400) * Math.pow(safeX, 3);
  const termB = (b / 40) * Math.pow(safeX, 2);
  const termC = (1 + c / 10) * safeX;
  const termD = d / 2;
  const totalDamage = k * (termA + termB + termC + termD);
  return Math.max(1, Math.floor(totalDamage));
}

/**
 * Computes total effective battle stats including active equipment and temporary buffs.
 */
export function calculateEffectiveBattleStats(
  character: Character | null | undefined,
  inventory: InventoryItem[],
  gameItems: Record<string, GameItem>,
  buffs?: CombatStatBuffInput
): EffectiveBattleStats {
  if (!character) {
    return { a: 0, b: 0, c: 0, d: 0, k: 1, xBonus: 0, maxHp: 100, timeFlat: 0, timePctBonus: 0 };
  }

  let totalA = (character.stats?.a || 0) + (buffs?.a || 0);
  let totalB = (character.stats?.b || 0) + (buffs?.b || 0);
  let totalC = (character.stats?.c || 0) + (buffs?.c || 0);
  let totalD = (character.stats?.d || 0) + (buffs?.d || 0);
  let totalXBonus = buffs?.xBonus || 0;
  let totalK = 1 + (buffs?.kBonus || 0);

  forEachActiveEquippedItem(character.equipment, inventory, gameItems, (def) => {
    const s = def.stats;
    if (!s) return;
    if (s.a) totalA += s.a;
    if (s.b) totalB += s.b;
    if (s.c) totalC += s.c;
    if (s.d) totalD += s.d;
    if (s.xBonus) totalXBonus += s.xBonus;
    // Preserves existing additive damage.mult behavior on k (legacy ambiguity documented in report)
    if (s.damage?.mult) totalK += s.damage.mult;
  });

  const maxHp = calculateEffectiveMaxHp(
    character.maxHp,
    character.equipment,
    inventory,
    gameItems,
    buffs?.maxHpFlat || 0,
    buffs?.maxHpPctBonus || 0
  );
  const timeMods = calculateEquipmentTimeModifiers(character.equipment, inventory, gameItems);

  return {
    a: totalA,
    b: totalB,
    c: totalC,
    d: totalD,
    k: totalK,
    xBonus: totalXBonus,
    maxHp,
    timeFlat: timeMods.flat,
    timePctBonus: timeMods.pctBonus,
  };
}

/**
 * Computes potion healing amount against effective Max HP.
 * Preserves confirmed rounding: Math.round(flat + effectiveMaxHp * healMultFraction).
 */
export function calculatePotionHealAmount(
  def: GameItem | undefined | null,
  effectiveMaxHp: number
): number {
  const s = def?.stats;
  const healFlat = s?.heal?.flat || 0;
  const healFraction = getHealPercentFraction(s?.heal?.mult);
  const hasBuffs = itemHasCombatBuffs(def);

  if (healFlat > 0 || healFraction > 0) {
    return Math.round(healFlat + Math.max(0, effectiveMaxHp) * healFraction);
  }
  return hasBuffs ? 0 : 20;
}

/**
 * Formats a signed percentage integer string from a decimal ratio (e.g. 0.05 -> "+5%").
 */
export function formatSignedPercent(ratio: number): string {
  const pct = Math.round(ratio * 100);
  return `${pct >= 0 ? '+' : ''}${pct}%`;
}

/**
 * Formats a signed integer/number string (e.g. 20 -> "+20").
 */
export function formatSignedNumber(value: number): string {
  return `${value >= 0 ? '+' : ''}${value}`;
}

/**
 * Builds consistent, unambiguous English stat entries for Character, Shop, and Battle UIs.
 * Distinguishes Max HP, Max HP Healing, Question Time, Difficulty/Damage (x), and Damage Multiplier (k).
 */
export function formatItemStatEntries(
  item: GameItem,
  options?: { isConsumable?: boolean }
): StatDisplayEntry[] {
  const s = item.stats || {};
  const entries: StatDisplayEntry[] = [];
  const isConsumable = options?.isConsumable ?? item.type === 'potion';
  const battleSuffix = isConsumable ? ' during battle' : '';

  if (s.a) {
    entries.push({ key: 'a', label: 'Mastery (A)', value: `${formatSignedNumber(s.a)}${battleSuffix}`, category: 'poly' });
  }
  if (s.b) {
    entries.push({ key: 'b', label: 'Insight (B)', value: `${formatSignedNumber(s.b)}${battleSuffix}`, category: 'poly' });
  }
  if (s.c) {
    entries.push({ key: 'c', label: 'Understanding (C)', value: `${formatSignedNumber(s.c)}${battleSuffix}`, category: 'poly' });
  }
  if (s.d) {
    entries.push({ key: 'd', label: 'Focus (D)', value: `${formatSignedNumber(s.d)}${battleSuffix}`, category: 'poly' });
  }
  if (s.xBonus) {
    entries.push({
      key: 'xBonus',
      label: 'Difficulty / Damage (x)',
      value: `${formatSignedNumber(s.xBonus)}${battleSuffix}`,
      category: 'x',
    });
  }
  if (s.damage?.mult) {
    const pct = Math.round((s.damage.mult > 1 ? s.damage.mult - 1 : s.damage.mult) * 100);
    entries.push({
      key: 'damageMult',
      label: 'Damage Multiplier (k)',
      value: `${pct >= 0 ? '+' : ''}${pct}%${battleSuffix}`,
      category: 'k',
    });
  }

  if (s.maxHp?.flat) {
    entries.push({
      key: 'maxHpFlat',
      label: 'Max HP',
      value: `${formatSignedNumber(s.maxHp.flat)} Max HP${battleSuffix}`,
      category: 'maxHp',
    });
  }
  const maxHpPct = getFactorPercentBonus(s.maxHp?.mult);
  if (maxHpPct !== 0) {
    entries.push({
      key: 'maxHpMult',
      label: 'Max HP',
      value: `${formatSignedPercent(maxHpPct)} Max HP${battleSuffix}`,
      category: 'maxHp',
    });
  }

  if (s.heal?.flat) {
    entries.push({
      key: 'healFlat',
      label: 'Healing',
      value: `+${s.heal.flat} HP`,
      category: 'heal',
    });
  }
  const healPct = getHealPercentFraction(s.heal?.mult);
  if (healPct !== 0) {
    entries.push({
      key: 'healMult',
      label: 'Healing',
      value: `+${Math.round(healPct * 100)}% Max HP Healing`,
      category: 'heal',
    });
  }

  if (s.time?.flat) {
    entries.push({
      key: 'timeFlat',
      label: 'Question Time',
      value: `${formatSignedNumber(s.time.flat)}s${isConsumable ? ' (this question)' : ''}`,
      category: 'time',
    });
  }
  const timePct = getFactorPercentBonus(s.time?.mult);
  if (timePct !== 0) {
    entries.push({
      key: 'timeMult',
      label: 'Question Time',
      value: `${formatSignedPercent(timePct)} Question Time${isConsumable ? ' (this question)' : ''}`,
      category: 'time',
    });
  }

  if ((item.slot === 'mainHand' || item.slot === 'offHand' || item.type === 'weapon') && item.maxDurability) {
    entries.push({
      key: 'durability',
      label: 'Max Durability',
      value: `${item.maxDurability} uses`,
      category: 'durability',
    });
  }

  return entries;
}
