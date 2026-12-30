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
} from '../../types/game';
import {
  buildPendingProgressionFlagTransactionUpdate,
  buildProgressionCodeIndex,
  classifyProgressionCodeSkillOutcome,
  CODE_MSG_ACCEPTED,
  CODE_MSG_ALREADY_UNLOCKED,
  CODE_MSG_CONNECTION_ERROR,
  createProgressionCodeCache,
  extractEligibleEncounterStoryFlag,
  getProgressionCodeStudentMessage,
  type PendingProgressionQueueOutcome,
  redeemProgressionCodeCore,
  resolveProgressionCodeFromIndex,
  validateProgressionCodeInput,
} from '../progressionCodes';
import { validateAccessCodeInput } from '../accessCodes';
import {
  applyFinalizedProgressionToCharacter,
  applyPendingFlagToCharacter,
  processNextPendingMapProgression,
} from '../progression';
import { getUnlockStatus } from '../unlock';
import {
  StaleRunError,
  updateCharacterIfRunMatchesCore,
} from '../characterRun';
import {
  createBattleResolutionGuard,
  runTerminalLossResolution,
  runTerminalWinResolution,
  validateEscapeConfirmation,
} from '../battleResolution';
import { createQuestionTimerState } from '../combatTimer';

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
  unlockRequirements: {
    storyFlags: ['library_exit'],
  },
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

