import type { Character, GameItem, InventoryItem, PkmAchievementEntry } from '@/types/game';
import { calculateEffectiveMaxHp, clampHpToEffectiveMax } from './gameStats';

export const HP_GAIN_PER_LEVEL = 5;
export const STAT_POINTS_PER_LEVEL = 1;

export interface LevelBenefits {
  levelsGained: number;
  baseMaxHpGain: number;
  hpGain: number;
  statPointsGain: number;
}

export interface ProgressionInput {
  level: number;
  xp: number;
  baseMaxHp: number;
  currentHp: number;
  unspentPoints?: number | null;
  equipment?: Character['equipment'];
  inventory?: InventoryItem[];
  gameItems?: Record<string, GameItem>;
}

export interface ExperienceProgressionInput extends ProgressionInput {
  xpGain: number;
}

export interface ProgressionResult {
  oldLevel: number;
  newLevel: number;
  levelsGained: number;
  newXp: number;
  xpToNextLevel: number;
  oldBaseMaxHp: number;
  newBaseMaxHp: number;
  oldEffectiveMaxHp: number;
  newEffectiveMaxHp: number;
  oldHp: number;
  newHp: number;
  effectiveHpGain: number;
  hpGain: number;
  pointsGain: number;
  newUnspentPoints: number;
}

/**
 * Exact XP curve preserved unchanged:
 *   base = 3 * level^2 - 3 * level + 1
 *   modifier = sqrt(max(0, 1 - 0.005 * level))
 *   xpToNextLevel = max(1, floor(base * modifier))
 */
export function calculateXpToNextLevel(level: number): number {
  const safeLevel = Number.isFinite(level) && level >= 1 ? Math.floor(level) : 1;
  const base = 3 * safeLevel * safeLevel - 3 * safeLevel + 1;
  const modifier = Math.sqrt(Math.max(0, 1 - 0.005 * safeLevel));
  return Math.max(1, Math.floor(base * modifier));
}

/**
 * Computes permanent per-level benefits (+5 base Max HP, +5 current HP, +1 attribute point per level).
 */
export function calculateLevelBenefits(levelsGained: number): LevelBenefits {
  const safeLevels = Number.isFinite(levelsGained) ? Math.max(0, Math.floor(levelsGained)) : 0;
  return {
    levelsGained: safeLevels,
    baseMaxHpGain: safeLevels * HP_GAIN_PER_LEVEL,
    hpGain: safeLevels * HP_GAIN_PER_LEVEL,
    statPointsGain: safeLevels * STAT_POINTS_PER_LEVEL,
  };
}

function resolveBaseAndEffectiveHpAfterLevels(
  input: ProgressionInput,
  levelsGained: number
): {
  oldBaseMaxHp: number;
  newBaseMaxHp: number;
  oldEffectiveMaxHp: number;
  newEffectiveMaxHp: number;
  oldHp: number;
  newHp: number;
  hpGain: number;
  effectiveHpGain: number;
  pointsGain: number;
  newUnspentPoints: number;
} {
  const benefits = calculateLevelBenefits(levelsGained);
  const oldBaseMaxHp = Number.isFinite(input.baseMaxHp) ? input.baseMaxHp : 0;
  const newBaseMaxHp = oldBaseMaxHp + benefits.baseMaxHpGain;
  const safeUnspent =
    typeof input.unspentPoints === 'number' && Number.isFinite(input.unspentPoints)
      ? input.unspentPoints
      : 0;

  const hasCatalog = Boolean(input.gameItems && input.inventory);
  const oldEffectiveMaxHp = hasCatalog
    ? calculateEffectiveMaxHp(oldBaseMaxHp, input.equipment, input.inventory || [], input.gameItems || {})
    : oldBaseMaxHp;
  const newEffectiveMaxHp = hasCatalog
    ? calculateEffectiveMaxHp(newBaseMaxHp, input.equipment, input.inventory || [], input.gameItems || {})
    : newBaseMaxHp;

  const oldHp = clampHpToEffectiveMax(input.currentHp, oldEffectiveMaxHp);
  const newHp = Math.min(newEffectiveMaxHp, oldHp + benefits.hpGain);

  return {
    oldBaseMaxHp,
    newBaseMaxHp,
    oldEffectiveMaxHp,
    newEffectiveMaxHp,
    oldHp,
    newHp,
    hpGain: benefits.hpGain,
    effectiveHpGain: Math.max(0, newHp - oldHp),
    pointsGain: benefits.statPointsGain,
    newUnspentPoints: safeUnspent + benefits.statPointsGain,
  };
}

