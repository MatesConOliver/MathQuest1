import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type {
  Character,
  EncounterDoc,
  FoeDoc,
  GameItem,
  GameLocation,
  InventoryItem,
} from '../../types/game';
import {
  applyWinToCharacterState,
  createBattleResolutionGuard,
  type EscapeConfirmContext,
  matchesEscapeConfirmContext,
  type PendingTerminalResolution,
  retryPendingResolution,
  runTerminalEscapeResolution,
  runTerminalLossResolution,
  runTerminalWinResolution,
  syncCharacterAfterCommittedWrite,
  validateEscapeConfirmation,
} from '../battleResolution';
import {
  createQuestionTimerState,
  resolveClockSpeedMultiplier,
  resolveQuestionAction,
  resumeQuestionTimer,
  syncQuestionTimer,
} from '../combatTimer';
import { applyCombatDurabilityWear } from '../gameStats';
import {
  applyFinalizedProgressionToCharacter,
  applyPendingFlagToCharacter,
  getLocationsUnlockedByPendingFlag,
  getNextPendingProgressionFlag,
  isLocationPendingUnlock,
  processNextPendingMapProgression,
} from '../progression';
import { getUnlockStatus } from '../unlock';

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const CATALOG: Record<string, GameItem> = {
  wooden_sword: {
    id: 'wooden_sword',
    name: 'Wooden Sword',
    description: 'Practice blade.',
    type: 'weapon',
    slot: 'mainHand',
    price: 15,
    maxDurability: 15,
    stats: { d: 2 },
  },
  heal_potion: {
    id: 'heal_potion',
    name: 'Minor Potion',
    description: 'Restores 25 HP.',
    type: 'potion',
    price: 10,
    stats: { heal: { flat: 25 } },
  },
  library_charm: {
    id: 'library_charm',
    name: 'Library Charm',
    description: 'Dropped on victory.',
    type: 'misc',
    price: 40,
    stats: {},
  },
};

const LIBRARIAN_ECHO_FOE: FoeDoc = {
  id: 'foe_librarian_echo',
  name: 'The Librarian Echo',
  maxHp: 25,
  attackDamage: 8,
};

const LIBRARIAN_ECHO_ENCOUNTER: EncounterDoc & { id: string } = {
  id: 'enc_librarian_echo',
  title: 'The Librarian Echo',
  foeId: 'foe_librarian_echo',
  locationId: 'loc_library',
  subAreaId: 'sub_archive',
  questionTag: 'algebra',
  questionTags: ['algebra'],
  winRewardXp: 12,
  winRewardGold: 12,
  winRewardSkills: { algebra: 3, functions: 5, geometry: 2 },
  winRewardStoryFlag: 'library_exit',
};

const LOCATIONS: GameLocation[] = [
  {
    id: 'loc_library',
    name: 'Grand Library',
    description: 'Starting archive.',
    order: 1,
    x: 20,
    y: 50,
    unlockRequirements: { storyFlags: [], skills: {} },
  } as GameLocation,
  {
    id: 'loc_polynomial_ridge',
    name: 'Polynomial Ridge',
    description: 'Unlocked after library_exit.',
    order: 2,
    x: 50,
    y: 45,
    unlockRequirements: { storyFlags: ['library_exit'], skills: {} },
  } as GameLocation,
  {
    id: 'loc_fibonacci_forest',
    name: 'Fibonacci Forest',
    description: 'Unlocked after library_exit and algebra 10.',
    order: 3,
    x: 78,
    y: 38,
    unlockRequirements: { storyFlags: ['library_exit'], skills: { algebra: 10 } },
  } as GameLocation,
];

function makeSkills(overrides?: Partial<Character['skills']>): Character['skills'] {
  return {
    algebra: 2,
    functions: 0,
    geometry: 0,
    probabilityAndStatistics: 0,
    calculus: 0,
    ...overrides,
  };
}

function makeCharacter(overrides?: Partial<Character>): Character {
  return {
    ownerUid: 'syn-f13a-owner',
    name: 'Tester Owl',
    level: 3,
    xp: 20,
    hp: 45,
    maxHp: 60,
    gold: 100,
    unspentPoints: 0,
    stats: { a: 0, b: 0, c: 0, d: 1 },
    skills: makeSkills(),
    equipment: { mainHand: 'eq-sword-1', offHand: null, armor: null, head: null },
    inventory: [
      {
        instanceId: 'eq-sword-1',
        itemId: 'wooden_sword',
        durability: 15,
        maxDurability: 15,
        obtainedAt: 1000,
      },
      { instanceId: 'pot-1', itemId: 'heal_potion', obtainedAt: 1000 },
    ],
    storyFlags: [],
    pendingProgressionFlags: [],
    completedStoryEvents: [],
    unlockedContinents: [],
    encounterWins: {},
    ...overrides,
  };
}

function makeRunningTimer(
  instanceId: number,
  durationSeconds: number,
  startWallMs = 0,
  speedMultiplier = 1
) {
  const created = createQuestionTimerState(instanceId, durationSeconds, speedMultiplier);
  return resumeQuestionTimer(created, startWallMs, speedMultiplier);
}

/** Applies Firestore-like mock updates (handles numeric increment sentinels and arrayUnion sentinels). */
function applyMockUpdates(base: Character, updates: Record<string, unknown>): Character {
  const next: Character = {
    ...base,
    stats: { ...base.stats },
    skills: { ...(base.skills || {}) },
    inventory: base.inventory.map((item) => ({ ...item })),
    storyFlags: [...(base.storyFlags || [])],
    pendingProgressionFlags: [...(base.pendingProgressionFlags || [])],
    completedStoryEvents: [...(base.completedStoryEvents || [])],
    encounterWins: { ...(base.encounterWins || {}) },
  };

  for (const [key, value] of Object.entries(updates)) {
    if (value && typeof value === 'object' && '__inc' in (value as Record<string, unknown>)) {
      const delta = Number((value as { __inc: number }).__inc);
      const parts = key.split('.');
      if (parts.length === 1) {
        const current = Number((next as unknown as Record<string, unknown>)[parts[0]] || 0);
        (next as unknown as Record<string, unknown>)[parts[0]] = current + delta;
      } else if (parts[0] === 'skills') {
        const skillKey = parts[1] as keyof Character['skills'];
        next.skills[skillKey] = Number(next.skills[skillKey] || 0) + delta;
      } else if (parts[0] === 'encounterWins') {
        next.encounterWins![parts[1]] = Number(next.encounterWins![parts[1]] || 0) + delta;
      }
      continue;
    }
    if (value && typeof value === 'object' && '__union' in (value as Record<string, unknown>)) {
      const item = String((value as { __union: string }).__union);
      if (key === 'pendingProgressionFlags') {
        next.pendingProgressionFlags = [...new Set([...(next.pendingProgressionFlags || []), item])];
      } else if (key === 'storyFlags') {
        next.storyFlags = [...new Set([...(next.storyFlags || []), item])];
      } else if (key === 'completedStoryEvents') {
        next.completedStoryEvents = [...new Set([...(next.completedStoryEvents || []), item])];
      }
      continue;
    }
    (next as unknown as Record<string, unknown>)[key] = value;
  }

  return next;
}

const buildInc = (n: number) => ({ __inc: n });
const buildUnion = (v: string) => ({ __union: v });

interface TestCase {
  id: string;
  name: string;
  fn: () => void | Promise<void>;
}

const tests: TestCase[] = [];
function test(id: string, name: string, fn: () => void | Promise<void>) {
  tests.push({ id, name, fn });
}

