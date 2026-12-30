import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AccessGrant,
  Character,
  EncounterDoc,
  FoeDoc,
  GameItem,
  GameLocation,
  SubArea,
} from '../../types/game';
import {
  buildPendingProgressionFlagTransactionUpdate,
  CODE_MSG_ACCEPTED,
  CODE_MSG_ALREADY_UNLOCKED,
  CODE_MSG_CONNECTION_ERROR,
  CODE_MSG_INVALID,
  CODE_MSG_STALE_RUN,
  createProgressionCodeCache,
  getProgressionCodeStudentMessage,
  type PendingProgressionQueueOutcome,
  redeemProgressionCodeCore,
  UNIFIED_CODE_ARIA_LABEL,
  UNIFIED_CODE_BUTTON_LABEL,
  UNIFIED_CODE_CHECKING_LABEL,
  UNIFIED_CODE_PLACEHOLDER,
} from '../progressionCodes';
import {
  applyFinalizedProgressionToCharacter,
  applyManualProgressionFlagToCharacter,
  applyPendingFlagToCharacter,
  executeStoryRecoveryRetry,
  fetchMandatoryProgressionStory,
  isRetryableStoryLookupError,
  processNextPendingMapProgression,
  type StoryLookupErrorReason,
  type StoryRecoveryState,
} from '../progression';
import { getUnlockStatus, isEncounterReachable } from '../unlock';
import { LOAD_TIMEOUTS, updateCharacterIfRunMatchesCore } from '../characterRun';
import { createBattleResolutionGuard, runTerminalWinResolution } from '../battleResolution';

/* -------------------------------------------------------------------------- */
/*  Test Harness                                                              */
/* -------------------------------------------------------------------------- */

interface TestCase {
  id: string;
  name: string;
  fn: () => void | Promise<void>;
}

const tests: TestCase[] = [];
const test = (id: string, name: string, fn: () => void | Promise<void>) => {
  tests.push({ id, name, fn });
};

/* -------------------------------------------------------------------------- */
/*  Synthetic Fixtures (Zero real Firebase data)                              */
/* -------------------------------------------------------------------------- */

const LIB_LOC: GameLocation = {
  id: 'loc_library',
  name: 'Library',
  description: 'Starting region',
  order: 1,
};

const POLY_LOC: GameLocation = {
  id: 'loc_poly',
  name: 'Polynomial Ridge',
  description: 'Requires library_exit',
  order: 2,
  unlockRequirements: { storyFlags: ['library_exit'] },
};

const FIB_LOC: GameLocation = {
  id: 'loc_fib',
  name: 'Fibonacci Forest',
  description: 'Requires library_exit and Algebra >= 10',
  order: 3,
  unlockRequirements: {
    storyFlags: ['library_exit'],
    skills: { algebra: 10 },
  },
};

const UNRELATED_SKILL_LOC: GameLocation = {
  id: 'loc_calc',
  name: 'Calculus Citadel',
  description: 'Requires other_flag and Calculus >= 8',
  order: 4,
  unlockRequirements: {
    storyFlags: ['other_flag'],
    skills: { calculus: 8 },
  },
};

const COMPOUND_AND_LOC: GameLocation = {
  id: 'loc_compound',
  name: 'Compound Spire',
  description: 'Requires library_exit AND other_flag and Algebra >= 12',
  order: 5,
  unlockRequirements: {
    storyFlags: ['library_exit', 'other_flag'],
    skills: { algebra: 12 },
  },
};

const FIB_SUB_SKILL_LOCKED: SubArea = {
  id: 'sub_fib_deep',
  locationId: 'loc_fib',
  name: 'Deep Canopy',
  description: 'Requires Geometry >= 6',
  order: 2,
  unlockRequirements: { skills: { geometry: 6 } },
};

const FIB_SUB_OPEN: SubArea = {
  id: 'sub_fib_entry',
  locationId: 'loc_fib',
  name: 'Entry Clearing',
  description: 'Open once location is accessible',
  order: 1,
};

const FIB_BATTLE_OPEN: EncounterDoc & { id: string } = {
  id: 'enc_fib_battle',
  title: 'Golden Slime',
  locationId: 'loc_fib',
  subAreaId: 'sub_fib_entry',
  foeId: 'foe_slime',
  questionTag: 'algebra',
  encounterType: 'battle',
};

const FIB_BATTLE_DEEP: EncounterDoc & { id: string } = {
  id: 'enc_fib_deep',
  title: 'Geo Keeper',
  locationId: 'loc_fib',
  subAreaId: 'sub_fib_deep',
  foeId: 'foe_geo',
  questionTag: 'geometry',
  encounterType: 'battle',
};

const FIB_SHOP_OPEN: EncounterDoc & { id: string } = {
  id: 'enc_fib_shop',
  title: 'Forest Merchant',
  locationId: 'loc_fib',
  subAreaId: 'sub_fib_entry',
  foeId: '',
  questionTag: '',
  encounterType: 'shop',
};

const ALL_LOCATIONS: GameLocation[] = [LIB_LOC, POLY_LOC, FIB_LOC, UNRELATED_SKILL_LOC, COMPOUND_AND_LOC];

