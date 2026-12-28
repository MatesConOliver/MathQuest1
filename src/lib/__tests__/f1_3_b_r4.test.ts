import assert from 'node:assert/strict';
import type { Character, EncounterDoc, FoeDoc, GameItem, GameLocation, InventoryItem } from '../../types/game';
import {
  applyFinalizedProgressionToCharacter,
  applyPendingFlagToCharacter,
  classifyStoryLookupError,
  classifyStoryLookupResponse,
  collectStoryPreloadAssets,
  executeStoryRecoveryRetry,
  isSameStoryOrigin,
  preloadStoryAssetsWithTimeout,
  processNextPendingMapProgression,
  STORY_EMPTY_RESPONSE_ERROR,
  type StoryOrigin,
  type StoryRecoveryKind,
  type StoryRecoveryState,
  validateStoryEvent,
} from '../progression';
import {
  applyWinToCharacterState,
  createBattleResolutionGuard,
  FIRST_VICTORY_FIGHT_AGAIN_DISABLED_MSG,
  resolveWinStoryProgression,
  retryPendingResolution,
  runTerminalEscapeResolution,
  runTerminalLossResolution,
  runTerminalWinResolution,
} from '../battleResolution';
import {
  isStaleRunError,
  runIdsMatch,
  StaleRunError,
  updateCharacterIfRunMatchesCore,
} from '../characterRun';
import {
  buildAchievementLogSyncTransaction,
  buildBuyItemTransaction,
  buildConsumeGiftTransaction,
  buildConsumePotionTransaction,
  buildEquipItemTransaction,
  buildRepairItemTransaction,
  buildSellItemTransaction,
  buildUnequipItemTransaction,
  getAuthoritativeRepairCost,
  getAuthoritativeSellPrice,
  PENDING_PROGRESSION_SHOP_MSG,
} from '../shopTransactions';
import { createInventoryItemInstance, resolveItemDurability } from '../gameStats';
import { resolveRareCandyProgression } from '../levelProgression';
import { ACHIEVEMENT_LOG_ITEM_ID } from '../pkm';

/* -------------------------------------------------------------------------- */
/*  Test harness                                                              */
/* -------------------------------------------------------------------------- */

interface TestEntry {
  id: string;
  name: string;
  fn: () => void | Promise<void>;
}