const repoRoot = path.resolve(__dirname, '../../..');
const useBattleSrc = fs.readFileSync(path.join(repoRoot, 'src/app/play/hooks/useBattle.ts'), 'utf8');
const mapPageSrc = fs.readFileSync(path.join(repoRoot, 'src/app/map/page.tsx'), 'utf8');
const battleScreenSrc = fs.readFileSync(
  path.join(repoRoot, 'src/app/play/components/BattleScreen.tsx'),
  'utf8'
);
const playClientSrc = fs.readFileSync(path.join(repoRoot, 'src/app/play/PlayClient.tsx'), 'utf8');
const saveRecoverySrc = fs.readFileSync(
  path.join(repoRoot, 'src/app/play/components/SaveRecoveryScreen.tsx'),
  'utf8'
);
const firebaseSrc = fs.readFileSync(path.join(repoRoot, 'src/lib/firebase.ts'), 'utf8');

// ============================================================================
// D.1 — VICTORY-ONLY UNLOCKS & PROGRESSION INTEGRITY (1..24)
// ============================================================================

test('A01', 'Defeat against The Librarian Echo leaves storyFlags and pendingProgressionFlags empty', async () => {
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();
  let serverDoc = makeCharacter();

  const res = await runTerminalLossResolution({
    guard,
    character: serverDoc,
    battleInventory: serverDoc.inventory,
    consumedPotionInstanceIds: [],
    restoredHp: serverDoc.maxHp,
    reason: 'Defeated by The Librarian Echo',
    buildIncrement: buildInc,
    preservePendingOnFailure: true,
    persist: async (updates) => {
      serverDoc = applyMockUpdates(serverDoc, updates);
    },
  });

  assert.equal(res.committed, true);
  assert.deepEqual(serverDoc.storyFlags, []);
  assert.deepEqual(serverDoc.pendingProgressionFlags, []);
  assert.equal(serverDoc.encounterWins?.enc_librarian_echo ?? 0, 0);
  assert.equal(serverDoc.xp, 20);
  assert.equal(serverDoc.gold, 80); // 20% loss penalty preserved
  assert.equal(getUnlockStatus(LOCATIONS[1], serverDoc).locked, true);
  assert.equal(getUnlockStatus(LOCATIONS[2], serverDoc).locked, true);
});

test('A02', 'Escape from The Librarian Echo grants zero progression flags and keeps Polynomial Ridge locked', async () => {
  const guard = createBattleResolutionGuard();
  const sessionId = guard.startNewBattle();
  const timer = makeRunningTimer(1, 30, 0, 1);
  let serverDoc = makeCharacter();

  const res = await runTerminalEscapeResolution({
    guard,
    character: serverDoc,
    battleInventory: serverDoc.inventory,
    consumedPotionInstanceIds: [],
    playerHp: 22,
    validation: {
      guard,
      confirmContext: { sessionId, questionInstanceId: 1, confirmId: 1 },
      activeConfirmContext: { sessionId, questionInstanceId: 1, confirmId: 1 },
      timerState: timer,
      nowMs: 5000,
      playerHp: 22,
      mode: 'battle',
      isBattleOver: false,
    },
    persist: async (updates) => {
      serverDoc = applyMockUpdates(serverDoc, updates);
    },
  });

  assert.equal(res.committed, true);
  assert.equal(serverDoc.hp, 22);
  assert.deepEqual(serverDoc.storyFlags, []);
  assert.deepEqual(serverDoc.pendingProgressionFlags, []);
  assert.equal(getNextPendingProgressionFlag(serverDoc), null);
  assert.equal(getUnlockStatus(LOCATIONS[1], serverDoc).locked, true);
});

test('A03', 'Victory against The Librarian Echo persists winRewardStoryFlag and unlocks Polynomial Ridge via map progression', async () => {
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();
  let serverDoc = makeCharacter();

  const res = await runTerminalWinResolution({
    guard,
    character: serverDoc,
    encounter: LIBRARIAN_ECHO_ENCOUNTER,
    primaryFoe: LIBRARIAN_ECHO_FOE,
    gameItems: CATALOG,
    battleInventory: serverDoc.inventory,
    consumedPotionInstanceIds: [],
    playerHp: 30,
    buildIncrement: buildInc,
    buildArrayUnion: buildUnion,
    persist: async (updates) => {
      serverDoc = applyMockUpdates(serverDoc, updates);
    },
  });

  assert.equal(res.committed, true);
  // Starting at lv3 xp=20 + 12 win XP = 32 -> levels up to lv4 with 14 XP remaining
  assert.equal(serverDoc.level, 4);
  assert.equal(serverDoc.xp, 14);
  assert.equal(serverDoc.gold, 112);
  assert.equal(serverDoc.skills.algebra, 5);
  assert.equal(serverDoc.skills.functions, 5);
  assert.equal(serverDoc.skills.geometry, 2);
  assert.equal(serverDoc.encounterWins?.enc_librarian_echo, 1);
  assert.deepEqual(serverDoc.pendingProgressionFlags, ['library_exit']);

  const mapStep = await processNextPendingMapProgression({
    character: serverDoc,
    locations: LOCATIONS,
    persistStoryFlag: async (flag) => {
      serverDoc = applyPendingFlagToCharacter(serverDoc, flag)!;
    },
    fetchStoryForFlag: async () => null,
    finalizeFlag: async (flag, storyId) => {
      serverDoc = applyFinalizedProgressionToCharacter(serverDoc, flag, storyId)!;
    },
  });

  assert.equal(mapStep.processed, true);
  assert.equal(mapStep.flag, 'library_exit');
  // Both locations transition from story-locked to story-unlocked, while skill gating still locks Fibonacci Forest.
  assert.deepEqual(mapStep.unlockedLocationIds, ['loc_polynomial_ridge', 'loc_fibonacci_forest']);
  assert.deepEqual(serverDoc.storyFlags, ['library_exit']);
  assert.deepEqual(serverDoc.pendingProgressionFlags, []);
  assert.equal(getUnlockStatus(LOCATIONS[1], serverDoc).locked, false);
  // Fibonacci Forest still requires algebra >= 10 (character now has 5).
  const fibStatus = getUnlockStatus(LOCATIONS[2], serverDoc);
  assert.equal(fibStatus.locked, true);
  if (fibStatus.locked) assert.equal(fibStatus.reason, 'skills');
});

test('A04', 'Defeat after victory does not revoke library_exit or Polynomial Ridge unlock', async () => {
  let serverDoc = makeCharacter({
    storyFlags: ['library_exit'],
    encounterWins: { enc_librarian_echo: 1 },
  });
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();

  const res = await runTerminalLossResolution({
    guard,
    character: serverDoc,
    battleInventory: serverDoc.inventory,
    consumedPotionInstanceIds: [],
    restoredHp: serverDoc.maxHp,
    reason: 'Lost rematch',
    buildIncrement: buildInc,
    preservePendingOnFailure: true,
    persist: async (updates) => {
      serverDoc = applyMockUpdates(serverDoc, updates);
    },
  });

  assert.equal(res.committed, true);
  assert.deepEqual(serverDoc.storyFlags, ['library_exit']);
  assert.equal(serverDoc.encounterWins?.enc_librarian_echo, 1);
  assert.equal(getUnlockStatus(LOCATIONS[1], serverDoc).locked, false);
});

test('A05', 'Failed win save keeps pendingProgressionFlags empty until retry succeeds', async () => {
  let serverDoc = makeCharacter();
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();
  let pending: PendingTerminalResolution | null = null;

  const failRes = await runTerminalWinResolution({
    guard,
    character: serverDoc,
    encounter: LIBRARIAN_ECHO_ENCOUNTER,
    primaryFoe: LIBRARIAN_ECHO_FOE,
    gameItems: CATALOG,
    battleInventory: serverDoc.inventory,
    consumedPotionInstanceIds: [],
    playerHp: 30,
    buildIncrement: buildInc,
    buildArrayUnion: buildUnion,
    preservePendingOnFailure: true,
    persist: async () => {
      throw new Error('offline');
    },
    onSaveFailed: (_err, p) => {
      pending = p;
    },
  });

  assert.equal(failRes.committed, false);
  assert.ok(pending);
  assert.deepEqual(serverDoc.pendingProgressionFlags, []);
  assert.equal(getNextPendingProgressionFlag(serverDoc), null);
});

