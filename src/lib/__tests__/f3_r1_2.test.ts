import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type {
  Character,
  EncounterDoc,
  FoeDoc,
  GameItem,
  QuestionDoc,
  StoryEvent,
} from '@/types/game';
import {
  applyPostBattleContinueWithoutFailedQueries,
  applyPostBattleFetchResult,
  applyPostBattleStoryAdvance,
  createInitialPostBattleStorySnapshot,
  fetchPostBattleStoryEntries,
  isPostBattleFightAgainDisabled,
  isPostBattleNavigationDisabled,
  resolvePostBattleNavigationRequest,
  STORY_FETCH_ERROR_MSG,
  type LookupStoryRequest,
} from '@/lib/postBattleStories';
import { buildStoryCompletionTransaction } from '@/lib/storyRewards';
import type { StoryOrigin } from '@/lib/progression';

const ROOT = process.cwd();
const readSource = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const DELETE_FIELD = Symbol('DELETE_FIELD');
const SERVER_TS = Symbol('SERVER_TS');
const inc = (value: number) => ({ __op: 'inc' as const, value });
const union = (...values: unknown[]) => ({ __op: 'union' as const, values });
const del = () => DELETE_FIELD;

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function applyFieldOp(target: Record<string, unknown>, keyPath: string, rawVal: unknown) {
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
  } else if (rawVal === SERVER_TS) {
    cursor[leaf] = Date.now();
  } else if (rawVal && typeof rawVal === 'object' && (rawVal as { __op?: string }).__op === 'inc') {
    const prev = typeof cursor[leaf] === 'number' ? (cursor[leaf] as number) : 0;
    cursor[leaf] = prev + (rawVal as { value: number }).value;
  } else if (rawVal && typeof rawVal === 'object' && (rawVal as { __op?: string }).__op === 'union') {
    const existing = Array.isArray(cursor[leaf]) ? [...(cursor[leaf] as unknown[])] : [];
    for (const item of (rawVal as { values: unknown[] }).values) {
      const ser = JSON.stringify(item);
      if (!existing.some((e) => JSON.stringify(e) === ser)) {
        existing.push(JSON.parse(JSON.stringify(item)));
      }
    }
    cursor[leaf] = existing;
  } else if (rawVal && typeof rawVal === 'object' && !Array.isArray(rawVal)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rawVal as Record<string, unknown>)) {
      if (v === DELETE_FIELD) continue;
      out[k] = v === SERVER_TS ? Date.now() : v;
    }
    cursor[leaf] = out;
  } else {
    cursor[leaf] = rawVal;
  }
}

function makeStory(id: string, overrides?: Partial<StoryEvent>): StoryEvent {
  return {
    id,
    title: `Story ${id}`,
    triggerType: 'ON_VICTORY',
    oneTime: true,
    pages: [{ text: `Page ${id}`, speaker: 'Narrator' }],
    ...overrides,
  } as StoryEvent;
}

function makeCharacter(overrides?: Partial<Character>): Character {
  return {
    ownerUid: 'uid-1',
    runId: 'run-1',
    name: 'Nova',
    level: 9,
    xp: 0,
    hp: 100,
    maxHp: 100,
    gold: 100,
    unspentPoints: 0,
    stats: { a: 0, b: 0, c: 10, d: 10 },
    skills: {
      algebra: 0,
      functions: 0,
      geometry: 0,
      probabilityAndStatistics: 0,
      calculus: 0,
    },
    equipment: { mainHand: null, offHand: null, armor: null, head: null },
    inventory: [],
    completedStoryEvents: [],
    rewardedStoryIds: [],
    storyFlags: [],
    pendingProgressionFlags: [],
    manualProgressionFlags: [],
    encounterWins: {},
    unlockedContinents: ['c1'],
    ...overrides,
  } as Character;
}

function makeEncounter(overrides?: Partial<EncounterDoc>): EncounterDoc {
  return {
    id: 'enc-boss',
    name: 'Boss Encounter',
    locationId: 'loc-1',
    subAreaId: 'sub-1',
    foeId: 'foe-1',
    questionTag: 'algebra',
    questionTags: ['algebra'],
    winRewardXp: 10,
    winRewardGold: 20,
    winRewardSkills: { algebra: 1 },
    winRewardItems: [],
    ...overrides,
  } as EncounterDoc;
}

function makeFoe(overrides?: Partial<FoeDoc>): FoeDoc {
  return {
    id: 'foe-1',
    name: 'Shadow Imp',
    maxHp: 5,
    attackDamage: 10,
    spriteUrl: '',
    ...overrides,
  } as FoeDoc;
}

function makeQuestions(): QuestionDoc[] {
  return [
    {
      id: 'q1',
      text: '1+1?',
      options: ['2', '3'],
      correctIndex: 0,
      timeLimit: 30,
      tags: ['algebra'],
    },
    {
      id: 'q2',
      text: '2+2?',
      options: ['4', '5'],
      correctIndex: 0,
      timeLimit: 30,
      tags: ['algebra'],
    },
  ] as unknown as QuestionDoc[];
}