const SYNTHETIC_ENCOUNTERS: Array<EncounterDoc & { id: string }> = [
  {
    id: 'enc_librarian_boss',
    title: 'Librarian Echo',
    subAreaId: 'sub_lib_boss',
    locationId: 'loc_library',
    foeId: 'foe_librarian',
    questionTag: 'algebra',
    encounterType: 'battle',
    winRewardStoryFlag: 'library_exit',
    winRewardXp: 100,
    winRewardGold: 50,
    winRewardSkills: { algebra: 2 },
    pkmActivityId: 'pkm_lib_boss',
  },
  {
    id: 'enc_imp_normal',
    title: 'Function Imp',
    subAreaId: 'sub_poly_1',
    locationId: 'loc_poly',
    foeId: 'foe_imp',
    questionTag: 'functions',
    encounterType: 'battle',
    winRewardStoryFlag: 'function_imp',
  },
  {
    id: 'enc_glyph_paren',
    title: 'Sequence Guardian',
    subAreaId: 'sub_fib_entry',
    locationId: 'loc_fib',
    foeId: 'foe_seq',
    questionTag: 'algebra',
    encounterType: 'battle',
    winRewardStoryFlag: '(n-1)_glyph',
  },
  {
    id: 'enc_glyph_dollar',
    title: 'Symbol Sprite',
    subAreaId: 'sub_fib_entry',
    locationId: 'loc_fib',
    foeId: 'foe_sym',
    questionTag: 'algebra',
    encounterType: 'battle',
    winRewardStoryFlag: '$-glyph',
  },
  {
    id: 'enc_glyph_sn',
    title: 'Series Construct',
    subAreaId: 'sub_fib_entry',
    locationId: 'loc_fib',
    foeId: 'foe_sn',
    questionTag: 'algebra',
    encounterType: 'battle',
    winRewardStoryFlag: 'S_n-glyph',
  },
  {
    id: 'enc_glyph_a1',
    title: 'Term Sentinel',
    subAreaId: 'sub_fib_entry',
    locationId: 'loc_fib',
    foeId: 'foe_a1',
    questionTag: 'algebra',
    encounterType: 'battle',
    winRewardStoryFlag: 'a_1-glyph',
  },
  {
    id: 'enc_shop_excluded',
    title: 'Shopkeeper',
    subAreaId: 'sub_lib_shop',
    locationId: 'loc_library',
    foeId: '',
    questionTag: '',
    encounterType: 'shop',
    winRewardStoryFlag: 'shop_secret_flag',
  },
];

const SYNTHETIC_FOE: FoeDoc = {
  id: 'foe_librarian',
  name: 'Librarian Echo',
  maxHp: 30,
  attackDamage: 5,
};

const EMPTY_ITEMS: Record<string, GameItem> = {};

const VALID_STORY = {
  id: 'story_lib_exit',
  scenes: [{ id: 's1', text: 'The doors swing open.', nextSceneId: 'END' }],
};

function makeCharacter(overrides?: Partial<Character>): Character {
  return {
    ownerUid: 'student_1',
    name: 'Alex',
    level: 2,
    xp: 20,
    gold: 75,
    maxHp: 30,
    hp: 30,
    stats: { a: 0, b: 0, c: 1, d: 2 },
    skills: {
      algebra: 5,
      functions: 0,
      geometry: 0,
      probabilityAndStatistics: 0,
      calculus: 0,
    },
    unspentPoints: 1,
    inventory: [],
    equipment: { mainHand: null, offHand: null, armor: null, head: null },
    completedStoryEvents: [],
    storyFlags: [],
    pendingProgressionFlags: [],
    manualProgressionFlags: [],
    unlockedContinents: ['cont_1'],
    encounterWins: {},
    runId: 'run-1',
    ...overrides,
  };
}

interface ArrayUnionToken {
  __op: 'arrayUnion';
  value: string;
}

const makeArrayUnion = (value: string): ArrayUnionToken => ({ __op: 'arrayUnion', value });
const isArrayUnionToken = (v: unknown): v is ArrayUnionToken =>
  Boolean(v && typeof v === 'object' && (v as ArrayUnionToken).__op === 'arrayUnion');

function applyMockUpdate(data: Record<string, unknown>, updates: Record<string, unknown>) {
  const next = { ...data };
  for (const [k, v] of Object.entries(updates)) {
    if (isArrayUnionToken(v)) {
      const existing = Array.isArray(next[k]) ? [...(next[k] as unknown[])] : [];
      if (!existing.includes(v.value)) existing.push(v.value);
      next[k] = existing;
    } else {
      next[k] = v;
    }
  }
  return next;
}

