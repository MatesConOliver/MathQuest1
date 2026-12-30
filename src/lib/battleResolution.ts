import type {
  Character,
  EncounterDoc,
  FoeDoc,
  GameItem,
  InventoryItem,
  PkmAchievementEntry,
} from '@/types/game';
import {
  resolveEncounterLoot,
  type GrantedLootDisplayItem,
} from './encounterLoot';
import {
  findPendingManualStoryRewardsForFlag,
  summarizePendingManualStoryRewards,
  type ClaimedPendingStoryRewardsSummary,
} from './storyRewards';
import { resolveExperienceProgression, mergePkmAchievements } from './levelProgression';
import {
  ensureAchievementLogItem,
  generatePkmRewardCode,
  getMissingLevelMilestoneAchievements,
} from './pkm';
import { resolveEncounterDisplay } from './encounterDisplay';
import {
  ActiveQuestionTimerState,
  getTimerDisplaySeconds,
  syncQuestionTimer,
} from './combatTimer';
import { isStaleRunError, normalizeRunId, runIdsMatch } from './characterRun';
import type { BattleResolutionTxResult } from './battleLock';

export type BattleLockPersistFn = (params: {
  battleId: string;
  expectedRunId: string | null;
  outcome: BattleTerminalOutcome;
  updates: Record<string, unknown>;
  initialGiftInstanceIds?: string[];
}) => Promise<BattleResolutionTxResult>;

export const ESCAPE_SAVE_ERROR_MSG =
  "We couldn't save your escape. Please check your connection and try again.";

export const FIRST_VICTORY_FIGHT_AGAIN_DISABLED_MSG =
  'New progress unlocked! Return to the World Map first. You can fight this opponent again afterwards.';

export interface WinStoryProgressionDecision {
  storyFlag?: string;
  queuedStoryFlag?: string;
  isFirstVictory: boolean;
  blocksFightAgain: boolean;
}

/**
 * Determines whether winning this encounter queues a new pending progression flag
 * and whether `Fight Again` must be temporarily disabled until the player resolves
 * progression on the World Map.
 *
 * - First victory refers to `encounterWins[encounter.id]` BEFORE incrementing === 0
 *   within the current run.
 * - Redundant `pendingProgressionFlags = arrayUnion(flag)` writes are suppressed on
 *   repeat victories (`priorWins > 0`) or when `flag` is already resolved/pending.
 * - `Fight Again` is disabled strictly when this win is the first victory of an
 *   encounter that has a pending progression event to resolve.
 */
export function resolveWinStoryProgression(
  character: Pick<Character, 'encounterWins' | 'storyFlags' | 'pendingProgressionFlags'>,
  encounter: Pick<EncounterDoc, 'id' | 'winRewardStoryFlag'>
): WinStoryProgressionDecision {
  const rawFlag =
    typeof encounter.winRewardStoryFlag === 'string'
      ? encounter.winRewardStoryFlag.trim()
      : '';
  const storyFlag = rawFlag.length > 0 ? rawFlag : undefined;
  const encounterId = encounter.id ?? '';
  const priorWins = encounterId ? character.encounterWins?.[encounterId] || 0 : 0;
  const isFirstVictory = priorWins <= 0;

  if (!storyFlag) {
    return {
      storyFlag: undefined,
      queuedStoryFlag: undefined,
      isFirstVictory,
      blocksFightAgain: false,
    };
  }

  const alreadyApplied =
    Array.isArray(character.storyFlags) && character.storyFlags.includes(storyFlag);
  const alreadyPending =
    Array.isArray(character.pendingProgressionFlags) &&
    character.pendingProgressionFlags.includes(storyFlag);

  const shouldQueue = isFirstVictory && !alreadyApplied && !alreadyPending;
  const queuedStoryFlag = shouldQueue ? storyFlag : undefined;
  const blocksFightAgain = isFirstVictory && (shouldQueue || alreadyPending);

  return {
    storyFlag,
    queuedStoryFlag,
    isFirstVictory,
    blocksFightAgain,
  };
}

export type BattleTerminalOutcome = 'win' | 'loss' | 'escape';
export type BattleResolutionStatus = 'active' | 'pending' | 'save_failed' | 'resolved';

export interface BattleResolutionState {
  battleSessionId: number;
  status: BattleResolutionStatus;
  outcome: BattleTerminalOutcome | null;
}

export interface BattleResolutionAttempt {
  acquired: boolean;
  sessionId: number;
  outcome: BattleTerminalOutcome | null;
  reason?: 'already_pending' | 'already_resolved';
}

export interface BattleResolutionGuard {
  startNewBattle: () => number;
  tryAcquire: (outcome: BattleTerminalOutcome) => BattleResolutionAttempt;
  markResolved: (sessionId: number) => boolean;
  markSaveFailed: (sessionId: number) => boolean;
  beginRetry: (sessionId: number) => boolean;
  releaseOnFailure: (sessionId: number) => boolean;
  invalidate: (sessionId?: number) => boolean;
  isActiveSession: (sessionId: number) => boolean;
  isLocked: () => boolean;
  getState: () => BattleResolutionState;
}

/**
 * Synchronous, session-scoped guard preventing duplicate or conflicting terminal
 * resolutions (win / loss / escape) within the same active battle instance.
 *
 * - Never auto-releases after a committed save (no finally release on success).
 * - Releases only on persistence failure so the user can recover safely.
 * - Uses monotonic session IDs so late completions from a previous battle
 *   cannot mutate a subsequent battle or retry.
 * - Scoped strictly to the active in-memory session (not cross-tab / cross-device).
 */
export function createBattleResolutionGuard(): BattleResolutionGuard {
  let state: BattleResolutionState = {
    battleSessionId: 0,
    status: 'active',
    outcome: null,
  };

  return {
    startNewBattle(): number {
      state = {
        battleSessionId: state.battleSessionId + 1,
        status: 'active',
        outcome: null,
      };
      return state.battleSessionId;
    },

    tryAcquire(outcome: BattleTerminalOutcome): BattleResolutionAttempt {
      if (state.status !== 'active') {
        return {
          acquired: false,
          sessionId: state.battleSessionId,
          outcome: state.outcome,
          reason: state.status === 'resolved' ? 'already_resolved' : 'already_pending',
        };
      }
      state = {
        ...state,
        status: 'pending',
        outcome,
      };
      return {
        acquired: true,
        sessionId: state.battleSessionId,
        outcome,
      };
    },

    markResolved(sessionId: number): boolean {
      if (state.battleSessionId !== sessionId || state.status !== 'pending') {
        return false;
      }
      state = {
        ...state,
        status: 'resolved',
      };
      return true;
    },

    markSaveFailed(sessionId: number): boolean {
      if (state.battleSessionId !== sessionId || state.status !== 'pending') {
        return false;
      }
      state = {
        ...state,
        status: 'save_failed',
      };
      return true;
    },

    beginRetry(sessionId: number): boolean {
      if (state.battleSessionId !== sessionId || state.status !== 'save_failed') {
        return false;
      }
      state = {
        ...state,
        status: 'pending',
      };
      return true;
    },

    releaseOnFailure(sessionId: number): boolean {
      if (state.battleSessionId !== sessionId || state.status !== 'pending') {
        return false;
      }
      state = {
        ...state,
        status: 'active',
        outcome: null,
      };
      return true;
    },

    invalidate(sessionId?: number): boolean {
      if (sessionId !== undefined && state.battleSessionId !== sessionId) {
        return false;
      }
      if (state.status === 'resolved') {
        return false;
      }
      state = {
        ...state,
        status: 'resolved',
      };
      return true;
    },

    isActiveSession(sessionId: number): boolean {
      return state.battleSessionId === sessionId;
    },

    isLocked(): boolean {
      return state.status !== 'active';
    },

    getState(): BattleResolutionState {
      return { ...state };
    },
  };
}

export interface WinPkmReward {
  code: string;
  activityId: string;
  activityName: string;
}

