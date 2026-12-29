import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { Character, EncounterDoc, GameItem, InventoryItem } from '../../types/game';
import {
  applyWinToCharacterState,
  createBattleResolutionGuard,
  ESCAPE_SAVE_ERROR_MSG,
  type EscapeConfirmContext,
  type PendingTerminalResolution,
  retryPendingResolution,
  runTerminalEscapeResolution,
  runTerminalLossResolution,
  runTerminalWinResolution,
  shouldShowAnswerReview,
  validateEscapeConfirmation,
} from '../battleResolution';
import {
  type ActiveQuestionTimerState,
  createQuestionTimerState,
  pauseQuestionTimer,
  resolveClockSpeedMultiplier,
  resolveQuestionAction,
  resumeQuestionTimer,
  syncQuestionTimer,
} from '../combatTimer';
import { applyCombatDurabilityWear } from '../gameStats';

const SYNTHETIC_STUDENT_ID = 'SYN_R2_TEST_0001';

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
  wooden_staff: {
    id: 'wooden_staff',
    name: 'Wooden Staff',
    description: 'Off-hand staff.',
    type: 'weapon',
    slot: 'offHand',
    price: 30,
    maxDurability: 25,
    stats: { b: 1 },
  },
  loot_gem: {
    id: 'loot_gem',
    name: 'Quartz Shard',
    description: 'Shiny crystal reward.',
    type: 'misc',
    price: 50,
    stats: {},
  },
  heal_potion: {
    id: 'heal_potion',
    name: 'Minor Potion',
    description: 'Restores 25 HP.',
    type: 'potion',
    price: 10,
    stats: { heal: { flat: 25 } },
  },
};

function makeCharacter(overrides?: Partial<Character>): Character {
  return {
    ownerUid: 'syn-owner-r2',
    name: 'Tester Owl',
    level: 9,
    xp: 850,
    hp: 60,
    maxHp: 100,
    gold: 200,
    unspentPoints: 0,
    stats: { a: 0, b: 0, c: 0, d: 1 },
    skills: {
      algebra: 1,
      functions: 0,
      geometry: 0,
      probabilityAndStatistics: 0,
      calculus: 0,
    },
    inventory: [
      { instanceId: 'sw-1', itemId: 'wooden_sword', durability: 10, obtainedAt: 1000 },
      { instanceId: 'st-1', itemId: 'wooden_staff', durability: 20, obtainedAt: 1001 },
      { instanceId: 'pot-1', itemId: 'heal_potion', obtainedAt: 1002 },
    ],
    equipment: {
      mainHand: 'sw-1',
      offHand: 'st-1',
      armor: null,
      head: null,
    },
    encounterWins: {},
    completedStoryEvents: [],
    storyFlags: [],
    unlockedContinents: [],
    pendingProgressionFlags: [],
    pkmStudentId: SYNTHETIC_STUDENT_ID,
    pkmAchievements: {},
    ...overrides,
  };
}

function makeEncounter(overrides?: Partial<EncounterDoc & { id: string }>): EncounterDoc & { id: string } {
  return {
    id: 'enc-r2-test',
    title: 'Synthetic R2 Encounter',
    description: 'Test encounter.',
    locationId: 'loc-1',
    subAreaId: 'sub-1',
    foeId: 'foe-1',
    questionTag: 'algebra',
    questionTags: ['algebra'],
    timeMultiplier: 1,
    winRewardXp: 250,
    winRewardGold: 75,
    winRewardSkills: { algebra: 2 },
    winRewardItems: ['loot_gem'],
    winRewardStoryFlag: 'flag_r2_win',
    pkmActivityId: 'ACT_R2_SYN',
    ...overrides,
  };
}

function makeRunningTimer(
  instanceId = 1,
  seconds = 165,
  startWallMs = 0,
  speedMultiplier = 1
): ActiveQuestionTimerState {
  return resumeQuestionTimer(
    createQuestionTimerState(instanceId, seconds, speedMultiplier),
    startWallMs,
    speedMultiplier
  );
}

const rootDir = path.resolve(__dirname, '../../..');
const battleScreenSrc = fs.readFileSync(
  path.join(rootDir, 'src/app/play/components/BattleScreen.tsx'),
  'utf8'
);
const useBattleSrc = fs.readFileSync(
  path.join(rootDir, 'src/app/play/hooks/useBattle.ts'),
  'utf8'
);
const playClientSrc = fs.readFileSync(
  path.join(rootDir, 'src/app/play/PlayClient.tsx'),
  'utf8'
);
const saveRecoverySrc = fs.readFileSync(
  path.join(rootDir, 'src/app/play/components/SaveRecoveryScreen.tsx'),
  'utf8'
);

type TestFn = () => void | Promise<void>;
const tests: Array<{ id: string; name: string; fn: TestFn }> = [];

function test(id: string, name: string, fn: TestFn) {
  tests.push({ id, name, fn });
}

// ============================================================
// D.1 — TIMEOUT PRIORITY & ESCAPE CONFIRMATION (Scenarios 1–19)
// ============================================================

test('R2-01', 'Opening retreat modal keeps timer running with exact wall-clock progression', () => {
  const timer = makeRunningTimer(1, 165, 1000, 1);
  // Retreat opens at t = 11000ms (10s elapsed) — timer is never paused or reset.
  const synced = syncQuestionTimer(timer, 11000);
  assert.equal(synced.state.remainingGameMs, 155000);
  assert.equal(synced.state.lastWallMs, 11000);
  assert.equal(synced.state.timedOut, false);
  assert.equal(synced.displaySeconds, 155);
});

test('R2-02', 'Canceling retreat preserves real remaining time without adding or resetting seconds', () => {
  const timer = makeRunningTimer(1, 165, 0, 1);
  // Open at 20s, cancel at 35s
  const synced = syncQuestionTimer(timer, 35000);
  assert.equal(synced.state.remainingGameMs, 130000);
  assert.equal(synced.displaySeconds, 130);
  assert.equal(synced.state.initialEffectiveSeconds, 165);
});

test('R2-03', 'Deadline boundary at 164999 ms allows valid escape', () => {
  const guard = createBattleResolutionGuard();
  const sessionId = guard.startNewBattle();
  const timer = makeRunningTimer(1, 165, 0, 1);
  const check = validateEscapeConfirmation({
    guard,
    confirmContext: { sessionId, questionInstanceId: 1 },
    timerState: timer,
    nowMs: 164999,
    playerHp: 60,
    mode: 'battle',
    isBattleOver: false,
  });
  assert.equal(check.allowed, true);
  assert.equal(check.shouldTriggerTimeout, false);
  assert.equal(check.timerState.remainingGameMs, 1);
  assert.equal(check.displaySeconds, 1);
});

test('R2-04', 'Deadline boundary at exactly 165000 ms rejects escape and triggers timeout', () => {
  const guard = createBattleResolutionGuard();
  const sessionId = guard.startNewBattle();
  const timer = makeRunningTimer(1, 165, 0, 1);
  const check = validateEscapeConfirmation({
    guard,
    confirmContext: { sessionId, questionInstanceId: 1 },
    timerState: timer,
    nowMs: 165000,
    playerHp: 60,
    mode: 'battle',
    isBattleOver: false,
  });
  assert.equal(check.allowed, false);
  assert.equal(check.reason, 'timeout');
  assert.equal(check.shouldTriggerTimeout, true);
  assert.equal(check.timerState.remainingGameMs, 0);
  assert.equal(check.timerState.timedOut, true);
  assert.equal(check.displaySeconds, 0);
});

