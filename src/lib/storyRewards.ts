import type {
  Character,
  GameItem,
  InventoryItem,
  PendingManualStoryReward,
  PkmAchievementEntry,
  StoryEvent,
} from '@/types/game';
import {
  mergePkmAchievements,
  resolveExperienceProgression,
} from './levelProgression';
import {
  ensureAchievementLogItem,
  getMissingLevelMilestoneAchievements,
} from './pkm';

export interface ExecutableStoryRewards {
  xp: number;
  gold: number;
  storyFlag?: string;
}

export interface ClaimedPendingStoryRewardsSummary {
  storyIds: string[];
  xpGain: number;
  goldGain: number;
  storyFlags: string[];
}

export interface StoryCompletionPlan {
  shouldGrantNow: boolean;
  shouldQueuePendingManual: boolean;
  alreadyRewarded: boolean;
  rewards: ExecutableStoryRewards;
  pendingManualEntry: PendingManualStoryReward | null;
  xpGain: number;
  goldGain: number;
  storyFlagGranted?: string;
  oldLevel: number;
  newLevel: number;
  newXp: number;
  hpGain: number;
  pointsGain: number;
  newHp: number;
  missingLevelMilestones: Record<string, PkmAchievementEntry>;
  updatedInventory?: InventoryItem[];
  firestoreUpdates: Record<string, unknown>;
}

function normalizeFlagValue(flag: string): string {
  return flag.trim().toLowerCase();
}

/**
 * Extracts only the unambiguous executable rewards from a StoryEvent:
 * - xp (positive finite number)
 * - gold (positive finite number)
 * - storyFlag (trimmed non-empty string)
 *
 * Intentionally ignores `unlockMapId` and `unlockEncounterId` (ambiguous metadata-only
 * fields in the current unlock architecture).
 */
export function getExecutableStoryRewards(
  story: Pick<StoryEvent, 'rewards'> | null | undefined
): ExecutableStoryRewards {
  const raw = story?.rewards;
  if (!raw) {
    return { xp: 0, gold: 0 };
  }
  const xp = typeof raw.xp === 'number' && Number.isFinite(raw.xp) && raw.xp > 0 ? raw.xp : 0;
  const gold =
    typeof raw.gold === 'number' && Number.isFinite(raw.gold) && raw.gold > 0 ? raw.gold : 0;
  const rawFlag = typeof raw.storyFlag === 'string' ? raw.storyFlag.trim() : '';
  return {
    xp,
    gold,
    ...(rawFlag ? { storyFlag: rawFlag } : {}),
  };
}

export function hasExecutableStoryRewards(rewards: ExecutableStoryRewards): boolean {
  return rewards.xp > 0 || rewards.gold > 0 || Boolean(rewards.storyFlag);
}

/**
 * Checks whether a flag is present in `character.manualProgressionFlags`
 * (case-insensitive, trimmed).
 */
export function isFlagManualForCharacter(
  character: Pick<Character, 'manualProgressionFlags'> | null | undefined,
  flag: string | null | undefined
): boolean {
  if (!character || !flag) return false;
  const target = normalizeFlagValue(flag);
  if (!target) return false;
  return (character.manualProgressionFlags || []).some(
    (entry) => typeof entry === 'string' && normalizeFlagValue(entry) === target
  );
}

/**
 * Returns pending manual story reward entries matching a victorious encounter's
 * `winRewardStoryFlag` that have NOT already been granted in `rewardedStoryIds`.
 */
export function findPendingManualStoryRewardsForFlag(
  character: Pick<Character, 'pendingManualStoryRewards' | 'rewardedStoryIds'> | null | undefined,
  flag: string | null | undefined
): PendingManualStoryReward[] {
  if (!character || !flag) return [];
  const pendingMap = character.pendingManualStoryRewards;
  if (!pendingMap || typeof pendingMap !== 'object') return [];

  const target = normalizeFlagValue(flag);
  if (!target) return [];

  const rewardedSet = new Set(character.rewardedStoryIds || []);
  const matched: PendingManualStoryReward[] = [];

  for (const [key, entry] of Object.entries(pendingMap)) {
    if (!entry || typeof entry !== 'object') continue;
    const storyId = typeof entry.storyId === 'string' && entry.storyId.trim() ? entry.storyId.trim() : key;
    if (rewardedSet.has(storyId)) continue;
    if (typeof entry.flag !== 'string' || normalizeFlagValue(entry.flag) !== target) continue;
    matched.push({
      storyId,
      flag: entry.flag.trim(),
      ...(typeof entry.xp === 'number' && Number.isFinite(entry.xp) && entry.xp > 0 ? { xp: entry.xp } : {}),
      ...(typeof entry.gold === 'number' && Number.isFinite(entry.gold) && entry.gold > 0 ? { gold: entry.gold } : {}),
      ...(typeof entry.storyFlag === 'string' && entry.storyFlag.trim() ? { storyFlag: entry.storyFlag.trim() } : {}),
    });
  }

  return matched;
}