interface EffectSlot {
  deps: unknown[] | undefined;
  cleanup: (() => void) | void;
  cb: () => (() => void) | void;
  dirty: boolean;
}

function depsChanged(prev: unknown[] | undefined, next: unknown[] | undefined): boolean {
  if (!prev || !next) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function createReactShim() {
  const states: unknown[] = [];
  const refs: Array<{ current: unknown }> = [];
  const memos: Array<{ deps: unknown[] | undefined; val: unknown }> = [];
  const effects: EffectSlot[] = [];
  let sIdx = 0;
  let rIdx = 0;
  let mIdx = 0;
  let eIdx = 0;
  let needsRender = false;

  const react = {
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const idx = sIdx++;
      if (idx >= states.length) {
        states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const prev = states[idx] as T;
        const resolved = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
        if (!Object.is(prev, resolved)) {
          states[idx] = resolved;
          needsRender = true;
        }
      };
      return [states[idx] as T, setState];
    },
    useRef<T>(initial: T): { current: T } {
      const idx = rIdx++;
      if (idx >= refs.length) refs[idx] = { current: initial };
      return refs[idx] as { current: T };
    },
    useMemo<T>(fn: () => T, deps: unknown[]): T {
      const idx = mIdx++;
      if (idx >= memos.length || depsChanged(memos[idx].deps, deps)) {
        memos[idx] = { deps, val: fn() };
      }
      return memos[idx].val as T;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps: unknown[]): T {
      return react.useMemo(() => fn, deps);
    },
    useEffect(cb: () => (() => void) | void, deps?: unknown[]) {
      const idx = eIdx++;
      if (idx >= effects.length) {
        effects[idx] = { deps, cleanup: undefined, cb, dirty: true };
      } else if (depsChanged(effects[idx].deps, deps)) {
        effects[idx].deps = deps;
        effects[idx].cb = cb;
        effects[idx].dirty = true;
      }
    },
  };

  return {
    react,
    beginRender() {
      sIdx = 0;
      rIdx = 0;
      mIdx = 0;
      eIdx = 0;
      needsRender = false;
    },
    flushEffects() {
      for (const slot of effects) {
        if (slot.dirty) {
          slot.dirty = false;
          if (typeof slot.cleanup === 'function') slot.cleanup();
          slot.cleanup = slot.cb();
        }
      }
    },
    didChange: () => needsRender,
    unmount() {
      for (const slot of effects) {
        if (typeof slot.cleanup === 'function') {
          slot.cleanup();
          slot.cleanup = undefined;
        }
      }
    },
  };
}

async function flushMicrotasks(turns = 16) {
  for (let i = 0; i < turns; i++) {
    await new Promise<void>((res) => queueMicrotask(res));
  }
}

interface RealUseBattleHarnessOptions {
  initialCharacter?: Character;
  encounter?: EncounterDoc;
  foe?: FoeDoc;
  callApiImpl: (name: string, payload: LookupStoryRequest) => Promise<StoryEvent | null>;
}

/**
 * Mounts the REAL `useBattle` hook with minimal Firestore/Next/React shims so
 * integration tests exercise actual hook state, button flags, `pendingNavigation`,
 * `handleFightAgain`, `handleReturnToMap`, retry, continue, and battle restarts.
 */