const ALL_LOCATIONS: GameLocation[] = [LIB_LOC, POLY_LOC, FIB_LOC];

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
    id: 'enc_legacy_no_type',
    title: 'Cubic Snake',
    subAreaId: 'sub_poly_2',
    locationId: 'loc_poly',
    foeId: 'foe_snake',
    questionTag: 'algebra',
    // intentionally no encounterType (legacy battle)
    winRewardStoryFlag: 'cubic_snake',
  },
  {
    id: 'enc_glyph_paren',
    title: 'Sequence Guardian',
    subAreaId: 'sub_fib_1',
    locationId: 'loc_fib',
    foeId: 'foe_seq',
    questionTag: 'algebra',
    encounterType: 'battle',
    winRewardStoryFlag: '(n-1)_glyph',
  },
  {
    id: 'enc_glyph_dollar',
    title: 'Symbol Sprite',
    subAreaId: 'sub_fib_2',
    locationId: 'loc_fib',
    foeId: 'foe_sym',
    questionTag: 'algebra',
    encounterType: 'battle',
    winRewardStoryFlag: '$-glyph',
  },
  {
    id: 'enc_glyph_sn',
    title: 'Series Construct',
    subAreaId: 'sub_fib_3',
    locationId: 'loc_fib',
    foeId: 'foe_sn',
    questionTag: 'algebra',
    encounterType: 'battle',
    winRewardStoryFlag: 'S_n-glyph',
  },
  {
    id: 'enc_glyph_a1',
    title: 'Term Sentinel',
    subAreaId: 'sub_fib_4',
    locationId: 'loc_fib',
    foeId: 'foe_a1',
    questionTag: 'algebra',
    encounterType: 'battle',
    winRewardStoryFlag: 'a_1-glyph',
  },
  {
    id: 'enc_shop_excluded',
    title: 'Outpost Merchant',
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

const mapPageSrc = fs.readFileSync(path.join(process.cwd(), 'src/app/map/page.tsx'), 'utf8');
const progCodesSrc = fs.readFileSync(path.join(process.cwd(), 'src/lib/progressionCodes.ts'), 'utf8');

/* -------------------------------------------------------------------------- */
/*  GROUP A — VALIDATION                                                      */
/* -------------------------------------------------------------------------- */

test('R5.3B-A01', 'Accepts valid boss, normal enemy, and legacy battle encounter winRewardStoryFlag values', () => {
  const index = buildProgressionCodeIndex(SYNTHETIC_ENCOUNTERS);

  for (const input of ['library_exit', 'function_imp', 'cubic_snake']) {
    const validated = validateProgressionCodeInput(input);
    assert.equal(validated.valid, true);
    if (!validated.valid) continue;
    const res = resolveProgressionCodeFromIndex(index, validated);
    assert.deepEqual(res, { status: 'found', canonicalFlag: input });
  }
});

test('R5.3B-A02', 'Excludes shop encounters even if they contain a winRewardStoryFlag', () => {
  assert.equal(
    extractEligibleEncounterStoryFlag({ encounterType: 'shop', winRewardStoryFlag: 'shop_secret_flag' }),
    null
  );
  const index = buildProgressionCodeIndex(SYNTHETIC_ENCOUNTERS);
  const validated = validateProgressionCodeInput('shop_secret_flag');
  assert.equal(validated.valid, true);
  if (!validated.valid) return;
  assert.deepEqual(resolveProgressionCodeFromIndex(index, validated), { status: 'not-found' });
});

test('R5.3B-A03', 'Matches case-insensitively with trimmed outer whitespace and preserves canonical configured casing', () => {
  const index = buildProgressionCodeIndex(SYNTHETIC_ENCOUNTERS);
  const validated = validateProgressionCodeInput('  LIBRARY_Exit  ');
  assert.equal(validated.valid, true);
  if (!validated.valid) return;
  const res = resolveProgressionCodeFromIndex(index, validated);
  assert.deepEqual(res, { status: 'found', canonicalFlag: 'library_exit' });
});

test('R5.3B-A04', 'Preserves punctuation and symbols including (n-1)_glyph, $-glyph, S_n-glyph, and a_1-glyph', () => {
  const index = buildProgressionCodeIndex(SYNTHETIC_ENCOUNTERS);

  for (const raw of ['(n-1)_glyph', '$-glyph', 'S_n-glyph', 'a_1-glyph', '  s_n-GLYPH  ']) {
    const validated = validateProgressionCodeInput(raw);
    assert.equal(validated.valid, true, `Progression validator must accept ${raw}`);
    if (!validated.valid) continue;
    const resolved = resolveProgressionCodeFromIndex(index, validated);
    assert.equal(resolved.status, 'found', `Expected ${raw} to resolve`);
  }

  // Confirm teacher validator WOULD wrongly reject these symbols (justifying separate validator)
  assert.equal(validateAccessCodeInput('(n-1)_glyph').valid, false);
  assert.equal(validateAccessCodeInput('$-glyph').valid, false);
});

test('R5.3B-A05', 'Rejects empty input, whitespace-only, control characters, unknown codes, and arbitrary non-encounter strings', () => {
  assert.equal(validateProgressionCodeInput('').valid, false);
  assert.equal(validateProgressionCodeInput('   \t  ').valid, false);
  assert.equal(validateProgressionCodeInput('library_exit\n').valid, false);
  assert.equal(validateProgressionCodeInput('lib\x00exit').valid, false);

  const index = buildProgressionCodeIndex(SYNTHETIC_ENCOUNTERS);
  const invalidCandidates = [
    'unknown_code',
    'arbitrary_flag',
    'enc_librarian_boss', // encounter ID
    'Librarian Echo', // encounter title
    'loc_library', // location ID
    'Polynomial Ridge', // location name
    'story_trigger_only', // story triggerCondition only
    'pkm_lib_boss', // PKM activity ID
  ];
  for (const candidate of invalidCandidates) {
    const validated = validateProgressionCodeInput(candidate);
    assert.equal(validated.valid, true);
    if (!validated.valid) continue;
    assert.deepEqual(resolveProgressionCodeFromIndex(index, validated), { status: 'not-found' });
  }
});

test('R5.3B-A06', 'Collapses identical duplicate configured flags and fails safely on ambiguous case collisions', () => {
  const dupIndex = buildProgressionCodeIndex([
    { encounterType: 'battle', winRewardStoryFlag: 'library_exit' },
    { encounterType: 'battle', winRewardStoryFlag: ' library_exit ' },
  ]);
  const v = validateProgressionCodeInput('LIBRARY_EXIT');
  assert.equal(v.valid, true);
  if (!v.valid) return;
  assert.deepEqual(resolveProgressionCodeFromIndex(dupIndex, v), {
    status: 'found',
    canonicalFlag: 'library_exit',
  });

  const ambIndex = buildProgressionCodeIndex([
    { encounterType: 'battle', winRewardStoryFlag: 'library_exit' },
    { encounterType: 'battle', winRewardStoryFlag: 'Library_Exit' },
  ]);
  assert.deepEqual(resolveProgressionCodeFromIndex(ambIndex, v), { status: 'ambiguous' });
});

/* -------------------------------------------------------------------------- */
/*  GROUP B — PROGRESSION                                                     */
/* -------------------------------------------------------------------------- */

test('R5.3B-B01', 'Manual redemption works without prior victory and grants exceptional location access (R5.4) while automatic progression keeps skill gates', async () => {
  const store = makeInMemoryCharStore(makeCharacter({ encounterWins: {}, skills: { algebra: 5, functions: 0, geometry: 0, probabilityAndStatistics: 0, calculus: 0 } }));
  const cache = createProgressionCodeCache();

  const res = await redeemProgressionCodeCore({
    rawInput: '  LIBRARY_EXIT ',
    uid: 'student_1',
    expectedRunId: 'run-1',
    cache,
    locations: ALL_LOCATIONS,
    character: store.getChar(),
    loadEncounters: async () => ({ encounters: SYNTHETIC_ENCOUNTERS }),
    persistPendingFlag: store.persistPendingFlag,
  });

  assert.equal(res.status, 'queued');
  assert.equal(res.canonicalFlag, 'library_exit');
  assert.equal(res.skillOutcome, 'partial-skill-locked');
  assert.deepEqual(store.getChar()?.pendingProgressionFlags, ['library_exit']);
  assert.deepEqual(store.getChar()?.manualProgressionFlags, ['library_exit']);
  assert.deepEqual(store.getChar()?.storyFlags, [], 'Must NOT prematurely insert into storyFlags');

  const feedback = getProgressionCodeStudentMessage(res);
  assert.equal(feedback.isSuccess, true);
  assert.equal(feedback.message, CODE_MSG_ACCEPTED);

  // Process through existing map pipeline and confirm unlock animation runs
  let animationRanFor: string[] = [];
  const pipeRes = await processNextPendingMapProgression({
    character: store.getChar()!,
    locations: ALL_LOCATIONS,
    onUnlockAnimation: async (locs) => {
      animationRanFor = locs.map((l) => l.id);
    },
    persistStoryFlag: async (flag) => {
      store.setChar(applyPendingFlagToCharacter(store.getChar(), flag));
    },
    fetchStoryForFlag: async () => null,
    finalizeFlag: async (flag, storyId) => {
      store.setChar(applyFinalizedProgressionToCharacter(store.getChar(), flag, storyId));
    },
  });

  assert.equal(pipeRes.status, 'completed');
  assert.ok(animationRanFor.includes('loc_poly'));
  assert.ok(animationRanFor.includes('loc_fib'));

  // R5.4: Manual library_exit opens both Polynomial Ridge and Fibonacci Forest even at Algebra 5
  const afterChar = store.getChar()!;
  assert.equal(getUnlockStatus(POLY_LOC, afterChar).locked, false);
  assert.equal(getUnlockStatus(FIB_LOC, afterChar).locked, false);
  assert.ok(afterChar.storyFlags.includes('library_exit'));

  // Automatic progression ALONE (without manualProgressionFlags) still keeps Fibonacci Forest skill-locked
  const autoOnlyChar: Character = {
    ...afterChar,
    manualProgressionFlags: [],
  };
  assert.equal(getUnlockStatus(POLY_LOC, autoOnlyChar).locked, false);
  const fibAutoStatus = getUnlockStatus(FIB_LOC, autoOnlyChar);
  assert.equal(fibAutoStatus.locked, true);
  if (fibAutoStatus.locked) assert.equal(fibAutoStatus.reason, 'skills');
});

test('R5.3B-B02', 'Algebra == 10 and Algebra > 10 unlock both Polynomial Ridge and Fibonacci Forest immediately', () => {
  for (const alg of [10, 14]) {
    const char = makeCharacter({
      skills: { algebra: alg, functions: 0, geometry: 0, probabilityAndStatistics: 0, calculus: 0 },
    });
    assert.equal(classifyProgressionCodeSkillOutcome(ALL_LOCATIONS, char, 'library_exit'), 'unlocked-or-none');
    const afterChar: Character = { ...char, storyFlags: ['library_exit'] };
    assert.equal(getUnlockStatus(POLY_LOC, afterChar).locked, false);
    assert.equal(getUnlockStatus(FIB_LOC, afterChar).locked, false);
  }
});

test('R5.3B-B03', 'All-skill-locked outcome reports concise R5.4 accepted message instead of invalid code', () => {
  const char = makeCharacter({
    skills: { algebra: 2, functions: 0, geometry: 0, probabilityAndStatistics: 0, calculus: 0 },
  });
  const outcome = classifyProgressionCodeSkillOutcome([FIB_LOC], char, 'library_exit');
  assert.equal(outcome, 'all-skill-locked');
  const msg = getProgressionCodeStudentMessage({
    status: 'queued',
    canonicalFlag: 'library_exit',
    skillOutcome: outcome,
  });
  assert.equal(msg.isSuccess, true);
  assert.equal(msg.message, CODE_MSG_ACCEPTED);
});

test('R5.3B-B04', 'AND, OR, and structured flagLogic requirements remain enforced unchanged', () => {
  const andLoc: GameLocation = {
    id: 'loc_and',
    name: 'AND Peak',
    description: '',
    order: 4,
    unlockRequirements: { storyFlags: ['flag_a', 'flag_b'] },
  };
  const orLoc: GameLocation = {
    id: 'loc_or',
    name: 'OR Valley',
    description: '',
    order: 5,
    unlockRequirements: { flagExpression: '(flag_a OR flag_c) AND flag_d' },
  };
  const structuredLoc: GameLocation = {
    id: 'loc_struct',
    name: 'Struct Spire',
    description: '',
    order: 6,
    unlockRequirements: {
      flagLogic: {
        rootOp: 'AND',
        groups: [
          { op: 'OR', flags: ['flag_a', 'flag_b'] },
          { op: 'AND', flags: ['flag_c'] },
        ],
      },
    },
  };

  const onlyA = makeCharacter({ storyFlags: ['flag_a'] });
  assert.equal(getUnlockStatus(andLoc, onlyA).locked, true);
  assert.equal(getUnlockStatus(orLoc, onlyA).locked, true);
  assert.equal(getUnlockStatus(structuredLoc, onlyA).locked, true);

  const aAndB = makeCharacter({ storyFlags: ['flag_a', 'flag_b'] });
  assert.equal(getUnlockStatus(andLoc, aAndB).locked, false);

  const cAndD = makeCharacter({ storyFlags: ['flag_c', 'flag_d'] });
  assert.equal(getUnlockStatus(orLoc, cAndD).locked, false);

  const bAndC = makeCharacter({ storyFlags: ['flag_b', 'flag_c'] });
  assert.equal(getUnlockStatus(structuredLoc, bAndC).locked, false);
});

test('R5.3B-B05', 'Automatic boss and normal enemy victory progression still work; defeat and retreat grant no progression', async () => {
  // 1. Automatic boss victory queues winRewardStoryFlag
  const bossStore = makeInMemoryCharStore(makeCharacter());
  const bossGuard = createBattleResolutionGuard();
  bossGuard.startNewBattle();
  const bossWin = await runTerminalWinResolution({
    guard: bossGuard,
    character: bossStore.getChar()!,
    encounter: SYNTHETIC_ENCOUNTERS[0],
    primaryFoe: SYNTHETIC_FOE,
    gameItems: EMPTY_ITEMS,
    battleInventory: [],
    consumedPotionInstanceIds: [],
    playerHp: 30,
    buildIncrement: (v) => v,
    buildArrayUnion: makeArrayUnion,
    persist: async (updates) => {
      bossStore.setChar(applyMockUpdate(bossStore.getChar()! as unknown as Record<string, unknown>, updates) as unknown as Character);
    },
  });
  assert.equal(bossWin.committed, true);
  assert.equal(bossWin.queuedStoryFlag, 'library_exit');
  assert.equal(bossWin.blocksFightAgain, true);

  // 2. Automatic normal enemy victory queues winRewardStoryFlag
  const normStore = makeInMemoryCharStore(makeCharacter());
  const normGuard = createBattleResolutionGuard();
  normGuard.startNewBattle();
  const normWin = await runTerminalWinResolution({
    guard: normGuard,
    character: normStore.getChar()!,
    encounter: SYNTHETIC_ENCOUNTERS[1],
    primaryFoe: SYNTHETIC_FOE,
    gameItems: EMPTY_ITEMS,
    battleInventory: [],
    consumedPotionInstanceIds: [],
    playerHp: 30,
    buildIncrement: (v) => v,
    buildArrayUnion: makeArrayUnion,
    persist: async (updates) => {
      normStore.setChar(applyMockUpdate(normStore.getChar()! as unknown as Record<string, unknown>, updates) as unknown as Character);
    },
  });
  assert.equal(normWin.committed, true);
  assert.equal(normWin.queuedStoryFlag, 'function_imp');

  // 3. Defeat grants zero progression flags
  const lossStore = makeInMemoryCharStore(makeCharacter());
  const lossGuard = createBattleResolutionGuard();
  lossGuard.startNewBattle();
  await runTerminalLossResolution({
    guard: lossGuard,
    character: lossStore.getChar()!,
    battleInventory: [],
    consumedPotionInstanceIds: [],
    restoredHp: 30,
    reason: 'Defeated.',
    buildIncrement: (v) => v,
    persist: async (updates) => {
      lossStore.setChar(applyMockUpdate(lossStore.getChar()! as unknown as Record<string, unknown>, updates) as unknown as Character);
    },
  });
  assert.deepEqual(lossStore.getChar()?.pendingProgressionFlags, []);
  assert.deepEqual(lossStore.getChar()?.storyFlags, []);

  // 4. Retreat/escape validation never queues progression flags
  const escGuard = createBattleResolutionGuard();
  const sId = escGuard.startNewBattle();
  const escCheck = validateEscapeConfirmation({
    guard: escGuard,
    confirmContext: { sessionId: sId, questionInstanceId: 1, confirmId: 1 },
    activeConfirmContext: { sessionId: sId, questionInstanceId: 1, confirmId: 1 },
    timerState: createQuestionTimerState(1, 30, 1),
    nowMs: 2000,
    playerHp: 20,
    mode: 'battle',
    isBattleOver: false,
  });
  assert.equal(escCheck.allowed, true);
  assert.equal(lossStore.getChar()?.pendingProgressionFlags?.length ?? 0, 0);
});

/* -------------------------------------------------------------------------- */
/*  GROUP C — IDEMPOTENCY AND RECOVERY                                        */
/* -------------------------------------------------------------------------- */

test('R5.3B-C01', 'Automatic storyFlags allow one-time manual upgrade without re-queueing; repeated manual entries perform zero writes (R5.4)', async () => {
  const autoStore = makeInMemoryCharStore(makeCharacter({ storyFlags: ['LIBRARY_EXIT'], manualProgressionFlags: [] }));
  const cache = createProgressionCodeCache();
  // First manual entry upgrades existing automatic flag without touching pendingProgressionFlags
  const rUpgrade = await redeemProgressionCodeCore({
    rawInput: 'library_exit',
    uid: 'student_1',
    expectedRunId: 'run-1',
    cache,
    loadEncounters: async () => ({ encounters: SYNTHETIC_ENCOUNTERS }),
    persistPendingFlag: autoStore.persistPendingFlag,
  });
  assert.equal(rUpgrade.status, 'granted-manual-access');
  assert.equal(autoStore.getWriteCount(), 1);
  assert.deepEqual(autoStore.getChar()?.pendingProgressionFlags, []);
  assert.deepEqual(autoStore.getChar()?.manualProgressionFlags, ['library_exit']);
  assert.equal(getProgressionCodeStudentMessage(rUpgrade).message, CODE_MSG_ACCEPTED);

  // Second manual entry performs ZERO writes
  const rRepeat = await redeemProgressionCodeCore({
    rawInput: 'library_exit',
    uid: 'student_1',
    expectedRunId: 'run-1',
    cache,
    loadEncounters: async () => ({ encounters: SYNTHETIC_ENCOUNTERS }),
    persistPendingFlag: autoStore.persistPendingFlag,
  });
  assert.equal(rRepeat.status, 'already-unlocked');
  assert.equal(autoStore.getWriteCount(), 1);
  assert.equal(getProgressionCodeStudentMessage(rRepeat).message, CODE_MSG_ALREADY_UNLOCKED);

  // Already pending AND already manual performs ZERO writes
  const pendingStore = makeInMemoryCharStore(
    makeCharacter({
      pendingProgressionFlags: ['library_exit', 'other_pending'],
      manualProgressionFlags: ['library_exit'],
    })
  );
  const r2 = await redeemProgressionCodeCore({
    rawInput: 'LIBRARY_EXIT',
    uid: 'student_1',
    expectedRunId: 'run-1',
    cache,
    loadEncounters: async () => ({ encounters: SYNTHETIC_ENCOUNTERS }),
    persistPendingFlag: pendingStore.persistPendingFlag,
  });
  assert.equal(r2.status, 'already-pending');
  assert.equal(pendingStore.getWriteCount(), 0);
  assert.deepEqual(pendingStore.getChar()?.pendingProgressionFlags, ['library_exit', 'other_pending']);
});

test('R5.3B-C02', 'Concurrent submissions share a single encounter fetch and never duplicate queued flags', async () => {
  const store = makeInMemoryCharStore(makeCharacter({ pendingProgressionFlags: ['prior_pending'] }));
  const cache = createProgressionCodeCache();
  let loadCalls = 0;

  const loadEncounters = async () => {
    loadCalls += 1;
    await new Promise((r) => setTimeout(r, 10));
    return { encounters: SYNTHETIC_ENCOUNTERS };
  };

  const [resA, resB] = await Promise.all([
    redeemProgressionCodeCore({
      rawInput: 'library_exit',
      uid: 'student_1',
      expectedRunId: 'run-1',
      cache,
      loadEncounters,
      persistPendingFlag: store.persistPendingFlag,
    }),
    redeemProgressionCodeCore({
      rawInput: 'library_exit',
      uid: 'student_1',
      expectedRunId: 'run-1',
      cache,
      loadEncounters,
      persistPendingFlag: store.persistPendingFlag,
    }),
  ]);

  assert.equal(loadCalls, 1, 'Concurrent calls must share one in-flight encounter load');
  const statuses = [resA.status, resB.status].sort();
  assert.deepEqual(statuses, ['already-pending', 'queued']);
  assert.deepEqual(store.getChar()?.pendingProgressionFlags, ['prior_pending', 'library_exit']);
});

test('R5.3B-C03', 'Network failure before commit leaves state clean; retry after ambiguous commit succeeds idempotently', async () => {
  const store = makeInMemoryCharStore(makeCharacter());
  const cache = createProgressionCodeCache();

  // 1. Failure before commit
  const failRes = await redeemProgressionCodeCore({
    rawInput: 'library_exit',
    uid: 'student_1',
    expectedRunId: 'run-1',
    cache,
    loadEncounters: async () => ({ encounters: SYNTHETIC_ENCOUNTERS }),
    persistPendingFlag: async () => {
      throw new Error('Network disconnected');
    },
  });
  assert.equal(failRes.status, 'network-error');
  assert.deepEqual(store.getChar()?.pendingProgressionFlags, []);
  assert.equal(
    getProgressionCodeStudentMessage(failRes).message,
    CODE_MSG_CONNECTION_ERROR
  );

  // 2. Ambiguous commit (actually wrote on server, client received network error)
  const ambRes = await redeemProgressionCodeCore({
    rawInput: 'library_exit',
    uid: 'student_1',
    expectedRunId: 'run-1',
    cache,
    loadEncounters: async () => ({ encounters: SYNTHETIC_ENCOUNTERS }),
    persistPendingFlag: async (uid, runId, flag) => {
      await store.persistPendingFlag(uid, runId, flag);
      throw new Error('Connection reset after commit');
    },
  });
  assert.equal(ambRes.status, 'network-error');
  assert.deepEqual(store.getChar()?.pendingProgressionFlags, ['library_exit']);

  // 3. Retry sees live pending flag and does NOT write again
  const writesBeforeRetry = store.getWriteCount();
  const retryRes = await redeemProgressionCodeCore({
    rawInput: 'library_exit',
    uid: 'student_1',
    expectedRunId: 'run-1',
    cache,
    loadEncounters: async () => ({ encounters: SYNTHETIC_ENCOUNTERS }),
    persistPendingFlag: store.persistPendingFlag,
  });
  assert.equal(retryRes.status, 'already-pending');
  assert.equal(store.getWriteCount(), writesBeforeRetry);
});

test('R5.3B-C04', 'Handles logout, account switch, New Game, stale run, and legacy null runId safely', async () => {
  const store = makeInMemoryCharStore(makeCharacter({ runId: 'run-1' }));
  const cache = createProgressionCodeCache();

  // Logout during lookup
  let liveOrigin: { uid: string | null; runId: string | null } = { uid: 'student_1', runId: 'run-1' };
  const logoutRes = await redeemProgressionCodeCore({
    rawInput: 'library_exit',
    uid: 'student_1',
    expectedRunId: 'run-1',
    cache,
    getCurrentOrigin: () => liveOrigin,
    loadEncounters: async () => {
      liveOrigin = { uid: null, runId: null };
      cache.invalidate();
      return { encounters: SYNTHETIC_ENCOUNTERS };
    },
    persistPendingFlag: store.persistPendingFlag,
  });
  assert.equal(logoutRes.status, 'stale-run');
  assert.equal(store.getWriteCount(), 0);

  // Account switch during lookup
  liveOrigin = { uid: 'student_1', runId: 'run-1' };
  const switchRes = await redeemProgressionCodeCore({
    rawInput: 'library_exit',
    uid: 'student_1',
    expectedRunId: 'run-1',
    cache,
    getCurrentOrigin: () => liveOrigin,
    loadEncounters: async () => {
      liveOrigin = { uid: 'student_2', runId: 'run-2' };
      return { encounters: SYNTHETIC_ENCOUNTERS };
    },
    persistPendingFlag: store.persistPendingFlag,
  });
  assert.equal(switchRes.status, 'stale-run');
  assert.equal(store.getWriteCount(), 0);

  // New Game (stale runId) inside transaction
  store.setChar(makeCharacter({ runId: 'run-new' }));
  const staleRes = await redeemProgressionCodeCore({
    rawInput: 'library_exit',
    uid: 'student_1',
    expectedRunId: 'run-old',
    cache,
    loadEncounters: async () => ({ encounters: SYNTHETIC_ENCOUNTERS }),
    persistPendingFlag: store.persistPendingFlag,
  });
  assert.equal(staleRes.status, 'stale-run');
  assert.deepEqual(store.getChar()?.pendingProgressionFlags, []);

  // Direct StaleRunError mapped cleanly
  const errStale = await redeemProgressionCodeCore({
    rawInput: 'library_exit',
    uid: 'student_1',
    expectedRunId: 'run-new',
    cache,
    loadEncounters: async () => ({ encounters: SYNTHETIC_ENCOUNTERS }),
    persistPendingFlag: async () => {
      throw new StaleRunError('stale_run', 'run-new', 'run-other');
    },
  });
  assert.equal(errStale.status, 'stale-run');

  // Legacy character without runId (null matches null)
  const legacyStore = makeInMemoryCharStore(makeCharacter({ runId: undefined }));
  const legacyRes = await redeemProgressionCodeCore({
    rawInput: 'library_exit',
    uid: 'student_1',
    expectedRunId: null,
    cache,
    loadEncounters: async () => ({ encounters: SYNTHETIC_ENCOUNTERS }),
    persistPendingFlag: legacyStore.persistPendingFlag,
  });
  assert.equal(legacyRes.status, 'queued');
  assert.deepEqual(legacyStore.getChar()?.pendingProgressionFlags, ['library_exit']);
});

test('R5.3B-C05', 'Truncated index uses exact fallback query and never falsely reports invalid on miss', async () => {
  const store = makeInMemoryCharStore(makeCharacter());
  const cache = createProgressionCodeCache();

  // Exact match found via fallback
  const foundFallback = await redeemProgressionCodeCore({
    rawInput: 'hidden_flag',
    uid: 'student_1',
    expectedRunId: 'run-1',
    cache,
    loadEncounters: async () => ({ encounters: SYNTHETIC_ENCOUNTERS, truncated: true }),
    lookupExactFlag: async (val) =>
      val === 'hidden_flag' ? [{ encounterType: 'battle', winRewardStoryFlag: 'hidden_flag' }] : [],
    persistPendingFlag: store.persistPendingFlag,
  });
  assert.equal(foundFallback.status, 'queued');
  assert.equal(foundFallback.canonicalFlag, 'hidden_flag');

  // Missing from truncated index AND exact query -> service-unavailable (safe)
  const missFallback = await redeemProgressionCodeCore({
    rawInput: 'maybe_mixed_case',
    uid: 'student_1',
    expectedRunId: 'run-1',
    cache,
    loadEncounters: async () => ({ encounters: SYNTHETIC_ENCOUNTERS, truncated: true }),
    lookupExactFlag: async () => [],
    persistPendingFlag: store.persistPendingFlag,
  });
  assert.equal(missFallback.status, 'service-unavailable');
});

/* -------------------------------------------------------------------------- */
/*  GROUP D — ISOLATION & NO EXTRA REWARDS                                    */
/* -------------------------------------------------------------------------- */

test('R5.3B-D01', 'Manual progression code redemption grants ZERO extra rewards and writes ONLY pendingProgressionFlags and manualProgressionFlags (R5.4)', async () => {
  const before = makeCharacter({
    xp: 20,
    gold: 75,
    level: 2,
    hp: 18,
    maxHp: 30,
    unspentPoints: 1,
    skills: { algebra: 5, functions: 1, geometry: 0, probabilityAndStatistics: 0, calculus: 0 },
    encounterWins: { enc_other: 2 },
    pendingProgressionFlags: ['unrelated_flag'],
    pkmAchievements: { act_1: { activityId: 'act_1', activityName: 'A', code: 'CODE-1', earnedAt: 1 } },
  });
  const store = makeInMemoryCharStore(before);
  const cache = createProgressionCodeCache();

  const res = await redeemProgressionCodeCore({
    rawInput: 'library_exit',
    uid: 'student_1',
    expectedRunId: 'run-1',
    cache,
    loadEncounters: async () => ({ encounters: SYNTHETIC_ENCOUNTERS }),
    persistPendingFlag: store.persistPendingFlag,
  });

  assert.equal(res.status, 'queued');
  const after = store.getChar()!;
  assert.deepEqual(after.pendingProgressionFlags, ['unrelated_flag', 'library_exit']);
  assert.deepEqual(after.manualProgressionFlags, ['library_exit']);
  assert.deepEqual(after.storyFlags, before.storyFlags);
  assert.deepEqual(after.encounterWins, before.encounterWins);
  assert.equal(after.xp, before.xp);
  assert.equal(after.gold, before.gold);
  assert.equal(after.level, before.level);
  assert.equal(after.hp, before.hp);
  assert.equal(after.maxHp, before.maxHp);
  assert.equal(after.unspentPoints, before.unspentPoints);
  assert.deepEqual(after.skills, before.skills);
  assert.deepEqual(after.inventory, before.inventory);
  assert.deepEqual(after.equipment, before.equipment);
  assert.deepEqual(after.pkmAchievements, before.pkmAchievements);
});

test('R5.3B-D02', 'Unified single input checks encounter progression first and preserves GM Access Grants; automatic flags keep skill gates (R5.4)', () => {
  const char = makeCharacter({
    skills: { algebra: 5, functions: 0, geometry: 0, probabilityAndStatistics: 0, calculus: 0 },
  });
  const teacherGrant: AccessGrant[] = [
    { codeId: 'c1', destinationType: 'location', locationId: 'loc_fib', subAreaId: null, runId: 'run-1' },
  ];

  // Teacher grant bypasses BOTH story and Algebra >= 10
  assert.equal(getUnlockStatus(FIB_LOC, char, undefined, teacherGrant).locked, false);

  // Automatic progression flag alone cannot bypass Algebra >= 10
  const withAutoFlag: Character = { ...char, storyFlags: ['library_exit'], manualProgressionFlags: [] };
  const status = getUnlockStatus(FIB_LOC, withAutoFlag);
  assert.equal(status.locked, true);
  if (status.locked) assert.equal(status.reason, 'skills');

  // Manual progression flag bypasses skill requirement for directly associated location
  const withManualFlag: Character = { ...char, storyFlags: ['library_exit'], manualProgressionFlags: ['library_exit'] };
  assert.equal(getUnlockStatus(FIB_LOC, withManualFlag).locked, false);

  // Unified single-input UI replaces two-tab mode selector
  assert.ok(mapPageSrc.includes('onSubmit={handleUnifiedCodeSubmit}'));
  assert.equal(mapPageSrc.includes('role="tablist"'), false);
  // handleCodeSubmit remains strictly isolated to teacher redeemAccessCode path
  const teacherBlock = mapPageSrc.match(/const handleCodeSubmit = async[\s\S]*?\n  \};/);
  assert.ok(teacherBlock);
  assert.ok(teacherBlock![0].includes('redeemTeacherAccessCode('));
  assert.equal(teacherBlock![0].includes('redeemProgressionCodeCore'), false);
  assert.ok(mapPageSrc.includes("callApi<RedeemAccessCodeResponse>('redeemAccessCode'"));
});

test('R5.3B-D03', 'No browser storage catalogue, no logging of codes/UIDs/tokens, and no map-mount encounter preload', () => {
  const progCodesCodeOnly = progCodesSrc
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
  assert.equal(progCodesCodeOnly.includes('localStorage'), false);
  assert.equal(progCodesCodeOnly.includes('sessionStorage'), false);
  assert.equal(progCodesCodeOnly.includes('console.log'), false);
  assert.equal(progCodesCodeOnly.includes('console.error'), false);
  assert.equal(progCodesCodeOnly.includes('console.warn'), false);

  // Encounters collection query appears inside handleUnifiedCodeSubmit only, not in mount effects
  const progHandlerBlock = mapPageSrc.match(/const handleUnifiedCodeSubmit = async[\s\S]*?\n  \};/);
  assert.ok(progHandlerBlock);
  assert.ok(progHandlerBlock![0].includes('limit(MAX_PROGRESSION_ENCOUNTER_DOCS)'));
  assert.equal(mapPageSrc.includes('getDocs(collection(db, "encounters"))'), false);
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
  console.log(`\nF1.3-B-R5.3-B Suite: ${passed} passed, ${failed} failed (total ${tests.length})`);
  if (failed > 0) process.exit(1);
})();