export interface WinResolutionResult {
  executed: boolean;
  committed: boolean;
  alreadyResolved?: boolean;
  confirmedOutcome?: BattleTerminalOutcome;
  outcomeMatches?: boolean;
  reason?:
    | 'already_pending'
    | 'already_resolved'
    | 'ownership_lost'
    | 'stale_session'
    | 'stale_run'
    | 'error';
  sessionId: number;
  battleId?: string;
  encounterId: string;
  xpGain: number;
  goldGain: number;
  skillsGained: Record<string, number>;
  lootDrops: string[];
  lootItems?: GrantedLootDisplayItem[];
  newlyClaimedKeyItemIds?: string[];
  claimedManualStoryRewards?: ClaimedPendingStoryRewardsSummary | null;
  oldLevel: number;
  newLevel: number;
  newXp: number;
  hpGain: number;
  pointsGain: number;
  resolvedNewHp: number;
  updatedInventory: InventoryItem[];
  encounterAchievementEntry: PkmAchievementEntry | null;
  missingLevelMilestones: Record<string, PkmAchievementEntry>;
  newlyEarnedPkmReward: WinPkmReward | null;
  newlyEarnedLevelPkmRewards: WinPkmReward[];
  queuedStoryFlag?: string;
  blocksFightAgain: boolean;
  pendingResolution?: PendingTerminalResolution;
  error?: unknown;
  localError?: unknown;
}

export interface WinPersistencePayload {
  updates: Record<string, unknown>;
  xpGain: number;
  goldGain: number;
  skillsGained: Record<string, number>;
  lootDrops: string[];
  lootItems?: GrantedLootDisplayItem[];
  newlyClaimedKeyItemIds?: string[];
  claimedManualStoryRewards?: ClaimedPendingStoryRewardsSummary | null;
  oldLevel: number;
  newLevel: number;
  newXp: number;
  hpGain: number;
  pointsGain: number;
  resolvedNewHp: number;
  updatedInventory: InventoryItem[];
  encounterAchievementEntry: PkmAchievementEntry | null;
  missingLevelMilestones: Record<string, PkmAchievementEntry>;
  newlyEarnedPkmReward: WinPkmReward | null;
  newlyEarnedLevelPkmRewards: WinPkmReward[];
  queuedStoryFlag?: string;
  blocksFightAgain: boolean;
}

export type PendingTerminalResolution =
  | {
      outcome: 'win';
      sessionId: number;
      battleId?: string;
      expectedRunId: string | null;
      initialGiftInstanceIds?: string[];
      encounterId: string;
      storyFlag?: string;
      payload: WinPersistencePayload;
      persisted: boolean;
      localApplied: boolean;
    }
  | {
      outcome: 'loss';
      sessionId: number;
      battleId?: string;
      expectedRunId: string | null;
      initialGiftInstanceIds?: string[];
      payload: LossPersistencePayload;
      persisted: boolean;
      localApplied: boolean;
    };

export interface RunWinResolutionParams {
  guard: BattleResolutionGuard;
  character: Character;
  encounter: EncounterDoc & { id: string };
  primaryFoe: FoeDoc | null | undefined;
  gameItems: Record<string, GameItem>;
  battleInventory: InventoryItem[];
  consumedPotionInstanceIds: string[];
  playerHp: number;
  buildIncrement: (value: number) => unknown;
  buildArrayUnion: (value: string) => unknown;
  buildArrayUnionMany?: (...values: string[]) => unknown;
  buildDeleteField?: () => unknown;
  rng?: () => number;
  battleId?: string;
  initialGiftInstanceIds?: string[];
  requireOwnership?: boolean;
  persist: (updates: Record<string, unknown>, expectedRunId: string | null) => Promise<void>;
  persistWithLock?: BattleLockPersistFn;
  preservePendingOnFailure?: boolean;
  onBeforePersist?: (payload: WinPersistencePayload) => void;
  onCommitted?: (payload: WinPersistencePayload, sessionId: number) => void;
  onAlreadyResolved?: (
    payload: WinPersistencePayload,
    sessionId: number,
    meta?: { confirmedOutcome: BattleTerminalOutcome; outcomeMatches: boolean }
  ) => void;
  onOwnershipLost?: (sessionId: number, battleId?: string) => void;
  onError?: (error: unknown, sessionId: number) => void;
  onSaveFailed?: (error: unknown, pending: PendingTerminalResolution) => void;
  onStaleRun?: (error: unknown, sessionId: number) => void;
  onLocalError?: (error: unknown, payload: WinPersistencePayload, sessionId: number) => void;
}

/**
 * Resolves and persists a battle victory at most once for the current battle session.
 * All terminal state mutations and reward persistence occur strictly after acquiring the lock.
 */
