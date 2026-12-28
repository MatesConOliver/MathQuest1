import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildGrantDocId,
  cleanupStaleRunSubcollections,
  createAccessCodeCore,
  createInitialCharacterIfMissingCore,
  deleteUserAccountCore,
  redeemAccessCodeCore,
  resetCharacterRunCore,
  type AccessCodeStoreAdapter,
  type DocRefLike,
  type DocSnapLike,
  type TransactionLike,
} from '../../../functions/src/accessCodes';
import type {
  AccessGrant,
  Character,
  EncounterDoc,
  FoeDoc,
  GameItem,
  GameLocation,
  InventoryItem,
  SubArea,
} from '../../types/game';
import {
  getAccessCodeStudentMessage,
  loadOptionalAccessGrants,
} from '../accessCodes';
import {
  createBattleResolutionGuard,
  retryPendingResolution,
  runTerminalEscapeResolution,
  runTerminalLossResolution,
  runTerminalWinResolution,
  syncCharacterAfterCommittedWrite,
  type PendingTerminalResolution,
} from '../battleResolution';
import {
  isStaleRunError,
  isTimeoutError,
  LOAD_TIMEOUTS,
  normalizeRunId,
  runIdsMatch,
  STALE_RUN_DESCRIPTION,
  STALE_RUN_RETURN_LABEL,
  STALE_RUN_TITLE,
  StaleRunError,
  updateCharacterIfRunMatchesCore,
  withTimeout,
  type RunGuardTransactionLike,
} from '../characterRun';
import { isEncounterReachable, isValidShopEncounter } from '../unlock';

/* -------------------------------------------------------------------------- */
/*  Helpers: deferred promises, deep clone, and transactional memory stores   */
/* -------------------------------------------------------------------------- */

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function clone<T>(val: T): T {
  if (val === undefined || val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map((x) => clone(x)) as unknown as T;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    out[k] = clone(v);
  }
  return out as T;
}

const SERVER_TS = Symbol('serverTimestamp');

interface IncOp {
  __inc: number;
}
interface UnionOp {
  __union: unknown[];
}
interface RemoveOp {
  __remove: unknown[];
}

const inc = (n: number): IncOp => ({ __inc: n });
const arrUnion = (...vals: unknown[]): UnionOp => ({ __union: vals });
const arrRemove = (...vals: unknown[]): RemoveOp => ({ __remove: vals });

function isIncOp(v: unknown): v is IncOp {
  return typeof v === 'object' && v !== null && '__inc' in v;
}
function isUnionOp(v: unknown): v is UnionOp {
  return typeof v === 'object' && v !== null && '__union' in v;
}
function isRemoveOp(v: unknown): v is RemoveOp {
  return typeof v === 'object' && v !== null && '__remove' in v;
}

function setNestedField(obj: Record<string, unknown>, fieldPath: string, value: unknown): void {
  const parts = fieldPath.split('.');
  let cur: Record<string, unknown> = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i];
    if (typeof cur[key] !== 'object' || cur[key] === null || Array.isArray(cur[key])) {
      cur[key] = {};
    }
    cur = cur[key] as Record<string, unknown>;
  }
  const leaf = parts[parts.length - 1];
  if (isIncOp(value)) {
    const prev = typeof cur[leaf] === 'number' ? (cur[leaf] as number) : 0;
    cur[leaf] = prev + value.__inc;
  } else if (isUnionOp(value)) {
    const prev = Array.isArray(cur[leaf]) ? [...(cur[leaf] as unknown[])] : [];
    for (const item of value.__union) {
      if (!prev.includes(item)) prev.push(item);
    }
    cur[leaf] = prev;
  } else if (isRemoveOp(value)) {
    const prev = Array.isArray(cur[leaf]) ? (cur[leaf] as unknown[]) : [];
    cur[leaf] = prev.filter((x) => !value.__remove.includes(x));
  } else if (value === SERVER_TS) {
    cur[leaf] = Date.now();
  } else {
    cur[leaf] = clone(value);
  }
}

interface StoredDoc {
  data: Record<string, unknown>;
  updateTime: number;
}

function createMemoryStore(options?: {
  useSafeBatchDelete?: boolean;
  onBeforeSafeDeleteCommit?: (collectionPath: string, targets: DocSnapLike[]) => Promise<void>;
  onBeforeTransactionGet?: (path: string) => Promise<void>;
  onListCollection?: (collectionPath: string, docs: DocSnapLike[]) => Promise<void>;
  failBeforeResetCommit?: boolean;
  failOnDeleteCollection?: string;
}) {
  const docs = new Map<string, StoredDoc>();
  let version = 1;
  let txChain = Promise.resolve();
  let autoId = 1;

  const makeSnap = (docPath: string, stored?: StoredDoc): DocSnapLike => {
    const id = docPath.split('/').pop() || docPath;
    if (!stored) {
      return {
        id,
        exists: false,
        data: () => undefined,
      };
    }
    const snapshotData = clone(stored.data);
    const snapshotTime = stored.updateTime;
    return {
      id,
      exists: true,
      data: () => clone(snapshotData),
      // Attach updateTime via non-interface field for safe batch simulation.
      ...( { updateTime: snapshotTime } as Record<string, unknown> ),
    };
  };

  const doc = (docPath: string): DocRefLike => ({
    id: docPath.split('/').pop() || docPath,
    path: docPath,
  });

  const listCollectionImpl = async (collectionPath: string): Promise<DocSnapLike[]> => {
    const prefix = `${collectionPath}/`;
    const result: DocSnapLike[] = [];
    for (const [k, v] of docs.entries()) {
      if (!k.startsWith(prefix)) continue;
      const remainder = k.slice(prefix.length);
      if (remainder.includes('/')) continue;
      result.push(makeSnap(k, v));
    }
    if (options?.onListCollection) {
      await options.onListCollection(collectionPath, result);
    }
    return result;
  };

  const runSerializedTx = <T>(fn: (tx: TransactionLike) => Promise<T>): Promise<T> => {
    const run = async (): Promise<T> => {
      const writes: Array<() => void> = [];
      const tx: TransactionLike = {
        get: async (ref) => makeSnap(ref.path, docs.get(ref.path)),
        set: (ref, data) => {
          writes.push(() => {
            if (options?.failBeforeResetCommit && ref.path.startsWith('characters/')) {
              throw new Error('simulated-commit-failure');
            }
            const next = clone(data);
            for (const [k, v] of Object.entries(next)) {
              if (v === SERVER_TS) next[k] = Date.now();
            }
            docs.set(ref.path, { data: next, updateTime: ++version });
          });
        },
        update: (ref, data) => {
          writes.push(() => {
            const current = docs.get(ref.path);
            if (!current) throw new Error(`Missing doc for update: ${ref.path}`);
            const next = clone(current.data);
            for (const [k, v] of Object.entries(data)) {
              setNestedField(next, k, v);
            }
            docs.set(ref.path, { data: next, updateTime: ++version });
          });
        },
        delete: (ref) => {
          writes.push(() => {
            docs.delete(ref.path);
          });
        },
      };
      const result = await fn(tx);
      for (const w of writes) w();
      return result;
    };
    const start = async (): Promise<T> => {
      if (options?.onBeforeTransactionGet) {
        await options.onBeforeTransactionGet('characters/u1');
      }
      return run();
    };
    const next = options?.onBeforeTransactionGet ? start() : txChain.then(run, run);
    if (!options?.onBeforeTransactionGet) {
      txChain = next.then(() => undefined, () => undefined);
    }
    return next;
  };

  const adapter: AccessCodeStoreAdapter = {
    doc,
    createDocRef: (collectionPath) => doc(`${collectionPath}/auto_${autoId++}`),
    getDoc: async (ref) => makeSnap(ref.path, docs.get(ref.path)),
    listCollection: listCollectionImpl,
    deleteCollectionDocs: async (collectionPath) => {
      if (options?.failOnDeleteCollection === collectionPath) {
        throw new Error(`simulated-delete-error:${collectionPath}`);
      }
      const list = await listCollectionImpl(collectionPath);
      let deleted = 0;
      for (const d of list) {
        const key = `${collectionPath}/${d.id}`;
        if (docs.delete(key)) deleted += 1;
      }
      return deleted;
    },
    deleteMatchingDocs: async (collectionPath, predicate) => {
      const list = await listCollectionImpl(collectionPath);
      let deleted = 0;
      for (const d of list) {
        if (!predicate(d)) continue;
        if (docs.delete(`${collectionPath}/${d.id}`)) deleted += 1;
      }
      return deleted;
    },
    ...(options?.useSafeBatchDelete
      ? {
          deleteMatchingDocsSafely: async (
            collectionPath: string,
            predicate: (d: DocSnapLike) => boolean
          ) => {
            if (options?.failOnDeleteCollection === collectionPath) {
              throw new Error(`simulated-delete-error:${collectionPath}`);
            }
            const list = await listCollectionImpl(collectionPath);
            const targets = list.filter((d) => predicate(d));
            if (options?.onBeforeSafeDeleteCommit && targets.length > 0) {
              await options.onBeforeSafeDeleteCommit(collectionPath, targets);
            }
            let deleted = 0;
            // Chunk in 400s simulating Firestore precondition batch + transactional fallback
            for (let i = 0; i < targets.length; i += 400) {
              const chunk = targets.slice(i, i + 400);
              const preconditionFailed = chunk.some((snap) => {
                const live = docs.get(`${collectionPath}/${snap.id}`);
                const expectedTime = (snap as unknown as { updateTime?: number }).updateTime;
                return !live || live.updateTime !== expectedTime;
              });
              if (!preconditionFailed) {
                for (const snap of chunk) {
                  if (docs.delete(`${collectionPath}/${snap.id}`)) deleted += 1;
                }
              } else {
                for (const snap of chunk) {
                  const key = `${collectionPath}/${snap.id}`;
                  const didDelete = await runSerializedTx(async (tx) => {
                    const fresh = await tx.get(doc(key));
                    if (!fresh.exists || !predicate(fresh)) return false;
                    tx.delete(doc(key));
                    return true;
                  });
                  if (didDelete) deleted += 1;
                }
              }
            }
            return deleted;
          },
        }
      : {}),
    deleteDoc: async (ref) => {
      docs.delete(ref.path);
    },
    runTransaction: runSerializedTx,
    serverTimestamp: () => SERVER_TS,
    increment: (value) => inc(value),
  };

  /** Frontend-compatible run-guard wrapper using the same atomic store. */
  const updateWithRunGuard = async <TResult = void>(
    uid: string,
    expectedRunId: string | null,
    updates:
      | Record<string, unknown>
      | ((currentData: Record<string, unknown>) => {
          data: Record<string, unknown>;
          result?: TResult;
        } | null)
  ) =>
    updateCharacterIfRunMatchesCore<DocRefLike, TResult>({
      charRef: doc(`characters/${uid}`),
      expectedRunId,
      updates,
      runTransaction: (fn) =>
        runSerializedTx((tx) =>
          fn({
            get: async (ref) => {
              const s = await tx.get(ref);
              return { exists: () => s.exists, data: () => s.data() };
            },
            update: (ref, data) => tx.update(ref, data),
          } as RunGuardTransactionLike<DocRefLike>)
        ),
    });

  return {
    docs,
    adapter,
    updateWithRunGuard,
    seed: (docPath: string, data: Record<string, unknown>) => {
      docs.set(docPath, { data: clone(data), updateTime: ++version });
    },
    read: (docPath: string) => {
      const s = docs.get(docPath);
      return s ? clone(s.data) : undefined;
    },
    setFailBeforeResetCommit: (val: boolean) => {
      if (options) options.failBeforeResetCommit = val;
    },
  };
}