test('A06', 'Retried win save that commits grants library_exit and unlocks Polynomial Ridge', async () => {
  let serverDoc = makeCharacter();
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();
  let pending: PendingTerminalResolution | null = null;

  await runTerminalWinResolution({
    guard,
    character: serverDoc,
    encounter: LIBRARIAN_ECHO_ENCOUNTER,
    primaryFoe: LIBRARIAN_ECHO_FOE,
    gameItems: CATALOG,
    battleInventory: serverDoc.inventory,
    consumedPotionInstanceIds: [],
    playerHp: 30,
    buildIncrement: buildInc,
    buildArrayUnion: buildUnion,
    preservePendingOnFailure: true,
    persist: async () => {
      throw new Error('temporary network failure');
    },
    onSaveFailed: (_err, p) => {
      pending = p;
    },
  });

  assert.ok(pending);
  const retryRes = await retryPendingResolution({
    pending: pending!,
    guard,
    persist: async (updates) => {
      serverDoc = applyMockUpdates(serverDoc, updates);
    },
  });

  assert.equal(retryRes.committed, true);
  assert.deepEqual(serverDoc.pendingProgressionFlags, ['library_exit']);
  const storyUnlocked = getLocationsUnlockedByPendingFlag(LOCATIONS, serverDoc, 'library_exit');
  assert.deepEqual(
    storyUnlocked.map((l) => l.id),
    ['loc_polynomial_ridge', 'loc_fibonacci_forest']
  );
  // Full unlock status after applying library_exit: Polynomial Ridge open, Fibonacci Forest still skill-locked
  const withFlag = applyPendingFlagToCharacter(serverDoc, 'library_exit')!;
  assert.equal(getUnlockStatus(LOCATIONS[1], withFlag).locked, false);
  const fibAfterRetry = getUnlockStatus(LOCATIONS[2], withFlag);
  assert.equal(fibAfterRetry.locked, true);
  if (fibAfterRetry.locked) assert.equal(fibAfterRetry.reason, 'skills');
});

test('A07', 'Retried loss save that commits never adds winRewardStoryFlag or encounterWins', async () => {
  let serverDoc = makeCharacter();
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();
  let pending: PendingTerminalResolution | null = null;

  await runTerminalLossResolution({
    guard,
    character: serverDoc,
    battleInventory: serverDoc.inventory,
    consumedPotionInstanceIds: [],
    restoredHp: serverDoc.maxHp,
    reason: 'Defeated',
    buildIncrement: buildInc,
    preservePendingOnFailure: true,
    persist: async () => {
      throw new Error('offline');
    },
    onSaveFailed: (_err, p) => {
      pending = p;
    },
  });

  const retryRes = await retryPendingResolution({
    pending: pending!,
    guard,
    persist: async (updates) => {
      serverDoc = applyMockUpdates(serverDoc, updates);
    },
  });

  assert.equal(retryRes.committed, true);
  assert.deepEqual(serverDoc.pendingProgressionFlags, []);
  assert.deepEqual(serverDoc.storyFlags, []);
  assert.equal(serverDoc.encounterWins?.enc_librarian_echo ?? 0, 0);
});

test('A08', 'Defeat via lethal question timeout grants no story flag', async () => {
  let serverDoc = makeCharacter();
  const timer = makeRunningTimer(4, 30, 0, 1);
  const action = resolveQuestionAction(timer, -1, 30000);
  assert.equal(action.accepted, true);
  assert.equal(action.effectiveChoiceIndex, -1);
  const playerHpAfterHit = Math.max(0, 8 - LIBRARIAN_ECHO_FOE.attackDamage);
  assert.equal(playerHpAfterHit, 0);

  const guard = createBattleResolutionGuard();
  guard.startNewBattle();
  await runTerminalLossResolution({
    guard,
    character: serverDoc,
    battleInventory: serverDoc.inventory,
    consumedPotionInstanceIds: [],
    restoredHp: serverDoc.maxHp,
    reason: 'Time ran out!',
    buildIncrement: buildInc,
    persist: async (updates) => {
      serverDoc = applyMockUpdates(serverDoc, updates);
    },
  });

  assert.deepEqual(serverDoc.pendingProgressionFlags, []);
  assert.deepEqual(serverDoc.storyFlags, []);
});

test('A09', 'Defeat via failed special trial grants no story flag', async () => {
  let serverDoc = makeCharacter();
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();
  await runTerminalLossResolution({
    guard,
    character: serverDoc,
    battleInventory: serverDoc.inventory,
    consumedPotionInstanceIds: [],
    restoredHp: serverDoc.maxHp,
    reason: 'You were defeated by the special trial!',
    buildIncrement: buildInc,
    persist: async (updates) => {
      serverDoc = applyMockUpdates(serverDoc, updates);
    },
  });

  assert.deepEqual(serverDoc.pendingProgressionFlags, []);
  assert.deepEqual(serverDoc.storyFlags, []);
});

test('A10', 'Stale sessionStorage.pendingStoryFlag is completely ignored by getNextPendingProgressionFlag', () => {
  const char = makeCharacter({ pendingProgressionFlags: [], storyFlags: [] });
  assert.equal(getNextPendingProgressionFlag(char), null);
  assert.equal(getNextPendingProgressionFlag(null), null);
  assert.equal(getNextPendingProgressionFlag(makeCharacter({ pendingProgressionFlags: ['   '] })), null);
});

test('A11', 'Map progression pipeline processes zero flags when pendingProgressionFlags is empty', async () => {
  const char = makeCharacter({ pendingProgressionFlags: [], storyFlags: [] });
  let persisted = 0;
  let fetched = 0;
  let finalized = 0;

  const result = await processNextPendingMapProgression({
    character: char,
    locations: LOCATIONS,
    persistStoryFlag: async () => {
      persisted += 1;
    },
    fetchStoryForFlag: async () => {
      fetched += 1;
      return null;
    },
    finalizeFlag: async () => {
      finalized += 1;
    },
  });

  assert.equal(result.processed, false);
  assert.equal(result.flag, null);
  assert.deepEqual(result.unlockedLocationIds, []);
  assert.equal(persisted, 0);
  assert.equal(fetched, 0);
  assert.equal(finalized, 0);
});

test('A12', 'Fibonacci Forest unlocks only when both library_exit AND algebra >= 10 are satisfied', () => {
  const withFlagOnly = makeCharacter({
    storyFlags: ['library_exit'],
    skills: makeSkills({ algebra: 5, functions: 5, geometry: 2 }),
  });
  const withSkillOnly = makeCharacter({
    storyFlags: [],
    skills: makeSkills({ algebra: 10, functions: 5, geometry: 2 }),
  });
  const withBoth = makeCharacter({
    storyFlags: ['library_exit'],
    skills: makeSkills({ algebra: 10, functions: 5, geometry: 2 }),
  });

  const flagOnlyStatus = getUnlockStatus(LOCATIONS[2], withFlagOnly);
  assert.equal(flagOnlyStatus.locked, true);
  if (flagOnlyStatus.locked) assert.equal(flagOnlyStatus.reason, 'skills');
  const skillOnlyStatus = getUnlockStatus(LOCATIONS[2], withSkillOnly);
  assert.equal(skillOnlyStatus.locked, true);
  if (skillOnlyStatus.locked) assert.equal(skillOnlyStatus.reason, 'story');
  assert.equal(getUnlockStatus(LOCATIONS[2], withBoth).locked, false);

  const unlockedByFlag = getLocationsUnlockedByPendingFlag(LOCATIONS, withFlagOnly, 'library_exit');
  assert.deepEqual(
    unlockedByFlag.map((l) => l.id),
    ['loc_polynomial_ridge', 'loc_fibonacci_forest']
  );
  const unlockedWithAlgebra10 = getLocationsUnlockedByPendingFlag(LOCATIONS, withBoth, 'library_exit');
  assert.deepEqual(
    unlockedWithAlgebra10.map((l) => l.id),
    ['loc_polynomial_ridge', 'loc_fibonacci_forest']
  );
});