export async function runTerminalWinResolution(
  params: RunWinResolutionParams
): Promise<WinResolutionResult> {
  const {
    guard,
    character,
    encounter,
    primaryFoe,
    gameItems,
    battleInventory,
    consumedPotionInstanceIds,
    playerHp,
    buildIncrement,
    buildArrayUnion,
    buildArrayUnionMany,
    buildDeleteField,
    rng,
    battleId,
    initialGiftInstanceIds,
    requireOwnership = false,
    persist,
    persistWithLock,
    preservePendingOnFailure = false,
    onBeforePersist,
    onCommitted,
    onAlreadyResolved,
    onOwnershipLost,
    onError,
    onSaveFailed,
    onStaleRun,
    onLocalError,
  } = params;

  const expectedRunId = normalizeRunId(character.runId);
  const encounterId = encounter.id;

  if (requireOwnership && (!battleId || !persistWithLock)) {
    const currentSessionId = guard.getState().battleSessionId;
    if (guard.invalidate(currentSessionId)) {
      onOwnershipLost?.(currentSessionId, battleId);
    }
    return {
      executed: false,
      committed: false,
      reason: 'ownership_lost',
      sessionId: currentSessionId,
      battleId,
      encounterId,
      xpGain: 0,
      goldGain: 0,
      skillsGained: {},
      lootDrops: [],
      oldLevel: character.level,
      newLevel: character.level,
      newXp: character.xp || 0,
      hpGain: 0,
      pointsGain: 0,
      resolvedNewHp: playerHp,
      updatedInventory: character.inventory,
      encounterAchievementEntry: null,
      missingLevelMilestones: {},
      newlyEarnedPkmReward: null,
      newlyEarnedLevelPkmRewards: [],
      blocksFightAgain: false,
    };
  }

  const attempt = guard.tryAcquire('win');
  if (!attempt.acquired) {
    return {
      executed: false,
      committed: false,
      reason: attempt.reason,
      sessionId: attempt.sessionId,
      encounterId,
      xpGain: 0,
      goldGain: 0,
      skillsGained: {},
      lootDrops: [],
      oldLevel: character.level,
      newLevel: character.level,
      newXp: character.xp || 0,
      hpGain: 0,
      pointsGain: 0,
      resolvedNewHp: playerHp,
      updatedInventory: character.inventory,
      encounterAchievementEntry: null,
      missingLevelMilestones: {},
      newlyEarnedPkmReward: null,
      newlyEarnedLevelPkmRewards: [],
      blocksFightAgain: false,
    };
  }

  const sessionId = attempt.sessionId;
  const storyProgression = resolveWinStoryProgression(character, encounter);

  // Claim any pending manual story rewards linked to this encounter's winRewardStoryFlag (Case C).
  const matchedPendingManualRewards = storyProgression.storyFlag
    ? findPendingManualStoryRewardsForFlag(character, storyProgression.storyFlag)
    : [];
  const claimedManualSummary =
    matchedPendingManualRewards.length > 0
      ? summarizePendingManualStoryRewards(matchedPendingManualRewards)
      : null;

  const xpGain = (encounter.winRewardXp || 0) + (claimedManualSummary?.xpGain || 0);
  const goldGain = (encounter.winRewardGold || 0) + (claimedManualSummary?.goldGain || 0);
  const skillsGained: Record<string, number> = encounter.winRewardSkills || {};

  const finalInventory = (
    battleInventory.length > 0 ? battleInventory : character.inventory
  ).filter((i) => !consumedPotionInstanceIds.includes(i.instanceId));

  const progression = resolveExperienceProgression({
    level: character.level,
    xp: character.xp || 0,
    xpGain,
    baseMaxHp: character.maxHp,
    currentHp: playerHp,
    unspentPoints: character.unspentPoints,
    equipment: character.equipment,
    inventory: finalInventory,
    gameItems,
  });

  const {
    oldLevel,
    newLevel,
    newXp,
    hpGain,
    pointsGain,
    newHp: resolvedNewHp,
  } = progression;

  // Resolve loot strictly ONCE outside any retriable Firestore transaction.
  const lootResolution = resolveEncounterLoot({
    encounter,
    gameItems,
    claimedKeyItems: character.claimedKeyItems,
    rng,
  });
  const lootDrops = lootResolution.lootDrops;
  const lootItems = lootResolution.grantedDisplayItems;
  const newlyClaimedKeyItemIds = lootResolution.newlyClaimedKeyItemIds;

  // F3-C: Enforce 1 unique code per pkmActivityId per student (preserve original code & earnedAt).
  let newlyEarnedPkmReward: WinPkmReward | null = null;
  let encounterAchievementEntry: PkmAchievementEntry | null = null;
  const pkmActivityId = encounter.pkmActivityId?.trim();
  const alreadyEarnedActivity = pkmActivityId
    ? Boolean(character.pkmAchievements?.[pkmActivityId])
    : false;
  if (character.pkmStudentId && pkmActivityId && !alreadyEarnedActivity) {
    const pkmCode = generatePkmRewardCode(character.pkmStudentId, pkmActivityId);
    const resolvedTitle = resolveEncounterDisplay(encounter, primaryFoe).title;
    newlyEarnedPkmReward = {
      code: pkmCode,
      activityId: pkmActivityId,
      activityName: resolvedTitle || pkmActivityId,
    };
    encounterAchievementEntry = {
      activityId: newlyEarnedPkmReward.activityId,
      activityName: newlyEarnedPkmReward.activityName,
      code: newlyEarnedPkmReward.code,
      earnedAt: Date.now(),
    };
  }

  const missingLevelMilestones = character.pkmStudentId
    ? getMissingLevelMilestoneAchievements(
        newLevel,
        character.pkmStudentId,
        character.pkmAchievements || {}
      )
    : {};
  const newlyEarnedLevelPkmRewards: WinPkmReward[] = Object.values(
    missingLevelMilestones
  ).map((entry) => ({
    code: entry.code,
    activityId: entry.activityId,
    activityName: entry.activityName,
  }));

  const baseInventory = [...finalInventory, ...lootResolution.grantedInstances];
  const updatedInventory =
    newlyEarnedPkmReward || newlyEarnedLevelPkmRewards.length > 0
      ? ensureAchievementLogItem(baseInventory)
      : baseInventory;

  const updates: Record<string, unknown> = {
    hp: resolvedNewHp,
    xp: newXp,
    level: newLevel,
    gold: buildIncrement(goldGain),
    maxHp: buildIncrement(hpGain),
    unspentPoints: buildIncrement(pointsGain),
    inventory: updatedInventory,
    [`encounterWins.${encounterId}`]: buildIncrement(1),
  };

  if (newlyClaimedKeyItemIds.length > 0) {
    if (buildArrayUnionMany) {
      updates.claimedKeyItems = buildArrayUnionMany(...newlyClaimedKeyItemIds);
    } else if (newlyClaimedKeyItemIds.length === 1) {
      updates.claimedKeyItems = buildArrayUnion(newlyClaimedKeyItemIds[0]);
    } else {
      updates.claimedKeyItems = [
        ...new Set([...(character.claimedKeyItems || []), ...newlyClaimedKeyItemIds]),
      ];
    }
  }

  if (claimedManualSummary) {
    if (claimedManualSummary.storyIds.length > 0) {
      if (buildArrayUnionMany) {
        updates.rewardedStoryIds = buildArrayUnionMany(...claimedManualSummary.storyIds);
      } else if (claimedManualSummary.storyIds.length === 1) {
        updates.rewardedStoryIds = buildArrayUnion(claimedManualSummary.storyIds[0]);
      } else {
        updates.rewardedStoryIds = [
          ...new Set([...(character.rewardedStoryIds || []), ...claimedManualSummary.storyIds]),
        ];
      }

      if (buildDeleteField) {
        for (const claimedStoryId of claimedManualSummary.storyIds) {
          updates[`pendingManualStoryRewards.${claimedStoryId}`] = buildDeleteField();
        }
      } else if (character.pendingManualStoryRewards) {
        const remaining: Record<string, unknown> = { ...character.pendingManualStoryRewards };
        for (const claimedStoryId of claimedManualSummary.storyIds) {
          delete remaining[claimedStoryId];
        }
        updates.pendingManualStoryRewards = remaining;
      }
    }

    if (claimedManualSummary.storyFlags.length > 0) {
      if (buildArrayUnionMany) {
        updates.storyFlags = buildArrayUnionMany(...claimedManualSummary.storyFlags);
      } else if (claimedManualSummary.storyFlags.length === 1) {
        updates.storyFlags = buildArrayUnion(claimedManualSummary.storyFlags[0]);
      } else {
        updates.storyFlags = [
          ...new Set([...(character.storyFlags || []), ...claimedManualSummary.storyFlags]),
        ];
      }
    }
  }

  if (encounterAchievementEntry) {
    updates[`pkmAchievements.${encounterAchievementEntry.activityId}`] =
      encounterAchievementEntry;
  }

  for (const [actId, entry] of Object.entries(missingLevelMilestones)) {
    updates[`pkmAchievements.${actId}`] = entry;
  }

  if (storyProgression.queuedStoryFlag) {
    updates.pendingProgressionFlags = buildArrayUnion(storyProgression.queuedStoryFlag);
  }

  for (const [skill, amount] of Object.entries(skillsGained)) {
    if (amount && amount > 0) {
      updates[`skills.${skill}`] = buildIncrement(amount);
    }
  }

  const payload: WinPersistencePayload = {
    updates,
    xpGain,
    goldGain,
    skillsGained,
    lootDrops,
    lootItems,
    newlyClaimedKeyItemIds,
    claimedManualStoryRewards: claimedManualSummary,
    oldLevel,
    newLevel,
    newXp,
    hpGain,
    pointsGain,
    resolvedNewHp,
    updatedInventory,
    encounterAchievementEntry,
    missingLevelMilestones,
    newlyEarnedPkmReward,
    newlyEarnedLevelPkmRewards,
    queuedStoryFlag: storyProgression.queuedStoryFlag,
    blocksFightAgain: storyProgression.blocksFightAgain,
  };

  onBeforePersist?.(payload);

  let txResult: BattleResolutionTxResult | null = null;
  try {
    if (persistWithLock && battleId) {
      txResult = await persistWithLock({
        battleId,
        expectedRunId,
        outcome: 'win',
        updates,
        initialGiftInstanceIds,
      });
    } else if (requireOwnership) {
      throw new Error('Battle ownership is required to persist win resolution.');
    } else {
      await persist(updates, expectedRunId);
    }
  } catch (error) {
    if (isStaleRunError(error)) {
      const marked = guard.markResolved(sessionId);
      if (marked) {
        onStaleRun?.(error, sessionId);
      }
      return {
        executed: true,
        committed: false,
        reason: marked ? 'stale_run' : 'stale_session',
        sessionId,
        encounterId,
        xpGain,
        goldGain,
        skillsGained,
        lootDrops,
        oldLevel,
        newLevel,
        newXp,
        hpGain,
        pointsGain,
        resolvedNewHp,
        updatedInventory,
        encounterAchievementEntry,
        missingLevelMilestones,
        newlyEarnedPkmReward,
        newlyEarnedLevelPkmRewards,
        queuedStoryFlag: storyProgression.queuedStoryFlag,
        blocksFightAgain: storyProgression.blocksFightAgain,
        error,
      };
    }

    if (preservePendingOnFailure) {
      const marked = guard.markSaveFailed(sessionId);
      const pendingResolution: PendingTerminalResolution = {
        outcome: 'win',
        sessionId,
        battleId,
        expectedRunId,
        initialGiftInstanceIds,
        encounterId,
        storyFlag: storyProgression.queuedStoryFlag,
        payload,
        persisted: false,
        localApplied: false,
      };
      if (marked) {
        onSaveFailed?.(error, pendingResolution);
        onError?.(error, sessionId);
      }
      return {
        executed: true,
        committed: false,
        reason: marked ? 'error' : 'stale_session',
        sessionId,
        encounterId,
        xpGain,
        goldGain,
        skillsGained,
        lootDrops,
        oldLevel,
        newLevel,
        newXp,
        hpGain,
        pointsGain,
        resolvedNewHp,
        updatedInventory,
        encounterAchievementEntry,
        missingLevelMilestones,
        newlyEarnedPkmReward,
        newlyEarnedLevelPkmRewards,
        queuedStoryFlag: storyProgression.queuedStoryFlag,
        blocksFightAgain: storyProgression.blocksFightAgain,
        pendingResolution: marked ? pendingResolution : undefined,
        error,
      };
    }

    const released = guard.releaseOnFailure(sessionId);
    if (released) {
      onError?.(error, sessionId);
    }
    return {
      executed: true,
      committed: false,
      reason: released ? 'error' : 'stale_session',
      sessionId,
      encounterId,
      xpGain,
      goldGain,
      skillsGained,
      lootDrops,
      oldLevel,
      newLevel,
      newXp,
      hpGain,
      pointsGain,
      resolvedNewHp,
      updatedInventory,
      encounterAchievementEntry,
      missingLevelMilestones,
      newlyEarnedPkmReward,
      newlyEarnedLevelPkmRewards,
      queuedStoryFlag: storyProgression.queuedStoryFlag,
      blocksFightAgain: storyProgression.blocksFightAgain,
      error,
    };
  }

  if (txResult && txResult.status === 'ownership_lost') {
    const marked = guard.markResolved(sessionId);
    if (marked) {
      onOwnershipLost?.(sessionId, battleId);
    }
    return {
      executed: true,
      committed: false,
      reason: marked ? 'ownership_lost' : 'stale_session',
      sessionId,
      battleId,
      encounterId,
      xpGain,
      goldGain,
      skillsGained,
      lootDrops,
      oldLevel,
      newLevel,
      newXp,
      hpGain,
      pointsGain,
      resolvedNewHp,
      updatedInventory,
      encounterAchievementEntry,
      missingLevelMilestones,
      newlyEarnedPkmReward,
      newlyEarnedLevelPkmRewards,
      queuedStoryFlag: storyProgression.queuedStoryFlag,
      blocksFightAgain: storyProgression.blocksFightAgain,
    };
  }

  if (txResult && txResult.status === 'already_resolved') {
    if (!guard.markResolved(sessionId)) {
      return {
        executed: true,
        committed: false,
        reason: 'stale_session',
        sessionId,
        battleId,
        encounterId,
        xpGain,
        goldGain,
        skillsGained,
        lootDrops,
        oldLevel,
        newLevel,
        newXp,
        hpGain,
        pointsGain,
        resolvedNewHp,
        updatedInventory,
        encounterAchievementEntry,
        missingLevelMilestones,
        newlyEarnedPkmReward,
        newlyEarnedLevelPkmRewards,
        queuedStoryFlag: storyProgression.queuedStoryFlag,
        blocksFightAgain: storyProgression.blocksFightAgain,
      };
    }
    onAlreadyResolved?.(payload, sessionId, {
      confirmedOutcome: txResult.marker.outcome,
      outcomeMatches: txResult.outcomeMatches,
    });
    return {
      executed: true,
      committed: true,
      alreadyResolved: true,
      confirmedOutcome: txResult.marker.outcome,
      outcomeMatches: txResult.outcomeMatches,
      reason: 'already_resolved',
      sessionId,
      battleId,
      encounterId,
      xpGain,
      goldGain,
      skillsGained,
      lootDrops,
      oldLevel,
      newLevel,
      newXp,
      hpGain,
      pointsGain,
      resolvedNewHp,
      updatedInventory,
      encounterAchievementEntry,
      missingLevelMilestones,
      newlyEarnedPkmReward,
      newlyEarnedLevelPkmRewards,
      queuedStoryFlag: storyProgression.queuedStoryFlag,
      blocksFightAgain: storyProgression.blocksFightAgain,
    };
  }

  if (!guard.markResolved(sessionId)) {
    return {
      executed: true,
      committed: false,
      reason: 'stale_session',
      sessionId,
      battleId,
      encounterId,
      xpGain,
      goldGain,
      skillsGained,
      lootDrops,
      oldLevel,
      newLevel,
      newXp,
      hpGain,
      pointsGain,
      resolvedNewHp,
      updatedInventory,
      encounterAchievementEntry,
      missingLevelMilestones,
      newlyEarnedPkmReward,
      newlyEarnedLevelPkmRewards,
      queuedStoryFlag: storyProgression.queuedStoryFlag,
      blocksFightAgain: storyProgression.blocksFightAgain,
    };
  }

  const effectiveInventory =
    txResult && txResult.status === 'committed' && txResult.effectiveInventory
      ? txResult.effectiveInventory
      : updatedInventory;
  const committedPayload: WinPersistencePayload =
    effectiveInventory !== updatedInventory
      ? { ...payload, updatedInventory: effectiveInventory }
      : payload;

  let localError: unknown;
  try {
    onCommitted?.(committedPayload, sessionId);
  } catch (err) {
    localError = err;
    onLocalError?.(err, committedPayload, sessionId);
  }

  return {
    executed: true,
    committed: true,
    confirmedOutcome: 'win',
    outcomeMatches: true,
    sessionId,
    encounterId,
    xpGain,
    goldGain,
    skillsGained,
    lootDrops,
    lootItems,
    newlyClaimedKeyItemIds,
    claimedManualStoryRewards: claimedManualSummary,
    oldLevel,
    newLevel,
    newXp,
    hpGain,
    pointsGain,
    resolvedNewHp,
    updatedInventory: effectiveInventory,
    encounterAchievementEntry,
    missingLevelMilestones,
    newlyEarnedPkmReward,
    newlyEarnedLevelPkmRewards,
    queuedStoryFlag: storyProgression.queuedStoryFlag,
    blocksFightAgain: storyProgression.blocksFightAgain,
    ...(localError !== undefined ? { localError } : {}),
  };
}

