import assert from 'node:assert/strict';
import http from 'node:http';
import Module from 'node:module';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { Character, GameLocation, StoryEvent } from '../../types/game';
import {
  applyFinalizedProgressionToCharacter,
  applyPendingFlagToCharacter,
  classifyStoryLookupError,
  fetchMandatoryProgressionStory,
  processNextPendingMapProgression,
  STORY_EMPTY_RESPONSE_ERROR,
} from '../progression';

const req = createRequire(import.meta.url);
const ROOT = process.cwd();
const EXPRESS_PATH = path.join(ROOT, 'functions/node_modules/express');
const COMPILED_FUNCTIONS_PATH = path.join(ROOT, 'functions/lib/index.js');

const express = req(EXPRESS_PATH);
const expressPkg = req(path.join(EXPRESS_PATH, 'package.json')) as { version: string };

/* -------------------------------------------------------------------------- */
/*  Synthetic in-memory Firestore & Auth wired into real compiled index.js    */
/* -------------------------------------------------------------------------- */

type SyntheticDoc = Record<string, unknown>;

interface SyntheticState {
  characters: Map<string, SyntheticDoc>;
  stories: Array<{ id: string; data: SyntheticDoc }>;
  throwOnStoriesGet: Error | null;
}

const state: SyntheticState = {
  characters: new Map(),
  stories: [],
  throwOnStoriesGet: null,
};

function makeQuery(filters: Array<{ field: string; op: string; value: unknown }>) {
  return {
    where(field: string, op: string, value: unknown) {
      return makeQuery([...filters, { field, op, value }]);
    },
    async get() {
      if (state.throwOnStoriesGet) {
        throw state.throwOnStoriesGet;
      }
      const docs = state.stories
        .filter((entry) =>
          filters.every((f) => f.op === '==' && entry.data[f.field] === f.value)
        )
        .map((entry) => ({
          id: entry.id,
          data: () => ({ ...entry.data }),
        }));
      return {
        empty: docs.length === 0,
        size: docs.length,
        docs,
      };
    },
  };
}

const fakeFirestore = {
  collection(name: string) {
    if (name === 'characters') {
      return {
        doc(uid: string) {
          return {
            async get() {
              const data = state.characters.get(uid);
              return {
                exists: Boolean(data),
                id: uid,
                data: () => (data ? { ...data } : undefined),
              };
            },
          };
        },
      };
    }
    if (name === 'stories') {
      return makeQuery([]);
    }
    throw new Error(`Unexpected synthetic collection: ${name}`);
  },
  doc(docPath: string) {
    throw new Error(`Unexpected synthetic doc access: ${docPath}`);
  },
};

const fakeAdminAuth = {
  async verifyIdToken(token: string) {
    if (token === 'test-token-p1') {
      return { uid: 'p1', email: 'student@example.test' };
    }
    throw new Error('Invalid synthetic token');
  },
};

type ExpressHandler = (req: unknown, res: unknown) => unknown;

function loadCompiledGetStoryForTrigger(): ExpressHandler {
  const modAny = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const originalLoad = modAny._load;

  modAny._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
    if (request === 'firebase-functions') {
      return {
        https: {
          onRequest: (handler: ExpressHandler) => handler,
        },
      };
    }
    if (request === 'firebase-admin/app') {
      return { initializeApp: () => ({}) };
    }
    if (request === 'firebase-admin/firestore') {
      return {
        getFirestore: () => fakeFirestore,
        FieldValue: {
          serverTimestamp: () => 'SERVER_TS',
          increment: (v: number) => ({ __inc: v }),
        },
      };
    }
    if (request === 'firebase-admin/auth') {
      return { getAuth: () => fakeAdminAuth };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    delete req.cache[req.resolve(COMPILED_FUNCTIONS_PATH)];
    const compiled = req(COMPILED_FUNCTIONS_PATH) as {
      getStoryForTrigger: ExpressHandler;
    };
    return compiled.getStoryForTrigger;
  } finally {
    modAny._load = originalLoad;
  }
}

