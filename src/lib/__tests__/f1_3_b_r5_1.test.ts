import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import type {
  ActiveBattleLock,
  Character,
  EncounterDoc,
  FoeDoc,
  GameItem,
  InventoryItem,
  QuestionDoc,
} from '../../types/game';
import {
  BATTLE_ESCAPE_CONFIRMED_MSG,
  BATTLE_LOCK_LOST_MSG,
  BATTLE_LOCK_LOST_TITLE,
  BATTLE_LOCK_RENEW_INTERVAL_MS,
  BATTLE_LOCK_TTL_MS,
  BATTLE_VICTORY_SAVED_NO_DETAILS_MSG,
  BATTLE_RESULT_CHECKING_MSG,
  BATTLE_RESULT_UNCONFIRMED_MSG,
  BATTLE_RESULT_CHECK_AGAIN_LABEL,
  buildAcquireBattleLockTransaction,
  buildBattleResolutionTransaction,
  buildReleaseBattleLockTransaction,
  buildRenewBattleLockTransaction,
  checkBattleLockForExternalOp,
  evaluateBattleStatusSnapshot,
  extractGmGiftInstanceIds,
  isBattleIdentityCurrent,
  preserveConcurrentGmGifts,
} from '../battleLock';
import {
  createBattleResolutionGuard,
  retryPendingResolution,
  runTerminalEscapeResolution,
  runTerminalLossResolution,
  runTerminalWinResolution,
} from '../battleResolution';
import { updateCharacterIfRunMatchesCore } from '../characterRun';
import { buildBuyItemTransaction, buildSellItemTransaction } from '../shopTransactions';
import { classifyStoryLookupResponse } from '../progression';
import { generatePkmRewardCode } from '../pkm';

/* -------------------------------------------------------------------------- */
/*  Transactional In-Memory Firestore Simulator                               */
/* -------------------------------------------------------------------------- */

const DELETE_FIELD = Symbol('DELETE_FIELD');
const SERVER_TS = Symbol('SERVER_TS');
interface IncSentinel {
  __op: 'inc';
  value: number;
}
interface UnionSentinel {
  __op: 'union';
  values: unknown[];
}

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
  } else if (rawVal === SERVER_TS) {
    cursor[leaf] = clockMs;
  } else if (rawVal && typeof rawVal === 'object' && (rawVal as IncSentinel).__op === 'inc') {
    const prev = typeof cursor[leaf] === 'number' ? (cursor[leaf] as number) : 0;
    cursor[leaf] = prev + (rawVal as IncSentinel).value;
  } else if (rawVal && typeof rawVal === 'object' && (rawVal as UnionSentinel).__op === 'union') {
    const existing = Array.isArray(cursor[leaf]) ? [...(cursor[leaf] as unknown[])] : [];
    for (const item of (rawVal as UnionSentinel).values) {
      const serialized = JSON.stringify(item);
      if (!existing.some((e) => JSON.stringify(e) === serialized)) {
        existing.push(deepClone(item));
      }
    }
    cursor[leaf] = existing;
  } else {
    cursor[leaf] = resolveNestedSentinels(rawVal, clockMs);
  }
}

function resolveNestedSentinels(val: unknown, clockMs: number): unknown {
  if (val === SERVER_TS) return clockMs;
  if (val === DELETE_FIELD) return undefined;
  if (Array.isArray(val)) return val.map((v) => resolveNestedSentinels(v, clockMs));
  if (val && typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v === DELETE_FIELD) continue;
      out[k] = resolveNestedSentinels(v, clockMs);
    }
    return out;
  }
  return val;
}

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class SimDB {
  doc: Record<string, unknown>;
  version = 0;
  clockMs = 1_700_000_000_000;
  writes = 0;
  writeLog: Array<{ version: number; keys: string[]; docSnapshot: Record<string, unknown> }> = [];
  nextTxHook:
    | ((ctx: {
        attempt: number;
        keys: string[];
        isResolution: boolean;
        isRenew: boolean;
        isAcquire: boolean;
      }) => Promise<'proceed' | 'commit_then_throw' | 'throw_before_commit' | 'conflict_once'>)
    | null = null;
  onBeforeTxRead: ((keysHint: string[]) => void) | null = null;
  onBeforeCommit: ((data: Record<string, unknown>, version: number) => void) | null = null;
  nextServerReadError: Error | null = null;
  serverReadHook: (() => Promise<Record<string, unknown> | null>) | null = null;

  constructor(initial: Character) {
    this.doc = deepClone(initial) as unknown as Record<string, unknown>;
  }

  read(): Character {
    return deepClone(this.doc) as unknown as Character;
  }

  async getDocServer(): Promise<Character | null> {
    if (this.serverReadHook) {
      const res = await this.serverReadHook();
      return res ? (deepClone(res) as unknown as Character) : null;
    }
    if (this.nextServerReadError) {
      const err = this.nextServerReadError;
      this.nextServerReadError = null;
      throw err;
    }
    return this.read();
  }

  injectArrayUnionGift(gift: InventoryItem) {
    const inv = Array.isArray(this.doc.inventory) ? [...(this.doc.inventory as unknown[])] : [];
    const serialized = JSON.stringify(gift);
    if (!inv.some((e) => JSON.stringify(e) === serialized)) {
      inv.push(deepClone(gift));
    }
    this.doc.inventory = inv;
    this.version += 1;
  }

  async updateCharacterIfRunMatches<TResult = void>(
    _uid: string,
    expectedRunId: string | null,
    updatesOrUpdater:
      | Record<string, unknown>
      | ((currentData: Record<string, unknown>) => { data: Record<string, unknown>; result?: TResult } | null)
  ): Promise<{ applied: boolean; result?: TResult }> {
    const hook = this.nextTxHook;
    this.nextTxHook = null;

    let attempt = 0;
    const maxAttempts = 5;
    while (attempt < maxAttempts) {
      attempt += 1;
      const startVersion = this.version;
      let capturedKeys: string[] = [];
      let txResult: { applied: boolean; result?: TResult } = { applied: false };

      try {
        txResult = await updateCharacterIfRunMatchesCore<Record<string, unknown>, TResult>({
          charRef: {},
          expectedRunId,
          updates: updatesOrUpdater,
          runTransaction: async <T>(
            fn: (tx: {
              get: () => Promise<{ exists: () => boolean; data: () => Record<string, unknown> }>;
              update: (ref: unknown, data: Record<string, unknown>) => void;
            }) => Promise<T>
          ) => {
            let pendingUpdate: Record<string, unknown> | null = null;
            const result = await fn({
              get: async () => {
                if (this.onBeforeTxRead) this.onBeforeTxRead(capturedKeys);
                return {
                  exists: () => true,
                  data: () => deepClone(this.doc),
                };
              },
              update: (_ref, data) => {
                pendingUpdate = data;
                capturedKeys = Object.keys(data);
              },
            });

            if (pendingUpdate) {
              const isResolution = capturedKeys.includes('lastResolvedBattle');
              const isRenew = capturedKeys.includes('activeBattleLock.renewedAt');
              const isAcquire =
                capturedKeys.includes('activeBattleLock') && !isResolution;

              let action: 'proceed' | 'commit_then_throw' | 'throw_before_commit' | 'conflict_once' =
                'proceed';
              if (hook) {
                action = await hook({
                  attempt,
                  keys: capturedKeys,
                  isResolution,
                  isRenew,
                  isAcquire,
                });
              }

              if (action === 'throw_before_commit') {
                throw new Error('Simulated pre-commit network error');
              }
              if (action === 'conflict_once') {
                // Caller hook is expected to have mutated this.doc concurrently.
                throw { __retryTx: true };
              }
              if (this.version !== startVersion && attempt < maxAttempts) {
                // Optimistic concurrency retry
                throw { __retryTx: true };
              }

              const nextDoc = deepClone(this.doc);
              for (const [k, v] of Object.entries(pendingUpdate)) {
                applyFieldOp(nextDoc, k, v, this.clockMs);
              }
              if (this.onBeforeCommit) this.onBeforeCommit(nextDoc, this.version + 1);
              this.doc = nextDoc;
              this.version += 1;
              this.writes += 1;
              this.writeLog.push({
                version: this.version,
                keys: [...capturedKeys],
                docSnapshot: deepClone(this.doc),
              });

              if (action === 'commit_then_throw') {
                throw new Error('Simulated lost response after commit');
              }
            }

            return result;
          },
        });
        return txResult;
      } catch (err) {
        if (err && typeof err === 'object' && (err as { __retryTx?: boolean }).__retryTx) {
          continue;
        }
        throw err;
      }
    }
    throw new Error('Transaction exceeded max retry attempts');
  }
}

/* -------------------------------------------------------------------------- */
/*  Real `useBattle.ts` Node Harness (zero external dependencies)             */
/* -------------------------------------------------------------------------- */

interface TimerEntry {
  id: number;
  fn: () => void;
  delay: number;
  repeat: boolean;
  nextAt: number;
  cleared: boolean;
}

class FakeClock {
  now = 1_700_000_000_000;
  private nextId = 1;
  timers: TimerEntry[] = [];
  private origSetTimeout = globalThis.setTimeout;
  private origClearTimeout = globalThis.clearTimeout;
  private origSetInterval = globalThis.setInterval;
  private origClearInterval = globalThis.clearInterval;
  private origDateNow = Date.now;

  install() {
    Date.now = () => this.now;
    globalThis.setTimeout = ((fn: () => void, delay = 0) => {
      const id = this.nextId++;
      this.timers.push({ id, fn, delay, repeat: false, nextAt: this.now + delay, cleared: false });
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id: unknown) => {
      const t = this.timers.find((x) => x.id === id);
      if (t) t.cleared = true;
    }) as typeof clearTimeout;
    globalThis.setInterval = ((fn: () => void, delay = 0) => {
      const id = this.nextId++;
      this.timers.push({ id, fn, delay, repeat: true, nextAt: this.now + delay, cleared: false });
      return id as unknown as ReturnType<typeof setInterval>;
    }) as typeof setInterval;
    globalThis.clearInterval = ((id: unknown) => {
      const t = this.timers.find((x) => x.id === id);
      if (t) t.cleared = true;
    }) as typeof clearInterval;
  }

  uninstall() {
    Date.now = this.origDateNow;
    globalThis.setTimeout = this.origSetTimeout;
    globalThis.clearTimeout = this.origClearTimeout;
    globalThis.setInterval = this.origSetInterval;
    globalThis.clearInterval = this.origClearInterval;
  }

  activeIntervalCount(): number {
    return this.timers.filter((t) => t.repeat && !t.cleared).length;
  }

  activeTimeoutCount(): number {
    return this.timers.filter((t) => !t.repeat && !t.cleared).length;
  }

  advance(ms: number) {
    const target = this.now + ms;
    let safety = 0;
    while (safety++ < 500) {
      const due = this.timers
        .filter((t) => !t.cleared && t.nextAt <= target)
        .sort((a, b) => a.nextAt - b.nextAt)[0];
      if (!due) break;
      this.now = due.nextAt;
      if (due.repeat) {
        due.nextAt = this.now + Math.max(1, due.delay);
      } else {
        due.cleared = true;
      }
      due.fn();
    }
    this.now = target;
  }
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
  let states: unknown[] = [];
  let refs: Array<{ current: unknown }> = [];
  let memos: Array<{ deps: unknown[] | undefined; val: unknown }> = [];
  let effects: EffectSlot[] = [];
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
    useRef<T>(initial: T) {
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
    didChange() {
      return needsRender;
    },
    flushEffects() {
      for (const eff of effects) {
        if (eff.dirty) {
          eff.dirty = false;
          if (typeof eff.cleanup === 'function') eff.cleanup();
          eff.cleanup = eff.cb();
        }
      }
    },
    unmount() {
      for (const eff of effects) {
        if (typeof eff.cleanup === 'function') eff.cleanup();
        eff.cleanup = undefined;
      }
    },
    reset() {
      states = [];
      refs = [];
      memos = [];
      effects = [];
    },
  };
}