export function applyWinToCharacterState(
  prev: Character | null,
  encounterId: string,
  storyFlag: string | undefined,
  payload: WinPersistencePayload
): Character | null {
  if (!prev) return null;
  const newWins = { ...(prev.encounterWins || {}) };
  newWins[encounterId] = (newWins[encounterId] || 0) + 1;
  const mergedAchievements = mergePkmAchievements(
    prev.pkmAchievements,
    payload.encounterAchievementEntry,
    payload.missingLevelMilestones
  );
  const nextClaimedKeyItems =
    payload.newlyClaimedKeyItemIds && payload.newlyClaimedKeyItemIds.length > 0
      ? [...new Set([...(prev.claimedKeyItems || []), ...payload.newlyClaimedKeyItemIds])]
      : prev.claimedKeyItems;
  const claimedSummary = payload.claimedManualStoryRewards;
  const nextRewardedStoryIds =
    claimedSummary && claimedSummary.storyIds.length > 0
      ? [...new Set([...(prev.rewardedStoryIds || []), ...claimedSummary.storyIds])]
      : prev.rewardedStoryIds;
  const nextStoryFlags =
    claimedSummary && claimedSummary.storyFlags.length > 0
      ? [...new Set([...(prev.storyFlags || []), ...claimedSummary.storyFlags])]
      : prev.storyFlags;
  let nextPendingManualStoryRewards = prev.pendingManualStoryRewards;
  if (claimedSummary && claimedSummary.storyIds.length > 0 && prev.pendingManualStoryRewards) {
    nextPendingManualStoryRewards = { ...prev.pendingManualStoryRewards };
    for (const sid of claimedSummary.storyIds) {
      delete nextPendingManualStoryRewards[sid];
    }
  }
  return {
    ...prev,
    hp: payload.resolvedNewHp,
    xp: payload.newXp,
    level: payload.newLevel,
    gold: prev.gold + payload.goldGain,
    maxHp: prev.maxHp + payload.hpGain,
    unspentPoints: (prev.unspentPoints || 0) + payload.pointsGain,
    skills: {
      algebra: (prev.skills?.algebra || 0) + (payload.skillsGained.algebra || 0),
      functions: (prev.skills?.functions || 0) + (payload.skillsGained.functions || 0),
      geometry: (prev.skills?.geometry || 0) + (payload.skillsGained.geometry || 0),
      probabilityAndStatistics:
        (prev.skills?.probabilityAndStatistics || 0) +
        (payload.skillsGained.probabilityAndStatistics || 0),
      calculus: (prev.skills?.calculus || 0) + (payload.skillsGained.calculus || 0),
    },
    inventory: payload.updatedInventory,
    encounterWins: newWins,
    storyFlags: nextStoryFlags,
    pendingProgressionFlags: storyFlag
      ? [...new Set([...(prev.pendingProgressionFlags || []), storyFlag])]
      : prev.pendingProgressionFlags,
    ...(nextClaimedKeyItems !== undefined ? { claimedKeyItems: nextClaimedKeyItems } : {}),
    ...(nextRewardedStoryIds !== undefined ? { rewardedStoryIds: nextRewardedStoryIds } : {}),
    ...(nextPendingManualStoryRewards !== undefined
      ? { pendingManualStoryRewards: nextPendingManualStoryRewards }
      : {}),
    ...(mergedAchievements !== undefined ? { pkmAchievements: mergedAchievements } : {}),
  };
}