function loadRealCallApi(): {
  callApi: <T>(
    functionName: string,
    data?: object,
    options?: { signal?: AbortSignal; timeoutMs?: number; rejectEmptyResponse?: boolean }
  ) => Promise<T>;
  setCurrentUser: (user: { uid: string } | null) => void;
} {
  let currentUser: { uid: string } | null = { uid: 'p1' };
  const firebaseClientPath = path.join(ROOT, 'src/lib/firebase.ts');
  const modAny = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const originalLoad = modAny._load;

  modAny._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
    if (request === 'firebase/app') {
      return {
        initializeApp: () => ({}),
        getApps: () => [{}],
        getApp: () => ({}),
      };
    }
    if (request === 'firebase/auth') {
      return {
        getAuth: () => ({
          get currentUser() {
            return currentUser;
          },
        }),
        getIdToken: async () => 'test-token-p1',
      };
    }
    if (request === 'firebase/firestore') {
      return {
        getFirestore: () => ({}),
        collection: () => ({}),
        getDocs: async () => ({ docs: [] }),
        doc: () => ({}),
        getDoc: async () => ({ exists: () => false }),
        getDocFromServer: async () => ({ exists: () => false }),
        updateDoc: async () => undefined,
        runTransaction: async () => undefined,
      };
    }
    if (request === 'firebase/storage') {
      return { getStorage: () => ({}) };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    delete req.cache[req.resolve(firebaseClientPath)];
    const client = req(firebaseClientPath) as {
      callApi: <T>(
        functionName: string,
        data?: object,
        options?: { signal?: AbortSignal; timeoutMs?: number; rejectEmptyResponse?: boolean }
      ) => Promise<T>;
    };
    return {
      callApi: client.callApi,
      setCurrentUser: (user) => {
        currentUser = user;
      },
    };
  } finally {
    modAny._load = originalLoad;
  }
}

/* -------------------------------------------------------------------------- */
/*  Helpers                                                                   */
/* -------------------------------------------------------------------------- */

function makeCharacter(overrides: Partial<Character> = {}): Character {
  return {
    ownerUid: 'p1',
    name: 'Nameless',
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
    unlockedContinents: ['bSL1XkrzgqQxqtCLNumD'],
    encounterWins: {},
    runId: 'run-r4-1',
    ...overrides,
  };
}

const LOCATIONS: GameLocation[] = [
  {
    id: 'loc_ridge',
    name: 'Polynomial Ridge',
    description: 'A rocky pass overlooking the library.',
    order: 2,
    unlockRequirements: {
      storyFlags: ['library_exit'],
    },
  },
];

function resetState(overrides?: Partial<SyntheticState>) {
  state.characters.clear();
  state.characters.set('p1', {
    ownerUid: 'p1',
    completedStoryEvents: [],
  });
  state.stories = [];
  state.throwOnStoriesGet = null;
  if (overrides?.stories) state.stories = overrides.stories;
  if (overrides?.throwOnStoriesGet !== undefined) {
    state.throwOnStoriesGet = overrides.throwOnStoriesGet;
  }
}

interface RawHttpResult {
  status: number;
  contentType: string | null;
  contentLength: string | null;
  rawBytes: Buffer;
  rawText: string;
}

async function rawPost(url: string, body: object): Promise<RawHttpResult> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer test-token-p1',
    },
    body: JSON.stringify(body),
  });
  const rawBytes = Buffer.from(await res.arrayBuffer());
  return {
    status: res.status,
    contentType: res.headers.get('content-type'),
    contentLength: res.headers.get('content-length'),
    rawBytes,
    rawText: rawBytes.toString('utf8'),
  };
}

/* -------------------------------------------------------------------------- */
/*  Test runner                                                               */
/* -------------------------------------------------------------------------- */