test('R2-05', 'Deadline boundary at 165001 ms rejects escape and triggers timeout even before next tick', async () => {
  const guard = createBattleResolutionGuard();
  const sessionId = guard.startNewBattle();
  const timer = makeRunningTimer(1, 165, 0, 1);
  let persistCalls = 0;

  const res = await runTerminalEscapeResolution({
    guard,
    character: makeCharacter(),
    battleInventory: makeCharacter().inventory,
    consumedPotionInstanceIds: [],
    playerHp: 60,
    validation: {
      guard,
      confirmContext: { sessionId, questionInstanceId: 1 },
      timerState: timer,
      nowMs: 165001,
      playerHp: 60,
      mode: 'battle',
      isBattleOver: false,
    },
    persist: async () => {
      persistCalls += 1;
    },
  });

  assert.equal(res.executed, false);
  assert.equal(res.committed, false);
  assert.equal(res.reason, 'timeout');
  assert.equal(res.validation?.shouldTriggerTimeout, true);
  assert.equal(persistCalls, 0);
  assert.equal(guard.isLocked(), false);
});

test('R2-06', 'Timeout arriving while confirmation is open resolves exactly once and blocks escape', async () => {
  const guard = createBattleResolutionGuard();
  const sessionId = guard.startNewBattle();
  const timer = makeRunningTimer(7, 30, 0, 1);

  const timeoutAction = resolveQuestionAction(timer, -1, 30000, { expectedInstanceId: 7 });
  assert.equal(timeoutAction.accepted, true);
  assert.equal(timeoutAction.reason, 'timeout');
  assert.equal(timeoutAction.effectiveChoiceIndex, -1);

  // Duplicate timeout attempt fails
  const duplicateTimeout = resolveQuestionAction(timeoutAction.state, -1, 30500, {
    expectedInstanceId: 7,
  });
  assert.equal(duplicateTimeout.accepted, false);
  assert.equal(duplicateTimeout.reason, 'already_resolved');

  // Pending escape confirm now rejected as question_resolved
  let persistCalls = 0;
  const escapeRes = await runTerminalEscapeResolution({
    guard,
    character: makeCharacter(),
    battleInventory: makeCharacter().inventory,
    consumedPotionInstanceIds: [],
    playerHp: 40,
    validation: {
      guard,
      confirmContext: { sessionId, questionInstanceId: 7 },
      timerState: timeoutAction.state,
      nowMs: 30500,
      playerHp: 40,
      mode: 'battle',
      isBattleOver: false,
    },
    persist: async () => {
      persistCalls += 1;
    },
  });

  assert.equal(escapeRes.executed, false);
  assert.equal(escapeRes.reason, 'question_resolved');
  assert.equal(persistCalls, 0);
});

test('R2-07', 'Lethal timeout while confirmation is open rejects escape because playerHp is 0', () => {
  const guard = createBattleResolutionGuard();
  const sessionId = guard.startNewBattle();
  const timer = makeRunningTimer(2, 30, 0, 1);
  const check = validateEscapeConfirmation({
    guard,
    confirmContext: { sessionId, questionInstanceId: 2 },
    timerState: timer,
    nowMs: 10000,
    playerHp: 0,
    mode: 'battle',
    isBattleOver: false,
  });
  assert.equal(check.allowed, false);
  assert.equal(check.reason, 'player_dead');
  assert.equal(check.shouldTriggerTimeout, false);
});

test('R2-08', 'Valid escape accepted before expiry finishes saving even after long persistence latency', async () => {
  const guard = createBattleResolutionGuard();
  const sessionId = guard.startNewBattle();
  const timer = makeRunningTimer(3, 165, 0, 1);
  const deferred = createDeferred<void>();
  let pausedAtAcceptance: ActiveQuestionTimerState | null = null;
  let committed = false;

  const escapePromise = runTerminalEscapeResolution({
    guard,
    character: makeCharacter(),
    battleInventory: makeCharacter().inventory,
    consumedPotionInstanceIds: ['pot-1'],
    playerHp: 60,
    validation: {
      guard,
      confirmContext: { sessionId, questionInstanceId: 3 },
      timerState: timer,
      nowMs: 164999,
      playerHp: 60,
      mode: 'battle',
      isBattleOver: false,
    },
    persist: () => deferred.promise,
    onBeforePersist: (_payload, validation) => {
      pausedAtAcceptance = pauseQuestionTimer(validation!.timerState, 164999).state;
    },
    onCommitted: () => {
      committed = true;
    },
  });

  // 5 seconds pass during persistence (now = 169999ms > 165000ms)
  assert.ok(pausedAtAcceptance);
  const afterLatency = syncQuestionTimer(pausedAtAcceptance!, 169999);
  assert.equal(afterLatency.state.timedOut, false);
  assert.equal(afterLatency.state.remainingGameMs, 1);
  assert.equal(guard.getState().status, 'pending');

  deferred.resolve();
  const res = await escapePromise;
  assert.equal(res.executed, true);
  assert.equal(res.committed, true);
  assert.equal(committed, true);
  assert.equal(guard.getState().status, 'resolved');
});

test('R2-09', 'Double-click on Confirm Escape only executes one persistence write', async () => {
  const guard = createBattleResolutionGuard();
  const sessionId = guard.startNewBattle();
  const timer = makeRunningTimer(1, 165, 0, 1);
  const deferred = createDeferred<void>();
  let persistCalls = 0;

  const baseParams = {
    guard,
    character: makeCharacter(),
    battleInventory: makeCharacter().inventory,
    consumedPotionInstanceIds: [],
    playerHp: 60,
    validation: {
      guard,
      confirmContext: { sessionId, questionInstanceId: 1 },
      timerState: timer,
      nowMs: 5000,
      playerHp: 60,
      mode: 'battle',
      isBattleOver: false,
    },
    persist: () => {
      persistCalls += 1;
      return deferred.promise;
    },
  };

  const p1 = runTerminalEscapeResolution(baseParams);
  const p2 = runTerminalEscapeResolution(baseParams);
  deferred.resolve();
  const [r1, r2] = await Promise.all([p1, p2]);

  assert.equal(persistCalls, 1);
  assert.equal(r1.committed, true);
  assert.equal(r2.executed, false);
  assert.equal(r2.reason, 'already_pending');
});

test('R2-10', 'visibilitychange returning past deadline triggers timeout before escape is accepted', () => {
  const guard = createBattleResolutionGuard();
  const sessionId = guard.startNewBattle();
  const timer = makeRunningTimer(4, 30, 0, 1);

  // Tab hidden and returns at 45s
  const syncedOnVisible = syncQuestionTimer(timer, 45000);
  assert.equal(syncedOnVisible.justTimedOut, true);
  assert.equal(syncedOnVisible.state.remainingGameMs, 0);

  const check = validateEscapeConfirmation({
    guard,
    confirmContext: { sessionId, questionInstanceId: 4 },
    timerState: syncedOnVisible.state,
    nowMs: 45010,
    playerHp: 60,
    mode: 'battle',
    isBattleOver: false,
  });
  assert.equal(check.allowed, false);
  assert.equal(check.reason, 'timeout');
  assert.equal(check.shouldTriggerTimeout, true);
});

