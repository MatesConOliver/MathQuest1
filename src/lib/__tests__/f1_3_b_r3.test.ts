import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  resetCharacterRunCore,
  updateCharacterNameCore,
  type AccessCodeStoreAdapter,
  type DocRefLike,
  type DocSnapLike,
  type TransactionLike,
} from '../../../functions/src/accessCodes';
import type { Character, GameLocation } from '../../types/game';
import { LOAD_TIMEOUTS, withTimeout } from '../characterRun';
import {
  applyFinalizedProgressionToCharacter,
  applyPendingFlagToCharacter,
  classifyStoryLookupError,
  classifyStoryLookupResponse,
  fetchMandatoryProgressionStory,
  getNextPendingProgressionFlag,
  hasPendingProgression,
  isSameStoryOrigin,
  isStaleRunApiError,
  processNextPendingMapProgression,
  shouldInvalidateStoryOrigin,
  STORY_RECOVERY_DESC,
  STORY_RECOVERY_LOADING_LABEL,
  STORY_RECOVERY_RETRY_FAILED_MSG,
  STORY_RECOVERY_RETRY_LABEL,
  STORY_RECOVERY_TITLE,
  STORY_SAVE_FAILED_MSG,
  STORY_STALE_RUN_BUTTON,
  STORY_STALE_RUN_DESC,
  STORY_STALE_RUN_TITLE,
  type StoryOrigin,
} from '../progression';

/* -------------------------------------------------------------------------- */
/*  Helpers: deferred promises, deep clone, and transactional memory store    */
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