function makeInMemoryCharStore(initial: Character | null) {
  let docData: Record<string, unknown> | null = initial ? { ...initial } : null;
  let writeCount = 0;

  const persistPendingFlag = async (
    _uid: string,
    expectedRunId: string | null,
    canonicalFlag: string
  ) => {
    let skippedStatus: PendingProgressionQueueOutcome | null = null;
    const txRes = await updateCharacterIfRunMatchesCore({
      charRef: { id: 'char' },
      expectedRunId,
      runTransaction: async (fn) =>
        fn({
          get: async () => ({
            exists: () => docData !== null,
            data: () => (docData ? { ...docData } : undefined),
          }),
          update: (_ref, data) => {
            writeCount += 1;
            docData = applyMockUpdate(docData || {}, data);
          },
        }),
      updates: (currentData) => {
        const decision = buildPendingProgressionFlagTransactionUpdate(
          currentData,
          canonicalFlag,
          makeArrayUnion
        );
        if (decision.action === 'skip') {
          skippedStatus = decision.status;
          return null;
        }
        return { data: decision.data!, result: decision.status };
      },
    });
    return skippedStatus ?? txRes.result ?? 'queued';
  };

  return {
    getChar: () => (docData ? ({ ...docData } as unknown as Character) : null),
    setChar: (next: Character | null) => {
      docData = next ? { ...next } : null;
    },
    getWriteCount: () => writeCount,
    persistPendingFlag,
  };
}

/** Temporarily installs deterministic virtual setTimeout/clearTimeout (zero real waiting). */
async function withFakeTimers(fn: (controls: { advanceBy: (ms: number) => Promise<void> }) => Promise<void>) {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  let now = 0;
  let nextId = 1;
  const tasks = new Map<number, { due: number; cb: () => void }>();

  globalThis.setTimeout = ((cb: (...args: unknown[]) => void, delay?: number) => {
    const id = nextId++;
    tasks.set(id, { due: now + Math.max(0, Number(delay ?? 0)), cb: () => cb() });
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;

  globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    tasks.delete(id as unknown as number);
  }) as typeof clearTimeout;

  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i++) {
      await Promise.resolve();
    }
  };

  const advanceBy = async (ms: number) => {
    const target = now + ms;
    await flushMicrotasks();
    while (true) {
      let earliestId: number | null = null;
      let earliestDue = Infinity;
      for (const [id, task] of tasks.entries()) {
        if (task.due <= target && task.due < earliestDue) {
          earliestDue = task.due;
          earliestId = id;
        }
      }
      if (earliestId === null) break;
      const task = tasks.get(earliestId)!;
      tasks.delete(earliestId);
      now = task.due;
      task.cb();
      await flushMicrotasks();
    }
    now = target;
    await flushMicrotasks();
  };

  try {
    await fn({ advanceBy });
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  }
}

const mapPageSrc = fs.readFileSync(path.join(process.cwd(), 'src/app/map/page.tsx'), 'utf8');

/* -------------------------------------------------------------------------- */
/*  12A — UNIFIED CODE REDEMPTION & PROGRESSION UX                            */
/* -------------------------------------------------------------------------- */

test('R5.4-A01', 'Single unified code input on World Map removes tabs and jargon copy', () => {
  assert.equal(mapPageSrc.includes('role="tablist"'), false);
  assert.equal(mapPageSrc.includes('PROGRESSION_CODE_MODE_DESCRIPTION'), false);
  assert.equal(mapPageSrc.includes('TEACHER_CODE_MODE_DESCRIPTION'), false);
  assert.ok(mapPageSrc.includes('onSubmit={handleUnifiedCodeSubmit}'));
  assert.equal(UNIFIED_CODE_PLACEHOLDER, 'Enter code');
  assert.equal(UNIFIED_CODE_ARIA_LABEL, 'Enter code');
  assert.equal(UNIFIED_CODE_BUTTON_LABEL, 'Unlock');
  assert.equal(UNIFIED_CODE_CHECKING_LABEL, 'Checking...');

  for (const msg of [
    CODE_MSG_ACCEPTED,
    CODE_MSG_ALREADY_UNLOCKED,
    CODE_MSG_INVALID,
    CODE_MSG_CONNECTION_ERROR,
    CODE_MSG_STALE_RUN,
  ]) {
    assert.doesNotMatch(msg, /firestore|grant|runId|backend|progression flag/i);
  }
});

test('R5.4-A02', 'Scenario 1: Automatic victory with Algebra 5 opens Polynomial Ridge and keeps Fibonacci Forest skill-locked', async () => {
  const store = makeInMemoryCharStore(makeCharacter({ skills: { algebra: 5, functions: 0, geometry: 0, probabilityAndStatistics: 0, calculus: 0 } }));
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();
  const win = await runTerminalWinResolution({
    guard,
    character: store.getChar()!,
    encounter: SYNTHETIC_ENCOUNTERS[0],
    primaryFoe: SYNTHETIC_FOE,
    gameItems: EMPTY_ITEMS,
    battleInventory: [],
    consumedPotionInstanceIds: [],
    playerHp: 30,
    buildIncrement: (v) => v,
    buildArrayUnion: makeArrayUnion,
    persist: async (updates) => {
      store.setChar(applyMockUpdate(store.getChar()! as unknown as Record<string, unknown>, updates) as unknown as Character);
    },
  });
  assert.equal(win.committed, true);
  assert.equal(win.queuedStoryFlag, 'library_exit');

  await processNextPendingMapProgression({
    character: store.getChar()!,
    locations: ALL_LOCATIONS,
    persistStoryFlag: async (flag) => store.setChar(applyPendingFlagToCharacter(store.getChar(), flag)),
    fetchStoryForFlag: async () => null,
    finalizeFlag: async (flag, storyId) => store.setChar(applyFinalizedProgressionToCharacter(store.getChar(), flag, storyId)),
  });

  const char = store.getChar()!;
  assert.equal(getUnlockStatus(POLY_LOC, char).locked, false);
  const fib = getUnlockStatus(FIB_LOC, char);
  assert.equal(fib.locked, true);
  if (fib.locked) assert.equal(fib.reason, 'skills');
  assert.deepEqual(char.manualProgressionFlags, []);
});