/**
 * Resolves XP gain and any resulting level-ups (including multi-level victories).
 * Preserves leftover XP and safely defaults missing unspentPoints to 0.
 */
export function resolveExperienceProgression(
  input: ExperienceProgressionInput
): ProgressionResult {
  const oldLevel = Number.isFinite(input.level) && input.level >= 1 ? Math.floor(input.level) : 1;
  const safeXp = Number.isFinite(input.xp) ? Math.max(0, input.xp) : 0;
  const safeXpGain = Number.isFinite(input.xpGain) ? Math.max(0, input.xpGain) : 0;

  let newXp = safeXp + safeXpGain;
  let newLevel = oldLevel;
  let xpToNextLevel = calculateXpToNextLevel(newLevel);

  while (newXp >= xpToNextLevel) {
    newXp -= xpToNextLevel;
    newLevel += 1;
    xpToNextLevel = calculateXpToNextLevel(newLevel);
  }

  const levelsGained = newLevel - oldLevel;
  const hpAndPoints = resolveBaseAndEffectiveHpAfterLevels(input, levelsGained);

  return {
    oldLevel,
    newLevel,
    levelsGained,
    newXp,
    xpToNextLevel,
    ...hpAndPoints,
  };
}

/**
 * Identifies Rare Candy items consistently with existing conventions.
 */
export function isRareCandyItem(
  inv?: InventoryItem | null,
  def?: GameItem | null
): boolean {
  return inv?.itemId === 'rare-candy' || def?.name?.toLowerCase() === 'rare candy';
}

/**
 * Resolves consuming exactly one Rare Candy:
 * - Grants exactly +1 level with identical permanent benefits to XP level-up
 *   (+5 base Max HP, +5 current HP capped at new effective Max HP, +1 unspent attribute point).
 * - Preserves partial XP untouched (never adds artificial XP or resets XP).
 */
export function resolveRareCandyProgression(input: ProgressionInput): ProgressionResult {
  const oldLevel = Number.isFinite(input.level) && input.level >= 1 ? Math.floor(input.level) : 1;
  const safeXp = Number.isFinite(input.xp) ? Math.max(0, input.xp) : 0;
  const newLevel = oldLevel + 1;
  const xpToNextLevel = calculateXpToNextLevel(newLevel);
  const hpAndPoints = resolveBaseAndEffectiveHpAfterLevels(input, 1);

  return {
    oldLevel,
    newLevel,
    levelsGained: 1,
    newXp: safeXp,
    xpToNextLevel,
    ...hpAndPoints,
  };
}

/**
 * Merges newly earned encounter and level milestone PKM achievements with existing entries
 * without losing previous records or overwriting unrelated achievements.
 */
export function mergePkmAchievements(
  existing: Record<string, PkmAchievementEntry> | undefined,
  encounterEntry?: PkmAchievementEntry | null,
  levelMilestones?: Record<string, PkmAchievementEntry> | null
): Record<string, PkmAchievementEntry> | undefined {
  const hasEncounter = Boolean(encounterEntry);
  const hasMilestones = Boolean(levelMilestones && Object.keys(levelMilestones).length > 0);
  if (!hasEncounter && !hasMilestones) {
    return existing;
  }

  return {
    ...(existing || {}),
    ...(levelMilestones || {}),
    ...(encounterEntry ? { [encounterEntry.activityId]: encounterEntry } : {}),
  };
}