export interface LossPersistencePayload {
  updates: Record<string, unknown>;
  goldLoss: number;
  restoredHp: number;
  finalInventory: InventoryItem[];
  finalReason: string;
}

export interface LossResolutionResult {
  executed: boolean;
  committed: boolean;
  alreadyResolved?: boolean;
  confirmedOutcome?: BattleTerminalOutcome;
  outcomeMatches?: boolean;
  reason?:
    | 'already_pending'
    | 'already_resolved'
    | 'ownership_lost'
    | 'stale_session'
    | 'stale_run'
    | 'error';
  sessionId: number;
  battleId?: string;
  goldLoss: number;
  finalInventory?: InventoryItem[];
  pendingResolution?: PendingTerminalResolution;
  error?: unknown;
  localError?: unknown;
}

export interface RunLossResolutionParams {
  guard: BattleResolutionGuard;
  character: Character;
  battleInventory: InventoryItem[];
  consumedPotionInstanceIds: string[];
  restoredHp: number;
  reason: string;
  buildIncrement: (value: number) => unknown;
  battleId?: string;
  initialGiftInstanceIds?: string[];
  requireOwnership?: boolean;
  persist: (updates: Record<string, unknown>, expectedRunId: string | null) => Promise<void>;
  persistWithLock?: BattleLockPersistFn;
  preservePendingOnFailure?: boolean;
  onBeforePersist?: (payload: LossPersistencePayload) => void;
  onCommitted?: (payload: LossPersistencePayload, sessionId: number) => void;
  onAlreadyResolved?: (
    payload: LossPersistencePayload,
    sessionId: number,
    meta?: { confirmedOutcome: BattleTerminalOutcome; outcomeMatches: boolean }
  ) => void;
  onOwnershipLost?: (sessionId: number, battleId?: string) => void;
  onError?: (error: unknown, sessionId: number) => void;
  onSaveFailed?: (error: unknown, pending: PendingTerminalResolution) => void;
  onStaleRun?: (error: unknown, sessionId: number) => void;
  onLocalError?: (error: unknown, payload: LossPersistencePayload, sessionId: number) => void;
}

/**
 * Resolves and persists a battle defeat at most once for the current battle session.
 */
export async function runTerminalLossResolution(
  params: RunLossResolutionParams
): Promise<LossResolutionResult> {
  const {
    guard,
    character,
    battleInventory,
    consumedPotionInstanceIds,
    restoredHp,
    reason,
    buildIncrement,
    battleId,
    initialGiftInstanceIds,
    requireOwnership = false,
    persist,
    persistWithLock,
    preservePendingOnFailure = false,
    onBeforePersist,
    onCommitted,
    onAlreadyResolved,
    onOwnershipLost,
    onError,
    onSaveFailed,
    onStaleRun,
    onLocalError,
  } = params;

  const expectedRunId = normalizeRunId(character.runId);

  if (requireOwnership && (!battleId || !persistWithLock)) {
    const currentSessionId = guard.getState().battleSessionId;
    if (guard.invalidate(currentSessionId)) {
      onOwnershipLost?.(currentSessionId, battleId);
    }
    return {
      executed: false,
      committed: false,
      reason: 'ownership_lost',
      sessionId: currentSessionId,
      battleId,
      goldLoss: 0,
    };
  }

  const attempt = guard.tryAcquire('loss');
  if (!attempt.acquired) {
    return {
      executed: false,
      committed: false,
      reason: attempt.reason,
      sessionId: attempt.sessionId,
      goldLoss: 0,
    };
  }

  const sessionId = attempt.sessionId;
  const goldLoss = Math.floor((character.gold || 0) * 0.2);
  const finalReason = `${reason} You lost ${goldLoss} gold.`;
  const finalInventory = (
    battleInventory.length > 0 ? battleInventory : character.inventory
  ).filter((i) => !consumedPotionInstanceIds.includes(i.instanceId));

  const updates: Record<string, unknown> = {
    hp: restoredHp,
    gold: buildIncrement(-goldLoss),
    inventory: finalInventory,
  };

  const payload: LossPersistencePayload = {
    updates,
    goldLoss,
    restoredHp,
    finalInventory,
    finalReason,
  };

  onBeforePersist?.(payload);

  let txResult: BattleResolutionTxResult | null = null;
  try {
    if (persistWithLock && battleId) {
      txResult = await persistWithLock({
        battleId,
        expectedRunId,
        outcome: 'loss',
        updates,
        initialGiftInstanceIds,
      });
    } else if (requireOwnership) {
      throw new Error('Battle ownership is required to persist loss resolution.');
    } else {
      await persist(updates, expectedRunId);
    }
  } catch (error) {
    if (isStaleRunError(error)) {
      const marked = guard.markResolved(sessionId);
      if (marked) {
        onStaleRun?.(error, sessionId);
      }
      return {
        executed: true,
        committed: false,
        reason: marked ? 'stale_run' : 'stale_session',
        sessionId,
        goldLoss,
        error,
      };
    }

    if (preservePendingOnFailure) {
      const marked = guard.markSaveFailed(sessionId);
      const pendingResolution: PendingTerminalResolution = {
        outcome: 'loss',
        sessionId,
        battleId,
        expectedRunId,
        initialGiftInstanceIds,
        payload,
        persisted: false,
        localApplied: false,
      };
      if (marked) {
        onSaveFailed?.(error, pendingResolution);
        onError?.(error, sessionId);
      }
      return {
        executed: true,
        committed: false,
        reason: marked ? 'error' : 'stale_session',
        sessionId,
        goldLoss,
        pendingResolution: marked ? pendingResolution : undefined,
        error,
      };
    }

    const released = guard.releaseOnFailure(sessionId);
    if (released) {
      onError?.(error, sessionId);
    }
    return {
      executed: true,
      committed: false,
      reason: released ? 'error' : 'stale_session',
      sessionId,
      goldLoss,
      error,
    };
  }

  if (txResult && txResult.status === 'ownership_lost') {
    const marked = guard.markResolved(sessionId);
    if (marked) {
      onOwnershipLost?.(sessionId, battleId);
    }
    return {
      executed: true,
      committed: false,
      reason: marked ? 'ownership_lost' : 'stale_session',
      sessionId,
      battleId,
      goldLoss,
    };
  }

  if (txResult && txResult.status === 'already_resolved') {
    if (!guard.markResolved(sessionId)) {
      return {
        executed: true,
        committed: false,
        reason: 'stale_session',
        sessionId,
        battleId,
        goldLoss,
      };
    }
    onAlreadyResolved?.(payload, sessionId, {
      confirmedOutcome: txResult.marker.outcome,
      outcomeMatches: txResult.outcomeMatches,
    });
    return {
      executed: true,
      committed: true,
      alreadyResolved: true,
      confirmedOutcome: txResult.marker.outcome,
      outcomeMatches: txResult.outcomeMatches,
      reason: 'already_resolved',
      sessionId,
      battleId,
      goldLoss,
    };
  }

  if (!guard.markResolved(sessionId)) {
    return {
      executed: true,
      committed: false,
      reason: 'stale_session',
      sessionId,
      battleId,
      goldLoss,
    };
  }

  const effectiveInventory =
    txResult && txResult.status === 'committed' && txResult.effectiveInventory
      ? txResult.effectiveInventory
      : finalInventory;
  const committedPayload: LossPersistencePayload =
    effectiveInventory !== finalInventory
      ? { ...payload, finalInventory: effectiveInventory }
      : payload;

  let localError: unknown;
  try {
    onCommitted?.(committedPayload, sessionId);
  } catch (err) {
    localError = err;
    onLocalError?.(err, committedPayload, sessionId);
  }

  return {
    executed: true,
    committed: true,
    confirmedOutcome: 'loss',
    outcomeMatches: true,
    sessionId,
    goldLoss,
    finalInventory: effectiveInventory,
    ...(localError !== undefined ? { localError } : {}),
  };
}