test('A13', 'Multiple queued pendingProgressionFlags are processed one at a time in FIFO order without dropping later flags', async () => {
  let serverDoc = makeCharacter({
    pendingProgressionFlags: ['library_exit', 'ridge_summit'],
    storyFlags: ['intro_done'],
    completedStoryEvents: ['story_intro'],
  });

  const first = await processNextPendingMapProgression({
    character: serverDoc,
    locations: LOCATIONS,
    persistStoryFlag: async (flag) => {
      serverDoc = applyPendingFlagToCharacter(serverDoc, flag)!;
    },
    fetchStoryForFlag: async () => ({ id: 'story_library_exit', scenes: [{ id: 'scene_1', text: 'Escape!' }] }),
    finalizeFlag: async (flag, storyId) => {
      serverDoc = applyFinalizedProgressionToCharacter(serverDoc, flag, storyId)!;
    },
    onStoryReady: (story, flag) => {
      serverDoc = applyFinalizedProgressionToCharacter(serverDoc, flag, story.id)!;
    },
  });

  assert.equal(first.flag, 'library_exit');
  assert.equal(first.storyTriggered, true);
  assert.deepEqual(serverDoc.storyFlags, ['intro_done', 'library_exit']);
  assert.deepEqual(serverDoc.pendingProgressionFlags, ['ridge_summit']);
  assert.deepEqual(serverDoc.completedStoryEvents, ['story_intro', 'story_library_exit']);
  assert.equal(getNextPendingProgressionFlag(serverDoc), 'ridge_summit');
});

test('A14', 'Losing a battle while a legitimate prior win flag is still pending preserves that pending flag', async () => {
  let serverDoc = makeCharacter({
    pendingProgressionFlags: ['library_exit'],
  });
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();

  await runTerminalLossResolution({
    guard,
    character: serverDoc,
    battleInventory: serverDoc.inventory,
    consumedPotionInstanceIds: [],
    restoredHp: serverDoc.maxHp,
    reason: 'Lost another encounter',
    buildIncrement: buildInc,
    persist: async (updates) => {
      serverDoc = applyMockUpdates(serverDoc, updates);
    },
  });

  assert.deepEqual(serverDoc.pendingProgressionFlags, ['library_exit']);
});

test('A15', 'Repeated victories against a story-flag encounter increment encounterWins without duplicating storyFlags', async () => {
  let serverDoc = makeCharacter({
    storyFlags: ['library_exit'],
    encounterWins: { enc_librarian_echo: 1 },
  });
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();

  await runTerminalWinResolution({
    guard,
    character: serverDoc,
    encounter: LIBRARIAN_ECHO_ENCOUNTER,
    primaryFoe: LIBRARIAN_ECHO_FOE,
    gameItems: CATALOG,
    battleInventory: serverDoc.inventory,
    consumedPotionInstanceIds: [],
    playerHp: 40,
    buildIncrement: buildInc,
    buildArrayUnion: buildUnion,
    persist: async (updates) => {
      serverDoc = applyMockUpdates(serverDoc, updates);
    },
  });

  assert.equal(serverDoc.encounterWins?.enc_librarian_echo, 2);
  // F1.3-B-R4 (R2): repeat victories must NOT redundantly re-queue an already-resolved flag.
  assert.deepEqual(serverDoc.pendingProgressionFlags, []);
  serverDoc = applyPendingFlagToCharacter(serverDoc, 'library_exit')!;
  assert.deepEqual(serverDoc.storyFlags, ['library_exit']);
});

test('A16', 'isLocationPendingUnlock keeps Polynomial Ridge hidden only while library_exit is still pending', () => {
  const pendingChar = makeCharacter({
    storyFlags: ['library_exit'],
    pendingProgressionFlags: ['library_exit'],
  });
  const finalizedChar = makeCharacter({
    storyFlags: ['library_exit'],
    pendingProgressionFlags: [],
  });
  const defeatedChar = makeCharacter({
    storyFlags: [],
    pendingProgressionFlags: [],
  });

  assert.equal(isLocationPendingUnlock(LOCATIONS[1], pendingChar), true);
  assert.equal(isLocationPendingUnlock(LOCATIONS[1], finalizedChar), false);
  assert.equal(isLocationPendingUnlock(LOCATIONS[1], defeatedChar), false);
});

test('A17', 'applyWinToCharacterState only adds storyFlag when called with a valid non-empty flag', () => {
  const base = makeCharacter({ storyFlags: [], pendingProgressionFlags: [] });
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();
  let captured: Character | null = null;

  return runTerminalWinResolution({
    guard,
    character: base,
    encounter: { ...LIBRARIAN_ECHO_ENCOUNTER, winRewardStoryFlag: undefined },
    primaryFoe: LIBRARIAN_ECHO_FOE,
    gameItems: CATALOG,
    battleInventory: base.inventory,
    consumedPotionInstanceIds: [],
    playerHp: 35,
    buildIncrement: buildInc,
    buildArrayUnion: buildUnion,
    persist: async () => {},
    onCommitted: (payload) => {
      captured = applyWinToCharacterState(base, LIBRARIAN_ECHO_ENCOUNTER.id!, undefined, payload);
    },
  }).then(() => {
    assert.ok(captured);
    assert.deepEqual(captured!.pendingProgressionFlags, []);
    assert.deepEqual(captured!.storyFlags, []);
    assert.equal(captured!.encounterWins?.enc_librarian_echo, 1);
  });
});

test('A18', 'Story flag finalization preserves all unrelated flags and completed story events', () => {
  const base = makeCharacter({
    pendingProgressionFlags: ['flag_a', 'flag_b'],
    storyFlags: ['existing_flag'],
    completedStoryEvents: ['evt_1'],
  });
  const after = applyFinalizedProgressionToCharacter(base, 'flag_a', 'evt_2')!;
  assert.deepEqual(after.pendingProgressionFlags, ['flag_b']);
  assert.deepEqual(after.storyFlags, ['existing_flag']);
  assert.deepEqual(after.completedStoryEvents, ['evt_1', 'evt_2']);
});

test('A19', 'useBattle.ts handleReturnToMap NEVER writes sessionStorage.pendingStoryFlag', () => {
  assert.equal(useBattleSrc.includes('sessionStorage.setItem("pendingStoryFlag"'), false);
  assert.equal(useBattleSrc.includes("sessionStorage.setItem('pendingStoryFlag'"), false);
  const handleReturnBlock = useBattleSrc.match(/const handleReturnToMap = useCallback\([\s\S]*?\}, \[[\s\S]*?\]\);/);
  assert.ok(handleReturnBlock, 'handleReturnToMap callback must exist');
  assert.equal(handleReturnBlock![0].includes('pendingStoryFlag'), false);
  assert.equal(handleReturnBlock![0].includes('winRewardStoryFlag'), false);
});

test('A20', 'map/page.tsx NEVER reads sessionStorage.pendingStoryFlag as progression fallback and clears stale values on mount', () => {
  assert.equal(mapPageSrc.includes("|| sessionStorage.getItem('pendingStoryFlag')"), false);
  assert.equal(mapPageSrc.includes('|| sessionStorage.getItem("pendingStoryFlag")'), false);
  assert.equal(mapPageSrc.includes('sessionStorage.setItem("pendingStoryFlag"'), false);
  assert.ok(mapPageSrc.includes('sessionStorage.removeItem("pendingStoryFlag")'));
  assert.ok(mapPageSrc.includes('getNextPendingProgressionFlag(character)'));
});

test('A21', 'Teacher access code redemption (handleCodeSubmit) in map/page.tsx delegates strictly to redeemAccessCode without granting storyFlags or pendingProgressionFlags', () => {
  assert.ok(mapPageSrc.includes('const handleCodeSubmit = async'));
  assert.ok(mapPageSrc.includes("callApi<RedeemAccessCodeResponse>('redeemAccessCode'"));
  assert.equal(mapPageSrc.includes('pendingProgressionFlags: arrayUnion(matchedStoryFlag)'), false);
  assert.equal(mapPageSrc.includes('storyFlags: arrayUnion(matchedStoryFlag)'), false);
  assert.equal(mapPageSrc.includes('matchedStoryFlag = cleanCode'), false);
  assert.equal(mapPageSrc.includes('getDocs(collection(db, "encounters"))'), false);
  assert.equal(mapPageSrc.includes('getDocs(collection(db, "stories"))'), false);
  assert.equal(mapPageSrc.includes('getDocs(collection(db, "subAreas"))'), false);
});