interface UseBattleApi {
  mode: string;
  isLoading: boolean;
  msg: string;
  character: Character | null;
  currentQuestion: QuestionDoc | null;
  questionQueue: QuestionDoc[];
  currentQIndex: number;
  playerHp: number;
  foeHp: number;
  timeLeft: number;
  isPaused: boolean;
  isEscaping: boolean;
  isQuestionResolved: boolean;
  isResolvingBattle: boolean;
  resolvingOutcome: string | null;
  pendingSaveOutcome: 'win' | 'loss' | null;
  isRetryingSave: boolean;
  saveRetryFailed: boolean;
  xpReward: number;
  goldReward: number;
  lootDrops: string[];
  skillGains: Record<string, number> | null;
  earnedPkmReward: { code: string; activityId: string; activityName: string } | null;
  levelUpPkmRewards: Array<{ code: string; activityId: string; activityName: string }>;
  fightAgainBlocked: boolean;
  victoryWithoutDetails: boolean;
  isCheckingBattleResult: boolean;
  battleResultCheckFailed: boolean;
  battleInventory: InventoryItem[];
  availableInventory: InventoryItem[];
  activeEscapeConfirm: { sessionId: number; questionInstanceId: number; confirmId?: number; battleId?: string } | null;
  specialFightActive: boolean;
  isPhase2: boolean;
  handleStartEncounter: (e: EncounterDoc) => void;
  handleStartBattle: () => void;
  handleAnswer: (choiceIndex: number, expectedInstanceId?: number) => Promise<void>;
  nextQuestion: () => Promise<void>;
  executeEscape: (confirmContext?: { sessionId: number; questionInstanceId: number; confirmId?: number; battleId?: string } | null) => Promise<void>;
  setShowEscapeConfirm: (show: boolean) => void;
  handleRetryPendingSave: () => Promise<void>;
  handleRetryCharacterSync: () => Promise<void>;
  handleCheckBattleResult: () => void;
  handleFightAgain: () => void;
  handleSpecialFightComplete: (result: { success: boolean; message?: string }) => Promise<void>;
  usePotion: (item: InventoryItem) => void;
}

interface HarnessOptions {
  initialCharacter: Character;
  encounter?: EncounterDoc;
  foe?: FoeDoc;
  questions?: QuestionDoc[];
  gameItems?: Record<string, GameItem>;
  groupQuestionsHook?: (groupId: string) => Promise<QuestionDoc[]>;
  searchParamsMap?: Record<string, string>;
}

const origModuleLoad = (Module as unknown as { _load: (...args: unknown[]) => unknown })._load;

function makeCharacter(overrides: Partial<Character> = {}): Character {
  return {
    ownerUid: 'uid-1',
    name: 'Hero',
    hp: 100,
    maxHp: 100,
    level: 1,
    xp: 0,
    gold: 99,
    unspentPoints: 0,
    stats: { a: 0, b: 0, c: 10, d: 10 },
    skills: {
      algebra: 0,
      functions: 0,
      geometry: 0,
      probabilityAndStatistics: 0,
      calculus: 0,
    },
    inventory: [],
    equipment: { mainHand: null, offHand: null, armor: null, head: null },
    encounterWins: {},
    storyFlags: [],
    completedStoryEvents: [],
    pendingProgressionFlags: [],
    unlockedContinents: ['c1'],
    runId: 'run-1',
    ...overrides,
  };
}

function makeFoe(overrides: Partial<FoeDoc> = {}): FoeDoc {
  return {
    id: 'foe-1',
    name: 'Slime',
    maxHp: 5,
    attackDamage: 10,
    spriteUrl: '',
    ...overrides,
  } as FoeDoc;
}

function makeEncounter(overrides: Partial<EncounterDoc> = {}): EncounterDoc {
  return {
    id: 'enc-1',
    name: 'Slime Fight',
    foeId: 'foe-1',
    questionTag: 'algebra',
    questionTags: ['algebra'],
    winRewardXp: 12,
    winRewardGold: 12,
    winRewardSkills: { algebra: 1 },
    winRewardItems: [],
    locationId: 'loc-1',
    ...overrides,
  } as EncounterDoc;
}

function makeQuestions(count = 3, overrides: Partial<QuestionDoc> = {}): QuestionDoc[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `q-${idx + 1}`,
    text: `Q${idx + 1}`,
    options: ['Right', 'Wrong'],
    correctIndex: 0,
    timeLimit: 30,
    tags: ['algebra'],
    ...overrides,
  })) as QuestionDoc[];
}

function makeGameItems(): Record<string, GameItem> {
  return {
    potion_small: {
      id: 'potion_small',
      name: 'Small Potion',
      description: 'Restores 30 HP',
      type: 'potion',
      price: 10,
      stats: { heal: { flat: 30 } },
    },
    sword_iron: {
      id: 'sword_iron',
      name: 'Iron Sword',
      description: 'Basic sword',
      type: 'weapon',
      price: 40,
      maxDurability: 5,
      stats: { c: 2 },
    },
    shield_wood: {
      id: 'shield_wood',
      name: 'Wood Shield',
      description: 'Basic shield',
      type: 'armor',
      price: 30,
      stats: { d: 1 },
    },
    gift_gold_bounty: {
      id: 'gift_gold_bounty',
      name: 'GM Gold Bounty',
      description: 'GM reward pouch',
      type: 'misc',
      price: 0,
    },
    gift_gm_note: {
      id: 'gift_gm_note',
      name: 'GM Note',
      description: 'Message from the GM',
      type: 'misc',
      price: 0,
    },
    gem_reward: {
      id: 'gem_reward',
      name: 'Ruby Gem',
      description: 'Shiny gem',
      type: 'misc',
      price: 50,
    },
  };
}

function makeGift(
  type: 'gift_gold_bounty' | 'gift_gm_note',
  instanceId: string,
  extra: Record<string, unknown> = {}
): InventoryItem {
  return {
    itemId: type,
    instanceId,
    obtainedAt: 1_700_000_001_234,
    customData:
      type === 'gift_gold_bounty'
        ? { goldAmount: 100, reason: 'Great report!', title: 'GM Thanks', ...extra }
        : { reason: 'Keep going!', title: 'Note from GM', ...extra },
  } as InventoryItem;
}

async function flushMicrotasks(turns = 8) {
  for (let i = 0; i < turns; i++) {
    await new Promise<void>((res) => queueMicrotask(res));
  }
}

function createBattleHarness(opts: HarnessOptions) {
  const clock = new FakeClock();
  clock.install();
  const db = new SimDB(opts.initialCharacter);
  db.clockMs = clock.now;
  const routerCalls: string[] = [];
  const shim = createReactShim();
  const encounter = opts.encounter ?? makeEncounter();
  const foe = opts.foe ?? makeFoe();
  const questions = opts.questions ?? makeQuestions(3);
  const gameItems = opts.gameItems ?? makeGameItems();
  const searchParamsMap = opts.searchParamsMap ?? {};
  const user = { uid: opts.initialCharacter.ownerUid || 'uid-1' };

  let characterState: Character | null = db.read();
  let lastApi!: UseBattleApi;

  const setCharacter: React.Dispatch<React.SetStateAction<Character | null>> = (next) => {
    characterState = typeof next === 'function' ? (next as (p: Character | null) => Character | null)(characterState) : next;
  };

  let origConsoleError = console.error;
  console.error = () => {};

  (Module as unknown as { _load: (request: string, parent: unknown, isMain: boolean) => unknown })._load = function (
    request: string,
    parent: unknown,
    isMain: boolean
  ) {
    if (request === 'react') return shim.react;
    if (request === 'next/navigation') {
      return {
        useRouter: () => ({
          push: (url: string) => routerCalls.push(url),
        }),
        useSearchParams: () => ({
          get: (k: string) => searchParamsMap[k] ?? null,
        }),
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
        getDocs: async (q: { __col?: string; groupId?: string }) => {
          if (q && q.groupId && opts.groupQuestionsHook) {
            const groupQs = await opts.groupQuestionsHook(q.groupId);
            return { docs: groupQs.map((item) => ({ id: item.id, data: () => item })) };
          }
          return { docs: questions.map((item) => ({ id: item.id, data: () => item })) };
        },
        query: (col: { __col: string }, ...constraints: Array<{ field?: string; val?: unknown }>) => {
          const groupConstraint = constraints.find((c) => c && c.field === 'groupId');
          return { ...col, groupId: groupConstraint?.val };
        },
        where: (field: string, _op: string, val: unknown) => ({ field, val }),
        orderBy: () => ({}),
        increment: (n: number) => inc(n),
        serverTimestamp: () => SERVER_TS,
      };
    }
    if (request === '@/lib/firebase') {
      return {
        db: {},
        getDoc: async (colName: string, id: string) => {
          if (colName === 'foes' && id === foe.id) return foe;
          return null;
        },
        getDocServer: async () => db.getDocServer(),
        callApi: async () => null,
        updateCharacterIfRunMatches: (
          uid: string,
          expectedRunId: string | null,
          updates:
            | Record<string, unknown>
            | ((currentData: Record<string, unknown>) => { data: Record<string, unknown>; result?: unknown } | null)
        ) => {
          db.clockMs = clock.now;
          return db.updateCharacterIfRunMatches(uid, expectedRunId, updates);
        },
      };
    }
    return origModuleLoad.call(this, request, parent, isMain);
  };

  // Require fresh copy of useBattle so every harness gets isolated hook instance
  const hookPath = require.resolve('../../app/play/hooks/useBattle.ts');
  delete require.cache[hookPath];
  const { useBattle: invokeBattleHook } = require(hookPath) as {
    useBattle: (props: {
      user: { uid: string };
      character: Character | null;
      encounters: EncounterDoc[];
      gameItems: Record<string, GameItem>;
      foes: Record<string, FoeDoc>;
      setCharacter: React.Dispatch<React.SetStateAction<Character | null>>;
    }) => UseBattleApi;
  };

  const render = () => {
    let passes = 0;
    do {
      passes += 1;
      shim.beginRender();
      lastApi = invokeBattleHook({
        user,
        character: characterState,
        encounters: [encounter],
        gameItems,
        foes: { [foe.id!]: foe },
        setCharacter,
      });
      shim.flushEffects();
    } while (shim.didChange() && passes < 10);
    return lastApi;
  };

  render();

  const settle = async () => {
    await flushMicrotasks(12);
    render();
    await flushMicrotasks(12);
    render();
    return lastApi;
  };

  const startAndEnterBattle = async (enc: EncounterDoc = encounter) => {
    lastApi.handleStartEncounter(enc);
    await settle();
    lastApi.handleStartBattle();
    render();
    return lastApi;
  };

  const defeatFoeReadyForWin = async () => {
    await lastApi.handleAnswer(0);
    render();
    assert.equal(lastApi.foeHp, 0, 'expected foe to be defeated on first right answer');
    return lastApi;
  };

  const dispose = () => {
    shim.unmount();
    clock.uninstall();
    console.error = origConsoleError;
    (Module as unknown as { _load: (...args: unknown[]) => unknown })._load = origModuleLoad;
  };

  return {
    db,
    clock,
    routerCalls,
    get api() {
      return lastApi;
    },
    get character() {
      return characterState;
    },
    setCharacterExternal(next: Character) {
      characterState = deepClone(next);
      render();
    },
    render,
    settle,
    startAndEnterBattle,
    defeatFoeReadyForWin,
    dispose,
  };
}

/* -------------------------------------------------------------------------- */
/*  Test Runner                                                               */
/* -------------------------------------------------------------------------- */

const results: Array<{ id: string; group: string; desc: string; ok: boolean; detail?: string }> = [];

async function test(id: string, group: string, desc: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    results.push({ id, group, desc, ok: true });
    console.log(`PASS ${id}: ${desc}`);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    results.push({ id, group, desc, ok: false, detail });
    console.error(`FAIL ${id}: ${desc} -> ${detail}`);
  }
}