test('R5.4-A03', 'Scenario 2: Manual entry of library_exit with Algebra 5 opens Polynomial Ridge AND Fibonacci Forest with zero extra rewards', async () => {
  const before = makeCharacter({
    xp: 20,
    gold: 75,
    skills: { algebra: 5, functions: 0, geometry: 0, probabilityAndStatistics: 0, calculus: 0 },
    encounterWins: {},
    pkmAchievements: {},
  });
  const store = makeInMemoryCharStore(before);
  const cache = createProgressionCodeCache();

  const res = await redeemProgressionCodeCore({
    rawInput: '  LIBRARY_exit  ',
    uid: 'student_1',
    expectedRunId: 'run-1',
    cache,
    loadEncounters: async () => ({ encounters: SYNTHETIC_ENCOUNTERS }),
    persistPendingFlag: store.persistPendingFlag,
  });
  assert.equal(res.status, 'queued');
  assert.equal(res.canonicalFlag, 'library_exit');
  assert.equal(getProgressionCodeStudentMessage(res).message, 'Code accepted!');

  await processNextPendingMapProgression({
    character: store.getChar()!,
    locations: ALL_LOCATIONS,
    persistStoryFlag: async (flag) => store.setChar(applyPendingFlagToCharacter(store.getChar(), flag)),
    fetchStoryForFlag: async () => null,
    finalizeFlag: async (flag, storyId) => store.setChar(applyFinalizedProgressionToCharacter(store.getChar(), flag, storyId)),
  });

  const after = store.getChar()!;
  assert.equal(getUnlockStatus(POLY_LOC, after).locked, false);
  assert.equal(getUnlockStatus(FIB_LOC, after).locked, false);
  assert.equal(after.xp, before.xp);
  assert.equal(after.gold, before.gold);
  assert.deepEqual(after.skills, before.skills);
  assert.deepEqual(after.encounterWins, {});
  assert.deepEqual(after.pkmAchievements, {});
});

test('R5.4-A04', 'Scenario 3: Auto-earned library_exit can be entered manually later without duplicate story, animation, or rewards; repeat returns Already unlocked.', async () => {
  const store = makeInMemoryCharStore(
    makeCharacter({
      storyFlags: ['library_exit'],
      pendingProgressionFlags: [],
      manualProgressionFlags: [],
      completedStoryEvents: ['story_lib_exit'],
      encounterWins: { enc_librarian_boss: 1 },
      skills: { algebra: 5, functions: 0, geometry: 0, probabilityAndStatistics: 0, calculus: 0 },
    })
  );
  const cache = createProgressionCodeCache();

  // Initially Fibonacci Forest is skill-locked
  assert.equal(getUnlockStatus(FIB_LOC, store.getChar()!).locked, true);

  // Player enters library_exit manually
  const res1 = await redeemProgressionCodeCore({
    rawInput: 'library_exit',
    uid: 'student_1',
    expectedRunId: 'run-1',
    cache,
    loadEncounters: async () => ({ encounters: SYNTHETIC_ENCOUNTERS }),
    persistPendingFlag: store.persistPendingFlag,
  });
  assert.equal(res1.status, 'granted-manual-access');
  assert.equal(getProgressionCodeStudentMessage(res1).message, 'Code accepted!');

  const upgraded = store.getChar()!;
  assert.deepEqual(upgraded.pendingProgressionFlags, []);
  assert.deepEqual(upgraded.manualProgressionFlags, ['library_exit']);
  assert.deepEqual(upgraded.completedStoryEvents, ['story_lib_exit']);
  assert.deepEqual(upgraded.encounterWins, { enc_librarian_boss: 1 });
  assert.equal(getUnlockStatus(POLY_LOC, upgraded).locked, false);
  assert.equal(getUnlockStatus(FIB_LOC, upgraded).locked, false);

  // Running map progression processor is completely idle (zero duplicate story/animation!)
  let animCalls = 0;
  let storyCalls = 0;
  const idle = await processNextPendingMapProgression({
    character: upgraded,
    locations: ALL_LOCATIONS,
    onUnlockAnimation: async () => { animCalls += 1; },
    persistStoryFlag: async () => {},
    fetchStoryForFlag: async () => { storyCalls += 1; return VALID_STORY; },
    finalizeFlag: async () => {},
  });
  assert.equal(idle.status, 'idle');
  assert.equal(animCalls, 0);
  assert.equal(storyCalls, 0);

  // Entering library_exit a second time returns Already unlocked with zero writes
  const writesBefore = store.getWriteCount();
  const res2 = await redeemProgressionCodeCore({
    rawInput: 'LIBRARY_EXIT',
    uid: 'student_1',
    expectedRunId: 'run-1',
    cache,
    loadEncounters: async () => ({ encounters: SYNTHETIC_ENCOUNTERS }),
    persistPendingFlag: store.persistPendingFlag,
  });
  assert.equal(res2.status, 'already-unlocked');
  assert.equal(store.getWriteCount(), writesBefore);
  assert.equal(getProgressionCodeStudentMessage(res2).message, 'Already unlocked.');
});