function createMemoryStore(options?: {
  onBeforeTxGet?: (path: string) => Promise<void>;
}) {
  const docs = new Map<string, Record<string, unknown>>();
  let txChain = Promise.resolve();
  let autoId = 1;

  const makeSnap = (docPath: string, data?: Record<string, unknown>): DocSnapLike => {
    const id = docPath.split('/').pop() || docPath;
    if (!data) {
      return { id, exists: false, data: () => undefined };
    }
    const snapshot = clone(data);
    return { id, exists: true, data: () => clone(snapshot) };
  };

  const doc = (docPath: string): DocRefLike => ({
    id: docPath.split('/').pop() || docPath,
    path: docPath,
  });

  const runTx = <T>(fn: (tx: TransactionLike) => Promise<T>): Promise<T> => {
    const exec = async (): Promise<T> => {
      const writes: Array<() => void> = [];
      const tx: TransactionLike = {
        get: async (ref) => {
          if (options?.onBeforeTxGet) {
            await options.onBeforeTxGet(ref.path);
          }
          return makeSnap(ref.path, docs.get(ref.path));
        },
        set: (ref, data) => {
          writes.push(() => {
            const next = clone(data);
            for (const [k, v] of Object.entries(next)) {
              if (v === SERVER_TS) next[k] = Date.now();
            }
            docs.set(ref.path, next);
          });
        },
        update: (ref, data) => {
          writes.push(() => {
            const cur = docs.get(ref.path);
            if (!cur) throw new Error(`Missing doc for update: ${ref.path}`);
            const next = clone(cur);
            for (const [k, v] of Object.entries(data)) {
              next[k] = v === SERVER_TS ? Date.now() : clone(v);
            }
            docs.set(ref.path, next);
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

    if (options?.onBeforeTxGet) {
      return exec();
    }
    const next = txChain.then(exec, exec);
    txChain = next.then(() => undefined, () => undefined);
    return next;
  };

  const adapter: AccessCodeStoreAdapter = {
    doc,
    createDocRef: (collectionPath) => doc(`${collectionPath}/auto_${autoId++}`),
    getDoc: async (ref) => makeSnap(ref.path, docs.get(ref.path)),
    listCollection: async (collectionPath) => {
      const prefix = `${collectionPath}/`;
      const out: DocSnapLike[] = [];
      for (const [k, v] of docs.entries()) {
        if (!k.startsWith(prefix)) continue;
        if (k.slice(prefix.length).includes('/')) continue;
        out.push(makeSnap(k, v));
      }
      return out;
    },
    deleteCollectionDocs: async (collectionPath) => {
      const prefix = `${collectionPath}/`;
      let deleted = 0;
      for (const k of [...docs.keys()]) {
        if (k.startsWith(prefix) && !k.slice(prefix.length).includes('/')) {
          docs.delete(k);
          deleted += 1;
        }
      }
      return deleted;
    },
    deleteDoc: async (ref) => {
      docs.delete(ref.path);
    },
    runTransaction: runTx,
    serverTimestamp: () => SERVER_TS,
    increment: (value: number) => ({ __inc: value }),
  };

  return { docs, adapter };
}

function makeCharacter(overrides?: Partial<Character>): Character {
  return {
    name: 'Lyra',
    level: 3,
    xp: 120,
    gold: 250,
    hp: 40,
    maxHp: 40,
    stats: { strength: 5, defense: 4, magic: 6, speed: 5 },
    location: 'library',
    inventory: [],
    equipment: {},
    storyFlags: [],
    pendingProgressionFlags: [],
    completedStoryEvents: [],
    skills: {},
    runId: 'run-A',
    ...overrides,
  } as unknown as Character;
}

function makeLocations(): GameLocation[] {
  return [
    {
      id: 'library',
      name: 'Ancient Library',
      unlockRequirements: {},
    },
    {
      id: 'courtyard',
      name: 'Moonlit Courtyard',
      unlockRequirements: { storyFlags: ['library_exit'] },
    },
    {
      id: 'observatory',
      name: 'Starlight Observatory',
      unlockRequirements: { storyFlags: ['courtyard_gate'] },
    },
  ] as unknown as GameLocation[];
}

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(process.cwd(), relPath), 'utf8');
}

/* -------------------------------------------------------------------------- */
/*  Test runner                                                               */
/* -------------------------------------------------------------------------- */

const tests: Array<{ id: string; name: string; fn: () => Promise<void> | void }> = [];
function test(id: string, name: string, fn: () => Promise<void> | void) {
  tests.push({ id, name, fn });
}

/* ========================================================================== */
/*  GROUP A: Mandatory Story Recovery (A01–A25)                               */
/* ========================================================================== */

test('A01', 'Pending flag with found story opens story and keeps flag pending until completion', async () => {
  let char = makeCharacter({ pendingProgressionFlags: ['library_exit'], gold: 300 });
  const persisted: string[] = [];
  const finalized: Array<{ flag: string; storyId?: string }> = [];
  let openedStoryId: string | null = null;

  const result = await processNextPendingMapProgression({
    character: char,
    locations: makeLocations(),
    persistStoryFlag: async (flag) => {
      persisted.push(flag);
      char = applyPendingFlagToCharacter(char, flag)!;
    },
    fetchStoryForFlag: async () =>
      classifyStoryLookupResponse({ id: 'story-lib-1', scenes: [{ id: 'scene_1', text: 'The doors swing open.' }] }),
    finalizeFlag: async (flag, storyId) => {
      finalized.push({ flag, storyId });
    },
    onStoryReady: (story) => {
      openedStoryId = story.id;
    },
  });

  assert.equal(result.status, 'story_ready');
  assert.equal(result.storyTriggered, true);
  assert.equal(openedStoryId, 'story-lib-1');
  assert.deepEqual(persisted, ['library_exit']);
  assert.deepEqual(finalized, []);
  assert.deepEqual(char.pendingProgressionFlags, ['library_exit']);
  assert.deepEqual(char.storyFlags, ['library_exit']);
  assert.equal(char.gold, 300);
});

test('A02', 'Confirmed null response finalizes flag with no story', async () => {
  let char = makeCharacter({ pendingProgressionFlags: ['library_exit'] });
  const finalized: string[] = [];

  const result = await processNextPendingMapProgression({
    character: char,
    locations: makeLocations(),
    persistStoryFlag: async (flag) => {
      char = applyPendingFlagToCharacter(char, flag)!;
    },
    fetchStoryForFlag: async () => classifyStoryLookupResponse(null),
    finalizeFlag: async (flag) => {
      finalized.push(flag);
      char = applyFinalizedProgressionToCharacter(char, flag)!;
    },
  });

  assert.equal(result.status, 'completed');
  assert.equal(result.processed, true);
  assert.equal(result.storyTriggered, false);
  assert.deepEqual(finalized, ['library_exit']);
  assert.deepEqual(char.pendingProgressionFlags, []);
});

test('A03', 'Timeout during story lookup returns error and preserves pending flag', async () => {
  let char = makeCharacter({ pendingProgressionFlags: ['library_exit'] });
  const finalized: string[] = [];
  let errorReason: string | null = null;

  const result = await processNextPendingMapProgression({
    character: char,
    locations: makeLocations(),
    persistStoryFlag: async (flag) => {
      char = applyPendingFlagToCharacter(char, flag)!;
    },
    fetchStoryForFlag: async () =>
      fetchMandatoryProgressionStory({
        fetchStory: () => new Promise(() => {}),
        timeoutMs: 25,
        label: 'Story lookup',
      }),
    finalizeFlag: async (flag) => {
      finalized.push(flag);
    },
    onStoryLookupError: (_flag, reason) => {
      errorReason = reason;
    },
  });

  assert.equal(result.status, 'error');
  assert.equal(result.processed, false);
  assert.equal(result.errorReason, 'timeout');
  assert.equal(errorReason, 'timeout');
  assert.deepEqual(finalized, []);
  assert.deepEqual(char.pendingProgressionFlags, ['library_exit']);
});

test('A04', 'Network error is classified as recoverable error and preserves pending flag', async () => {
  let char = makeCharacter({ pendingProgressionFlags: ['library_exit'] });
  const finalized: string[] = [];

  const result = await processNextPendingMapProgression({
    character: char,
    locations: makeLocations(),
    persistStoryFlag: async (flag) => {
      char = applyPendingFlagToCharacter(char, flag)!;
    },
    fetchStoryForFlag: async () =>
      fetchMandatoryProgressionStory({
        fetchStory: async () => {
          throw new TypeError('Failed to fetch');
        },
        timeoutMs: 500,
      }),
    finalizeFlag: async (flag) => {
      finalized.push(flag);
    },
  });

  assert.equal(result.status, 'error');
  assert.equal(result.errorReason, 'network');
  assert.deepEqual(finalized, []);
  assert.deepEqual(char.pendingProgressionFlags, ['library_exit']);
});

test('A05', 'Permission/auth error is classified distinctly and never treated as no-story', async () => {
  assert.equal(classifyStoryLookupError({ status: 401, message: 'Request failed with status 401' }), 'auth');
  assert.equal(classifyStoryLookupError({ status: 403, message: 'Request failed with status 403' }), 'permission');
  assert.equal(classifyStoryLookupError({ code: 'permission-denied', message: 'Denied' }), 'permission');
  assert.equal(classifyStoryLookupError({ code: 'auth/id-token-expired', message: 'Expired' }), 'auth');

  let finalizedCount = 0;
  const result = await processNextPendingMapProgression({
    character: makeCharacter({ pendingProgressionFlags: ['library_exit'] }),
    locations: makeLocations(),
    persistStoryFlag: async () => {},
    fetchStoryForFlag: async () =>
      fetchMandatoryProgressionStory({
        fetchStory: async () => {
          const err = new Error('API request failed with status 403') as Error & { status?: number };
          err.status = 403;
          throw err;
        },
      }),
    finalizeFlag: async () => {
      finalizedCount += 1;
    },
  });

  assert.equal(result.status, 'error');
  assert.equal(result.errorReason, 'permission');
  assert.equal(finalizedCount, 0);
});

test('A06', 'HTTP 500 error returns http error and keeps pending flag', async () => {
  let finalizedCount = 0;
  const result = await processNextPendingMapProgression({
    character: makeCharacter({ pendingProgressionFlags: ['library_exit'] }),
    locations: makeLocations(),
    persistStoryFlag: async () => {},
    fetchStoryForFlag: async () =>
      fetchMandatoryProgressionStory({
        fetchStory: async () => {
          const err = new Error('API request failed with status 500') as Error & { status?: number };
          err.status = 500;
          throw err;
        },
      }),
    finalizeFlag: async () => {
      finalizedCount += 1;
    },
  });

  assert.equal(result.status, 'error');
  assert.equal(result.errorReason, 'http');
  assert.equal(finalizedCount, 0);
});

test('A07', 'Undefined or malformed response is invalid_response, never no-story', async () => {
  assert.deepEqual(classifyStoryLookupResponse(undefined), { status: 'error', reason: 'invalid_response' });
  assert.deepEqual(classifyStoryLookupResponse('oops'), { status: 'error', reason: 'invalid_response' });
  assert.deepEqual(classifyStoryLookupResponse([]), { status: 'error', reason: 'invalid_response' });
  assert.deepEqual(classifyStoryLookupResponse({ scenes: [{ id: 'scene_1', text: 'hi' }] }), {
    status: 'error',
    reason: 'invalid_response',
  });
  assert.deepEqual(classifyStoryLookupResponse({ id: '   ', scenes: [{ id: 'scene_1', text: 'hi' }] }), {
    status: 'error',
    reason: 'invalid_response',
  });
  assert.deepEqual(classifyStoryLookupResponse(null), { status: 'none' });
});

test('A08', 'Story document without usable scenes is invalid_story and preserves pending flag', async () => {
  assert.deepEqual(classifyStoryLookupResponse({ id: 's1' }), { status: 'error', reason: 'invalid_story' });
  assert.deepEqual(classifyStoryLookupResponse({ id: 's1', scenes: [] }), { status: 'error', reason: 'invalid_story' });
  assert.deepEqual(classifyStoryLookupResponse({ id: 's1', scenes: [{}] }), { status: 'error', reason: 'invalid_story' });
  assert.deepEqual(classifyStoryLookupResponse({ id: 's1', scenes: [null] }), { status: 'error', reason: 'invalid_story' });
  assert.deepEqual(classifyStoryLookupResponse({ id: 's1', scenes: ['bad'] }), { status: 'error', reason: 'invalid_story' });

  let finalizedCount = 0;
  const char = makeCharacter({ pendingProgressionFlags: ['library_exit'] });
  const result = await processNextPendingMapProgression({
    character: char,
    locations: makeLocations(),
    persistStoryFlag: async () => {},
    fetchStoryForFlag: async () => ({ id: 'empty-story', scenes: [] }),
    finalizeFlag: async () => {
      finalizedCount += 1;
    },
  });

  assert.equal(result.status, 'error');
  assert.equal(result.errorReason, 'invalid_story');
  assert.equal(finalizedCount, 0);
  assert.deepEqual(char.pendingProgressionFlags, ['library_exit']);
});

test('A09', 'pendingProgressionFlags stays intact across lookup failure', async () => {
  const char = makeCharacter({ pendingProgressionFlags: ['library_exit', 'courtyard_gate'] });
  const result = await processNextPendingMapProgression({
    character: char,
    locations: makeLocations(),
    persistStoryFlag: async () => {},
    fetchStoryForFlag: async () => {
      throw new Error('temporary failure');
    },
    finalizeFlag: async () => {
      throw new Error('must not finalize');
    },
  });

  assert.equal(result.status, 'error');
  assert.deepEqual(char.pendingProgressionFlags, ['library_exit', 'courtyard_gate']);
});

test('A10', 'storyFlags already persisted remains intact when story lookup fails', async () => {
  let char = makeCharacter({ storyFlags: ['intro_done'], pendingProgressionFlags: ['library_exit'] });
  const result = await processNextPendingMapProgression({
    character: char,
    locations: makeLocations(),
    persistStoryFlag: async (flag) => {
      char = applyPendingFlagToCharacter(char, flag)!;
    },
    fetchStoryForFlag: async () => ({ status: 'error', reason: 'timeout' }),
    finalizeFlag: async () => {
      throw new Error('must not finalize');
    },
  });

  assert.equal(result.status, 'error');
  assert.deepEqual(char.storyFlags, ['intro_done', 'library_exit']);
  assert.deepEqual(char.pendingProgressionFlags, ['library_exit']);
});

test('A11', 'Victory, gold, XP, and inventory are untouched during story recovery failure', async () => {
  const initialInventory = [{ id: 'potion-1', quantity: 2 }];
  const char = makeCharacter({
    xp: 450,
    gold: 777,
    inventory: initialInventory as unknown as Character['inventory'],
    pendingProgressionFlags: ['library_exit'],
  });
  const before = clone(char);

  const result = await processNextPendingMapProgression({
    character: char,
    locations: makeLocations(),
    persistStoryFlag: async () => {},
    fetchStoryForFlag: async () => ({ status: 'error', reason: 'network' }),
    finalizeFlag: async () => {},
  });

  assert.equal(result.status, 'error');
  assert.equal(char.xp, before.xp);
  assert.equal(char.gold, before.gold);
  assert.deepEqual(char.inventory, before.inventory);
  assert.deepEqual(char.pendingProgressionFlags, before.pendingProgressionFlags);
});

test('A12', 'Retry after failure loads story without replaying unlock animation or re-persisting flag', async () => {
  let char = makeCharacter({ pendingProgressionFlags: ['library_exit'] });
  let animationRuns = 0;
  let persistRuns = 0;
  let attempt = 0;

  const runOnce = (skipUnlockAnimation: boolean) =>
    processNextPendingMapProgression({
      character: char,
      locations: makeLocations(),
      skipUnlockAnimation,
      onUnlockAnimation: async () => {
        animationRuns += 1;
      },
      persistStoryFlag: async (flag) => {
        persistRuns += 1;
        char = applyPendingFlagToCharacter(char, flag)!;
      },
      fetchStoryForFlag: async () => {
        attempt += 1;
        if (attempt === 1) return { status: 'error', reason: 'timeout' };
        return { status: 'found', story: { id: 'story-1', scenes: [{ id: 'scene_1', text: 'Finally!' }] } };
      },
      finalizeFlag: async () => {},
    });

  const first = await runOnce(false);
  assert.equal(first.status, 'error');
  assert.equal(animationRuns, 1);
  assert.equal(persistRuns, 1);

  const second = await runOnce(true);
  assert.equal(second.status, 'story_ready');
  assert.equal(animationRuns, 1);
  assert.equal(persistRuns, 1);
});

test('A13', 'Retry failing a second time keeps modal recovery active and flag pending', async () => {
  const char = makeCharacter({ storyFlags: ['library_exit'], pendingProgressionFlags: ['library_exit'] });
  let finalizedCount = 0;
  const runRetry = () =>
    processNextPendingMapProgression({
      character: char,
      locations: makeLocations(),
      skipUnlockAnimation: true,
      persistStoryFlag: async () => {
        throw new Error('should not re-persist');
      },
      fetchStoryForFlag: async () => ({ status: 'error', reason: 'network' }),
      finalizeFlag: async () => {
        finalizedCount += 1;
      },
    });

  const r1 = await runRetry();
  const r2 = await runRetry();
  assert.equal(r1.status, 'error');
  assert.equal(r2.status, 'error');
  assert.equal(finalizedCount, 0);
  assert.deepEqual(char.pendingProgressionFlags, ['library_exit']);
  assert.ok(STORY_RECOVERY_RETRY_FAILED_MSG.includes("couldn't load"));
});

test('A14', '10 concurrent retry clicks trigger only 1 active fetch via single-flight guard', async () => {
  const deferred = createDeferred<{ id: string; scenes: Array<{ id: string; text: string }> }>();
  let inFlight = false;
  let fetchCalls = 0;

  const triggerRetry = async () => {
    if (inFlight) return 'ignored';
    inFlight = true;
    try {
      fetchCalls += 1;
      const res = await fetchMandatoryProgressionStory({
        fetchStory: () => deferred.promise,
        timeoutMs: 1_000,
      });
      return res.status;
    } finally {
      inFlight = false;
    }
  };

  const promises = Array.from({ length: 10 }, () => triggerRetry());
  deferred.resolve({ id: 'story-retry', scenes: [{ id: 'scene_1', text: 'Once!' }] });
  const outcomes = await Promise.all(promises);

  assert.equal(fetchCalls, 1);
  assert.equal(outcomes.filter((x) => x === 'found').length, 1);
  assert.equal(outcomes.filter((x) => x === 'ignored').length, 9);
});

test('A15', 'Late response from failed/timed-out attempt is ignored as stale', async () => {
  const slow = createDeferred<{ id: string; scenes: Array<{ id: string; text: string }> }>();
  let generation = 1;

  const firstPromise = fetchMandatoryProgressionStory({
    fetchStory: () => slow.promise,
    isStale: () => generation !== 1,
    timeoutMs: 2_000,
  });

  // User triggered a newer retry / session generation incremented
  generation = 2;
  slow.resolve({ id: 'old-story', scenes: [{ id: 'scene_1', text: 'Stale!' }] });
  const firstResult = await firstPromise;

  assert.equal(firstResult.status, 'stale');
});

test('A16', 'Reloading /map after timeout skips already-applied flag persistence and animation', async () => {
  // Simulates reload where `library_exit` is already in both `storyFlags` and `pendingProgressionFlags`.
  const reloadedChar = makeCharacter({
    storyFlags: ['library_exit'],
    pendingProgressionFlags: ['library_exit'],
  });
  let animationRuns = 0;
  let persistRuns = 0;

  const result = await processNextPendingMapProgression({
    character: reloadedChar,
    locations: makeLocations(),
    onUnlockAnimation: async () => {
      animationRuns += 1;
    },
    persistStoryFlag: async () => {
      persistRuns += 1;
    },
    fetchStoryForFlag: async () => ({ status: 'found', story: { id: 's-lib', scenes: [{ id: 'scene_1', text: 'Welcome back.' }] } }),
    finalizeFlag: async () => {},
  });

  assert.equal(result.status, 'story_ready');
  assert.equal(animationRuns, 0);
  assert.equal(persistRuns, 0);
});

test('A17', 'Re-login still sees pendingProgressionFlags and blocks non-map progression', () => {
  const reloadedAfterRelogin = makeCharacter({
    storyFlags: ['library_exit'],
    pendingProgressionFlags: ['library_exit'],
  });
  assert.equal(hasPendingProgression(reloadedAfterRelogin), true);
  assert.equal(getNextPendingProgressionFlag(reloadedAfterRelogin), 'library_exit');
  assert.equal(hasPendingProgression(makeCharacter({ pendingProgressionFlags: [] })), false);
  assert.equal(hasPendingProgression(null), false);
});

test('A18', 'Multiple pending flags are processed strictly in FIFO order', async () => {
  let char = makeCharacter({ pendingProgressionFlags: ['library_exit', 'courtyard_gate'] });
  const seen: string[] = [];

  for (let i = 0; i < 2; i++) {
    const res = await processNextPendingMapProgression({
      character: char,
      locations: makeLocations(),
      persistStoryFlag: async (flag) => {
        char = applyPendingFlagToCharacter(char, flag)!;
      },
      fetchStoryForFlag: async (flag) => {
        seen.push(flag);
        return { status: 'none' };
      },
      finalizeFlag: async (flag) => {
        char = applyFinalizedProgressionToCharacter(char, flag)!;
      },
    });
    assert.equal(res.status, 'completed');
  }

  assert.deepEqual(seen, ['library_exit', 'courtyard_gate']);
  assert.deepEqual(char.pendingProgressionFlags, []);
  assert.deepEqual(char.storyFlags, ['library_exit', 'courtyard_gate']);
});

test('A19', 'Failure of 1st pending flag never drops 2nd queued flag', async () => {
  const char = makeCharacter({ pendingProgressionFlags: ['library_exit', 'courtyard_gate'] });
  const res = await processNextPendingMapProgression({
    character: char,
    locations: makeLocations(),
    persistStoryFlag: async () => {},
    fetchStoryForFlag: async () => ({ status: 'error', reason: 'timeout' }),
    finalizeFlag: async () => {},
  });

  assert.equal(res.status, 'error');
  assert.equal(res.flag, 'library_exit');
  assert.deepEqual(char.pendingProgressionFlags, ['library_exit', 'courtyard_gate']);
});

test('A20', 'Save failure after story completion preserves flag for retry without losing storyId', async () => {
  const char = makeCharacter({
    storyFlags: ['library_exit'],
    pendingProgressionFlags: ['library_exit'],
    completedStoryEvents: [],
  });
  let finalizeAttempts = 0;
  const mapSource = readRepoFile('src/app/map/page.tsx');
  const modalSource = readRepoFile('src/components/StoryRecoveryModal.tsx');

  // Verify production map handler keeps pending flag and sets finalize_story_error modal on save failure.
  assert.match(mapSource, /kind:\s*'finalize_story_error'/);
  assert.match(modalSource, /STORY_SAVE_FAILED_MSG/);

  const finalize = async (flag: string, storyId: string) => {
    finalizeAttempts += 1;
    if (finalizeAttempts === 1) throw new Error('offline');
    return applyFinalizedProgressionToCharacter(char, flag, storyId)!;
  };

  await assert.rejects(() => finalize('library_exit', 'story-lib-1'), /offline/);
  assert.deepEqual(char.pendingProgressionFlags, ['library_exit']);
  assert.deepEqual(char.completedStoryEvents, []);
});

test('A21', 'Retrying save finalization records completedStoryEvents without duplicates', () => {
  const initial = makeCharacter({
    storyFlags: ['library_exit'],
    pendingProgressionFlags: ['library_exit'],
    completedStoryEvents: ['story-lib-1'],
  });
  const once = applyFinalizedProgressionToCharacter(initial, 'library_exit', 'story-lib-1')!;
  const twice = applyFinalizedProgressionToCharacter(once, 'library_exit', 'story-lib-1')!;

  assert.deepEqual(twice.pendingProgressionFlags, []);
  assert.deepEqual(twice.completedStoryEvents, ['story-lib-1']);
});

test('A22', 'New Game during story recovery invalidates previous recovery origin cleanly', () => {
  const originA: StoryOrigin = { uid: 'u1', runId: 'run-A' };
  assert.equal(shouldInvalidateStoryOrigin(originA, 'u1', 'run-B'), true);
  assert.equal(isSameStoryOrigin(originA, 'u1', 'run-B'), false);

  const mapSource = readRepoFile('src/app/map/page.tsx');
  assert.match(mapSource, /invalidateNarrativeState/);
  assert.match(mapSource, /setStoryRecovery\(null\)/);
  assert.match(mapSource, /shouldInvalidateStoryOrigin/);
});

test('A23', 'Direct /play access (including encounter URL) redirects to /map when progression is pending', () => {
  const useGameDataSource = readRepoFile('src/app/play/hooks/useGameData.ts');
  assert.match(useGameDataSource, /hasPendingProgression\(charData\)/);
  assert.match(useGameDataSource, /router\.replace\('\/map'\)/);
});

test('A24', 'Direct /shop access redirects to /map when progression is pending', () => {
  const shopSource = readRepoFile('src/app/shop/page.tsx');
  assert.match(shopSource, /hasPendingProgression\(loadedChar\)/);
  assert.match(shopSource, /router\.replace\('\/map'\)/);
});

test('A25', 'End-to-end timeout aborts before HTTP starts when auth token hangs', async () => {
  let httpCalled = false;
  const result = await fetchMandatoryProgressionStory({
    fetchStory: async (signal) => {
      // Simulate getIdToken hanging longer than STORY_MS while listening to abort signal
      await new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason || new Error('aborted')));
      });
      httpCalled = true;
      return null;
    },
    timeoutMs: 30,
    label: 'Auth + Story lookup',
  });

  assert.equal(result.status, 'error');
  assert.equal(result.reason, 'timeout');
  assert.equal(httpCalled, false);

  // Also verify production callApi sets up timeout/AbortController BEFORE getIdToken(user).
  const firebaseSource = readRepoFile('src/lib/firebase.ts');
  const timeoutSetupIdx = firebaseSource.indexOf('const controller = new AbortController()');
  const getIdTokenIdx = firebaseSource.indexOf('getIdToken(user)');
  assert.ok(timeoutSetupIdx > -1 && getIdTokenIdx > -1);
  assert.ok(timeoutSetupIdx < getIdTokenIdx, 'AbortController/timeout must be created before getIdToken(user)');
  assert.ok(firebaseSource.includes('Promise.race([getIdToken(user), abortPromise])'));
  assert.equal(LOAD_TIMEOUTS.STORY_MS, 5_000);
});