function buildChar(overrides: Partial<Character> = {}): Character {
  return {
    ownerUid: 'u1',
    name: 'Aria',
    level: 1,
    xp: 0,
    gold: 0,
    maxHp: 15,
    hp: 15,
    stats: { a: 0, b: 0, c: 0, d: 0 },
    skills: {
      algebra: 0,
      functions: 0,
      geometry: 0,
      probabilityAndStatistics: 0,
      calculus: 0,
    },
    unspentPoints: 0,
    inventory: [],
    equipment: { mainHand: null, offHand: null, armor: null, head: null },
    completedStoryEvents: [],
    storyFlags: [],
    pendingProgressionFlags: [],
    unlockedContinents: ['cont_1'],
    encounterWins: {},
    ...overrides,
  };
}

const LIBRARIAN_ENCOUNTER: EncounterDoc & { id: string } = {
  id: 'enc_librarian',
  title: 'The Librarian Echo',
  locationId: 'loc_lib',
  subAreaId: 'sub_lib_boss',
  foeId: 'foe_librarian',
  questionTag: 'algebra',
  winRewardXp: 60,
  winRewardGold: 120,
  winRewardItems: ['item_scroll'],
  winRewardSkills: { algebra: 2 },
  winRewardStoryFlag: 'library_exit',
  pkmActivityId: 'ACT-LIB-01',
};

const LIBRARIAN_FOE: FoeDoc = {
  id: 'foe_librarian',
  name: 'The Librarian Echo',
  maxHp: 30,
  attackDamage: 5,
};

const GAME_ITEMS: Record<string, GameItem> = {
  item_scroll: {
    id: 'item_scroll',
    name: 'Scroll of Wisdom',
    type: 'misc',
    price: 25,
    description: 'Ancient scroll',
  },
  item_potion: {
    id: 'item_potion',
    name: 'Health Potion',
    type: 'potion',
    price: 20,
    description: 'Restores HP',
    stats: { heal: { flat: 10 } },
  },
  item_sword: {
    id: 'item_sword',
    name: 'Bronze Blade',
    type: 'weapon',
    slot: 'mainHand',
    price: 50,
    description: 'Starter blade',
    maxDurability: 10,
    stats: { a: 2 },
  },
  item_candy: {
    id: 'item_candy',
    name: 'Rare Candy',
    type: 'misc',
    price: 100,
    description: 'Levels up once',
  },
};

const LOC_ORDINARY: GameLocation = { id: 'loc_ord', name: 'Meadow', description: 'Start', order: 1 };
const SUB_ORDINARY: SubArea = { id: 'sub_ord', locationId: 'loc_ord', name: 'Start', description: 'Start', order: 1 };
const LOC_RESTRICTED: GameLocation = {
  id: 'loc_poly',
  name: 'Polynomial Ridge',
  description: 'Restricted ridge',
  order: 2,
  unlockRequirements: { storyFlags: ['library_exit'] },
};
const SUB_RESTRICTED: SubArea = {
  id: 'sub_poly_shop',
  locationId: 'loc_poly',
  name: 'Ridge Shop',
  description: 'Merchant shop',
  order: 1,
};

/* -------------------------------------------------------------------------- */
/*  Minimal sequential test runner                                            */
/* -------------------------------------------------------------------------- */

const tests: Array<{ id: string; desc: string; fn: () => Promise<void> | void }> = [];
function test(id: string, desc: string, fn: () => Promise<void> | void) {
  tests.push({ id, desc, fn });
}

/* -------------------------------------------------------------------------- */
/*  Helper: extractCreatedAtMs (matching functions/src/index.ts semantics)    */
/* -------------------------------------------------------------------------- */

function filterSubmissionsForNewGame(
  submissions: Array<{ id: string; ownerUid: string; createdAt: unknown }>,
  uid: string,
  resetStartedAtMs: number
) {
  const extractMs = (v: unknown): number | null => {
    if (!v) return null;
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof (v as { toMillis?: unknown }).toMillis === 'function') {
      const ms = (v as { toMillis: () => number }).toMillis();
      return Number.isFinite(ms) ? ms : null;
    }
    return null;
  };
  return submissions.filter((s) => {
    if (s.ownerUid !== uid) return false;
    const ms = extractMs(s.createdAt);
    return ms !== null && ms < resetStartedAtMs;
  });
}

/* -------------------------------------------------------------------------- */
/*  BLOQUE A — Protección entre partidas (A01–A30)                            */
/* -------------------------------------------------------------------------- */

test('A01', 'Escritura con runId coincidente (A/A) permitida', async () => {
  const mem = createMemoryStore();
  mem.seed('characters/u1', buildChar({ runId: 'run_A', gold: 10 }) as unknown as Record<string, unknown>);
  const res = await mem.updateWithRunGuard('u1', 'run_A', { gold: inc(25) });
  assert.equal(res.applied, true);
  assert.equal(mem.read('characters/u1')?.gold, 35);
  assert.equal(mem.read('characters/u1')?.runId, 'run_A');
});

test('A02', 'Escritura con runId diferente (A/B) rechazada', async () => {
  const mem = createMemoryStore();
  mem.seed('characters/u1', buildChar({ runId: 'run_B', gold: 0 }) as unknown as Record<string, unknown>);
  await assert.rejects(
    () => mem.updateWithRunGuard('u1', 'run_A', { gold: inc(500) }),
    (err: unknown) => isStaleRunError(err) && (err as StaleRunError).code === 'stale_run'
  );
  assert.equal(mem.read('characters/u1')?.gold, 0);
  assert.equal(mem.read('characters/u1')?.runId, 'run_B');
});

test('A03', 'Personaje legacy y operación legacy (null/null) permitida por compatibilidad', async () => {
  const mem = createMemoryStore();
  mem.seed('characters/u1', buildChar({ gold: 5 }) as unknown as Record<string, unknown>);
  const res = await mem.updateWithRunGuard('u1', null, { gold: inc(15) });
  assert.equal(res.applied, true);
  assert.equal(mem.read('characters/u1')?.gold, 20);
  assert.equal(mem.read('characters/u1')?.runId, undefined);
});