async function run() {
  /* ======================================================================== */
  /*  GRUPO A — ACCIONES OBSOLETAS (A01–A16)                                  */
  /* ======================================================================== */

  await test('A01', 'A', 'Stale win callback from Battle A cannot resolve Battle B after Fight Again', async () => {
    const h = createBattleHarness({ initialCharacter: makeCharacter() });
    try {
      await h.startAndEnterBattle();
      await h.defeatFoeReadyForWin();
      const staleNextA = h.api.nextQuestion;
      await staleNextA();
      await h.settle();
      assert.equal(h.api.mode, 'win');
      assert.equal(h.db.read().gold, 111);
      assert.equal(h.db.read().encounterWins?.['enc-1'], 1);

      // Start Battle B via Fight Again
      h.api.handleFightAgain();
      await h.settle();
      h.api.handleStartBattle();
      h.render();
      const battleBLock = h.db.read().activeBattleLock as ActiveBattleLock;
      assert.ok(battleBLock?.battleId);
      assert.equal(h.api.mode, 'battle');
      const writesBefore = h.db.writes;

      // Replay stale Battle A win callback against Battle B
      await staleNextA();
      await h.settle();

      assert.equal(h.db.writes, writesBefore, 'stale win must not write to Firestore');
      assert.equal(h.db.read().gold, 111, 'Battle B must not grant Battle A gold');
      assert.equal(h.db.read().encounterWins?.['enc-1'], 1);
      assert.equal((h.db.read().activeBattleLock as ActiveBattleLock)?.battleId, battleBLock.battleId);
      assert.equal(h.api.mode, 'battle');
    } finally {
      h.dispose();
    }
  });

  await test('A02', 'A', 'Stale loss callback from Battle A cannot resolve Battle B', async () => {
    const h = createBattleHarness({
      initialCharacter: makeCharacter({ hp: 10 }),
      foe: makeFoe({ maxHp: 50, attackDamage: 20 }),
    });
    try {
      await h.startAndEnterBattle();
      await h.api.handleAnswer(1);
      h.render();
      assert.equal(h.api.playerHp, 0);
      const staleLossA = h.api.nextQuestion;
      await staleLossA();
      await h.settle();
      assert.equal(h.api.mode, 'lose');
      const goldAfterLossA = h.db.read().gold;

      // Start Battle B
      h.db.doc.hp = 100;
      h.setCharacterExternal(h.db.read());
      await h.startAndEnterBattle();
      const lockB = h.db.read().activeBattleLock as ActiveBattleLock;
      const writesBefore = h.db.writes;

      await staleLossA();
      await h.settle();

      assert.equal(h.db.writes, writesBefore);
      assert.equal(h.db.read().gold, goldAfterLossA);
      assert.equal((h.db.read().activeBattleLock as ActiveBattleLock)?.battleId, lockB.battleId);
      assert.equal(h.api.mode, 'battle');
    } finally {
      h.dispose();
    }
  });

  await test('A03', 'A', 'Stale escape confirmation from Battle A cannot retreat Battle B', async () => {
    const h = createBattleHarness({ initialCharacter: makeCharacter() });
    try {
      await h.startAndEnterBattle();
      h.api.setShowEscapeConfirm(true);
      h.render();
      const staleConfirmA = h.api.activeEscapeConfirm!;
      const staleEscapeA = h.api.executeEscape;
      assert.ok(staleConfirmA.battleId);

      // Win Battle A and start Battle B
      await h.defeatFoeReadyForWin();
      await h.api.nextQuestion();
      await h.settle();
      h.api.handleFightAgain();
      await h.settle();
      h.api.handleStartBattle();
      h.render();
      const lockB = h.db.read().activeBattleLock as ActiveBattleLock;
      const writesBefore = h.db.writes;

      // Try replaying stale escape confirmation from A via stale handler AND current handler
      await staleEscapeA(staleConfirmA);
      await h.settle();
      await h.api.executeEscape(staleConfirmA);
      await h.settle();

      assert.equal(h.db.writes, writesBefore);
      assert.equal((h.db.read().activeBattleLock as ActiveBattleLock)?.battleId, lockB.battleId);
      assert.equal(h.api.mode, 'battle');
      assert.equal(h.api.isEscaping, false);
    } finally {
      h.dispose();
    }
  });

  await test('A04', 'A', 'Stale nextQuestion callback does not advance question index of Battle B', async () => {
    const h = createBattleHarness({
      initialCharacter: makeCharacter(),
      foe: makeFoe({ maxHp: 50 }),
      questions: makeQuestions(5),
    });
    try {
      await h.startAndEnterBattle();
      await h.api.handleAnswer(0);
      h.render();
      const staleNextA = h.api.nextQuestion;
      await staleNextA();
      await h.settle();

      // Now escape Battle A and start Battle B
      h.api.setShowEscapeConfirm(true);
      h.render();
      await h.api.executeEscape(h.api.activeEscapeConfirm);
      await h.settle();
      await h.startAndEnterBattle();
      const qIndexBefore = h.api.currentQIndex;
      const qBefore = h.api.currentQuestion?.id;

      await staleNextA();
      await h.settle();

      assert.equal(h.api.currentQIndex, qIndexBefore);
      assert.equal(h.api.currentQuestion?.id, qBefore);
    } finally {
      h.dispose();
    }
  });

  await test('A05', 'A', 'Stale handleAnswer callback does not alter HP or damage of Battle B', async () => {
    const h = createBattleHarness({
      initialCharacter: makeCharacter(),
      foe: makeFoe({ maxHp: 50, attackDamage: 15 }),
    });
    try {
      await h.startAndEnterBattle();
      const staleAnswerA = h.api.handleAnswer;
      h.api.setShowEscapeConfirm(true);
      h.render();
      await h.api.executeEscape(h.api.activeEscapeConfirm);
      await h.settle();

      await h.startAndEnterBattle();
      const hpBefore = h.api.playerHp;
      const foeHpBefore = h.api.foeHp;

      await staleAnswerA(1);
      await h.settle();
      await staleAnswerA(0);
      await h.settle();

      assert.equal(h.api.playerHp, hpBefore);
      assert.equal(h.api.foeHp, foeHpBefore);
    } finally {
      h.dispose();
    }
  });

  await test('A06', 'A', 'Win action after ownership_lost performs zero Firestore writes', async () => {
    const h = createBattleHarness({ initialCharacter: makeCharacter() });
    try {
      await h.startAndEnterBattle();
      await h.defeatFoeReadyForWin();
      const staleWinAction = h.api.nextQuestion;

      // Simulate throttled/frozen tab: wall clock advances past TTL without renewal firing
      h.clock.now += BATTLE_LOCK_TTL_MS + 1000;
      h.db.clockMs = h.clock.now;
      const buyRes = await h.db.updateCharacterIfRunMatches('uid-1', 'run-1', (cur) => {
        const step = buildBuyItemTransaction(cur, {
          item: makeGameItems().potion_small,
          newItem: { itemId: 'potion_small', instanceId: 'tab2-pot', obtainedAt: h.clock.now },
          battleLock: { nowMs: h.clock.now, buildDeleteField: del },
        });
        return step.ok ? { data: step.data, result: step.result } : null;
      });
      assert.equal(buyRes.applied, true);

      // Renewal detects ownership_lost
      h.clock.advance(BATTLE_LOCK_RENEW_INTERVAL_MS);
      await h.settle();
      assert.equal(h.api.mode, 'ownership_lost');
      const writesBefore = h.db.writes;

      // Attempt stale win after ownership_lost
      await staleWinAction();
      await h.settle();

      assert.equal(h.db.writes, writesBefore, 'must not write after ownership_lost');
      assert.equal(h.db.read().gold, 89, 'gold from other tab purchase must stay intact');
      assert.equal(h.db.read().encounterWins?.['enc-1'] ?? 0, 0);
    } finally {
      h.dispose();
    }
  });

  await test('A07', 'A', 'Loss action after ownership_lost performs zero Firestore writes', async () => {
    const h = createBattleHarness({
      initialCharacter: makeCharacter({ hp: 10 }),
      foe: makeFoe({ maxHp: 50, attackDamage: 20 }),
    });
    try {
      await h.startAndEnterBattle();
      await h.api.handleAnswer(1);
      h.render();
      const staleLossAction = h.api.nextQuestion;

      h.clock.advance(BATTLE_LOCK_TTL_MS + 1000);
      h.db.doc.activeBattleLock = undefined;
      h.clock.advance(BATTLE_LOCK_RENEW_INTERVAL_MS);
      await h.settle();
      assert.equal(h.api.mode, 'ownership_lost');
      const writesBefore = h.db.writes;
      const goldBefore = h.db.read().gold;

      await staleLossAction();
      await h.settle();

      assert.equal(h.db.writes, writesBefore);
      assert.equal(h.db.read().gold, goldBefore);
    } finally {
      h.dispose();
    }
  });

  await test('A08', 'A', 'Escape action after ownership_lost performs zero Firestore writes', async () => {
    const h = createBattleHarness({ initialCharacter: makeCharacter() });
    try {
      await h.startAndEnterBattle();
      h.api.setShowEscapeConfirm(true);
      h.render();
      const confirm = h.api.activeEscapeConfirm!;
      const staleEscape = h.api.executeEscape;

      h.clock.advance(BATTLE_LOCK_TTL_MS + 1000);
      h.db.doc.activeBattleLock = undefined;
      h.clock.advance(BATTLE_LOCK_RENEW_INTERVAL_MS);
      await h.settle();
      assert.equal(h.api.mode, 'ownership_lost');
      const writesBefore = h.db.writes;

      await staleEscape(confirm);
      await h.settle();

      assert.equal(h.db.writes, writesBefore);
    } finally {
      h.dispose();
    }
  });

  await test('A09', 'A', 'Stale victory never erases a potion purchased after lock expiration', async () => {
    const h = createBattleHarness({ initialCharacter: makeCharacter({ gold: 100 }) });
    try {
      await h.startAndEnterBattle();
      await h.defeatFoeReadyForWin();
      const staleWinAction = h.api.nextQuestion;

      // Simulate throttled/frozen tab: wall clock advances past TTL without renewal firing
      h.clock.now += BATTLE_LOCK_TTL_MS + 1000;
      h.db.clockMs = h.clock.now;
      await h.db.updateCharacterIfRunMatches('uid-1', 'run-1', (cur) => {
        const step = buildBuyItemTransaction(cur, {
          item: makeGameItems().potion_small,
          newItem: { itemId: 'potion_small', instanceId: 'pot-after-exp', obtainedAt: h.clock.now },
          battleLock: { nowMs: h.clock.now, buildDeleteField: del },
        });
        return step.ok ? { data: step.data, result: step.result } : null;
      });
      assert.ok(h.db.read().inventory.some((i) => i.instanceId === 'pot-after-exp'));

      await staleWinAction();
      await h.settle();

      assert.equal(h.api.mode, 'ownership_lost');
      assert.ok(
        h.db.read().inventory.some((i) => i.instanceId === 'pot-after-exp'),
        'bought potion must survive stale victory attempt'
      );
      assert.equal(h.db.read().gold, 90);
    } finally {
      h.dispose();
    }
  });

  await test('A10', 'A', 'Stale victory never resurrects armor sold after lock expiration', async () => {
    const armorItem: InventoryItem = { itemId: 'shield_wood', instanceId: 'armor-1', obtainedAt: 100 };
    const h = createBattleHarness({
      initialCharacter: makeCharacter({ inventory: [armorItem] }),
    });
    try {
      await h.startAndEnterBattle();
      await h.defeatFoeReadyForWin();
      const staleWinAction = h.api.nextQuestion;

      // Simulate throttled/frozen tab: wall clock advances past TTL without renewal firing
      h.clock.now += BATTLE_LOCK_TTL_MS + 1000;
      h.db.clockMs = h.clock.now;
      const sellRes = await h.db.updateCharacterIfRunMatches('uid-1', 'run-1', (cur) => {
        const step = buildSellItemTransaction(cur, {
          instanceId: 'armor-1',
          gameItems: makeGameItems(),
          battleLock: { nowMs: h.clock.now, buildDeleteField: del },
        });
        return step.ok ? { data: step.data, result: step.result } : null;
      });
      assert.equal(sellRes.applied, true);
      assert.equal(h.db.read().inventory.some((i) => i.instanceId === 'armor-1'), false);

      await staleWinAction();
      await h.settle();

      assert.equal(h.api.mode, 'ownership_lost');
      assert.equal(
        h.db.read().inventory.some((i) => i.instanceId === 'armor-1'),
        false,
        'sold armor must not reappear after stale win'
      );
    } finally {
      h.dispose();
    }
  });

  await test('A11', 'A', 'requireOwnership blocks legacy unowned persist fallback on win/loss/escape/retry', async () => {
    let legacyWrites = 0;
    const guard = createBattleResolutionGuard();
    guard.startNewBattle();
    let lostCalls = 0;

    const winRes = await runTerminalWinResolution({
      guard,
      character: makeCharacter(),
      encounter: makeEncounter() as EncounterDoc & { id: string },
      primaryFoe: makeFoe(),
      gameItems: makeGameItems(),
      battleInventory: [],
      consumedPotionInstanceIds: [],
      playerHp: 100,
      requireOwnership: true,
      buildIncrement: inc,
      buildArrayUnion: union,
      persist: async () => { legacyWrites += 1; },
      onOwnershipLost: () => { lostCalls += 1; },
    });
    assert.equal(winRes.committed, false);
    assert.equal(winRes.reason, 'ownership_lost');
    assert.equal(legacyWrites, 0);
    assert.equal(lostCalls, 1);

    const guard2 = createBattleResolutionGuard();
    guard2.startNewBattle();
    const lossRes = await runTerminalLossResolution({
      guard: guard2,
      character: makeCharacter(),
      battleInventory: [],
      consumedPotionInstanceIds: [],
      restoredHp: 100,
      reason: 'Lost',
      requireOwnership: true,
      buildIncrement: inc,
      persist: async () => { legacyWrites += 1; },
    });
    assert.equal(lossRes.reason, 'ownership_lost');
    assert.equal(legacyWrites, 0);

    const guard3 = createBattleResolutionGuard();
    guard3.startNewBattle();
    const escRes = await runTerminalEscapeResolution({
      guard: guard3,
      character: makeCharacter(),
      battleInventory: [],
      consumedPotionInstanceIds: [],
      playerHp: 100,
      requireOwnership: true,
      persist: async () => { legacyWrites += 1; },
    });
    assert.equal(escRes.reason, 'ownership_lost');
    assert.equal(legacyWrites, 0);

    const guard4 = createBattleResolutionGuard();
    const sid = guard4.startNewBattle();
    guard4.tryAcquire('win');
    guard4.markSaveFailed(sid);
    const retryRes = await retryPendingResolution({
      guard: guard4,
      requireOwnership: true,
      pending: {
        outcome: 'win',
        sessionId: sid,
        expectedRunId: 'run-1',
        encounterId: 'enc-1',
        payload: {
          updates: {},
          xpGain: 12,
          goldGain: 12,
          skillsGained: {},
          lootDrops: [],
          oldLevel: 1,
          newLevel: 1,
          newXp: 12,
          hpGain: 0,
          pointsGain: 0,
          resolvedNewHp: 100,
          updatedInventory: [],
          encounterAchievementEntry: null,
          missingLevelMilestones: {},
          newlyEarnedPkmReward: null,
          newlyEarnedLevelPkmRewards: [],
          blocksFightAgain: false,
        },
        persisted: false,
        localApplied: false,
      },
      persist: async () => { legacyWrites += 1; },
    });
    assert.equal(retryRes.reason, 'ownership_lost');
    assert.equal(legacyWrites, 0);
  });

  await test('A12', 'A', 'Late grouped question fetch from Battle A does not mutate Battle B queue', async () => {
    const groupDeferred = createDeferred<QuestionDoc[]>();
    let fetchCount = 0;
    const h = createBattleHarness({
      initialCharacter: makeCharacter(),
      foe: makeFoe({ maxHp: 50 }),
      questions: [
        { id: 'gq-1', text: 'G1', options: ['A', 'B'], correctIndex: 0, timeLimit: 30, tags: ['algebra'], groupId: 'grp-1', order: 1 } as QuestionDoc,
        { id: 'q-2', text: 'S2', options: ['A', 'B'], correctIndex: 0, timeLimit: 30, tags: ['algebra'] } as QuestionDoc,
      ],
      groupQuestionsHook: async () => {
        fetchCount += 1;
        if (fetchCount === 2) return groupDeferred.promise;
        return [];
      },
    });
    try {
      await h.startAndEnterBattle();
      await h.api.handleAnswer(0);
      h.render();
      // Start advancing in Battle A — triggers deferred group fetch #2
      const pendingAdvance = h.api.nextQuestion();
      await flushMicrotasks(2);

      // Escape Battle A immediately and start Battle B
      h.api.setShowEscapeConfirm(true);
      h.render();
      await h.api.executeEscape(h.api.activeEscapeConfirm);
      await h.settle();
      await h.startAndEnterBattle();
      const qBefore = h.api.currentQuestion?.id;

      // Resolve stale group fetch from A
      groupDeferred.resolve([
        { id: 'gq-sub-stale', text: 'STALE', options: ['A', 'B'], correctIndex: 0, timeLimit: 30, tags: ['algebra'], groupId: 'grp-1', order: 2 } as QuestionDoc,
      ]);
      await pendingAdvance;
      await h.settle();

      assert.equal(h.api.questionQueue.some((q) => q.id === 'gq-sub-stale'), false);
      assert.equal(h.api.currentQuestion?.id, qBefore);
    } finally {
      h.dispose();
    }
  });

  await test('A13', 'A', 'Late special fight callback from Battle A does not alter Battle B phase or HP', async () => {
    const h = createBattleHarness({
      initialCharacter: makeCharacter(),
      encounter: makeEncounter({ specialFightId: 'trial-1' }),
      foe: makeFoe({ maxHp: 10 }),
      questions: makeQuestions(3),
    });
    try {
      await h.startAndEnterBattle();
      const staleSpecialComplete = h.api.handleSpecialFightComplete;
      // Trigger special fight on Battle A
      await h.api.handleAnswer(0);
      h.render();
      h.clock.advance(700);
      h.render();
      assert.equal(h.api.specialFightActive, true);
      const staleCompleteNow = h.api.handleSpecialFightComplete;

      // Finish special fight, win Battle A, start Battle B
      await h.api.handleSpecialFightComplete({ success: true });
      await h.settle();
      h.api.setShowEscapeConfirm(true);
      h.render();
      await h.api.executeEscape(h.api.activeEscapeConfirm);
      await h.settle();
      await h.startAndEnterBattle();
      const hpB = h.api.playerHp;
      const foeHpB = h.api.foeHp;
      assert.equal(h.api.isPhase2, false);

      // Replay stale special fight completions from A
      await staleSpecialComplete({ success: true });
      await staleCompleteNow({ success: false });
      await h.settle();

      assert.equal(h.api.isPhase2, false);
      assert.equal(h.api.playerHp, hpB);
      assert.equal(h.api.foeHp, foeHpB);
    } finally {
      h.dispose();
    }
  });

  // F6 exercises the same real hook and fake clock as the stale-callback regression above.
  for (const [success, hp, expectedHp] of [[true, 100, 100], [false, 100, 70], [false, 30, 0]] as const) {
    await test('F6-' + hp + '-' + success, 'A', 'Twin Altars outcome respects HP and phase two', async () => {
      const h = createBattleHarness({
        initialCharacter: makeCharacter({ hp }),
        encounter: makeEncounter({ specialFightId: 'loc2_vieta_scales', phase2TimeSpeedPercent: 25 }),
        foe: makeFoe({ maxHp: 10 }),
        questions: makeQuestions(4),
      });
      try {
        await h.startAndEnterBattle();
        const first = h.api.currentQuestion?.id;
        await h.api.handleAnswer(0);
        h.render();
        await h.api.nextQuestion();
        h.clock.advance(700);
        h.render();
        assert.equal(h.api.specialFightActive, true);
        assert.equal(h.api.currentQIndex, 0);
        await h.api.handleSpecialFightComplete({ success });
        await h.settle();
        assert.equal(h.api.specialFightActive, false);
        assert.equal(h.api.earnedPkmReward, null);
        assert.equal(h.api.xpReward, 0);
        if (!expectedHp) {
          assert.equal(h.api.mode, 'lose');
          assert.equal(h.api.isPhase2, false);
          return;
        }
        assert.equal(h.api.playerHp, expectedHp);
        assert.equal(h.api.foeHp, 10);
        assert.equal(h.api.isPhase2, true);
        assert.equal(h.api.currentQIndex, 1);
        assert.notEqual(h.api.currentQuestion?.id, first);
        const initialTime = h.api.timeLeft;
        h.clock.advance(4000);
        h.render();
        assert.equal(h.api.timeLeft, initialTime - 5);
        await h.api.handleAnswer(0);
        h.render();
        h.clock.advance(700);
        h.render();
        assert.equal(h.api.specialFightActive, false);
        assert.ok(h.api.foeHp <= 5, "dropping below half again should not restart the trial");
      } finally {
        h.dispose();
      }
    });
  }

  await test('F6-last', 'A', 'Last turn gives answer feedback and loss without opening the trial', async () => {
    const h = createBattleHarness({
      initialCharacter: makeCharacter(),
      encounter: makeEncounter({ specialFightId: 'loc2_vieta_scales' }),
      foe: makeFoe({ maxHp: 10 }),
      questions: makeQuestions(1),
    });
    try {
      await h.startAndEnterBattle();
      await h.api.handleAnswer(0);
      h.render();
      h.clock.advance(2000);
      h.render();
      assert.equal(h.api.isQuestionResolved, true);
      assert.equal(h.api.specialFightActive, false);
      assert.match(h.api.msg, /last turn/);
      await h.api.nextQuestion();
      await h.settle();
      assert.equal(h.api.mode, 'lose');
      assert.match(h.api.msg, /second phase/);
      assert.equal(h.api.currentQIndex, 0);
      assert.equal(h.api.xpReward, 0);
      assert.equal(h.api.earnedPkmReward, null);
    } finally {
      h.dispose();
    }
  });

  await test('A14', 'A', 'Stale timer tick from Battle A does not time out question in Battle B', async () => {
    const h = createBattleHarness({ initialCharacter: makeCharacter() });
    try {
      await h.startAndEnterBattle();
      const staleAnswerA = h.api.handleAnswer;
      const qKeyA = h.api.currentQuestion?.id;
      await h.defeatFoeReadyForWin();
      await h.api.nextQuestion();
      await h.settle();

      // Start Battle B fresh (30s timer)
      h.api.handleFightAgain();
      await h.settle();
      h.api.handleStartBattle();
      h.render();
      const hpB = h.api.playerHp;

      // Advance only 2s, replay old instance id from A
      h.clock.advance(2000);
      await staleAnswerA(-1, 1);
      h.render();

      assert.ok(qKeyA);
      assert.equal(h.api.playerHp, hpB);
      assert.equal(h.api.isQuestionResolved, false);
      assert.equal(h.api.mode, 'battle');
    } finally {
      h.dispose();
    }
  });

  await test('A15', 'A', 'Late-finishing acquisition releases only its own battleId and never touches newer lock', async () => {
    const h = createBattleHarness({ initialCharacter: makeCharacter() });
    try {
      const ownedByB: ActiveBattleLock = {
        battleId: 'battle-newer-B',
        runId: 'run-1',
        encounterId: 'enc-1',
        acquiredAt: h.clock.now,
        renewedAt: h.clock.now,
      };
      h.db.doc.activeBattleLock = ownedByB;

      // Real buildReleaseBattleLockTransaction rejects releasing battle-newer-B for battle-late-A
      const lateRelease = await h.db.updateCharacterIfRunMatches('uid-1', 'run-1', (cur) => {
        const step = buildReleaseBattleLockTransaction(cur, {
          battleId: 'battle-late-A',
          expectedRunId: 'run-1',
          buildDeleteField: del,
        });
        return step.ok ? { data: step.data, result: step.result } : null;
      });
      assert.equal(lateRelease.applied, false);
      assert.equal((h.db.read().activeBattleLock as ActiveBattleLock)?.battleId, 'battle-newer-B');

      // Same helper DOES release battle-late-A when battle-late-A still owns the lock
      const ownedByA: ActiveBattleLock = {
        battleId: 'battle-late-A',
        runId: 'run-1',
        encounterId: 'enc-1',
        acquiredAt: h.clock.now,
        renewedAt: h.clock.now,
      };
      h.db.doc.activeBattleLock = ownedByA;
      const ownRelease = await h.db.updateCharacterIfRunMatches('uid-1', 'run-1', (cur) => {
        const step = buildReleaseBattleLockTransaction(cur, {
          battleId: 'battle-late-A',
          expectedRunId: 'run-1',
          buildDeleteField: del,
        });
        return step.ok ? { data: step.data, result: step.result } : null;
      });
      assert.equal(ownRelease.applied, true);
      assert.equal(h.db.read().activeBattleLock, undefined);

      // Verify identity guard rejects late A against active B
      assert.equal(
        isBattleIdentityCurrent(
          { uid: 'uid-1', battleId: 'battle-newer-B', runId: 'run-1', encounterId: 'enc-1', sessionId: 2, initialGiftInstanceIds: [] },
          { uid: 'uid-1', battleId: 'battle-late-A', runId: 'run-1', sessionId: 1 }
        ),
        false
      );
    } finally {
      h.dispose();
    }
  });

  await test('A16', 'A', 'Legitimate Fight Again starts a fully functional new battle with fresh battleId', async () => {
    const h = createBattleHarness({ initialCharacter: makeCharacter() });
    try {
      await h.startAndEnterBattle();
      const lockA = (h.db.read().activeBattleLock as ActiveBattleLock).battleId;
      await h.defeatFoeReadyForWin();
      await h.api.nextQuestion();
      await h.settle();
      assert.equal(h.api.mode, 'win');
      assert.equal(h.db.read().gold, 111);

      h.api.handleFightAgain();
      await h.settle();
      assert.equal(h.api.mode, 'intro');
      const lockB = (h.db.read().activeBattleLock as ActiveBattleLock).battleId;
      assert.notEqual(lockB, lockA);

      h.api.handleStartBattle();
      h.render();
      await h.defeatFoeReadyForWin();
      await h.api.nextQuestion();
      await h.settle();
      assert.equal(h.api.mode, 'win');
      assert.equal(h.db.read().gold, 123);
      assert.equal(h.db.read().encounterWins?.['enc-1'], 2);
    } finally {
      h.dispose();
    }
  });

  /* ======================================================================== */
  /*  GRUPO B — REGALOS DEL GM (B01–B22)                                      */
  /* ======================================================================== */

  await test('B01', 'B', 'gift_gold_bounty received mid-battle survives victory', async () => {
    const gift = makeGift('gift_gold_bounty', 'gift_mid_win_gold');
    const h = createBattleHarness({ initialCharacter: makeCharacter() });
    try {
      await h.startAndEnterBattle();
      h.db.injectArrayUnionGift(gift);
      await h.defeatFoeReadyForWin();
      await h.api.nextQuestion();
      await h.settle();
      assert.equal(h.api.mode, 'win');
      assert.ok(h.db.read().inventory.some((i) => i.instanceId === gift.instanceId));
    } finally {
      h.dispose();
    }
  });

  await test('B02', 'B', 'gift_gold_bounty received mid-battle survives defeat', async () => {
    const gift = makeGift('gift_gold_bounty', 'gift_mid_loss_gold');
    const h = createBattleHarness({
      initialCharacter: makeCharacter({ hp: 10 }),
      foe: makeFoe({ maxHp: 50, attackDamage: 20 }),
    });
    try {
      await h.startAndEnterBattle();
      h.db.injectArrayUnionGift(gift);
      await h.api.handleAnswer(1);
      h.render();
      await h.api.nextQuestion();
      await h.settle();
      assert.equal(h.api.mode, 'lose');
      assert.ok(h.db.read().inventory.some((i) => i.instanceId === gift.instanceId));
    } finally {
      h.dispose();
    }
  });

  await test('B03', 'B', 'gift_gold_bounty received mid-battle survives escape', async () => {
    const gift = makeGift('gift_gold_bounty', 'gift_mid_esc_gold');
    const h = createBattleHarness({ initialCharacter: makeCharacter() });
    try {
      await h.startAndEnterBattle();
      h.db.injectArrayUnionGift(gift);
      h.api.setShowEscapeConfirm(true);
      h.render();
      await h.api.executeEscape(h.api.activeEscapeConfirm);
      await h.settle();
      assert.equal(h.api.isEscaping, true);
      assert.ok(h.db.read().inventory.some((i) => i.instanceId === gift.instanceId));
    } finally {
      h.dispose();
    }
  });

  await test('B04', 'B', 'gift_gold_bounty survives Retry Save after initial save failure', async () => {
    const gift = makeGift('gift_gold_bounty', 'gift_mid_retry_gold');
    const h = createBattleHarness({ initialCharacter: makeCharacter() });
    try {
      await h.startAndEnterBattle();
      h.db.nextTxHook = async () => 'throw_before_commit';
      await h.defeatFoeReadyForWin();
      await h.api.nextQuestion();
      await h.settle();
      assert.equal(h.api.mode, 'save_error');

      // GM sends gift while player is on save_error screen
      h.db.injectArrayUnionGift(gift);
      await h.api.handleRetryPendingSave();
      await h.settle();
      assert.equal(h.api.mode, 'win');
      const matches = h.db.read().inventory.filter((i) => i.instanceId === gift.instanceId);
      assert.equal(matches.length, 1);
    } finally {
      h.dispose();
    }
  });

  await test('B05', 'B', 'gift_gm_note received mid-battle survives victory', async () => {
    const gift = makeGift('gift_gm_note', 'gift_mid_win_note');
    const h = createBattleHarness({ initialCharacter: makeCharacter() });
    try {
      await h.startAndEnterBattle();
      h.db.injectArrayUnionGift(gift);
      await h.defeatFoeReadyForWin();
      await h.api.nextQuestion();
      await h.settle();
      assert.equal(h.api.mode, 'win');
      assert.ok(h.db.read().inventory.some((i) => i.instanceId === gift.instanceId));
    } finally {
      h.dispose();
    }
  });

  await test('B06', 'B', 'gift_gm_note received mid-battle survives defeat', async () => {
    const gift = makeGift('gift_gm_note', 'gift_mid_loss_note');
    const h = createBattleHarness({
      initialCharacter: makeCharacter({ hp: 10 }),
      foe: makeFoe({ maxHp: 50, attackDamage: 20 }),
    });
    try {
      await h.startAndEnterBattle();
      h.db.injectArrayUnionGift(gift);
      await h.api.handleAnswer(1);
      h.render();
      await h.api.nextQuestion();
      await h.settle();
      assert.equal(h.api.mode, 'lose');
      assert.ok(h.db.read().inventory.some((i) => i.instanceId === gift.instanceId));
    } finally {
      h.dispose();
    }
  });

  await test('B07', 'B', 'gift_gm_note received mid-battle survives escape', async () => {
    const gift = makeGift('gift_gm_note', 'gift_mid_esc_note');
    const h = createBattleHarness({ initialCharacter: makeCharacter() });
    try {
      await h.startAndEnterBattle();
      h.db.injectArrayUnionGift(gift);
      h.api.setShowEscapeConfirm(true);
      h.render();
      await h.api.executeEscape(h.api.activeEscapeConfirm);
      await h.settle();
      assert.ok(h.db.read().inventory.some((i) => i.instanceId === gift.instanceId));
    } finally {
      h.dispose();
    }
  });

  await test('B08', 'B', 'gift_gm_note survives Retry Save after initial save failure', async () => {
    const gift = makeGift('gift_gm_note', 'gift_mid_retry_note');
    const h = createBattleHarness({ initialCharacter: makeCharacter() });
    try {
      await h.startAndEnterBattle();
      h.db.nextTxHook = async () => 'throw_before_commit';
      await h.defeatFoeReadyForWin();
      await h.api.nextQuestion();
      await h.settle();
      assert.equal(h.api.mode, 'save_error');

      h.db.injectArrayUnionGift(gift);
      await h.api.handleRetryPendingSave();
      await h.settle();
      assert.equal(h.api.mode, 'win');
      assert.equal(h.db.read().inventory.filter((i) => i.instanceId === gift.instanceId).length, 1);
    } finally {
      h.dispose();
    }
  });

  await test('B09', 'B', 'Two gifts of same type with distinct instanceIds are both preserved', async () => {
    const g1 = makeGift('gift_gold_bounty', 'gift_same_type_1', { goldAmount: 50 });
    const g2 = makeGift('gift_gold_bounty', 'gift_same_type_2', { goldAmount: 75 });
    const h = createBattleHarness({ initialCharacter: makeCharacter() });
    try {
      await h.startAndEnterBattle();
      h.db.injectArrayUnionGift(g1);
      h.db.injectArrayUnionGift(g2);
      await h.defeatFoeReadyForWin();
      await h.api.nextQuestion();
      await h.settle();
      const inv = h.db.read().inventory;
      assert.ok(inv.some((i) => i.instanceId === 'gift_same_type_1'));
      assert.ok(inv.some((i) => i.instanceId === 'gift_same_type_2'));
    } finally {
      h.dispose();
    }
  });

  await test('B10', 'B', 'Existing gift instanceId is never duplicated on resolution or retry', async () => {
    const existingGift = makeGift('gift_gold_bounty', 'gift_existing_1');
    const merged = preserveConcurrentGmGifts({
      targetInventory: [existingGift],
      liveInventory: [existingGift, { ...existingGift }],
      initialGiftInstanceIds: ['gift_existing_1'],
    });
    assert.equal(merged.inventory.filter((i) => i.instanceId === 'gift_existing_1').length, 1);
    assert.equal(merged.preservedGifts.length, 0);
  });

  await test('B11', 'B', 'customData, obtainedAt, reason, title, goldAmount, and extra fields preserved verbatim', async () => {
    const gift = {
      itemId: 'gift_gold_bounty',
      instanceId: 'gift_meta_1',
      obtainedAt: 1_712_345_678_901,
      extraTag: 'teacher-award',
      customData: {
        goldAmount: 250,
        reason: 'Awesome proof!',
        title: 'Bug Report Bounty',
        reportId: 'rep-42',
      },
    } as unknown as InventoryItem;
    const h = createBattleHarness({ initialCharacter: makeCharacter() });
    try {
      await h.startAndEnterBattle();
      h.db.injectArrayUnionGift(gift);
      await h.defeatFoeReadyForWin();
      await h.api.nextQuestion();
      await h.settle();
      const saved = h.db.read().inventory.find((i) => i.instanceId === 'gift_meta_1');
      assert.deepEqual(saved, gift);
    } finally {
      h.dispose();
    }
  });

  await test('B12', 'B', 'Gift arriving after resolution commit is preserved via arrayUnion', async () => {
    const giftAfter = makeGift('gift_gm_note', 'gift_after_commit');
    const h = createBattleHarness({ initialCharacter: makeCharacter() });
    try {
      await h.startAndEnterBattle();
      await h.defeatFoeReadyForWin();
      await h.api.nextQuestion();
      await h.settle();
      assert.equal(h.api.mode, 'win');

      h.db.injectArrayUnionGift(giftAfter);
      assert.ok(h.db.read().inventory.some((i) => i.instanceId === 'gift_after_commit'));
    } finally {
      h.dispose();
    }
  });

  await test('B13', 'B', 'Gift arriving during transactional retry is preserved on retry attempt', async () => {
    const giftDuringRetry = makeGift('gift_gold_bounty', 'gift_tx_retry');
    const h = createBattleHarness({ initialCharacter: makeCharacter() });
    try {
      await h.startAndEnterBattle();
      let injected = false;
      h.db.nextTxHook = async ({ attempt }) => {
        if (attempt === 1 && !injected) {
          injected = true;
          h.db.injectArrayUnionGift(giftDuringRetry);
          return 'conflict_once';
        }
        return 'proceed';
      };
      await h.defeatFoeReadyForWin();
      await h.api.nextQuestion();
      await h.settle();
      assert.equal(injected, true);
      assert.equal(h.api.mode, 'win');
      assert.ok(h.db.read().inventory.some((i) => i.instanceId === 'gift_tx_retry'));
    } finally {
      h.dispose();
    }
  });

  await test('B14', 'B', 'Consumed potion during battle does not reappear when GM gift is preserved', async () => {
    const pot: InventoryItem = { itemId: 'potion_small', instanceId: 'pot-consumed', obtainedAt: 100 };
    const gift = makeGift('gift_gm_note', 'gift_with_pot');
    const h = createBattleHarness({
      initialCharacter: makeCharacter({ hp: 50, inventory: [pot] }),
    });
    try {
      await h.startAndEnterBattle();
      h.api.usePotion(pot);
      h.render();
      h.db.injectArrayUnionGift(gift);
      await h.defeatFoeReadyForWin();
      await h.api.nextQuestion();
      await h.settle();
      const inv = h.db.read().inventory;
      assert.equal(inv.some((i) => i.instanceId === 'pot-consumed'), false);
      assert.equal(inv.some((i) => i.instanceId === 'gift_with_pot'), true);
    } finally {
      h.dispose();
    }
  });

  await test('B15', 'B', 'Weapon durability lost during battle is not restored when GM gift is preserved', async () => {
    const sword: InventoryItem = { itemId: 'sword_iron', instanceId: 'sw-1', durability: 5, maxDurability: 5, obtainedAt: 100 };
    const gift = makeGift('gift_gold_bounty', 'gift_with_wear');
    const h = createBattleHarness({
      initialCharacter: makeCharacter({
        inventory: [sword],
        equipment: { mainHand: 'sw-1', offHand: null, armor: null, head: null },
      }),
    });
    try {
      await h.startAndEnterBattle();
      h.db.injectArrayUnionGift(gift);
      await h.defeatFoeReadyForWin();
      await h.api.nextQuestion();
      await h.settle();
      const savedSword = h.db.read().inventory.find((i) => i.instanceId === 'sw-1');
      assert.ok(savedSword);
      assert.equal(savedSword.durability, 4, 'durability wear must persist');
      assert.ok(h.db.read().inventory.some((i) => i.instanceId === 'gift_with_wear'));
    } finally {
      h.dispose();
    }
  });

  await test('B16', 'B', 'Ordinary external item is excluded from GM gift preservation', async () => {
    const ordinary: InventoryItem = { itemId: 'potion_small', instanceId: 'ext-ordinary', obtainedAt: 200 };
    const merged = preserveConcurrentGmGifts({
      targetInventory: [],
      liveInventory: [ordinary],
      initialGiftInstanceIds: [],
    });
    assert.equal(merged.inventory.length, 0);
    assert.equal(merged.preservedGifts.length, 0);

    // Also through real buildBattleResolutionTransaction
    const tx = buildBattleResolutionTransaction(
      {
        runId: 'run-1',
        inventory: [ordinary],
        activeBattleLock: { battleId: 'b1', runId: 'run-1', encounterId: 'enc-1', acquiredAt: 1, renewedAt: 1 },
      },
      {
        battleId: 'b1',
        expectedRunId: 'run-1',
        outcome: 'win',
        updates: { inventory: [] },
        initialGiftInstanceIds: [],
        buildDeleteField: del,
        serverTimestamp: () => SERVER_TS,
      }
    );
    assert.equal(tx.ok, true);
    if (tx.ok) {
      assert.equal((tx.data.inventory as InventoryItem[]).length, 0);
    }
  });

  await test('B17', 'B', 'Gold inside gift_gold_bounty is never auto-granted', async () => {
    const gift = makeGift('gift_gold_bounty', 'gift_no_auto_gold', { goldAmount: 500 });
    const h = createBattleHarness({ initialCharacter: makeCharacter({ gold: 99 }) });
    try {
      await h.startAndEnterBattle();
      h.db.injectArrayUnionGift(gift);
      await h.defeatFoeReadyForWin();
      await h.api.nextQuestion();
      await h.settle();
      assert.equal(h.db.read().gold, 111, 'only encounter win gold (+12) granted, not gift gold (+500)');
    } finally {
      h.dispose();
    }
  });

  await test('B18', 'B', 'GM gift does not appear in enemy lootDrops', async () => {
    const gift = makeGift('gift_gold_bounty', 'gift_not_loot');
    const h = createBattleHarness({ initialCharacter: makeCharacter() });
    try {
      await h.startAndEnterBattle();
      h.db.injectArrayUnionGift(gift);
      await h.defeatFoeReadyForWin();
      await h.api.nextQuestion();
      await h.settle();
      assert.equal(h.api.lootDrops.length, 0);
    } finally {
      h.dispose();
    }
  });

  await test('B19', 'B', 'Local character and battleInventory after victory include preserved GM gift', async () => {
    const gift = makeGift('gift_gm_note', 'gift_local_sync');
    const h = createBattleHarness({ initialCharacter: makeCharacter() });
    try {
      await h.startAndEnterBattle();
      h.db.injectArrayUnionGift(gift);
      await h.defeatFoeReadyForWin();
      await h.api.nextQuestion();
      await h.settle();
      assert.ok(h.character?.inventory.some((i) => i.instanceId === 'gift_local_sync'));
      assert.ok(h.api.battleInventory.some((i) => i.instanceId === 'gift_local_sync'));
    } finally {
      h.dispose();
    }
  });

  await test('B20', 'B', 'Subsequent Fight Again uses updated inventory including preserved gift', async () => {
    const gift = makeGift('gift_gold_bounty', 'gift_fight_again');
    const h = createBattleHarness({ initialCharacter: makeCharacter() });
    try {
      await h.startAndEnterBattle();
      h.db.injectArrayUnionGift(gift);
      await h.defeatFoeReadyForWin();
      await h.api.nextQuestion();
      await h.settle();

      h.api.handleFightAgain();
      await h.settle();
      h.api.handleStartBattle();
      h.render();
      assert.ok(h.api.battleInventory.some((i) => i.instanceId === 'gift_fight_again'));
      await h.defeatFoeReadyForWin();
      await h.api.nextQuestion();
      await h.settle();
      assert.equal(h.db.read().inventory.filter((i) => i.instanceId === 'gift_fight_again').length, 1);
    } finally {
      h.dispose();
    }
  });

  await test('B21', 'B', 'Operation from an old run cannot merge gifts into a new run', async () => {
    const giftNewRun = makeGift('gift_gold_bounty', 'gift_new_run');
    const h = createBattleHarness({ initialCharacter: makeCharacter({ runId: 'run-1' }) });
    try {
      await h.startAndEnterBattle();
      // Reset character to run-2 with a gift
      h.db.doc.runId = 'run-2';
      h.db.doc.inventory = [giftNewRun];
      h.db.doc.activeBattleLock = undefined;

      await h.defeatFoeReadyForWin();
      await h.api.nextQuestion();
      await h.settle();
      assert.equal(h.api.mode, 'stale_run');
      assert.deepEqual(h.db.read().inventory, [giftNewRun]);
    } finally {
      h.dispose();
    }
  });

  await test('B22', 'B', 'Initially present gift legitimately removed is never resurrected', async () => {
    const initialGift = makeGift('gift_gold_bounty', 'gift_initial_removed');
    const merged = preserveConcurrentGmGifts({
      targetInventory: [],
      liveInventory: [initialGift],
      initialGiftInstanceIds: extractGmGiftInstanceIds([initialGift]),
    });
    assert.equal(merged.inventory.length, 0);
    assert.equal(merged.preservedGifts.length, 0);
  });

  /* ======================================================================== */
  /*  GRUPO C — RESPUESTAS PERDIDAS Y RESULTADOS (C01–C18)                    */
  /* ======================================================================== */

  await test('C01', 'C', 'Confirmed win with lost response recovers via Retry Save without double rewards', async () => {
    const h = createBattleHarness({ initialCharacter: makeCharacter({ gold: 99 }) });
    try {
      await h.startAndEnterBattle();
      h.db.nextTxHook = async () => 'commit_then_throw';
      await h.defeatFoeReadyForWin();
      await h.api.nextQuestion();
      await h.settle();
      assert.equal(h.api.mode, 'save_error');
      assert.equal(h.db.read().gold, 111);
      assert.equal(h.db.read().encounterWins?.['enc-1'], 1);

      const writesAfterCommit = h.db.writes;
      await h.api.handleRetryPendingSave();
      await h.settle();
      assert.equal(h.api.mode, 'win');
      assert.equal(h.api.xpReward, 12);
      assert.equal(h.api.goldReward, 12);
      assert.equal(h.db.read().gold, 111);
      assert.equal(h.db.read().encounterWins?.['enc-1'], 1);
      assert.equal(h.db.writes, writesAfterCommit);
    } finally {
      h.dispose();
    }
  });

  await test('C02', 'C', 'Confirmed loss with lost response recovers without double penalties', async () => {
    const h = createBattleHarness({
      initialCharacter: makeCharacter({ hp: 10, gold: 100 }),
      foe: makeFoe({ maxHp: 50, attackDamage: 20 }),
    });
    try {
      await h.startAndEnterBattle();
      h.db.nextTxHook = async () => 'commit_then_throw';
      await h.api.handleAnswer(1);
      h.render();
      await h.api.nextQuestion();
      await h.settle();
      assert.equal(h.api.mode, 'save_error');
      assert.equal(h.db.read().gold, 80);

      const writesAfterCommit = h.db.writes;
      await h.api.handleRetryPendingSave();
      await h.settle();
      assert.equal(h.api.mode, 'lose');
      assert.equal(h.db.read().gold, 80);
      assert.equal(h.db.writes, writesAfterCommit);
    } finally {
      h.dispose();
    }
  });

  await test('C03', 'C', 'Confirmed escape with lost response recovers as escape', async () => {
    const h = createBattleHarness({ initialCharacter: makeCharacter({ gold: 99 }) });
    try {
      await h.startAndEnterBattle();
      h.api.setShowEscapeConfirm(true);
      h.render();
      h.db.nextTxHook = async () => 'commit_then_throw';
      await h.api.executeEscape(h.api.activeEscapeConfirm);
      await h.settle();
      assert.equal(h.api.isEscaping, true);
      assert.equal(h.api.msg, BATTLE_ESCAPE_CONFIRMED_MSG);
      assert.equal(h.db.read().gold, 99);
      assert.equal(h.db.read().encounterWins?.['enc-1'] ?? 0, 0);
      h.clock.advance(2100);
      assert.ok(h.routerCalls.some((u) => u.startsWith('/map')));
    } finally {
      h.dispose();
    }
  });

  await test('C04', 'C', 'Confirmed escape followed by local win attempt never displays win rewards', async () => {
    const h = createBattleHarness({ initialCharacter: makeCharacter({ gold: 99 }) });
    try {
      await h.startAndEnterBattle();
      const battleId = (h.db.read().activeBattleLock as ActiveBattleLock).battleId;

      // Simulate escape confirmed externally in Firestore for this exact battleId/runId
      h.db.doc.activeBattleLock = undefined;
      h.db.doc.lastResolvedBattle = {
        battleId,
        runId: 'run-1',
        outcome: 'escape',
        resolvedAt: h.clock.now,
      };

      await h.defeatFoeReadyForWin();
      await h.api.nextQuestion();
      await h.settle();

      assert.notEqual(h.api.mode, 'win', 'must NEVER show win screen when escape is confirmed');
      assert.equal(h.api.isEscaping, true);
      assert.equal(h.api.xpReward, 0);
      assert.equal(h.api.goldReward, 0);
      assert.equal(h.api.msg, BATTLE_ESCAPE_CONFIRMED_MSG);
      assert.equal(h.db.read().gold, 99);
      assert.equal(h.db.read().encounterWins?.['enc-1'] ?? 0, 0);
    } finally {
      h.dispose();
    }
  });

  await test('C05', 'C', 'Confirmed escape followed by local loss attempt applies no penalties', async () => {
    const h = createBattleHarness({
      initialCharacter: makeCharacter({ hp: 10, gold: 100 }),
      foe: makeFoe({ maxHp: 50, attackDamage: 20 }),
    });
    try {
      await h.startAndEnterBattle();
      const battleId = (h.db.read().activeBattleLock as ActiveBattleLock).battleId;
      h.db.doc.activeBattleLock = undefined;
      h.db.doc.lastResolvedBattle = { battleId, runId: 'run-1', outcome: 'escape', resolvedAt: h.clock.now };
      const writesBefore = h.db.writes;

      await h.api.handleAnswer(1);
      h.render();
      await h.api.nextQuestion();
      await h.settle();

      assert.equal(h.db.writes, writesBefore);
      assert.equal(h.db.read().gold, 100);
      assert.equal(h.api.isEscaping, true);
      assert.notEqual(h.api.mode, 'lose');
    } finally {
      h.dispose();
    }
  });

  await test('C06', 'C', 'Confirmed win followed by stale loss action preserves real win outcome', async () => {
    const h = createBattleHarness({
      initialCharacter: makeCharacter({ hp: 10, gold: 100 }),
      foe: makeFoe({ maxHp: 50, attackDamage: 20 }),
    });
    try {
      await h.startAndEnterBattle();
      const battleId = (h.db.read().activeBattleLock as ActiveBattleLock).battleId;
      h.db.doc.activeBattleLock = undefined;
      h.db.doc.lastResolvedBattle = { battleId, runId: 'run-1', outcome: 'win', resolvedAt: h.clock.now };

      await h.api.handleAnswer(1);
      h.render();
      await h.api.nextQuestion();
      await h.settle();

      assert.equal(h.api.mode, 'win');
      assert.equal(h.api.victoryWithoutDetails, true);
      assert.equal(h.db.read().gold, 100);
    } finally {
      h.dispose();
    }
  });

  await test('C07', 'C', 'Confirmed loss followed by stale win action shows no fake rewards', async () => {
    const h = createBattleHarness({ initialCharacter: makeCharacter({ gold: 100 }) });
    try {
      await h.startAndEnterBattle();
      const battleId = (h.db.read().activeBattleLock as ActiveBattleLock).battleId;
      h.db.doc.activeBattleLock = undefined;
      h.db.doc.lastResolvedBattle = { battleId, runId: 'run-1', outcome: 'loss', resolvedAt: h.clock.now };

      await h.defeatFoeReadyForWin();
      await h.api.nextQuestion();
      await h.settle();

      assert.equal(h.api.mode, 'lose');
      assert.equal(h.api.xpReward, 0);
      assert.equal(h.api.goldReward, 0);
      assert.equal(h.db.read().gold, 100);
    } finally {
      h.dispose();
    }
  });

  await test('C08', 'C', 'Marker with different battleId does not confirm current resolution', async () => {
    const tx = buildBattleResolutionTransaction(
      {
        runId: 'run-1',
        lastResolvedBattle: { battleId: 'other-battle', runId: 'run-1', outcome: 'win', resolvedAt: 10 },
      },
      {
        battleId: 'current-battle',
        expectedRunId: 'run-1',
        outcome: 'win',
        updates: {},
        buildDeleteField: del,
        serverTimestamp: () => SERVER_TS,
      }
    );
    assert.equal(tx.ok, false);
    if (!tx.ok) assert.equal(tx.result.status, 'ownership_lost');
  });

  await test('C09', 'C', 'Marker with different runId does not confirm current resolution', async () => {
    const tx = buildBattleResolutionTransaction(
      {
        runId: 'run-1',
        lastResolvedBattle: { battleId: 'b1', runId: 'run-old', outcome: 'win', resolvedAt: 10 },
      },
      {
        battleId: 'b1',
        expectedRunId: 'run-1',
        outcome: 'win',
        updates: {},
        buildDeleteField: del,
        serverTimestamp: () => SERVER_TS,
      }
    );
    assert.equal(tx.ok, false);
    if (!tx.ok) assert.equal(tx.result.status, 'ownership_lost');
  });

  await test('C10', 'C', 'Missing lock without valid marker is never interpreted as saved success', async () => {
    const status = evaluateBattleStatusSnapshot({ runId: 'run-1' }, { battleId: 'b1', expectedRunId: 'run-1' });
    assert.equal(status.status, 'ownership_lost');
    const h = createBattleHarness({ initialCharacter: makeCharacter() });
    try {
      await h.startAndEnterBattle();
      h.db.doc.activeBattleLock = undefined;
      await h.defeatFoeReadyForWin();
      await h.api.nextQuestion();
      await h.settle();
      assert.equal(h.api.mode, 'ownership_lost');
    } finally {
      h.dispose();
    }
  });

  await test('C11', 'C', 'Already-resolved resolution never rewrites inventory', async () => {
    const h = createBattleHarness({ initialCharacter: makeCharacter() });
    try {
      await h.startAndEnterBattle();
      const battleId = (h.db.read().activeBattleLock as ActiveBattleLock).battleId;
      h.db.doc.activeBattleLock = undefined;
      h.db.doc.inventory = [{ itemId: 'potion_small', instanceId: 'keep-me', obtainedAt: 1 }];
      h.db.doc.lastResolvedBattle = { battleId, runId: 'run-1', outcome: 'win', resolvedAt: h.clock.now };
      const writesBefore = h.db.writes;

      await h.defeatFoeReadyForWin();
      await h.api.nextQuestion();
      await h.settle();
      assert.equal(h.db.writes, writesBefore);
      assert.deepEqual(h.db.read().inventory.map((i) => i.instanceId), ['keep-me']);
    } finally {
      h.dispose();
    }
  });

  await test('C12', 'C', 'Already-resolved resolution never duplicates encounterWins', async () => {
    const h = createBattleHarness({ initialCharacter: makeCharacter() });
    try {
      await h.startAndEnterBattle();
      h.db.nextTxHook = async () => 'commit_then_throw';
      await h.defeatFoeReadyForWin();
      await h.api.nextQuestion();
      await h.settle();
      await h.api.handleRetryPendingSave();
      await h.settle();
      assert.equal(h.db.read().encounterWins?.['enc-1'], 1);
    } finally {
      h.dispose();
    }
  });

  await test('C13', 'C', 'Already-resolved resolution never regenerates random loot', async () => {
    const h = createBattleHarness({
      initialCharacter: makeCharacter(),
      encounter: makeEncounter({ winRewardItems: ['gem_reward'] }),
    });
    try {
      await h.startAndEnterBattle();
      h.db.nextTxHook = async () => 'commit_then_throw';
      await h.defeatFoeReadyForWin();
      await h.api.nextQuestion();
      await h.settle();
      const gemsAfterCommit = h.db.read().inventory.filter((i) => i.itemId === 'gem_reward');
      assert.equal(gemsAfterCommit.length, 1);

      await h.api.handleRetryPendingSave();
      await h.settle();
      const gemsAfterRetry = h.db.read().inventory.filter((i) => i.itemId === 'gem_reward');
      assert.equal(gemsAfterRetry.length, 1);
      assert.equal(gemsAfterRetry[0].instanceId, gemsAfterCommit[0].instanceId);
    } finally {
      h.dispose();
    }
  });

  await test('C14', 'C', 'Already-resolved resolution never duplicates Pokemáticos codes', async () => {
    const h = createBattleHarness({
      initialCharacter: makeCharacter({ pkmStudentId: 'STU-1' }),
      encounter: makeEncounter({ pkmActivityId: 'ACT-1' }),
    });
    try {
      await h.startAndEnterBattle();
      h.db.nextTxHook = async () => 'commit_then_throw';
      await h.defeatFoeReadyForWin();
      await h.api.nextQuestion();
      await h.settle();
      const expectedCode = generatePkmRewardCode('STU-1', 'ACT-1');
      assert.equal(h.db.read().pkmAchievements?.['ACT-1']?.code, expectedCode);

      await h.api.handleRetryPendingSave();
      await h.settle();
      assert.equal(Object.keys(h.db.read().pkmAchievements || {}).length, 1);
      assert.equal(h.db.read().pkmAchievements?.['ACT-1']?.code, expectedCode);
    } finally {
      h.dispose();
    }
  });

  await test('C15', 'C', 'Escape with pre-commit failure recovers safely to battle without resetting timer', async () => {
    const h = createBattleHarness({ initialCharacter: makeCharacter() });
    try {
      await h.startAndEnterBattle();
      h.clock.advance(10_000);
      h.render();
      const timeBefore = h.api.timeLeft;
      assert.ok(timeBefore <= 21 && timeBefore >= 19, `expected ~20s left, got ${timeBefore}`);

      h.api.setShowEscapeConfirm(true);
      h.render();
      h.db.nextTxHook = async () => 'throw_before_commit';
      await h.api.executeEscape(h.api.activeEscapeConfirm);
      await h.settle();

      assert.equal(h.api.mode, 'battle');
      assert.equal(h.api.isEscaping, false);
      assert.ok(h.api.timeLeft <= timeBefore, `timer must not reset (before=${timeBefore}, after=${h.api.timeLeft})`);
      assert.ok(h.api.timeLeft > 0);
    } finally {
      h.dispose();
    }
  });

  await test('C16', 'C', 'Escape with unknown result blocks generating an incompatible victory', async () => {
    const h = createBattleHarness({ initialCharacter: makeCharacter() });
    try {
      await h.startAndEnterBattle();
      h.api.setShowEscapeConfirm(true);
      h.render();
      h.db.nextTxHook = async () => 'throw_before_commit';
      h.db.nextServerReadError = new Error('Offline during check');

      await h.api.executeEscape(h.api.activeEscapeConfirm);
      await h.settle();

      assert.equal(h.api.mode, 'checking_result');
      assert.equal(h.api.battleResultCheckFailed, true);

      // Attempting to answer while result is uncertain must be ignored
      await h.api.handleAnswer(0);
      await h.api.nextQuestion();
      await h.settle();
      assert.equal(h.api.mode, 'checking_result');
      assert.equal(h.db.read().encounterWins?.['enc-1'] ?? 0, 0);
    } finally {
      h.dispose();
    }
  });

  await test('C17', 'C', 'Confirmed win without matching payload hides fabricated rewards', async () => {
    const h = createBattleHarness({ initialCharacter: makeCharacter() });
    try {
      await h.startAndEnterBattle();
      const battleId = (h.db.read().activeBattleLock as ActiveBattleLock).battleId;
      h.db.doc.activeBattleLock = undefined;
      h.db.doc.lastResolvedBattle = { battleId, runId: 'run-1', outcome: 'win', resolvedAt: h.clock.now };

      // Trigger via renewal (no pending win payload available)
      h.clock.advance(BATTLE_LOCK_RENEW_INTERVAL_MS);
      await h.settle();

      assert.equal(h.api.mode, 'win');
      assert.equal(h.api.victoryWithoutDetails, true);
      assert.equal(h.api.xpReward, 0);
      assert.equal(h.api.goldReward, 0);
      assert.equal(BATTLE_VICTORY_SAVED_NO_DETAILS_MSG, 'Your victory was saved. Your character has been updated.');
    } finally {
      h.dispose();
    }
  });

  await test('C18', 'C', 'Connection error during check stays retryable via Check again', async () => {
    const h = createBattleHarness({ initialCharacter: makeCharacter() });
    try {
      await h.startAndEnterBattle();
      h.api.setShowEscapeConfirm(true);
      h.render();
      h.db.nextTxHook = async () => 'commit_then_throw';
      h.db.nextServerReadError = new Error('Network down');

      await h.api.executeEscape(h.api.activeEscapeConfirm);
      await h.settle();
      assert.equal(h.api.mode, 'checking_result');
      assert.equal(h.api.battleResultCheckFailed, true);
      assert.equal(BATTLE_RESULT_CHECKING_MSG, 'Checking your battle result...');
      assert.equal(BATTLE_RESULT_UNCONFIRMED_MSG, "We couldn't confirm your battle result. Check your connection and try again.");
      assert.equal(BATTLE_RESULT_CHECK_AGAIN_LABEL, 'Check again');

      // Retry succeeds and discovers confirmed escape
      h.api.handleCheckBattleResult();
      await h.settle();
      assert.equal(h.api.isEscaping, true);
      assert.equal(h.api.msg, BATTLE_ESCAPE_CONFIRMED_MSG);
    } finally {
      h.dispose();
    }
  });

  /* ======================================================================== */
  /*  GRUPO D — RENOVACIÓN Y RECUPERACIÓN (D01–D12)                           */
  /* ======================================================================== */

  await test('D01', 'D', 'Renewal during save_error detects confirmed win instead of ownership_lost', async () => {
    const h = createBattleHarness({ initialCharacter: makeCharacter({ gold: 99 }) });
    try {
      await h.startAndEnterBattle();
      h.db.nextTxHook = async () => 'commit_then_throw';
      await h.defeatFoeReadyForWin();
      await h.api.nextQuestion();
      await h.settle();
      assert.equal(h.api.mode, 'save_error');

      h.clock.advance(BATTLE_LOCK_RENEW_INTERVAL_MS);
      await h.settle();

      assert.equal(h.api.mode, 'win');
      assert.equal(h.api.victoryWithoutDetails, false);
      assert.equal(h.api.xpReward, 12);
      assert.equal(h.api.goldReward, 12);
      assert.equal(h.db.read().gold, 111);
    } finally {
      h.dispose();
    }
  });

  await test('D02', 'D', 'Renewal during save_error detects confirmed loss instead of ownership_lost', async () => {
    const h = createBattleHarness({
      initialCharacter: makeCharacter({ hp: 10, gold: 100 }),
      foe: makeFoe({ maxHp: 50, attackDamage: 20 }),
    });
    try {
      await h.startAndEnterBattle();
      h.db.nextTxHook = async () => 'commit_then_throw';
      await h.api.handleAnswer(1);
      h.render();
      await h.api.nextQuestion();
      await h.settle();
      assert.equal(h.api.mode, 'save_error');

      h.clock.advance(BATTLE_LOCK_RENEW_INTERVAL_MS);
      await h.settle();

      assert.equal(h.api.mode, 'lose');
      assert.equal(h.db.read().gold, 80);
    } finally {
      h.dispose();
    }
  });

  await test('D03', 'D', 'Renewal after confirmed escape does not misclassify as ownership_lost', async () => {
    const h = createBattleHarness({ initialCharacter: makeCharacter() });
    try {
      await h.startAndEnterBattle();
      const battleId = (h.db.read().activeBattleLock as ActiveBattleLock).battleId;
      h.db.doc.activeBattleLock = undefined;
      h.db.doc.lastResolvedBattle = { battleId, runId: 'run-1', outcome: 'escape', resolvedAt: h.clock.now };

      h.clock.advance(BATTLE_LOCK_RENEW_INTERVAL_MS);
      await h.settle();

      assert.notEqual(h.api.mode, 'ownership_lost');
      assert.equal(h.api.isEscaping, true);
      assert.equal(h.api.msg, BATTLE_ESCAPE_CONFIRMED_MSG);
    } finally {
      h.dispose();
    }
  });

  await test('D04', 'D', 'Simultaneous renewal during win resolution does not clobber win transition', async () => {
    const txDeferred = createDeferred<void>();
    const h = createBattleHarness({ initialCharacter: makeCharacter() });
    try {
      await h.startAndEnterBattle();
      h.db.nextTxHook = async ({ isResolution }) => {
        if (isResolution) await txDeferred.promise;
        return 'proceed';
      };
      await h.defeatFoeReadyForWin();
      const winPromise = h.api.nextQuestion();
      await flushMicrotasks(2);

      // Fire renewal while win is in flight
      h.clock.advance(BATTLE_LOCK_RENEW_INTERVAL_MS);
      await flushMicrotasks(3);
      txDeferred.resolve();
      await winPromise;
      await h.settle();

      assert.equal(h.api.mode, 'win');
      assert.equal(h.db.read().gold, 111);
    } finally {
      h.dispose();
    }
  });

  await test('D05', 'D', 'Simultaneous renewal during loss resolution does not clobber loss transition', async () => {
    const txDeferred = createDeferred<void>();
    const h = createBattleHarness({
      initialCharacter: makeCharacter({ hp: 10, gold: 100 }),
      foe: makeFoe({ maxHp: 50, attackDamage: 20 }),
    });
    try {
      await h.startAndEnterBattle();
      h.db.nextTxHook = async ({ isResolution }) => {
        if (isResolution) await txDeferred.promise;
        return 'proceed';
      };
      await h.api.handleAnswer(1);
      h.render();
      const lossPromise = h.api.nextQuestion();
      await flushMicrotasks(2);

      h.clock.advance(BATTLE_LOCK_RENEW_INTERVAL_MS);
      await flushMicrotasks(3);
      txDeferred.resolve();
      await lossPromise;
      await h.settle();

      assert.equal(h.api.mode, 'lose');
      assert.equal(h.db.read().gold, 80);
    } finally {
      h.dispose();
    }
  });

  await test('D06', 'D', 'Simultaneous renewal during escape resolution does not clobber escape transition', async () => {
    const txDeferred = createDeferred<void>();
    const h = createBattleHarness({ initialCharacter: makeCharacter() });
    try {
      await h.startAndEnterBattle();
      h.api.setShowEscapeConfirm(true);
      h.render();
      h.db.nextTxHook = async ({ isResolution }) => {
        if (isResolution) await txDeferred.promise;
        return 'proceed';
      };
      const escPromise = h.api.executeEscape(h.api.activeEscapeConfirm);
      await flushMicrotasks(2);

      h.clock.advance(BATTLE_LOCK_RENEW_INTERVAL_MS);
      await flushMicrotasks(3);
      txDeferred.resolve();
      await escPromise;
      await h.settle();

      assert.equal(h.api.isEscaping, true);
      assert.equal(h.api.msg, BATTLE_ESCAPE_CONFIRMED_MSG);
    } finally {
      h.dispose();
    }
  });

  await test('D07', 'D', 'Stale renewal from Battle A does not affect Battle B', async () => {
    const h = createBattleHarness({ initialCharacter: makeCharacter() });
    try {
      await h.startAndEnterBattle();
      await h.defeatFoeReadyForWin();
      await h.api.nextQuestion();
      await h.settle();

      h.api.handleFightAgain();
      await h.settle();
      h.api.handleStartBattle();
      h.render();
      const lockB = (h.db.read().activeBattleLock as ActiveBattleLock).battleId;

      const staleRenew = buildRenewBattleLockTransaction(h.db.read() as unknown as Record<string, unknown>, {
        battleId: 'battle-old-A',
        expectedRunId: 'run-1',
        serverTimestamp: () => SERVER_TS,
      });
      assert.equal(staleRenew.ok, false);
      assert.equal((h.db.read().activeBattleLock as ActiveBattleLock).battleId, lockB);
      assert.equal(h.api.mode, 'battle');
    } finally {
      h.dispose();
    }
  });

  await test('D08', 'D', 'Transient renewal error preserves pending result on save_error', async () => {
    const h = createBattleHarness({ initialCharacter: makeCharacter() });
    try {
      await h.startAndEnterBattle();
      h.db.nextTxHook = async () => 'throw_before_commit';
      await h.defeatFoeReadyForWin();
      await h.api.nextQuestion();
      await h.settle();
      assert.equal(h.api.mode, 'save_error');

      // Fail renewal transiently
      h.db.nextTxHook = async () => 'throw_before_commit';
      h.clock.advance(BATTLE_LOCK_RENEW_INTERVAL_MS);
      await h.settle();
      assert.equal(h.api.mode, 'save_error');
      assert.equal(h.api.pendingSaveOutcome, 'win');

      // Retry save still works
      await h.api.handleRetryPendingSave();
      await h.settle();
      assert.equal(h.api.mode, 'win');
    } finally {
      h.dispose();
    }
  });

  await test('D09', 'D', 'True ownership_lost without marker retains R5 recovery screen copy', async () => {
    const h = createBattleHarness({ initialCharacter: makeCharacter() });
    try {
      await h.startAndEnterBattle();
      h.db.doc.activeBattleLock = undefined;
      h.clock.advance(BATTLE_LOCK_RENEW_INTERVAL_MS);
      await h.settle();
      assert.equal(h.api.mode, 'ownership_lost');
      assert.equal(BATTLE_LOCK_LOST_TITLE, 'This battle is no longer active');
      assert.equal(BATTLE_LOCK_LOST_MSG, 'This battle is no longer active. Your latest character data will be loaded.');
    } finally {
      h.dispose();
    }
  });

  await test('D10', 'D', 'Completing recovery stops the renewal interval', async () => {
    const h = createBattleHarness({ initialCharacter: makeCharacter() });
    try {
      await h.startAndEnterBattle();
      h.db.nextTxHook = async () => 'commit_then_throw';
      await h.defeatFoeReadyForWin();
      await h.api.nextQuestion();
      await h.settle();
      assert.equal(h.api.mode, 'save_error');

      await h.api.handleRetryPendingSave();
      await h.settle();
      assert.equal(h.api.mode, 'win');
      const writesAfterWin = h.db.writes;

      h.clock.advance(BATTLE_LOCK_RENEW_INTERVAL_MS * 3);
      await h.settle();
      assert.equal(h.db.writes, writesAfterWin, 'no renewal writes after recovery completes');
    } finally {
      h.dispose();
    }
  });

  await test('D11', 'D', 'Simultaneous late commit and Retry Save yield exactly one effective resolution', async () => {
    const h = createBattleHarness({ initialCharacter: makeCharacter({ gold: 99 }) });
    try {
      await h.startAndEnterBattle();
      h.db.nextTxHook = async () => 'commit_then_throw';
      await h.defeatFoeReadyForWin();
      await h.api.nextQuestion();
      await h.settle();
      assert.equal(h.api.mode, 'save_error');

      // Fire two Retry Save calls concurrently
      await Promise.all([h.api.handleRetryPendingSave(), h.api.handleRetryPendingSave()]);
      await h.settle();

      assert.equal(h.api.mode, 'win');
      assert.equal(h.db.read().gold, 111);
      assert.equal(h.db.read().encounterWins?.['enc-1'], 1);
    } finally {
      h.dispose();
    }
  });

  await test('D12', 'D', 'Recovering an earlier resolution never modifies a new battle lock', async () => {
    const h = createBattleHarness({ initialCharacter: makeCharacter() });
    try {
      await h.startAndEnterBattle();
      const lockA = (h.db.read().activeBattleLock as ActiveBattleLock).battleId;
      h.db.doc.lastResolvedBattle = { battleId: lockA, runId: 'run-1', outcome: 'win', resolvedAt: h.clock.now };
      h.db.doc.activeBattleLock = {
        battleId: 'battle-new-B',
        runId: 'run-1',
        encounterId: 'enc-1',
        acquiredAt: h.clock.now,
        renewedAt: h.clock.now,
      };

      const renewRes = buildRenewBattleLockTransaction(h.db.read() as unknown as Record<string, unknown>, {
        battleId: lockA,
        expectedRunId: 'run-1',
        serverTimestamp: () => SERVER_TS,
      });
      assert.equal(renewRes.ok, false);
      if (!renewRes.ok) assert.equal(renewRes.reason, 'already_resolved');
      assert.equal((h.db.read().activeBattleLock as ActiveBattleLock).battleId, 'battle-new-B');
    } finally {
      h.dispose();
    }
  });

  /* ======================================================================== */
  /*  GRUPO E — REGRESIONES GENERALES (E01–E10)                               */
  /* ======================================================================== */

  await test('E01', 'E', 'First victory with pending progression keeps Fight Again blocked', async () => {
    const h = createBattleHarness({
      initialCharacter: makeCharacter(),
      encounter: makeEncounter({ winRewardStoryFlag: 'flag_unlock_1' }),
    });
    try {
      await h.startAndEnterBattle();
      await h.defeatFoeReadyForWin();
      await h.api.nextQuestion();
      await h.settle();
      assert.equal(h.api.mode, 'win');
      assert.equal(h.api.fightAgainBlocked, true);
      assert.ok(h.db.read().pendingProgressionFlags?.includes('flag_unlock_1'));

      h.api.handleFightAgain();
      await h.settle();
      assert.equal(h.api.mode, 'win');
    } finally {
      h.dispose();
    }
  });

  await test('E02', 'E', 'Second victory allows Fight Again', async () => {
    const h = createBattleHarness({
      initialCharacter: makeCharacter({ encounterWins: { 'enc-1': 1 }, storyFlags: ['flag_unlock_1'] }),
      encounter: makeEncounter({ winRewardStoryFlag: 'flag_unlock_1' }),
    });
    try {
      await h.startAndEnterBattle();
      await h.defeatFoeReadyForWin();
      await h.api.nextQuestion();
      await h.settle();
      assert.equal(h.api.mode, 'win');
      assert.equal(h.api.fightAgainBlocked, false);
    } finally {
      h.dispose();
    }
  });

  await test('E03', 'E', 'Third victory allows Fight Again', async () => {
    const h = createBattleHarness({
      initialCharacter: makeCharacter({ encounterWins: { 'enc-1': 2 }, storyFlags: ['flag_unlock_1'] }),
      encounter: makeEncounter({ winRewardStoryFlag: 'flag_unlock_1' }),
    });
    try {
      await h.startAndEnterBattle();
      await h.defeatFoeReadyForWin();
      await h.api.nextQuestion();
      await h.settle();
      assert.equal(h.api.mode, 'win');
      assert.equal(h.api.fightAgainBlocked, false);
    } finally {
      h.dispose();
    }
  });

  await test('E04', 'E', 'Defeat unlocks no progression flags', async () => {
    const h = createBattleHarness({
      initialCharacter: makeCharacter({ hp: 10 }),
      foe: makeFoe({ maxHp: 50, attackDamage: 20 }),
      encounter: makeEncounter({ winRewardStoryFlag: 'flag_unlock_never' }),
    });
    try {
      await h.startAndEnterBattle();
      await h.api.handleAnswer(1);
      h.render();
      await h.api.nextQuestion();
      await h.settle();
      assert.equal(h.api.mode, 'lose');
      assert.equal(h.db.read().storyFlags.length, 0);
      assert.equal(h.db.read().pendingProgressionFlags?.length ?? 0, 0);
    } finally {
      h.dispose();
    }
  });

  await test('E05', 'E', 'Escape grants no victory rewards', async () => {
    const h = createBattleHarness({
      initialCharacter: makeCharacter({ gold: 99, xp: 5 }),
      encounter: makeEncounter({ winRewardXp: 50, winRewardGold: 50, winRewardStoryFlag: 'flag_esc' }),
    });
    try {
      await h.startAndEnterBattle();
      h.api.setShowEscapeConfirm(true);
      h.render();
      await h.api.executeEscape(h.api.activeEscapeConfirm);
      await h.settle();
      assert.equal(h.db.read().gold, 99);
      assert.equal(h.db.read().xp, 5);
      assert.equal(h.db.read().encounterWins?.['enc-1'] ?? 0, 0);
      assert.equal(h.db.read().pendingProgressionFlags?.length ?? 0, 0);
    } finally {
      h.dispose();
    }
  });

  await test('E06', 'E', 'Shop and inventory lock protection remains enforced during active battle', async () => {
    const nowMs = 1_700_000_000_000;
    const check = checkBattleLockForExternalOp(
      { activeBattleLock: { battleId: 'b-active', runId: 'run-1', encounterId: 'enc-1', acquiredAt: nowMs, renewedAt: nowMs } },
      { nowMs }
    );
    assert.equal(check.allowed, false);
    if (!check.allowed) assert.equal(check.reason, 'battle_in_progress');
  });

  await test('E07', 'E', 'Abandoned expired lock recovery remains functional', async () => {
    const acquiredAt = 1_700_000_000_000;
    const nowMs = acquiredAt + BATTLE_LOCK_TTL_MS + 1000;
    const acquire = buildAcquireBattleLockTransaction(
      {
        hp: 100,
        inventory: [],
        activeBattleLock: { battleId: 'b-old', runId: 'run-1', encounterId: 'enc-1', acquiredAt, renewedAt: acquiredAt },
      },
      { battleId: 'b-new', encounterId: 'enc-1', expectedRunId: 'run-1', serverTimestamp: () => SERVER_TS, nowMs }
    );
    assert.equal(acquire.ok, true);
    if (acquire.ok) {
      assert.equal(acquire.result.replacedExpiredLock, true);
      assert.equal(acquire.result.battleId, 'b-new');
    }
  });

  await test('E08', 'E', 'Question timer is not reset by battle lock renewal', async () => {
    const h = createBattleHarness({ initialCharacter: makeCharacter() });
    try {
      await h.startAndEnterBattle();
      h.clock.advance(12_000);
      h.render();
      const before = h.api.timeLeft;
      h.clock.advance(BATTLE_LOCK_RENEW_INTERVAL_MS - 12_000);
      await h.settle();
      // Even right before expiry, timer ran strictly by wall clock, never reset to 30
      assert.ok(before < 30);
      assert.equal(h.api.timeLeft, 0);
    } finally {
      h.dispose();
    }
  });

  await test('E09', 'E', 'Missing story HTTP JSON null response remains handled properly', async () => {
    const r = classifyStoryLookupResponse(null);
    assert.equal(r.status, 'none');
  });

  await test('E10', 'E', 'Accidental prompt files no longer exist in public/assets/aistudio/', async () => {
    const base = path.resolve(process.cwd(), 'public/assets/aistudio');
    assert.equal(fs.existsSync(path.join(base, 'Paste_December_28__2026_-_8_55PM_0ce0eaaa')), false);
    assert.equal(fs.existsSync(path.join(base, 'Paste_December_29__2026_-_9_59AM_6400d4cc')), false);
    assert.equal(fs.existsSync(path.join(base, 'Paste_December_29__2026_-_11_21AM_468fb813')), false);
    assert.equal(fs.existsSync(path.join(base, 'Paste_December_30__2026_-_11_48AM_daccb7b3')), false);
    // Generic check: reject any Paste_* file containing development prompt markers
    const entries = fs.readdirSync(base);
    const promptPattern = /\b(FASE F\d|CURRENT BASELINE|STRICT SCOPE|DO NOT MODIFY|OBJECTIVE AND DEVELOPMENT PHILOSOPHY|MathQuest — Dungeons and Papers)\b/i;
    const accidentalPrompts = entries.filter((name) => {
      if (!name.startsWith('Paste_')) return false;
      const fullPath = path.join(base, name);
      if (!fs.statSync(fullPath).isFile()) return false;
      const sample = fs.readFileSync(fullPath, 'utf8').slice(0, 4096);
      return promptPattern.test(sample);
    });
    assert.deepEqual(accidentalPrompts, [], `Unexpected prompt files in public/assets/aistudio/: ${accidentalPrompts.join(', ')}`);
    // Legitimate assets remain intact
    assert.equal(fs.existsSync(path.join(base, 'EXTERNAL-APP-INTEGRATION-GUIDE_6d173f86.md')), true);
    assert.equal(fs.existsSync(path.join(base, 'Grabacio_n_de_pantalla_2026-10-19_a_las_22.26.27_937c00f7.mov')), true);
  });

  const passed = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\nF1.3-B-R5.1 Summary: ${passed} passed, ${failed} failed (total ${results.length})`);
  if (failed > 0) {
    process.exitCode = 1;
  }
}

void run();