/**
 * Aggregates pending manual story rewards to claim during a legitimate victory.
 */
export function summarizePendingManualStoryRewards(
  entries: PendingManualStoryReward[]
): ClaimedPendingStoryRewardsSummary {
  const storyIds: string[] = [];
  const storyFlags: string[] = [];
  const seenFlags = new Set<string>();
  let xpGain = 0;
  let goldGain = 0;

  for (const entry of entries) {
    if (!storyIds.includes(entry.storyId)) {
      storyIds.push(entry.storyId);
    }
    if (typeof entry.xp === 'number' && Number.isFinite(entry.xp) && entry.xp > 0) {
      xpGain += entry.xp;
    }
    if (typeof entry.gold === 'number' && Number.isFinite(entry.gold) && entry.gold > 0) {
      goldGain += entry.gold;
    }
    if (entry.storyFlag) {
      const normalized = entry.storyFlag.trim();
      if (normalized && !seenFlags.has(normalized)) {
        seenFlags.add(normalized);
        storyFlags.push(normalized);
      }
    }
  }

  return { storyIds, xpGain, goldGain, storyFlags };
}

/**
 * Builds the pure reward plan & Firestore update map for completing a story.
 * Handles all 6 F3-B cases:
 * - A (normal win -> story): grants executable rewards once, adds storyId to rewardedStoryIds.
 * - B (manual code -> story): grants NO rewards, does NOT mark rewardedStoryIds,
 *   saves lightweight link in `pendingManualStoryRewards[storyId]`.
 * - C (manual code -> story -> later win): handled by battleResolution calling
 *   `findPendingManualStoryRewardsForFlag`.
 * - D (normal win -> story -> later manual code): `rewardedStoryIds` blocks re-granting.
 * - E (code without story): no story passed, no reward / no pending entry.
 * - F (repeatable story `oneTime: false`): `rewardedStoryIds` checked independently from
 *   `completedStoryEvents` and `story.oneTime`, so rewards grant once per run.
 */