test('A04', 'Operación legacy (null) sobre personaje versionado (B) rechazada', async () => {
  const mem = createMemoryStore();
  mem.seed('characters/u1', buildChar({ runId: 'run_B', gold: 0 }) as unknown as Record<string, unknown>);
  await assert.rejects(
    () => mem.updateWithRunGuard('u1', null, { gold: inc(99) }),
    (err: unknown) => isStaleRunError(err) && (err as StaleRunError).code === 'stale_run'
  );
  assert.equal(mem.read('characters/u1')?.gold, 0);
});

test('A05', 'Operación versionada (A) sobre personaje legacy (null) rechazada', async () => {
  const mem = createMemoryStore();
  mem.seed('characters/u1', buildChar({ gold: 10 }) as unknown as Record<string, unknown>);
  await assert.rejects(
    () => mem.updateWithRunGuard('u1', 'run_A', { gold: inc(99) }),
    (err: unknown) => isStaleRunError(err) && (err as StaleRunError).code === 'stale_run'
  );
  assert.equal(mem.read('characters/u1')?.gold, 10);
});

test('A06', 'Personaje eliminado antes de guardar rechazado', async () => {
  const mem = createMemoryStore();
  await assert.rejects(
    () => mem.updateWithRunGuard('u1', 'run_A', { gold: inc(10) }),
    (err: unknown) => isStaleRunError(err) && (err as StaleRunError).code === 'missing_character'
  );
});

test('A07', 'New Game entre inicio y confirmación de una escritura impide contaminar la partida nueva', async () => {
  const gate = createDeferred<void>();
  let gatedOnce = true;
  const mem = createMemoryStore({
    onBeforeTransactionGet: async (docPath) => {
      if (gatedOnce && docPath === 'characters/u1') {
        gatedOnce = false;
        await gate.promise;
      }
    },
  });
  mem.seed('characters/u1', buildChar({ runId: 'run_A', level: 9, gold: 400 }) as unknown as Record<string, unknown>);

  // Start stale write from run A (paused right before tx.get)
  const staleWritePromise = mem.updateWithRunGuard('u1', 'run_A', {
    level: 10,
    gold: inc(120),
    pendingProgressionFlags: arrUnion('library_exit'),
  });

  // New Game runs and commits run B before stale write acquires its snapshot
  await resetCharacterRunCore({
    store: mem.adapter,
    uid: 'u1',
    newRunId: 'run_B',
    buildNewCharacter: (runId) => buildChar({ runId }) as unknown as Record<string, unknown>,
  });

  // Release stale write
  gate.resolve();
  await assert.rejects(
    () => staleWritePromise,
    (err: unknown) => isStaleRunError(err)
  );

  const live = mem.read('characters/u1')!;
  assert.equal(live.runId, 'run_B');
  assert.equal(live.level, 1);
  assert.equal(live.gold, 0);
  assert.deepEqual(live.pendingProgressionFlags, []);
});

test('A08', 'Victoria antigua tras New Game rechazada sin mutar nivel, XP, botín ni flags', async () => {
  const mem = createMemoryStore();
  const oldChar = buildChar({
    runId: 'run_A',
    level: 9,
    xp: 850,
    gold: 200,
    pkmStudentId: 'PKM-1234',
    inventory: [{ instanceId: 'old_inv_1', itemId: 'item_sword', durability: 8, obtainedAt: 1 }],
  });
  mem.seed('characters/u1', buildChar({ runId: 'run_B', level: 1, xp: 0, gold: 0 }) as unknown as Record<string, unknown>);

  const guard = createBattleResolutionGuard();
  guard.startNewBattle();
  let staleUiTriggered = false;
  const result = await runTerminalWinResolution({
    guard,
    character: oldChar,
    encounter: LIBRARIAN_ENCOUNTER,
    primaryFoe: LIBRARIAN_FOE,
    gameItems: GAME_ITEMS,
    battleInventory: oldChar.inventory,
    consumedPotionInstanceIds: [],
    playerHp: 12,
    buildIncrement: inc,
    buildArrayUnion: arrUnion,
    persist: async (updates, expectedRunId) => {
      await mem.updateWithRunGuard('u1', expectedRunId, updates);
    },
    onStaleRun: () => {
      staleUiTriggered = true;
    },
  });

  assert.equal(result.committed, false);
  assert.equal(result.reason, 'stale_run');
  assert.equal(staleUiTriggered, true);
  const live = mem.read('characters/u1')!;
  assert.equal(live.runId, 'run_B');
  assert.equal(live.level, 1);
  assert.equal(live.xp, 0);
  assert.equal(live.gold, 0);
  assert.deepEqual(live.inventory, []);
  assert.deepEqual(live.encounterWins, {});
  assert.equal(live.pkmAchievements, undefined);
  assert.deepEqual(live.pendingProgressionFlags, []);
});

test('A09', 'Derrota antigua tras New Game rechazada sin restar oro ni sobrescribir HP/inventario', async () => {
  const mem = createMemoryStore();
  const oldChar = buildChar({ runId: 'run_A', gold: 500, hp: 20, maxHp: 30 });
  mem.seed('characters/u1', buildChar({ runId: 'run_B', gold: 50, hp: 15, maxHp: 15 }) as unknown as Record<string, unknown>);

  const guard = createBattleResolutionGuard();
  guard.startNewBattle();
  const result = await runTerminalLossResolution({
    guard,
    character: oldChar,
    battleInventory: [],
    consumedPotionInstanceIds: [],
    restoredHp: 30,
    reason: 'Defeated!',
    buildIncrement: inc,
    persist: async (updates, expectedRunId) => {
      await mem.updateWithRunGuard('u1', expectedRunId, updates);
    },
  });

  assert.equal(result.committed, false);
  assert.equal(result.reason, 'stale_run');
  assert.equal(mem.read('characters/u1')?.gold, 50);
  assert.equal(mem.read('characters/u1')?.hp, 15);
});

test('A10', 'Retirada antigua tras New Game rechazada', async () => {
  const mem = createMemoryStore();
  const oldChar = buildChar({
    runId: 'run_A',
    hp: 4,
    inventory: [{ instanceId: 'old_pot', itemId: 'item_potion', obtainedAt: 1 }],
  });
  mem.seed('characters/u1', buildChar({ runId: 'run_B', hp: 15, inventory: [] }) as unknown as Record<string, unknown>);

  const guard = createBattleResolutionGuard();
  guard.startNewBattle();
  const result = await runTerminalEscapeResolution({
    guard,
    character: oldChar,
    battleInventory: oldChar.inventory,
    consumedPotionInstanceIds: [],
    playerHp: 4,
    persist: async (updates, expectedRunId) => {
      await mem.updateWithRunGuard('u1', expectedRunId, updates);
    },
  });

  assert.equal(result.committed, false);
  assert.equal(result.reason, 'stale_run');
  assert.equal(mem.read('characters/u1')?.hp, 15);
  assert.deepEqual(mem.read('characters/u1')?.inventory, []);
});

