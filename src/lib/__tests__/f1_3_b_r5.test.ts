import assert from 'node:assert/strict';
import type { ActiveBattleLock, Character, EncounterDoc, FoeDoc, GameItem, InventoryItem } from '../../types/game';
import {
  BATTLE_LOCK_INVENTORY_BLOCKED_MSG,
  BATTLE_LOCK_LOST_MSG,
  BATTLE_LOCK_LOST_TITLE,
  BATTLE_LOCK_NO_HP_MSG,
  BATTLE_LOCK_PENDING_PROGRESSION_MSG,
  BATTLE_LOCK_RENEW_INTERVAL_MS,
  BATTLE_LOCK_START_BLOCKED_MSG,
  BATTLE_LOCK_TTL_MS,
  BATTLE_LOCK_VERIFY_ERROR_MSG,
  buildAcquireBattleLockTransaction,
  buildBattleResolutionTransaction,
  buildReleaseBattleLockTransaction,
  buildRenewBattleLockTransaction,
  checkBattleLockForExternalOp,
  evaluateBattleLock,
  extractTimestampMs,
  generateBattleId,
  isBattleLockOwnedBy,
} from '../battleLock';
import {
  buildAchievementLogSyncTransaction,
  buildBuyItemTransaction,
  buildConsumeGiftTransaction,
  buildConsumePotionTransaction,
  buildEquipItemTransaction,
  buildRepairItemTransaction,
  buildSavePkmIdTransaction,
  buildSellItemTransaction,
  buildUnequipItemTransaction,
} from '../shopTransactions';
import {
  createBattleResolutionGuard,
  retryPendingResolution,
  runTerminalEscapeResolution,
  runTerminalLossResolution,
  runTerminalWinResolution,
} from '../battleResolution';
import { isStaleRunError, StaleRunError, updateCharacterIfRunMatchesCore } from '../characterRun';
import { resolveRareCandyProgression, mergePkmAchievements } from '../levelProgression';
import { ensureAchievementLogItem, generatePkmRewardCode, getMissingLevelMilestoneAchievements, ACHIEVEMENT_LOG_ITEM_ID } from '../pkm';

/* -------------------------------------------------------------------------- */
/*  Transactional In-Memory Firestore Simulator                               */
/* -------------------------------------------------------------------------- */

const DELETE_FIELD = Symbol('DELETE_FIELD');
const SERVER_TS = Symbol('SERVER_TS');
interface IncSentinel { __op: 'inc'; value: number }
interface UnionSentinel { __op: 'union'; values: unknown[] }

const inc = (value: number): IncSentinel => ({ __op: 'inc', value });
const union = (...values: unknown[]): UnionSentinel => ({ __op: 'union', values });
const del = () => DELETE_FIELD;

function deepClone<T>(val: T): T {
  if (val === DELETE_FIELD || val === SERVER_TS) return val;
  if (val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map(deepClone) as unknown as T;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    out[k] = deepClone(v);
  }
  return out as T;
}

function applyFieldOp(
  target: Record<string, unknown>,
  keyPath: string,
  rawVal: unknown,
  clockMs: number
) {
  const parts = keyPath.split('.');
  let cursor = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const seg = parts[i];
    if (!cursor[seg] || typeof cursor[seg] !== 'object' || Array.isArray(cursor[seg])) {
      cursor[seg] = {};
    }
    cursor = cursor[seg] as Record<string, unknown>;
  }
  const leaf = parts[parts.length - 1];

  if (rawVal === DELETE_FIELD) {
    delete cursor[leaf];
    return;
  }
  if (rawVal === SERVER_TS) {
    cursor[leaf] = clockMs;
    return;
  }
  if (rawVal && typeof rawVal === 'object') {
    if ((rawVal as IncSentinel).__op === 'inc') {
      const prev = typeof cursor[leaf] === 'number' ? (cursor[leaf] as number) : 0;
      cursor[leaf] = prev + (rawVal as IncSentinel).value;
      return;
    }
    if ((rawVal as UnionSentinel).__op === 'union') {
      const prev = Array.isArray(cursor[leaf]) ? [...(cursor[leaf] as unknown[])] : [];
      for (const item of (rawVal as UnionSentinel).values) {
        if (!prev.includes(item)) prev.push(item);
      }
      cursor[leaf] = prev;
      return;
    }
  }
  // Materialize nested SERVER_TS tokens inside plain objects (e.g. activeBattleLock / lastResolvedBattle)
  cursor[leaf] = materializeTimestamps(deepClone(rawVal), clockMs);
}

function materializeTimestamps(val: unknown, clockMs: number): unknown {
  if (val === SERVER_TS) return clockMs;
  if (val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map((item) => materializeTimestamps(item, clockMs));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    out[k] = materializeTimestamps(v, clockMs);
  }
  return out;
}

class FakeTxFirestore {
  private doc: Record<string, unknown> | null;
  private version = 0;
  public nowMs: number;
  public commitCount = 0;
  public beforeCommitHook: (() => void) | null = null;
  public lastUpdates: Record<string, unknown> | null = null;

  constructor(initial: Record<string, unknown> | null, initialMs = 1_700_000_000_000) {
    this.doc = initial ? deepClone(initial) : null;
    this.nowMs = initialMs;
  }

  getDoc(): Record<string, unknown> | null {
    return this.doc ? deepClone(this.doc) : null;
  }

  setDoc(next: Record<string, unknown>) {
    this.doc = deepClone(next);
    this.version += 1;
  }

  async runTx<T>(
    fn: (tx: {
      get: (ref: unknown) => Promise<{ exists: () => boolean; data: () => Record<string, unknown> | undefined }>;
      update: (ref: unknown, data: Record<string, unknown>) => void;
    }) => Promise<T>
  ): Promise<T> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const startVersion = this.version;
      let pendingUpdate: Record<string, unknown> | null = null;
      const result = await fn({
        get: async () => ({
          exists: () => this.doc !== null,
          data: () => (this.doc ? deepClone(this.doc) : undefined),
        }),
        update: (_ref, data) => {
          pendingUpdate = data;
        },
      });

      if (pendingUpdate === null) {
        return result;
      }

      if (this.beforeCommitHook) {
        const hook = this.beforeCommitHook;
        this.beforeCommitHook = null;
        hook();
      }

      if (this.version !== startVersion) {
        // Optimistic concurrency conflict: retry transaction with fresh doc
        continue;
      }

      const nextDoc = deepClone(this.doc || {});
      for (const [keyPath, val] of Object.entries(pendingUpdate)) {
        applyFieldOp(nextDoc, keyPath, val, this.nowMs);
      }
      this.doc = nextDoc;
      this.lastUpdates = pendingUpdate;
      this.version += 1;
      this.commitCount += 1;
      return result;
    }
    throw new Error('Transaction contention exceeded retries');
  }

  async updateIfRunMatches<TResult = void>(
    expectedRunId: string | null,
    updates:
      | Record<string, unknown>
      | ((currentData: Record<string, unknown>) => { data: Record<string, unknown>; result?: TResult } | null)
  ) {
    return updateCharacterIfRunMatchesCore({
      charRef: {},
      expectedRunId,
      runTransaction: (fn) => this.runTx(fn),
      updates,
    });
  }

  lockCtx() {
    return { nowMs: this.nowMs, buildDeleteField: del };
  }
}

/* -------------------------------------------------------------------------- */
/*  Shared Fixtures                                                           */
/* -------------------------------------------------------------------------- */

const GAME_ITEMS: Record<string, GameItem> = {
  sword_iron: {
    id: 'sword_iron',
    name: 'Iron Sword',
    type: 'weapon',
    slot: 'mainHand',
    price: 100,
    maxDurability: 10,
    stats: { c: 2 },
    description: 'Sturdy blade',
  },
  sword_bronze: {
    id: 'sword_bronze',
    name: 'Bronze Sword',
    type: 'weapon',
    slot: 'mainHand',
    price: 60,
    maxDurability: 8,
    stats: { c: 1 },
    description: 'Starter blade',
  },
  shield_wood: {
    id: 'shield_wood',
    name: 'Wooden Shield',
    type: 'armor',
    slot: 'offHand',
    price: 80,
    stats: { maxHp: { flat: 20 } },
    description: 'Adds 20 max HP',
  },
  potion_small: {
    id: 'potion_small',
    name: 'Health Potion',
    type: 'potion',
    price: 30,
    stats: { heal: { flat: 40 } },
    description: 'Restores 40 HP',
  },
  potion_focus: {
    id: 'potion_focus',
    name: 'Focus Tonic',
    type: 'potion',
    price: 40,
    stats: { d: 3 },
    description: 'Combat buff',
  },
  rare_candy: {
    id: 'rare_candy',
    name: 'Rare Candy',
    type: 'potion',
    price: 500,
    description: 'Levels up immediately',
  },
  gift_gold_bounty: {
    id: 'gift_gold_bounty',
    name: 'Gold Bounty Pouch',
    type: 'misc',
    price: 0,
    goldValue: 50,
    description: 'Claim 50 Gold',
  },
  achievement_log: {
    id: 'achievement_log',
    name: 'Achievement Log',
    type: 'misc',
    price: 0,
    description: 'Official Pokemáticos codes',
  },
};

const inv = (
  instanceId: string,
  itemId: string,
  extra: Partial<InventoryItem> = {}
): InventoryItem => ({
  instanceId,
  itemId,
  obtainedAt: 1000,
  ...extra,
});

function makeCharacter(overrides: Partial<Character> = {}): Character {
  return {
    ownerUid: 'uid-1',
    name: 'Hero',
    level: 2,
    xp: 40,
    hp: 80,
    maxHp: 100,
    gold: 500,
    unspentPoints: 1,
    stats: { a: 0, b: 0, c: 2, d: 2 },
    skills: { algebra: 5, functions: 3, geometry: 2, probabilityAndStatistics: 1, calculus: 0 },
    inventory: [
      inv('inv-sword-1', 'sword_iron', { durability: 6, maxDurability: 10 }),
      inv('inv-sword-2', 'sword_bronze', { durability: 8, maxDurability: 8 }),
      inv('inv-sword-broken', 'sword_bronze', { durability: 0, maxDurability: 8 }),
      inv('inv-shield-1', 'shield_wood'),
      inv('inv-pot-1', 'potion_small'),
      inv('inv-focus-1', 'potion_focus'),
      inv('inv-candy-1', 'rare_candy'),
      inv('inv-gift-1', 'gift_gold_bounty', { customData: { goldAmount: 75, title: 'Bonus Pouch' } }),
    ],
    equipment: { mainHand: 'inv-sword-1', offHand: 'inv-shield-1', armor: null, head: null },
    runId: 'run-1',
    completedStoryEvents: [],
    unlockedContinents: [],
    encounterWins: {},
    storyFlags: [],
    pendingProgressionFlags: [],
    pkmStudentId: 'ALU-100',
    pkmAchievements: {},
    ...overrides,
  };
}