function createRealUseBattleHarness(opts: RealUseBattleHarnessOptions) {
  const doc: Record<string, unknown> = JSON.parse(
    JSON.stringify(opts.initialCharacter ?? makeCharacter())
  );
  const routerCalls: string[] = [];
  const callApiLog: LookupStoryRequest[] = [];
  let lockAcquireCount = 0;
  const encounter = opts.encounter ?? makeEncounter();
  const foe = opts.foe ?? makeFoe();
  const questions = makeQuestions();
  const gameItems: Record<string, GameItem> = {};
  const user = { uid: 'uid-1' };
  const shim = createReactShim();

  let characterState: Character | null = JSON.parse(JSON.stringify(doc)) as Character;
  let lastApi!: ReturnType<typeof import('@/app/play/hooks/useBattle').useBattle>;

  const setCharacter: React.Dispatch<React.SetStateAction<Character | null>> = (next) => {
    characterState =
      typeof next === 'function'
        ? (next as (p: Character | null) => Character | null)(characterState)
        : next;
  };

  const modAny = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modAny._load;
  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'react') return shim.react;
    if (request === 'next/navigation') {
      return {
        useRouter: () => ({ push: (url: string) => routerCalls.push(url) }),
        useSearchParams: () => ({ get: () => null }),
      };
    }
    if (request === '@/context/AudioContext') {
      return { useAudio: () => ({ playSfx: () => {} }) };
    }
    if (request === 'firebase/firestore') {
      return {
        arrayUnion: (...vals: unknown[]) => union(...vals),
        collection: (_db: unknown, name: string) => ({ __col: name }),
        deleteField: () => del(),
        getDocs: async () => ({
          docs: questions.map((item) => ({ id: item.id, data: () => item })),
        }),
        query: (col: { __col: string }) => col,
        where: () => ({}),
        orderBy: () => ({}),
        increment: (n: number) => inc(n),
        serverTimestamp: () => SERVER_TS,
      };
    }
    if (request === '@/lib/firebase') {
      return {
        db: {},
        getDoc: async (colName: string, id: string) =>
          colName === 'foes' && id === foe.id ? foe : null,
        getDocServer: async () => JSON.parse(JSON.stringify(doc)),
        callApi: async (name: string, payload: LookupStoryRequest) => {
          callApiLog.push(payload);
          return opts.callApiImpl(name, payload);
        },
        updateCharacterIfRunMatches: async (
          _uid: string,
          _expectedRunId: string | null,
          cb: (cur: Record<string, unknown>) => { data: Record<string, unknown>; result?: unknown } | null
        ) => {
          const snapshot = JSON.parse(JSON.stringify(doc)) as Record<string, unknown>;
          const out = cb(snapshot);
          if (!out) return { applied: false, result: undefined };
          if ('activeBattleLock' in out.data && out.data.activeBattleLock !== DELETE_FIELD) {
            const prevLock = doc.activeBattleLock as { battleId?: string } | undefined;
            const nextLock = out.data.activeBattleLock as { battleId?: string } | undefined;
            if (nextLock?.battleId && nextLock.battleId !== prevLock?.battleId) {
              lockAcquireCount += 1;
            }
          }
          for (const [k, v] of Object.entries(out.data)) {
            applyFieldOp(doc, k, v);
          }
          return { applied: true, result: out.result };
        },
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  const hookPath = require.resolve('@/app/play/hooks/useBattle');
  delete require.cache[hookPath];
  const loaded = require('@/app/play/hooks/useBattle') as typeof import('@/app/play/hooks/useBattle');
  const invokeBattleHook = loaded.useBattle;
  modAny._load = origLoad;

  const foeIdKey = foe.id || 'foe-1';
  const render = () => {
    let passes = 0;
    do {
      shim.beginRender();
      lastApi = invokeBattleHook({
        user: user as never,
        character: characterState,
        encounters: [encounter],
        gameItems,
        foes: { [foeIdKey]: foe },
        setCharacter,
      });
      shim.flushEffects();
      passes += 1;
    } while (shim.didChange() && passes < 12);
    return lastApi;
  };

  render();

  const settle = async () => {
    await flushMicrotasks(16);
    render();
    await flushMicrotasks(16);
    render();
    return lastApi;
  };

  const startAndEnterBattle = async () => {
    lastApi.handleStartEncounter(encounter);
    await settle();
    lastApi.handleStartBattle();
    render();
  };

  const winBattle = async () => {
    await lastApi.handleAnswer(0);
    render();
    await lastApi.nextQuestion();
    await settle();
  };

  const loseBattle = async () => {
    await lastApi.handleAnswer(1);
    render();
    await lastApi.nextQuestion();
    await settle();
  };

  return {
    get api() {
      return lastApi;
    },
    get doc() {
      return doc;
    },
    routerCalls,
    callApiLog,
    get lockAcquireCount() {
      return lockAcquireCount;
    },
    render,
    settle,
    startAndEnterBattle,
    winBattle,
    loseBattle,
    dispose() {
      shim.unmount();
      delete require.cache[hookPath];
    },
  };
}

async function runTests() {
  const origin: StoryOrigin = { uid: 'uid-1', runId: 'run-1' };
  const tests: Array<{ name: string; fn: () => Promise<void> | void }> = [];
  const test = (name: string, fn: () => Promise<void> | void) => tests.push({ name, fn });

  // 1. ON_VICTORY succeeds + ON_LEVEL_UP fails
  test('1. ON_VICTORY succeeds + ON_LEVEL_UP fails -> plays victory, pauses at fetch_error, retries ONLY ON_LEVEL_UP', async () => {
    const calls: LookupStoryRequest[] = [];
    let failLvl10 = true;

    const initialOutcome = await fetchPostBattleStoryEntries(
      { outcome: 'win', battleId: 'b1', encounterId: 'boss', oldLevel: 9, newLevel: 10, origin },
      async (req) => {
        calls.push(req);
        if (req.trigger === 'ON_VICTORY') {
          return makeStory('s_vic', { triggerType: 'ON_VICTORY', rewards: { gold: 50 } });
        }
        if (failLvl10) throw new Error('network error on lvl 10');
        return makeStory('s_lvl10', {
          triggerType: 'ON_LEVEL_UP',
          triggerCondition: '10',
          rewards: { gold: 25 },
        });
      }
    );

    assert.equal(initialOutcome.entries.length, 1);
    assert.equal(initialOutcome.entries[0].story.id, 's_vic');
    assert.equal(initialOutcome.failedQueries.length, 1);
    assert.equal(initialOutcome.failedQueries[0].trigger, 'ON_LEVEL_UP');
    assert.equal(initialOutcome.failedQueries[0].triggerCondition, '10');

    // Player clicks Return -> plays ON_VICTORY first (order 0 < failed order 1)
    let snap = createInitialPostBattleStorySnapshot();
    snap = { ...snap, pendingNavigation: 'map', status: 'fetching', origin };
    let dec = applyPostBattleFetchResult(snap, initialOutcome);
    assert.equal(dec.snapshot.status, 'playing');
    assert.equal(dec.snapshot.queue.active?.story.id, 's_vic');
    assert.equal(dec.snapshot.failedQueries.length, 1);

    // Complete ON_VICTORY -> MUST pause at fetch_error instead of navigating to map
    dec = applyPostBattleStoryAdvance(dec.snapshot, origin);
    assert.equal(dec.action, 'none');
    assert.equal(dec.snapshot.status, 'fetch_error');
    assert.equal(dec.snapshot.errorMessage, STORY_FETCH_ERROR_MSG);
    assert.equal(dec.snapshot.pendingNavigation, 'map');

    // Retry ONLY failed queries
    calls.length = 0;
    failLvl10 = false;
    const retryOutcome = await fetchPostBattleStoryEntries(
      { outcome: 'win', battleId: 'b1', encounterId: 'boss', oldLevel: 9, newLevel: 10, origin },
      async (req) => {
        calls.push(req);
        return makeStory('s_lvl10', {
          triggerType: 'ON_LEVEL_UP',
          triggerCondition: '10',
          rewards: { gold: 25 },
        });
      },
      () => true,
      dec.snapshot.seenStoryIds,
      dec.snapshot.failedQueries
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].trigger, 'ON_LEVEL_UP');
    assert.equal(calls[0].triggerCondition, '10');

    dec = applyPostBattleFetchResult(dec.snapshot, retryOutcome, {
      retriedQueryKeys: dec.snapshot.failedQueries.map((q) => q.key),
    });
    assert.equal(dec.snapshot.status, 'playing');
    assert.equal(dec.snapshot.queue.active?.story.id, 's_lvl10');
    assert.equal(dec.snapshot.failedQueries.length, 0);

    // Complete ON_LEVEL_UP -> navigates to map once
    dec = applyPostBattleStoryAdvance(dec.snapshot, origin);
    assert.equal(dec.action, 'navigate_map');
    assert.equal(dec.snapshot.status, 'idle');
  });

  // 2. ON_VICTORY fails + ON_LEVEL_UP succeeds (Retry preserves order; Continue preserves ON_LEVEL_UP)
  test('2. ON_VICTORY fails + ON_LEVEL_UP succeeds -> preserves ON_LEVEL_UP, retries ONLY ON_VICTORY in order', async () => {
    const outcome = await fetchPostBattleStoryEntries(
      { outcome: 'win', battleId: 'b2', encounterId: 'boss', oldLevel: 9, newLevel: 10, origin },
      async (req) => {
        if (req.trigger === 'ON_VICTORY') throw new Error('vic failed');
        return makeStory('s_lvl10', { triggerType: 'ON_LEVEL_UP', triggerCondition: '10' });
      }
    );

    const startSnap = {
      ...createInitialPostBattleStorySnapshot(),
      status: 'fetching' as const,
      pendingNavigation: 'map' as const,
      origin,
    };
    const paused = applyPostBattleFetchResult(startSnap, outcome);
    assert.equal(paused.snapshot.status, 'fetch_error');
    assert.equal(paused.snapshot.queue.active?.story.id, 's_lvl10');
    assert.equal(paused.snapshot.failedQueries[0].trigger, 'ON_VICTORY');

    // Branch A: Voluntary Continue STILL plays preserved ON_LEVEL_UP then navigates to map
    const cont = applyPostBattleContinueWithoutFailedQueries(paused.snapshot);
    assert.equal(cont.snapshot.status, 'playing');
    assert.equal(cont.snapshot.queue.active?.story.id, 's_lvl10');
    assert.equal(cont.snapshot.failedQueries.length, 0);
    const afterCont = applyPostBattleStoryAdvance(cont.snapshot, origin);
    assert.equal(afterCont.action, 'navigate_map');

    // Branch B: Retry ONLY ON_VICTORY -> plays ON_VICTORY FIRST, then ON_LEVEL_UP
    const retryCalls: LookupStoryRequest[] = [];
    const retryOutcome = await fetchPostBattleStoryEntries(
      { outcome: 'win', battleId: 'b2', encounterId: 'boss', oldLevel: 9, newLevel: 10, origin },
      async (req) => {
        retryCalls.push(req);
        return makeStory('s_vic', { triggerType: 'ON_VICTORY' });
      },
      () => true,
      paused.snapshot.seenStoryIds,
      paused.snapshot.failedQueries
    );
    assert.equal(retryCalls.length, 1);
    assert.equal(retryCalls[0].trigger, 'ON_VICTORY');

    let dec = applyPostBattleFetchResult(paused.snapshot, retryOutcome, {
      retriedQueryKeys: paused.snapshot.failedQueries.map((q) => q.key),
    });
    assert.equal(dec.snapshot.status, 'playing');
    assert.equal(dec.snapshot.queue.active?.story.id, 's_vic');
    assert.equal(dec.snapshot.queue.pending[0]?.story.id, 's_lvl10');

    dec = applyPostBattleStoryAdvance(dec.snapshot, origin);
    assert.equal(dec.snapshot.status, 'playing');
    assert.equal(dec.snapshot.queue.active?.story.id, 's_lvl10');

    dec = applyPostBattleStoryAdvance(dec.snapshot, origin);
    assert.equal(dec.action, 'navigate_map');
  });

  // 3. Multiple level-ups with middle lookup failing (9 OK, 10 fail, 11 OK)
  test('3. Multi level-up with middle failure (9 ok, 10 fail, 11 ok) plays 9 -> pauses -> retries 10 -> plays 10 -> 11', async () => {
    const outcome = await fetchPostBattleStoryEntries(
      { outcome: 'win', battleId: 'b3', encounterId: 'boss', oldLevel: 8, newLevel: 11, origin },
      async (req) => {
        if (req.trigger === 'ON_VICTORY') return null;
        if (req.triggerCondition === '10') throw new Error('timeout on 10');
        return makeStory(`s_lvl${req.triggerCondition}`, {
          triggerType: 'ON_LEVEL_UP',
          triggerCondition: req.triggerCondition,
        });
      }
    );

    const startSnap = {
      ...createInitialPostBattleStorySnapshot(),
      status: 'fetching' as const,
      pendingNavigation: 'map' as const,
      origin,
    };
    let dec = applyPostBattleFetchResult(startSnap, outcome);
    assert.equal(dec.snapshot.status, 'playing');
    assert.equal(dec.snapshot.queue.active?.story.id, 's_lvl9');
    assert.equal(dec.snapshot.failedQueries[0].triggerCondition, '10');

    // Finish lvl 9 -> pauses before lvl 11 because failed lvl 10 precedes lvl 11
    dec = applyPostBattleStoryAdvance(dec.snapshot, origin);
    assert.equal(dec.snapshot.status, 'fetch_error');
    assert.equal(dec.snapshot.queue.active?.story.id, 's_lvl11');
    assert.equal(dec.snapshot.failedQueries.length, 1);

    // Retry ONLY lvl 10
    const retryCalls: LookupStoryRequest[] = [];
    const retryOutcome = await fetchPostBattleStoryEntries(
      { outcome: 'win', battleId: 'b3', encounterId: 'boss', oldLevel: 8, newLevel: 11, origin },
      async (req) => {
        retryCalls.push(req);
        return makeStory('s_lvl10', { triggerType: 'ON_LEVEL_UP', triggerCondition: '10' });
      },
      () => true,
      dec.snapshot.seenStoryIds,
      dec.snapshot.failedQueries
    );
    assert.equal(retryCalls.length, 1);
    assert.equal(retryCalls[0].triggerCondition, '10');

    dec = applyPostBattleFetchResult(dec.snapshot, retryOutcome, {
      retriedQueryKeys: dec.snapshot.failedQueries.map((q) => q.key),
    });
    assert.equal(dec.snapshot.status, 'playing');
    assert.equal(dec.snapshot.queue.active?.story.id, 's_lvl10');
    assert.equal(dec.snapshot.queue.pending[0]?.story.id, 's_lvl11');

    dec = applyPostBattleStoryAdvance(dec.snapshot, origin);
    assert.equal(dec.snapshot.queue.active?.story.id, 's_lvl11');
    dec = applyPostBattleStoryAdvance(dec.snapshot, origin);
    assert.equal(dec.action, 'navigate_map');
  });

  // 4. Recovery never repeats already played stories or double-pays narrative rewards
  test('4. Recovery after partial failure never repeats stories or double-pays rewards', async () => {
    const vicStory = makeStory('s_vic_reward', {
      triggerType: 'ON_VICTORY',
      rewards: { gold: 40 },
    });
    const lvlStory = makeStory('s_lvl_reward', {
      triggerType: 'ON_LEVEL_UP',
      triggerCondition: '10',
      rewards: { gold: 60 },
    });

    const outcome = await fetchPostBattleStoryEntries(
      { outcome: 'win', battleId: 'b4', encounterId: 'boss', oldLevel: 9, newLevel: 10, origin },
      async (req) => {
        if (req.trigger === 'ON_VICTORY') return vicStory;
        throw new Error('lvl error');
      }
    );

    const charDoc: Record<string, unknown> = makeCharacter({ gold: 0 }) as unknown as Record<string, unknown>;
    const runTx = (story: StoryEvent) => {
      const built = buildStoryCompletionTransaction(charDoc, {
        story,
        gameItems: {},
        buildArrayUnion: (...vals: string[]) => union(...vals),
        buildIncrement: (n: number) => inc(n),
      });
      for (const [k, v] of Object.entries(built.data)) applyFieldOp(charDoc, k, v);
    };

    let dec = applyPostBattleFetchResult(
      { ...createInitialPostBattleStorySnapshot(), status: 'fetching', pendingNavigation: 'map', origin },
      outcome
    );
    // Complete victory story (grants +40)
    runTx(dec.snapshot.queue.active!.story);
    dec = applyPostBattleStoryAdvance(dec.snapshot, origin);
    assert.equal(charDoc.gold, 40);
    assert.equal(dec.snapshot.status, 'fetch_error');

    // Retry ONLY failed query; even if backend somehow returned vicStory again, seenStoryIds blocks it
    const dupRetry = await fetchPostBattleStoryEntries(
      { outcome: 'win', battleId: 'b4', encounterId: 'boss', oldLevel: 9, newLevel: 10, origin },
      async () => lvlStory,
      () => true,
      dec.snapshot.seenStoryIds,
      dec.snapshot.failedQueries
    );
    dec = applyPostBattleFetchResult(dec.snapshot, dupRetry, {
      retriedQueryKeys: dec.snapshot.failedQueries.map((q) => q.key),
    });
    runTx(dec.snapshot.queue.active!.story);
    // Re-running vicStory transaction cannot double pay
    runTx(vicStory);
    assert.equal(charDoc.gold, 100);
  });

  // 5. Real useBattle integration: Fight Again while lookup pending
  test('5. REAL useBattle: Fight Again while lookup pending sets Checking story..., plays story, restarts battle once', async () => {
    const victoryDeferred = createDeferred<StoryEvent | null>();
    let lookupCount = 0;
    const h = createRealUseBattleHarness({
      callApiImpl: async (_name, req) => {
        lookupCount += 1;
        if (req.trigger === 'ON_VICTORY') return victoryDeferred.promise;
        return null;
      },
    });
    try {
      await h.startAndEnterBattle();
      assert.equal(h.lockAcquireCount, 1);

      await h.winBattle();
      assert.equal(h.api.mode, 'win');
      // Button MUST be enabled while fetching (no pendingNavigation yet, no mandatory progression block)
      assert.equal(h.api.fightAgainBlocked, false);
      assert.equal(h.api.isPostBattleNavigationLocked, false);
      assert.equal(h.api.isCheckingPostBattleStory, false);

      // Player clicks Fight Again while lookup is still in flight
      h.api.handleFightAgain();
      h.render();
      assert.equal(h.api.isCheckingPostBattleStory, true);
      assert.equal(h.api.isPostBattleNavigationLocked, true);
      assert.equal(h.lockAcquireCount, 1, 'must not start Battle B before story lookup resolves');

      // Duplicate second click is ignored
      h.api.handleFightAgain();
      h.api.handleReturnToMap();
      h.render();
      assert.equal(h.lockAcquireCount, 1);

      // Lookup resolves with ON_VICTORY story -> auto-plays StoryPlayer without second click
      victoryDeferred.resolve(makeStory('win_story_fa', { triggerType: 'ON_VICTORY' }));
      await h.settle();
      assert.equal(h.api.isCheckingPostBattleStory, false);
      assert.equal(h.api.activePostBattleStory?.story.id, 'win_story_fa');
      assert.equal(h.lockAcquireCount, 1);

      // Completing story automatically starts Battle B EXACTLY ONCE
      await h.api.handleCompletePostBattleStory();
      await h.settle();
      assert.equal(h.api.mode, 'intro');
      assert.equal(h.lockAcquireCount, 2);
      assert.equal(h.routerCalls.length, 0, 'must NOT navigate to map when Fight Again was requested');
      assert.equal(lookupCount, 1);
    } finally {
      h.dispose();
    }
  });

  // 6. Real useBattle integration: Fight Again when story is already READY
  test('6. REAL useBattle: Fight Again with story READY plays story then restarts battle once', async () => {
    const h = createRealUseBattleHarness({
      callApiImpl: async (_name, req) =>
        req.trigger === 'ON_VICTORY' ? makeStory('ready_win_story') : null,
    });
    try {
      await h.startAndEnterBattle();
      await h.winBattle();

      assert.equal(h.api.mode, 'win');
      assert.equal(h.api.fightAgainBlocked, false);
      assert.equal(h.api.isPostBattleNavigationLocked, false);
      assert.equal(h.api.activePostBattleStory, null);

      h.api.handleFightAgain();
      h.render();
      const pendingActive = (h.api as { activePostBattleStory: { story: StoryEvent } | null }).activePostBattleStory;
      assert.ok(pendingActive);
      assert.equal(pendingActive.story.id, 'ready_win_story');
      assert.equal(h.api.isPostBattleNavigationLocked, true);
      assert.equal(h.lockAcquireCount, 1);

      await h.api.handleCompletePostBattleStory();
      await h.settle();
      assert.equal(h.api.mode, 'intro');
      assert.equal(h.lockAcquireCount, 2);
    } finally {
      h.dispose();
    }
  });

  // 7. Real useBattle integration: Try Again on defeat with ON_DEFEAT story
  test('7. REAL useBattle: Try Again on defeat plays ON_DEFEAT then restarts encounter once', async () => {
    const h = createRealUseBattleHarness({
      initialCharacter: makeCharacter({ hp: 10 }),
      foe: makeFoe({ maxHp: 50, attackDamage: 20 }),
      callApiImpl: async (_name, req) =>
        req.trigger === 'ON_DEFEAT'
          ? makeStory('defeat_story', { triggerType: 'ON_DEFEAT' })
          : null,
    });
    try {
      await h.startAndEnterBattle();
      await h.loseBattle();

      assert.equal(h.api.mode, 'lose');
      assert.equal(h.api.isPostBattleNavigationLocked, false);

      h.api.handleFightAgain(); // Try Again button calls handleFightAgain
      h.render();
      assert.equal(h.api.activePostBattleStory?.story.id, 'defeat_story');
      assert.equal(h.lockAcquireCount, 1);

      await h.api.handleCompletePostBattleStory();
      await h.settle();
      assert.equal(h.api.mode, 'intro');
      assert.equal(h.lockAcquireCount, 2);
    } finally {
      h.dispose();
    }
  });

  // 8. Real useBattle integration: Fight Again blocked by legitimate mandatory progression
  test('8. REAL useBattle: Fight Again stays blocked for first victory with mandatory progression flag', async () => {
    const h = createRealUseBattleHarness({
      encounter: makeEncounter({ winRewardStoryFlag: 'unlock_tower' }),
      callApiImpl: async () => null,
    });
    try {
      await h.startAndEnterBattle();
      await h.winBattle();

      assert.equal(h.api.mode, 'win');
      assert.equal(h.api.fightAgainBlocked, true);

      h.api.handleFightAgain();
      await h.settle();
      assert.equal(h.api.mode, 'win');
      assert.equal(h.lockAcquireCount, 1, 'mandatory progression must block Fight Again');

      h.api.handleReturnToMap();
      assert.equal(h.routerCalls.length, 1);
    } finally {
      h.dispose();
    }
  });

  // 9. Real useBattle integration: Partial failure + Fight Again recovery preserves Fight Again intent
  test('9. REAL useBattle: ON_VICTORY ok + ON_LEVEL_UP fail with Fight Again retries ONLY ON_LEVEL_UP then starts Battle B once', async () => {
    let failLvl10 = true;
    const h = createRealUseBattleHarness({
      // calculateXpToNextLevel(9) === 212 -> strictly levels up 9 -> 10 on victory
      initialCharacter: makeCharacter({ level: 9, xp: 200 }),
      encounter: makeEncounter({ winRewardXp: 20 }),
      callApiImpl: async (_name, req) => {
        if (req.trigger === 'ON_VICTORY') {
          return makeStory('vic_ok', { triggerType: 'ON_VICTORY' });
        }
        if (req.trigger === 'ON_LEVEL_UP' && failLvl10) {
          throw new Error('network glitch on lvl 10');
        }
        return makeStory('lvl_10_ok', { triggerType: 'ON_LEVEL_UP', triggerCondition: '10' });
      },
    });
    try {
      await h.startAndEnterBattle();
      await h.winBattle();

      assert.equal(h.api.mode, 'win');
      assert.equal(h.api.fightAgainBlocked, false);
      assert.equal(h.api.isPostBattleNavigationLocked, false);

      // Click Fight Again -> plays ON_VICTORY first
      h.api.handleFightAgain();
      h.render();
      assert.equal(h.api.activePostBattleStory?.story.id, 'vic_ok');

      // Completing ON_VICTORY pauses at fetch_error (preserving fight_again intent!)
      await h.api.handleCompletePostBattleStory();
      await h.settle();
      assert.equal(h.api.isPostBattleStoryFetchError, true);
      assert.equal(h.lockAcquireCount, 1);

      // Clear log, fix network, click Retry Story Check -> retries ONLY ON_LEVEL_UP
      h.callApiLog.length = 0;
      failLvl10 = false;
      h.api.handleRetryPostBattleStoryFetch();
      await h.settle();
      assert.equal(h.callApiLog.length, 1);
      assert.equal(h.callApiLog[0].trigger, 'ON_LEVEL_UP');
      assert.equal(h.api.activePostBattleStory?.story.id, 'lvl_10_ok');

      // Complete ON_LEVEL_UP -> starts Battle B EXACTLY ONCE
      await h.api.handleCompletePostBattleStory();
      await h.settle();
      assert.equal(h.api.mode, 'intro');
      assert.equal(h.lockAcquireCount, 2);
      assert.equal(h.routerCalls.length, 0);
    } finally {
      h.dispose();
    }
  });

  // 10. Real useBattle integration: Chained ON_LEVEL_UP failure after narrative XP
  test('10. REAL useBattle: chained ON_LEVEL_UP failure after story XP surfaces in Retry recovery', async () => {
    let failChained = true;
    const h = createRealUseBattleHarness({
      initialCharacter: makeCharacter({ level: 9, xp: 0 }),
      encounter: makeEncounter({ winRewardXp: 0 }),
      callApiImpl: async (_name, req) => {
        if (req.trigger === 'ON_VICTORY') {
          return makeStory('vic_xp_story', {
            triggerType: 'ON_VICTORY',
            rewards: { xp: 220 },
          });
        }
        if (req.trigger === 'ON_LEVEL_UP' && failChained) {
          throw new Error('chained level lookup failed');
        }
        return makeStory('chained_lvl_story', {
          triggerType: 'ON_LEVEL_UP',
          triggerCondition: req.triggerCondition,
        });
      },
    });
    try {
      await h.startAndEnterBattle();
      await h.winBattle();
      h.api.handleReturnToMap();
      h.render();
      assert.equal(h.api.activePostBattleStory?.story.id, 'vic_xp_story');

      // Completing story grants XP -> levels up -> chained ON_LEVEL_UP fails -> fetch_error!
      await h.api.handleCompletePostBattleStory();
      await h.settle();
      assert.equal(h.api.isPostBattleStoryFetchError, true);
      assert.equal(h.routerCalls.length, 0);

      // Retry succeeds ONLY for chained ON_LEVEL_UP (never re-fetches ON_VICTORY)
      h.callApiLog.length = 0;
      failChained = false;
      h.api.handleRetryPostBattleStoryFetch();
      await h.settle();
      assert.ok(h.callApiLog.every((r) => r.trigger === 'ON_LEVEL_UP'));
      assert.equal(h.api.activePostBattleStory?.story.id, 'chained_lvl_story');
    } finally {
      h.dispose();
    }
  });

  // 11. PlayClient, VictoryScreen, and DefeatScreen real prop wiring verification
  test('11. PlayClient, VictoryScreen, and DefeatScreen wire isPostBattleNavigationLocked cleanly', () => {
    const playClient = readSource('src/app/play/PlayClient.tsx');
    assert.match(playClient, /fightAgainDisabled=\{battle\.fightAgainBlocked \|\| battle\.isPostBattleNavigationLocked\}/);
    assert.match(playClient, /returnDisabled=\{battle\.isPostBattleNavigationLocked\}/);
    assert.match(playClient, /tryAgainDisabled=\{battle\.isPostBattleNavigationLocked\}/);
    assert.doesNotMatch(playClient, /tryAgainDisabled=\{battle\.hasPendingOutcomeStory\}/);

    const victory = readSource('src/app/play/components/VictoryScreen.tsx');
    assert.match(victory, /disabled=\{returnDisabled \?\? Boolean\(pendingNotice\)\}/);
    assert.match(victory, /fightAgainDisabled && fightAgainDisabledReason/);

    const defeat = readSource('src/app/play/components/DefeatScreen.tsx');
    assert.match(defeat, /disabled=\{returnDisabled \?\? Boolean\(pendingNotice\)\}/);
    assert.match(defeat, /tryAgainDisabled && tryAgainDisabledReason/);

    // Pure helper truth table
    const fetchingSnap = { ...createInitialPostBattleStorySnapshot(), status: 'fetching' as const };
    const readySnap = { ...createInitialPostBattleStorySnapshot(), status: 'ready' as const };
    assert.equal(isPostBattleNavigationDisabled(fetchingSnap), false);
    assert.equal(isPostBattleNavigationDisabled(readySnap), false);
    assert.equal(isPostBattleFightAgainDisabled(fetchingSnap, false), false);
    assert.equal(isPostBattleFightAgainDisabled(fetchingSnap, true), true);
    assert.equal(
      isPostBattleNavigationDisabled(resolvePostBattleNavigationRequest(fetchingSnap, 'fight_again').snapshot),
      true
    );
  });

  // 12. Generic accidental Paste_* prompt detector check
  test('12. Generic Paste_* prompt detector flags synthetic prompt files and ignores normal assets', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mq-paste-check-'));
    try {
      fs.writeFileSync(path.join(tmpDir, 'Paste_Example_prompt'), 'FASE F9 — STRICT SCOPE');
      fs.writeFileSync(path.join(tmpDir, 'Paste_Note_normal'), 'Regular sprite metadata');
      fs.writeFileSync(path.join(tmpDir, 'hero_guide.md'), 'FASE F1 guide');

      const promptPattern =
        /\b(FASE F\d|CURRENT BASELINE|STRICT SCOPE|DO NOT MODIFY|OBJECTIVE AND DEVELOPMENT PHILOSOPHY|MathQuest — Dungeons and Papers)\b/i;
      const detected = fs.readdirSync(tmpDir).filter((name) => {
        if (!name.startsWith('Paste_')) return false;
        const sample = fs.readFileSync(path.join(tmpDir, name), 'utf8').slice(0, 4096);
        return promptPattern.test(sample);
      });
      assert.deepEqual(detected, ['Paste_Example_prompt']);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  let passed = 0;
  for (const t of tests) {
    await t.fn();
    passed += 1;
    console.log(`PASS: ${t.name}`);
  }
  console.log(`\n${passed}/${tests.length} F3-R1.2 tests passed.`);
}

void runTests().catch((err) => {
  console.error('F3-R1.2 test failure:', err);
  process.exit(1);
});