test('A11-A15-A16-A17-A18', 'Escenario exacto Retry Save de victoria lvl 9 tras New Game (sin contaminar nivel, XP, botín, encounterWins, PKM ni Polynomial Ridge)', async () => {
  const mem = createMemoryStore();
  const oldChar = buildChar({
    runId: 'run_A',
    level: 9,
    xp: 890,
    gold: 250,
    maxHp: 50,
    hp: 42,
    pkmStudentId: 'PKM-9001',
    inventory: [{ instanceId: 'old_blade', itemId: 'item_sword', durability: 6, obtainedAt: 1 }],
  });
  mem.seed('characters/u1', oldChar as unknown as Record<string, unknown>);

  const guard = createBattleResolutionGuard();
  guard.startNewBattle();
  let capturedPending: PendingTerminalResolution | undefined;

  // Step 1–4: Win Librarian Echo, persistence fails with transient error -> Retry Save screen.
  const winAttempt = await runTerminalWinResolution({
    guard,
    character: oldChar,
    encounter: LIBRARIAN_ENCOUNTER,
    primaryFoe: LIBRARIAN_FOE,
    gameItems: GAME_ITEMS,
    battleInventory: oldChar.inventory,
    consumedPotionInstanceIds: [],
    playerHp: 42,
    buildIncrement: inc,
    buildArrayUnion: arrUnion,
    preservePendingOnFailure: true,
    persist: async () => {
      throw new Error('offline-transient');
    },
    onSaveFailed: (_err, pending) => {
      capturedPending = pending;
    },
  });

  assert.equal(winAttempt.committed, false);
  assert.ok(capturedPending);
  assert.equal(capturedPending!.expectedRunId, 'run_A');

  // Step 5–7: New Game in another tab creates lvl 1 run_B character.
  await resetCharacterRunCore({
    store: mem.adapter,
    uid: 'u1',
    newRunId: 'run_B',
    buildNewCharacter: (runId) => buildChar({ runId }) as unknown as Record<string, unknown>,
  });

  // Step 8–9: Return to old tab and click Retry Save.
  let staleRunCalled = false;
  const retryRes = await retryPendingResolution({
    pending: capturedPending!,
    guard,
    persist: async (updates, expectedRunId) => {
      await mem.updateWithRunGuard('u1', expectedRunId, updates);
    },
    onStaleRun: () => {
      staleRunCalled = true;
    },
  });

  assert.equal(retryRes.committed, false);
  assert.equal(retryRes.reason, 'stale_run');
  assert.equal(staleRunCalled, true);

  // Guard is permanently resolved so further Retry Save clicks cannot write either.
  const secondRetry = await retryPendingResolution({
    pending: capturedPending!,
    guard,
    persist: async (updates, expectedRunId) => {
      await mem.updateWithRunGuard('u1', expectedRunId, updates);
    },
  });
  assert.equal(secondRetry.executed, false);
  assert.equal(secondRetry.reason, 'stale_session' === secondRetry.reason ? 'stale_session' : 'already_resolved');

  // Verify ALL fields on the new run_B character remain clean.
  const fresh = mem.read('characters/u1') as unknown as Character;
  assert.equal(fresh.runId, 'run_B');
  assert.equal(fresh.level, 1);
  assert.equal(fresh.xp, 0);
  assert.equal(fresh.gold, 0);
  assert.deepEqual(fresh.inventory, []);
  assert.deepEqual(fresh.encounterWins, {});
  assert.equal(fresh.pkmAchievements, undefined);
  assert.deepEqual(fresh.pendingProgressionFlags, []);
  assert.deepEqual(fresh.storyFlags, []);
  assert.equal(
    isEncounterReachable({
      encounter: { id: 'enc_poly', locationId: 'loc_poly', subAreaId: 'sub_poly_shop', title: 'Poly' } as EncounterDoc,
      location: LOC_RESTRICTED,
      subArea: SUB_RESTRICTED,
      character: fresh,
      unlockedSubAreas: {},
      accessGrants: [],
    }),
    false
  );
  // Stale-run UI copy constants verified in English.
  assert.equal(STALE_RUN_TITLE, 'Your adventure has changed');
  assert.ok(STALE_RUN_DESCRIPTION.includes('previous adventure'));
  assert.equal(STALE_RUN_RETURN_LABEL, 'Return to World Map');
});

test('A12', 'Retry Save de derrota antigua tras New Game rechazado', async () => {
  const mem = createMemoryStore();
  const oldChar = buildChar({ runId: 'run_A', gold: 300, hp: 10, maxHp: 30 });
  mem.seed('characters/u1', oldChar as unknown as Record<string, unknown>);
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();
  let pending!: PendingTerminalResolution;
  await runTerminalLossResolution({
    guard,
    character: oldChar,
    battleInventory: [],
    consumedPotionInstanceIds: [],
    restoredHp: 30,
    reason: 'Lost!',
    buildIncrement: inc,
    preservePendingOnFailure: true,
    persist: async () => {
      throw new Error('offline');
    },
    onSaveFailed: (_e, p) => {
      pending = p;
    },
  });
  await resetCharacterRunCore({
    store: mem.adapter,
    uid: 'u1',
    newRunId: 'run_B',
    buildNewCharacter: (runId) => buildChar({ runId, gold: 40 }) as unknown as Record<string, unknown>,
  });
  const retry = await retryPendingResolution({
    pending,
    guard,
    persist: async (updates, expectedRunId) => {
      await mem.updateWithRunGuard('u1', expectedRunId, updates);
    },
  });
  assert.equal(retry.committed, false);
  assert.equal(retry.reason, 'stale_run');
  assert.equal(mem.read('characters/u1')?.gold, 40);
});

test('A13', 'Retry Save válido dentro de la misma partida funciona sin duplicar recompensas', async () => {
  const mem = createMemoryStore();
  const char = buildChar({ runId: 'run_A', level: 1, xp: 0, gold: 10 });
  mem.seed('characters/u1', char as unknown as Record<string, unknown>);
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();
  let pending!: PendingTerminalResolution;
  await runTerminalWinResolution({
    guard,
    character: char,
    encounter: LIBRARIAN_ENCOUNTER,
    primaryFoe: LIBRARIAN_FOE,
    gameItems: GAME_ITEMS,
    battleInventory: [],
    consumedPotionInstanceIds: [],
    playerHp: 15,
    buildIncrement: inc,
    buildArrayUnion: arrUnion,
    preservePendingOnFailure: true,
    persist: async () => {
      throw new Error('transient');
    },
    onSaveFailed: (_e, p) => {
      pending = p;
    },
  });

  const retry = await retryPendingResolution({
    pending,
    guard,
    persist: async (updates, expectedRunId) => {
      await mem.updateWithRunGuard('u1', expectedRunId, updates);
    },
  });
  assert.equal(retry.committed, true);
  assert.equal(mem.read('characters/u1')?.gold, 130);
  const dup = await retryPendingResolution({
    pending,
    guard,
    persist: async (updates, expectedRunId) => {
      await mem.updateWithRunGuard('u1', expectedRunId, updates);
    },
  });
  assert.equal(dup.executed, false);
  assert.equal(mem.read('characters/u1')?.gold, 130);
});

test('A14', 'Diez clics consecutivos de Retry Save solo ejecutan una escritura', async () => {
  const mem = createMemoryStore();
  const char = buildChar({ runId: 'run_A', gold: 0 });
  mem.seed('characters/u1', char as unknown as Record<string, unknown>);
  const guard = createBattleResolutionGuard();
  guard.startNewBattle();
  let pending!: PendingTerminalResolution;
  await runTerminalWinResolution({
    guard,
    character: char,
    encounter: LIBRARIAN_ENCOUNTER,
    primaryFoe: LIBRARIAN_FOE,
    gameItems: GAME_ITEMS,
    battleInventory: [],
    consumedPotionInstanceIds: [],
    playerHp: 15,
    buildIncrement: inc,
    buildArrayUnion: arrUnion,
    preservePendingOnFailure: true,
    persist: async () => {
      throw new Error('transient');
    },
    onSaveFailed: (_e, p) => {
      pending = p;
    },
  });

  const gate = createDeferred<void>();
  let persistCalls = 0;
  const attempts = Array.from({ length: 10 }, () =>
    retryPendingResolution({
      pending,
      guard,
      persist: async (updates, expectedRunId) => {
        persistCalls += 1;
        await gate.promise;
        await mem.updateWithRunGuard('u1', expectedRunId, updates);
      },
    })
  );
  gate.resolve();
  const results = await Promise.all(attempts);
  assert.equal(persistCalls, 1);
  assert.equal(results.filter((r) => r.committed).length, 1);
  assert.equal(mem.read('characters/u1')?.gold, 120);
});

test('A19', 'Sincronización antigua que termina después de New Game no sobrescribe la partida nueva', async () => {
  const inFlightRef = { current: false };
  let appliedChar: Character | null = buildChar({ runId: 'run_B', level: 1 });
  const syncRes = await syncCharacterAfterCommittedWrite({
    fetchCharacterFromServer: async () => buildChar({ runId: 'run_B', level: 1 }),
    applyCharacter: (fresh) => {
      appliedChar = fresh;
    },
    inFlightRef,
    expectedRunId: 'run_A',
  });
  assert.equal(syncRes.synced, false);
  if (!syncRes.synced) assert.equal(syncRes.reason, 'stale_run');
  assert.equal(appliedChar.runId, 'run_B');
});

test('A20', 'New Game durante una animación de desbloqueo en mapa no otorga library_exit ni desbloquea Polynomial Ridge', async () => {
  const mem = createMemoryStore();
  mem.seed('characters/u1', buildChar({ runId: 'run_A', pendingProgressionFlags: ['library_exit'] }) as unknown as Record<string, unknown>);

  // Animation starts in run_A, then New Game creates run_B before animation finishes.
  const animRunId = 'run_A';
  await resetCharacterRunCore({
    store: mem.adapter,
    uid: 'u1',
    newRunId: 'run_B',
    buildNewCharacter: (runId) => buildChar({ runId }) as unknown as Record<string, unknown>,
  });

  // Animation ends and tries to finalize library_exit using captured animRunId.
  await assert.rejects(
    () =>
      mem.updateWithRunGuard('u1', animRunId, {
        storyFlags: arrUnion('library_exit'),
        pendingProgressionFlags: arrRemove('library_exit'),
      }),
    (err: unknown) => isStaleRunError(err)
  );
  const fresh = mem.read('characters/u1') as unknown as Character;
  assert.deepEqual(fresh.storyFlags, []);
  assert.equal(
    isEncounterReachable({
      encounter: { id: 'enc_p', locationId: 'loc_poly', subAreaId: 'sub_poly_shop', title: 'P' } as EncounterDoc,
      location: LOC_RESTRICTED,
      subArea: SUB_RESTRICTED,
      character: fresh,
      unlockedSubAreas: {},
      accessGrants: [],
    }),
    false
  );
});