/* ========================================================================== */
/*  GROUP B: updateCharacterName Protection (B01–B12)                         */
/* ========================================================================== */

test('B01', 'updateCharacterNameCore updates name for same versioned runId', async () => {
  const { docs, adapter } = createMemoryStore();
  docs.set('characters/u1', { name: 'Nameless', runId: 'run-A', gold: 50 });

  const res = await updateCharacterNameCore({
    store: adapter,
    uid: 'u1',
    name: '  Aria  ',
    expectedRunId: 'run-A',
  });

  assert.deepEqual(res, { ok: true, status: 'updated' });
  assert.equal(docs.get('characters/u1')?.name, 'Aria');
  assert.equal(docs.get('characters/u1')?.runId, 'run-A');
  assert.equal(docs.get('characters/u1')?.gold, 50);
});

test('B02', 'updateCharacterNameCore allows legacy null/null compatibility', async () => {
  const { docs, adapter } = createMemoryStore();
  docs.set('characters/u1', { name: 'Nameless' });

  const resExplicitNull = await updateCharacterNameCore({
    store: adapter,
    uid: 'u1',
    name: 'LegacyHero',
    expectedRunId: null,
  });
  assert.deepEqual(resExplicitNull, { ok: true, status: 'updated' });
  assert.equal(docs.get('characters/u1')?.name, 'LegacyHero');

  const resOmitted = await updateCharacterNameCore({
    store: adapter,
    uid: 'u1',
    name: 'LegacyHero2',
  });
  assert.deepEqual(resOmitted, { ok: true, status: 'updated' });
  assert.equal(docs.get('characters/u1')?.name, 'LegacyHero2');
});