test('R5.4-A05', 'Scenarios 4 & 5: Algebra 10 unlocks both regions automatically and manually', () => {
  const auto10 = makeCharacter({
    skills: { algebra: 10, functions: 0, geometry: 0, probabilityAndStatistics: 0, calculus: 0 },
    storyFlags: ['library_exit'],
    manualProgressionFlags: [],
  });
  assert.equal(getUnlockStatus(POLY_LOC, auto10).locked, false);
  assert.equal(getUnlockStatus(FIB_LOC, auto10).locked, false);

  const manual10 = makeCharacter({
    skills: { algebra: 10, functions: 0, geometry: 0, probabilityAndStatistics: 0, calculus: 0 },
    storyFlags: ['library_exit'],
    manualProgressionFlags: ['library_exit'],
  });
  assert.equal(getUnlockStatus(POLY_LOC, manual10).locked, false);
  assert.equal(getUnlockStatus(FIB_LOC, manual10).locked, false);
});

test('R5.4-A06', 'Shared reachability agrees across Map, Battle, and Shop; unrelated sub-areas, unrelated locations, and compound AND stay protected', () => {
  const char = makeCharacter({
    skills: { algebra: 5, functions: 0, geometry: 0, probabilityAndStatistics: 0, calculus: 0 },
    storyFlags: ['library_exit', 'other_flag'],
    manualProgressionFlags: ['library_exit'],
  });

  // Directly associated location & open sub-area: battle & shop reachable!
  assert.equal(
    isEncounterReachable({
      encounter: FIB_BATTLE_OPEN,
      location: FIB_LOC,
      subArea: FIB_SUB_OPEN,
      character: char,
      requireEncounterType: 'battle',
    }),
    true
  );
  assert.equal(
    isEncounterReachable({
      encounter: FIB_SHOP_OPEN,
      location: FIB_LOC,
      subArea: FIB_SUB_OPEN,
      character: char,
      requireEncounterType: 'shop',
    }),
    true
  );

  // Unrelated skill-locked sub-area inside Fibonacci Forest remains locked!
  assert.equal(getUnlockStatus(FIB_SUB_SKILL_LOCKED, char).locked, true);
  assert.equal(
    isEncounterReachable({
      encounter: FIB_BATTLE_DEEP,
      location: FIB_LOC,
      subArea: FIB_SUB_SKILL_LOCKED,
      character: char,
      requireEncounterType: 'battle',
    }),
    false
  );

  // Unrelated location (other_flag only, Calculus >= 8) remains skill-locked!
  const unrelated = getUnlockStatus(UNRELATED_SKILL_LOC, char);
  assert.equal(unrelated.locked, true);
  if (unrelated.locked) assert.equal(unrelated.reason, 'skills');

  // Compound AND missing other_flag remains story-locked!
  const missingOther = makeCharacter({
    storyFlags: ['library_exit'],
    manualProgressionFlags: ['library_exit'],
    skills: { algebra: 5, functions: 0, geometry: 0, probabilityAndStatistics: 0, calculus: 0 },
  });
  const compoundLocked = getUnlockStatus(COMPOUND_AND_LOC, missingOther);
  assert.equal(compoundLocked.locked, true);
  if (compoundLocked.locked) assert.equal(compoundLocked.reason, 'story');

  // When both story flags are met, manual library_exit opens the location directly referencing it
  assert.equal(getUnlockStatus(COMPOUND_AND_LOC, char).locked, false);

  // GM AccessGrant continues to work alongside manual progression flags
  const grant: AccessGrant[] = [
    { codeId: 'gm_1', destinationType: 'location', locationId: 'loc_calc', subAreaId: null, runId: 'run-1' },
  ];
  assert.equal(getUnlockStatus(UNRELATED_SKILL_LOC, char, undefined, grant).locked, false);
});

test('R5.4-A07', 'Reload preserves manualProgressionFlags, legacy null runId works, and New Game clears manualProgressionFlags', () => {
  const legacyChar = makeCharacter({
    runId: undefined,
    storyFlags: ['library_exit'],
    manualProgressionFlags: ['library_exit'],
  });
  const reloaded: Character = JSON.parse(JSON.stringify(legacyChar));
  assert.equal(getUnlockStatus(FIB_LOC, reloaded).locked, false);

  // Confirm resetCharacterRunCore uses tx.set (full replace, clearing manualProgressionFlags)
  const accessCodesSrc = fs.readFileSync(path.join(process.cwd(), 'functions/src/accessCodes.ts'), 'utf8');
  assert.ok(accessCodesSrc.includes('tx.set(charRef, freshChar);'));

  // Fresh character has empty manualProgressionFlags -> Fibonacci Forest locked again
  const newRunChar = makeCharacter({ runId: 'run-2', storyFlags: ['library_exit'], manualProgressionFlags: [] });
  assert.equal(getUnlockStatus(FIB_LOC, newRunChar).locked, true);
});