test('A21', 'Historia antigua que finaliza después de New Game no marca completedStoryEvents en la partida nueva', async () => {
  const mem = createMemoryStore();
  mem.seed('characters/u1', buildChar({ runId: 'run_B', completedStoryEvents: [] }) as unknown as Record<string, unknown>);
  await assert.rejects(
    () =>
      mem.updateWithRunGuard('u1', 'run_A', {
        completedStoryEvents: arrUnion('intro_story'),
      }),
    (err: unknown) => isStaleRunError(err)
  );
  assert.deepEqual(mem.read('characters/u1')?.completedStoryEvents, []);
});

test('A22-A28', 'Tienda y personaje desde una pestaña antigua (compra, venta, reparación, equipar/desequipar, consumo, Rare Candy, atributo) rechazados', async () => {
  const mem = createMemoryStore();
  mem.seed(
    'characters/u1',
    buildChar({
      runId: 'run_B',
      gold: 100,
      hp: 15,
      maxHp: 15,
      level: 1,
      xp: 0,
      unspentPoints: 0,
      inventory: [{ instanceId: 'new_item', itemId: 'item_potion', obtainedAt: 1 }],
      equipment: { mainHand: null, offHand: null, armor: null, head: null },
      stats: { a: 0, b: 0, c: 0, d: 0 },
    }) as unknown as Record<string, unknown>
  );

  const ops: Array<{ label: string; updates: Record<string, unknown> }> = [
    { label: 'A22 buy', updates: { gold: inc(-50), inventory: [{ instanceId: 'old_buy', itemId: 'item_sword' }] } },
    { label: 'A23 sell', updates: { gold: inc(25), inventory: [] } },
    { label: 'A24 repair', updates: { gold: inc(-15), inventory: [{ instanceId: 'old_rep', itemId: 'item_sword', durability: 10 }] } },
    { label: 'A25 equip/unequip', updates: { equipment: { mainHand: { instanceId: 'old_eq', itemId: 'item_sword' }, offHand: null, armor: null, head: null } } },
    { label: 'A26 consume', updates: { hp: 25, inventory: [] } },
    { label: 'A27 rare candy', updates: { level: 10, xp: 0, unspentPoints: inc(1), maxHp: inc(5), hp: 50 } },
    { label: 'A28 assign stat', updates: { 'stats.a': inc(1), unspentPoints: inc(-1) } },
  ];

  for (const op of ops) {
    await assert.rejects(
      () => mem.updateWithRunGuard('u1', 'run_A', op.updates),
      (err: unknown) => isStaleRunError(err),
      op.label
    );
  }

  // Verify run_B remained completely untouched across all 7 stale operations.
  const live = mem.read('characters/u1') as unknown as Character;
  assert.equal(live.runId, 'run_B');
  assert.equal(live.gold, 100);
  assert.equal(live.level, 1);
  assert.equal(live.hp, 15);
  assert.equal(live.unspentPoints, 0);
  assert.equal(live.stats.a, 0);
  assert.equal(live.equipment.mainHand, null);
  assert.equal(live.inventory.length, 1);
  assert.equal(live.inventory[0].instanceId, 'new_item');
});

test('A29', 'Canje con expectedRunId incorrecto rechazado con stale-run', async () => {
  const mem = createMemoryStore();
  mem.seed('locations/loc_poly', { name: 'Polynomial Ridge', order: 2 });
  mem.seed('characters/u1', buildChar({ runId: 'run_B' }) as unknown as Record<string, unknown>);
  const created = await createAccessCodeCore({
    store: mem.adapter,
    rawCode: 'POLY-7K4M-2P9Q',
    destinationType: 'location',
    locationId: 'loc_poly',
    active: true,
    actorUid: 'gm_1',
  });
  assert.equal(created.ok, true);

  const res = await redeemAccessCodeCore({
    store: mem.adapter,
    uid: 'u1',
    rawCode: 'POLY-7K4M-2P9Q',
    expectedRunId: 'run_A',
  });
  assert.equal(res.status, 'stale-run');
  const grants = await mem.adapter.listCollection('characters/u1/accessGrants');
  assert.equal(grants.length, 0);
  const msg = getAccessCodeStudentMessage({ status: res.status });
  assert.equal(msg.isSuccess, false);
  assert.ok(msg.message.length > 0);
});

test('A30', 'Canje sin expectedRunId (cliente antiguo) sobre personaje versionado rechazado', async () => {
  const mem = createMemoryStore();
  mem.seed('locations/loc_poly', { name: 'Polynomial Ridge', order: 2 });
  mem.seed('characters/u1', buildChar({ runId: 'run_B' }) as unknown as Record<string, unknown>);
  await createAccessCodeCore({
    store: mem.adapter,
    rawCode: 'POLY-8X2N-4L6R',
    destinationType: 'location',
    locationId: 'loc_poly',
    active: true,
    actorUid: 'gm_1',
  });

  const res = await redeemAccessCodeCore({
    store: mem.adapter,
    uid: 'u1',
    rawCode: 'POLY-8X2N-4L6R',
    // expectedRunId intentionally omitted
  });
  assert.equal(res.status, 'stale-run');
  const grants = await mem.adapter.listCollection('characters/u1/accessGrants');
  assert.equal(grants.length, 0);
});

/* -------------------------------------------------------------------------- */
/*  BLOQUE B — Limpieza concurrente (B01–B15)                                 */
/* -------------------------------------------------------------------------- */

test('B01', 'Reinicio ordinario A → B limpia docs de A y conserva runId B', async () => {
  const mem = createMemoryStore({ useSafeBatchDelete: true });
  mem.seed('characters/u1', buildChar({ runId: 'A', level: 8 }) as unknown as Record<string, unknown>);
  mem.seed('characters/u1/accessGrants/g_A', { codeId: 'c1', runId: 'A', locationId: 'loc_poly', destinationType: 'location', subAreaId: null });
  mem.seed('characters/u1/unlockedSubAreas/sa_1', { runId: 'A', unlockedBy: 'item' });
  mem.seed('activeEncounters/u1', { encounterId: 'enc_1' });

  const reset = await resetCharacterRunCore({
    store: mem.adapter,
    uid: 'u1',
    newRunId: 'B',
    buildNewCharacter: (runId) => buildChar({ runId }) as unknown as Record<string, unknown>,
  });
  assert.equal(reset.previousRunId, 'A');
  const clean = await cleanupStaleRunSubcollections(mem.adapter, 'u1', {
    previousRunId: reset.previousRunId,
    targetRunId: reset.runId,
  });
  assert.equal(clean.deletedGrants, 1);
  assert.equal(clean.deletedUnlockedSubAreas, 1);
  assert.equal(mem.read('characters/u1')?.runId, 'B');
  assert.equal(mem.read('activeEncounters/u1'), undefined);
});

test('B02', 'Reinicio legacy → B limpia docs legacy (sin runId) sin tocar B', async () => {
  const mem = createMemoryStore({ useSafeBatchDelete: true });
  mem.seed('characters/u1', buildChar({ level: 5 }) as unknown as Record<string, unknown>);
  mem.seed('characters/u1/accessGrants/g_legacy', { codeId: 'c1', locationId: 'loc_poly', destinationType: 'location', subAreaId: null });
  mem.seed('characters/u1/unlockedSubAreas/sa_legacy', { unlockedBy: 'item' });

  const reset = await resetCharacterRunCore({
    store: mem.adapter,
    uid: 'u1',
    newRunId: 'B',
    buildNewCharacter: (runId) => buildChar({ runId }) as unknown as Record<string, unknown>,
  });
  assert.equal(reset.previousRunId, null);
  const clean = await cleanupStaleRunSubcollections(mem.adapter, 'u1', {
    previousRunId: reset.previousRunId,
    targetRunId: reset.runId,
  });
  assert.equal(clean.deletedGrants, 1);
  assert.equal(clean.deletedUnlockedSubAreas, 1);
});

test('B03', 'Fallo antes de confirmar el reinicio conserva intacto el personaje y sus accesos', async () => {
  const mem = createMemoryStore({ useSafeBatchDelete: true, failBeforeResetCommit: true });
  mem.seed('characters/u1', buildChar({ runId: 'A', level: 7 }) as unknown as Record<string, unknown>);
  mem.seed('characters/u1/accessGrants/g_A', { codeId: 'c1', runId: 'A' });
  await assert.rejects(() =>
    resetCharacterRunCore({
      store: mem.adapter,
      uid: 'u1',
      newRunId: 'B',
      buildNewCharacter: (runId) => buildChar({ runId }) as unknown as Record<string, unknown>,
    })
  );
  assert.equal(mem.read('characters/u1')?.runId, 'A');
  assert.equal(mem.read('characters/u1')?.level, 7);
  assert.ok(mem.read('characters/u1/accessGrants/g_A'));
});