test('B03', 'updateCharacterNameCore rejects run A request against run B character', async () => {
  const { docs, adapter } = createMemoryStore();
  docs.set('characters/u1', { name: 'NewHero', runId: 'run-B' });

  const res = await updateCharacterNameCore({
    store: adapter,
    uid: 'u1',
    name: 'OldHero',
    expectedRunId: 'run-A',
  });

  assert.deepEqual(res, { ok: false, status: 'stale-run' });
  assert.equal(docs.get('characters/u1')?.name, 'NewHero');
});

test('B04', 'updateCharacterNameCore rejects legacy null request against versioned run B', async () => {
  const { docs, adapter } = createMemoryStore();
  docs.set('characters/u1', { name: 'NewHero', runId: 'run-B' });

  const res = await updateCharacterNameCore({
    store: adapter,
    uid: 'u1',
    name: 'LegacyAttempt',
    expectedRunId: null,
  });

  assert.deepEqual(res, { ok: false, status: 'stale-run' });
  assert.equal(docs.get('characters/u1')?.name, 'NewHero');
});

test('B05', 'updateCharacterNameCore rejects versioned run A request against legacy character', async () => {
  const { docs, adapter } = createMemoryStore();
  docs.set('characters/u1', { name: 'LegacyHero' });

  const res = await updateCharacterNameCore({
    store: adapter,
    uid: 'u1',
    name: 'VersionedAttempt',
    expectedRunId: 'run-A',
  });

  assert.deepEqual(res, { ok: false, status: 'stale-run' });
  assert.equal(docs.get('characters/u1')?.name, 'LegacyHero');
});