test('R2-11', 'Phase 2 accelerated clock (1.25x) expires earlier and wins over escape', () => {
  const guard = createBattleResolutionGuard();
  const sessionId = guard.startNewBattle();
  const speed = resolveClockSpeedMultiplier(true, 25); // 1.25x
  assert.equal(speed, 1.25);

  const timer = makeRunningTimer(5, 30, 0, speed);
  // At real elapsed 23999ms => game elapsed 29998.75ms => 1.25ms left
  const allowed = validateEscapeConfirmation({
    guard,
    confirmContext: { sessionId, questionInstanceId: 5 },
    timerState: timer,
    nowMs: 23999,
    playerHp: 60,
    mode: 'battle',
    isBattleOver: false,
  });
  assert.equal(allowed.allowed, true);

  // At real elapsed 24000ms => game elapsed 30000ms => exact deadline => timeout wins!
  const blocked = validateEscapeConfirmation({
    guard,
    confirmContext: { sessionId, questionInstanceId: 5 },
    timerState: timer,
    nowMs: 24000,
    playerHp: 60,
    mode: 'battle',
    isBattleOver: false,
  });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.reason, 'timeout');
  assert.equal(blocked.shouldTriggerTimeout, true);
});

test('R2-12', 'Stale escape confirmation from previous question instance is rejected', () => {
  const guard = createBattleResolutionGuard();
  const sessionId = guard.startNewBattle();
  const q2Timer = makeRunningTimer(2, 30, 0, 1);

  const staleCtx: EscapeConfirmContext = { sessionId, questionInstanceId: 1 };
  const check = validateEscapeConfirmation({
    guard,
    confirmContext: staleCtx,
    timerState: q2Timer,
    nowMs: 5000,
    playerHp: 60,
    mode: 'battle',
    isBattleOver: false,
  });
  assert.equal(check.allowed, false);
  assert.equal(check.reason, 'stale_question');
});

test('R2-13', 'Stale escape confirmation from previous battle session is rejected', () => {
  const guard = createBattleResolutionGuard();
  const s1 = guard.startNewBattle();
  const s2 = guard.startNewBattle();
  assert.notEqual(s1, s2);
  const timer = makeRunningTimer(1, 30, 0, 1);

  const check = validateEscapeConfirmation({
    guard,
    confirmContext: { sessionId: s1, questionInstanceId: 1 },
    timerState: timer,
    nowMs: 5000,
    playerHp: 60,
    mode: 'battle',
    isBattleOver: false,
  });
  assert.equal(check.allowed, false);
  assert.equal(check.reason, 'stale_session');
});

test('R2-14', 'Escape confirmation rejected when battle is not active or already over', () => {
  const guard = createBattleResolutionGuard();
  const sessionId = guard.startNewBattle();
  const timer = makeRunningTimer(1, 30, 0, 1);

  const notBattle = validateEscapeConfirmation({
    guard,
    confirmContext: { sessionId, questionInstanceId: 1 },
    timerState: timer,
    nowMs: 5000,
    playerHp: 60,
    mode: 'lobby',
    isBattleOver: false,
  });
  assert.equal(notBattle.allowed, false);
  assert.equal(notBattle.reason, 'battle_not_active');

  const alreadyOver = validateEscapeConfirmation({
    guard,
    confirmContext: { sessionId, questionInstanceId: 1 },
    timerState: timer,
    nowMs: 5000,
    playerHp: 60,
    mode: 'battle',
    isBattleOver: true,
  });
  assert.equal(alreadyOver.allowed, false);
  assert.equal(alreadyOver.reason, 'battle_not_active');
});

test('R2-15', 'Escape cannot acquire lock while win or loss resolution is pending', async () => {
  const guard = createBattleResolutionGuard();
  const sessionId = guard.startNewBattle();
  const deferred = createDeferred<void>();
  const char = makeCharacter();

  const winPromise = runTerminalWinResolution({
    guard,
    character: char,
    encounter: makeEncounter(),
    primaryFoe: null,
    gameItems: CATALOG,
    battleInventory: char.inventory,
    consumedPotionInstanceIds: [],
    playerHp: 60,
    buildIncrement: (v) => ({ __inc: v }),
    buildArrayUnion: (v) => ({ __union: v }),
    persist: () => deferred.promise,
  });

  const escapeRes = await runTerminalEscapeResolution({
    guard,
    character: char,
    battleInventory: char.inventory,
    consumedPotionInstanceIds: [],
    playerHp: 60,
    validation: {
      guard,
      confirmContext: { sessionId, questionInstanceId: 1 },
      timerState: makeRunningTimer(1, 30, 0, 1),
      nowMs: 5000,
      playerHp: 60,
      mode: 'battle',
      isBattleOver: false,
    },
    persist: async () => {},
  });

  assert.equal(escapeRes.executed, false);
  assert.equal(escapeRes.reason, 'already_pending');

  deferred.resolve();
  await winPromise;
});

test('R2-16', 'Null escapeConfirmContext is rejected safely as stale_session', () => {
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();
  const check = validateEscapeConfirmation({
    guard,
    confirmContext: null,
    timerState: makeRunningTimer(1, 30, 0, 1),
    nowMs: 1000,
    playerHp: 60,
    mode: 'battle',
    isBattleOver: false,
  });
  assert.equal(check.allowed, false);
  assert.equal(check.reason, 'stale_session');
});

test('R2-17', 'Timeout consumes offHand durability once, spares mainHand, and excludes consumed potions', () => {
  const char = makeCharacter();
  const worn = applyCombatDurabilityWear(char.inventory, char.equipment, CATALOG, {
    correct: false,
  });
  const sw = worn.find((i) => i.instanceId === 'sw-1');
  const st = worn.find((i) => i.instanceId === 'st-1');
  assert.equal(sw?.durability, 10);
  assert.equal(st?.durability, 19);
  const afterConsumed = worn.filter((i) => i.instanceId !== 'pot-1');
  assert.equal(afterConsumed.length, 2);
  assert.equal(afterConsumed.find((i) => i.instanceId === 'st-1')?.durability, 19);
});

test('R2-18', 'Accepted escape preserves accumulated weapon wear and removes consumed potions', async () => {
  const guard = createBattleResolutionGuard();
  const sessionId = guard.startNewBattle();
  const char = makeCharacter();
  const wornInv: InventoryItem[] = [
    { instanceId: 'sw-1', itemId: 'wooden_sword', durability: 6, obtainedAt: 1000 },
    { instanceId: 'pot-1', itemId: 'heal_potion', obtainedAt: 1002 },
  ];
  let savedUpdates: Record<string, unknown> | null = null;

  const res = await runTerminalEscapeResolution({
    guard,
    character: char,
    battleInventory: wornInv,
    consumedPotionInstanceIds: ['pot-1'],
    playerHp: 75,
    validation: {
      guard,
      confirmContext: { sessionId, questionInstanceId: 1 },
      timerState: makeRunningTimer(1, 165, 0, 1),
      nowMs: 10000,
      playerHp: 75,
      mode: 'battle',
      isBattleOver: false,
    },
    persist: async (updates) => {
      savedUpdates = updates;
    },
  });

  assert.equal(res.committed, true);
  assert.deepEqual(savedUpdates, {
    hp: 75,
    inventory: [{ instanceId: 'sw-1', itemId: 'wooden_sword', durability: 6, obtainedAt: 1000 }],
  });
});