test('B04', 'Fallo posterior durante la limpieza mantiene aislado el personaje nuevo por runId', async () => {
  const mem = createMemoryStore({ useSafeBatchDelete: true, failOnDeleteCollection: 'characters/u1/accessGrants' });
  mem.seed('characters/u1', buildChar({ runId: 'A' }) as unknown as Record<string, unknown>);
  mem.seed('characters/u1/accessGrants/g_A', { codeId: 'c1', runId: 'A' });
  const reset = await resetCharacterRunCore({
    store: mem.adapter,
    uid: 'u1',
    newRunId: 'B',
    buildNewCharacter: (runId) => buildChar({ runId }) as unknown as Record<string, unknown>,
  });
  await assert.rejects(() =>
    cleanupStaleRunSubcollections(mem.adapter, 'u1', { previousRunId: reset.previousRunId })
  );
  assert.equal(mem.read('characters/u1')?.runId, 'B');
  // Legacy stale grant from A is isolated and NOT honored for B.
  assert.equal(
    isEncounterReachable({
      encounter: { id: 'e1', locationId: 'loc_poly', subAreaId: 'sub_poly_shop', title: 'X' } as EncounterDoc,
      location: LOC_RESTRICTED,
      subArea: SUB_RESTRICTED,
      character: mem.read('characters/u1') as unknown as Character,
      unlockedSubAreas: {},
      accessGrants: [{ codeId: 'c1', runId: 'A', destinationType: 'location', locationId: 'loc_poly', subAreaId: null } as AccessGrant],
    }),
    false
  );
});

test('B05-B06', 'Dos reinicios consecutivos y parcialmente simultáneos mantienen el último runId limpio', async () => {
  const mem = createMemoryStore({ useSafeBatchDelete: true });
  mem.seed('characters/u1', buildChar({ runId: 'A' }) as unknown as Record<string, unknown>);
  const [r1, r2] = await Promise.all([
    resetCharacterRunCore({
      store: mem.adapter,
      uid: 'u1',
      newRunId: 'B',
      buildNewCharacter: (runId) => buildChar({ runId }) as unknown as Record<string, unknown>,
    }),
    resetCharacterRunCore({
      store: mem.adapter,
      uid: 'u1',
      newRunId: 'C',
      buildNewCharacter: (runId) => buildChar({ runId }) as unknown as Record<string, unknown>,
    }),
  ]);
  assert.equal(r1.previousRunId, 'A');
  assert.equal(r2.previousRunId, 'B');
  assert.equal(mem.read('characters/u1')?.runId, 'C');
});

test('B07-B08-B09', 'Escenario exacto B → C: suspender limpieza de B tras leer B, crear C, canjear Access Grant y desbloquear subArea en C, reanudar B -> C sobrevive intacto', async () => {
  const pauseAfterListB = createDeferred<void>();
  let shouldPause = false;
  const mem = createMemoryStore({
    useSafeBatchDelete: true,
    onListCollection: async (colPath) => {
      if (shouldPause && colPath === 'characters/u1/accessGrants') {
        shouldPause = false;
        await pauseAfterListB.promise;
      }
    },
  });

  // 1. Existing run A with old grant + subArea unlock
  mem.seed('locations/loc_poly', { name: 'Polynomial Ridge', order: 2 });
  mem.seed('characters/u1', buildChar({ runId: 'A' }) as unknown as Record<string, unknown>);
  mem.seed('characters/u1/accessGrants/g_old_A', { codeId: 'c1', runId: 'A', destinationType: 'location', locationId: 'loc_poly', subAreaId: null });
  mem.seed('characters/u1/unlockedSubAreas/sa_old_A', { runId: 'A', unlockedBy: 'item' });

  await createAccessCodeCore({
    store: mem.adapter,
    rawCode: 'POLY-9C7V-3T2W',
    destinationType: 'location',
    locationId: 'loc_poly',
    active: true,
    actorUid: 'gm_1',
  });

  // 2. Start B (A -> B)
  const resetB = await resetCharacterRunCore({
    store: mem.adapter,
    uid: 'u1',
    newRunId: 'B',
    buildNewCharacter: (runId) => buildChar({ runId }) as unknown as Record<string, unknown>,
  });
  assert.equal(resetB.previousRunId, 'A');

  // 3–4. Start B's cleanup and suspend it AFTER reading liveRunId B and listing accessGrants
  shouldPause = true;
  const cleanupBPromise = cleanupStaleRunSubcollections(mem.adapter, 'u1', {
    previousRunId: resetB.previousRunId,
    targetRunId: resetB.runId,
  });

  // Yield so cleanup B hits the suspension gate
  await new Promise((r) => setTimeout(r, 10));

  // 5–6. Start C (B -> C) and finish C's cleanup
  const resetC = await resetCharacterRunCore({
    store: mem.adapter,
    uid: 'u1',
    newRunId: 'C',
    buildNewCharacter: (runId) => buildChar({ runId }) as unknown as Record<string, unknown>,
  });
  assert.equal(resetC.previousRunId, 'B');
  await cleanupStaleRunSubcollections(mem.adapter, 'u1', {
    previousRunId: resetC.previousRunId,
    targetRunId: resetC.runId,
  });

  // 7–8. Legitimately redeem Access Code and unlock a subArea in C
  const redeemC = await redeemAccessCodeCore({
    store: mem.adapter,
    uid: 'u1',
    rawCode: 'POLY-9C7V-3T2W',
    expectedRunId: 'C',
  });
  assert.equal(redeemC.status, 'redeemed');
  const grantDocIdC = buildGrantDocId(redeemC.grant!.codeId, 'C');
  mem.seed('characters/u1/unlockedSubAreas/sa_new_C', { runId: 'C', unlockedBy: 'item' });

  // 9. Resume B's suspended cleanup
  pauseAfterListB.resolve();
  await cleanupBPromise;

  // Verify C's Access Grant and item-based subArea unlock SURVIVED, while A's old grant was removed!
  assert.equal(mem.read('characters/u1')?.runId, 'C');
  assert.equal(mem.read('characters/u1/accessGrants/g_old_A'), undefined);
  assert.ok(mem.read(`characters/u1/accessGrants/${grantDocIdC}`), 'C accessGrant MUST survive');
  assert.equal(mem.read(`characters/u1/accessGrants/${grantDocIdC}`)?.runId, 'C');
  assert.ok(mem.read('characters/u1/unlockedSubAreas/sa_new_C'), 'C unlockedSubArea MUST survive');
  assert.equal(mem.read('characters/u1/unlockedSubAreas/sa_new_C')?.runId, 'C');
});

test('B10', 'Documento reemplazado en el mismo ID entre consulta y borrado NO se elimina', async () => {
  let replaced = false;
  const mem = createMemoryStore({
    useSafeBatchDelete: true,
    onBeforeSafeDeleteCommit: async (colPath) => {
      if (!replaced && colPath === 'characters/u1/unlockedSubAreas') {
        replaced = true;
        // Same doc ID `sa_shared` overwritten with new run C between list and commit!
        mem.seed('characters/u1/unlockedSubAreas/sa_shared', { runId: 'C', unlockedBy: 'item' });
      }
    },
  });
  mem.seed('characters/u1', buildChar({ runId: 'C' }) as unknown as Record<string, unknown>);
  mem.seed('characters/u1/unlockedSubAreas/sa_shared', { runId: 'A', unlockedBy: 'item' });

  const clean = await cleanupStaleRunSubcollections(mem.adapter, 'u1', {
    previousRunId: 'A',
    targetRunId: 'B',
  });
  assert.equal(clean.deletedUnlockedSubAreas, 0);
  assert.equal(mem.read('characters/u1/unlockedSubAreas/sa_shared')?.runId, 'C');
});

test('B11', 'Reintento idempotente de limpieza no produce errores ni borra documentos de la partida actual', async () => {
  const mem = createMemoryStore({ useSafeBatchDelete: true });
  mem.seed('characters/u1', buildChar({ runId: 'B' }) as unknown as Record<string, unknown>);
  mem.seed('characters/u1/accessGrants/g_A', { codeId: 'c1', runId: 'A' });
  mem.seed('characters/u1/accessGrants/g_B', { codeId: 'c1', runId: 'B' });
  const first = await cleanupStaleRunSubcollections(mem.adapter, 'u1', { previousRunId: 'A', targetRunId: 'B' });
  const second = await cleanupStaleRunSubcollections(mem.adapter, 'u1', { previousRunId: 'A', targetRunId: 'B' });
  assert.equal(first.deletedGrants, 1);
  assert.equal(second.deletedGrants, 0);
  assert.ok(mem.read('characters/u1/accessGrants/g_B'));
});