export interface RetryPendingResolutionParams {
  pending: PendingTerminalResolution;
  guard: BattleResolutionGuard;
  requireOwnership?: boolean;
  persist: (updates: Record<string, unknown>, expectedRunId: string | null) => Promise<void>;
  persistWithLock?: BattleLockPersistFn;
  onBeforePersist?: (pending: PendingTerminalResolution) => void;
  onCommitted?: (pending: PendingTerminalResolution) => void;
  onAlreadyResolved?: (
    pending: PendingTerminalResolution,
    meta?: { confirmedOutcome: BattleTerminalOutcome; outcomeMatches: boolean }
  ) => void;
  onOwnershipLost?: (pending: PendingTerminalResolution) => void;
  onError?: (error: unknown, pending: PendingTerminalResolution) => void;
  onStaleRun?: (error: unknown, pending: PendingTerminalResolution) => void;
  onLocalError?: (error: unknown, pending: PendingTerminalResolution) => void;
}

export interface RetryPendingResolutionResult {
  executed: boolean;
  committed: boolean;
  alreadyResolved?: boolean;
  confirmedOutcome?: BattleTerminalOutcome;
  outcomeMatches?: boolean;
  reason?:
    | 'already_persisted'
    | 'already_pending'
    | 'already_resolved'
    | 'ownership_lost'
    | 'stale_session'
    | 'stale_run'
    | 'error';
  pending: PendingTerminalResolution;
  error?: unknown;
  localError?: unknown;
}

/**
 * Retries persistence of an already-frozen terminal resolution (win or loss) without
 * recalculating rewards, loot instanceIds, durability wear, penalties, or PKM codes.
 *
 * - Always uses `pending.expectedRunId` captured when the battle resolved (NEVER the latest character runId).
 * - Strictly refuses concurrent retries while a write is pending.
 * - Rejects stale-run writes permanently without offering indefinite Retry Save.
 * - Never releases the lock or retries persistence if onCommitted throws after a
 *   confirmed write completion.
 */
export async function retryPendingResolution(
  params: RetryPendingResolutionParams
): Promise<RetryPendingResolutionResult> {
  const {
    pending,
    guard,
    requireOwnership = false,
    persist,
    persistWithLock,
    onBeforePersist,
    onCommitted,
    onAlreadyResolved,
    onOwnershipLost,
    onError,
    onStaleRun,
    onLocalError,
  } = params;

  if (pending.persisted) {
    return {
      executed: false,
      committed: true,
      reason: 'already_persisted',
      pending,
    };
  }

  if (!guard.isActiveSession(pending.sessionId)) {
    return {
      executed: false,
      committed: false,
      reason: 'stale_session',
      pending,
    };
  }

  if (requireOwnership && (!pending.battleId || !persistWithLock)) {
    if (guard.invalidate(pending.sessionId)) {
      onOwnershipLost?.(pending);
    }
    return {
      executed: false,
      committed: false,
      reason: 'ownership_lost',
      pending,
    };
  }

  if (!guard.beginRetry(pending.sessionId)) {
    const status = guard.getState().status;
    return {
      executed: false,
      committed: false,
      reason: status === 'resolved' ? 'already_resolved' : 'already_pending',
      pending,
    };
  }

  onBeforePersist?.(pending);

  let txResult: BattleResolutionTxResult | null = null;
  try {
    if (persistWithLock && pending.battleId) {
      txResult = await persistWithLock({
        battleId: pending.battleId,
        expectedRunId: pending.expectedRunId,
        outcome: pending.outcome,
        updates: pending.payload.updates,
        initialGiftInstanceIds: pending.initialGiftInstanceIds,
      });
    } else if (requireOwnership) {
      throw new Error('Battle ownership is required to retry pending resolution.');
    } else {
      await persist(pending.payload.updates, pending.expectedRunId);
    }
  } catch (error) {
    if (isStaleRunError(error)) {
      const marked = guard.markResolved(pending.sessionId);
      if (marked) {
        onStaleRun?.(error, pending);
      }
      return {
        executed: true,
        committed: false,
        reason: marked ? 'stale_run' : 'stale_session',
        pending,
        error,
      };
    }

    const marked = guard.markSaveFailed(pending.sessionId);
    if (marked) {
      onError?.(error, pending);
    }
    return {
      executed: true,
      committed: false,
      reason: marked ? 'error' : 'stale_session',
      pending,
      error,
    };
  }

  if (txResult && txResult.status === 'ownership_lost') {
    const marked = guard.markResolved(pending.sessionId);
    if (marked) {
      onOwnershipLost?.(pending);
    }
    return {
      executed: true,
      committed: false,
      reason: marked ? 'ownership_lost' : 'stale_session',
      pending,
    };
  }

  if (txResult && txResult.status === 'already_resolved') {
    if (!guard.markResolved(pending.sessionId)) {
      return {
        executed: true,
        committed: false,
        reason: 'stale_session',
        pending,
      };
    }
    pending.persisted = true;
    const resolvedPending: PendingTerminalResolution = {
      ...pending,
      persisted: true,
    };
    onAlreadyResolved?.(resolvedPending, {
      confirmedOutcome: txResult.marker.outcome,
      outcomeMatches: txResult.outcomeMatches,
    });
    return {
      executed: true,
      committed: true,
      alreadyResolved: true,
      confirmedOutcome: txResult.marker.outcome,
      outcomeMatches: txResult.outcomeMatches,
      reason: 'already_resolved',
      pending: resolvedPending,
    };
  }

  if (!guard.markResolved(pending.sessionId)) {
    return {
      executed: true,
      committed: false,
      reason: 'stale_session',
      pending,
    };
  }

  // Mark persisted immediately after confirmed write completion, before any local UI callback.
  pending.persisted = true;
  const effectiveInventory =
    txResult && txResult.status === 'committed' ? txResult.effectiveInventory : undefined;
  const committedPending: PendingTerminalResolution =
    effectiveInventory !== undefined
      ? pending.outcome === 'win'
        ? {
            ...pending,
            persisted: true,
            payload: { ...pending.payload, updatedInventory: effectiveInventory },
          }
        : {
            ...pending,
            persisted: true,
            payload: { ...pending.payload, finalInventory: effectiveInventory },
          }
      : {
          ...pending,
          persisted: true,
        };

  let localError: unknown;
  try {
    onCommitted?.(committedPending);
    committedPending.localApplied = true;
    pending.localApplied = true;
  } catch (err) {
    localError = err;
    onLocalError?.(err, committedPending);
  }

  return {
    executed: true,
    committed: true,
    confirmedOutcome: pending.outcome,
    outcomeMatches: true,
    pending: committedPending,
    ...(localError !== undefined ? { localError } : {}),
  };
}