test('R5.4-A08', 'Unified submission checks progression flags first and never falls through to teacher codes on valid progression flags or service errors', () => {
  const unifiedBlock = mapPageSrc.match(/const handleUnifiedCodeSubmit = async[\s\S]*?\n  \};/);
  assert.ok(unifiedBlock);
  const src = unifiedBlock![0];
  const progIdx = src.indexOf('redeemProgressionCodeCore(');
  const teacherIdx = src.indexOf('redeemTeacherAccessCode(');
  assert.ok(progIdx > -1 && teacherIdx > progIdx);
  assert.ok(src.includes('if (result.status === "invalid") {'));
});

test('R5.4-A09', 'Normal enemies, bosses, mixed casing, and symbols work; shop flags excluded; local state helper works', async () => {
  const store = makeInMemoryCharStore(makeCharacter());
  const cache = createProgressionCodeCache();
  for (const input of ['function_imp', 'library_exit', '(n-1)_glyph', '$-glyph', 's_n-GLYPH', 'a_1-glyph']) {
    const r = await redeemProgressionCodeCore({
      rawInput: `  ${input}  `,
      uid: 'student_1',
      expectedRunId: 'run-1',
      cache,
      loadEncounters: async () => ({ encounters: SYNTHETIC_ENCOUNTERS }),
      persistPendingFlag: store.persistPendingFlag,
    });
    assert.equal(r.status, 'queued', `Expected ${input} to succeed`);
  }

  const shop = await redeemProgressionCodeCore({
    rawInput: 'shop_secret_flag',
    uid: 'student_1',
    expectedRunId: 'run-1',
    cache,
    loadEncounters: async () => ({ encounters: SYNTHETIC_ENCOUNTERS }),
    persistPendingFlag: store.persistPendingFlag,
  });
  assert.equal(shop.status, 'invalid');

  const updated = applyManualProgressionFlagToCharacter(makeCharacter(), 'library_exit');
  assert.deepEqual(updated?.manualProgressionFlags, ['library_exit']);
});

/* -------------------------------------------------------------------------- */
/*  12B — TIMEOUT, CONCURRENCY & SILENT AUTOMATIC RETRY (MOCKED TIMERS)       */
/* -------------------------------------------------------------------------- */

test('R5.4-B01', 'Dedicated 15s progression story timeout is wired to all 4 map lookup sites while STORY_MS stays 5s', () => {
  assert.equal(LOAD_TIMEOUTS.STORY_MS, 5_000);
  assert.equal(LOAD_TIMEOUTS.PROGRESSION_STORY_MS, 15_000);
  const matches = mapPageSrc.match(/LOAD_TIMEOUTS\.PROGRESSION_STORY_MS/g) || [];
  assert.equal(matches.length, 4, 'Both outer and inner timeouts for initial lookup AND retry must use 15s');
  assert.equal(mapPageSrc.includes('LOAD_TIMEOUTS.STORY_MS'), false);
});

test('R5.4-B02', 'Immediate HTTP 200 JSON null and immediate story both resolve immediately without waiting', async () => {
  const nullStore = makeInMemoryCharStore(makeCharacter({ pendingProgressionFlags: ['library_exit'] }));
  const nullRes = await processNextPendingMapProgression({
    character: nullStore.getChar()!,
    locations: ALL_LOCATIONS,
    autoRetryTransientErrors: true,
    persistStoryFlag: async (flag) => nullStore.setChar(applyPendingFlagToCharacter(nullStore.getChar(), flag)),
    fetchStoryForFlag: async () => null,
    finalizeFlag: async (flag, storyId) => nullStore.setChar(applyFinalizedProgressionToCharacter(nullStore.getChar(), flag, storyId)),
  });
  assert.equal(nullRes.status, 'completed');
  assert.deepEqual(nullStore.getChar()?.pendingProgressionFlags, []);

  const storyStore = makeInMemoryCharStore(makeCharacter({ pendingProgressionFlags: ['library_exit'] }));
  let readyStoryId: string | null = null;
  const storyRes = await processNextPendingMapProgression({
    character: storyStore.getChar()!,
    locations: ALL_LOCATIONS,
    autoRetryTransientErrors: true,
    persistStoryFlag: async (flag) => storyStore.setChar(applyPendingFlagToCharacter(storyStore.getChar(), flag)),
    fetchStoryForFlag: async () => VALID_STORY,
    onStoryReady: (story) => { readyStoryId = story.id; },
    finalizeFlag: async () => { throw new Error('Must not finalize before story completes'); },
  });
  assert.equal(storyRes.status, 'story_ready');
  assert.equal(readyStoryId, 'story_lib_exit');
});