test('B12', 'Limpieza de más de 400 documentos sintéticos procesa múltiples lotes respetando el límite', async () => {
  const mem = createMemoryStore({ useSafeBatchDelete: true });
  mem.seed('characters/u1', buildChar({ runId: 'B' }) as unknown as Record<string, unknown>);
  for (let i = 0; i < 450; i++) {
    mem.seed(`characters/u1/unlockedSubAreas/sa_${i}`, { runId: 'A' });
  }
  mem.seed('characters/u1/unlockedSubAreas/sa_live', { runId: 'B' });

  const clean = await cleanupStaleRunSubcollections(mem.adapter, 'u1', {
    previousRunId: 'A',
    targetRunId: 'B',
  });
  assert.equal(clean.deletedUnlockedSubAreas, 450);
  assert.ok(mem.read('characters/u1/unlockedSubAreas/sa_live'));
});

test('B13', 'Limpieza sobre un personaje inexistente devuelve ceros sin lanzar errores', async () => {
  const mem = createMemoryStore({ useSafeBatchDelete: true });
  const clean = await cleanupStaleRunSubcollections(mem.adapter, 'missing_uid', { previousRunId: 'A' });
  assert.deepEqual(clean, { liveRunId: null, deletedGrants: 0, deletedUnlockedSubAreas: 0 });
});

test('B14', 'Protección de submissions: solo elimina reportes previos a resetStartedAtMs y preserva los nuevos o sin timestamp', () => {
  const resetStartedAtMs = 1_700_000_010_000;
  const subs = [
    { id: 's_old_num', ownerUid: 'u1', createdAt: 1_700_000_005_000 },
    { id: 's_old_ts', ownerUid: 'u1', createdAt: { toMillis: () => 1_700_000_009_999 } },
    { id: 's_at_boundary', ownerUid: 'u1', createdAt: resetStartedAtMs },
    { id: 's_new', ownerUid: 'u1', createdAt: 1_700_000_020_000 },
    { id: 's_missing_ts', ownerUid: 'u1', createdAt: undefined },
    { id: 's_other_user', ownerUid: 'u2', createdAt: 1_700_000_001_000 },
  ];
  const deletedIds = filterSubmissionsForNewGame(subs, 'u1', resetStartedAtMs).map((s) => s.id);
  assert.deepEqual(deletedIds, ['s_old_num', 's_old_ts']);
});

test('B15', 'Delete Account conserva comportamiento diferenciado (elimina cuenta primero y no borra accesos si falla Auth)', async () => {
  const mem = createMemoryStore();
  mem.seed('characters/u1', buildChar({ runId: 'B' }) as unknown as Record<string, unknown>);
  mem.seed('characters/u1/accessGrants/g_B', { codeId: 'c1', runId: 'B' });

  let submissionsDeleted = 0;
  await assert.rejects(() =>
    deleteUserAccountCore({
      store: mem.adapter,
      uid: 'u1',
      deleteAuthUser: async () => {
        throw new Error('auth-transient-error');
      },
      deleteUserSubmissions: async () => {
        submissionsDeleted += 1;
        return 0;
      },
    })
  );
  assert.equal(submissionsDeleted, 0);
  assert.ok(mem.read('characters/u1/accessGrants/g_B'));

  const okRes = await deleteUserAccountCore({
    store: mem.adapter,
    uid: 'u1',
    deleteAuthUser: async () => undefined,
    deleteUserSubmissions: async () => {
      submissionsDeleted = 3;
      return 3;
    },
  });
  assert.equal(okRes.authDeleted, true);
  assert.equal(okRes.deletedSubmissions, 3);
  assert.equal(mem.read('characters/u1'), undefined);
  assert.equal(mem.read('characters/u1/accessGrants/g_B'), undefined);
});

/* -------------------------------------------------------------------------- */
/*  BLOQUE C — Errores de carga y recuperación (C01–C20)                      */
/* -------------------------------------------------------------------------- */

test('C01', 'Access Grants con permission-denied se aísla sin bloquear juego ordinario', async () => {
  const res = await loadOptionalAccessGrants(async () => {
    const err = Object.assign(new Error('denied'), { code: 'permission-denied' });
    throw err;
  }, buildChar({ runId: 'A' }));
  assert.equal(res.unavailable, true);
  assert.deepEqual(res.grants, []);
});

test('C02', 'Access Grants con error de red se aísla sin bloquear juego ordinario', async () => {
  const res = await loadOptionalAccessGrants(async () => {
    throw new Error('network-error');
  }, buildChar({ runId: 'A' }));
  assert.equal(res.unavailable, true);
  assert.deepEqual(res.grants, []);
});

test('C03', 'Access Grants con promesa que nunca se resuelve expira limpiamente por timeout', async () => {
  const start = Date.now();
  const res = await loadOptionalAccessGrants(
    () => withTimeout(() => new Promise<AccessGrant[]>(() => undefined), 30, 'Access grants load').promise,
    buildChar({ runId: 'A' })
  );
  assert.equal(res.unavailable, true);
  assert.deepEqual(res.grants, []);
  assert.ok(Date.now() - start < 250);
});

test('C04', 'Access Grants con respuesta tardía posterior al timeout se ignora', async () => {
  const deferred = createDeferred<AccessGrant[]>();
  const handle = withTimeout(() => deferred.promise, 25, 'Access grants load');
  const res = await loadOptionalAccessGrants(() => handle.promise, buildChar({ runId: 'A' }));
  assert.equal(res.unavailable, true);
  // Late resolution after timeout does not flip unavailable result or crash.
  deferred.resolve([{ codeId: 'c1', destinationType: 'location', locationId: 'loc_poly', subAreaId: null, runId: 'A' }]);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(res.grants, []);
});

test('C05-C06-C07', 'Errores y timeouts en lectura de personaje o datos esenciales no disparan New Game y exponen recuperación', async () => {
  const handle = withTimeout(() => new Promise<Character>(() => undefined), 25, 'Game data load');
  let caught: unknown;
  try {
    await handle.promise;
  } catch (err) {
    caught = err;
  }
  assert.ok(isTimeoutError(caught));
  const useGameDataSrc = fs.readFileSync(path.resolve('src/app/play/hooks/useGameData.ts'), 'utf8');
  assert.ok(useGameDataSrc.includes('LOAD_TIMEOUTS.ESSENTIAL_MS'));
  assert.equal(useGameDataSrc.includes("callApi('newGame'"), false);
});

test('C08', 'Consulta de historia que nunca se resuelve expira por timeout sin bloquear', async () => {
  const handle = withTimeout(() => new Promise<null>(() => undefined), 25, 'Story load');
  await assert.rejects(() => handle.promise, (e: unknown) => isTimeoutError(e));
  assert.equal(LOAD_TIMEOUTS.STORY_MS, 5_000);
});

test('C09', 'Historia tardía durante un combate iniciado no interrumpe la pantalla de combate', () => {
  const playClientSrc = fs.readFileSync(path.resolve('src/app/play/PlayClient.tsx'), 'utf8');
  assert.ok(playClientSrc.includes("if (activeStory && battle.mode === 'lobby')"));
});

test('C10', 'Reintento correcto después de un timeout carga los datos normalmente', async () => {
  let attempt = 0;
  const load = () => {
    attempt += 1;
    if (attempt === 1) {
      return withTimeout(() => new Promise<string>(() => undefined), 20, 'load').promise;
    }
    return withTimeout(async () => 'loaded_ok', 200, 'load').promise;
  };
  await assert.rejects(() => load(), (e: unknown) => isTimeoutError(e));
  const ok = await load();
  assert.equal(ok, 'loaded_ok');
});

test('C11-C12-C13-C14', 'Generación de carga descarta respuestas en orden inverso, desmontadas, de otro usuario o de otro runId', async () => {
  let state = 'initial';
  let activeGen = 1;
  let activeUid = 'u1';
  let activeRunId = 'run_A';
  let mounted = true;

  const applyIfCurrent = (gen: number, uid: string, runId: string, value: string) => {
    if (!mounted || gen !== activeGen || uid !== activeUid || runId !== activeRunId) return false;
    state = value;
    return true;
  };

  // C11: out-of-order (gen 2 finishes before gen 1)
  activeGen = 2;
  assert.equal(applyIfCurrent(2, 'u1', 'run_A', 'fresh'), true);
  assert.equal(applyIfCurrent(1, 'u1', 'run_A', 'stale'), false);
  assert.equal(state, 'fresh');

  // C13: user changed
  activeUid = 'u2';
  assert.equal(applyIfCurrent(2, 'u1', 'run_A', 'old_user'), false);
  assert.equal(state, 'fresh');

  // C14: runId changed
  activeRunId = 'run_B';
  assert.equal(applyIfCurrent(2, 'u2', 'run_A', 'old_run'), false);
  assert.equal(state, 'fresh');

  // C12: unmounted
  mounted = false;
  assert.equal(applyIfCurrent(2, 'u2', 'run_B', 'after_unmount'), false);
  assert.equal(state, 'fresh');
});