test('R2-19', 'useBattle closes escape modal on accepted resolution and routes timeout via validateEscapeConfirmation', () => {
  assert.match(useBattleSrc, /escapeConfirmRef\.current = null;\s*setActiveEscapeConfirm\(null\);\s*pendingTimeoutPrefixRef\.current = null;\s*setShowEscapeConfirm\(false\);\s*setTimeLeft|escapeConfirmRef\.current = null;\s*pendingTimeoutPrefixRef\.current = null;\s*setShowEscapeConfirm\(false\);\s*setTimeLeft/);
  assert.match(useBattleSrc, /validation:\s*\{\s*guard:\s*resolutionGuardRef\.current,\s*confirmContext:\s*boundConfirmContext,\s*activeConfirmContext:\s*escapeConfirmRef\.current/);
  assert.match(useBattleSrc, /!result\.executed\s*&&\s*result\.validation\?\.shouldTriggerTimeout/);
  assert.match(useBattleSrc, /pendingTimeoutPrefixRef\.current = ESCAPE_SAVE_ERROR_MSG/);
});

// ============================================================
// D.2 — NEVER REVEAL ANSWERS DURING ESCAPE (Scenarios 20–31)
// ============================================================

test('R2-20', 'shouldShowAnswerReview returns false while escaping even if question flag were true', () => {
  assert.equal(
    shouldShowAnswerReview({
      isQuestionResolved: false,
      isEscaping: false,
      resolvingOutcome: 'escape',
    }),
    false
  );
  assert.equal(
    shouldShowAnswerReview({
      isQuestionResolved: true,
      isEscaping: true,
      resolvingOutcome: null,
    }),
    false
  );
  assert.equal(
    shouldShowAnswerReview({
      isQuestionResolved: true,
      isEscaping: false,
      resolvingOutcome: 'escape',
    }),
    false
  );
});

test('R2-21', 'shouldShowAnswerReview returns false when paused for unresolved question', () => {
  assert.equal(
    shouldShowAnswerReview({
      isQuestionResolved: false,
      isEscaping: false,
      resolvingOutcome: null,
    }),
    false
  );
});

test('R2-22', 'shouldShowAnswerReview returns true only for legitimately resolved non-escape state', () => {
  assert.equal(
    shouldShowAnswerReview({
      isQuestionResolved: true,
      isEscaping: false,
      resolvingOutcome: null,
    }),
    true
  );
  assert.equal(
    shouldShowAnswerReview({
      isQuestionResolved: true,
      isEscaping: false,
      resolvingOutcome: 'win',
    }),
    true
  );
  assert.equal(
    shouldShowAnswerReview({
      isQuestionResolved: true,
      isEscaping: false,
      resolvingOutcome: 'loss',
    }),
    true
  );
});

test('R2-23', 'Escape save failure releases only escape lock, preserves remaining time and inventory without revealing answers', async () => {
  const guard = createBattleResolutionGuard();
  const sessionId = guard.startNewBattle();
  const timer = makeRunningTimer(1, 165, 0, 1);
  let pausedState: ActiveQuestionTimerState = timer;
  let errorMsg = '';

  const res = await runTerminalEscapeResolution({
    guard,
    character: makeCharacter(),
    battleInventory: [{ instanceId: 'sw-1', itemId: 'wooden_sword', durability: 8, obtainedAt: 1000 }],
    consumedPotionInstanceIds: ['pot-1'],
    playerHp: 55,
    validation: {
      guard,
      confirmContext: { sessionId, questionInstanceId: 1 },
      timerState: timer,
      nowMs: 120000,
      playerHp: 55,
      mode: 'battle',
      isBattleOver: false,
    },
    persist: async () => {
      throw new Error('network-offline');
    },
    onBeforePersist: (_payload, validation) => {
      pausedState = pauseQuestionTimer(validation!.timerState, 120000).state;
    },
    onError: () => {
      errorMsg = ESCAPE_SAVE_ERROR_MSG;
    },
  });

  assert.equal(res.executed, true);
  assert.equal(res.committed, false);
  assert.equal(res.reason, 'error');
  assert.equal(guard.isLocked(), false);
  assert.equal(guard.getState().status, 'active');
  assert.equal(errorMsg, "We couldn't save your escape. Please check your connection and try again.");
  assert.equal(pausedState.remainingGameMs, 45000);
  assert.equal(pausedState.answered, false);
  assert.equal(
    shouldShowAnswerReview({
      isQuestionResolved: pausedState.answered,
      isEscaping: false,
      resolvingOutcome: null,
    }),
    false
  );
});

test('R2-24', 'Escape failure when player is still alive allows retry on same question without gifting time', async () => {
  const guard = createBattleResolutionGuard();
  const sessionId = guard.startNewBattle();
  const timer = makeRunningTimer(1, 165, 0, 1);
  let attempts = 0;

  const first = await runTerminalEscapeResolution({
    guard,
    character: makeCharacter(),
    battleInventory: makeCharacter().inventory,
    consumedPotionInstanceIds: [],
    playerHp: 60,
    validation: {
      guard,
      confirmContext: { sessionId, questionInstanceId: 1 },
      timerState: timer,
      nowMs: 164999,
      playerHp: 60,
      mode: 'battle',
      isBattleOver: false,
    },
    persist: async () => {
      attempts += 1;
      throw new Error('offline');
    },
  });
  assert.equal(first.committed, false);
  assert.equal(attempts, 1);
  assert.equal(guard.isLocked(), false);

  const paused = pauseQuestionTimer(first.validation!.timerState, 164999).state;
  assert.equal(paused.remainingGameMs, 1);

  // Resume at t=200000; 1ms elapses => timeout wins at 200001ms
  const resumed = resumeQuestionTimer(paused, 200000, 1);
  const second = await runTerminalEscapeResolution({
    guard,
    character: makeCharacter(),
    battleInventory: makeCharacter().inventory,
    consumedPotionInstanceIds: [],
    playerHp: 60,
    validation: {
      guard,
      confirmContext: { sessionId, questionInstanceId: 1 },
      timerState: resumed,
      nowMs: 200001,
      playerHp: 60,
      mode: 'battle',
      isBattleOver: false,
    },
    persist: async () => {
      attempts += 1;
    },
  });
  assert.equal(second.executed, false);
  assert.equal(second.reason, 'timeout');
  assert.equal(second.validation?.shouldTriggerTimeout, true);
  assert.equal(attempts, 1);
});

test('R2-25', 'Escape post-write local error keeps guard resolved and does not trigger failure recovery', async () => {
  const guard = createBattleResolutionGuard();
  const sessionId = guard.startNewBattle();
  let persistCalls = 0;
  let errorCalled = false;
  let localErrorCalled = false;

  const res = await runTerminalEscapeResolution({
    guard,
    character: makeCharacter(),
    battleInventory: makeCharacter().inventory,
    consumedPotionInstanceIds: [],
    playerHp: 60,
    validation: {
      guard,
      confirmContext: { sessionId, questionInstanceId: 1 },
      timerState: makeRunningTimer(1, 30, 0, 1),
      nowMs: 5000,
      playerHp: 60,
      mode: 'battle',
      isBattleOver: false,
    },
    persist: async () => {
      persistCalls += 1;
    },
    onCommitted: () => {
      throw new Error('ui-boom');
    },
    onError: () => {
      errorCalled = true;
    },
    onLocalError: () => {
      localErrorCalled = true;
    },
  });

  assert.equal(persistCalls, 1);
  assert.equal(res.committed, true);
  assert.equal(errorCalled, false);
  assert.equal(localErrorCalled, true);
  assert.equal(guard.getState().status, 'resolved');
  assert.ok(res.localError);
});

test('R2-26', 'BattleScreen uses showReview instead of isPaused for Mode 3 review panel', () => {
  assert.match(battleScreenSrc, /const showReview = shouldShowAnswerReview\(\{/);
  assert.match(battleScreenSrc, /\{showReview && \(/);
  assert.doesNotMatch(battleScreenSrc, /\{isPaused && \(\s*<div className="flex flex-col h-full overflow-hidden">/);
});

test('R2-27', 'BattleScreen displays neutral Saving your progress panel during escape and transition', () => {
  assert.match(battleScreenSrc, /isEscapeInProgress && !showReview/);
  assert.match(battleScreenSrc, /Saving your progress\.\.\./);
  assert.match(battleScreenSrc, /isEscaping && msg \? msg : 'Saving your progress\.\.\.'/);
});

test('R2-28', 'BattleScreen disables commands, answer buttons, ObjectsModal, and EscapeConfirm while blocked', () => {
  assert.match(battleScreenSrc, /const isActionBlocked = isResolvingBattle \|\| isEscapeInProgress;/);
  assert.match(battleScreenSrc, /\{showInventory && !isActionBlocked && \(/);
  assert.match(battleScreenSrc, /\{showEscapeConfirm && !isActionBlocked && \(/);
  assert.match(battleScreenSrc, /disabled=\{isActionBlocked\}/);
});

test('R2-29', 'BattleScreen surfaces ESCAPE_SAVE_ERROR_MSG when escape save fails', () => {
  assert.match(battleScreenSrc, /const showEscapeErrorBanner = !isEscapeInProgress && !showReview && msg === ESCAPE_SAVE_ERROR_MSG;/);
  assert.match(battleScreenSrc, /showEscapeErrorBanner && \(/);
});

test('R2-30', 'PlayClient passes battle.isQuestionResolved to BattleScreen', () => {
  assert.match(playClientSrc, /isQuestionResolved=\{battle\.isQuestionResolved\}/);
});

test('R2-31', 'useBattle blocks handleAnswer and usePotion while isEscaping', () => {
  assert.match(useBattleSrc, /if \(isPaused \|\| isEscaping \|\| !currentQuestion \|\| resolutionGuardRef\.current\.isLocked\(\)\) return;/);
  assert.match(useBattleSrc, /isPaused \|\|\s*isEscaping/);
});

// ============================================================
// D.3 — SAVE ERROR RECOVERY FOR VICTORIES & DEFEATS (Scenarios 32–55)
// ============================================================

test('R2-32', 'Failed win with preservePendingOnFailure locks guard in save_failed and returns frozen pendingResolution', async () => {
  const guard = createBattleResolutionGuard();
  const sessionId = guard.startNewBattle();
  const char = makeCharacter();
  let saveFailedPayload: PendingTerminalResolution | null = null;
  let committed = false;

  const res = await runTerminalWinResolution({
    guard,
    character: char,
    encounter: makeEncounter(),
    primaryFoe: null,
    gameItems: CATALOG,
    battleInventory: [{ instanceId: 'sw-1', itemId: 'wooden_sword', durability: 7, obtainedAt: 1000 }],
    consumedPotionInstanceIds: ['pot-1'],
    playerHp: 42,
    buildIncrement: (v) => ({ __inc: v }),
    buildArrayUnion: (v) => ({ __union: v }),
    preservePendingOnFailure: true,
    persist: async () => {
      throw new Error('simulated-network-error');
    },
    onCommitted: () => {
      committed = true;
    },
    onSaveFailed: (_err, pending) => {
      saveFailedPayload = pending;
    },
  });

  assert.equal(res.executed, true);
  assert.equal(res.committed, false);
  assert.equal(res.reason, 'error');
  assert.equal(committed, false);
  assert.equal(guard.getState().status, 'save_failed');
  assert.equal(guard.isLocked(), true);
  assert.ok(res.pendingResolution);
  assert.equal(res.pendingResolution?.outcome, 'win');
  assert.equal(res.pendingResolution?.sessionId, sessionId);
  assert.equal(res.pendingResolution?.persisted, false);
  assert.equal(saveFailedPayload, res.pendingResolution);
});

test('R2-33', 'Retrying a failed win succeeds and sends the exact frozen payload without recalculating rewards or instanceIds', async () => {
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();
  const char = makeCharacter();
  const sentPayloads: Array<Record<string, unknown>> = [];

  const initial = await runTerminalWinResolution({
    guard,
    character: char,
    encounter: makeEncounter(),
    primaryFoe: null,
    gameItems: CATALOG,
    battleInventory: [{ instanceId: 'sw-1', itemId: 'wooden_sword', durability: 7, obtainedAt: 1000 }],
    consumedPotionInstanceIds: ['pot-1'],
    playerHp: 42,
    buildIncrement: (v) => ({ __inc: v }),
    buildArrayUnion: (v) => ({ __union: v }),
    preservePendingOnFailure: true,
    persist: async (updates) => {
      sentPayloads.push(updates);
      throw new Error('first-fail');
    },
  });

  const pending = initial.pendingResolution!;
  assert.equal(pending.outcome, 'win');
  const frozenRef = pending.payload.updates;
  const frozenInv = pending.payload.updatedInventory;
  const frozenCode = pending.payload.newlyEarnedPkmReward?.code;
  const frozenMilestones = pending.payload.missingLevelMilestones;

  const retryRes = await retryPendingResolution({
    pending,
    guard,
    persist: async (updates) => {
      sentPayloads.push(updates);
    },
  });

  assert.equal(retryRes.executed, true);
  assert.equal(retryRes.committed, true);
  assert.equal(retryRes.pending.persisted, true);
  assert.equal(sentPayloads.length, 2);
  assert.equal(sentPayloads[1], frozenRef);
  assert.equal(pending.outcome === 'win' ? pending.payload.updatedInventory : null, frozenInv);
  assert.equal(pending.outcome === 'win' ? pending.payload.newlyEarnedPkmReward?.code : null, frozenCode);
  assert.equal(pending.outcome === 'win' ? pending.payload.missingLevelMilestones : null, frozenMilestones);
  assert.equal(guard.getState().status, 'resolved');
});

test('R2-34', 'Multiple consecutive win retry failures keep frozen payload intact and succeed on final attempt', async () => {
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();
  const char = makeCharacter();
  let callCount = 0;

  const initial = await runTerminalWinResolution({
    guard,
    character: char,
    encounter: makeEncounter(),
    primaryFoe: null,
    gameItems: CATALOG,
    battleInventory: char.inventory,
    consumedPotionInstanceIds: ['pot-1'],
    playerHp: 50,
    buildIncrement: (v) => ({ __inc: v }),
    buildArrayUnion: (v) => ({ __union: v }),
    preservePendingOnFailure: true,
    persist: async () => {
      callCount += 1;
      throw new Error('fail-1');
    },
  });
  const pending = initial.pendingResolution!;

  const r2 = await retryPendingResolution({
    pending,
    guard,
    persist: async () => {
      callCount += 1;
      throw new Error('fail-2');
    },
  });
  assert.equal(r2.committed, false);
  assert.equal(guard.getState().status, 'save_failed');
  assert.equal(pending.persisted, false);

  const r3 = await retryPendingResolution({
    pending,
    guard,
    persist: async () => {
      callCount += 1;
      throw new Error('fail-3');
    },
  });
  assert.equal(r3.committed, false);
  assert.equal(guard.getState().status, 'save_failed');

  let updatedChar: Character | null = null;
  const r4 = await retryPendingResolution({
    pending,
    guard,
    persist: async () => {
      callCount += 1;
    },
    onCommitted: (committed) => {
      if (committed.outcome === 'win') {
        updatedChar = applyWinToCharacterState(
          char,
          committed.encounterId,
          committed.storyFlag,
          committed.payload
        );
      }
    },
  });
  assert.equal(callCount, 4);
  assert.equal(r4.committed, true);
  assert.equal(guard.getState().status, 'resolved');
  assert.equal(updatedChar!.gold, 275);
  assert.equal(updatedChar!.encounterWins?.['enc-r2-test'], 1);
  assert.equal(updatedChar!.level, pending.outcome === 'win' ? pending.payload.newLevel : -1);
});

test('R2-35', 'Failed defeat with preservePendingOnFailure locks guard in save_failed with exact frozen penalty and inventory', async () => {
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();
  const char = makeCharacter({ gold: 253 });

  const res = await runTerminalLossResolution({
    guard,
    character: char,
    battleInventory: [{ instanceId: 'sw-1', itemId: 'wooden_sword', durability: 4, obtainedAt: 1000 }],
    consumedPotionInstanceIds: ['pot-1'],
    restoredHp: 100,
    reason: 'You ran out of turns!',
    buildIncrement: (v) => ({ __inc: v }),
    preservePendingOnFailure: true,
    persist: async () => {
      throw new Error('offline');
    },
  });

  assert.equal(res.executed, true);
  assert.equal(res.committed, false);
  assert.equal(res.goldLoss, 50); // floor(253 * 0.2)
  assert.equal(guard.getState().status, 'save_failed');
  assert.ok(res.pendingResolution);
  assert.equal(res.pendingResolution?.outcome, 'loss');
  assert.equal(
    res.pendingResolution?.outcome === 'loss'
      ? res.pendingResolution.payload.finalReason
      : '',
    'You ran out of turns! You lost 50 gold.'
  );
});

test('R2-36', 'Retrying failed defeat applies gold penalty exactly once with identical updates object', async () => {
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();
  const char = makeCharacter({ gold: 200 });
  const sent: Array<Record<string, unknown>> = [];

  const initial = await runTerminalLossResolution({
    guard,
    character: char,
    battleInventory: [{ instanceId: 'sw-1', itemId: 'wooden_sword', durability: 5, obtainedAt: 1000 }],
    consumedPotionInstanceIds: ['pot-1'],
    restoredHp: 100,
    reason: 'Defeated!',
    buildIncrement: (v) => ({ __inc: v }),
    preservePendingOnFailure: true,
    persist: async (u) => {
      sent.push(u);
      throw new Error('fail');
    },
  });
  const pending = initial.pendingResolution!;
  let goldDeducted = 0;

  const retry = await retryPendingResolution({
    pending,
    guard,
    persist: async (u) => {
      sent.push(u);
    },
    onCommitted: (p) => {
      if (p.outcome === 'loss') {
        goldDeducted += p.payload.goldLoss;
      }
    },
  });

  assert.equal(retry.committed, true);
  assert.equal(sent.length, 2);
  assert.equal(sent[0], sent[1]);
  assert.equal(goldDeducted, 40);
  assert.equal(guard.getState().status, 'resolved');
});

test('R2-37', '10 rapid clicks on Try saving again trigger only 1 concurrent write', async () => {
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();
  const char = makeCharacter();
  const initial = await runTerminalWinResolution({
    guard,
    character: char,
    encounter: makeEncounter(),
    primaryFoe: null,
    gameItems: CATALOG,
    battleInventory: char.inventory,
    consumedPotionInstanceIds: [],
    playerHp: 60,
    buildIncrement: (v) => ({ __inc: v }),
    buildArrayUnion: (v) => ({ __union: v }),
    preservePendingOnFailure: true,
    persist: async () => {
      throw new Error('initial-fail');
    },
  });

  const pending = initial.pendingResolution!;
  const deferred = createDeferred<void>();
  let retryWrites = 0;

  const promises = Array.from({ length: 10 }, () =>
    retryPendingResolution({
      pending,
      guard,
      persist: () => {
        retryWrites += 1;
        return deferred.promise;
      },
    })
  );

  deferred.resolve();
  const results = await Promise.all(promises);
  assert.equal(retryWrites, 1);
  assert.equal(results.filter((r) => r.committed).length, 1);
  assert.equal(results.filter((r) => r.reason === 'already_pending').length, 9);
});

test('R2-38', 'Retry after confirmed commit refuses to re-write (already_persisted)', async () => {
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();
  const char = makeCharacter();
  const initial = await runTerminalWinResolution({
    guard,
    character: char,
    encounter: makeEncounter(),
    primaryFoe: null,
    gameItems: CATALOG,
    battleInventory: char.inventory,
    consumedPotionInstanceIds: [],
    playerHp: 60,
    buildIncrement: (v) => ({ __inc: v }),
    buildArrayUnion: (v) => ({ __union: v }),
    preservePendingOnFailure: true,
    persist: async () => {
      throw new Error('initial-fail');
    },
  });
  const pending = initial.pendingResolution!;
  let writes = 0;

  const ok = await retryPendingResolution({
    pending,
    guard,
    persist: async () => {
      writes += 1;
    },
  });
  assert.equal(ok.committed, true);
  assert.equal(writes, 1);

  const again = await retryPendingResolution({
    pending,
    guard,
    persist: async () => {
      writes += 1;
    },
  });
  assert.equal(again.executed, false);
  assert.equal(again.committed, true);
  assert.equal(again.reason, 'already_persisted');
  assert.equal(writes, 1);
});

test('R2-39', 'Post-write onCommitted error during initial win NEVER releases lock or re-triggers save', async () => {
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();
  const char = makeCharacter();
  let writes = 0;
  let errorCalled = false;
  let saveFailedCalled = false;
  let localErrorCalled = false;

  const res = await runTerminalWinResolution({
    guard,
    character: char,
    encounter: makeEncounter(),
    primaryFoe: null,
    gameItems: CATALOG,
    battleInventory: char.inventory,
    consumedPotionInstanceIds: [],
    playerHp: 60,
    buildIncrement: (v) => ({ __inc: v }),
    buildArrayUnion: (v) => ({ __union: v }),
    preservePendingOnFailure: true,
    persist: async () => {
      writes += 1;
    },
    onCommitted: () => {
      throw new Error('post-write-ui-crash');
    },
    onError: () => {
      errorCalled = true;
    },
    onSaveFailed: () => {
      saveFailedCalled = true;
    },
    onLocalError: () => {
      localErrorCalled = true;
    },
  });

  assert.equal(writes, 1);
  assert.equal(res.committed, true);
  assert.equal(res.pendingResolution, undefined);
  assert.equal(errorCalled, false);
  assert.equal(saveFailedCalled, false);
  assert.equal(localErrorCalled, true);
  assert.equal(guard.getState().status, 'resolved');
});

test('R2-40', 'Post-write onCommitted error during initial loss NEVER releases lock or marks save_failed', async () => {
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();
  const char = makeCharacter();
  let localErrorCalled = false;
  let saveFailedCalled = false;

  const res = await runTerminalLossResolution({
    guard,
    character: char,
    battleInventory: char.inventory,
    consumedPotionInstanceIds: [],
    restoredHp: 100,
    reason: 'Defeated!',
    buildIncrement: (v) => ({ __inc: v }),
    preservePendingOnFailure: true,
    persist: async () => {},
    onCommitted: () => {
      throw new Error('router-crash');
    },
    onSaveFailed: () => {
      saveFailedCalled = true;
    },
    onLocalError: () => {
      localErrorCalled = true;
    },
  });

  assert.equal(res.committed, true);
  assert.equal(saveFailedCalled, false);
  assert.equal(localErrorCalled, true);
  assert.equal(guard.getState().status, 'resolved');
  assert.ok(res.localError);
});

test('R2-41', 'Post-write onCommitted error during retry marks persisted=true, keeps lock resolved, and refuses re-write', async () => {
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();
  const char = makeCharacter();
  const initial = await runTerminalWinResolution({
    guard,
    character: char,
    encounter: makeEncounter(),
    primaryFoe: null,
    gameItems: CATALOG,
    battleInventory: char.inventory,
    consumedPotionInstanceIds: [],
    playerHp: 60,
    buildIncrement: (v) => ({ __inc: v }),
    buildArrayUnion: (v) => ({ __union: v }),
    preservePendingOnFailure: true,
    persist: async () => {
      throw new Error('fail-first');
    },
  });
  const pending = initial.pendingResolution!;
  let writes = 0;
  let onErrorCalled = false;
  let onLocalErrorCalled = false;

  const res = await retryPendingResolution({
    pending,
    guard,
    persist: async () => {
      writes += 1;
    },
    onCommitted: () => {
      throw new Error('local-ui-error');
    },
    onError: () => {
      onErrorCalled = true;
    },
    onLocalError: () => {
      onLocalErrorCalled = true;
    },
  });

  assert.equal(writes, 1);
  assert.equal(res.committed, true);
  assert.equal(res.pending.persisted, true);
  assert.equal(res.pending.localApplied, false);
  assert.equal(onErrorCalled, false);
  assert.equal(onLocalErrorCalled, true);
  assert.equal(guard.getState().status, 'resolved');

  const second = await retryPendingResolution({
    pending,
    guard,
    persist: async () => {
      writes += 1;
    },
  });
  assert.equal(second.executed, false);
  assert.equal(second.reason, 'already_persisted');
  assert.equal(writes, 1);
});

test('R2-42', 'Guard in save_failed rejects any new win/loss/escape attempt in same session', async () => {
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();
  const char = makeCharacter();

  await runTerminalWinResolution({
    guard,
    character: char,
    encounter: makeEncounter(),
    primaryFoe: null,
    gameItems: CATALOG,
    battleInventory: char.inventory,
    consumedPotionInstanceIds: [],
    playerHp: 60,
    buildIncrement: (v) => ({ __inc: v }),
    buildArrayUnion: (v) => ({ __union: v }),
    preservePendingOnFailure: true,
    persist: async () => {
      throw new Error('fail');
    },
  });

  assert.equal(guard.getState().status, 'save_failed');
  assert.equal(guard.isLocked(), true);
  assert.equal(guard.tryAcquire('win').acquired, false);
  assert.equal(guard.tryAcquire('loss').acquired, false);
  assert.equal(guard.tryAcquire('escape').acquired, false);
});

test('R2-43', 'Stale session pending resolution cannot write into a newly started battle', async () => {
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();
  const char = makeCharacter();
  const initial = await runTerminalWinResolution({
    guard,
    character: char,
    encounter: makeEncounter(),
    primaryFoe: null,
    gameItems: CATALOG,
    battleInventory: char.inventory,
    consumedPotionInstanceIds: [],
    playerHp: 60,
    buildIncrement: (v) => ({ __inc: v }),
    buildArrayUnion: (v) => ({ __union: v }),
    preservePendingOnFailure: true,
    persist: async () => {
      throw new Error('fail');
    },
  });
  const stalePending = initial.pendingResolution!;

  // Start a fresh battle session
  guard.startNewBattle();
  let writes = 0;

  const res = await retryPendingResolution({
    pending: stalePending,
    guard,
    persist: async () => {
      writes += 1;
    },
  });

  assert.equal(res.executed, false);
  assert.equal(res.committed, false);
  assert.equal(res.reason, 'stale_session');
  assert.equal(writes, 0);
});

test('R2-44', 'Slow retry remains pending without artificial timeout or auto-retry loop', async () => {
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();
  const char = makeCharacter();
  const initial = await runTerminalWinResolution({
    guard,
    character: char,
    encounter: makeEncounter(),
    primaryFoe: null,
    gameItems: CATALOG,
    battleInventory: char.inventory,
    consumedPotionInstanceIds: [],
    playerHp: 60,
    buildIncrement: (v) => ({ __inc: v }),
    buildArrayUnion: (v) => ({ __union: v }),
    preservePendingOnFailure: true,
    persist: async () => {
      throw new Error('fail');
    },
  });
  const pending = initial.pendingResolution!;
  const slow = createDeferred<void>();
  let writes = 0;

  const promise = retryPendingResolution({
    pending,
    guard,
    persist: () => {
      writes += 1;
      return slow.promise;
    },
  });

  assert.equal(guard.getState().status, 'pending');
  assert.equal(writes, 1);

  slow.resolve();
  const done = await promise;
  assert.equal(done.committed, true);
  assert.equal(writes, 1);
  assert.equal(guard.getState().status, 'resolved');
});

test('R2-45', 'Frozen win payload preserves exact PKM encounter code and level-10 milestone code across retry', async () => {
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();
  const char = makeCharacter({ level: 9, xp: 850, pkmAchievements: {} });

  const initial = await runTerminalWinResolution({
    guard,
    character: char,
    encounter: makeEncounter({ winRewardXp: 300 }),
    primaryFoe: null,
    gameItems: CATALOG,
    battleInventory: char.inventory,
    consumedPotionInstanceIds: [],
    playerHp: 60,
    buildIncrement: (v) => ({ __inc: v }),
    buildArrayUnion: (v) => ({ __union: v }),
    preservePendingOnFailure: true,
    persist: async () => {
      throw new Error('fail');
    },
  });

  const pending = initial.pendingResolution!;
  assert.equal(pending.outcome, 'win');
  const pkmBefore = pending.payload.newlyEarnedPkmReward;
  const milestonesBefore = pending.payload.missingLevelMilestones;
  assert.ok(pkmBefore?.code);
  assert.ok(Object.keys(milestonesBefore).length > 0);

  let applied: Character | null = null;
  await retryPendingResolution({
    pending,
    guard,
    persist: async () => {},
    onCommitted: (p) => {
      if (p.outcome === 'win') {
        assert.deepEqual(p.payload.newlyEarnedPkmReward, pkmBefore);
        assert.deepEqual(p.payload.missingLevelMilestones, milestonesBefore);
        applied = applyWinToCharacterState(char, p.encounterId, p.storyFlag, p.payload);
      }
    },
  });

  assert.equal(applied!.pkmAchievements?.['ACT_R2_SYN']?.code, pkmBefore!.code);
  for (const [id, entry] of Object.entries(milestonesBefore)) {
    assert.equal(applied!.pkmAchievements?.[id]?.code, entry.code);
  }
});

test('R2-46', 'Legacy preservePendingOnFailure default (false) still releases guard on failure for backwards compatibility', async () => {
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();
  const char = makeCharacter();

  const res = await runTerminalWinResolution({
    guard,
    character: char,
    encounter: makeEncounter(),
    primaryFoe: null,
    gameItems: CATALOG,
    battleInventory: char.inventory,
    consumedPotionInstanceIds: [],
    playerHp: 60,
    buildIncrement: (v) => ({ __inc: v }),
    buildArrayUnion: (v) => ({ __union: v }),
    persist: async () => {
      throw new Error('fail');
    },
  });

  assert.equal(res.committed, false);
  assert.equal(guard.isLocked(), false);
  assert.equal(res.pendingResolution, undefined);
});

test('R2-47', 'Frozen pending win payload preserves exact pendingProgressionFlags story flag on retry', async () => {
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();
  const char = makeCharacter({ pendingProgressionFlags: ['existing_flag'] });
  const initial = await runTerminalWinResolution({
    guard,
    character: char,
    encounter: makeEncounter({ winRewardStoryFlag: 'boss_cleared_r2' }),
    primaryFoe: null,
    gameItems: CATALOG,
    battleInventory: char.inventory,
    consumedPotionInstanceIds: [],
    playerHp: 60,
    buildIncrement: (v) => ({ __inc: v }),
    buildArrayUnion: (v) => ({ __union: v }),
    preservePendingOnFailure: true,
    persist: async () => {
      throw new Error('fail');
    },
  });
  const pending = initial.pendingResolution!;
  let applied: Character | null = null;

  await retryPendingResolution({
    pending,
    guard,
    persist: async () => {},
    onCommitted: (p) => {
      if (p.outcome === 'win') {
        applied = applyWinToCharacterState(char, p.encounterId, p.storyFlag, p.payload);
      }
    },
  });

  assert.deepEqual(applied!.pendingProgressionFlags, ['existing_flag', 'boss_cleared_r2']);
});

test('R2-48', 'SaveRecoveryScreen contains all required English copy and warning with no Firebase jargon', () => {
  assert.match(saveRecoverySrc, /Your progress couldn&apos;t be saved/);
  assert.match(saveRecoverySrc, /You won the battle, but we couldn't save your rewards\./);
  assert.match(saveRecoverySrc, /The battle is over, but we couldn't save your progress\./);
  assert.match(saveRecoverySrc, /Check your internet connection and try again\. You don&apos;t need to repeat the battle\./);
  assert.match(saveRecoverySrc, /Please don&apos;t refresh or close this page\./);
  assert.match(saveRecoverySrc, /We still couldn&apos;t save your progress\. Please check your connection and try again\./);
  assert.match(saveRecoverySrc, /Saving your progress\.\.\./);
  assert.match(saveRecoverySrc, /Try saving again/);
  assert.doesNotMatch(saveRecoverySrc, /firebase|firestore|stack|permission-denied|discard/i);
});

test('R2-49', 'SaveRecoveryScreen supports light and dark styling matching VictoryScreen and DefeatScreen', () => {
  assert.match(saveRecoverySrc, /bg-yellow-50 dark:bg-gray-900/);
  assert.match(saveRecoverySrc, /bg-red-50 dark:bg-gray-900/);
  assert.match(saveRecoverySrc, /border-yellow-400 dark:border-yellow-600/);
  assert.match(saveRecoverySrc, /border-red-500 dark:border-red-600/);
});

test('R2-50', 'PlayClient renders SaveRecoveryScreen on mode save_error', () => {
  assert.match(playClientSrc, /case 'save_error':/);
  assert.match(playClientSrc, /<SaveRecoveryScreen/);
  assert.match(playClientSrc, /onRetry=\{battle\.handleRetryPendingSave\}/);
});

test('R2-51', 'useBattle transitions to save_error (never lobby) on win or loss save failure', () => {
  assert.doesNotMatch(useBattleSrc, /Could not save victory progress/);
  assert.doesNotMatch(useBattleSrc, /Error saving character state/);
  // 3 call sites: win onSaveFailed, loss onSaveFailed, and R5.1 verifyUncertainBattleResult (still_owned for win/loss)
  assert.equal((useBattleSrc.match(/setMode\('save_error'\)/g) || []).length, 3);
});

test('R2-52', 'URL auto-start effect returns early during save_error and when pendingResolutionRef is set', () => {
  assert.match(useBattleSrc, /mode === 'save_error'/);
  assert.match(useBattleSrc, /pendingResolutionRef\.current !== null/);
});

test('R2-53', 'No localStorage or sessionStorage is used for pending terminal resolution persistence', () => {
  assert.doesNotMatch(useBattleSrc, /localStorage/);
  assert.doesNotMatch(useBattleSrc, /sessionStorage\.setItem\(['"]pendingResolution/i);
  assert.doesNotMatch(saveRecoverySrc, /localStorage|sessionStorage/);
});

test('R2-54', 'No Promise.race or artificial retry timeout exists in battleResolution.ts or useBattle.ts', () => {
  const battleResSrc = fs.readFileSync(path.join(rootDir, 'src/lib/battleResolution.ts'), 'utf8');
  assert.doesNotMatch(battleResSrc, /Promise\.race/);
  assert.doesNotMatch(useBattleSrc, /Promise\.race/);
  assert.equal((useBattleSrc.match(/startNewBattle\(/g) || []).length, 1);
});

test('R2-55', 'Inventory sync effect excludes save_error so frozen battle wear cannot be overwritten', () => {
  assert.match(useBattleSrc, /mode === 'lobby' \|\| mode === 'win' \|\| mode === 'lose'/);
  assert.doesNotMatch(useBattleSrc, /mode === 'save_error'\)\)\s*\{\s*battleInventoryRef/);
});

async function main() {
  let passed = 0;
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      passed += 1;
      console.log(`PASS ${t.id} — ${t.name}`);
    } catch (err) {
      failed += 1;
      console.error(`FAIL ${t.id} — ${t.name}`);
      console.error(err);
    }
  }
  console.log(`\nF1.2-R2 suite: ${passed}/${tests.length} passed, ${failed} failed.`);
  if (failed > 0) {
    process.exit(1);
  }
}

void main();