test('A22', 'Win on an encounter with no story flag leaves existing storyFlags intact', async () => {
  let serverDoc = makeCharacter({ storyFlags: ['prior_flag'] });
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();
  await runTerminalWinResolution({
    guard,
    character: serverDoc,
    encounter: { ...LIBRARIAN_ECHO_ENCOUNTER, id: 'enc_plain', winRewardStoryFlag: '' },
    primaryFoe: LIBRARIAN_ECHO_FOE,
    gameItems: CATALOG,
    battleInventory: serverDoc.inventory,
    consumedPotionInstanceIds: [],
    playerHp: 35,
    buildIncrement: buildInc,
    buildArrayUnion: buildUnion,
    persist: async (updates) => {
      serverDoc = applyMockUpdates(serverDoc, updates);
    },
  });

  assert.deepEqual(serverDoc.storyFlags, ['prior_flag']);
  assert.deepEqual(serverDoc.pendingProgressionFlags, []);
  assert.equal(serverDoc.encounterWins?.enc_plain, 1);
});

test('A23', 'Map unlock animation triggers story persistence even when no story cutscene exists', async () => {
  let serverDoc = makeCharacter({ pendingProgressionFlags: ['library_exit'] });
  const events: string[] = [];

  await processNextPendingMapProgression({
    character: serverDoc,
    locations: LOCATIONS,
    onUnlockAnimation: async (locs) => {
      events.push(`anim:${locs.map((l) => l.id).join(',')}`);
    },
    persistStoryFlag: async (flag) => {
      events.push(`persist:${flag}`);
      serverDoc = applyPendingFlagToCharacter(serverDoc, flag)!;
    },
    fetchStoryForFlag: async () => null,
    finalizeFlag: async (flag) => {
      events.push(`finalize:${flag}`);
      serverDoc = applyFinalizedProgressionToCharacter(serverDoc, flag)!;
    },
  });

  assert.deepEqual(events, [
    'anim:loc_polynomial_ridge,loc_fibonacci_forest',
    'persist:library_exit',
    'finalize:library_exit',
  ]);
});

test('A24', 'Victory against The Librarian Echo followed by losing the next fight keeps Polynomial Ridge unlocked', async () => {
  let serverDoc = makeCharacter();
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();

  // Win Librarian Echo
  await runTerminalWinResolution({
    guard,
    character: serverDoc,
    encounter: LIBRARIAN_ECHO_ENCOUNTER,
    primaryFoe: LIBRARIAN_ECHO_FOE,
    gameItems: CATALOG,
    battleInventory: serverDoc.inventory,
    consumedPotionInstanceIds: [],
    playerHp: 32,
    buildIncrement: buildInc,
    buildArrayUnion: buildUnion,
    persist: async (updates) => {
      serverDoc = applyMockUpdates(serverDoc, updates);
    },
  });

  await processNextPendingMapProgression({
    character: serverDoc,
    locations: LOCATIONS,
    persistStoryFlag: async (flag) => {
      serverDoc = applyPendingFlagToCharacter(serverDoc, flag)!;
    },
    fetchStoryForFlag: async () => null,
    finalizeFlag: async (flag) => {
      serverDoc = applyFinalizedProgressionToCharacter(serverDoc, flag)!;
    },
  });

  // Lose next fight
  guard.startNewBattle();
  await runTerminalLossResolution({
    guard,
    character: serverDoc,
    battleInventory: serverDoc.inventory,
    consumedPotionInstanceIds: [],
    restoredHp: serverDoc.maxHp,
    reason: 'Defeated at Polynomial Ridge',
    buildIncrement: buildInc,
    persist: async (updates) => {
      serverDoc = applyMockUpdates(serverDoc, updates);
    },
  });

  assert.equal(getUnlockStatus(LOCATIONS[1], serverDoc).locked, false);
  assert.deepEqual(serverDoc.storyFlags, ['library_exit']);
  assert.deepEqual(serverDoc.pendingProgressionFlags, []);
});

// ============================================================================
// D.2 — STALE ESCAPE CONFIRMATION CALLBACKS (25..35)
// ============================================================================

test('B25', 'matchesEscapeConfirmContext matches identical session/question/confirmId and rejects mismatched confirmId', () => {
  const active: EscapeConfirmContext = { sessionId: 1, questionInstanceId: 2, confirmId: 10 };
  assert.equal(matchesEscapeConfirmContext(active, { sessionId: 1, questionInstanceId: 2, confirmId: 10 }), true);
  assert.equal(matchesEscapeConfirmContext(active, { sessionId: 1, questionInstanceId: 2, confirmId: 9 }), false);
  assert.equal(matchesEscapeConfirmContext(active, { sessionId: 1, questionInstanceId: 2, confirmId: undefined }), false);
  assert.equal(matchesEscapeConfirmContext(active, null), false);
  assert.equal(matchesEscapeConfirmContext(null, active), false);
});

test('B26', 'Stale confirm callback from closed escape modal is rejected with stale_confirmation when modal is reopened on the same question', async () => {
  const guard = createBattleResolutionGuard();
  const sessionId = guard.startNewBattle();
  const timer = makeRunningTimer(5, 30, 0, 1);
  const oldCtx: EscapeConfirmContext = { sessionId, questionInstanceId: 5, confirmId: 1 };
  const newCtx: EscapeConfirmContext = { sessionId, questionInstanceId: 5, confirmId: 2 };
  let writes = 0;

  const res = await runTerminalEscapeResolution({
    guard,
    character: makeCharacter(),
    battleInventory: makeCharacter().inventory,
    consumedPotionInstanceIds: [],
    playerHp: 40,
    validation: {
      guard,
      confirmContext: oldCtx,
      activeConfirmContext: newCtx,
      timerState: timer,
      nowMs: 5000,
      playerHp: 40,
      mode: 'battle',
      isBattleOver: false,
    },
    persist: async () => {
      writes += 1;
    },
  });

  assert.equal(res.executed, false);
  assert.equal(res.reason, 'stale_confirmation');
  assert.equal(res.validation?.shouldTriggerTimeout, false);
  assert.equal(writes, 0);
  assert.equal(guard.getState().status, 'active');
});

test('B27', 'Stale confirm callback does not trigger escape or write after modal was closed (activeConfirmContext = null)', async () => {
  const guard = createBattleResolutionGuard();
  const sessionId = guard.startNewBattle();
  const timer = makeRunningTimer(5, 30, 0, 1);
  const oldCtx: EscapeConfirmContext = { sessionId, questionInstanceId: 5, confirmId: 1 };
  let writes = 0;

  const res = await runTerminalEscapeResolution({
    guard,
    character: makeCharacter(),
    battleInventory: makeCharacter().inventory,
    consumedPotionInstanceIds: [],
    playerHp: 40,
    validation: {
      guard,
      confirmContext: oldCtx,
      activeConfirmContext: null,
      timerState: timer,
      nowMs: 5000,
      playerHp: 40,
      mode: 'battle',
      isBattleOver: false,
    },
    persist: async () => {
      writes += 1;
    },
  });

  assert.equal(res.executed, false);
  assert.equal(res.reason, 'stale_confirmation');
  assert.equal(writes, 0);
});