test('R5.4-B03', 'Slow response between 5s and 15s (8s simulated) succeeds with PROGRESSION_STORY_MS while >15s times out', async () => {
  await withFakeTimers(async ({ advanceBy }) => {
    const slowPromise = fetchMandatoryProgressionStory({
      timeoutMs: LOAD_TIMEOUTS.PROGRESSION_STORY_MS,
      label: 'Slow progression story lookup',
      fetchStory: () =>
        new Promise((resolve) => {
          setTimeout(() => resolve(null), 8_000);
        }),
    });

    await advanceBy(5_500);
    await advanceBy(3_000);
    const slowResult = await slowPromise;
    assert.deepEqual(slowResult, { status: 'none' });

    const timeoutPromise = fetchMandatoryProgressionStory({
      timeoutMs: LOAD_TIMEOUTS.PROGRESSION_STORY_MS,
      label: 'Timed out progression story lookup',
      fetchStory: () => new Promise(() => {}),
    });
    await advanceBy(15_001);
    const timeoutResult = await timeoutPromise;
    assert.equal(timeoutResult.status, 'error');
    if (timeoutResult.status === 'error') {
      assert.equal(timeoutResult.reason, 'timeout');
    }
  });
});

test('R5.4-B04', 'Timeout triggers ONE silent automatic retry; succeeding with story avoids recovery modal, duplicate animation, or duplicate writes', async () => {
  const store = makeInMemoryCharStore(makeCharacter({ pendingProgressionFlags: ['library_exit'] }));
  let fetchCalls = 0;
  let animCalls = 0;
  let persistCalls = 0;
  let readyId: string | null = null;
  let errorCalled = false;

  const res = await processNextPendingMapProgression({
    character: store.getChar()!,
    locations: ALL_LOCATIONS,
    autoRetryTransientErrors: true,
    onUnlockAnimation: async () => { animCalls += 1; },
    persistStoryFlag: async (flag) => {
      persistCalls += 1;
      store.setChar(applyPendingFlagToCharacter(store.getChar(), flag));
    },
    fetchStoryForFlag: async () => {
      fetchCalls += 1;
      if (fetchCalls === 1) return { status: 'error', reason: 'timeout', error: new Error('timed out') };
      return VALID_STORY;
    },
    onStoryReady: (story) => { readyId = story.id; },
    onStoryLookupError: () => { errorCalled = true; },
    finalizeFlag: async () => {},
  });

  assert.equal(res.status, 'story_ready');
  assert.equal(fetchCalls, 2);
  assert.equal(animCalls, 1);
  assert.equal(persistCalls, 1);
  assert.equal(readyId, 'story_lib_exit');
  assert.equal(errorCalled, false);
});

test('R5.4-B05', 'Network error triggers ONE silent automatic retry; succeeding with null finalizes cleanly without recovery modal', async () => {
  const store = makeInMemoryCharStore(makeCharacter({ pendingProgressionFlags: ['library_exit'] }));
  let fetchCalls = 0;
  let errorCalled = false;

  const res = await processNextPendingMapProgression({
    character: store.getChar()!,
    locations: ALL_LOCATIONS,
    autoRetryTransientErrors: true,
    persistStoryFlag: async (flag) => store.setChar(applyPendingFlagToCharacter(store.getChar(), flag)),
    fetchStoryForFlag: async () => {
      fetchCalls += 1;
      if (fetchCalls === 1) return { status: 'error', reason: 'network', error: new TypeError('Failed to fetch') };
      return null;
    },
    onStoryLookupError: () => { errorCalled = true; },
    finalizeFlag: async (flag, storyId) => store.setChar(applyFinalizedProgressionToCharacter(store.getChar(), flag, storyId)),
  });

  assert.equal(res.status, 'completed');
  assert.equal(fetchCalls, 2);
  assert.equal(errorCalled, false);
  assert.deepEqual(store.getChar()?.pendingProgressionFlags, []);
});