export interface EscapeConfirmContext {
  sessionId: number;
  questionInstanceId: number;
  confirmId?: number;
  battleId?: string;
}

export function matchesEscapeConfirmContext(
  active: EscapeConfirmContext | null,
  candidate: EscapeConfirmContext | null | undefined
): boolean {
  if (!active || !candidate) return false;
  if (
    active.sessionId !== candidate.sessionId ||
    active.questionInstanceId !== candidate.questionInstanceId
  ) {
    return false;
  }
  if (active.battleId !== undefined || candidate.battleId !== undefined) {
    if (active.battleId !== candidate.battleId) return false;
  }
  if (active.confirmId !== undefined || candidate.confirmId !== undefined) {
    return active.confirmId === candidate.confirmId;
  }
  return true;
}

export type EscapeValidationRejectionReason =
  | 'already_pending'
  | 'already_resolved'
  | 'battle_not_active'
  | 'stale_session'
  | 'stale_question'
  | 'stale_confirmation'
  | 'player_dead'
  | 'question_resolved'
  | 'timeout';

export interface EscapeValidationParams {
  guard: BattleResolutionGuard;
  confirmContext: EscapeConfirmContext | null;
  activeConfirmContext?: EscapeConfirmContext | null;
  timerState: ActiveQuestionTimerState;
  nowMs: number;
  playerHp: number;
  mode: string;
  isBattleOver: boolean;
  expectedBattleId?: string;
}

export interface EscapeValidationResult {
  allowed: boolean;
  reason?: EscapeValidationRejectionReason;
  timerState: ActiveQuestionTimerState;
  displaySeconds: number;
  shouldTriggerTimeout: boolean;
}

/**
 * Synchronously validates an escape confirmation against battle state, question instance,
 * and real wall-clock deadline before accepting a retreat.
 *
 * Boundary rule: remainingGameMs <= 0 (or timedOut) means timeout wins immediately.
 */
export function validateEscapeConfirmation(
  params: EscapeValidationParams
): EscapeValidationResult {
  const { guard, confirmContext, timerState, nowMs, playerHp, mode, isBattleOver } = params;
  const guardState = guard.getState();

  if (guardState.status === 'pending' || guardState.status === 'save_failed') {
    return {
      allowed: false,
      reason: 'already_pending',
      timerState,
      displaySeconds: getTimerDisplaySeconds(timerState),
      shouldTriggerTimeout: false,
    };
  }

  if (guardState.status === 'resolved') {
    return {
      allowed: false,
      reason: 'already_resolved',
      timerState,
      displaySeconds: getTimerDisplaySeconds(timerState),
      shouldTriggerTimeout: false,
    };
  }

  if (mode !== 'battle' || isBattleOver) {
    return {
      allowed: false,
      reason: 'battle_not_active',
      timerState,
      displaySeconds: getTimerDisplaySeconds(timerState),
      shouldTriggerTimeout: false,
    };
  }

  if (playerHp <= 0) {
    return {
      allowed: false,
      reason: 'player_dead',
      timerState,
      displaySeconds: getTimerDisplaySeconds(timerState),
      shouldTriggerTimeout: false,
    };
  }

  if (
    params.activeConfirmContext !== undefined &&
    !matchesEscapeConfirmContext(params.activeConfirmContext, confirmContext)
  ) {
    return {
      allowed: false,
      reason: 'stale_confirmation',
      timerState,
      displaySeconds: getTimerDisplaySeconds(timerState),
      shouldTriggerTimeout: false,
    };
  }

  if (!confirmContext || confirmContext.sessionId !== guardState.battleSessionId) {
    return {
      allowed: false,
      reason: 'stale_session',
      timerState,
      displaySeconds: getTimerDisplaySeconds(timerState),
      shouldTriggerTimeout: false,
    };
  }

  if (
    params.expectedBattleId !== undefined &&
    confirmContext.battleId !== undefined &&
    confirmContext.battleId !== params.expectedBattleId
  ) {
    return {
      allowed: false,
      reason: 'stale_session',
      timerState,
      displaySeconds: getTimerDisplaySeconds(timerState),
      shouldTriggerTimeout: false,
    };
  }

  if (confirmContext.questionInstanceId !== timerState.instanceId) {
    return {
      allowed: false,
      reason: 'stale_question',
      timerState,
      displaySeconds: getTimerDisplaySeconds(timerState),
      shouldTriggerTimeout: false,
    };
  }

  if (timerState.answered) {
    return {
      allowed: false,
      reason: 'question_resolved',
      timerState,
      displaySeconds: getTimerDisplaySeconds(timerState),
      shouldTriggerTimeout: false,
    };
  }

  const synced = syncQuestionTimer(timerState, nowMs);
  if (synced.state.timedOut || synced.state.remainingGameMs <= 0) {
    const expiredState: ActiveQuestionTimerState = {
      ...synced.state,
      remainingGameMs: 0,
      lastWallMs: null,
      timedOut: true,
    };
    return {
      allowed: false,
      reason: 'timeout',
      timerState: expiredState,
      displaySeconds: 0,
      shouldTriggerTimeout: true,
    };
  }

  return {
    allowed: true,
    timerState: synced.state,
    displaySeconds: synced.displaySeconds,
    shouldTriggerTimeout: false,
  };
}

export interface EscapePersistencePayload {
  updates: Record<string, unknown>;
  playerHp: number;
  finalInventory: InventoryItem[];
}

export interface EscapeResolutionResult {
  executed: boolean;
  committed: boolean;
  alreadyResolved?: boolean;
  confirmedOutcome?: BattleTerminalOutcome;
  outcomeMatches?: boolean;
  reason?: EscapeValidationRejectionReason | 'ownership_lost' | 'stale_run' | 'error';
  sessionId: number;
  battleId?: string;
  finalInventory?: InventoryItem[];
  validation?: EscapeValidationResult;
  error?: unknown;
  localError?: unknown;
}

export interface RunEscapeResolutionParams {
  guard: BattleResolutionGuard;
  character: Character;
  battleInventory: InventoryItem[];
  consumedPotionInstanceIds: string[];
  playerHp: number;
  validation?: EscapeValidationParams;
  battleId?: string;
  initialGiftInstanceIds?: string[];
  requireOwnership?: boolean;
  persist: (updates: Record<string, unknown>, expectedRunId: string | null) => Promise<void>;
  persistWithLock?: BattleLockPersistFn;
  onBeforePersist?: (
    payload: EscapePersistencePayload,
    validation?: EscapeValidationResult
  ) => void;
  onCommitted?: (payload: EscapePersistencePayload, sessionId: number) => void;
  onAlreadyResolved?: (
    payload: EscapePersistencePayload,
    sessionId: number,
    meta?: { confirmedOutcome: BattleTerminalOutcome; outcomeMatches: boolean }
  ) => void;
  onOwnershipLost?: (sessionId: number, battleId?: string) => void;
  onError?: (error: unknown, sessionId: number) => void;
  onStaleRun?: (error: unknown, sessionId: number) => void;
  onLocalError?: (error: unknown, payload: EscapePersistencePayload, sessionId: number) => void;
}