test('B28', 'Stale confirm callback after timer expired rejects as stale_confirmation without triggering timeout for the wrong modal', () => {
  const guard = createBattleResolutionGuard();
  const sessionId = guard.startNewBattle();
  const timer = makeRunningTimer(5, 30, 0, 1);
  const oldCtx: EscapeConfirmContext = { sessionId, questionInstanceId: 5, confirmId: 1 };
  const newCtx: EscapeConfirmContext = { sessionId, questionInstanceId: 5, confirmId: 2 };

  const validation = validateEscapeConfirmation({
    guard,
    confirmContext: oldCtx,
    activeConfirmContext: newCtx,
    timerState: timer,
    nowMs: 35000,
    playerHp: 40,
    mode: 'battle',
    isBattleOver: false,
  });

  assert.equal(validation.allowed, false);
  assert.equal(validation.reason, 'stale_confirmation');
  assert.equal(validation.shouldTriggerTimeout, false);
});

test('B29', 'Current confirm callback with matching confirmId succeeds and persists HP + consumed potions + wear', async () => {
  const guard = createBattleResolutionGuard();
  const sessionId = guard.startNewBattle();
  const timer = makeRunningTimer(5, 30, 0, 1);
  const currentCtx: EscapeConfirmContext = { sessionId, questionInstanceId: 5, confirmId: 2 };
  const baseChar = makeCharacter();
  const wornInv = applyCombatDurabilityWear(
    baseChar.inventory,
    baseChar.equipment,
    CATALOG,
    { correct: true }
  );
  let savedUpdates: Record<string, unknown> | null = null;

  const res = await runTerminalEscapeResolution({
    guard,
    character: baseChar,
    battleInventory: wornInv,
    consumedPotionInstanceIds: ['pot-1'],
    playerHp: 42,
    validation: {
      guard,
      confirmContext: currentCtx,
      activeConfirmContext: currentCtx,
      timerState: timer,
      nowMs: 4000,
      playerHp: 42,
      mode: 'battle',
      isBattleOver: false,
    },
    persist: async (updates) => {
      savedUpdates = updates;
    },
  });

  assert.equal(res.executed, true);
  assert.equal(res.committed, true);
  assert.ok(savedUpdates);
  const updatesObj = savedUpdates as Record<string, unknown>;
  assert.equal(updatesObj.hp, 42);
  const savedInv = updatesObj.inventory as InventoryItem[];
  assert.equal(savedInv.some((i) => i.instanceId === 'pot-1'), false);
  assert.equal(savedInv.find((i) => i.instanceId === 'eq-sword-1')?.durability, 14);
});

test('B30', 'Stale cancel callback does NOT clear a newer escape modal', () => {
  let active: EscapeConfirmContext | null = { sessionId: 1, questionInstanceId: 5, confirmId: 2 };
  const staleCandidate: EscapeConfirmContext = { sessionId: 1, questionInstanceId: 5, confirmId: 1 };
  if (matchesEscapeConfirmContext(active, staleCandidate)) {
    active = null;
  }
  assert.deepEqual(active, { sessionId: 1, questionInstanceId: 5, confirmId: 2 });

  // Matching cancel DOES clear it
  if (matchesEscapeConfirmContext(active, { sessionId: 1, questionInstanceId: 5, confirmId: 2 })) {
    active = null;
  }
  assert.equal(active, null);
});

test('B31', 'Phase 2 accelerated clock still gives timeout priority over matching escape confirmation', () => {
  const speed = resolveClockSpeedMultiplier(true, 50); // 1.5x
  const timer = makeRunningTimer(7, 30, 0, speed); // expires at 20,000ms wall time
  const guard = createBattleResolutionGuard();
  const sessionId = guard.startNewBattle();
  const ctx: EscapeConfirmContext = { sessionId, questionInstanceId: 7, confirmId: 3 };

  const validation = validateEscapeConfirmation({
    guard,
    confirmContext: ctx,
    activeConfirmContext: ctx,
    timerState: timer,
    nowMs: 20000,
    playerHp: 35,
    mode: 'battle',
    isBattleOver: false,
  });

  assert.equal(validation.allowed, false);
  assert.equal(validation.reason, 'timeout');
  assert.equal(validation.shouldTriggerTimeout, true);
  assert.equal(validation.displaySeconds, 0);
});

test('B32', 'Backwards compatibility: validateEscapeConfirmation without activeConfirmContext still enforces sessionId & questionInstanceId', () => {
  const guard = createBattleResolutionGuard();
  const sessionId = guard.startNewBattle();
  const timer = makeRunningTimer(2, 30, 0, 1);

  const staleSession = validateEscapeConfirmation({
    guard,
    confirmContext: { sessionId: sessionId + 99, questionInstanceId: 2 },
    timerState: timer,
    nowMs: 5000,
    playerHp: 30,
    mode: 'battle',
    isBattleOver: false,
  });
  assert.equal(staleSession.reason, 'stale_session');

  const staleQuestion = validateEscapeConfirmation({
    guard,
    confirmContext: { sessionId, questionInstanceId: 1 },
    timerState: timer,
    nowMs: 5000,
    playerHp: 30,
    mode: 'battle',
    isBattleOver: false,
  });
  assert.equal(staleQuestion.reason, 'stale_question');
});

test('B33', 'Double-clicking Confirm Escape with the same active confirmId writes only once', async () => {
  const guard = createBattleResolutionGuard();
  const sessionId = guard.startNewBattle();
  const timer = makeRunningTimer(3, 30, 0, 1);
  const ctx: EscapeConfirmContext = { sessionId, questionInstanceId: 3, confirmId: 4 };
  const deferred = createDeferred<void>();
  let writes = 0;

  const params = {
    guard,
    character: makeCharacter(),
    battleInventory: makeCharacter().inventory,
    consumedPotionInstanceIds: [],
    playerHp: 40,
    validation: {
      guard,
      confirmContext: ctx,
      activeConfirmContext: ctx,
      timerState: timer,
      nowMs: 2000,
      playerHp: 40,
      mode: 'battle',
      isBattleOver: false,
    },
    persist: () => {
      writes += 1;
      return deferred.promise;
    },
  };

  const p1 = runTerminalEscapeResolution(params);
  const p2 = runTerminalEscapeResolution(params);
  deferred.resolve();
  const [r1, r2] = await Promise.all([p1, p2]);

  assert.equal(writes, 1);
  assert.equal(r1.committed, true);
  assert.equal(r2.executed, false);
  assert.equal(r2.reason, 'already_pending');
});

test('B34', 'Stale escape callback from previous wave/question cannot leak into new question with same confirmId omitted', async () => {
  const guard = createBattleResolutionGuard();
  const sessionId = guard.startNewBattle();
  const timer = makeRunningTimer(9, 30, 0, 1);
  const synced = syncQuestionTimer(timer, 5000);
  let writes = 0;

  const res = await runTerminalEscapeResolution({
    guard,
    character: makeCharacter(),
    battleInventory: makeCharacter().inventory,
    consumedPotionInstanceIds: [],
    playerHp: 40,
    validation: {
      guard,
      confirmContext: { sessionId, questionInstanceId: 8, confirmId: 1 },
      activeConfirmContext: { sessionId, questionInstanceId: 9, confirmId: 2 },
      timerState: synced.state,
      nowMs: 5000,
      playerHp: 40,
      mode: 'battle',
      isBattleOver: false,
    },
    persist: async () => {
      writes += 1;
    },
  });

  assert.equal(res.executed, false);
  assert.equal(res.reason, 'stale_confirmation');
  assert.equal(writes, 0);
});

test('B35', 'BattleScreen keys EscapeConfirm by confirmId and binds executeEscape + cancelEscapeConfirm to activeEscapeConfirm', () => {
  assert.ok(battleScreenSrc.includes('key={activeEscapeConfirm?.confirmId'));
  assert.ok(battleScreenSrc.includes('onConfirm={() => executeEscape(activeEscapeConfirm ?? null)}'));
  assert.ok(battleScreenSrc.includes('cancelEscapeConfirm(activeEscapeConfirm ?? null)'));
  assert.ok(useBattleSrc.includes('escapeConfirmSeqRef.current += 1'));
  assert.ok(useBattleSrc.includes('activeConfirmContext: escapeConfirmRef.current'));
  assert.ok(useBattleSrc.includes("result.reason === 'stale_confirmation'"));
});