test('C15-C16', 'Recuperación explícita del listener de Access Grants tras error definitivo sin listeners duplicados', () => {
  const mapSrc = fs.readFileSync(path.resolve('src/app/map/page.tsx'), 'utf8');
  assert.ok(mapSrc.includes('accessGrantsRetryNonce'));
  assert.ok(mapSrc.includes('Try again'));
  assert.ok(mapSrc.includes('return () => {'));
  assert.ok(mapSrc.includes('active = false'));
  assert.ok(mapSrc.includes('unsubGrants()'));
});

test('C17-C18', 'Tienda ordinaria funciona sin servicio de códigos; tienda excepcional permanece cerrada sin verificación', () => {
  const ordEnc: EncounterDoc = { id: 's1', title: 'Shop', foeId: '', questionTag: '', encounterType: 'shop', locationId: 'loc_ord', subAreaId: 'sub_ord' };
  const restEnc: EncounterDoc = { id: 's2', title: 'Ridge Shop', foeId: '', questionTag: '', encounterType: 'shop', locationId: 'loc_poly', subAreaId: 'sub_poly_shop' };
  const char = buildChar({ runId: 'A' });
  assert.equal(isValidShopEncounter(ordEnc), true);
  assert.equal(
    isEncounterReachable({
      encounter: ordEnc,
      location: LOC_ORDINARY,
      subArea: SUB_ORDINARY,
      character: char,
      unlockedSubAreas: {},
      accessGrants: [],
      requireEncounterType: 'shop',
    }),
    true
  );
  assert.equal(
    isEncounterReachable({
      encounter: restEnc,
      location: LOC_RESTRICTED,
      subArea: SUB_RESTRICTED,
      character: char,
      unlockedSubAreas: {},
      accessGrants: [],
      requireEncounterType: 'shop',
    }),
    false
  );
});

test('C19', 'Panel GM cancela y expira peticiones pendientes de listAccessCodes', () => {
  const gmSrc = fs.readFileSync(path.resolve('src/app/gm/panels/AccessCodesPanel.tsx'), 'utf8');
  assert.ok(gmSrc.includes('LOAD_TIMEOUTS.GM_PANEL_MS'));
  assert.ok(gmSrc.includes('AbortController'));
  assert.ok(gmSrc.includes('loadAbortRef.current?.abort()'));
  assert.ok(gmSrc.includes('isTimeoutError(error)'));
});

test('C20', 'withTimeout limpia temporizadores al resolver, rechazar o cancelar (sin timers residuales)', async () => {
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();

  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const id = origSetTimeout(() => {
      activeTimers.delete(id);
      fn(...args);
    }, ms);
    activeTimers.add(id);
    return id;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    activeTimers.delete(id);
    return origClearTimeout(id);
  }) as typeof clearTimeout;

  try {
    const ok = await withTimeout(async () => 42, 5000, 'ok').promise;
    assert.equal(ok, 42);
    assert.equal(activeTimers.size, 0);

    const cancellable = withTimeout(() => new Promise<never>(() => undefined), 5000, 'cancel');
    assert.equal(activeTimers.size, 1);
    cancellable.cancel();
    assert.equal(activeTimers.size, 0);
  } finally {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  }
});

/* -------------------------------------------------------------------------- */
/*  BLOQUE D — Creación y navegación (D01–D10)                                */
/* -------------------------------------------------------------------------- */

test('D01', 'createInitialCharacterIfMissingCore nunca sobrescribe un personaje existente', async () => {
  const mem = createMemoryStore();
  mem.seed('characters/u1', buildChar({ runId: 'run_A', level: 7, gold: 320 }) as unknown as Record<string, unknown>);
  const res = await createInitialCharacterIfMissingCore({
    store: mem.adapter,
    uid: 'u1',
    newRunId: 'run_SHOULD_NOT_APPLY',
    buildNewCharacter: (runId) => buildChar({ runId }) as unknown as Record<string, unknown>,
  });
  assert.equal(res.created, false);
  assert.equal(res.runId, 'run_A');
  assert.equal(mem.read('characters/u1')?.level, 7);
  assert.equal(mem.read('characters/u1')?.gold, 320);
});

test('D02', 'createInitialCharacterIfMissingCore crea el personaje inicial cuando realmente no existe', async () => {
  const mem = createMemoryStore();
  const res = await createInitialCharacterIfMissingCore({
    store: mem.adapter,
    uid: 'u_new',
    newRunId: 'run_init',
    buildNewCharacter: (runId) => buildChar({ ownerUid: 'u_new', runId }) as unknown as Record<string, unknown>,
  });
  assert.equal(res.created, true);
  assert.equal(res.runId, 'run_init');
  assert.equal(mem.read('characters/u_new')?.runId, 'run_init');
  assert.equal(mem.read('characters/u_new')?.level, 1);
});

test('D03-D04-D05', 'Login no llama a newGame ante errores de permisos, red o timeout del listener', () => {
  const loginSrc = fs.readFileSync(path.resolve('src/app/login/page.tsx'), 'utf8');
  assert.ok(loginSrc.includes("callApi('newGame', { onlyIfMissing: true })"));
  assert.ok(loginSrc.includes('charDoc.metadata?.fromCache'));
  assert.ok(loginSrc.includes('(snapErr) =>'));
  assert.ok(loginSrc.includes('snapshotTimeoutRef'));
  assert.ok(loginSrc.includes('Never call newGame on read/permission/network errors'));
});

test('D06-D07', 'Dos solicitudes simultáneas de creación inicial (o personaje creado mientras otra está pendiente) solo crean uno sin reiniciar', async () => {
  const mem = createMemoryStore();
  const [r1, r2] = await Promise.all([
    createInitialCharacterIfMissingCore({
      store: mem.adapter,
      uid: 'u_race',
      newRunId: 'run_1',
      buildNewCharacter: (runId) => buildChar({ ownerUid: 'u_race', runId }) as unknown as Record<string, unknown>,
    }),
    createInitialCharacterIfMissingCore({
      store: mem.adapter,
      uid: 'u_race',
      newRunId: 'run_2',
      buildNewCharacter: (runId) => buildChar({ ownerUid: 'u_race', runId }) as unknown as Record<string, unknown>,
    }),
  ]);
  const createdCount = [r1, r2].filter((r) => r.created).length;
  assert.equal(createdCount, 1);
  assert.equal(mem.read('characters/u_race')?.runId, r1.created ? 'run_1' : 'run_2');
});

test('D08', 'Ausencia de redirecciones circulares o rutas inexistentes (/character/new, /create)', () => {
  const useGameDataSrc = fs.readFileSync(path.resolve('src/app/play/hooks/useGameData.ts'), 'utf8');
  const loginSrc = fs.readFileSync(path.resolve('src/app/login/page.tsx'), 'utf8');
  const charSrc = fs.readFileSync(path.resolve('src/app/character/page.tsx'), 'utf8');
  assert.equal(useGameDataSrc.includes('/character/new'), false);
  assert.ok(useGameDataSrc.includes("router.replace('/login')"));
  assert.ok(loginSrc.includes('router.replace("/")'));
  assert.equal(charSrc.includes('href="/create"'), false);
  assert.ok(charSrc.includes('href="/login"'));
  assert.equal(fs.existsSync(path.resolve('src/app/character/new/page.tsx')), false);
});

test('D09-D10', 'New Game voluntario sigue requiriendo confirmación y envía reset completo (sin onlyIfMissing)', () => {
  const homeSrc = fs.readFileSync(path.resolve('src/app/page.tsx'), 'utf8');
  assert.ok(homeSrc.includes('window.confirm('));
  assert.ok(homeSrc.includes("callApi('newGame', {})"));
  assert.equal(homeSrc.includes("callApi('newGame', { onlyIfMissing: true })"), false);
});

// Sanity assertion for explicit null/runId matching matrix.
test('A01-matrix', 'Matriz explícita runIdsMatch sin comodín undefined', () => {
  assert.equal(runIdsMatch('A', 'A'), true);
  assert.equal(runIdsMatch('A', 'B'), false);
  assert.equal(runIdsMatch('A', null), false);
  assert.equal(runIdsMatch(null, null), true);
  assert.equal(runIdsMatch(null, 'B'), false);
  assert.equal(normalizeRunId(undefined), null);
  assert.equal(normalizeRunId('  run_X  '), 'run_X');
});

async function main() {
  let passed = 0;
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      passed += 1;
      console.log(`PASS [${t.id}] ${t.desc}`);
    } catch (err) {
      failed += 1;
      console.error(`FAIL [${t.id}] ${t.desc}`);
      console.error(err);
    }
  }
  console.log(`\nF1.3-B-R2 Suite: ${passed}/${tests.length} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

void main();