export function buildStoryCompletionPlan(params: {
  character: Character;
  story: Pick<StoryEvent, 'id' | 'rewards'>;
  originFlag?: string;
  gameItems?: Record<string, GameItem>;
  buildArrayUnion: (...values: string[]) => unknown;
  buildIncrement: (value: number) => unknown;
}): StoryCompletionPlan {
  const {
    character,
    story,
    originFlag,
    gameItems = {},
    buildArrayUnion,
    buildIncrement,
  } = params;

  const storyId = story.id;
  const rewards = getExecutableStoryRewards(story);
  const hasRewards = hasExecutableStoryRewards(rewards);
  const alreadyRewarded = Array.isArray(character.rewardedStoryIds)
    ? character.rewardedStoryIds.includes(storyId)
    : false;
  const isManual = originFlag ? isFlagManualForCharacter(character, originFlag) : false;

  const firestoreUpdates: Record<string, unknown> = {
    completedStoryEvents: buildArrayUnion(storyId),
  };

  const baseLevel = character.level || 1;
  const baseXp = character.xp || 0;
  const baseHp = character.hp || 0;

  if (!hasRewards || alreadyRewarded) {
    return {
      shouldGrantNow: false,
      shouldQueuePendingManual: false,
      alreadyRewarded,
      rewards,
      pendingManualEntry: null,
      xpGain: 0,
      goldGain: 0,
      oldLevel: baseLevel,
      newLevel: baseLevel,
      newXp: baseXp,
      hpGain: 0,
      pointsGain: 0,
      newHp: baseHp,
      missingLevelMilestones: {},
      firestoreUpdates,
    };
  }

  // Case B: Story reached via manual progression code.
  // Do NOT grant rewards or mark rewardedStoryIds; store lightweight pending link instead.
  if (isManual && originFlag) {
    const cleanOriginFlag = originFlag.trim();
    const pendingManualEntry: PendingManualStoryReward = {
      storyId,
      flag: cleanOriginFlag,
      ...(rewards.xp > 0 ? { xp: rewards.xp } : {}),
      ...(rewards.gold > 0 ? { gold: rewards.gold } : {}),
      ...(rewards.storyFlag ? { storyFlag: rewards.storyFlag } : {}),
    };
    firestoreUpdates[`pendingManualStoryRewards.${storyId}`] = pendingManualEntry;

    return {
      shouldGrantNow: false,
      shouldQueuePendingManual: true,
      alreadyRewarded: false,
      rewards,
      pendingManualEntry,
      xpGain: 0,
      goldGain: 0,
      oldLevel: baseLevel,
      newLevel: baseLevel,
      newXp: baseXp,
      hpGain: 0,
      pointsGain: 0,
      newHp: baseHp,
      missingLevelMilestones: {},
      firestoreUpdates,
    };
  }

  // Case A / F: Grant executable story rewards once per run.
  firestoreUpdates.rewardedStoryIds = buildArrayUnion(storyId);

  let oldLevel = baseLevel;
  let newLevel = baseLevel;
  let newXp = baseXp;
  let hpGain = 0;
  let pointsGain = 0;
  let newHp = baseHp;
  let missingLevelMilestones: Record<string, PkmAchievementEntry> = {};
  let updatedInventory: InventoryItem[] | undefined;

  if (rewards.xp > 0) {
    const progression = resolveExperienceProgression({
      level: baseLevel,
      xp: baseXp,
      xpGain: rewards.xp,
      baseMaxHp: character.maxHp,
      currentHp: baseHp,
      unspentPoints: character.unspentPoints,
      equipment: character.equipment,
      inventory: character.inventory,
      gameItems,
    });
    oldLevel = progression.oldLevel;
    newLevel = progression.newLevel;
    newXp = progression.newXp;
    hpGain = progression.hpGain;
    pointsGain = progression.pointsGain;
    newHp = progression.newHp;

    firestoreUpdates.level = newLevel;
    firestoreUpdates.xp = newXp;
    firestoreUpdates.hp = newHp;
    if (hpGain > 0) {
      firestoreUpdates.maxHp = buildIncrement(hpGain);
    }
    if (pointsGain > 0) {
      firestoreUpdates.unspentPoints = buildIncrement(pointsGain);
    }

    if (character.pkmStudentId) {
      missingLevelMilestones = getMissingLevelMilestoneAchievements(
        newLevel,
        character.pkmStudentId,
        character.pkmAchievements || {}
      );
      const milestoneEntries = Object.entries(missingLevelMilestones);
      if (milestoneEntries.length > 0) {
        for (const [actId, entry] of milestoneEntries) {
          firestoreUpdates[`pkmAchievements.${actId}`] = entry;
        }
        updatedInventory = ensureAchievementLogItem(character.inventory);
        firestoreUpdates.inventory = updatedInventory;
      }
    }
  }

  if (rewards.gold > 0) {
    firestoreUpdates.gold = buildIncrement(rewards.gold);
  }

  if (rewards.storyFlag) {
    // Normal progression flag, never manualProgressionFlags.
    firestoreUpdates.storyFlags = buildArrayUnion(rewards.storyFlag);
  }

  return {
    shouldGrantNow: true,
    shouldQueuePendingManual: false,
    alreadyRewarded: false,
    rewards,
    pendingManualEntry: null,
    xpGain: rewards.xp,
    goldGain: rewards.gold,
    ...(rewards.storyFlag ? { storyFlagGranted: rewards.storyFlag } : {}),
    oldLevel,
    newLevel,
    newXp,
    hpGain,
    pointsGain,
    newHp,
    missingLevelMilestones,
    ...(updatedInventory !== undefined ? { updatedInventory } : {}),
    firestoreUpdates,
  };
}

/**
 * Pure local state reducer applying a StoryCompletionPlan to a Character snapshot.
 */
export function applyStoryCompletionPlanToCharacter(
  prev: Character,
  storyId: string,
  plan: StoryCompletionPlan
): Character {
  const completedStoryEvents = [...new Set([...(prev.completedStoryEvents || []), storyId])];

  if (plan.shouldQueuePendingManual && plan.pendingManualEntry) {
    return {
      ...prev,
      completedStoryEvents,
      pendingManualStoryRewards: {
        ...(prev.pendingManualStoryRewards || {}),
        [storyId]: plan.pendingManualEntry,
      },
    };
  }

  if (!plan.shouldGrantNow) {
    return {
      ...prev,
      completedStoryEvents,
    };
  }

  const rewardedStoryIds = [...new Set([...(prev.rewardedStoryIds || []), storyId])];
  const storyFlags = plan.storyFlagGranted
    ? [...new Set([...(prev.storyFlags || []), plan.storyFlagGranted])]
    : prev.storyFlags;
  const mergedAchievements = mergePkmAchievements(
    prev.pkmAchievements,
    null,
    plan.missingLevelMilestones
  );

  return {
    ...prev,
    completedStoryEvents,
    rewardedStoryIds,
    storyFlags,
    level: plan.newLevel,
    xp: plan.newXp,
    hp: plan.newHp,
    maxHp: prev.maxHp + plan.hpGain,
    unspentPoints: (prev.unspentPoints || 0) + plan.pointsGain,
    gold: (prev.gold || 0) + plan.goldGain,
    ...(plan.updatedInventory !== undefined ? { inventory: plan.updatedInventory } : {}),
    ...(mergedAchievements !== undefined ? { pkmAchievements: mergedAchievements } : {}),
  };
}