// ============================================================================
// D.3 — POST-WRITE LOCAL CHARACTER SYNC RECOVERY (36..50)
// ============================================================================

test('C36', 'Post-write local error on win recovers silently via single server read with zero extra writes', async () => {
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();
  let serverDoc = makeCharacter();
  let localChar = serverDoc;
  let writes = 0;
  let serverReads = 0;
  const inFlightRef = { current: false };
  let recoveryOutcome: 'synced' | 'sync_error' | null = null;

  const winRes = await runTerminalWinResolution({
    guard,
    character: serverDoc,
    encounter: LIBRARIAN_ECHO_ENCOUNTER,
    primaryFoe: LIBRARIAN_ECHO_FOE,
    gameItems: CATALOG,
    battleInventory: serverDoc.inventory,
    consumedPotionInstanceIds: [],
    playerHp: 30,
    buildIncrement: buildInc,
    buildArrayUnion: buildUnion,
    preservePendingOnFailure: true,
    persist: async (updates) => {
      writes += 1;
      serverDoc = applyMockUpdates(serverDoc, updates);
    },
    onCommitted: () => {
      throw new Error('local setCharacter failed');
    },
    onLocalError: async () => {
      const sync = await syncCharacterAfterCommittedWrite({
        fetchCharacterFromServer: async () => {
          serverReads += 1;
          return serverDoc;
        },
        applyCharacter: (fresh) => {
          localChar = fresh;
        },
        inFlightRef,
      });
      recoveryOutcome = sync.synced ? 'synced' : 'sync_error';
    },
  });

  // Wait a microtask for async onLocalError simulation
  await Promise.resolve();

  assert.equal(winRes.committed, true);
  assert.equal(guard.getState().status, 'resolved');
  assert.equal(writes, 1);
  assert.equal(serverReads, 1);
  assert.equal(recoveryOutcome, 'synced');
  assert.equal(localChar.level, 4);
  assert.equal(localChar.xp, 14);
  assert.equal(localChar.gold, 112);
  assert.deepEqual(localChar.pendingProgressionFlags, ['library_exit']);
});

test('C37', 'Post-write local error on win with failing server read reports sync_error without re-writing', async () => {
  const inFlightRef = { current: false };
  let reads = 0;
  let applied = false;

  const sync = await syncCharacterAfterCommittedWrite({
    fetchCharacterFromServer: async () => {
      reads += 1;
      throw new Error('server unreachable');
    },
    applyCharacter: () => {
      applied = true;
    },
    inFlightRef,
  });

  assert.equal(sync.synced, false);
  if (!sync.synced) {
    assert.equal(sync.reason, 'error');
  }
  assert.equal(reads, 1);
  assert.equal(applied, false);
  assert.equal(inFlightRef.current, false);
});

test('C38', 'Server read returning null is treated as missing_document failure and never applies null to character', async () => {
  const inFlightRef = { current: false };
  let applied = false;

  const sync = await syncCharacterAfterCommittedWrite({
    fetchCharacterFromServer: async () => null,
    applyCharacter: () => {
      applied = true;
    },
    inFlightRef,
  });

  assert.equal(sync.synced, false);
  if (!sync.synced) {
    assert.equal(sync.reason, 'missing_document');
  }
  assert.equal(applied, false);
});

test('C39', 'Concurrent syncCharacterAfterCommittedWrite calls issue only one server read', async () => {
  const inFlightRef = { current: false };
  const deferred = createDeferred<Character | null>();
  let reads = 0;
  let appliedCount = 0;
  const fresh = makeCharacter({ xp: 99 });

  const p1 = syncCharacterAfterCommittedWrite({
    fetchCharacterFromServer: () => {
      reads += 1;
      return deferred.promise;
    },
    applyCharacter: () => {
      appliedCount += 1;
    },
    inFlightRef,
  });

  const p2 = syncCharacterAfterCommittedWrite({
    fetchCharacterFromServer: () => {
      reads += 1;
      return deferred.promise;
    },
    applyCharacter: () => {
      appliedCount += 1;
    },
    inFlightRef,
  });

  deferred.resolve(fresh);
  const [r1, r2] = await Promise.all([p1, p2]);

  assert.equal(reads, 1);
  assert.equal(appliedCount, 1);
  assert.equal(r1.synced, true);
  assert.equal(r2.synced, false);
  if (!r2.synced) {
    assert.equal(r2.reason, 'already_syncing');
  }
  assert.equal(inFlightRef.current, false);
});

test('C40', 'Retry after failed server read succeeds with zero writes and updates local character', async () => {
  const inFlightRef = { current: false };
  const fresh = makeCharacter({ gold: 112, xp: 32, pendingProgressionFlags: ['library_exit'] });
  let reads = 0;
  let localChar = makeCharacter();

  const first = await syncCharacterAfterCommittedWrite({
    fetchCharacterFromServer: async () => {
      reads += 1;
      throw new Error('temporary failure');
    },
    applyCharacter: (c) => {
      localChar = c;
    },
    inFlightRef,
  });
  assert.equal(first.synced, false);
  assert.equal(localChar.xp, 20);

  const second = await syncCharacterAfterCommittedWrite({
    fetchCharacterFromServer: async () => {
      reads += 1;
      return fresh;
    },
    applyCharacter: (c) => {
      localChar = c;
    },
    inFlightRef,
  });
  assert.equal(second.synced, true);
  assert.equal(reads, 2);
  assert.equal(localChar.xp, 32);
  assert.equal(localChar.gold, 112);
  assert.deepEqual(localChar.pendingProgressionFlags, ['library_exit']);
});

test('C41', 'Post-write local error on loss keeps resolution locked and recovers authoritative character (hp restored, gold reduced)', async () => {
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();
  let serverDoc = makeCharacter();
  let localChar = serverDoc;
  let writes = 0;

  const lossRes = await runTerminalLossResolution({
    guard,
    character: serverDoc,
    battleInventory: serverDoc.inventory,
    consumedPotionInstanceIds: ['pot-1'],
    restoredHp: serverDoc.maxHp,
    reason: 'Defeated',
    buildIncrement: buildInc,
    preservePendingOnFailure: true,
    persist: async (updates) => {
      writes += 1;
      serverDoc = applyMockUpdates(serverDoc, updates);
    },
    onCommitted: () => {
      throw new Error('local loss update threw');
    },
  });

  assert.equal(lossRes.committed, true);
  assert.equal(guard.getState().status, 'resolved');

  const sync = await syncCharacterAfterCommittedWrite({
    fetchCharacterFromServer: async () => serverDoc,
    applyCharacter: (fresh) => {
      localChar = fresh;
    },
    inFlightRef: { current: false },
  });

  assert.equal(sync.synced, true);
  assert.equal(writes, 1);
  assert.equal(localChar.hp, 60);
  assert.equal(localChar.gold, 80);
  assert.equal(localChar.inventory.some((i) => i.instanceId === 'pot-1'), false);
});

test('C42', 'Post-write local error on retried win leaves pending.persisted = true and never re-writes', async () => {
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();
  let serverDoc = makeCharacter();
  let pending: PendingTerminalResolution | null = null;
  let writes = 0;

  await runTerminalWinResolution({
    guard,
    character: serverDoc,
    encounter: LIBRARIAN_ECHO_ENCOUNTER,
    primaryFoe: LIBRARIAN_ECHO_FOE,
    gameItems: CATALOG,
    battleInventory: serverDoc.inventory,
    consumedPotionInstanceIds: [],
    playerHp: 30,
    buildIncrement: buildInc,
    buildArrayUnion: buildUnion,
    preservePendingOnFailure: true,
    persist: async () => {
      throw new Error('initial offline');
    },
    onSaveFailed: (_err, p) => {
      pending = p;
    },
  });

  const retryRes = await retryPendingResolution({
    pending: pending!,
    guard,
    persist: async (updates) => {
      writes += 1;
      serverDoc = applyMockUpdates(serverDoc, updates);
    },
    onCommitted: () => {
      throw new Error('local retry win update threw');
    },
  });

  assert.equal(retryRes.committed, true);
  assert.equal(pending!.persisted, true);
  assert.equal(writes, 1);

  // Calling retryPendingResolution again is a no-op.
  const secondRetry = await retryPendingResolution({
    pending: pending!,
    guard,
    persist: async () => {
      writes += 1;
    },
  });
  assert.equal(secondRetry.executed, false);
  assert.equal(writes, 1);
});