test('R5.4-B06', 'Both attempts failing triggers recovery error once, preserves pending flag, and manual retry never repeats animation or persist', async () => {
  const store = makeInMemoryCharStore(
    makeCharacter({ pendingProgressionFlags: ['library_exit'], completedStoryEvents: ['prior_story'] })
  );
  let fetchCalls = 0;
  let animCalls = 0;
  let persistCalls = 0;
  let lookupErrReason: StoryLookupErrorReason | null = null;

  const initialRes = await processNextPendingMapProgression({
    character: store.getChar()!,
    locations: ALL_LOCATIONS,
    autoRetryTransientErrors: true,
    onUnlockAnimation: async () => { animCalls += 1; },
    persistStoryFlag: async (flag) => {
      persistCalls += 1;
      store.setChar(applyPendingFlagToCharacter(store.getChar(), flag));
    },
    fetchStoryForFlag: async () => {
      fetchCalls += 1;
      return { status: 'error', reason: 'timeout' };
    },
    onStoryLookupError: (_flag, reason) => { lookupErrReason = reason; },
    finalizeFlag: async () => { throw new Error('Must NOT finalize on failure'); },
  });

  assert.equal(initialRes.status, 'error');
  assert.equal(fetchCalls, 2);
  assert.equal(animCalls, 1);
  assert.equal(persistCalls, 1);
  assert.equal(lookupErrReason, 'timeout');
  assert.deepEqual(store.getChar()?.pendingProgressionFlags, ['library_exit']);
  assert.deepEqual(store.getChar()?.completedStoryEvents, ['prior_story']);

  // Manual recovery retry does NOT repeat animation or persistStoryFlag
  const recovery: StoryRecoveryState = {
    kind: 'load_story_error',
    flag: 'library_exit',
    origin: { uid: 'student_1', runId: 'run-1' },
    isRetrying: false,
    retryFailed: false,
  };
  const retryRes = await executeStoryRecoveryRetry({
    recovery,
    character: store.getChar()!,
    locations: ALL_LOCATIONS,
    onUnlockAnimation: async () => { animCalls += 1; },
    persistStoryFlag: async () => { persistCalls += 1; },
    fetchStoryForFlag: async () => null,
    finalizeFlag: async (flag, storyId) => store.setChar(applyFinalizedProgressionToCharacter(store.getChar(), flag, storyId)),
  });
  assert.equal(retryRes.status, 'completed');
  assert.equal(animCalls, 1);
  assert.equal(persistCalls, 1);
  assert.deepEqual(store.getChar()?.pendingProgressionFlags, []);
  assert.deepEqual(store.getChar()?.completedStoryEvents, ['prior_story']);
});

test('R5.4-B07', 'Non-retryable errors NEVER trigger silent automatic retry', async () => {
  const nonRetryable: StoryLookupErrorReason[] = [
    'auth',
    'permission',
    'http',
    'invalid_response',
    'invalid_story',
    'unknown',
  ];
  for (const reason of nonRetryable) {
    assert.equal(isRetryableStoryLookupError(reason), false);
    let calls = 0;
    const res = await processNextPendingMapProgression({
      character: makeCharacter({ pendingProgressionFlags: ['library_exit'] }),
      locations: ALL_LOCATIONS,
      autoRetryTransientErrors: true,
      persistStoryFlag: async () => {},
      fetchStoryForFlag: async () => {
        calls += 1;
        return { status: 'error', reason };
      },
      finalizeFlag: async () => {},
    });
    assert.equal(res.status, 'error');
    assert.equal(calls, 1, `Reason ${reason} must not auto-retry`);
  }
  assert.equal(isRetryableStoryLookupError('timeout'), true);
  assert.equal(isRetryableStoryLookupError('network'), true);
});

test('R5.4-B08', 'Read-only story lookup starts concurrently with unlock animation, never displays story if persist fails, and reports non-blocking status', async () => {
  const events: string[] = [];
  let resolveAnim!: () => void;
  let storyReadyCalled = false;
  const statusHistory: boolean[] = [];

  const runPromise = processNextPendingMapProgression({
    character: makeCharacter({ pendingProgressionFlags: ['library_exit'] }),
    locations: ALL_LOCATIONS,
    autoRetryTransientErrors: true,
    onLookupStatusChange: (pending) => statusHistory.push(pending),
    onUnlockAnimation: async () => {
      events.push('anim_start');
      await new Promise<void>((resolve) => { resolveAnim = resolve; });
      events.push('anim_end');
    },
    persistStoryFlag: async () => {
      events.push('persist_fail');
      throw new Error('Write failed');
    },
    fetchStoryForFlag: async () => {
      events.push('fetch_start');
      return VALID_STORY;
    },
    onStoryReady: () => { storyReadyCalled = true; },
    finalizeFlag: async () => { throw new Error('Must not finalize'); },
  });

  await Promise.resolve();
  assert.ok(events.includes('anim_start'));
  assert.ok(events.includes('fetch_start'), 'Read-only story lookup must overlap unlock animation');
  assert.equal(storyReadyCalled, false, 'Must not show story before persistStoryFlag succeeds');

  resolveAnim();
  const res = await runPromise;
  assert.equal(res.status, 'error');
  assert.equal(res.errorStage, 'apply_flag_error');
  assert.equal(storyReadyCalled, false, 'Prefetched story must be discarded when persistStoryFlag fails');
  assert.deepEqual(statusHistory, [true, false]);

  // Verify map passes truthful hasVictoryContext for manual codes and renders non-blocking lookup status
  assert.ok(mapPageSrc.includes('hasVictoryContext={!isManualFlag}'));
  assert.ok(mapPageSrc.includes('isStoryLookupPending && !codeMessage'));
  assert.ok(mapPageSrc.includes('Updating your map...'));
});

/* -------------------------------------------------------------------------- */
/*  Runner                                                                    */
/* -------------------------------------------------------------------------- */

(async () => {
  let passed = 0;
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`PASS ${t.id} ${t.name}`);
      passed += 1;
    } catch (err) {
      failed += 1;
      console.error(`FAIL ${t.id} ${t.name}`);
      console.error(err);
    }
  }
  console.log(`\nF1.3-B-R5.4 Suite: ${passed} passed, ${failed} failed (total ${tests.length})`);
  if (failed > 0) process.exit(1);
})();