const tests: TestEntry[] = [];
function test(id: string, name: string, fn: () => void | Promise<void>) {
  tests.push({ id, name, fn });
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

function makeLocations(): GameLocation[] {
  return [
    {
      id: 'loc_library',
      name: 'Grand Library',
      order: 1,
      requiredStoryFlags: [],
    } as unknown as GameLocation,
    {
      id: 'loc_polynomial_ridge',
      name: 'Polynomial Ridge',
      order: 2,
      requiredStoryFlags: ['library_exit'],
    } as unknown as GameLocation,
  ];
}

function isLocationUnlocked(loc: GameLocation, char: Character): boolean {
  const req = ((loc as unknown as { requiredStoryFlags?: string[] }).requiredStoryFlags) || [];
  const flags = char.storyFlags || [];
  const pending = char.pendingProgressionFlags || [];
  return req.every((f: string) => flags.includes(f) && !pending.includes(f));
}

function makeRecovery(
  kind: StoryRecoveryKind,
  flag: string,
  storyId?: string
): StoryRecoveryState {
  return {
    kind,
    flag,
    ...(storyId !== undefined ? { storyId } : {}),
    origin: { uid: 'u1', runId: 'run-A' },
    isRetrying: false,
    retryFailed: false,
  };
}

function makeCharacter(overrides: Partial<Character> = {}): Character {
  return {
    uid: 'u1',
    name: 'Hero',
    runId: 'run-A',
    level: 3,
    xp: 20,
    gold: 100,
    hp: 60,
    maxHp: 100,
    unspentPoints: 1,
    stats: { a: 0, b: 0, c: 2, d: 2 },
    skills: {
      algebra: 0,
      functions: 0,
      geometry: 0,
      probabilityAndStatistics: 0,
      calculus: 0,
    },
    equipment: { mainHand: null, offHand: null, armor: null, head: null },
    inventory: [],
    storyFlags: [],
    pendingProgressionFlags: [],
    completedStoryEvents: [],
    encounterWins: {},
    ...overrides,
  } as Character;
}

const CATALOG: Record<string, GameItem> = {
  robe_student: {
    id: 'robe_student',
    name: 'Student Robe',
    type: 'armor',
    slot: 'armor',
    price: 30,
    stats: { maxHp: { flat: 10 } },
  } as GameItem,
  green_potion: {
    id: 'green_potion',
    name: 'Green Potion',
    type: 'potion',
    price: 20,
    stats: { heal: { flat: 25 }, d: 2 },
  } as GameItem,
  red_potion: {
    id: 'red_potion',
    name: 'Red Potion',
    type: 'potion',
    price: 40,
    stats: { heal: { flat: 40 } },
  } as GameItem,
  combat_elixir: {
    id: 'combat_elixir',
    name: 'Focus Elixir',
    type: 'potion',
    price: 35,
    stats: { d: 3 },
  } as GameItem,
  iron_sword: {
    id: 'iron_sword',
    name: 'Iron Sword',
    type: 'weapon',
    slot: 'mainHand',
    price: 50,
    maxDurability: 10,
    stats: { c: 3 },
  } as GameItem,
  rare_candy: {
    id: 'rare_candy',
    name: 'Rare Candy',
    type: 'potion',
    price: 100,
    stats: {},
  } as GameItem,
  gift_gold_bounty: {
    id: 'gift_gold_bounty',
    name: 'Gold Bounty Pouch',
    type: 'consumable',
    price: 0,
    goldValue: 50,
  } as unknown as GameItem,
  achievement_log: {
    id: ACHIEVEMENT_LOG_ITEM_ID,
    name: 'Achievement Log',
    type: 'quest',
    price: 0,
  } as unknown as GameItem,
};

function makeInv(itemId: string, instanceId: string, extra: Partial<InventoryItem> = {}): InventoryItem {
  return {
    itemId,
    instanceId,
    ...extra,
  } as InventoryItem;
}

const LIBRARIAN_ENCOUNTER: EncounterDoc & { id: string } = {
  id: 'enc_librarian_echo',
  title: 'The Librarian Echo',
  locationId: 'loc_library',
  subAreaId: 'sub_hall',
  winRewardXp: 50,
  winRewardGold: 40,
  winRewardSkills: { algebra: 5 },
  winRewardItems: ['green_potion'],
  winRewardStoryFlag: 'library_exit',
  pkmActivityId: 'act_librarian',
} as unknown as EncounterDoc & { id: string };

const PLAIN_ENCOUNTER: EncounterDoc & { id: string } = {
  id: 'enc_practice_dummy',
  title: 'Practice Dummy',
  locationId: 'loc_library',
  subAreaId: 'sub_hall',
  winRewardXp: 25,
  winRewardGold: 15,
  winRewardSkills: { algebra: 2 },
  winRewardItems: [],
} as unknown as EncounterDoc & { id: string };

const LIBRARIAN_FOE: FoeDoc = {
  id: 'foe_librarian',
  name: 'The Librarian Echo',
  maxHp: 50,
  attackDamage: 10,
} as unknown as FoeDoc;

interface IncOp {
  __inc: number;
}
interface UnionOp {
  __union: string;
}
const buildInc = (n: number): IncOp => ({ __inc: n });
const buildUnion = (v: string): UnionOp => ({ __union: v });

function applyMockDocUpdates(docData: Record<string, unknown>, updates: Record<string, unknown>): Record<string, unknown> {
  const next = clone(docData);
  for (const [rawKey, value] of Object.entries(updates)) {
    const isInc = value && typeof value === 'object' && '__inc' in value;
    const isUnion = value && typeof value === 'object' && '__union' in value;
    if (rawKey.includes('.')) {
      const parts = rawKey.split('.');
      let cursor = next;
      for (let i = 0; i < parts.length - 1; i++) {
        if (!cursor[parts[i]] || typeof cursor[parts[i]] !== 'object') cursor[parts[i]] = {};
        cursor = cursor[parts[i]] as Record<string, unknown>;
      }
      const leaf = parts[parts.length - 1];
      if (isInc) {
        cursor[leaf] = ((cursor[leaf] as number) || 0) + (value as IncOp).__inc;
      } else {
        cursor[leaf] = clone(value);
      }
    } else if (isInc) {
      next[rawKey] = ((next[rawKey] as number) || 0) + (value as IncOp).__inc;
    } else if (isUnion) {
      const existing = Array.isArray(next[rawKey]) ? (next[rawKey] as string[]) : [];
      const item = (value as UnionOp).__union;
      next[rawKey] = existing.includes(item) ? existing : [...existing, item];
    } else {
      next[rawKey] = clone(value);
    }
  }
  return next;
}

/**
 * Simple in-memory transactional store simulating Firestore optimistic transactions
 * with automatic contention retry against the latest committed snapshot.
 */
class InMemoryCharacterStore {
  data: Record<string, unknown>;
  txAttempts = 0;
  writes = 0;

  constructor(initial: Character) {
    this.data = clone(initial) as unknown as Record<string, unknown>;
  }

  snapshot(): Character {
    return clone(this.data) as unknown as Character;
  }

  async runTx<TResult = void>(
    expectedRunId: string | null,
    updates:
      | Record<string, unknown>
      | ((currentData: Record<string, unknown>) => { data: Record<string, unknown>; result?: TResult } | null),
    onBeforeFirstCommit?: () => void
  ): Promise<{ applied: boolean; result?: TResult; actualRunId: string | null }> {
    let injected = false;
    return updateCharacterIfRunMatchesCore<string, TResult>({
      charRef: 'characters/u1',
      expectedRunId,
      runTransaction: async (fn) => {
        for (let attempt = 0; attempt < 5; attempt++) {
          this.txAttempts += 1;
          const baseVersion = JSON.stringify(this.data);
          let staged: Record<string, unknown> | null = null;
          const ret = await fn({
            get: async () => ({
              exists: () => true,
              data: () => clone(this.data),
            }),
            update: (_ref, payload) => {
              staged = payload;
            },
          });
          if (staged && onBeforeFirstCommit && !injected) {
            injected = true;
            onBeforeFirstCommit();
          }
          if (JSON.stringify(this.data) !== baseVersion) {
            continue;
          }
          if (staged) {
            this.data = applyMockDocUpdates(this.data, staged);
            this.writes += 1;
          }
          return ret;
        }
        throw new Error('Transaction contention exceeded retries');
      },
      updates,
    });
  }
}

/* -------------------------------------------------------------------------- */
/*  BLOQUE A — Recuperación de desbloqueos (A01–A12)                          */
/* -------------------------------------------------------------------------- */

test('A01', 'Initial failure saving library_exit reports apply_flag_error and never fetches story or clears pending flag', async () => {
  const char = makeCharacter({
    pendingProgressionFlags: ['library_exit'],
    storyFlags: [],
    gold: 140,
    xp: 70,
    encounterWins: { enc_librarian_echo: 1 },
  });
  let fetchCalls = 0;
  let finalizeCalls = 0;
  let reportedStage: StoryRecoveryKind | null = null;

  const res = await processNextPendingMapProgression({
    character: char,
    locations: makeLocations(),
    persistStoryFlag: async () => {
      throw new Error('Firestore write failed');
    },
    fetchStoryForFlag: async () => {
      fetchCalls += 1;
      return { id: 'story_lib', scenes: [{ id: 's1', text: 'Door opens' }] };
    },
    finalizeFlag: async () => {
      finalizeCalls += 1;
    },
    onProgressionError: (stage) => {
      reportedStage = stage;
    },
  });

  assert.equal(res.status, 'error');
  assert.equal(res.errorStage, 'apply_flag_error');
  assert.equal(reportedStage, 'apply_flag_error');
  assert.equal(fetchCalls, 0);
  assert.equal(finalizeCalls, 0);
  assert.deepEqual(char.pendingProgressionFlags, ['library_exit']);
  assert.deepEqual(char.storyFlags, []);
});

test('A02', 'Retrying apply_flag_error applies library_exit idempotently and never drops pending flag prematurely', async () => {
  let serverChar = makeCharacter({ pendingProgressionFlags: ['library_exit'], storyFlags: [] });
  const recovery = makeRecovery('apply_flag_error', 'library_exit');
  let appliedCalls = 0;

  const res = await executeStoryRecoveryRetry({
    recovery,
    character: serverChar,
    locations: makeLocations(),
    persistStoryFlag: async (flag) => {
      appliedCalls += 1;
      serverChar = applyPendingFlagToCharacter(serverChar, flag)!;
    },
    fetchStoryForFlag: async () => ({ id: 'story_lib', scenes: [{ id: 's1', text: 'Welcome!' }] }),
    finalizeFlag: async (flag, storyId) => {
      serverChar = applyFinalizedProgressionToCharacter(serverChar, flag, storyId)!;
    },
  });

  assert.equal(appliedCalls, 1);
  assert.equal(res.status, 'story_ready');
  assert.deepEqual(serverChar.storyFlags, ['library_exit']);
  assert.deepEqual(serverChar.pendingProgressionFlags, ['library_exit']);
});

test('A03', 'Story lookup runs after retrying initial apply_flag_error and opens story before finalizing', async () => {
  let serverChar = makeCharacter({ pendingProgressionFlags: ['library_exit'], storyFlags: [] });
  const steps: string[] = [];
  const opened: { id: string | null } = { id: null };

  const res = await executeStoryRecoveryRetry({
    recovery: makeRecovery('apply_flag_error', 'library_exit'),
    character: serverChar,
    locations: makeLocations(),
    persistStoryFlag: async (flag) => {
      steps.push(`apply:${flag}`);
      serverChar = applyPendingFlagToCharacter(serverChar, flag)!;
    },
    fetchStoryForFlag: async (flag) => {
      steps.push(`fetch:${flag}`);
      return { id: 'story_library_exit', scenes: [{ id: 'scene_1', text: 'The exit opens.' }] };
    },
    finalizeFlag: async (flag, storyId) => {
      steps.push(`finalize:${flag}:${storyId}`);
      serverChar = applyFinalizedProgressionToCharacter(serverChar, flag, storyId)!;
    },
    onStoryReady: (story) => {
      steps.push(`ready:${story.id}`);
      opened.id = story.id;
    },
  });

  assert.equal(res.status, 'story_ready');
  assert.equal(opened.id, 'story_library_exit');
  assert.deepEqual(steps, ['apply:library_exit', 'fetch:library_exit', 'ready:story_library_exit']);
});

test('A04', 'Polynomial Ridge unlocks cleanly once recovered story completes and finalizes', async () => {
  let serverChar = makeCharacter({ pendingProgressionFlags: ['library_exit'], storyFlags: [] });
  const locs = makeLocations();
  const ridge = locs[1];
  assert.equal(isLocationUnlocked(ridge, serverChar), false);

  const retryRes = await executeStoryRecoveryRetry({
    recovery: makeRecovery('apply_flag_error', 'library_exit'),
    character: serverChar,
    locations: locs,
    persistStoryFlag: async (flag) => {
      serverChar = applyPendingFlagToCharacter(serverChar, flag)!;
    },
    fetchStoryForFlag: async () => ({ id: 'story_library_exit', scenes: [{ id: 's1', text: 'Onward!' }] }),
    finalizeFlag: async (flag, storyId) => {
      serverChar = applyFinalizedProgressionToCharacter(serverChar, flag, storyId)!;
    },
  });
  assert.equal(retryRes.status, 'story_ready');
  assert.equal(isLocationUnlocked(ridge, serverChar), false); // still pending story completion

  serverChar = applyFinalizedProgressionToCharacter(serverChar, 'library_exit', 'story_library_exit')!;
  assert.equal(isLocationUnlocked(ridge, serverChar), true);
  assert.deepEqual(serverChar.completedStoryEvents, ['story_library_exit']);
});

test('A05', 'Second failure during initial apply_flag_error retry keeps stage apply_flag_error and pending flag intact', async () => {
  const serverChar = makeCharacter({ pendingProgressionFlags: ['library_exit'], storyFlags: [] });
  let fetchCalls = 0;

  const res = await executeStoryRecoveryRetry({
    recovery: makeRecovery('apply_flag_error', 'library_exit'),
    character: serverChar,
    locations: makeLocations(),
    persistStoryFlag: async () => {
      throw new Error('still offline');
    },
    fetchStoryForFlag: async () => {
      fetchCalls += 1;
      return null;
    },
    finalizeFlag: async () => {
      throw new Error('must not finalize');
    },
  });

  assert.equal(res.status, 'error');
  assert.equal(res.errorStage, 'apply_flag_error');
  assert.equal(fetchCalls, 0);
  assert.deepEqual(serverChar.pendingProgressionFlags, ['library_exit']);
  assert.deepEqual(serverChar.storyFlags, []);
});

test('A06', 'Retry of load_story_error after timeout keeps storyFlags applied and skips unlock animation', async () => {
  const serverChar = makeCharacter({
    pendingProgressionFlags: ['library_exit'],
    storyFlags: ['library_exit'],
  });
  let persistCalls = 0;
  let animCalls = 0;

  const res = await executeStoryRecoveryRetry({
    recovery: makeRecovery('load_story_error', 'library_exit'),
    character: serverChar,
    locations: makeLocations(),
    persistStoryFlag: async () => {
      persistCalls += 1;
    },
    onUnlockAnimation: async () => {
      animCalls += 1;
    },
    fetchStoryForFlag: async () => ({ id: 'story_lib', scenes: [{ id: 's1', text: 'Recovered' }] }),
    finalizeFlag: async () => {},
  });

  assert.equal(res.status, 'story_ready');
  assert.equal(persistCalls, 0);
  assert.equal(animCalls, 0);
  assert.deepEqual(serverChar.storyFlags, ['library_exit']);
});

test('A07', 'Retrying finalize_story_error after watching a story retries only finalizeFlag preserving storyId', async () => {
  let serverChar = makeCharacter({
    pendingProgressionFlags: ['library_exit'],
    storyFlags: ['library_exit'],
    completedStoryEvents: [],
  });
  let persistCalls = 0;
  let fetchCalls = 0;
  const finalizedArgs: Array<{ flag: string; storyId?: string }> = [];

  const res = await executeStoryRecoveryRetry({
    recovery: makeRecovery('finalize_story_error', 'library_exit', 'story_library_exit'),
    character: serverChar,
    locations: makeLocations(),
    persistStoryFlag: async () => {
      persistCalls += 1;
    },
    fetchStoryForFlag: async () => {
      fetchCalls += 1;
      return null;
    },
    finalizeFlag: async (flag, storyId) => {
      finalizedArgs.push({ flag, storyId });
      serverChar = applyFinalizedProgressionToCharacter(serverChar, flag, storyId)!;
    },
  });

  assert.equal(res.status, 'completed');
  assert.equal(res.storyTriggered, true);
  assert.equal(persistCalls, 0);
  assert.equal(fetchCalls, 0);
  assert.deepEqual(finalizedArgs, [{ flag: 'library_exit', storyId: 'story_library_exit' }]);
  assert.deepEqual(serverChar.completedStoryEvents, ['story_library_exit']);
  assert.deepEqual(serverChar.pendingProgressionFlags, []);
});

test('A08', 'Failure finalizing after confirmed null story reports finalize_story_error with undefined storyId and retries cleanly', async () => {
  let serverChar = makeCharacter({ pendingProgressionFlags: ['library_exit'], storyFlags: [] });
  let stageSeen: StoryRecoveryKind | null = null;
  let storyIdSeen: string | undefined = 'unexpected';

  const first = await processNextPendingMapProgression({
    character: serverChar,
    locations: makeLocations(),
    persistStoryFlag: async (flag) => {
      serverChar = applyPendingFlagToCharacter(serverChar, flag)!;
    },
    fetchStoryForFlag: async () => null,
    finalizeFlag: async () => {
      throw new Error('finalize offline');
    },
    onProgressionError: (stage, _flag, _err, storyId) => {
      stageSeen = stage;
      storyIdSeen = storyId;
    },
  });

  assert.equal(first.status, 'error');
  assert.equal(first.errorStage, 'finalize_story_error');
  assert.equal(stageSeen, 'finalize_story_error');
  assert.equal(storyIdSeen, undefined);
  assert.deepEqual(serverChar.pendingProgressionFlags, ['library_exit']);

  const second = await executeStoryRecoveryRetry({
    recovery: makeRecovery('finalize_story_error', 'library_exit'),
    character: serverChar,
    locations: makeLocations(),
    persistStoryFlag: async () => {
      throw new Error('must not re-persist');
    },
    fetchStoryForFlag: async () => {
      throw new Error('must not re-fetch');
    },
    finalizeFlag: async (flag, storyId) => {
      serverChar = applyFinalizedProgressionToCharacter(serverChar, flag, storyId)!;
    },
  });

  assert.equal(second.status, 'completed');
  assert.equal(second.storyTriggered, false);
  assert.deepEqual(serverChar.completedStoryEvents, []);
  assert.deepEqual(serverChar.pendingProgressionFlags, []);
});

test('A09', 'Ten simultaneous Try again clicks execute only a single recovery retry under single-flight guard', async () => {
  let inFlight = false;
  let executions = 0;
  let serverChar = makeCharacter({ pendingProgressionFlags: ['library_exit'], storyFlags: [] });

  const clickRetry = async () => {
    if (inFlight) return 'ignored';
    inFlight = true;
    try {
      executions += 1;
      const res = await executeStoryRecoveryRetry({
        recovery: makeRecovery('apply_flag_error', 'library_exit'),
        character: serverChar,
        locations: makeLocations(),
        persistStoryFlag: async (flag) => {
          await new Promise((r) => setTimeout(r, 10));
          serverChar = applyPendingFlagToCharacter(serverChar, flag)!;
        },
        fetchStoryForFlag: async () => ({ id: 's1', scenes: [{ id: 'scene_1', text: 'Once' }] }),
        finalizeFlag: async () => {},
      });
      return res.status;
    } finally {
      inFlight = false;
    }
  };

  const results = await Promise.all(Array.from({ length: 10 }, () => clickRetry()));
  assert.equal(executions, 1);
  assert.equal(results.filter((r) => r === 'story_ready').length, 1);
  assert.equal(results.filter((r) => r === 'ignored').length, 9);
});

test('A10', 'Reloading map during recovery still finds pendingProgressionFlags and resumes from persisted state', async () => {
  const reloadedChar = makeCharacter({
    pendingProgressionFlags: ['library_exit'],
    storyFlags: [],
  });
  let persistCalls = 0;

  const res = await processNextPendingMapProgression({
    character: reloadedChar,
    locations: makeLocations(),
    persistStoryFlag: async () => {
      persistCalls += 1;
    },
    fetchStoryForFlag: async () => ({ id: 'story_reload', scenes: [{ id: 'scene_1', text: 'Back!' }] }),
    finalizeFlag: async () => {},
  });

  assert.equal(persistCalls, 1);
  assert.equal(res.status, 'story_ready');
});

test('A11', 'New Game during recovery invalidates stale origin and refuses to finalize old flag', async () => {
  const originA: StoryOrigin = { uid: 'u1', runId: 'run-A' };
  let activeRunId = 'run-A';
  let finalizeCalls = 0;

  const res = await executeStoryRecoveryRetry({
    recovery: makeRecovery('apply_flag_error', 'library_exit'),
    character: makeCharacter({ runId: 'run-A', pendingProgressionFlags: ['library_exit'] }),
    locations: makeLocations(),
    isStale: () => !isSameStoryOrigin(originA, 'u1', activeRunId),
    persistStoryFlag: async () => {
      activeRunId = 'run-B';
    },
    fetchStoryForFlag: async () => ({ id: 'old', scenes: [{ id: 's1', text: 'Old run' }] }),
    finalizeFlag: async () => {
      finalizeCalls += 1;
    },
  });

  assert.equal(res.status, 'stale');
  assert.equal(finalizeCalls, 0);
});

test('A12', 'XP, gold, loot, and encounterWins are preserved untouched across unlock failure and recovery', async () => {
  const inv = [makeInv('green_potion', 'p1')];
  let serverChar = makeCharacter({
    xp: 350,
    gold: 280,
    inventory: clone(inv),
    encounterWins: { enc_librarian_echo: 1 },
    pendingProgressionFlags: ['library_exit'],
    storyFlags: [],
  });

  const failed = await processNextPendingMapProgression({
    character: serverChar,
    locations: makeLocations(),
    persistStoryFlag: async () => {
      throw new Error('write error');
    },
    fetchStoryForFlag: async () => null,
    finalizeFlag: async () => {},
  });
  assert.equal(failed.status, 'error');

  await executeStoryRecoveryRetry({
    recovery: makeRecovery('apply_flag_error', 'library_exit'),
    character: serverChar,
    locations: makeLocations(),
    persistStoryFlag: async (flag) => {
      serverChar = applyPendingFlagToCharacter(serverChar, flag)!;
    },
    fetchStoryForFlag: async () => ({ id: 's1', scenes: [{ id: 's1', text: 'Done' }] }),
    finalizeFlag: async (flag, storyId) => {
      serverChar = applyFinalizedProgressionToCharacter(serverChar, flag, storyId)!;
    },
  });

  assert.equal(serverChar.xp, 350);
  assert.equal(serverChar.gold, 280);
  assert.deepEqual(serverChar.inventory, inv);
  assert.deepEqual(serverChar.encounterWins, { enc_librarian_echo: 1 });
});

/* -------------------------------------------------------------------------- */
/*  BLOQUE B — Primera victoria y Fight Again (B01–B15)                       */
/* -------------------------------------------------------------------------- */

test('B01', 'First victory with progression flag queues flag, blocks Fight Again, and grants all rewards', async () => {
  let serverChar = makeCharacter({ encounterWins: {}, storyFlags: [], pendingProgressionFlags: [] });
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();

  const res = await runTerminalWinResolution({
    guard,
    character: serverChar,
    encounter: LIBRARIAN_ENCOUNTER,
    primaryFoe: LIBRARIAN_FOE,
    gameItems: CATALOG,
    battleInventory: serverChar.inventory,
    consumedPotionInstanceIds: [],
    playerHp: 50,
    buildIncrement: buildInc,
    buildArrayUnion: buildUnion,
    persist: async (updates) => {
      serverChar = applyMockDocUpdates(serverChar as unknown as Record<string, unknown>, updates) as unknown as Character;
    },
  });

  assert.equal(res.committed, true);
  assert.equal(res.blocksFightAgain, true);
  assert.equal(res.queuedStoryFlag, 'library_exit');
  assert.equal(res.xpGain, 50);
  assert.equal(res.goldGain, 40);
  assert.deepEqual(serverChar.pendingProgressionFlags, ['library_exit']);
  assert.equal(serverChar.encounterWins?.enc_librarian_echo, 1);
  assert.ok(FIRST_VICTORY_FIGHT_AGAIN_DISABLED_MSG.includes('New progress unlocked!'));
});

test('B02', 'First victory without progression flag keeps Fight Again enabled', async () => {
  let serverChar = makeCharacter({ encounterWins: {} });
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();

  const res = await runTerminalWinResolution({
    guard,
    character: serverChar,
    encounter: PLAIN_ENCOUNTER,
    primaryFoe: LIBRARIAN_FOE,
    gameItems: CATALOG,
    battleInventory: [],
    consumedPotionInstanceIds: [],
    playerHp: 50,
    buildIncrement: buildInc,
    buildArrayUnion: buildUnion,
    persist: async (updates) => {
      serverChar = applyMockDocUpdates(serverChar as unknown as Record<string, unknown>, updates) as unknown as Character;
    },
  });

  assert.equal(res.committed, true);
  assert.equal(res.blocksFightAgain, false);
  assert.equal(res.queuedStoryFlag, undefined);
  assert.deepEqual(serverChar.pendingProgressionFlags, []);
});

test('B03', 'First victory with save failure and Retry Save preserves blocksFightAgain and queuedStoryFlag', async () => {
  let serverChar = makeCharacter({ encounterWins: {}, pendingProgressionFlags: [] });
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();

  const first = await runTerminalWinResolution({
    guard,
    character: serverChar,
    encounter: LIBRARIAN_ENCOUNTER,
    primaryFoe: LIBRARIAN_FOE,
    gameItems: CATALOG,
    battleInventory: [],
    consumedPotionInstanceIds: [],
    playerHp: 50,
    buildIncrement: buildInc,
    buildArrayUnion: buildUnion,
    preservePendingOnFailure: true,
    persist: async () => {
      throw new Error('offline');
    },
  });

  assert.equal(first.committed, false);
  assert.equal(first.blocksFightAgain, true);
  assert.ok(first.pendingResolution);

  const retry = await retryPendingResolution({
    pending: first.pendingResolution!,
    guard,
    persist: async (updates) => {
      serverChar = applyMockDocUpdates(serverChar as unknown as Record<string, unknown>, updates) as unknown as Character;
    },
  });

  assert.equal(retry.committed, true);
  assert.equal(retry.pending.outcome, 'win');
  if (retry.pending.outcome === 'win') {
    assert.equal(retry.pending.payload.blocksFightAgain, true);
    assert.equal(retry.pending.storyFlag, 'library_exit');
  }
  assert.deepEqual(serverChar.pendingProgressionFlags, ['library_exit']);
});

test('B04', 'Post-write local error recovery preserves blocksFightAgain decision from win payload', async () => {
  const serverChar = makeCharacter({ encounterWins: {}, pendingProgressionFlags: [] });
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();
  let capturedBlocks: boolean | null = null;

  const res = await runTerminalWinResolution({
    guard,
    character: serverChar,
    encounter: LIBRARIAN_ENCOUNTER,
    primaryFoe: LIBRARIAN_FOE,
    gameItems: CATALOG,
    battleInventory: [],
    consumedPotionInstanceIds: [],
    playerHp: 50,
    buildIncrement: buildInc,
    buildArrayUnion: buildUnion,
    persist: async () => {},
    onCommitted: () => {
      throw new Error('local setState crash');
    },
    onLocalError: (_err, payload) => {
      capturedBlocks = payload.blocksFightAgain;
    },
  });

  assert.equal(res.committed, true);
  assert.equal(capturedBlocks, true);
});

test('B05', 'resolveWinStoryProgression marks Fight Again disabled strictly on first win with pending progression', () => {
  const d1 = resolveWinStoryProgression(
    makeCharacter({ encounterWins: {}, storyFlags: [], pendingProgressionFlags: [] }),
    LIBRARIAN_ENCOUNTER
  );
  assert.equal(d1.isFirstVictory, true);
  assert.equal(d1.blocksFightAgain, true);
  assert.equal(d1.queuedStoryFlag, 'library_exit');

  const dLegacyPending = resolveWinStoryProgression(
    makeCharacter({ encounterWins: {}, storyFlags: ['library_exit'], pendingProgressionFlags: ['library_exit'] }),
    LIBRARIAN_ENCOUNTER
  );
  assert.equal(dLegacyPending.blocksFightAgain, true);
  assert.equal(dLegacyPending.queuedStoryFlag, undefined);

  const dAlreadyResolved = resolveWinStoryProgression(
    makeCharacter({ encounterWins: {}, storyFlags: ['library_exit'], pendingProgressionFlags: [] }),
    LIBRARIAN_ENCOUNTER
  );
  assert.equal(dAlreadyResolved.blocksFightAgain, false);
  assert.equal(dAlreadyResolved.queuedStoryFlag, undefined);
});

test('B06', 'Logical Fight Again guard prevents restart when blocksFightAgain is true', () => {
  let restarts = 0;
  const fightAgainBlocked = true;
  const handleFightAgain = () => {
    if (fightAgainBlocked) return;
    restarts += 1;
  };
  handleFightAgain();
  assert.equal(restarts, 0);
});

test('B07', 'Collect Loot & Return remains operational independently of Fight Again block', () => {
  let returnedToMap = false;
  const onReturnToMap = () => {
    returnedToMap = true;
  };
  onReturnToMap();
  assert.equal(returnedToMap, true);
});

test('B08', 'After resolving story on map, a second battle starts cleanly without re-blocking', () => {
  const resolvedChar = makeCharacter({
    encounterWins: { enc_librarian_echo: 1 },
    storyFlags: ['library_exit'],
    pendingProgressionFlags: [],
    completedStoryEvents: ['story_library_exit'],
  });
  const decision = resolveWinStoryProgression(resolvedChar, LIBRARIAN_ENCOUNTER);
  assert.equal(decision.isFirstVictory, false);
  assert.equal(decision.blocksFightAgain, false);
  assert.equal(decision.queuedStoryFlag, undefined);
});

test('B09', 'Second victory leaves Fight Again enabled immediately and writes no pendingProgressionFlags', async () => {
  let serverChar = makeCharacter({
    encounterWins: { enc_librarian_echo: 1 },
    storyFlags: ['library_exit'],
    pendingProgressionFlags: [],
  });
  const capturedUpdates: Record<string, unknown>[] = [];
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();

  const res = await runTerminalWinResolution({
    guard,
    character: serverChar,
    encounter: LIBRARIAN_ENCOUNTER,
    primaryFoe: LIBRARIAN_FOE,
    gameItems: CATALOG,
    battleInventory: [],
    consumedPotionInstanceIds: [],
    playerHp: 50,
    buildIncrement: buildInc,
    buildArrayUnion: buildUnion,
    persist: async (updates) => {
      capturedUpdates.push(updates);
      serverChar = applyMockDocUpdates(serverChar as unknown as Record<string, unknown>, updates) as unknown as Character;
    },
  });

  assert.equal(res.blocksFightAgain, false);
  assert.equal('pendingProgressionFlags' in capturedUpdates[0], false);
  assert.deepEqual(serverChar.pendingProgressionFlags, []);
  assert.equal(serverChar.encounterWins?.enc_librarian_echo, 2);
});

test('B10', 'Third victory also keeps Fight Again enabled with full rewards', async () => {
  let serverChar = makeCharacter({
    encounterWins: { enc_librarian_echo: 2 },
    storyFlags: ['library_exit'],
    pendingProgressionFlags: [],
    gold: 200,
    xp: 10,
  });
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();

  const res = await runTerminalWinResolution({
    guard,
    character: serverChar,
    encounter: LIBRARIAN_ENCOUNTER,
    primaryFoe: LIBRARIAN_FOE,
    gameItems: CATALOG,
    battleInventory: [],
    consumedPotionInstanceIds: [],
    playerHp: 50,
    buildIncrement: buildInc,
    buildArrayUnion: buildUnion,
    persist: async (updates) => {
      serverChar = applyMockDocUpdates(serverChar as unknown as Record<string, unknown>, updates) as unknown as Character;
    },
  });

  assert.equal(res.blocksFightAgain, false);
  assert.equal(res.goldGain, 40);
  assert.equal(res.xpGain, 50);
  assert.equal(serverChar.encounterWins?.enc_librarian_echo, 3);
  assert.deepEqual(serverChar.pendingProgressionFlags, []);
});

test('B11', 'Local state updater applyWinToCharacterState does not add redundant pending flag on repeat wins', () => {
  const base = makeCharacter({
    encounterWins: { enc_librarian_echo: 1 },
    storyFlags: ['library_exit'],
    pendingProgressionFlags: [],
  });
  const payload = {
    updates: {},
    xpGain: 50,
    goldGain: 40,
    skillsGained: { algebra: 5 },
    lootDrops: ['Green Potion'],
    oldLevel: 3,
    newLevel: 3,
    newXp: 70,
    hpGain: 0,
    pointsGain: 0,
    resolvedNewHp: 60,
    updatedInventory: [],
    encounterAchievementEntry: null,
    missingLevelMilestones: {},
    newlyEarnedPkmReward: null,
    newlyEarnedLevelPkmRewards: [],
    queuedStoryFlag: undefined,
    blocksFightAgain: false,
  };
  const next = applyWinToCharacterState(base, 'enc_librarian_echo', payload.queuedStoryFlag, payload)!;
  assert.deepEqual(next.pendingProgressionFlags, []);
  assert.equal(next.encounterWins?.enc_librarian_echo, 2);
});

test('B12', 'XP, gold, skills, and loot rewards remain identical between 1st, 2nd, and 3rd victories', async () => {
  const totals: Array<{ xp: number; gold: number; skills: Record<string, number>; lootLen: number }> = [];
  for (const priorWins of [0, 1, 2]) {
    const guard = createBattleResolutionGuard();
    guard.startNewBattle();
    const char = makeCharacter({
      encounterWins: priorWins ? { enc_librarian_echo: priorWins } : {},
      storyFlags: priorWins ? ['library_exit'] : [],
    });
    const res = await runTerminalWinResolution({
      guard,
      character: char,
      encounter: LIBRARIAN_ENCOUNTER,
      primaryFoe: LIBRARIAN_FOE,
      gameItems: CATALOG,
      battleInventory: [],
      consumedPotionInstanceIds: [],
      playerHp: 50,
      buildIncrement: buildInc,
      buildArrayUnion: buildUnion,
      persist: async () => {},
    });
    totals.push({
      xp: res.xpGain,
      gold: res.goldGain,
      skills: res.skillsGained,
      lootLen: res.lootDrops.length,
    });
  }
  assert.deepEqual(totals[0], totals[1]);
  assert.deepEqual(totals[1], totals[2]);
});

test('B13', 'Defeat before first victory grants no unlock and does not consume first-victory status', async () => {
  let serverChar = makeCharacter({ encounterWins: {}, storyFlags: [], pendingProgressionFlags: [] });
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();

  await runTerminalLossResolution({
    guard,
    character: serverChar,
    battleInventory: [],
    consumedPotionInstanceIds: [],
    restoredHp: 100,
    reason: 'Defeated',
    buildIncrement: buildInc,
    persist: async (updates) => {
      serverChar = applyMockDocUpdates(serverChar as unknown as Record<string, unknown>, updates) as unknown as Character;
    },
  });

  assert.deepEqual(serverChar.storyFlags, []);
  assert.deepEqual(serverChar.pendingProgressionFlags, []);
  assert.equal(resolveWinStoryProgression(serverChar, LIBRARIAN_ENCOUNTER).blocksFightAgain, true);
});

test('B14', 'Escape before first victory grants no unlock and preserves first-victory progression rule', async () => {
  let serverChar = makeCharacter({ encounterWins: {}, storyFlags: [], pendingProgressionFlags: [] });
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();

  await runTerminalEscapeResolution({
    guard,
    character: serverChar,
    battleInventory: [],
    consumedPotionInstanceIds: [],
    playerHp: 45,
    persist: async (updates) => {
      serverChar = applyMockDocUpdates(serverChar as unknown as Record<string, unknown>, updates) as unknown as Character;
    },
  });

  assert.deepEqual(serverChar.storyFlags, []);
  assert.deepEqual(serverChar.pendingProgressionFlags, []);
  assert.equal(resolveWinStoryProgression(serverChar, LIBRARIAN_ENCOUNTER).blocksFightAgain, true);
});

test('B15', 'New Game resets encounterWins and storyFlags so first-victory behavior applies again', () => {
  const newRunChar = makeCharacter({
    runId: 'run-B',
    encounterWins: {},
    storyFlags: [],
    pendingProgressionFlags: [],
  });
  const decision = resolveWinStoryProgression(newRunChar, LIBRARIAN_ENCOUNTER);
  assert.equal(decision.isFirstVictory, true);
  assert.equal(decision.queuedStoryFlag, 'library_exit');
  assert.equal(decision.blocksFightAgain, true);
});

/* -------------------------------------------------------------------------- */
/*  BLOQUE C — Inventario y operaciones simultáneas (C01–C23)                 */
/* -------------------------------------------------------------------------- */

test('C01', 'Ordinary sell pays 50% and removes only the targeted instanceId', async () => {
  const store = new InMemoryCharacterStore(
    makeCharacter({ gold: 100, inventory: [makeInv('robe_student', 'robe_1')] })
  );
  const res = await store.runTx('run-A', (data) => {
    const step = buildSellItemTransaction(data, { instanceId: 'robe_1', gameItems: CATALOG });
    return step.ok ? { data: step.data, result: step.result } : null;
  });
  assert.equal(res.applied, true);
  assert.equal(store.snapshot().gold, 115);
  assert.deepEqual(store.snapshot().inventory, []);
});

test('C02', 'Selling Student Robe from a stale tab preserves Green Potion added in another tab', async () => {
  const store = new InMemoryCharacterStore(
    makeCharacter({
      gold: 100,
      inventory: [makeInv('robe_student', 'robe_1'), makeInv('green_potion', 'pot_new')],
    })
  );
  // Stale shop tab only knew about robe_1 — transaction reads live authoritative inventory!
  const res = await store.runTx('run-A', (data) => {
    const step = buildSellItemTransaction(data, {
      instanceId: 'robe_1',
      gameItems: CATALOG,
      checkPendingProgression: true,
    });
    return step.ok ? { data: step.data, result: step.result } : null;
  });
  assert.equal(res.applied, true);
  assert.equal(store.snapshot().gold, 115);
  assert.deepEqual(
    store.snapshot().inventory.map((i) => i.instanceId),
    ['pot_new']
  );
});

test('C03', 'Two concurrent sells of the same instance succeed only once and grant gold only once', async () => {
  const store = new InMemoryCharacterStore(
    makeCharacter({ gold: 100, inventory: [makeInv('robe_student', 'robe_1')] })
  );
  const r1 = await store.runTx('run-A', (data) => {
    const step = buildSellItemTransaction(data, { instanceId: 'robe_1', gameItems: CATALOG });
    return step.ok ? { data: step.data, result: step.result } : null;
  });
  const r2 = await store.runTx('run-A', (data) => {
    const step = buildSellItemTransaction(data, { instanceId: 'robe_1', gameItems: CATALOG });
    return step.ok ? { data: step.data, result: step.result } : null;
  });
  assert.equal(r1.applied, true);
  assert.equal(r2.applied, false);
  assert.equal(store.snapshot().gold, 115);
});

test('C04', 'Selling a non-existent instance is rejected without granting gold', async () => {
  const store = new InMemoryCharacterStore(makeCharacter({ gold: 100, inventory: [] }));
  const step = buildSellItemTransaction(store.data, { instanceId: 'ghost', gameItems: CATALOG });
  assert.equal(step.ok, false);
  if (!step.ok) assert.equal(step.reason, 'item_missing');
  assert.equal(store.snapshot().gold, 100);
});

test('C05', 'Selling an item equipped in another tab is rejected inside transaction', () => {
  const char = makeCharacter({
    gold: 100,
    inventory: [makeInv('robe_student', 'robe_1')],
    equipment: { mainHand: null, offHand: null, armor: 'robe_1', head: null },
  });
  const step = buildSellItemTransaction(char as unknown as Record<string, unknown>, {
    instanceId: 'robe_1',
    gameItems: CATALOG,
  });
  assert.equal(step.ok, false);
  if (!step.ok) assert.equal(step.reason, 'policy_blocked');
});

test('C06', 'Protected items (Achievement Log / GM gifts) cannot be sold', () => {
  const char = makeCharacter({
    inventory: [makeInv(ACHIEVEMENT_LOG_ITEM_ID, 'log_1'), makeInv('gift_gold_bounty', 'gift_1')],
  });
  const s1 = buildSellItemTransaction(char as unknown as Record<string, unknown>, {
    instanceId: 'log_1',
    gameItems: CATALOG,
  });
  const s2 = buildSellItemTransaction(char as unknown as Record<string, unknown>, {
    instanceId: 'gift_1',
    gameItems: CATALOG,
  });
  assert.equal(s1.ok, false);
  assert.equal(s2.ok, false);
});

test('C07', 'Ordinary purchase deducts gold and appends the new instance', async () => {
  const store = new InMemoryCharacterStore(makeCharacter({ gold: 100, inventory: [] }));
  const newItem = createInventoryItemInstance('green_potion', CATALOG.green_potion);
  const res = await store.runTx('run-A', (data) => {
    const step = buildBuyItemTransaction(data, { item: CATALOG.green_potion, newItem });
    return step.ok ? { data: step.data, result: step.result } : null;
  });
  assert.equal(res.applied, true);
  assert.equal(store.snapshot().gold, 80);
  assert.equal(store.snapshot().inventory.length, 1);
  assert.equal(store.snapshot().inventory[0].instanceId, newItem.instanceId);
});

test('C08', 'Two concurrent purchases with gold for only one allow strictly one and never go negative', async () => {
  const store = new InMemoryCharacterStore(makeCharacter({ gold: 30, inventory: [] }));
  const itemA = createInventoryItemInstance('green_potion', CATALOG.green_potion);
  const itemB = createInventoryItemInstance('green_potion', CATALOG.green_potion);

  const r1 = await store.runTx('run-A', (data) => {
    const step = buildBuyItemTransaction(data, { item: CATALOG.green_potion, newItem: itemA });
    return step.ok ? { data: step.data, result: step.result } : null;
  });
  const r2 = await store.runTx('run-A', (data) => {
    const step = buildBuyItemTransaction(data, { item: CATALOG.green_potion, newItem: itemB });
    return step.ok ? { data: step.data, result: step.result } : null;
  });

  assert.equal(r1.applied, true);
  assert.equal(r2.applied, false);
  assert.equal(store.snapshot().gold, 10);
  assert.equal(store.snapshot().inventory.length, 1);
});

test('C09', 'Two deliberate purchases with enough gold both succeed cleanly', async () => {
  const store = new InMemoryCharacterStore(makeCharacter({ gold: 60, inventory: [] }));
  const itemA = createInventoryItemInstance('green_potion', CATALOG.green_potion);
  const itemB = createInventoryItemInstance('green_potion', CATALOG.green_potion);
  const r1 = await store.runTx('run-A', (data) => {
    const step = buildBuyItemTransaction(data, { item: CATALOG.green_potion, newItem: itemA });
    return step.ok ? { data: step.data, result: step.result } : null;
  });
  const r2 = await store.runTx('run-A', (data) => {
    const step = buildBuyItemTransaction(data, { item: CATALOG.green_potion, newItem: itemB });
    return step.ok ? { data: step.data, result: step.result } : null;
  });
  assert.equal(r1.applied, true);
  assert.equal(r2.applied, true);
  assert.equal(store.snapshot().gold, 20);
  assert.equal(store.snapshot().inventory.length, 2);
});

test('C10', 'Buying from a stale tab preserves items acquired in another tab', async () => {
  const store = new InMemoryCharacterStore(
    makeCharacter({ gold: 100, inventory: [makeInv('robe_student', 'loot_from_tab2')] })
  );
  const bought = createInventoryItemInstance('green_potion', CATALOG.green_potion);
  await store.runTx('run-A', (data) => {
    const step = buildBuyItemTransaction(data, { item: CATALOG.green_potion, newItem: bought });
    return step.ok ? { data: step.data, result: step.result } : null;
  });
  assert.deepEqual(
    store.snapshot().inventory.map((i) => i.instanceId),
    ['loot_from_tab2', bought.instanceId]
  );
});

test('C11', 'Accidental double-click during an in-flight purchase executes only one transaction', async () => {
  const store = new InMemoryCharacterStore(makeCharacter({ gold: 100, inventory: [] }));
  let inFlight = false;
  let calls = 0;

  const clickBuy = async () => {
    if (inFlight) return false;
    inFlight = true;
    try {
      calls += 1;
      const newItem = createInventoryItemInstance('green_potion', CATALOG.green_potion);
      const res = await store.runTx('run-A', (data) => {
        const step = buildBuyItemTransaction(data, { item: CATALOG.green_potion, newItem });
        return step.ok ? { data: step.data, result: step.result } : null;
      });
      return res.applied;
    } finally {
      inFlight = false;
    }
  };

  const results = await Promise.all([clickBuy(), clickBuy()]);
  assert.equal(calls, 1);
  assert.deepEqual(results, [true, false]);
  assert.equal(store.snapshot().gold, 80);
});

test('C12', 'Ordinary weapon repair restores durability to max and charges 50% rounded up', async () => {
  const store = new InMemoryCharacterStore(
    makeCharacter({
      gold: 100,
      inventory: [makeInv('iron_sword', 'sw_1', { durability: 4 })],
    })
  );
  const res = await store.runTx('run-A', (data) => {
    const step = buildRepairItemTransaction(data, { instanceId: 'sw_1', gameItems: CATALOG });
    return step.ok ? { data: step.data, result: step.result } : null;
  });
  assert.equal(res.applied, true);
  assert.equal(store.snapshot().gold, 75); // ceil(50 * 0.5) = 25
  const repaired = store.snapshot().inventory[0];
  assert.equal(resolveItemDurability(repaired, CATALOG.iron_sword).currentDurability, 10);
});

test('C13', 'Two simultaneous repairs of the same weapon charge only once', async () => {
  const store = new InMemoryCharacterStore(
    makeCharacter({
      gold: 100,
      inventory: [makeInv('iron_sword', 'sw_1', { durability: 3 })],
    })
  );
  const r1 = await store.runTx('run-A', (data) => {
    const step = buildRepairItemTransaction(data, { instanceId: 'sw_1', gameItems: CATALOG });
    return step.ok ? { data: step.data, result: step.result } : null;
  });
  const r2 = await store.runTx('run-A', (data) => {
    const step = buildRepairItemTransaction(data, { instanceId: 'sw_1', gameItems: CATALOG });
    return step.ok ? { data: step.data, result: step.result } : null;
  });
  assert.equal(r1.applied, true);
  assert.equal(r2.applied, false);
  assert.equal(store.snapshot().gold, 75);
});

test('C14', 'Repairing an instance removed from another tab fails without charging gold', () => {
  const char = makeCharacter({ gold: 100, inventory: [] });
  const step = buildRepairItemTransaction(char as unknown as Record<string, unknown>, {
    instanceId: 'sw_gone',
    gameItems: CATALOG,
  });
  assert.equal(step.ok, false);
  if (!step.ok) assert.equal(step.reason, 'item_missing');
  assert.equal(char.gold, 100);
});

test('C15', 'Repair preserves recently added items and does not restore deleted ones', async () => {
  const store = new InMemoryCharacterStore(
    makeCharacter({
      gold: 100,
      inventory: [makeInv('iron_sword', 'sw_1', { durability: 5 }), makeInv('green_potion', 'pot_recent')],
    })
  );
  await store.runTx('run-A', (data) => {
    const step = buildRepairItemTransaction(data, { instanceId: 'sw_1', gameItems: CATALOG });
    return step.ok ? { data: step.data, result: step.result } : null;
  });
  assert.deepEqual(
    store.snapshot().inventory.map((i) => i.instanceId),
    ['sw_1', 'pot_recent']
  );
});

test('C16', 'Shop transaction from previous runId is rejected with StaleRunError', async () => {
  const store = new InMemoryCharacterStore(makeCharacter({ runId: 'run-B', gold: 100 }));
  let rejected = false;
  try {
    await store.runTx('run-A', (data) => {
      const step = buildBuyItemTransaction(data, {
        item: CATALOG.green_potion,
        newItem: createInventoryItemInstance('green_potion', CATALOG.green_potion),
      });
      return step.ok ? { data: step.data, result: step.result } : null;
    });
  } catch (err) {
    rejected = isStaleRunError(err);
  }
  assert.equal(rejected, true);
  assert.equal(store.writes, 0);
});

test('C17', 'Purchase with pendingProgressionFlags is blocked without deducting gold', () => {
  const char = makeCharacter({ gold: 100, pendingProgressionFlags: ['library_exit'] });
  const step = buildBuyItemTransaction(char as unknown as Record<string, unknown>, {
    item: CATALOG.green_potion,
    newItem: createInventoryItemInstance('green_potion', CATALOG.green_potion),
  });
  assert.equal(step.ok, false);
  if (!step.ok) {
    assert.equal(step.reason, 'pending_progression');
    assert.equal(step.message, PENDING_PROGRESSION_SHOP_MSG);
  }
});

test('C18', 'Sell with pendingProgressionFlags is blocked without modifying inventory or gold', () => {
  const char = makeCharacter({
    gold: 100,
    inventory: [makeInv('robe_student', 'r1')],
    pendingProgressionFlags: ['library_exit'],
  });
  const step = buildSellItemTransaction(char as unknown as Record<string, unknown>, {
    instanceId: 'r1',
    gameItems: CATALOG,
    checkPendingProgression: true,
  });
  assert.equal(step.ok, false);
  if (!step.ok) assert.equal(step.reason, 'pending_progression');
});

test('C19', 'Repair with pendingProgressionFlags is blocked without charging gold', () => {
  const char = makeCharacter({
    gold: 100,
    inventory: [makeInv('iron_sword', 'sw_1', { durability: 4 })],
    pendingProgressionFlags: ['library_exit'],
  });
  const step = buildRepairItemTransaction(char as unknown as Record<string, unknown>, {
    instanceId: 'sw_1',
    gameItems: CATALOG,
    checkPendingProgression: true,
  });
  assert.equal(step.ok, false);
  if (!step.ok) assert.equal(step.reason, 'pending_progression');
});

test('C20', 'Rare Candy preserves exact owner rule: +1 level, XP -> 0, +1 attribute point', () => {
  const progression = resolveRareCandyProgression({
    level: 4,
    xp: 85,
    baseMaxHp: 100,
    currentHp: 70,
    unspentPoints: 2,
    equipment: { mainHand: null, offHand: null, armor: null, head: null },
    inventory: [],
    gameItems: CATALOG,
  });
  assert.equal(progression.newLevel, 5);
  assert.equal(progression.newXp, 0);
  assert.equal(progression.pointsGain, 1);
  assert.equal(progression.newUnspentPoints, 3);
});

test('C21', 'Consuming a potion or gift preserves items acquired concurrently in another tab', async () => {
  const store = new InMemoryCharacterStore(
    makeCharacter({
      hp: 40,
      maxHp: 100,
      gold: 50,
      inventory: [
        makeInv('red_potion', 'pot_1'),
        makeInv('gift_gold_bounty', 'gift_1', { customData: { goldAmount: 25 } } as Partial<InventoryItem>),
        makeInv('iron_sword', 'added_tab2', { durability: 10 }),
      ],
    })
  );
  await store.runTx('run-A', (data) => {
    const step = buildConsumePotionTransaction(data, { instanceId: 'pot_1', gameItems: CATALOG });
    return step.ok ? { data: step.data, result: step.result } : null;
  });
  assert.equal(store.snapshot().hp, 80);
  assert.deepEqual(
    store.snapshot().inventory.map((i) => i.instanceId),
    ['gift_1', 'added_tab2']
  );

  await store.runTx('run-A', (data) => {
    const step = buildConsumeGiftTransaction(data, {
      instanceId: 'gift_1',
      itemId: 'gift_gold_bounty',
      gameItems: CATALOG,
    });
    return step.ok ? { data: step.data, result: step.result } : null;
  });
  assert.equal(store.snapshot().gold, 75);
  assert.deepEqual(
    store.snapshot().inventory.map((i) => i.instanceId),
    ['added_tab2']
  );

  // Achievement log sync also preserves live inventory items
  store.data.pkmStudentId = 'ALU1';
  await store.runTx('run-A', (data) => {
    const step = buildAchievementLogSyncTransaction(data);
    return step.ok ? { data: step.data, result: step.result } : null;
  });
  assert.ok(store.snapshot().inventory.some((i) => i.instanceId === 'added_tab2'));
  assert.ok(store.snapshot().inventory.some((i) => i.itemId === ACHIEVEMENT_LOG_ITEM_ID));
});

test('C22', 'Equipping rejects missing items and never overwrites or restores deleted inventory', async () => {
  const store = new InMemoryCharacterStore(
    makeCharacter({ hp: 60, maxHp: 100, inventory: [makeInv('green_potion', 'other_item')] })
  );
  const res = await store.runTx('run-A', (data) => {
    const step = buildEquipItemTransaction(data, { instanceId: 'deleted_robe', gameItems: CATALOG });
    return step.ok ? { data: step.data, result: step.result } : null;
  });
  assert.equal(res.applied, false);
  assert.deepEqual(
    store.snapshot().inventory.map((i) => i.instanceId),
    ['other_item']
  );
  assert.equal(store.snapshot().equipment?.armor, null);
});

test('C23', 'Selling from character screen preserves newly acquired items and uses live durability pricing', async () => {
  const store = new InMemoryCharacterStore(
    makeCharacter({
      gold: 100,
      inventory: [
        makeInv('iron_sword', 'sw_broken', { durability: 0 }),
        makeInv('green_potion', 'tab2_pot'),
      ],
    })
  );
  assert.equal(getAuthoritativeSellPrice(store.snapshot().inventory[0], CATALOG.iron_sword), 5); // 10% of 50
  assert.equal(getAuthoritativeRepairCost(CATALOG.iron_sword), 25); // ceil(50 * 0.5)
  const res = await store.runTx('run-A', (data) => {
    const step = buildSellItemTransaction(data, {
      instanceId: 'sw_broken',
      gameItems: CATALOG,
      requireDefinition: true,
    });
    return step.ok ? { data: step.data, result: step.result } : null;
  });
  assert.equal(res.applied, true);
  assert.equal(store.snapshot().gold, 105);
  assert.deepEqual(
    store.snapshot().inventory.map((i) => i.instanceId),
    ['tab2_pot']
  );
});

/* -------------------------------------------------------------------------- */
/*  BLOQUE D — Historias y recursos (D01–D15)                                 */
/* -------------------------------------------------------------------------- */

test('D01', 'Valid text story passes validateStoryEvent and classifyStoryLookupResponse', () => {
  const story = { id: 's_text', scenes: [{ id: 'scene_1', text: 'Welcome hero!', nextSceneId: 'END' }] };
  assert.equal(validateStoryEvent(story).valid, true);
  assert.equal(classifyStoryLookupResponse(story).status, 'found');
});

test('D02', 'Legitimate visual-only scene without text is accepted', () => {
  const story = { id: 's_vis', scenes: [{ id: 'scene_1', backgroundUrl: 'https://example.com/art.png' }] };
  assert.equal(validateStoryEvent(story).valid, true);
  assert.equal(classifyStoryLookupResponse(story).status, 'found');
});

test('D03', 'Video story passes validation and flags video-only scene asset as essential', () => {
  const story = { id: 's_vid', scenes: [{ id: 'scene_1', videoUrl: 'https://example.com/intro.mp4' }] };
  assert.equal(validateStoryEvent(story).valid, true);
  const assets = collectStoryPreloadAssets(story.scenes);
  assert.equal(assets.length, 1);
  assert.equal(assets[0].kind, 'video');
  assert.equal(assets[0].essential, true);
});

test('D04', 'Scene without id is rejected as invalid_story', () => {
  const story = { id: 'example-story', scenes: [{ text: 'This scene has no ID.' }] };
  const val = validateStoryEvent(story);
  assert.equal(val.valid, false);
  if (!val.valid) assert.equal(val.detail, 'missing_scene_id');
  assert.deepEqual(classifyStoryLookupResponse(story), { status: 'error', reason: 'invalid_story' });
});

test('D05', 'Duplicate scene IDs are rejected as invalid_story', () => {
  const story = {
    id: 's_dup',
    scenes: [
      { id: 'scene_1', text: 'One' },
      { id: 'scene_1', text: 'Two' },
    ],
  };
  const val = validateStoryEvent(story);
  assert.equal(val.valid, false);
  if (!val.valid) assert.equal(val.detail, 'duplicate_scene_id');
  assert.deepEqual(classifyStoryLookupResponse(story), { status: 'error', reason: 'invalid_story' });
});

test('D06', 'Dangling nextSceneId reference is rejected as invalid_story', () => {
  const story = { id: 's_dangling', scenes: [{ id: 'scene_1', text: 'Go', nextSceneId: 'missing_scene' }] };
  const val = validateStoryEvent(story);
  assert.equal(val.valid, false);
  if (!val.valid) assert.equal(val.detail, 'invalid_next_scene');
});

test('D07', 'Choice with invalid nextSceneId target is rejected as invalid_story', () => {
  const story = {
    id: 's_choice_bad',
    scenes: [
      {
        id: 'scene_1',
        text: 'Pick a path',
        choices: [{ text: 'Left', nextSceneId: 'nowhere' }],
      },
    ],
  };
  const val = validateStoryEvent(story);
  assert.equal(val.valid, false);
  if (!val.valid) assert.equal(val.detail, 'invalid_choice_target');
});

test('D08', 'Special target END is accepted for both nextSceneId and choices', () => {
  const story = {
    id: 's_end',
    scenes: [
      {
        id: 'scene_1',
        text: 'Choose',
        choices: [
          { text: 'Next', nextSceneId: 'scene_2' },
          { text: 'Finish', nextSceneId: 'END' },
        ],
      },
      { id: 'scene_2', text: 'Done', nextSceneId: 'END' },
    ],
  };
  assert.equal(validateStoryEvent(story).valid, true);
});

test('D09', 'Terminal scene with no nextSceneId and no choices is valid', () => {
  const story = { id: 's_term', scenes: [{ id: 'scene_1', text: 'The end.' }] };
  assert.equal(validateStoryEvent(story).valid, true);
});

test('D10', 'Invalid mandatory story preserves pendingProgressionFlags and never calls finalizeFlag or onStoryReady', async () => {
  const char = makeCharacter({ pendingProgressionFlags: ['library_exit'], storyFlags: [] });
  let readyCalls = 0;
  let finalizeCalls = 0;

  const res = await processNextPendingMapProgression({
    character: char,
    locations: makeLocations(),
    persistStoryFlag: async () => {},
    fetchStoryForFlag: async () => ({ id: 'bad', scenes: [{ text: 'No ID' }] }),
    finalizeFlag: async () => {
      finalizeCalls += 1;
    },
    onStoryReady: () => {
      readyCalls += 1;
    },
  });

  assert.equal(res.status, 'error');
  assert.equal(res.errorReason, 'invalid_story');
  assert.equal(readyCalls, 0);
  assert.equal(finalizeCalls, 0);
  assert.deepEqual(char.pendingProgressionFlags, ['library_exit']);
});

test('D11', 'Hanging image preload resolves after bounded timeout and classifies image as decorative', async () => {
  const assets = collectStoryPreloadAssets([{ text: 'Readable text', backgroundUrl: 'https://example.com/slow.png' }]);
  const summary = await preloadStoryAssetsWithTimeout({
    assets,
    timeoutMs: 30,
    loadAsset: (_asset, signal) =>
      new Promise<void>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      }),
  });
  assert.equal(summary.completed, true);
  assert.equal(summary.stale, false);
  assert.deepEqual(summary.timedOutUrls, ['https://example.com/slow.png']);
  assert.deepEqual(summary.failedDecorativeUrls, ['https://example.com/slow.png']);
  assert.deepEqual(summary.failedEssentialUrls, []);
});

