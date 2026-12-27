import type {
  Character,
  EncounterDoc,
  FoeDoc,
  GameItem,
  InventoryItem,
  PkmAchievementEntry,
} from '@/types/game';
import { createInventoryItemInstance } from './gameStats';
import { resolveExperienceProgression, mergePkmAchievements } from './levelProgression';
import {
  ensureAchievementLogItem,
  generatePkmRewardCode,
  getMissingLevelMilestoneAchievements,
} from './pkm';
import { resolveEncounterDisplay } from './encounterDisplay';

export type BattleTerminalOutcome = 'win' | 'loss' | 'escape';
export type BattleResolutionStatus = 'active' | 'pending' | 'resolved';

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
  releaseOnFailure: (sessionId: number) => boolean;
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
          reason: state.status === 'pending' ? 'already_pending' : 'already_resolved',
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
  reason?: 'already_pending' | 'already_resolved' | 'stale_session' | 'error';
  sessionId: number;
  encounterId: string;
  xpGain: number;
  goldGain: number;
  skillsGained: Record<string, number>;
  lootDrops: string[];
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
  error?: unknown;
}

export interface WinPersistencePayload {
  updates: Record<string, unknown>;
  xpGain: number;
  goldGain: number;
  skillsGained: Record<string, number>;
  lootDrops: string[];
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
}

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
  persist: (updates: Record<string, unknown>) => Promise<void>;
  onBeforePersist?: (payload: WinPersistencePayload) => void;
  onCommitted?: (payload: WinPersistencePayload, sessionId: number) => void;
  onError?: (error: unknown, sessionId: number) => void;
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
    persist,
    onBeforePersist,
    onCommitted,
    onError,
  } = params;

  const encounterId = encounter.id;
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
    };
  }

  const sessionId = attempt.sessionId;

  const xpGain = encounter.winRewardXp || 0;
  const goldGain = encounter.winRewardGold || 0;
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

  const lootDrops = encounter.winRewardItems
    ? encounter.winRewardItems.map((id) => gameItems[id]?.name || 'Unknown Item')
    : [];

  let newlyEarnedPkmReward: WinPkmReward | null = null;
  let encounterAchievementEntry: PkmAchievementEntry | null = null;
  const pkmActivityId = encounter.pkmActivityId?.trim();
  if (character.pkmStudentId && pkmActivityId) {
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

  const rewardInstances = (encounter.winRewardItems || []).map((itemId) =>
    createInventoryItemInstance(itemId, gameItems[itemId])
  );
  const baseInventory = [...finalInventory, ...rewardInstances];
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

  if (encounterAchievementEntry) {
    updates[`pkmAchievements.${encounterAchievementEntry.activityId}`] =
      encounterAchievementEntry;
  }

  for (const [actId, entry] of Object.entries(missingLevelMilestones)) {
    updates[`pkmAchievements.${actId}`] = entry;
  }

  if (encounter.winRewardStoryFlag) {
    updates.pendingProgressionFlags = buildArrayUnion(encounter.winRewardStoryFlag);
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
  };

  onBeforePersist?.(payload);

  try {
    await persist(updates);
    if (!guard.markResolved(sessionId)) {
      return {
        executed: true,
        committed: false,
        reason: 'stale_session',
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
      };
    }

    onCommitted?.(payload, sessionId);
    return {
      executed: true,
      committed: true,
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
    };
  } catch (error) {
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
      error,
    };
  }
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
    storyFlags: prev.storyFlags,
    pendingProgressionFlags: storyFlag
      ? [...new Set([...(prev.pendingProgressionFlags || []), storyFlag])]
      : prev.pendingProgressionFlags,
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
  reason?: 'already_pending' | 'already_resolved' | 'stale_session' | 'error';
  sessionId: number;
  goldLoss: number;
  error?: unknown;
}

export interface RunLossResolutionParams {
  guard: BattleResolutionGuard;
  character: Character;
  battleInventory: InventoryItem[];
  consumedPotionInstanceIds: string[];
  restoredHp: number;
  reason: string;
  buildIncrement: (value: number) => unknown;
  persist: (updates: Record<string, unknown>) => Promise<void>;
  onBeforePersist?: (payload: LossPersistencePayload) => void;
  onCommitted?: (payload: LossPersistencePayload, sessionId: number) => void;
  onError?: (error: unknown, sessionId: number) => void;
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
    persist,
    onBeforePersist,
    onCommitted,
    onError,
  } = params;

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

  try {
    await persist(updates);
    if (!guard.markResolved(sessionId)) {
      return {
        executed: true,
        committed: false,
        reason: 'stale_session',
        sessionId,
        goldLoss,
      };
    }

    onCommitted?.(payload, sessionId);
    return {
      executed: true,
      committed: true,
      sessionId,
      goldLoss,
    };
  } catch (error) {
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
}

export interface EscapePersistencePayload {
  updates: Record<string, unknown>;
  playerHp: number;
  finalInventory: InventoryItem[];
}

export interface EscapeResolutionResult {
  executed: boolean;
  committed: boolean;
  reason?: 'already_pending' | 'already_resolved' | 'stale_session' | 'error';
  sessionId: number;
  error?: unknown;
}

export interface RunEscapeResolutionParams {
  guard: BattleResolutionGuard;
  character: Character;
  battleInventory: InventoryItem[];
  consumedPotionInstanceIds: string[];
  playerHp: number;
  persist: (updates: Record<string, unknown>) => Promise<void>;
  onBeforePersist?: (payload: EscapePersistencePayload) => void;
  onCommitted?: (payload: EscapePersistencePayload, sessionId: number) => void;
  onError?: (error: unknown, sessionId: number) => void;
}

/**
 * Resolves and persists a battle escape at most once for the current battle session.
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
    persist,
    onBeforePersist,
    onCommitted,
    onError,
  } = params;

  const attempt = guard.tryAcquire('escape');
  if (!attempt.acquired) {
    return {
      executed: false,
      committed: false,
      reason: attempt.reason,
      sessionId: attempt.sessionId,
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

  onBeforePersist?.(payload);

  try {
    await persist(updates);
    if (!guard.markResolved(sessionId)) {
      return {
        executed: true,
        committed: false,
        reason: 'stale_session',
        sessionId,
      };
    }

    onCommitted?.(payload, sessionId);
    return {
      executed: true,
      committed: true,
      sessionId,
    };
  } catch (error) {
    const released = guard.releaseOnFailure(sessionId);
    if (released) {
      onError?.(error, sessionId);
    }
    return {
      executed: true,
      committed: false,
      reason: released ? 'error' : 'stale_session',
      sessionId,
      error,
    };
  }
}