function makeEncounter(overrides: Partial<EncounterDoc & { id: string }> = {}): EncounterDoc & { id: string } {
  return {
    id: 'enc-1',
    locationId: 'loc-1',
    subAreaId: 'sub-1',
    foeId: 'foe-1',
    questionTag: 'algebra',
    encounterType: 'battle',
    title: 'Algebra Goblin',
    winRewardXp: 60,
    winRewardGold: 100,
    winRewardItems: ['potion_small'],
    winRewardSkills: { algebra: 2 },
    winRewardStoryFlag: 'flag_goblin',
    pkmActivityId: 'act_goblin',
    ...overrides,
  };
}

const SAMPLE_FOE: FoeDoc = { id: 'foe-1', name: 'Goblin', maxHp: 50, attackDamage: 10 };

function makeActiveLock(overrides: Partial<ActiveBattleLock> = {}, ts = 1_700_000_000_000): ActiveBattleLock {
  return {
    battleId: 'battle-A',
    runId: 'run-1',
    encounterId: 'enc-1',
    acquiredAt: ts,
    renewedAt: ts,
    ...overrides,
  };
}

function makePersistWithLock(store: FakeTxFirestore) {
  return async (params: {
    battleId: string;
    expectedRunId: string | null;
    outcome: 'win' | 'loss' | 'escape';
    updates: Record<string, unknown>;
  }) => {
    let captured: ReturnType<typeof buildBattleResolutionTransaction>['result'] | null = null;
    const res = await store.updateIfRunMatches(params.expectedRunId, (currentData) => {
      const step = buildBattleResolutionTransaction(currentData, {
        battleId: params.battleId,
        expectedRunId: params.expectedRunId,
        outcome: params.outcome,
        updates: params.updates,
        buildDeleteField: del,
        serverTimestamp: () => SERVER_TS,
      });
      captured = step.result;
      return step.ok ? { data: step.data, result: step.result } : null;
    });
    if (res.result) return res.result as ReturnType<typeof buildBattleResolutionTransaction>['result'];
    return captured!;
  };
}

function simulateRareCandyTx(store: FakeTxFirestore, expectedRunId: string | null, instanceId: string) {
  return store.runTx(async (tx) => {
    const snap = await tx.get({});
    if (!snap.exists()) return null;
    const currentData = snap.data() as unknown as Character;
    const actualRunId = currentData.runId ?? null;
    if (expectedRunId !== actualRunId) {
      throw new StaleRunError('stale_run', expectedRunId, actualRunId);
    }
    const lockCheck = checkBattleLockForExternalOp(
      currentData as unknown as Record<string, unknown>,
      store.lockCtx()
    );
    if (!lockCheck.allowed) {
      return { blocked: true as const, message: lockCheck.message };
    }
    const currentInv = Array.isArray(currentData.inventory) ? currentData.inventory : [];
    if (!currentInv.some((i) => i.instanceId === instanceId)) return null;

    const progression = resolveRareCandyProgression({
      level: currentData.level || 1,
      xp: currentData.xp || 0,
      baseMaxHp: currentData.maxHp || 0,
      currentHp: currentData.hp ?? currentData.maxHp ?? 0,
      unspentPoints: currentData.unspentPoints,
      equipment: currentData.equipment,
      inventory: currentInv,
      gameItems: GAME_ITEMS,
    });
    let nextInventory = currentInv.filter((i) => i.instanceId !== instanceId);
    const missingMilestones = currentData.pkmStudentId
      ? getMissingLevelMilestoneAchievements(progression.newLevel, currentData.pkmStudentId, currentData.pkmAchievements || {})
      : {};
    if (Object.keys(missingMilestones).length > 0) {
      nextInventory = ensureAchievementLogItem(nextInventory);
    }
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
    tx.update({}, candyUpdates);
    return { blocked: false as const, progression, nextInventory, updatedAchievements: mergePkmAchievements(currentData.pkmAchievements, null, missingMilestones) };
  });
}

/* -------------------------------------------------------------------------- */
/*  Test Runner                                                               */
/* -------------------------------------------------------------------------- */

let passed = 0;
let failed = 0;
const failures: string[] = [];