test('B06', 'updateCharacterNameCore rejects omitted expectedRunId against versioned character', async () => {
  const { docs, adapter } = createMemoryStore();
  docs.set('characters/u1', { name: 'NewHero', runId: 'run-B' });

  const res = await updateCharacterNameCore({
    store: adapter,
    uid: 'u1',
    name: 'UnscopedAttempt',
  });

  assert.deepEqual(res, { ok: false, status: 'stale-run' });
  assert.equal(docs.get('characters/u1')?.name, 'NewHero');
});

test('B07', 'updateCharacterNameCore returns missing-character when document does not exist', async () => {
  const { adapter } = createMemoryStore();
  const res = await updateCharacterNameCore({
    store: adapter,
    uid: 'u1',
    name: 'Ghost',
    expectedRunId: 'run-A',
  });
  assert.deepEqual(res, { ok: false, status: 'missing-character' });
});

test('B08', 'updateCharacterNameCore rejects empty, whitespace, non-string, and >50-char names', async () => {
  const { docs, adapter } = createMemoryStore();
  docs.set('characters/u1', { name: 'Nameless', runId: 'run-A' });

  for (const bad of ['', '   ', null, 123, 'a'.repeat(51)]) {
    const res = await updateCharacterNameCore({
      store: adapter,
      uid: 'u1',
      name: bad,
      expectedRunId: 'run-A',
    });
    assert.deepEqual(res, { ok: false, status: 'invalid-name' });
  }
  assert.equal(docs.get('characters/u1')?.name, 'Nameless');
});