test('C43', 'Post-write local error on retried loss leaves pending.persisted = true and recovers via server read', async () => {
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();
  let serverDoc = makeCharacter();
  let localChar = serverDoc;
  let pending: PendingTerminalResolution | null = null;
  let writes = 0;

  await runTerminalLossResolution({
    guard,
    character: serverDoc,
    battleInventory: serverDoc.inventory,
    consumedPotionInstanceIds: [],
    restoredHp: serverDoc.maxHp,
    reason: 'Defeated',
    buildIncrement: buildInc,
    preservePendingOnFailure: true,
    persist: async () => {
      throw new Error('initial offline');
    },
    onSaveFailed: (_err, p) => {
      pending = p;
    },
  });

  const retryRes = await retryPendingResolution({
    pending: pending!,
    guard,
    persist: async (updates) => {
      writes += 1;
      serverDoc = applyMockUpdates(serverDoc, updates);
    },
    onCommitted: () => {
      throw new Error('local retry loss update threw');
    },
  });

  assert.equal(retryRes.committed, true);
  assert.equal(pending!.persisted, true);
  assert.equal(writes, 1);

  const sync = await syncCharacterAfterCommittedWrite({
    fetchCharacterFromServer: async () => serverDoc,
    applyCharacter: (fresh) => {
      localChar = fresh;
    },
    inFlightRef: { current: false },
  });
  assert.equal(sync.synced, true);
  assert.equal(localChar.gold, 80);
  assert.equal(localChar.hp, 60);
});

test('C44', 'Post-write local error on escape keeps resolution locked and recovers HP + consumed potion state', async () => {
  const guard = createBattleResolutionGuard();
  const sessionId = guard.startNewBattle();
  const timer = makeRunningTimer(1, 30, 0, 1);
  let serverDoc = makeCharacter();
  let localChar = serverDoc;
  let writes = 0;

  const escRes = await runTerminalEscapeResolution({
    guard,
    character: serverDoc,
    battleInventory: serverDoc.inventory,
    consumedPotionInstanceIds: ['pot-1'],
    playerHp: 28,
    validation: {
      guard,
      confirmContext: { sessionId, questionInstanceId: 1, confirmId: 1 },
      activeConfirmContext: { sessionId, questionInstanceId: 1, confirmId: 1 },
      timerState: timer,
      nowMs: 3000,
      playerHp: 28,
      mode: 'battle',
      isBattleOver: false,
    },
    persist: async (updates) => {
      writes += 1;
      serverDoc = applyMockUpdates(serverDoc, updates);
    },
    onCommitted: () => {
      throw new Error('local escape update threw');
    },
  });

  assert.equal(escRes.committed, true);
  assert.equal(guard.getState().status, 'resolved');
  assert.equal(writes, 1);

  const sync = await syncCharacterAfterCommittedWrite({
    fetchCharacterFromServer: async () => serverDoc,
    applyCharacter: (fresh) => {
      localChar = fresh;
    },
    inFlightRef: { current: false },
  });
  assert.equal(sync.synced, true);
  assert.equal(localChar.hp, 28);
  assert.equal(localChar.inventory.some((i) => i.instanceId === 'pot-1'), false);
});

test('C45', 'Normal battle writes without onLocalError trigger ZERO extra server reads', () => {
  const winBlock = useBattleSrc.match(/onCommitted: \(payload\) => \{\s*finalizeCommittedWin[\s\S]*?\}/);
  assert.ok(winBlock);
  assert.equal(winBlock![0].includes('getDocServer'), false);
  const lossBlock = useBattleSrc.match(/onCommitted: \(payload\) => \{\s*finalizeCommittedLoss[\s\S]*?\}/);
  assert.ok(lossBlock);
  assert.equal(lossBlock![0].includes('getDocServer'), false);
  assert.ok(firebaseSrc.includes('getDocFromServer'));
  assert.ok(firebaseSrc.includes('export const getDocServer = async'));
});

test('C46', 'SaveRecoveryScreen renders the exact required English copy for variant="sync_error"', () => {
  assert.ok(saveRecoverySrc.includes('Your progress has been saved!'));
  assert.ok(
    saveRecoverySrc.includes(
      "We saved your battle result, but we couldn't update your character on this device."
    )
  );
  assert.ok(
    saveRecoverySrc.includes(
      'Check your internet connection and try again. You don&apos;t need to repeat the battle.'
    )
  );
  assert.ok(saveRecoverySrc.includes('Update my character'));
  assert.ok(saveRecoverySrc.includes('Updating your character...'));
  assert.ok(
    saveRecoverySrc.includes(
      'We still couldn&apos;t update your character on this device. Please check your connection and try again.'
    )
  );
});

test('C47', 'PlayClient wires mode === "sync_error" to SaveRecoveryScreen variant="sync_error"', () => {
  assert.ok(playClientSrc.includes("case 'sync_error':"));
  assert.ok(playClientSrc.includes('variant="sync_error"'));
  assert.ok(playClientSrc.includes('onRetry={battle.handleRetryCharacterSync}'));
  assert.ok(playClientSrc.includes('activeEscapeConfirm={battle.activeEscapeConfirm}'));
  assert.ok(playClientSrc.includes('cancelEscapeConfirm={battle.cancelEscapeConfirm}'));
});

test('C48', 'useBattle prevents starting a new battle or auto-starting from URL while in sync_error', () => {
  assert.ok(useBattleSrc.includes("mode === 'sync_error' ||"));
  assert.ok(useBattleSrc.includes("mode === 'save_error' ||"));
  assert.ok(useBattleSrc.includes("mode === 'ownership_lost' ||"));
  assert.ok(useBattleSrc.includes("mode === 'lobby' || mode === 'win' || mode === 'lose'"));
});

test('C49', 'useBattle routes all onLocalError and onAlreadyResolved handlers through recoverCharacterAfterCommittedWrite', () => {
  const matches = useBattleSrc.match(/recoverCharacterAfterCommittedWrite\(/g) || [];
  // 8 call sites: 5 onLocalError (initial win, initial loss, retry win, retry loss, escape)
  // + 3 authoritative outcome branches inside recoverAuthoritativeResolution (win, loss, escape)
  assert.equal(matches.length, 8);
  const authMatches = useBattleSrc.match(/recoverAuthoritativeResolution\(/g) || [];
  // 5 call sites: 4 onAlreadyResolved (win, loss, retry, escape) + 1 verifyUncertainBattleResult
  assert.equal(authMatches.length, 5);
});

test('C50', 'handleRetryCharacterSync never invokes updateDoc or recalculates rewards', () => {
  const retrySyncBlock = useBattleSrc.match(
    /const handleRetryCharacterSync = useCallback\(async \(\) => \{[\s\S]*?\}, \[[\s\S]*?\]\);/
  );
  assert.ok(retrySyncBlock, 'handleRetryCharacterSync must exist');
  assert.equal(retrySyncBlock![0].includes('updateDoc'), false);
  assert.equal(retrySyncBlock![0].includes('runTerminal'), false);
  assert.ok(retrySyncBlock![0].includes('getDocServer<Character>'));
});

async function main() {
  let passed = 0;
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      passed += 1;
      console.log(`PASS [${t.id}] ${t.name}`);
    } catch (err) {
      failed += 1;
      console.error(`FAIL [${t.id}] ${t.name}`);
      console.error(err);
    }
  }
  console.log(`\nF1.3-A TEST SUMMARY: ${passed}/${tests.length} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main();