async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
  } catch (err) {
    failed++;
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function main() {
  /* ======================================================================== */
  /*  GRUPO A — Ciclo de vida básico del bloqueo y adquisición (A01–A12)      */
  /* ======================================================================== */

  await test('A01: generateBattleId generates unique UUID-like identifiers', () => {
    const ids = new Set(Array.from({ length: 50 }, () => generateBattleId()));
    assert.equal(ids.size, 50);
    for (const id of ids) assert.ok(id.length >= 16);
  });

  await test('A02: Acquire succeeds when no lock exists and stores activeBattleLock with runId/encounterId/timestamps', async () => {
    const store = new FakeTxFirestore(makeCharacter() as unknown as Record<string, unknown>, 1000);
    const res = await store.updateIfRunMatches('run-1', (data) => {
      const step = buildAcquireBattleLockTransaction(data, {
        battleId: 'b-1',
        encounterId: 'enc-1',
        expectedRunId: 'run-1',
        serverTimestamp: () => SERVER_TS,
        nowMs: store.nowMs,
      });
      return step.ok ? { data: step.data, result: step.result } : null;
    });
    assert.equal(res.applied, true);
    const lock = store.getDoc()?.activeBattleLock as ActiveBattleLock;
    assert.equal(lock.battleId, 'b-1');
    assert.equal(lock.runId, 'run-1');
    assert.equal(lock.encounterId, 'enc-1');
    assert.equal(lock.acquiredAt, 1000);
    assert.equal(lock.renewedAt, 1000);
  });

  await test('A03: Acquire returns authoritative characterSnapshot from live tx data', async () => {
    const store = new FakeTxFirestore(makeCharacter({ gold: 777, hp: 65 }) as unknown as Record<string, unknown>, 2000);
    const res = await store.updateIfRunMatches('run-1', (data) => {
      const step = buildAcquireBattleLockTransaction(data, {
        battleId: 'b-2',
        encounterId: 'enc-1',
        expectedRunId: 'run-1',
        serverTimestamp: () => SERVER_TS,
        nowMs: store.nowMs,
      });
      return step.ok ? { data: step.data, result: step.result } : null;
    });
    assert.equal(res.result?.characterSnapshot.gold, 777);
    assert.equal(res.result?.characterSnapshot.hp, 65);
    assert.equal(res.result?.characterSnapshot.activeBattleLock?.battleId, 'b-2');
  });

  await test('A04: Acquire rejects second simultaneous battle while active lock exists', async () => {
    const store = new FakeTxFirestore(makeCharacter({ activeBattleLock: makeActiveLock({}, 5000) }) as unknown as Record<string, unknown>, 10000);
    let reason = '';
    let message = '';
    const res = await store.updateIfRunMatches('run-1', (data) => {
      const step = buildAcquireBattleLockTransaction(data, {
        battleId: 'battle-B',
        encounterId: 'enc-2',
        expectedRunId: 'run-1',
        serverTimestamp: () => SERVER_TS,
        nowMs: store.nowMs,
      });
      if (!step.ok) { reason = step.reason; message = step.message; return null; }
      return { data: step.data, result: step.result };
    });
    assert.equal(res.applied, false);
    assert.equal(reason, 'battle_already_active');
    assert.equal(message, BATTLE_LOCK_START_BLOCKED_MSG);
    assert.equal((store.getDoc()?.activeBattleLock as ActiveBattleLock).battleId, 'battle-A');
  });

  await test('A05: Acquire rejects battle when pendingProgressionFlags is non-empty', async () => {
    const store = new FakeTxFirestore(makeCharacter({ pendingProgressionFlags: ['flag_boss'] }) as unknown as Record<string, unknown>);
    let reason = '';
    const res = await store.updateIfRunMatches('run-1', (data) => {
      const step = buildAcquireBattleLockTransaction(data, {
        battleId: 'b-3',
        encounterId: 'enc-1',
        expectedRunId: 'run-1',
        serverTimestamp: () => SERVER_TS,
        nowMs: store.nowMs,
      });
      if (!step.ok) { reason = step.reason; assert.equal(step.message, BATTLE_LOCK_PENDING_PROGRESSION_MSG); return null; }
      return { data: step.data, result: step.result };
    });
    assert.equal(res.applied, false);
    assert.equal(reason, 'pending_progression');
    assert.equal(store.getDoc()?.activeBattleLock, undefined);
  });

  await test('A06: Acquire rejects battle when live HP is 0 even if local state had HP > 0', async () => {
    const store = new FakeTxFirestore(makeCharacter({ hp: 0 }) as unknown as Record<string, unknown>);
    let reason = '';
    const res = await store.updateIfRunMatches('run-1', (data) => {
      const step = buildAcquireBattleLockTransaction(data, {
        battleId: 'b-4',
        encounterId: 'enc-1',
        expectedRunId: 'run-1',
        serverTimestamp: () => SERVER_TS,
        nowMs: store.nowMs,
      });
      if (!step.ok) { reason = step.reason; assert.equal(step.message, BATTLE_LOCK_NO_HP_MSG); return null; }
      return { data: step.data, result: step.result };
    });
    assert.equal(res.applied, false);
    assert.equal(reason, 'no_hp');
  });

  await test('A07: Acquire rejects stale runId via updateCharacterIfRunMatchesCore', async () => {
    const store = new FakeTxFirestore(makeCharacter({ runId: 'run-new' }) as unknown as Record<string, unknown>);
    await assert.rejects(
      () => store.updateIfRunMatches('run-old', (data) => {
        const step = buildAcquireBattleLockTransaction(data, {
          battleId: 'b-5',
          encounterId: 'enc-1',
          expectedRunId: 'run-old',
          serverTimestamp: () => SERVER_TS,
          nowMs: store.nowMs,
        });
        return step.ok ? { data: step.data, result: step.result } : null;
      }),
      (err) => isStaleRunError(err)
    );
    assert.equal(store.getDoc()?.activeBattleLock, undefined);
  });

  await test('A08: Acquire supports legacy characters with null/missing runId', async () => {
    const store = new FakeTxFirestore(makeCharacter({ runId: undefined }) as unknown as Record<string, unknown>, 3000);
    const res = await store.updateIfRunMatches(null, (data) => {
      const step = buildAcquireBattleLockTransaction(data, {
        battleId: 'b-legacy',
        encounterId: 'enc-1',
        expectedRunId: null,
        serverTimestamp: () => SERVER_TS,
        nowMs: store.nowMs,
      });
      return step.ok ? { data: step.data, result: step.result } : null;
    });
    assert.equal(res.applied, true);
    assert.equal((store.getDoc()?.activeBattleLock as ActiveBattleLock).runId, null);
  });

  await test('A09: Acquire replaces an expired lock atomically and flags replacedExpiredLock=true', async () => {
    const store = new FakeTxFirestore(
      makeCharacter({ activeBattleLock: makeActiveLock({ battleId: 'old-b' }, 1000) }) as unknown as Record<string, unknown>,
      1000 + BATTLE_LOCK_TTL_MS
    );
    const res = await store.updateIfRunMatches('run-1', (data) => {
      const step = buildAcquireBattleLockTransaction(data, {
        battleId: 'new-b',
        encounterId: 'enc-2',
        expectedRunId: 'run-1',
        serverTimestamp: () => SERVER_TS,
        nowMs: store.nowMs,
      });
      return step.ok ? { data: step.data, result: step.result } : null;
    });
    assert.equal(res.applied, true);
    assert.equal(res.result?.replacedExpiredLock, true);
    assert.equal((store.getDoc()?.activeBattleLock as ActiveBattleLock).battleId, 'new-b');
  });

  await test('A10: Release conditionally deletes lock strictly for matching owner', async () => {
    const store = new FakeTxFirestore(makeCharacter({ activeBattleLock: makeActiveLock({ battleId: 'b-own' }) }) as unknown as Record<string, unknown>);
    const wrong = await store.updateIfRunMatches('run-1', (data) => {
      const step = buildReleaseBattleLockTransaction(data, { battleId: 'other-b', expectedRunId: 'run-1', buildDeleteField: del });
      return step.ok ? { data: step.data, result: step.result } : null;
    });
    assert.equal(wrong.applied, false);
    assert.equal((store.getDoc()?.activeBattleLock as ActiveBattleLock).battleId, 'b-own');

    const right = await store.updateIfRunMatches('run-1', (data) => {
      const step = buildReleaseBattleLockTransaction(data, { battleId: 'b-own', expectedRunId: 'run-1', buildDeleteField: del });
      return step.ok ? { data: step.data, result: step.result } : null;
    });
    assert.equal(right.applied, true);
    assert.equal(store.getDoc()?.activeBattleLock, undefined);
  });

  await test('A11: Malformed or partial activeBattleLock is safely treated as none', () => {
    assert.equal(evaluateBattleLock(null, 1000).status, 'none');
    assert.equal(evaluateBattleLock({}, 1000).status, 'none');
    assert.equal(evaluateBattleLock({ battleId: 'only-id' }, 1000).status, 'none');
    assert.equal(evaluateBattleLock('bad-string', 1000).status, 'none');
  });

  await test('A12: Pending/unmaterialized serverTimestamp on lock is treated conservatively as active', () => {
    const ev = evaluateBattleLock(
      { battleId: 'pending-b', runId: 'run-1', encounterId: 'enc-1', acquiredAt: { _methodName: 'serverTimestamp' }, renewedAt: null },
      1_700_000_000_000
    );
    assert.equal(ev.status, 'active');
    assert.equal(ev.remainingMs, BATTLE_LOCK_TTL_MS);
  });

  /* ======================================================================== */
  /*  GRUPO B — Bloqueo de mutaciones incompatibles (B01–B16)                 */
  /* ======================================================================== */

  const lockedChar = () => makeCharacter({ activeBattleLock: makeActiveLock({}, 10_000) });

  await test('B01: Shop Buy blocked while battle lock is active', async () => {
    const store = new FakeTxFirestore(lockedChar() as unknown as Record<string, unknown>, 20_000);
    const out = buildBuyItemTransaction(store.getDoc()!, {
      item: GAME_ITEMS.potion_small,
      newItem: inv('new-pot', 'potion_small'),
      battleLock: store.lockCtx(),
    });
    assert.equal(out.ok, false);
    if (!out.ok) { assert.equal(out.reason, 'battle_in_progress'); assert.equal(out.message, BATTLE_LOCK_INVENTORY_BLOCKED_MSG); }
  });

  await test('B02: Shop Sell blocked while battle lock is active', () => {
    const out = buildSellItemTransaction(lockedChar() as unknown as Record<string, unknown>, {
      instanceId: 'inv-sword-2',
      gameItems: GAME_ITEMS,
      battleLock: { nowMs: 20_000, buildDeleteField: del },
    });
    assert.equal(out.ok, false);
    if (!out.ok) assert.equal(out.reason, 'battle_in_progress');
  });

  await test('B03: Shop Repair blocked while battle lock is active', () => {
    const out = buildRepairItemTransaction(lockedChar() as unknown as Record<string, unknown>, {
      instanceId: 'inv-sword-1',
      gameItems: GAME_ITEMS,
      battleLock: { nowMs: 20_000, buildDeleteField: del },
    });
    assert.equal(out.ok, false);
    if (!out.ok) assert.equal(out.reason, 'battle_in_progress');
  });

  await test('B04: Shop Sell broken weapon for scrap blocked while battle lock is active', () => {
    const out = buildSellItemTransaction(lockedChar() as unknown as Record<string, unknown>, {
      instanceId: 'inv-sword-broken',
      gameItems: GAME_ITEMS,
      battleLock: { nowMs: 20_000, buildDeleteField: del },
    });
    assert.equal(out.ok, false);
    if (!out.ok) assert.equal(out.reason, 'battle_in_progress');
  });

  await test('B05: Character Equip blocked while battle lock is active', () => {
    const out = buildEquipItemTransaction(lockedChar() as unknown as Record<string, unknown>, {
      instanceId: 'inv-sword-2',
      gameItems: GAME_ITEMS,
      battleLock: { nowMs: 20_000, buildDeleteField: del },
    });
    assert.equal(out.ok, false);
    if (!out.ok) assert.equal(out.reason, 'battle_in_progress');
  });

  await test('B06: Character Unequip blocked while battle lock is active', () => {
    const out = buildUnequipItemTransaction(lockedChar() as unknown as Record<string, unknown>, {
      slot: 'mainHand',
      gameItems: GAME_ITEMS,
      battleLock: { nowMs: 20_000, buildDeleteField: del },
    });
    assert.equal(out.ok, false);
    if (!out.ok) assert.equal(out.reason, 'battle_in_progress');
  });

  await test('B07: Character Sell blocked while battle lock is active', () => {
    const out = buildSellItemTransaction(lockedChar() as unknown as Record<string, unknown>, {
      instanceId: 'inv-pot-1',
      gameItems: GAME_ITEMS,
      requireDefinition: true,
      battleLock: { nowMs: 20_000, buildDeleteField: del },
    });
    assert.equal(out.ok, false);
    if (!out.ok) assert.equal(out.reason, 'battle_in_progress');
  });

  await test('B08: Character Healing Potion blocked while battle lock is active', () => {
    const out = buildConsumePotionTransaction(lockedChar() as unknown as Record<string, unknown>, {
      instanceId: 'inv-pot-1',
      gameItems: GAME_ITEMS,
      battleLock: { nowMs: 20_000, buildDeleteField: del },
    });
    assert.equal(out.ok, false);
    if (!out.ok) assert.equal(out.reason, 'battle_in_progress');
  });

  await test('B09: Character Gift/Gold Pouch blocked while battle lock is active', () => {
    const out = buildConsumeGiftTransaction(lockedChar() as unknown as Record<string, unknown>, {
      instanceId: 'inv-gift-1',
      itemId: 'gift_gold_bounty',
      gameItems: GAME_ITEMS,
      battleLock: { nowMs: 20_000, buildDeleteField: del },
    });
    assert.equal(out.ok, false);
    if (!out.ok) assert.equal(out.reason, 'battle_in_progress');
  });

  await test('B10: Character Rare Candy blocked inside transaction while battle lock is active (no XP/level/item loss)', async () => {
    const store = new FakeTxFirestore(lockedChar() as unknown as Record<string, unknown>, 20_000);
    const res = await simulateRareCandyTx(store, 'run-1', 'inv-candy-1');
    assert.equal(res?.blocked, true);
    assert.equal(store.commitCount, 0);
    const live = store.getDoc() as unknown as Character;
    assert.equal(live.level, 2);
    assert.equal(live.xp, 40);
    assert.ok(live.inventory.some((i) => i.instanceId === 'inv-candy-1'));
  });

  await test('B11: Auto Achievement Log sync blocked silently while battle lock is active', () => {
    const out = buildAchievementLogSyncTransaction(lockedChar() as unknown as Record<string, unknown>, {
      battleLock: { nowMs: 20_000, buildDeleteField: del },
    });
    assert.equal(out.ok, false);
    if (!out.ok) assert.equal(out.reason, 'battle_in_progress');
  });

  await test('B12: handleSavePkmId (buildSavePkmIdTransaction) blocked while battle lock is active', () => {
    const out = buildSavePkmIdTransaction(lockedChar() as unknown as Record<string, unknown>, {
      pkmStudentId: 'ALU-999',
      battleLock: { nowMs: 20_000, buildDeleteField: del },
    });
    assert.equal(out.ok, false);
    if (!out.ok) assert.equal(out.reason, 'battle_in_progress');
  });

  await test('B13: buildSavePkmIdTransaction uses live currentData instead of stale React snapshot when unlocked', () => {
    const liveDoc = makeCharacter({
      pkmStudentId: 'OLD-ID',
      level: 5,
      inventory: [inv('live-loot', 'sword_iron')],
      pkmAchievements: {
        act_1: { activityId: 'act_1', activityName: 'Quest 1', code: generatePkmRewardCode('OLD-ID', 'act_1'), earnedAt: 100 },
      },
    });
    const out = buildSavePkmIdTransaction(liveDoc as unknown as Record<string, unknown>, {
      pkmStudentId: 'NEW-ID',
      battleLock: { nowMs: 20_000, buildDeleteField: del },
    });
    assert.equal(out.ok, true);
    if (out.ok) {
      assert.equal(out.result.pkmStudentId, 'NEW-ID');
      assert.ok(out.result.newInventory.some((i) => i.instanceId === 'live-loot'));
      assert.ok(out.result.newInventory.some((i) => i.itemId === ACHIEVEMENT_LOG_ITEM_ID));
      assert.equal(out.result.pkmAchievements.act_1.code, generatePkmRewardCode('NEW-ID', 'act_1'));
    }
  });

  await test('B14: buildSavePkmIdTransaction rejects empty/whitespace PKM ID', () => {
    const out = buildSavePkmIdTransaction(makeCharacter() as unknown as Record<string, unknown>, {
      pkmStudentId: '   ',
      battleLock: { nowMs: 20_000, buildDeleteField: del },
    });
    assert.equal(out.ok, false);
    if (!out.ok) assert.equal(out.reason, 'invalid_pkm_id');
  });

  await test('B15: External operations succeed normally when lock is absent', () => {
    const out = buildBuyItemTransaction(makeCharacter() as unknown as Record<string, unknown>, {
      item: GAME_ITEMS.potion_small,
      newItem: inv('bought-1', 'potion_small'),
      battleLock: { nowMs: 20_000, buildDeleteField: del },
    });
    assert.equal(out.ok, true);
    if (out.ok) {
      assert.equal(out.result.newGold, 470);
      assert.ok(!('activeBattleLock' in out.data));
    }
  });

  await test('B16: Lock check rejects before pending_progression or insufficient_gold leaks', () => {
    const char = lockedChar();
    char.gold = 0;
    const out = buildBuyItemTransaction(char as unknown as Record<string, unknown>, {
      item: GAME_ITEMS.sword_iron,
      newItem: inv('x', 'sword_iron'),
      battleLock: { nowMs: 20_000, buildDeleteField: del },
    });
    assert.equal(out.ok, false);
    if (!out.ok) assert.equal(out.reason, 'battle_in_progress');
  });

  /* ======================================================================== */
  /*  GRUPO C — Renovación, TTL y recuperación abandonada (C01–C16)           */
  /* ======================================================================== */

  await test('C01: Renewal timing constants are 60s renew / 180s TTL (3x safety factor)', () => {
    assert.equal(BATTLE_LOCK_RENEW_INTERVAL_MS, 60_000);
    assert.equal(BATTLE_LOCK_TTL_MS, 180_000);
    assert.equal(BATTLE_LOCK_TTL_MS / BATTLE_LOCK_RENEW_INTERVAL_MS, 3);
  });

  await test('C02: Renew updates ONLY activeBattleLock.renewedAt without touching inventory/HP/gold', async () => {
    const store = new FakeTxFirestore(makeCharacter({ activeBattleLock: makeActiveLock({}, 1000) }) as unknown as Record<string, unknown>, 61_000);
    const res = await store.updateIfRunMatches('run-1', (data) => {
      const step = buildRenewBattleLockTransaction(data, {
        battleId: 'battle-A',
        expectedRunId: 'run-1',
        serverTimestamp: () => SERVER_TS,
      });
      return step.ok ? { data: step.data, result: step.result } : null;
    });
    assert.equal(res.applied, true);
    assert.deepEqual(Object.keys(store.lastUpdates!), ['activeBattleLock.renewedAt']);
    const live = store.getDoc() as unknown as Character;
    assert.equal(live.activeBattleLock?.renewedAt, 61_000);
    assert.equal(live.activeBattleLock?.acquiredAt, 1000);
    assert.equal(live.gold, 500);
  });

  await test('C03: Long active battle (>10 min) keeps lock alive across repeated renewals', async () => {
    const store = new FakeTxFirestore(makeCharacter({ activeBattleLock: makeActiveLock({}, 0) }) as unknown as Record<string, unknown>, 0);
    for (let t = 60_000; t <= 660_000; t += 60_000) {
      store.nowMs = t;
      const res = await store.updateIfRunMatches('run-1', (data) => {
        const step = buildRenewBattleLockTransaction(data, {
          battleId: 'battle-A',
          expectedRunId: 'run-1',
          serverTimestamp: () => SERVER_TS,
        });
        return step.ok ? { data: step.data, result: step.result } : null;
      });
      assert.equal(res.applied, true);
      assert.equal(evaluateBattleLock(store.getDoc()?.activeBattleLock, t + 10_000).status, 'active');
    }
  });

  await test('C04: Lock stays active at TTL - 1ms', () => {
    const ev = evaluateBattleLock(makeActiveLock({}, 1000), 1000 + BATTLE_LOCK_TTL_MS - 1);
    assert.equal(ev.status, 'active');
    assert.equal(ev.remainingMs, 1);
  });

  await test('C05: Lock expires exactly at TTL boundary (elapsed === TTL)', () => {
    const ev = evaluateBattleLock(makeActiveLock({}, 1000), 1000 + BATTLE_LOCK_TTL_MS);
    assert.equal(ev.status, 'expired');
    assert.equal(ev.remainingMs, 0);
  });

  await test('C06: Lock uses renewedAt over acquiredAt when computing expiration', () => {
    const ev = evaluateBattleLock(makeActiveLock({ acquiredAt: 0, renewedAt: 120_000 }, 0), 200_000);
    assert.equal(ev.status, 'active');
    assert.equal(ev.remainingMs, 100_000);
  });

  await test('C07: Expired lock is cleared atomically during Shop Buy', async () => {
    const store = new FakeTxFirestore(
      makeCharacter({ activeBattleLock: makeActiveLock({}, 1000) }) as unknown as Record<string, unknown>,
      1000 + BATTLE_LOCK_TTL_MS + 5000
    );
    const res = await store.updateIfRunMatches('run-1', (data) => {
      const step = buildBuyItemTransaction(data, {
        item: GAME_ITEMS.potion_small,
        newItem: inv('after-ttl', 'potion_small'),
        battleLock: store.lockCtx(),
      });
      return step.ok ? { data: step.data, result: step.result } : null;
    });
    assert.equal(res.applied, true);
    assert.equal(store.getDoc()?.activeBattleLock, undefined);
    assert.equal((store.getDoc() as unknown as Character).gold, 470);
  });

  await test('C08: Expired lock is cleared atomically during Shop Sell', async () => {
    const store = new FakeTxFirestore(
      makeCharacter({ activeBattleLock: makeActiveLock({}, 1000) }) as unknown as Record<string, unknown>,
      1000 + BATTLE_LOCK_TTL_MS + 1
    );
    const res = await store.updateIfRunMatches('run-1', (data) => {
      const step = buildSellItemTransaction(data, {
        instanceId: 'inv-sword-2',
        gameItems: GAME_ITEMS,
        battleLock: store.lockCtx(),
      });
      return step.ok ? { data: step.data, result: step.result } : null;
    });
    assert.equal(res.applied, true);
    assert.equal(store.getDoc()?.activeBattleLock, undefined);
  });

  await test('C09: Expired lock is cleared atomically during Shop Repair', async () => {
    const store = new FakeTxFirestore(
      makeCharacter({ activeBattleLock: makeActiveLock({}, 1000) }) as unknown as Record<string, unknown>,
      1000 + BATTLE_LOCK_TTL_MS + 1
    );
    const res = await store.updateIfRunMatches('run-1', (data) => {
      const step = buildRepairItemTransaction(data, {
        instanceId: 'inv-sword-1',
        gameItems: GAME_ITEMS,
        battleLock: store.lockCtx(),
      });
      return step.ok ? { data: step.data, result: step.result } : null;
    });
    assert.equal(res.applied, true);
    assert.equal(store.getDoc()?.activeBattleLock, undefined);
  });

  await test('C10: Expired lock is cleared atomically during Rare Candy tx', async () => {
    const store = new FakeTxFirestore(
      makeCharacter({ activeBattleLock: makeActiveLock({}, 1000) }) as unknown as Record<string, unknown>,
      1000 + BATTLE_LOCK_TTL_MS + 1
    );
    const res = await simulateRareCandyTx(store, 'run-1', 'inv-candy-1');
    assert.equal(res?.blocked, false);
    assert.equal(store.getDoc()?.activeBattleLock, undefined);
    assert.equal((store.getDoc() as unknown as Character).level, 3);
  });

  await test('C11: Expired lock is cleared atomically during buildSavePkmIdTransaction', async () => {
    const store = new FakeTxFirestore(
      makeCharacter({ activeBattleLock: makeActiveLock({}, 1000) }) as unknown as Record<string, unknown>,
      1000 + BATTLE_LOCK_TTL_MS + 1
    );
    const res = await store.updateIfRunMatches('run-1', (data) => {
      const step = buildSavePkmIdTransaction(data, { pkmStudentId: 'ALU-200', battleLock: store.lockCtx() });
      return step.ok ? { data: step.data, result: step.result } : null;
    });
    assert.equal(res.applied, true);
    assert.equal(store.getDoc()?.activeBattleLock, undefined);
  });

  await test('C12: Expired lock is cleared atomically during Achievement Log sync', async () => {
    const store = new FakeTxFirestore(
      makeCharacter({ activeBattleLock: makeActiveLock({}, 1000) }) as unknown as Record<string, unknown>,
      1000 + BATTLE_LOCK_TTL_MS + 1
    );
    const res = await store.updateIfRunMatches('run-1', (data) => {
      const step = buildAchievementLogSyncTransaction(data, { battleLock: store.lockCtx() });
      return step.ok ? { data: step.data, result: step.result } : null;
    });
    assert.equal(res.applied, true);
    assert.equal(store.getDoc()?.activeBattleLock, undefined);
  });

  await test('C13: Renew fails with ownership_lost after another tab cleared expired lock', async () => {
    const store = new FakeTxFirestore(makeCharacter({ activeBattleLock: null }) as unknown as Record<string, unknown>, 300_000);
    let reason = '';
    const res = await store.updateIfRunMatches('run-1', (data) => {
      const step = buildRenewBattleLockTransaction(data, {
        battleId: 'battle-A',
        expectedRunId: 'run-1',
        serverTimestamp: () => SERVER_TS,
      });
      if (!step.ok) { reason = step.reason; return null; }
      return { data: step.data, result: step.result };
    });
    assert.equal(res.applied, false);
    assert.equal(reason, 'ownership_lost');
  });

  await test('C14: Renew fails with ownership_lost after another battle replaced expired lock', async () => {
    const store = new FakeTxFirestore(
      makeCharacter({ activeBattleLock: makeActiveLock({ battleId: 'battle-B' }, 200_000) }) as unknown as Record<string, unknown>,
      250_000
    );
    let reason = '';
    const res = await store.updateIfRunMatches('run-1', (data) => {
      const step = buildRenewBattleLockTransaction(data, {
        battleId: 'battle-A',
        expectedRunId: 'run-1',
        serverTimestamp: () => SERVER_TS,
      });
      if (!step.ok) { reason = step.reason; return null; }
      return { data: step.data, result: step.result };
    });
    assert.equal(res.applied, false);
    assert.equal(reason, 'ownership_lost');
    assert.equal((store.getDoc()?.activeBattleLock as ActiveBattleLock).battleId, 'battle-B');
  });

  await test('C15: Renew succeeds after prolonged suspension if NO concurrent operation cleared or replaced the lock', async () => {
    const store = new FakeTxFirestore(
      makeCharacter({ activeBattleLock: makeActiveLock({ battleId: 'battle-A' }, 1000) }) as unknown as Record<string, unknown>,
      600_000
    );
    const res = await store.updateIfRunMatches('run-1', (data) => {
      const step = buildRenewBattleLockTransaction(data, {
        battleId: 'battle-A',
        expectedRunId: 'run-1',
        serverTimestamp: () => SERVER_TS,
      });
      return step.ok ? { data: step.data, result: step.result } : null;
    });
    assert.equal(res.applied, true);
    assert.equal((store.getDoc()?.activeBattleLock as ActiveBattleLock).renewedAt, 600_000);
  });

  await test('C16: extractTimestampMs handles Firestore Timestamp, {seconds,nanoseconds}, Date, number, and null', () => {
    assert.equal(extractTimestampMs(12345), 12345);
    assert.equal(extractTimestampMs(new Date(54321)), 54321);
    assert.equal(extractTimestampMs({ toMillis: () => 99999 }), 99999);
    assert.equal(extractTimestampMs({ seconds: 10, nanoseconds: 500_000_000 }), 10_500);
    assert.equal(extractTimestampMs({ _methodName: 'serverTimestamp' }), null);
    assert.equal(extractTimestampMs(NaN), null);
  });

  /* ======================================================================== */
  /*  GRUPO D — Resolución atómica, idempotencia y pérdida propiedad (D01–D14)*/
  /* ======================================================================== */

  await test('D01: Win resolution atomically writes rewards, releases lock, and stores lastResolvedBattle', async () => {
    const char = makeCharacter({ activeBattleLock: makeActiveLock({ battleId: 'b-win' }, 1000) });
    const store = new FakeTxFirestore(char as unknown as Record<string, unknown>, 5000);
    const guard = createBattleResolutionGuard();
    guard.startNewBattle();
    let committed = false;

    const result = await runTerminalWinResolution({
      guard,
      character: char,
      encounter: makeEncounter(),
      primaryFoe: SAMPLE_FOE,
      gameItems: GAME_ITEMS,
      battleInventory: char.inventory,
      consumedPotionInstanceIds: ['inv-pot-1'],
      playerHp: 50,
      battleId: 'b-win',
      buildIncrement: inc,
      buildArrayUnion: union,
      persist: async () => { throw new Error('legacy persist must not be called'); },
      persistWithLock: makePersistWithLock(store),
      onCommitted: () => { committed = true; },
    });
    assert.equal(result.committed, true);
    assert.equal(committed, true);
    const live = store.getDoc() as unknown as Character;
    assert.equal(live.activeBattleLock, undefined);
    assert.equal(live.lastResolvedBattle?.battleId, 'b-win');
    assert.equal(live.lastResolvedBattle?.outcome, 'win');
    assert.equal(live.gold, 600);
    assert.equal(live.encounterWins?.['enc-1'], 1);
  });

  await test('D02: Loss resolution atomically applies penalty, releases lock, and stores lastResolvedBattle', async () => {
    const char = makeCharacter({ activeBattleLock: makeActiveLock({ battleId: 'b-loss' }, 1000) });
    const store = new FakeTxFirestore(char as unknown as Record<string, unknown>, 5000);
    const guard = createBattleResolutionGuard();
    guard.startNewBattle();

    const result = await runTerminalLossResolution({
      guard,
      character: char,
      battleInventory: char.inventory,
      consumedPotionInstanceIds: [],
      restoredHp: 120,
      reason: 'Defeated!',
      battleId: 'b-loss',
      buildIncrement: inc,
      persist: async () => { throw new Error('legacy persist must not be called'); },
      persistWithLock: makePersistWithLock(store),
    });
    assert.equal(result.committed, true);
    const live = store.getDoc() as unknown as Character;
    assert.equal(live.activeBattleLock, undefined);
    assert.equal(live.lastResolvedBattle?.battleId, 'b-loss');
    assert.equal(live.lastResolvedBattle?.outcome, 'loss');
    assert.equal(live.gold, 400);
    assert.equal(live.hp, 120);
  });

  await test('D03: Escape resolution atomically saves HP/wear, releases lock, and stores lastResolvedBattle', async () => {
    const char = makeCharacter({ activeBattleLock: makeActiveLock({ battleId: 'b-esc' }, 1000) });
    const store = new FakeTxFirestore(char as unknown as Record<string, unknown>, 5000);
    const guard = createBattleResolutionGuard();
    guard.startNewBattle();

    const result = await runTerminalEscapeResolution({
      guard,
      character: char,
      battleInventory: char.inventory,
      consumedPotionInstanceIds: ['inv-pot-1'],
      playerHp: 33,
      battleId: 'b-esc',
      persist: async () => { throw new Error('legacy persist must not be called'); },
      persistWithLock: makePersistWithLock(store),
    });
    assert.equal(result.committed, true);
    const live = store.getDoc() as unknown as Character;
    assert.equal(live.activeBattleLock, undefined);
    assert.equal(live.lastResolvedBattle?.battleId, 'b-esc');
    assert.equal(live.lastResolvedBattle?.outcome, 'escape');
    assert.equal(live.hp, 33);
    assert.ok(!live.inventory.some((i) => i.instanceId === 'inv-pot-1'));
  });

  await test('D04: Duplicate retry after commit returns already_resolved with zero double rewards', async () => {
    const char = makeCharacter({ activeBattleLock: makeActiveLock({ battleId: 'b-dup' }, 1000) });
    const store = new FakeTxFirestore(char as unknown as Record<string, unknown>, 5000);
    const persistWithLock = makePersistWithLock(store);
    const g1 = createBattleResolutionGuard();
    g1.startNewBattle();
    await runTerminalWinResolution({
      guard: g1,
      character: char,
      encounter: makeEncounter(),
      primaryFoe: SAMPLE_FOE,
      gameItems: GAME_ITEMS,
      battleInventory: char.inventory,
      consumedPotionInstanceIds: [],
      playerHp: 80,
      battleId: 'b-dup',
      buildIncrement: inc,
      buildArrayUnion: union,
      persist: async () => {},
      persistWithLock,
    });
    const goldAfterFirst = (store.getDoc() as unknown as Character).gold;
    const winsAfterFirst = (store.getDoc() as unknown as Character).encounterWins?.['enc-1'];

    const g2 = createBattleResolutionGuard();
    g2.startNewBattle();
    let alreadyResolvedCalled = false;
    let committedCalled = false;
    const second = await runTerminalWinResolution({
      guard: g2,
      character: char,
      encounter: makeEncounter(),
      primaryFoe: SAMPLE_FOE,
      gameItems: GAME_ITEMS,
      battleInventory: char.inventory,
      consumedPotionInstanceIds: [],
      playerHp: 80,
      battleId: 'b-dup',
      buildIncrement: inc,
      buildArrayUnion: union,
      persist: async () => {},
      persistWithLock,
      onCommitted: () => { committedCalled = true; },
      onAlreadyResolved: () => { alreadyResolvedCalled = true; },
    });
    assert.equal(second.reason, 'already_resolved');
    assert.equal(second.alreadyResolved, true);
    assert.equal(alreadyResolvedCalled, true);
    assert.equal(committedCalled, false);
    assert.equal((store.getDoc() as unknown as Character).gold, goldAfterFirst);
    assert.equal((store.getDoc() as unknown as Character).encounterWins?.['enc-1'], winsAfterFirst);
  });

  await test('D05: retryPendingResolution handles already_resolved after uncertain network timeout', async () => {
    const char = makeCharacter({ activeBattleLock: makeActiveLock({ battleId: 'b-net' }, 1000) });
    const store = new FakeTxFirestore(char as unknown as Record<string, unknown>, 5000);
    const persistWithLock = makePersistWithLock(store);
    const guard = createBattleResolutionGuard();
    guard.startNewBattle();

    const pendingBox: { current: Parameters<typeof retryPendingResolution>[0]['pending'] | null } = { current: null };
    await runTerminalWinResolution({
      guard,
      character: char,
      encounter: makeEncounter(),
      primaryFoe: SAMPLE_FOE,
      gameItems: GAME_ITEMS,
      battleInventory: char.inventory,
      consumedPotionInstanceIds: [],
      playerHp: 80,
      battleId: 'b-net',
      buildIncrement: inc,
      buildArrayUnion: union,
      preservePendingOnFailure: true,
      persist: async () => {},
      persistWithLock: async (params) => {
        // Server committed, then response dropped!
        await persistWithLock(params);
        throw new Error('network timeout after commit');
      },
      onSaveFailed: (_err, pending) => { pendingBox.current = pending; },
    });
    assert.ok(pendingBox.current);
    assert.equal(pendingBox.current.battleId, 'b-net');
    const goldAfterDrop = (store.getDoc() as unknown as Character).gold;

    let alreadyResolvedCalled = false;
    const retryRes = await retryPendingResolution({
      pending: pendingBox.current,
      guard,
      persist: async () => {},
      persistWithLock,
      onAlreadyResolved: () => { alreadyResolvedCalled = true; },
    });
    assert.equal(retryRes.reason, 'already_resolved');
    assert.equal(alreadyResolvedCalled, true);
    assert.equal((store.getDoc() as unknown as Character).gold, goldAfterDrop);
  });

  await test('D06: Win resolution rejects with ownership_lost when another tab replaced expired lock', async () => {
    const char = makeCharacter({ activeBattleLock: makeActiveLock({ battleId: 'battle-A' }, 1000) });
    const store = new FakeTxFirestore(
      makeCharacter({ activeBattleLock: makeActiveLock({ battleId: 'battle-B' }, 200_000), gold: 999 }) as unknown as Record<string, unknown>,
      250_000
    );
    const guard = createBattleResolutionGuard();
    guard.startNewBattle();
    let lostCalled = false;
    const result = await runTerminalWinResolution({
      guard,
      character: char,
      encounter: makeEncounter(),
      primaryFoe: SAMPLE_FOE,
      gameItems: GAME_ITEMS,
      battleInventory: char.inventory,
      consumedPotionInstanceIds: [],
      playerHp: 80,
      battleId: 'battle-A',
      buildIncrement: inc,
      buildArrayUnion: union,
      persist: async () => {},
      persistWithLock: makePersistWithLock(store),
      onOwnershipLost: () => { lostCalled = true; },
    });
    assert.equal(result.committed, false);
    assert.equal(result.reason, 'ownership_lost');
    assert.equal(lostCalled, true);
    assert.equal((store.getDoc() as unknown as Character).gold, 999);
    assert.equal((store.getDoc() as unknown as Character).activeBattleLock?.battleId, 'battle-B');
  });

  await test('D07: Loss resolution rejects with ownership_lost when lock was cleared externally', async () => {
    const char = makeCharacter({ activeBattleLock: makeActiveLock({ battleId: 'battle-A' }, 1000) });
    const store = new FakeTxFirestore(makeCharacter({ activeBattleLock: null, gold: 450 }) as unknown as Record<string, unknown>, 250_000);
    const guard = createBattleResolutionGuard();
    guard.startNewBattle();
    let lostCalled = false;
    const result = await runTerminalLossResolution({
      guard,
      character: char,
      battleInventory: char.inventory,
      consumedPotionInstanceIds: [],
      restoredHp: 120,
      reason: 'Lost',
      battleId: 'battle-A',
      buildIncrement: inc,
      persist: async () => {},
      persistWithLock: makePersistWithLock(store),
      onOwnershipLost: () => { lostCalled = true; },
    });
    assert.equal(result.reason, 'ownership_lost');
    assert.equal(lostCalled, true);
    assert.equal((store.getDoc() as unknown as Character).gold, 450);
  });

  await test('D08: Escape resolution rejects with ownership_lost when lock was lost', async () => {
    const char = makeCharacter({ activeBattleLock: makeActiveLock({ battleId: 'battle-A' }, 1000) });
    const store = new FakeTxFirestore(makeCharacter({ activeBattleLock: null, hp: 100 }) as unknown as Record<string, unknown>, 250_000);
    const guard = createBattleResolutionGuard();
    guard.startNewBattle();
    let lostCalled = false;
    const result = await runTerminalEscapeResolution({
      guard,
      character: char,
      battleInventory: char.inventory,
      consumedPotionInstanceIds: [],
      playerHp: 20,
      battleId: 'battle-A',
      persist: async () => {},
      persistWithLock: makePersistWithLock(store),
      onOwnershipLost: () => { lostCalled = true; },
    });
    assert.equal(result.reason, 'ownership_lost');
    assert.equal(lostCalled, true);
    assert.equal((store.getDoc() as unknown as Character).hp, 100);
  });

  await test('D09: Retry pending resolution rejects with ownership_lost when lock was reassigned while offline', async () => {
    const char = makeCharacter({ activeBattleLock: makeActiveLock({ battleId: 'b-off' }, 1000) });
    const store = new FakeTxFirestore(char as unknown as Record<string, unknown>, 2000);
    const guard = createBattleResolutionGuard();
    guard.startNewBattle();
    let savedPending: Parameters<typeof retryPendingResolution>[0]['pending'] | null = null;
    await runTerminalLossResolution({
      guard,
      character: char,
      battleInventory: char.inventory,
      consumedPotionInstanceIds: [],
      restoredHp: 120,
      reason: 'Lost',
      battleId: 'b-off',
      buildIncrement: inc,
      preservePendingOnFailure: true,
      persist: async () => {},
      persistWithLock: async () => { throw new Error('offline'); },
      onSaveFailed: (_e, p) => { savedPending = p; },
    });
    // Another tab takes over after TTL expiry
    store.setDoc(makeCharacter({ activeBattleLock: makeActiveLock({ battleId: 'b-new' }, 300_000), gold: 321 }) as unknown as Record<string, unknown>);
    let lostCalled = false;
    const retryRes = await retryPendingResolution({
      pending: savedPending!,
      guard,
      persist: async () => {},
      persistWithLock: makePersistWithLock(store),
      onOwnershipLost: () => { lostCalled = true; },
    });
    assert.equal(retryRes.reason, 'ownership_lost');
    assert.equal(lostCalled, true);
    assert.equal((store.getDoc() as unknown as Character).gold, 321);
  });

  await test('D10: lastResolvedBattle marker is bounded (overwritten by next resolved battle, no unbounded growth)', async () => {
    const store = new FakeTxFirestore(makeCharacter() as unknown as Record<string, unknown>, 1000);
    const persistWithLock = makePersistWithLock(store);
    for (let i = 1; i <= 5; i++) {
      const live = store.getDoc() as unknown as Character;
      await store.updateIfRunMatches('run-1', (data) => {
        const step = buildAcquireBattleLockTransaction(data, { battleId: `b-${i}`, encounterId: 'enc-1', expectedRunId: 'run-1', serverTimestamp: () => SERVER_TS, nowMs: store.nowMs });
        return step.ok ? { data: step.data, result: step.result } : null;
      });
      const guard = createBattleResolutionGuard();
      guard.startNewBattle();
      await runTerminalWinResolution({
        guard,
        character: { ...live, activeBattleLock: store.getDoc()?.activeBattleLock as ActiveBattleLock },
        encounter: makeEncounter({ winRewardStoryFlag: undefined }),
        primaryFoe: SAMPLE_FOE,
        gameItems: GAME_ITEMS,
        battleInventory: live.inventory,
        consumedPotionInstanceIds: [],
        playerHp: 80,
        battleId: `b-${i}`,
        buildIncrement: inc,
        buildArrayUnion: union,
        persist: async () => {},
        persistWithLock,
      });
    }
    const final = store.getDoc() as unknown as Character;
    assert.equal(final.lastResolvedBattle?.battleId, 'b-5');
    assert.deepEqual(Object.keys(final.lastResolvedBattle!).sort(), ['battleId', 'outcome', 'resolvedAt', 'runId']);
  });

  await test('D11: isBattleLockOwnedBy validates both battleId AND runId', () => {
    const lock = makeActiveLock({ battleId: 'b-1', runId: 'run-1' });
    assert.equal(isBattleLockOwnedBy(lock, { battleId: 'b-1', runId: 'run-1' }), true);
    assert.equal(isBattleLockOwnedBy(lock, { battleId: 'b-1', runId: 'run-2' }), false);
    assert.equal(isBattleLockOwnedBy(lock, { battleId: 'b-2', runId: 'run-1' }), false);
    assert.equal(isBattleLockOwnedBy(null, { battleId: 'b-1', runId: 'run-1' }), false);
  });

  await test('D12: Resolution rejects already_resolved check strictly by matching runId too', () => {
    const out = buildBattleResolutionTransaction(
      makeCharacter({
        activeBattleLock: makeActiveLock({ battleId: 'b-x', runId: 'run-1' }),
        lastResolvedBattle: { battleId: 'b-x', runId: 'run-OLD', outcome: 'win', resolvedAt: 100 },
      }) as unknown as Record<string, unknown>,
      {
        battleId: 'b-x',
        expectedRunId: 'run-1',
        outcome: 'win',
        updates: { gold: 10 },
        buildDeleteField: del,
        serverTimestamp: () => SERVER_TS,
      }
    );
    assert.equal(out.ok, true);
  });

  await test('D13: Failed win resolution keeps activeBattleLock owned so Retry Save can still commit', async () => {
    const char = makeCharacter({ activeBattleLock: makeActiveLock({ battleId: 'b-keep' }, 1000) });
    const store = new FakeTxFirestore(char as unknown as Record<string, unknown>, 2000);
    const persistWithLock = makePersistWithLock(store);
    const guard = createBattleResolutionGuard();
    guard.startNewBattle();
    let pendingRef: Parameters<typeof retryPendingResolution>[0]['pending'] | null = null;
    await runTerminalWinResolution({
      guard,
      character: char,
      encounter: makeEncounter(),
      primaryFoe: SAMPLE_FOE,
      gameItems: GAME_ITEMS,
      battleInventory: char.inventory,
      consumedPotionInstanceIds: [],
      playerHp: 80,
      battleId: 'b-keep',
      buildIncrement: inc,
      buildArrayUnion: union,
      preservePendingOnFailure: true,
      persist: async () => {},
      persistWithLock: async () => { throw new Error('temporary network drop'); },
      onSaveFailed: (_e, p) => { pendingRef = p; },
    });
    assert.equal((store.getDoc()?.activeBattleLock as ActiveBattleLock).battleId, 'b-keep');
    // Retry succeeds and releases lock
    const retryRes = await retryPendingResolution({
      pending: pendingRef!,
      guard,
      persist: async () => {},
      persistWithLock,
    });
    assert.equal(retryRes.committed, true);
    assert.equal(store.getDoc()?.activeBattleLock, undefined);
  });

  await test('D14: Ownership loss message has non-technical English wording', () => {
    assert.ok(BATTLE_LOCK_LOST_TITLE.length > 0);
    assert.ok(BATTLE_LOCK_LOST_MSG.length > 0);
    assert.ok(!/lock|lease|transaction|firestore|runid|battleid/i.test(BATTLE_LOCK_LOST_TITLE));
    assert.ok(!/lock|lease|transaction|firestore|runid|battleid/i.test(BATTLE_LOCK_LOST_MSG));
  });

  /* ======================================================================== */
  /*  GRUPO E — Concurrencia entre pestañas, carreras y límites (E01–E14)     */
  /* ======================================================================== */

  await test('E01: Two simultaneous battle starts — strictly one acquires, other rejected', async () => {
    const store = new FakeTxFirestore(makeCharacter() as unknown as Record<string, unknown>, 1000);
    const results = await Promise.all([
      store.updateIfRunMatches('run-1', (d) => {
        const s = buildAcquireBattleLockTransaction(d, { battleId: 'tab-1', encounterId: 'enc-1', expectedRunId: 'run-1', serverTimestamp: () => SERVER_TS, nowMs: store.nowMs });
        return s.ok ? { data: s.data, result: s.result } : null;
      }),
      store.updateIfRunMatches('run-1', (d) => {
        const s = buildAcquireBattleLockTransaction(d, { battleId: 'tab-2', encounterId: 'enc-2', expectedRunId: 'run-1', serverTimestamp: () => SERVER_TS, nowMs: store.nowMs });
        return s.ok ? { data: s.data, result: s.result } : null;
      }),
    ]);
    assert.equal(results.filter((r) => r.applied).length, 1);
    assert.equal(results.filter((r) => !r.applied).length, 1);
  });

  await test('E02: Battle acquire racing against Shop Buy — optimistic retry prevents both committing incompatibly', async () => {
    const store = new FakeTxFirestore(makeCharacter() as unknown as Record<string, unknown>, 1000);
    // Simulate Shop Buy reading unlocked doc, then Battle acquiring lock before Shop commits
    store.beforeCommitHook = () => {
      const d = store.getDoc()!;
      d.activeBattleLock = makeActiveLock({ battleId: 'racer-battle' }, 1000);
      store.setDoc(d);
    };
    let rejectedReason = '';
    const shopRes = await store.updateIfRunMatches('run-1', (data) => {
      const step = buildBuyItemTransaction(data, {
        item: GAME_ITEMS.potion_small,
        newItem: inv('race-pot', 'potion_small'),
        battleLock: store.lockCtx(),
      });
      if (!step.ok) { rejectedReason = step.reason; return null; }
      return { data: step.data, result: step.result };
    });
    assert.equal(shopRes.applied, false);
    assert.equal(rejectedReason, 'battle_in_progress');
    assert.equal((store.getDoc() as unknown as Character).gold, 500);
  });

  await test('E03: Shop Buy completes just before Battle acquire — Battle acquires fresh inventory including bought item', async () => {
    const store = new FakeTxFirestore(makeCharacter() as unknown as Record<string, unknown>, 1000);
    store.beforeCommitHook = () => {
      const d = store.getDoc() as unknown as Character;
      d.gold -= 30;
      d.inventory.push(inv('just-bought', 'potion_small'));
      store.setDoc(d as unknown as Record<string, unknown>);
    };
    const acq = await store.updateIfRunMatches('run-1', (data) => {
      const step = buildAcquireBattleLockTransaction(data, {
        battleId: 'b-after-shop',
        encounterId: 'enc-1',
        expectedRunId: 'run-1',
        serverTimestamp: () => SERVER_TS,
        nowMs: store.nowMs,
      });
      return step.ok ? { data: step.data, result: step.result } : null;
    });
    assert.equal(acq.applied, true);
    assert.equal(acq.result?.characterSnapshot.gold, 470);
    assert.ok(acq.result?.characterSnapshot.inventory.some((i) => i.instanceId === 'just-bought'));
  });

  await test('E04: Battle end racing with Shop Buy on expired lock — if Shop clears expired lock first, Battle loses ownership', async () => {
    const store = new FakeTxFirestore(
      makeCharacter({ activeBattleLock: makeActiveLock({ battleId: 'b-slow' }, 1000) }) as unknown as Record<string, unknown>,
      1000 + BATTLE_LOCK_TTL_MS + 1000
    );
    store.beforeCommitHook = () => {
      const d = store.getDoc() as unknown as Character;
      delete d.activeBattleLock;
      d.gold = 470;
      d.inventory.push(inv('shop-won-race', 'potion_small'));
      store.setDoc(d as unknown as Record<string, unknown>);
    };
    const txRes = await makePersistWithLock(store)({
      battleId: 'b-slow',
      expectedRunId: 'run-1',
      outcome: 'win',
      updates: { gold: inc(100), inventory: [] },
    });
    assert.equal(txRes.status, 'ownership_lost');
    assert.equal((store.getDoc() as unknown as Character).gold, 470);
    assert.ok((store.getDoc() as unknown as Character).inventory.some((i) => i.instanceId === 'shop-won-race'));
  });

  await test('E05: Battle end winning race against Shop Buy on expired lock — Shop retries and sees clean unlocked post-battle state', async () => {
    const store = new FakeTxFirestore(
      makeCharacter({ activeBattleLock: makeActiveLock({ battleId: 'b-fast' }, 1000) }) as unknown as Record<string, unknown>,
      1000 + BATTLE_LOCK_TTL_MS + 1000
    );
    store.beforeCommitHook = () => {
      const d = store.getDoc() as unknown as Character;
      delete d.activeBattleLock;
      d.gold = 600;
      d.inventory.push(inv('battle-loot', 'potion_small'));
      store.setDoc(d as unknown as Record<string, unknown>);
    };
    const shopRes = await store.updateIfRunMatches('run-1', (data) => {
      const step = buildBuyItemTransaction(data, {
        item: GAME_ITEMS.potion_small,
        newItem: inv('shop-after-win', 'potion_small'),
        battleLock: store.lockCtx(),
      });
      return step.ok ? { data: step.data, result: step.result } : null;
    });
    assert.equal(shopRes.applied, true);
    const final = store.getDoc() as unknown as Character;
    assert.equal(final.gold, 570);
    assert.ok(final.inventory.some((i) => i.instanceId === 'battle-loot'));
    assert.ok(final.inventory.some((i) => i.instanceId === 'shop-after-win'));
  });

  await test('E06: Character page Rare Candy racing against Battle acquire — Rare Candy aborts cleanly', async () => {
    const store = new FakeTxFirestore(makeCharacter() as unknown as Record<string, unknown>, 1000);
    store.beforeCommitHook = () => {
      const d = store.getDoc()!;
      d.activeBattleLock = makeActiveLock({ battleId: 'b-candy-race' }, 1000);
      store.setDoc(d);
    };
    const res = await simulateRareCandyTx(store, 'run-1', 'inv-candy-1');
    assert.equal(res?.blocked, true);
    assert.equal((store.getDoc() as unknown as Character).level, 2);
    assert.ok((store.getDoc() as unknown as Character).inventory.some((i) => i.instanceId === 'inv-candy-1'));
  });

  await test('E07: PKM ID save racing against Battle acquire — PKM ID save aborts cleanly without overwriting inventory', async () => {
    const store = new FakeTxFirestore(makeCharacter() as unknown as Record<string, unknown>, 1000);
    store.beforeCommitHook = () => {
      const d = store.getDoc()!;
      d.activeBattleLock = makeActiveLock({ battleId: 'b-pkm-race' }, 1000);
      d.inventory = [{ instanceId: 'kept-item', itemId: 'sword_iron' }];
      store.setDoc(d);
    };
    const res = await store.updateIfRunMatches('run-1', (data) => {
      const step = buildSavePkmIdTransaction(data, { pkmStudentId: 'NEW-999', battleLock: store.lockCtx() });
      return step.ok ? { data: step.data, result: step.result } : null;
    });
    assert.equal(res.applied, false);
    assert.equal((store.getDoc() as unknown as Character).pkmStudentId, 'ALU-100');
    assert.deepEqual((store.getDoc() as unknown as Character).inventory, [{ instanceId: 'kept-item', itemId: 'sword_iron' }]);
  });

  await test('E08: New Game reset changes runId while battle active — renewal and resolution both fail with stale_run', async () => {
    const store = new FakeTxFirestore(
      makeCharacter({ runId: 'run-2', activeBattleLock: undefined }) as unknown as Record<string, unknown>,
      5000
    );
    await assert.rejects(
      () => store.updateIfRunMatches('run-1', (d) => {
        const s = buildRenewBattleLockTransaction(d, { battleId: 'b-1', expectedRunId: 'run-1', serverTimestamp: () => SERVER_TS });
        return s.ok ? { data: s.data, result: s.result } : null;
      }),
      isStaleRunError
    );
    await assert.rejects(
      () => makePersistWithLock(store)({ battleId: 'b-1', expectedRunId: 'run-1', outcome: 'win', updates: { gold: inc(50) } }),
      isStaleRunError
    );
  });

  await test('E09: Battle 2 starting after Battle 1 wins gets fresh battleId and clean lock', async () => {
    const store = new FakeTxFirestore(makeCharacter() as unknown as Record<string, unknown>, 1000);
    const persistWithLock = makePersistWithLock(store);
    await store.updateIfRunMatches('run-1', (d) => {
      const s = buildAcquireBattleLockTransaction(d, { battleId: 'b-1', encounterId: 'enc-1', expectedRunId: 'run-1', serverTimestamp: () => SERVER_TS, nowMs: store.nowMs });
      return s.ok ? { data: s.data, result: s.result } : null;
    });
    const g1 = createBattleResolutionGuard();
    g1.startNewBattle();
    await runTerminalWinResolution({
      guard: g1,
      character: store.getDoc() as unknown as Character,
      encounter: makeEncounter({ winRewardStoryFlag: undefined }),
      primaryFoe: SAMPLE_FOE,
      gameItems: GAME_ITEMS,
      battleInventory: (store.getDoc() as unknown as Character).inventory,
      consumedPotionInstanceIds: [],
      playerHp: 80,
      battleId: 'b-1',
      buildIncrement: inc,
      buildArrayUnion: union,
      persist: async () => {},
      persistWithLock,
    });
    const acq2 = await store.updateIfRunMatches('run-1', (d) => {
      const s = buildAcquireBattleLockTransaction(d, { battleId: 'b-2', encounterId: 'enc-1', expectedRunId: 'run-1', serverTimestamp: () => SERVER_TS, nowMs: store.nowMs + 1000 });
      return s.ok ? { data: s.data, result: s.result } : null;
    });
    assert.equal(acq2.applied, true);
    assert.equal((store.getDoc()?.activeBattleLock as ActiveBattleLock).battleId, 'b-2');
    assert.equal(acq2.result?.characterSnapshot.gold, 600);
  });

  await test('E10: Non-matching expired lock cleanup preserves unrelated fields (HP, gold, skills, storyFlags)', async () => {
    const store = new FakeTxFirestore(
      makeCharacter({ activeBattleLock: makeActiveLock({}, 1000), storyFlags: ['flag_keep'], skills: { algebra: 9, functions: 4, geometry: 3, probabilityAndStatistics: 2, calculus: 1 } }) as unknown as Record<string, unknown>,
      1000 + BATTLE_LOCK_TTL_MS + 100
    );
    await store.updateIfRunMatches('run-1', (d) => {
      const s = buildEquipItemTransaction(d, { instanceId: 'inv-sword-2', gameItems: GAME_ITEMS, battleLock: store.lockCtx() });
      return s.ok ? { data: s.data, result: s.result } : null;
    });
    const live = store.getDoc() as unknown as Character;
    assert.equal(live.activeBattleLock, undefined);
    assert.deepEqual(live.storyFlags, ['flag_keep']);
    assert.equal(live.skills.algebra, 9);
    assert.equal(live.equipment.mainHand, 'inv-sword-2');
  });

  await test('E11: Two tabs trying to clear the SAME expired lock — first succeeds, second sees clean state and proceeds cleanly', async () => {
    const store = new FakeTxFirestore(
      makeCharacter({ activeBattleLock: makeActiveLock({}, 1000) }) as unknown as Record<string, unknown>,
      1000 + BATTLE_LOCK_TTL_MS + 50
    );
    const [r1, r2] = await Promise.all([
      store.updateIfRunMatches('run-1', (d) => {
        const s = buildBuyItemTransaction(d, { item: GAME_ITEMS.potion_small, newItem: inv('p-1', 'potion_small'), battleLock: store.lockCtx() });
        return s.ok ? { data: s.data, result: s.result } : null;
      }),
      store.updateIfRunMatches('run-1', (d) => {
        const s = buildBuyItemTransaction(d, { item: GAME_ITEMS.potion_small, newItem: inv('p-2', 'potion_small'), battleLock: store.lockCtx() });
        return s.ok ? { data: s.data, result: s.result } : null;
      }),
    ]);
    assert.equal(r1.applied, true);
    assert.equal(r2.applied, true);
    const live = store.getDoc() as unknown as Character;
    assert.equal(live.gold, 440);
    assert.equal(live.activeBattleLock, undefined);
    assert.ok(live.inventory.some((i) => i.instanceId === 'p-1'));
    assert.ok(live.inventory.some((i) => i.instanceId === 'p-2'));
  });

  await test('E12: Expired lock does NOT block even when external action fails policy (no lock deletion on rejection)', async () => {
    const store = new FakeTxFirestore(
      makeCharacter({ gold: 5, activeBattleLock: makeActiveLock({}, 1000) }) as unknown as Record<string, unknown>,
      1000 + BATTLE_LOCK_TTL_MS + 50
    );
    const res = await store.updateIfRunMatches('run-1', (d) => {
      const s = buildBuyItemTransaction(d, { item: GAME_ITEMS.sword_iron, newItem: inv('x', 'sword_iron'), battleLock: store.lockCtx() });
      return s.ok ? { data: s.data, result: s.result } : null;
    });
    assert.equal(res.applied, false);
    assert.equal(store.commitCount, 0);
  });

  await test('E13: Missing activeBattleLock field on legacy doc behaves identically to null', () => {
    const legacy = makeCharacter();
    delete (legacy as unknown as Record<string, unknown>).activeBattleLock;
    assert.equal(checkBattleLockForExternalOp(legacy as unknown as Record<string, unknown>, { nowMs: 1000, buildDeleteField: del }).allowed, true);
  });

  await test('E14: Active lock with acquiredAt in the future (mild clock skew) stays conservatively active', () => {
    const ev = evaluateBattleLock(makeActiveLock({}, 2_000_000), 1_995_000);
    assert.equal(ev.status, 'active');
    assert.equal(ev.remainingMs, BATTLE_LOCK_TTL_MS + 5000);
  });

  /* ======================================================================== */
  /*  GRUPO F — Preservación de mecánicas, compatibilidad y UX (F01–F14)      */
  /* ======================================================================== */

  await test('F01: Rare Candy mechanics unchanged when unlocked (+1 level, xp -> 0, +1 unspent point)', async () => {
    const store = new FakeTxFirestore(makeCharacter({ level: 4, xp: 150, unspentPoints: 2 }) as unknown as Record<string, unknown>, 1000);
    const res = await simulateRareCandyTx(store, 'run-1', 'inv-candy-1');
    assert.equal(res?.blocked, false);
    const live = store.getDoc() as unknown as Character;
    assert.equal(live.level, 5);
    assert.equal(live.xp, 0);
    assert.equal(live.unspentPoints, 3);
    assert.ok(!live.inventory.some((i) => i.instanceId === 'inv-candy-1'));
  });

  await test('F02: Rare Candy grants Level 10 PKM milestone code when unlocked (Lv.9 -> Lv.10)', async () => {
    const store = new FakeTxFirestore(makeCharacter({ level: 9, xp: 100 }) as unknown as Record<string, unknown>, 1000);
    await simulateRareCandyTx(store, 'run-1', 'inv-candy-1');
    const live = store.getDoc() as unknown as Character;
    assert.equal(live.level, 10);
    assert.ok(Object.keys(live.pkmAchievements || {}).length > 0);
    assert.ok(live.inventory.some((i) => i.itemId === ACHIEVEMENT_LOG_ITEM_ID));
  });

  await test('F03: Win battle preserves exact weapon durability wear and consumed potion removal', async () => {
    const wornInv: InventoryItem[] = [
      inv('inv-sword-1', 'sword_iron', { durability: 3, maxDurability: 10 }),
      inv('inv-pot-1', 'potion_small'),
    ];
    const char = makeCharacter({ inventory: wornInv, activeBattleLock: makeActiveLock({ battleId: 'b-dur' }, 1000) });
    const store = new FakeTxFirestore(char as unknown as Record<string, unknown>, 5000);
    const g = createBattleResolutionGuard();
    g.startNewBattle();
    await runTerminalWinResolution({
      guard: g,
      character: char,
      encounter: makeEncounter(),
      primaryFoe: SAMPLE_FOE,
      gameItems: GAME_ITEMS,
      battleInventory: wornInv,
      consumedPotionInstanceIds: ['inv-pot-1'],
      playerHp: 60,
      battleId: 'b-dur',
      buildIncrement: inc,
      buildArrayUnion: union,
      persist: async () => {},
      persistWithLock: makePersistWithLock(store),
    });
    const live = store.getDoc() as unknown as Character;
    assert.equal(live.inventory.find((i) => i.instanceId === 'inv-sword-1')?.durability, 3);
    assert.ok(!live.inventory.some((i) => i.instanceId === 'inv-pot-1'));
  });

  await test('F04: Loss battle never queues pendingProgressionFlags even if encounter has winRewardStoryFlag', async () => {
    const char = makeCharacter({ activeBattleLock: makeActiveLock({ battleId: 'b-lose-flag' }, 1000) });
    const store = new FakeTxFirestore(char as unknown as Record<string, unknown>, 5000);
    const g = createBattleResolutionGuard();
    g.startNewBattle();
    await runTerminalLossResolution({
      guard: g,
      character: char,
      battleInventory: char.inventory,
      consumedPotionInstanceIds: [],
      restoredHp: 120,
      reason: 'Defeated',
      battleId: 'b-lose-flag',
      buildIncrement: inc,
      persist: async () => {},
      persistWithLock: makePersistWithLock(store),
    });
    assert.deepEqual((store.getDoc() as unknown as Character).pendingProgressionFlags, []);
  });

  await test('F05: First-victory win queues winRewardStoryFlag and blocks Fight Again', async () => {
    const char = makeCharacter({ activeBattleLock: makeActiveLock({ battleId: 'b-first' }, 1000) });
    const store = new FakeTxFirestore(char as unknown as Record<string, unknown>, 5000);
    const g = createBattleResolutionGuard();
    g.startNewBattle();
    const res = await runTerminalWinResolution({
      guard: g,
      character: char,
      encounter: makeEncounter({ winRewardStoryFlag: 'flag_new' }),
      primaryFoe: SAMPLE_FOE,
      gameItems: GAME_ITEMS,
      battleInventory: char.inventory,
      consumedPotionInstanceIds: [],
      playerHp: 80,
      battleId: 'b-first',
      buildIncrement: inc,
      buildArrayUnion: union,
      persist: async () => {},
      persistWithLock: makePersistWithLock(store),
    });
    assert.equal(res.blocksFightAgain, true);
    assert.deepEqual((store.getDoc() as unknown as Character).pendingProgressionFlags, ['flag_new']);
  });

  await test('F06: Legacy resolution callers WITHOUT battleId/persistWithLock remain 100% backwards compatible', async () => {
    const char = makeCharacter();
    const g = createBattleResolutionGuard();
    g.startNewBattle();
    let legacyCalled = false;
    const res = await runTerminalWinResolution({
      guard: g,
      character: char,
      encounter: makeEncounter(),
      primaryFoe: SAMPLE_FOE,
      gameItems: GAME_ITEMS,
      battleInventory: char.inventory,
      consumedPotionInstanceIds: [],
      playerHp: 80,
      buildIncrement: inc,
      buildArrayUnion: union,
      persist: async () => { legacyCalled = true; },
    });
    assert.equal(legacyCalled, true);
    assert.equal(res.committed, true);
  });

  await test('F07: Legacy shopTransactions callers WITHOUT battleLock context remain 100% backwards compatible', () => {
    const out = buildBuyItemTransaction(makeCharacter() as unknown as Record<string, unknown>, {
      item: GAME_ITEMS.potion_small,
      newItem: inv('compat-1', 'potion_small'),
    });
    assert.equal(out.ok, true);
  });

  await test('F08: All student-facing messages are free of technical jargon', () => {
    const msgs = [
      BATTLE_LOCK_INVENTORY_BLOCKED_MSG,
      BATTLE_LOCK_START_BLOCKED_MSG,
      BATTLE_LOCK_LOST_TITLE,
      BATTLE_LOCK_LOST_MSG,
      BATTLE_LOCK_VERIFY_ERROR_MSG,
      BATTLE_LOCK_PENDING_PROGRESSION_MSG,
      BATTLE_LOCK_NO_HP_MSG,
    ];
    for (const m of msgs) {
      assert.ok(m.trim().length > 0);
      assert.ok(!/\b(lock|lease|transaction|firestore|runid|battleid|stale session|concurrent write)\b/i.test(m), `Jargon found in: ${m}`);
    }
  });

  await test('F09: Shop sell pricing formula unchanged (50% normal, 10% broken)', () => {
    const normal = buildSellItemTransaction(makeCharacter() as unknown as Record<string, unknown>, {
      instanceId: 'inv-sword-2',
      gameItems: GAME_ITEMS,
    });
    const broken = buildSellItemTransaction(makeCharacter() as unknown as Record<string, unknown>, {
      instanceId: 'inv-sword-broken',
      gameItems: GAME_ITEMS,
    });
    assert.equal(normal.ok && normal.result.sellPrice, 30);
    assert.equal(broken.ok && broken.result.sellPrice, 6);
  });

  await test('F10: Shop repair cost formula unchanged (50% of price)', () => {
    const rep = buildRepairItemTransaction(makeCharacter() as unknown as Record<string, unknown>, {
      instanceId: 'inv-sword-1',
      gameItems: GAME_ITEMS,
    });
    assert.equal(rep.ok && rep.result.repairCost, 50);
  });

  await test('F11: Combat-only potion remains blocked outside battle even when unlocked', () => {
    const out = buildConsumePotionTransaction(makeCharacter() as unknown as Record<string, unknown>, {
      instanceId: 'inv-focus-1',
      gameItems: GAME_ITEMS,
      battleLock: { nowMs: 1000, buildDeleteField: del },
    });
    assert.equal(out.ok, false);
    if (!out.ok) assert.equal(out.reason, 'combat_only');
  });

  await test('F12: Gold pouch works normally when unlocked and preserves gold formula', () => {
    const out = buildConsumeGiftTransaction(makeCharacter() as unknown as Record<string, unknown>, {
      instanceId: 'inv-gift-1',
      itemId: 'gift_gold_bounty',
      gameItems: GAME_ITEMS,
      battleLock: { nowMs: 1000, buildDeleteField: del },
    });
    assert.equal(out.ok, true);
    if (out.ok) {
      assert.equal(out.result.goldAmt, 75);
      assert.equal(out.result.newGold, 575);
    }
  });

  await test('F13: Equip/unequip HP clamp validation preserved when unlocked (rejects lethal unequip, allows safe unequip)', () => {
    const lowHpChar = makeCharacter({ hp: 10 });
    const blocked = buildUnequipItemTransaction(lowHpChar as unknown as Record<string, unknown>, {
      slot: 'offHand',
      gameItems: GAME_ITEMS,
      battleLock: { nowMs: 1000, buildDeleteField: del },
    });
    assert.equal(blocked.ok, false);
    if (!blocked.ok) assert.equal(blocked.reason, 'insufficient_hp');

    const safeChar = makeCharacter({ hp: 50 });
    const allowed = buildUnequipItemTransaction(safeChar as unknown as Record<string, unknown>, {
      slot: 'offHand',
      gameItems: GAME_ITEMS,
      battleLock: { nowMs: 1000, buildDeleteField: del },
    });
    assert.equal(allowed.ok, true);
  });

  await test('F14: Pokemáticos reward code generation remains strictly deterministic and unchanged', () => {
    const c1 = generatePkmRewardCode('ALU-100', 'act_goblin');
    const c2 = generatePkmRewardCode('ALU-100', 'act_goblin');
    assert.equal(c1, c2);
    assert.ok(c1.length > 0);
  });

  console.log(`F1.3-B-R5 tests: ${passed} passed, ${failed} failed (total ${passed + failed})`);
  if (failures.length > 0) {
    for (const f of failures) console.error('FAIL:', f);
    process.exit(1);
  }
}

main();