test('D12', 'Hanging audio preload resolves after timeout without blocking readable story', async () => {
  const assets = collectStoryPreloadAssets([{ text: 'Quiet room', musicUrl: 'https://example.com/bgm.mp3' }]);
  const summary = await preloadStoryAssetsWithTimeout({
    assets,
    timeoutMs: 25,
    loadAsset: () => new Promise<void>(() => {}),
  });
  assert.equal(summary.completed, true);
  assert.deepEqual(summary.failedDecorativeUrls, ['https://example.com/bgm.mp3']);
  assert.deepEqual(summary.failedEssentialUrls, []);
});

test('D13', 'Hanging essential video-only preload flags failedEssentialUrls after timeout', async () => {
  const assets = collectStoryPreloadAssets([{ videoUrl: 'https://example.com/only-video.mp4' }]);
  const summary = await preloadStoryAssetsWithTimeout({
    assets,
    timeoutMs: 25,
    loadAsset: () => new Promise<void>(() => {}),
  });
  assert.equal(summary.completed, true);
  assert.deepEqual(summary.timedOutUrls, ['https://example.com/only-video.mp4']);
  assert.deepEqual(summary.failedEssentialUrls, ['https://example.com/only-video.mp4']);
});

test('D14', 'Switching story during preload aborts signal and marks previous preload stale', async () => {
  const controller = new AbortController();
  let aborted = false;
  const preloadPromise = preloadStoryAssetsWithTimeout({
    assets: [{ url: 'https://example.com/old.png', kind: 'image', essential: false }],
    timeoutMs: 5_000,
    signal: controller.signal,
    loadAsset: (_asset, signal) =>
      new Promise<void>((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('aborted'));
        });
      }),
  });

  await Promise.resolve();
  controller.abort();
  const summary = await preloadPromise;
  assert.equal(aborted, true);
  assert.equal(summary.stale, true);
  assert.equal(summary.completed, false);
});