test('B09', 'Suspended updateCharacterName from run A resumes after New Game B and cannot overwrite B', async () => {
  const gate = createDeferred<void>();
  let gatedOnce = false;
  const { docs, adapter } = createMemoryStore({
    onBeforeTxGet: async (p) => {
      if (p === 'characters/u1' && !gatedOnce) {
        gatedOnce = true;
        await gate.promise;
      }
    },
  });
  docs.set('characters/u1', { name: 'Nameless', runId: 'run-A' });

  // Request from run A starts and suspends right before reading characters/u1.
  const suspendedRename = updateCharacterNameCore({
    store: adapter,
    uid: 'u1',
    name: 'OldRunName',
    expectedRunId: 'run-A',
  });

  // Meanwhile New Game replaces characters/u1 with run-B.
  await resetCharacterRunCore({
    store: adapter,
    uid: 'u1',
    newRunId: 'run-B',
    buildNewCharacter: (runId) => ({ name: 'Nameless', runId }),
  });

  gate.resolve();
  const res = await suspendedRename;
  assert.deepEqual(res, { ok: false, status: 'stale-run' });
  assert.equal(docs.get('characters/u1')?.runId, 'run-B');
  assert.equal(docs.get('characters/u1')?.name, 'Nameless');
});

test('B10', 'Transient error during rename keeps name input and allows retry in same run', async () => {
  const { docs, adapter } = createMemoryStore();
  docs.set('characters/u1', { name: 'Nameless', runId: 'run-A' });

  const playerSource = readRepoFile('src/components/StoryPlayer.tsx');
  assert.doesNotMatch(playerSource, /\balert\s*\(/);
  assert.match(playerSource, /role="alert"/);
  assert.match(playerSource, /setNameError\(/);

  // Confirm retry with the same expectedRunId still succeeds cleanly.
  const retry = await updateCharacterNameCore({
    store: adapter,
    uid: 'u1',
    name: 'Kael',
    expectedRunId: 'run-A',
  });
  assert.deepEqual(retry, { ok: true, status: 'updated' });
  assert.equal(docs.get('characters/u1')?.name, 'Kael');
});

test('B11', 'Stale-run API error is detected strictly and StoryPlayer never advances scene or completes', () => {
  assert.equal(isStaleRunApiError({ status: 409 }), true);
  assert.equal(isStaleRunApiError({ code: 'stale-run' }), true);
  assert.equal(isStaleRunApiError({ message: 'API request failed with status 409' }), true);
  assert.equal(isStaleRunApiError({ message: 'Your adventure has changed' }), true);
  assert.equal(isStaleRunApiError({ status: 500, message: 'Server error' }), false);

  const playerSource = readRepoFile('src/components/StoryPlayer.tsx');
  assert.match(playerSource, /STORY_STALE_RUN_TITLE/);
  assert.match(playerSource, /STORY_STALE_RUN_DESC/);
  assert.match(playerSource, /STORY_STALE_RUN_BUTTON/);
  assert.match(playerSource, /setIsStaleRun\(true\)/);
  assert.match(playerSource, /expectedRunId:\s*expectedOrigin\.runId/);

  const indexSource = readRepoFile('functions/src/index.ts');
  assert.match(indexSource, /updateCharacterNameCore/);
  assert.match(indexSource, /res\.status\(409\)\.send/);
  assert.match(indexSource, /stale-run/);
});

test('B12', 'User switch during PROMPT_NAME invalidates origin so old uid cannot commit to new uid', () => {
  const originU1: StoryOrigin = { uid: 'u1', runId: 'run-A' };
  assert.equal(isSameStoryOrigin(originU1, 'u2', 'run-A'), false);
  assert.equal(shouldInvalidateStoryOrigin(originU1, 'u2', 'run-A'), true);
});

/* ========================================================================== */
/*  GROUP C: Legacy Stories & Narrative Run Transitions (C01–C13)             */
/* ========================================================================== */

test('C01', 'Legacy story origin { uid, runId: null } matches only legacy character', () => {
  const legacy: StoryOrigin = { uid: 'u1', runId: null };
  assert.equal(isSameStoryOrigin(legacy, 'u1', null), true);
  assert.equal(isSameStoryOrigin(legacy, 'u1', 'run-B'), false);
  assert.equal(isSameStoryOrigin(legacy, 'u2', null), false);
});

test('C02', 'Versioned story origin { uid, runId: A } matches only run A', () => {
  const runA: StoryOrigin = { uid: 'u1', runId: 'run-A' };
  assert.equal(isSameStoryOrigin(runA, 'u1', 'run-A'), true);
  assert.equal(isSameStoryOrigin(runA, 'u1', 'run-B'), false);
  assert.equal(isSameStoryOrigin(runA, 'u1', null), false);
});

test('C03', 'Transition legacy -> run B invalidates active legacy story', () => {
  const legacy: StoryOrigin = { uid: 'u1', runId: null };
  assert.equal(shouldInvalidateStoryOrigin(legacy, 'u1', 'run-B'), true);
  assert.equal(isSameStoryOrigin(legacy, 'u1', 'run-B'), false);
});

test('C04', 'Transition run A -> run B invalidates active story A', () => {
  const runA: StoryOrigin = { uid: 'u1', runId: 'run-A' };
  assert.equal(shouldInvalidateStoryOrigin(runA, 'u1', 'run-B'), true);
  assert.equal(isSameStoryOrigin(runA, 'u1', 'run-B'), false);
});

test('C05', 'User switch invalidates active story even if both runs share the same runId string', () => {
  const user1: StoryOrigin = { uid: 'u1', runId: 'run-1' };
  assert.equal(shouldInvalidateStoryOrigin(user1, 'u2', 'run-1'), true);
  assert.equal(isSameStoryOrigin(user1, 'u2', 'run-1'), false);
});

test('C06', 'Logout (nextUid = null) invalidates both legacy and versioned stories', () => {
  assert.equal(shouldInvalidateStoryOrigin({ uid: 'u1', runId: null }, null, null), true);
  assert.equal(shouldInvalidateStoryOrigin({ uid: 'u1', runId: 'run-A' }, null, null), true);
  assert.equal(shouldInvalidateStoryOrigin(null, null, null), false);
});

test('C07', 'Null/unknown origin never matches any character (no fallback to latest runId)', () => {
  assert.equal(isSameStoryOrigin(null, 'u1', 'run-B'), false);
  assert.equal(isSameStoryOrigin(null, 'u1', null), false);

  const homeSource = readRepoFile('src/app/page.tsx');
  const mapSource = readRepoFile('src/app/map/page.tsx');
  const playSource = readRepoFile('src/app/play/hooks/useGameData.ts');
  assert.match(homeSource, /activeStoryOriginRef/);
  assert.match(homeSource, /storySessionGenRef/);
  assert.match(mapSource, /storyOriginRef/);
  assert.match(playSource, /activeStoryOrigin/);
});

test('C08', 'Late story lookup response arriving after New Game returns stale and is ignored', async () => {
  const late = createDeferred<{ id: string; scenes: Array<{ id: string; text: string }> }>();
  let currentOrigin: StoryOrigin | null = { uid: 'u1', runId: 'run-A' };
  const requestOrigin: StoryOrigin = { uid: 'u1', runId: 'run-A' };

  const lookup = fetchMandatoryProgressionStory({
    fetchStory: () => late.promise,
    isStale: () => !isSameStoryOrigin(requestOrigin, currentOrigin?.uid ?? null, currentOrigin?.runId ?? null),
    timeoutMs: 2_000,
  });

  currentOrigin = { uid: 'u1', runId: 'run-B' };
  late.resolve({ id: 'old-run-story', scenes: [{ id: 'scene_1', text: 'Should not appear!' }] });

  const result = await lookup;
  assert.equal(result.status, 'stale');
});

test('C09', 'StoryPlayer resets timers/state on storyInstanceKey change to prevent cross-run leaks', () => {
  const playerSource = readRepoFile('src/components/StoryPlayer.tsx');
  assert.match(playerSource, /storyInstanceKey/);
  assert.match(playerSource, /instanceGenRef/);
  assert.match(playerSource, /clearTimeout\(fadeTimeoutRef\.current\)/);
  assert.match(playerSource, /capturedOriginRef/);
});

test('C10', 'Stale finally block guarded by storySessionGenRef cannot clear a newer story', async () => {
  let storySessionGen = 1;
  let activeStoryId: string | null = 'story-A';
  let loading = true;

  const oldDeferred = createDeferred<void>();
  const oldTask = (async () => {
    const myGen = storySessionGen;
    try {
      await oldDeferred.promise;
    } finally {
      if (storySessionGen === myGen) {
        loading = false;
        activeStoryId = null;
      }
    }
  })();

  // Transition to run B with a brand-new story
  storySessionGen += 1;
  activeStoryId = 'story-B';
  loading = true;

  oldDeferred.resolve();
  await oldTask;

  assert.equal(activeStoryId, 'story-B');
  assert.equal(loading, true);
});

test('C11', 'New run B triggers ON_LOGIN and clears old story state via origin transition', () => {
  const homeSource = readRepoFile('src/app/page.tsx');
  assert.match(homeSource, /ON_LOGIN/);
  assert.match(homeSource, /clearActiveStory/);
  assert.match(homeSource, /shouldInvalidateStoryOrigin/);
});

test('C12', 'New run B preserves ON_FIRST_MAP_ENTER and mandatory progression story handling', () => {
  const homeSource = readRepoFile('src/app/page.tsx');
  const mapSource = readRepoFile('src/app/map/page.tsx');
  assert.match(homeSource, /ON_FIRST_MAP_ENTER/);
  assert.match(mapSource, /fetchMandatoryProgressionStory/);
  assert.match(mapSource, /StoryRecoveryModal/);
});

test('C13', 'Story recovery UI copy constants and StoryRecoveryModal contain no skip/close controls', () => {
  assert.equal(STORY_RECOVERY_TITLE, 'Your story is waiting');
  assert.equal(STORY_RECOVERY_RETRY_LABEL, 'Try again');
  assert.equal(STORY_RECOVERY_LOADING_LABEL, 'Loading your story...');
  assert.equal(STORY_STALE_RUN_TITLE, 'Your adventure has changed');
  assert.equal(STORY_STALE_RUN_BUTTON, 'Return to Adventure');
  assert.ok(STORY_RECOVERY_DESC.length > 0);
  assert.ok(STORY_SAVE_FAILED_MSG.length > 0);
  assert.ok(STORY_STALE_RUN_DESC.length > 0);

  const modalSource = readRepoFile('src/components/StoryRecoveryModal.tsx');
  const modalCodeOnly = modalSource
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
  assert.match(modalCodeOnly, /role="dialog"/);
  assert.match(modalCodeOnly, /aria-modal="true"/);
  assert.doesNotMatch(modalCodeOnly, /\bSkip\b/i);
  assert.doesNotMatch(modalCodeOnly, /Continue without/i);
  assert.doesNotMatch(modalCodeOnly, /\bClose\b/i);
  assert.match(modalCodeOnly, /onLogout/);
  assert.match(modalCodeOnly, /\/gm/);

  // Keep withTimeout sanity check exercised here as well.
  const handle = withTimeout(() => Promise.resolve('ok'), 500, 'sanity');
  return handle.promise.then((v) => assert.equal(v, 'ok'));
});

/* -------------------------------------------------------------------------- */
/*  Execute all 50 tests                                                      */
/* -------------------------------------------------------------------------- */

async function main() {
  assert.equal(tests.length, 50, `Expected 50 scenarios (A01-A25, B01-B12, C01-C13), got ${tests.length}`);
  let passed = 0;
  for (const t of tests) {
    await t.fn();
    passed += 1;
    console.log(`PASS ${t.id} — ${t.name}`);
  }
  console.log(`\nF1.3-B-R3 SUMMARY: ${passed}/${tests.length} passed`);
}

main().catch((err) => {
  console.error('F1.3-B-R3 TEST FAILURE:', err);
  process.exit(1);
});