/**
 * Resolves and persists a battle escape at most once for the current battle session.
 * When `validation` is provided, wall-clock timeout priority and context checks run
 * synchronously before acquiring the resolution lock.
 */
export async function runTerminalEscapeResolution(
  params: RunEscapeResolutionParams
): Promise<EscapeResolutionResult> {
  const {
    guard,
    character,
    battleInventory,
    consumedPotionInstanceIds,
    playerHp,
    validation,
    battleId,
    initialGiftInstanceIds,
    requireOwnership = false,
    persist,
    persistWithLock,
    onBeforePersist,
    onCommitted,
    onAlreadyResolved,
    onOwnershipLost,
    onError,
    onStaleRun,
    onLocalError,
  } = params;

  const expectedRunId = normalizeRunId(character.runId);

  if (requireOwnership && (!battleId || !persistWithLock)) {
    const currentSessionId = guard.getState().battleSessionId;
    if (guard.invalidate(currentSessionId)) {
      onOwnershipLost?.(currentSessionId, battleId);
    }
    return {
      executed: false,
      committed: false,
      reason: 'ownership_lost',
      sessionId: currentSessionId,
      battleId,
    };
  }

  let validationResult: EscapeValidationResult | undefined;
  if (validation) {
    validationResult = validateEscapeConfirmation(validation);
    if (!validationResult.allowed) {
      return {
        executed: false,
        committed: false,
        reason: validationResult.reason,
        sessionId: guard.getState().battleSessionId,
        validation: validationResult,
      };
    }
  }

  const attempt = guard.tryAcquire('escape');
  if (!attempt.acquired) {
    return {
      executed: false,
      committed: false,
      reason: attempt.reason,
      sessionId: attempt.sessionId,
      validation: validationResult,
    };
  }

  const sessionId = attempt.sessionId;
  const finalInventory = (
    battleInventory.length > 0 ? battleInventory : character.inventory
  ).filter((i) => !consumedPotionInstanceIds.includes(i.instanceId));

  const updates: Record<string, unknown> = {
    hp: playerHp,
    inventory: finalInventory,
  };

  const payload: EscapePersistencePayload = {
    updates,
    playerHp,
    finalInventory,
  };

  onBeforePersist?.(payload, validationResult);

  let txResult: BattleResolutionTxResult | null = null;
  try {
    if (persistWithLock && battleId) {
      txResult = await persistWithLock({
        battleId,
        expectedRunId,
        outcome: 'escape',
        updates,
        initialGiftInstanceIds,
      });
    } else if (requireOwnership) {
      throw new Error('Battle ownership is required to persist escape resolution.');
    } else {
      await persist(updates, expectedRunId);
    }
  } catch (error) {
    if (isStaleRunError(error)) {
      const marked = guard.markResolved(sessionId);
      if (marked) {
        onStaleRun?.(error, sessionId);
      }
      return {
        executed: true,
        committed: false,
        reason: marked ? 'stale_run' : 'stale_session',
        sessionId,
        validation: validationResult,
        error,
      };
    }

    const released = guard.releaseOnFailure(sessionId);
    if (released) {
      onError?.(error, sessionId);
    }
    return {
      executed: true,
      committed: false,
      reason: released ? 'error' : 'stale_session',
      sessionId,
      validation: validationResult,
      error,
    };
  }

  if (txResult && txResult.status === 'ownership_lost') {
    const marked = guard.markResolved(sessionId);
    if (marked) {
      onOwnershipLost?.(sessionId, battleId);
    }
    return {
      executed: true,
      committed: false,
      reason: marked ? 'ownership_lost' : 'stale_session',
      sessionId,
      battleId,
      validation: validationResult,
    };
  }

  if (txResult && txResult.status === 'already_resolved') {
    if (!guard.markResolved(sessionId)) {
      return {
        executed: true,
        committed: false,
        reason: 'stale_session',
        sessionId,
        battleId,
        validation: validationResult,
      };
    }
    onAlreadyResolved?.(payload, sessionId, {
      confirmedOutcome: txResult.marker.outcome,
      outcomeMatches: txResult.outcomeMatches,
    });
    return {
      executed: true,
      committed: true,
      alreadyResolved: true,
      confirmedOutcome: txResult.marker.outcome,
      outcomeMatches: txResult.outcomeMatches,
      reason: 'already_resolved',
      sessionId,
      battleId,
      validation: validationResult,
    };
  }

  if (!guard.markResolved(sessionId)) {
    return {
      executed: true,
      committed: false,
      reason: 'stale_session',
      sessionId,
      battleId,
      validation: validationResult,
    };
  }

  const effectiveInventory =
    txResult && txResult.status === 'committed' && txResult.effectiveInventory
      ? txResult.effectiveInventory
      : finalInventory;
  const committedPayload: EscapePersistencePayload =
    effectiveInventory !== finalInventory
      ? { ...payload, finalInventory: effectiveInventory }
      : payload;

  let localError: unknown;
  try {
    onCommitted?.(committedPayload, sessionId);
  } catch (err) {
    localError = err;
    onLocalError?.(err, committedPayload, sessionId);
  }

  return {
    executed: true,
    committed: true,
    confirmedOutcome: 'escape',
    outcomeMatches: true,
    sessionId,
    finalInventory: effectiveInventory,
    validation: validationResult,
    ...(localError !== undefined ? { localError } : {}),
  };
}

/**
 * Determines whether the post-answer review panel (highlighted options + explanation)
 * may be shown. Paused/escaping states alone must NEVER reveal answers.
 */
export function shouldShowAnswerReview(params: {
  isQuestionResolved: boolean;
  isEscaping: boolean;
  resolvingOutcome: BattleTerminalOutcome | null;
}): boolean {
  return (
    params.isQuestionResolved &&
    !params.isEscaping &&
    params.resolvingOutcome !== 'escape'
  );
}

export type PostWriteSyncResult =
  | { synced: true; character: Character }
  | {
      synced: false;
      reason: 'already_syncing' | 'missing_document' | 'stale_run' | 'error';
      error?: unknown;
    };

/**
 * Re-reads and applies the authoritative server character document strictly after a
 * battle write has ALREADY been confirmed and local state update failed.
 *
 * - Never writes to Firestore and never recalculates rewards, penalties, or loot.
 * - Never overwrites local state if the server character belongs to a different `runId`.
 * - Prevents concurrent recovery reads via `inFlightRef`.
 */
export async function syncCharacterAfterCommittedWrite(params: {
  fetchCharacterFromServer: () => Promise<Character | null>;
  applyCharacter: (fresh: Character) => void;
  inFlightRef: { current: boolean };
  expectedRunId?: string | null;
}): Promise<PostWriteSyncResult> {
  if (params.inFlightRef.current) {
    return { synced: false, reason: 'already_syncing' };
  }
  params.inFlightRef.current = true;
  try {
    const fresh = await params.fetchCharacterFromServer();
    if (!fresh) {
      return { synced: false, reason: 'missing_document' };
    }
    if (params.expectedRunId !== undefined) {
      const actualRunId = normalizeRunId(fresh.runId);
      const expected = params.expectedRunId === null ? null : normalizeRunId(params.expectedRunId);
      if (!runIdsMatch(expected, actualRunId)) {
        return { synced: false, reason: 'stale_run' };
      }
    }
    params.applyCharacter(fresh);
    return { synced: true, character: fresh };
  } catch (error) {
    return { synced: false, reason: 'error', error };
  } finally {
    params.inFlightRef.current = false;
  }
}