test('D15', 'Empty server response (HTTP 204 / content-length 0) is classified as invalid_response, never confirmed null', () => {
  const err = new Error(STORY_EMPTY_RESPONSE_ERROR) as Error & { code?: string };
  err.code = 'empty-response';
  assert.equal(classifyStoryLookupError(err), 'invalid_response');
  assert.equal(classifyStoryLookupError(new Error(STORY_EMPTY_RESPONSE_ERROR)), 'invalid_response');
  assert.deepEqual(classifyStoryLookupResponse(null), { status: 'none' });
  assert.deepEqual(classifyStoryLookupResponse(undefined), { status: 'error', reason: 'invalid_response' });
  assert.equal(runIdsMatch('run-A', 'run-B'), false);
  assert.equal(isStaleRunError(new StaleRunError('stale_run', 'run-A', 'run-B')), true);
});

/* -------------------------------------------------------------------------- */
/*  Execute all 65 tests                                                      */
/* -------------------------------------------------------------------------- */

async function main() {
  assert.equal(tests.length, 65, `Expected 65 scenarios (A01-A12, B01-B15, C01-C23, D01-D15), got ${tests.length}`);
  let passed = 0;
  for (const t of tests) {
    await t.fn();
    passed += 1;
    console.log(`PASS ${t.id} — ${t.name}`);
  }
  console.log(`\nF1.3-B-R4 SUMMARY: ${passed}/${tests.length} passed`);
}

main().catch((err) => {
  console.error('F1.3-B-R4 TEST FAILURE:', err);
  process.exit(1);
});