const tests: Array<{ id: string; desc: string; fn: () => Promise<void> | void }> = [];
function test(id: string, desc: string, fn: () => Promise<void> | void) {
  tests.push({ id, desc, fn });
}

async function main() {
  const getStoryForTrigger = loadCompiledGetStoryForTrigger();
  const { callApi } = loadRealCallApi();

  // Real Express 5.x app hosting:
  // - /getStoryForTrigger  -> actual compiled functions/lib/index.js handler
  // - /legacySendNull      -> exact previous Express bug: res.status(200).send(null)
  // - /empty200            -> HTTP 200 with truly empty body
  // - /malformedJson       -> HTTP 200 with invalid JSON body
  const app = express();
  app.use(express.json());
  app.post('/getStoryForTrigger', getStoryForTrigger as never);
  app.post('/legacySendNull', (_req: unknown, res: { status: (c: number) => { send: (v: unknown) => void } }) => {
    res.status(200).send(null);
  });
  app.post('/empty200', (_req: unknown, res: { status: (c: number) => { end: () => void } }) => {
    res.status(200).end();
  });
  app.post(
    '/malformedJson',
    (
      _req: unknown,
      res: {
        status: (c: number) => {
          setHeader: (k: string, v: string) => void;
          send: (v: string) => void;
        };
      }
    ) => {
      const r = res.status(200);
      r.setHeader('Content-Type', 'application/json; charset=utf-8');
      r.send('{invalid-json');
    }
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  // Redirect global fetch ONLY for synthetic cloudfunctions.net URLs to our real local Express server.
  const realFetch = globalThis.fetch;
  let routeOverride: string | null = null;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (urlStr.startsWith('https://us-central1-mathquest1-b6223.cloudfunctions.net/')) {
      const fnName = urlStr.split('/').pop()!;
      const targetPath = routeOverride ?? `/${fnName}`;
      return realFetch(`${baseUrl}${targetPath}`, init);
    }
    return realFetch(input, init);
  }) as typeof fetch;

  // Silence console.error only inside expected-error tests.
  const origConsoleError = console.error;

  const validStory: StoryEvent = {
    id: 'story_library_exit',
    title: 'Leaving the Library',
    triggerType: 'ON_OBJECT_CONDITIONS',
    triggerCondition: 'library_exit',
    oneTime: true,
    scenes: [
      { id: 'scene_1', text: 'The ridge path opens before you.', nextSceneId: 'END' },
    ],
  };

  try {
    test('R4.1-01', 'Empty stories collection returns HTTP 200 with JSON null (real Express)', async () => {
      resetState({ stories: [] });
      const raw = await rawPost(`${baseUrl}/getStoryForTrigger`, {
        trigger: 'ON_OBJECT_CONDITIONS',
        triggerCondition: 'library_exit',
      });
      assert.equal(raw.status, 200);
      assert.match(raw.contentType ?? '', /^application\/json\b/i);
      assert.equal(raw.rawBytes.length, 4);
      assert.equal(raw.rawText, 'null');
      assert.equal(JSON.parse(raw.rawText), null);
    });

    test('R4.1-02', 'Stories that do not match triggerCondition return HTTP 200 JSON null (real Express)', async () => {
      resetState({
        stories: [
          {
            id: 'story_other',
            data: {
              title: 'Other',
              triggerType: 'ON_OBJECT_CONDITIONS',
              triggerCondition: 'different_flag',
              oneTime: true,
              scenes: [{ id: 's1', text: 'Elsewhere', nextSceneId: 'END' }],
            },
          },
        ],
      });
      const raw = await rawPost(`${baseUrl}/getStoryForTrigger`, {
        trigger: 'ON_OBJECT_CONDITIONS',
        triggerCondition: 'library_exit',
      });
      assert.equal(raw.status, 200);
      assert.match(raw.contentType ?? '', /^application\/json\b/i);
      assert.equal(raw.rawBytes.length, 4);
      assert.equal(raw.rawText, 'null');
      assert.equal(JSON.parse(raw.rawText), null);
    });

    test('R4.1-03', 'Matching story already completed returns HTTP 200 JSON null (real Express)', async () => {
      resetState({
        stories: [
          {
            id: validStory.id,
            data: {
              title: validStory.title,
              triggerType: validStory.triggerType,
              triggerCondition: validStory.triggerCondition,
              oneTime: true,
              scenes: validStory.scenes,
            },
          },
        ],
      });
      state.characters.set('p1', {
        ownerUid: 'p1',
        completedStoryEvents: [validStory.id],
      });
      const raw = await rawPost(`${baseUrl}/getStoryForTrigger`, {
        trigger: 'ON_OBJECT_CONDITIONS',
        triggerCondition: 'library_exit',
      });
      assert.equal(raw.status, 200);
      assert.match(raw.contentType ?? '', /^application\/json\b/i);
      assert.equal(raw.rawBytes.length, 4);
      assert.equal(raw.rawText, 'null');
      assert.equal(JSON.parse(raw.rawText), null);
    });

    test('R4.1-04', 'Available matching story returns HTTP 200 with full object and id (real Express)', async () => {
      resetState({
        stories: [
          {
            id: validStory.id,
            data: {
              title: validStory.title,
              triggerType: validStory.triggerType,
              triggerCondition: validStory.triggerCondition,
              oneTime: true,
              scenes: validStory.scenes,
            },
          },
        ],
      });
      const raw = await rawPost(`${baseUrl}/getStoryForTrigger`, {
        trigger: 'ON_OBJECT_CONDITIONS',
        triggerCondition: 'library_exit',
      });
      assert.equal(raw.status, 200);
      assert.match(raw.contentType ?? '', /^application\/json\b/i);
      const parsed = JSON.parse(raw.rawText) as StoryEvent;
      assert.equal(parsed.id, validStory.id);
      assert.equal(parsed.title, validStory.title);
      assert.deepEqual(parsed.scenes, validStory.scenes);
    });

    test('R4.1-05', 'Contrast old Express send(null) empty body vs fixed json(null) 4-byte null', async () => {
      // Prove the old buggy Express serialization really produces HTTP 200 with 0-byte empty body.
      const legacy = await rawPost(`${baseUrl}/legacySendNull`, { trigger: 'ON_OBJECT_CONDITIONS' });
      assert.equal(legacy.status, 200);
      assert.equal(legacy.rawBytes.length, 0);
      assert.equal(legacy.rawText, '');
      assert.equal(legacy.contentLength, '0');

      // And prove the real client rejects that old buggy response with empty-response.
      routeOverride = '/legacySendNull';
      try {
        await assert.rejects(
          () =>
            callApi<StoryEvent | null>(
              'getStoryForTrigger',
              { trigger: 'ON_OBJECT_CONDITIONS', triggerCondition: 'library_exit' },
              { rejectEmptyResponse: true }
            ),
          (err: unknown) =>
            err instanceof Error &&
            err.message === STORY_EMPTY_RESPONSE_ERROR &&
            (err as { code?: string }).code === 'empty-response'
        );
      } finally {
        routeOverride = null;
      }

      // Now verify fixed compiled handler produces exact 4-byte JSON literal null.
      resetState({ stories: [] });
      const fixed = await rawPost(`${baseUrl}/getStoryForTrigger`, {
        trigger: 'ON_OBJECT_CONDITIONS',
        triggerCondition: 'library_exit',
      });
      assert.equal(fixed.status, 200);
      assert.equal(fixed.contentLength, '4');
      assert.equal(fixed.rawText, 'null');
      assert.strictEqual(JSON.parse(fixed.rawText), null);
    });

    test('R4.1-06', 'Real callApi with rejectEmptyResponse: true accepts legitimate JSON null', async () => {
      resetState({ stories: [] });
      const result = await callApi<StoryEvent | null>(
        'getStoryForTrigger',
        { trigger: 'ON_OBJECT_CONDITIONS', triggerCondition: 'library_exit' },
        { timeoutMs: 5_000, rejectEmptyResponse: true }
      );
      assert.strictEqual(result, null);
    });

    test('R4.1-07', 'Truly empty HTTP 200 response is still rejected with invalid_response', async () => {
      routeOverride = '/empty200';
      try {
        const lookup = await fetchMandatoryProgressionStory<StoryEvent>({
          fetchStory: (signal) =>
            callApi<StoryEvent | null>(
              'getStoryForTrigger',
              { trigger: 'ON_OBJECT_CONDITIONS', triggerCondition: 'library_exit' },
              { signal, timeoutMs: 5_000, rejectEmptyResponse: true }
            ),
        });
        assert.equal(lookup.status, 'error');
        if (lookup.status === 'error') {
          assert.equal(lookup.reason, 'invalid_response');
          assert.equal((lookup.error as { code?: string })?.code, 'empty-response');
        }
      } finally {
        routeOverride = null;
      }
    });

    test('R4.1-08', 'Malformed JSON HTTP 200 response is rejected and classified as error', async () => {
      routeOverride = '/malformedJson';
      try {
        await assert.rejects(() =>
          callApi<StoryEvent | null>(
            'getStoryForTrigger',
            { trigger: 'ON_OBJECT_CONDITIONS', triggerCondition: 'library_exit' },
            { timeoutMs: 5_000, rejectEmptyResponse: true }
          )
        );
        const lookup = await fetchMandatoryProgressionStory<StoryEvent>({
          fetchStory: (signal) =>
            callApi<StoryEvent | null>(
              'getStoryForTrigger',
              { trigger: 'ON_OBJECT_CONDITIONS', triggerCondition: 'library_exit' },
              { signal, timeoutMs: 5_000, rejectEmptyResponse: true }
            ),
        });
        assert.equal(lookup.status, 'error');
      } finally {
        routeOverride = null;
      }
    });

    test('R4.1-09', 'Valid story flows through real Express -> callApi -> processNextPendingMapProgression', async () => {
      resetState({
        stories: [
          {
            id: validStory.id,
            data: {
              title: validStory.title,
              triggerType: validStory.triggerType,
              triggerCondition: validStory.triggerCondition,
              oneTime: true,
              scenes: validStory.scenes,
            },
          },
        ],
      });
      let char = makeCharacter({ pendingProgressionFlags: ['library_exit'], storyFlags: [] });
      let openedStoryId: string | null = null;
      let finalized = false;

      const res = await processNextPendingMapProgression({
        character: char,
        locations: LOCATIONS,
        persistStoryFlag: async (flag) => {
          char = applyPendingFlagToCharacter(char, flag) ?? char;
        },
        fetchStoryForFlag: (flag) =>
          fetchMandatoryProgressionStory<StoryEvent>({
            fetchStory: (signal) =>
              callApi<StoryEvent | null>(
                'getStoryForTrigger',
                { trigger: 'ON_OBJECT_CONDITIONS', triggerCondition: flag },
                { signal, timeoutMs: 5_000, rejectEmptyResponse: true }
              ),
          }),
        finalizeFlag: async (flag, storyId) => {
          finalized = true;
          char = applyFinalizedProgressionToCharacter(char, flag, storyId) ?? char;
        },
        onStoryReady: (story) => {
          openedStoryId = story.id;
        },
      });

      assert.equal(res.status, 'story_ready');
      assert.equal(openedStoryId, validStory.id);
      assert.equal(finalized, false); // Not finalized until player finishes story.
      assert.deepEqual(char.storyFlags, ['library_exit']);
      assert.deepEqual(char.pendingProgressionFlags, ['library_exit']);
    });

    test('R4.1-10', 'Legitimate absent story finalizes pending progression and keeps storyFlags applied', async () => {
      resetState({ stories: [] });
      let char = makeCharacter({ pendingProgressionFlags: ['library_exit'], storyFlags: [] });
      const finalizeCalls: Array<{ flag: string; storyId?: string }> = [];
      let errorCalls = 0;

      const res = await processNextPendingMapProgression({
        character: char,
        locations: LOCATIONS,
        persistStoryFlag: async (flag) => {
          char = applyPendingFlagToCharacter(char, flag) ?? char;
        },
        fetchStoryForFlag: (flag) =>
          fetchMandatoryProgressionStory<StoryEvent>({
            fetchStory: (signal) =>
              callApi<StoryEvent | null>(
                'getStoryForTrigger',
                { trigger: 'ON_OBJECT_CONDITIONS', triggerCondition: flag },
                { signal, timeoutMs: 5_000, rejectEmptyResponse: true }
              ),
          }),
        finalizeFlag: async (flag, storyId) => {
          finalizeCalls.push({ flag, storyId });
          char = applyFinalizedProgressionToCharacter(char, flag, storyId) ?? char;
        },
        onProgressionError: () => {
          errorCalls += 1;
        },
      });

      assert.equal(res.status, 'completed');
      assert.equal(errorCalls, 0);
      assert.deepEqual(finalizeCalls, [{ flag: 'library_exit', storyId: undefined }]);
      assert.deepEqual(char.storyFlags, ['library_exit']);
      assert.deepEqual(char.pendingProgressionFlags, []);
    });

    test('R4.1-11', 'Previously completed story returns JSON null, never replays, and finalizes cleanly', async () => {
      resetState({
        stories: [
          {
            id: validStory.id,
            data: {
              title: validStory.title,
              triggerType: validStory.triggerType,
              triggerCondition: validStory.triggerCondition,
              oneTime: true,
              scenes: validStory.scenes,
            },
          },
        ],
      });
      state.characters.set('p1', {
        ownerUid: 'p1',
        completedStoryEvents: [validStory.id],
      });

      let char = makeCharacter({
        pendingProgressionFlags: ['library_exit'],
        storyFlags: [],
        completedStoryEvents: [validStory.id],
      });
      let opened = false;

      const res = await processNextPendingMapProgression({
        character: char,
        locations: LOCATIONS,
        persistStoryFlag: async (flag) => {
          char = applyPendingFlagToCharacter(char, flag) ?? char;
        },
        fetchStoryForFlag: (flag) =>
          fetchMandatoryProgressionStory<StoryEvent>({
            fetchStory: (signal) =>
              callApi<StoryEvent | null>(
                'getStoryForTrigger',
                { trigger: 'ON_OBJECT_CONDITIONS', triggerCondition: flag },
                { signal, timeoutMs: 5_000, rejectEmptyResponse: true }
              ),
          }),
        finalizeFlag: async (flag, storyId) => {
          char = applyFinalizedProgressionToCharacter(char, flag, storyId) ?? char;
        },
        onStoryReady: () => {
          opened = true;
        },
      });

      assert.equal(res.status, 'completed');
      assert.equal(opened, false);
      assert.deepEqual(char.storyFlags, ['library_exit']);
      assert.deepEqual(char.pendingProgressionFlags, []);
      assert.deepEqual(char.completedStoryEvents, [validStory.id]);
    });

    test('R4.1-12', 'Real server HTTP 500 error preserves pendingProgressionFlags and allows retry', async () => {
      resetState({ throwOnStoriesGet: new Error('synthetic firestore read failure') });
      console.error = () => {};
      let char = makeCharacter({ pendingProgressionFlags: ['library_exit'], storyFlags: [] });
      let errorStage: string | null = null;
      let finalized = false;

      try {
        const res = await processNextPendingMapProgression({
          character: char,
          locations: LOCATIONS,
          persistStoryFlag: async (flag) => {
            char = applyPendingFlagToCharacter(char, flag) ?? char;
          },
          fetchStoryForFlag: (flag) =>
            fetchMandatoryProgressionStory<StoryEvent>({
              fetchStory: (signal) =>
                callApi<StoryEvent | null>(
                  'getStoryForTrigger',
                  { trigger: 'ON_OBJECT_CONDITIONS', triggerCondition: flag },
                  { signal, timeoutMs: 5_000, rejectEmptyResponse: true }
                ),
            }),
          finalizeFlag: async (flag, storyId) => {
            finalized = true;
            char = applyFinalizedProgressionToCharacter(char, flag, storyId) ?? char;
          },
          onProgressionError: (stage) => {
            errorStage = stage;
          },
        });

        assert.equal(res.status, 'error');
        assert.equal(errorStage, 'load_story_error');
        assert.equal(finalized, false);
        assert.deepEqual(char.pendingProgressionFlags, ['library_exit']);
        assert.deepEqual(char.storyFlags, ['library_exit']);
        assert.equal(
          classifyStoryLookupError(Object.assign(new Error('status 500'), { status: 500 })),
          'http'
        );

        // Retry after server recovers with empty collection -> finishes cleanly.
        resetState({ stories: [] });
        const retryRes = await processNextPendingMapProgression({
          character: char,
          locations: LOCATIONS,
          persistStoryFlag: async (flag) => {
            char = applyPendingFlagToCharacter(char, flag) ?? char;
          },
          fetchStoryForFlag: (flag) =>
            fetchMandatoryProgressionStory<StoryEvent>({
              fetchStory: (signal) =>
                callApi<StoryEvent | null>(
                  'getStoryForTrigger',
                  { trigger: 'ON_OBJECT_CONDITIONS', triggerCondition: flag },
                  { signal, timeoutMs: 5_000, rejectEmptyResponse: true }
                ),
            }),
          finalizeFlag: async (flag, storyId) => {
            finalized = true;
            char = applyFinalizedProgressionToCharacter(char, flag, storyId) ?? char;
          },
          skipUnlockAnimation: true,
        });

        assert.equal(retryRes.status, 'completed');
        assert.equal(finalized, true);
        assert.deepEqual(char.pendingProgressionFlags, []);
      } finally {
        console.error = origConsoleError;
      }
    });

    test('R4.1-13', 'ON_FIRST_MAP_ENTER returns JSON null when absent and allows normal map entry', async () => {
      resetState({ stories: [] });
      const raw = await rawPost(`${baseUrl}/getStoryForTrigger`, {
        trigger: 'ON_FIRST_MAP_ENTER',
      });
      assert.equal(raw.status, 200);
      assert.match(raw.contentType ?? '', /^application\/json\b/i);
      assert.equal(raw.rawBytes.length, 4);
      assert.equal(raw.rawText, 'null');

      const nameStory = await callApi<StoryEvent | null>(
        'getStoryForTrigger',
        { trigger: 'ON_FIRST_MAP_ENTER' },
        { timeoutMs: 5_000, rejectEmptyResponse: true }
      );
      assert.strictEqual(nameStory, null);

      // Simulate exact decision in src/app/page.tsx handleMapClick: falsy story -> route to /map.
      let navigatedTo: string | null = null;
      let openedStory = false;
      if (nameStory) {
        openedStory = true;
      } else {
        navigatedTo = '/map';
      }
      assert.equal(openedStory, false);
      assert.equal(navigatedTo, '/map');
    });

    let passed = 0;
    for (const t of tests) {
      await t.fn();
      console.log(`PASS ${t.id} — ${t.desc}`);
      passed += 1;
    }
    console.log(`Express version verified: ${expressPkg.version}`);
    console.log(`F1.3-B-R4.1 SUMMARY: ${passed}/${tests.length} passed`);
  } finally {
    globalThis.fetch = realFetch;
    console.error = origConsoleError;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

main().catch((err) => {
  console.error('F1.3-B-R4.1 TEST FAILURE:', err);
  process.exit(1);
});
