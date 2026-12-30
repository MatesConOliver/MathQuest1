import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import Module from 'node:module';
import path from 'node:path';
import { createRequire } from 'node:module';

const req = createRequire(import.meta.url);
const ROOT = process.cwd();
const EXPRESS_PATH = path.join(ROOT, 'functions/node_modules/express');
const COMPILED_FUNCTIONS_PATH = path.join(ROOT, 'functions/lib/index.js');

const express = req(EXPRESS_PATH);
const expressPkg = req(path.join(EXPRESS_PATH, 'package.json')) as { version: string };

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
/*  Synthetic In-Memory Firestore & Auth wired into compiled lib/index.js     */
/* -------------------------------------------------------------------------- */

type DocData = Record<string, unknown>;

interface SyntheticCounts {
  verifyTokenCalls: number;
  deleteAuthCalls: number;
  firestoreReads: number;
  firestoreWrites: number;
  firestoreDeletes: number;
}

const docs = new Map<string, DocData>();
const deletedAuthUsers: string[] = [];
const counts: SyntheticCounts = {
  verifyTokenCalls: 0,
  deleteAuthCalls: 0,
  firestoreReads: 0,
  firestoreWrites: 0,
  firestoreDeletes: 0,
};

function resetState() {
  docs.clear();
  deletedAuthUsers.length = 0;
  counts.verifyTokenCalls = 0;
  counts.deleteAuthCalls = 0;
  counts.firestoreReads = 0;
  counts.firestoreWrites = 0;
  counts.firestoreDeletes = 0;
}

interface MockDocRef {
  path: string;
  id: string;
  get: () => Promise<{ exists: boolean; id: string; ref: MockDocRef; data: () => DocData | undefined }>;
  set: (data: DocData, opts?: { merge?: boolean }) => Promise<void>;
  update: (data: DocData) => Promise<void>;
  delete: () => Promise<void>;
  collection: (subName: string) => unknown;
}

function makeDocRef(docPath: string): MockDocRef {
  return {
    path: docPath,
    id: docPath.split('/').pop() || docPath,
    async get() {
      counts.firestoreReads += 1;
      const data = docs.get(docPath);
      return {
        exists: data !== undefined,
        id: docPath.split('/').pop() || docPath,
        ref: makeDocRef(docPath),
        data: () => (data ? { ...data } : undefined),
      };
    },
    async set(data: DocData, opts?: { merge?: boolean }) {
      counts.firestoreWrites += 1;
      if (opts?.merge && docs.has(docPath)) {
        docs.set(docPath, { ...docs.get(docPath)!, ...data });
      } else {
        docs.set(docPath, { ...data });
      }
    },
    async update(data: DocData) {
      counts.firestoreWrites += 1;
      const prev = docs.get(docPath) || {};
      docs.set(docPath, { ...prev, ...data });
    },
    async delete() {
      counts.firestoreDeletes += 1;
      docs.delete(docPath);
    },
    collection(subName: string) {
      return makeCollectionRef(`${docPath}/${subName}`);
    },
  };
}

function makeCollectionRef(colPath: string) {
  const prefix = `${colPath}/`;
  const listDirectDocs = (): Array<{ id: string; ref: MockDocRef; data: () => DocData }> => {
    const out: Array<{ id: string; ref: MockDocRef; data: () => DocData }> = [];
    for (const [k, v] of docs.entries()) {
      if (!k.startsWith(prefix)) continue;
      const rest = k.slice(prefix.length);
      if (rest.includes('/')) continue;
      out.push({
        id: rest,
        ref: makeDocRef(k),
        data: () => ({ ...v }),
      });
    }
    return out;
  };

  const makeQuery = (filters: Array<{ field: string; op: string; value: unknown }>) => ({
    where(field: string, op: string, value: unknown) {
      return makeQuery([...filters, { field, op, value }]);
    },
    limit(_n: number) {
      return this;
    },
    async get() {
      counts.firestoreReads += 1;
      const matched = listDirectDocs().filter((d) =>
        filters.every((f) => {
          const val = d.data()[f.field];
          if (f.op === '==') return val === f.value;
          return false;
        })
      );
      return {
        empty: matched.length === 0,
        size: matched.length,
        docs: matched,
      };
    },
  });

  return {
    path: colPath,
    doc(id: string) {
      return makeDocRef(`${colPath}/${id}`);
    },
    limit(_n: number) {
      return makeQuery([]);
    },
    where(field: string, op: string, value: unknown) {
      return makeQuery([{ field, op, value }]);
    },
    async get() {
      counts.firestoreReads += 1;
      const matched = listDirectDocs();
      return {
        empty: matched.length === 0,
        size: matched.length,
        docs: matched,
      };
    },
  };
}

const fakeDb = {
  collection(name: string) {
    return makeCollectionRef(name);
  },
  doc(docPath: string) {
    return makeDocRef(docPath);
  },
  batch() {
    const ops: Array<() => void> = [];
    return {
      delete(ref: { path: string }) {
        ops.push(() => {
          counts.firestoreDeletes += 1;
          docs.delete(ref.path);
        });
      },
      set(ref: { path: string }, data: DocData, opts?: { merge?: boolean }) {
        ops.push(() => {
          counts.firestoreWrites += 1;
          if (opts?.merge && docs.has(ref.path)) {
            docs.set(ref.path, { ...docs.get(ref.path)!, ...data });
          } else {
            docs.set(ref.path, { ...data });
          }
        });
      },
      update(ref: { path: string }, data: DocData) {
        ops.push(() => {
          counts.firestoreWrites += 1;
          docs.set(ref.path, { ...(docs.get(ref.path) || {}), ...data });
        });
      },
      async commit() {
        for (const op of ops) op();
      },
    };
  },
  async runTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
    const staged: Array<() => void> = [];
    const tx = {
      async get(ref: { path: string; get: () => Promise<unknown> }) {
        counts.firestoreReads += 1;
        const data = docs.get(ref.path);
        return {
          exists: data !== undefined,
          id: ref.path.split('/').pop() || ref.path,
          ref: makeDocRef(ref.path),
          data: () => (data ? { ...data } : undefined),
        };
      },
      set(ref: { path: string }, data: DocData, opts?: { merge?: boolean }) {
        staged.push(() => {
          counts.firestoreWrites += 1;
          if (opts?.merge && docs.has(ref.path)) {
            docs.set(ref.path, { ...docs.get(ref.path)!, ...data });
          } else {
            docs.set(ref.path, { ...data });
          }
        });
      },
      update(ref: { path: string }, data: DocData) {
        staged.push(() => {
          counts.firestoreWrites += 1;
          docs.set(ref.path, { ...(docs.get(ref.path) || {}), ...data });
        });
      },
      delete(ref: { path: string }) {
        staged.push(() => {
          counts.firestoreDeletes += 1;
          docs.delete(ref.path);
        });
      },
    };
    const result = await fn(tx);
    for (const op of staged) op();
    return result;
  },
};

const fakeAdminAuth = {
  async verifyIdToken(token: string) {
    counts.verifyTokenCalls += 1;
    if (token === 'token-student-1') {
      return { uid: 'student-1', email: 'student1@example.test' };
    }
    throw new Error('Invalid synthetic token');
  },
  async deleteUser(uid: string) {
    counts.deleteAuthCalls += 1;
    deletedAuthUsers.push(uid);
  },
};

type ExpressHandler = (req: unknown, res: unknown) => unknown;
type CompiledFunctionsModule = Record<string, ExpressHandler>;

function loadCompiledFunctions(): CompiledFunctionsModule {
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
        getFirestore: () => fakeDb,
        FieldValue: {
          serverTimestamp: () => '__SERVER_TIMESTAMP__',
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
    return req(COMPILED_FUNCTIONS_PATH) as CompiledFunctionsModule;
  } finally {
    modAny._load = originalLoad;
  }
}

async function withServer(
  handlerMap: Record<string, ExpressHandler>,
  fn: (baseUrl: string) => Promise<void>
) {
  const app = express();
  app.use(express.json());
  for (const [route, handler] of Object.entries(handlerMap)) {
    app.all(`/${route}`, (r: unknown, s: unknown) => handler(r, s));
  }
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
}

async function sendRequest(
  baseUrl: string,
  route: string,
  method: string,
  options?: { token?: string; body?: unknown }
) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const payload = options?.body !== undefined ? JSON.stringify(options.body) : undefined;
    const headers: Record<string, string> = {};
    if (options?.token) headers.Authorization = `Bearer ${options.token}`;
    if (payload !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(payload));
    }
    const r = http.request(
      `${baseUrl}/${route}`,
      { method, headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.from(c)));
        res.on('end', () => {
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    r.on('error', reject);
    if (payload !== undefined) r.write(payload);
    r.end();
  });
}

const compiledFns = loadCompiledFunctions();

/* -------------------------------------------------------------------------- */
/*  GROUP A — HTTP Method Protection (real compiled handlers + Express)       */
/* -------------------------------------------------------------------------- */

test('R5.2-A01', `newGame and deleteUserAccount reject GET/HEAD/PUT/PATCH/DELETE with 405 and Allow header (Express ${expressPkg.version})`, async () => {
  const disallowed = ['GET', 'HEAD', 'PUT', 'PATCH', 'DELETE'];
  await withServer(
    { newGame: compiledFns.newGame, deleteUserAccount: compiledFns.deleteUserAccount },
    async (baseUrl) => {
      for (const route of ['newGame', 'deleteUserAccount']) {
        for (const method of disallowed) {
          resetState();
          docs.set('characters/student-1', { ownerUid: 'student-1', name: 'Hero', runId: 'run-orig' });
          const res = await sendRequest(baseUrl, route, method, { token: 'token-student-1' });
          assert.equal(res.status, 405, `${route} ${method} should return 405, got ${res.status}`);
          assert.equal(res.headers.allow, 'POST, OPTIONS', `${route} ${method} must set Allow: POST, OPTIONS`);
          if (method !== 'HEAD') {
            assert.deepEqual(JSON.parse(res.body), { error: 'Method not allowed.' });
          }
          assert.equal(counts.verifyTokenCalls, 0, `${route} ${method} must reject before auth`);
          assert.equal(counts.firestoreReads, 0, `${route} ${method} must not read Firestore`);
          assert.equal(counts.firestoreWrites, 0, `${route} ${method} must not write Firestore`);
          assert.equal(counts.firestoreDeletes, 0, `${route} ${method} must not delete Firestore docs`);
          assert.equal(counts.deleteAuthCalls, 0, `${route} ${method} must not delete Auth user`);
          assert.equal(docs.get('characters/student-1')?.runId, 'run-orig');
        }
      }
    }
  );
});

test('R5.2-A02', 'OPTIONS preflight preserves 204 CORS behavior without running auth or business logic', async () => {
  await withServer(
    { newGame: compiledFns.newGame, deleteUserAccount: compiledFns.deleteUserAccount },
    async (baseUrl) => {
      for (const route of ['newGame', 'deleteUserAccount']) {
        resetState();
        const res = await sendRequest(baseUrl, route, 'OPTIONS');
        assert.equal(res.status, 204, `${route} OPTIONS should return 204`);
        assert.equal(res.body, '');
        assert.equal(counts.verifyTokenCalls, 0);
        assert.equal(counts.firestoreReads, 0);
        assert.equal(counts.firestoreWrites, 0);
        assert.equal(counts.deleteAuthCalls, 0);
      }
    }
  );
});

test('R5.2-A03', 'POST without Authorization still fails closed with 403 on newGame and deleteUserAccount', async () => {
  await withServer(
    { newGame: compiledFns.newGame, deleteUserAccount: compiledFns.deleteUserAccount },
    async (baseUrl) => {
      for (const route of ['newGame', 'deleteUserAccount']) {
        resetState();
        docs.set('characters/student-1', { ownerUid: 'student-1', runId: 'run-orig' });
        const res = await sendRequest(baseUrl, route, 'POST', { body: {} });
        assert.equal(res.status, 403, `${route} unauthenticated POST must return 403`);
        assert.equal(counts.firestoreWrites, 0);
        assert.equal(counts.deleteAuthCalls, 0);
      }
    }
  );
});

test('R5.2-A04', 'POST newGame preserves onlyIfMissing idempotency and full run reset with cleanup', async () => {
  await withServer({ newGame: compiledFns.newGame }, async (baseUrl) => {
    resetState();

    // 1. Missing character + onlyIfMissing: true creates initial character with server runId
    const first = await sendRequest(baseUrl, 'newGame', 'POST', {
      token: 'token-student-1',
      body: { onlyIfMissing: true },
    });
    assert.equal(first.status, 200);
    const created = JSON.parse(first.body) as DocData;
    assert.equal(created.ownerUid, 'student-1');
    assert.equal(typeof created.runId, 'string');
    assert.ok((created.runId as string).length > 0);
    const initialRunId = created.runId as string;

    // 2. Existing character + onlyIfMissing: true preserves existing progress and runId
    docs.set('characters/student-1', { ...docs.get('characters/student-1')!, gold: 999, level: 4 });
    const second = await sendRequest(baseUrl, 'newGame', 'POST', {
      token: 'token-student-1',
      body: { onlyIfMissing: true },
    });
    assert.equal(second.status, 200);
    const kept = JSON.parse(second.body) as DocData;
    assert.equal(kept.runId, initialRunId);
    assert.equal(kept.gold, 999);
    assert.equal(kept.level, 4);

    // 3. Explicit newGame ({}) resets character with a new runId and removes stale subcollection docs
    docs.set('characters/student-1/unlockedSubAreas/sub_old', { unlocked: true, runId: initialRunId });
    const third = await sendRequest(baseUrl, 'newGame', 'POST', {
      token: 'token-student-1',
      body: {},
    });
    assert.equal(third.status, 200);
    const resetChar = JSON.parse(third.body) as DocData;
    assert.notEqual(resetChar.runId, initialRunId);
    assert.equal(resetChar.gold, 0);
    assert.equal(resetChar.level, 1);
    assert.equal(docs.has('characters/student-1/unlockedSubAreas/sub_old'), false);
  });
});

test('R5.2-A05', 'POST deleteUserAccount deletes Auth user and cleans up owned Firestore data', async () => {
  await withServer({ deleteUserAccount: compiledFns.deleteUserAccount }, async (baseUrl) => {
    resetState();
    docs.set('characters/student-1', { ownerUid: 'student-1', name: 'Hero', runId: 'run-del' });
    docs.set('characters/student-1/unlockedSubAreas/s1', { unlocked: true });
    docs.set('activeEncounters/student-1', { foeId: 'goblin' });
    docs.set('submissions/sub_1', { ownerUid: 'student-1', text: 'ans' });
    docs.set('submissions/sub_other', { ownerUid: 'student-2', text: 'keep' });

    const res = await sendRequest(baseUrl, 'deleteUserAccount', 'POST', {
      token: 'token-student-1',
    });
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(res.body), { success: true });
    assert.deepEqual(deletedAuthUsers, ['student-1']);
    assert.equal(docs.has('characters/student-1'), false);
    assert.equal(docs.has('characters/student-1/unlockedSubAreas/s1'), false);
    assert.equal(docs.has('activeEncounters/student-1'), false);
    assert.equal(docs.has('submissions/sub_1'), false);
    assert.equal(docs.has('submissions/sub_other'), true, 'Must not delete another user submission');
  });
});

/* -------------------------------------------------------------------------- */
/*  GROUP B — Firestore Rules Static Policy Inspection (NOT emulator run)     */
/* -------------------------------------------------------------------------- */

const firestoreRules = fs.readFileSync(path.join(ROOT, 'firestore.rules'), 'utf8');

function extractMatchBlock(rules: string, pattern: string): string {
  const idx = rules.indexOf(pattern);
  assert.ok(idx !== -1, `Expected rule block starting with: ${pattern}`);
  const braceStart = rules.indexOf('{', idx + pattern.length);
  assert.ok(braceStart !== -1, `Expected opening brace for: ${pattern}`);
  let depth = 0;
  for (let i = braceStart; i < rules.length; i += 1) {
    if (rules[i] === '{') depth += 1;
    else if (rules[i] === '}') {
      depth -= 1;
      if (depth === 0) return rules.slice(idx, i + 1);
    }
  }
  throw new Error(`Unclosed brace in block: ${pattern}`);
}

test('R5.2-B01', 'questions/{questionId} allows read for signedIn and write ONLY for isGM (no student aiSolution exception)', () => {
  const qBlock = extractMatchBlock(firestoreRules, 'match /questions/{questionId}');
  assert.match(qBlock, /allow read:\s*if signedIn\(\);/);
  assert.match(qBlock, /allow write:\s*if isGM\(\);/);
  assert.equal(qBlock.includes('aiSolution'), false, 'Student aiSolution write exception must be removed');
  assert.equal(qBlock.includes('allow update'), false, 'No separate student allow update clause should remain');
});

test('R5.2-B02', 'Public settings/system_settings wildcards removed; only settings/loadingTips and system_settings/icons are public read', () => {
  assert.equal(
    /match\s+\/settings\/\{/.test(firestoreRules),
    false,
    'Wildcard match /settings/{...} must not exist'
  );
  assert.equal(
    /match\s+\/system_settings\/\{/.test(firestoreRules),
    false,
    'Wildcard match /system_settings/{...} must not exist'
  );
  const tipsBlock = extractMatchBlock(firestoreRules, 'match /settings/loadingTips');
  assert.match(tipsBlock, /allow read:\s*if true;/);
  assert.match(tipsBlock, /allow write:\s*if isGM\(\);/);

  const iconsBlock = extractMatchBlock(firestoreRules, 'match /system_settings/icons');
  assert.match(iconsBlock, /allow read:\s*if true;/);
  assert.match(iconsBlock, /allow write:\s*if isGM\(\);/);
});

test('R5.2-B03', 'F1.3-B protections and all game collections remain intact in firestore.rules', () => {
  const charBlock = extractMatchBlock(firestoreRules, 'match /characters/{uid}');
  assert.match(charBlock, /!\('runId' in request\.resource\.data\)/);
  assert.match(charBlock, /affectedKeys\(\)\.hasAny\(\['runId'\]\)/);
  assert.match(charBlock, /allow delete:\s*if false;/);

  const unlockedBlock = extractMatchBlock(firestoreRules, 'match /unlockedSubAreas/{subAreaId}');
  assert.match(unlockedBlock, /allow read, write:\s*if isOwner\(uid\) \|\| isGM\(\);/);

  const grantsBlock = extractMatchBlock(firestoreRules, 'match /accessGrants/{grantId}');
  assert.match(grantsBlock, /allow read:\s*if isOwner\(uid\) \|\| isGM\(\);/);
  assert.match(grantsBlock, /allow write:\s*if false;/);

  const codesBlock = extractMatchBlock(firestoreRules, 'match /accessCodes/{codeId}');
  assert.match(codesBlock, /allow read, write:\s*if isGM\(\);/);

  const keysBlock = extractMatchBlock(firestoreRules, 'match /accessCodeKeys/{normalizedCode}');
  assert.match(keysBlock, /allow read, write:\s*if false;/);

  for (const col of [
    'activeEncounters',
    'stories',
    'items',
    'foes',
    'encounters',
    'locations',
    'subAreas',
    'reports',
    'submissions',
  ]) {
    assert.ok(firestoreRules.includes(`match /${col}/`), `Missing collection rule for ${col}`);
  }
});

test('R5.2-B04', 'firestore.indexes.json remains valid JSON', () => {
  const indexes = JSON.parse(fs.readFileSync(path.join(ROOT, 'firestore.indexes.json'), 'utf8')) as Record<string, unknown>;
  assert.ok(Array.isArray(indexes.indexes));
});

/* -------------------------------------------------------------------------- */
/*  GROUP C — Storage Rules Exact Production Sync                             */
/* -------------------------------------------------------------------------- */

const storageRules = fs.readFileSync(path.join(ROOT, 'storage.rules'), 'utf8');

test('R5.2-C01', 'storage.rules matches production Firestore admins/{uid} existence check verbatim', () => {
  const expected = `rules_version = '2';
service firebase.storage {
  match /b/{bucket}/o {
    function isAdmin() {
      return request.auth != null
        && firestore.exists(/databases/(default)/documents/admins/$(request.auth.uid));
    }

    match /{allPaths=**} {
      allow read: if true;
      allow write: if isAdmin();
    }
  }
}`;
  assert.equal(storageRules.trim(), expected.trim());
  assert.equal(storageRules.includes('isGM'), false);
  assert.equal(storageRules.includes('@gmail.com'), false);
  assert.equal(storageRules.includes('match /Assets/'), false);
});

/* -------------------------------------------------------------------------- */
/*  GROUP D — Client & GM Panel Alignment                                     */
/* -------------------------------------------------------------------------- */

test('R5.2-D01', 'SolutionModal removes live Gemini generation and question writes while preserving published reads and issue reporting', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/components/SolutionModal.tsx'), 'utf8');
  assert.equal(src.includes('/api/questions/solve'), false, 'Student combat must never call Gemini solver');
  assert.equal(src.includes('gemini_api_key_override'), false, 'No client API key override in SolutionModal');
  assert.equal(src.includes('question.aiSolution ='), false, 'Must not mutate question.aiSolution in memory');
  assert.equal(src.includes('updateDoc('), false, 'Must not write to questions collection from SolutionModal');
  assert.ok(src.includes('resolvePublishedExplanation(question)'), 'Published explanation priority helper used');
  assert.ok(src.includes('submitExplanationRequest('), 'Fallback explanation request flow wired');
  assert.ok(src.includes('<ReportIssueModal'), 'Independent report modal preserved');
  assert.equal(src.includes('Client could not cache solution to Firestore'), false);
});

test('R5.2-D02', 'AssetManagerPanel replaces outdated copyable rules snippets with accurate English informational help', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/app/gm/panels/AssetManagerPanel.tsx'), 'utf8');
  // Outdated snippets, copy buttons, dead state removed
  assert.equal(src.includes('copiedRules'), false, 'Dead copiedRules state must be removed');
  assert.equal(src.includes('Copy Firestore Rules'), false);
  assert.equal(src.includes('Copy Storage Rules'), false);
  assert.equal(src.includes('View & Copy Rules'), false);
  assert.equal(src.includes('match /system_settings/{settingId}'), false);
  assert.equal(src.includes('match /settings/{settingId}'), false);
  assert.equal(src.includes('service firebase.storage'), false);
  assert.equal(src.includes('Authorizes oliveru1996@gmail.com'), false);

  // Trigger button & accurate informational help preserved
  assert.ok(src.includes('<span>Firebase Rules</span>'));
  assert.ok(src.includes('firestore.rules'));
  assert.ok(src.includes('storage.rules'));
  assert.ok(src.includes('locations'));
  assert.ok(src.includes('admins'));
  assert.ok(src.includes('controlled deployment'));
});

test('R5.2-D03', 'Public config fallbacks and POST frontend callers remain aligned', () => {
  const loadingScreen = fs.readFileSync(path.join(ROOT, 'src/components/LoadingScreen.tsx'), 'utf8');
  const loadingTipsPanel = fs.readFileSync(path.join(ROOT, 'src/app/gm/panels/LoadingTipsPanel.tsx'), 'utf8');
  const iconsCtx = fs.readFileSync(path.join(ROOT, 'src/context/SystemIconsContext.tsx'), 'utf8');
  const firebaseLib = fs.readFileSync(path.join(ROOT, 'src/lib/firebase.ts'), 'utf8');
  const loginPage = fs.readFileSync(path.join(ROOT, 'src/app/login/page.tsx'), 'utf8');
  const homePage = fs.readFileSync(path.join(ROOT, 'src/app/page.tsx'), 'utf8');

  assert.ok(loadingScreen.includes('doc(db, "settings", "loadingTips")'));
  assert.ok(loadingScreen.includes('doc(db, "locations", "loading_screen_settings")'));
  assert.ok(loadingTipsPanel.includes('doc(db, "settings", "loadingTips")'));
  assert.ok(loadingTipsPanel.includes('doc(db, "locations", "loading_screen_settings")'));
  assert.ok(iconsCtx.includes("doc(db, 'system_settings', 'icons')"));
  assert.ok(iconsCtx.includes("doc(db, 'locations', 'system_icons')"));
  assert.match(firebaseLib, /method:\s*'POST'/);
  assert.ok(loginPage.includes("callApi('newGame', { onlyIfMissing: true })"));
  assert.ok(homePage.includes("callApi('newGame', {})"));
  assert.ok(homePage.includes("callApi('deleteUserAccount')"));
});

/* -------------------------------------------------------------------------- */
/*  GROUP E — firebase.json & Compiled Cloud Functions Output                 */
/* -------------------------------------------------------------------------- */

test('R5.2-E01', 'firebase.json includes functions.predeploy build hook and preserves existing Firebase configuration', () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'firebase.json'), 'utf8')) as {
    functions?: { source?: string; predeploy?: string[] };
    firestore?: { rules?: string; indexes?: string };
    storage?: { rules?: string };
  };
  assert.equal(cfg.functions?.source, 'functions');
  assert.deepEqual(cfg.functions?.predeploy, ['npm --prefix "$RESOURCE_DIR" run build']);
  assert.equal(cfg.firestore?.rules, 'firestore.rules');
  assert.equal(cfg.firestore?.indexes, 'firestore.indexes.json');
  assert.equal(cfg.storage?.rules, 'storage.rules');
});

test('R5.2-E02', 'functions/package.json and compiled functions/lib/index.js preserve Node 22 build contract and export all functions', () => {
  const fnPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'functions/package.json'), 'utf8')) as {
    main?: string;
    engines?: { node?: string };
    scripts?: { build?: string };
  };
  assert.equal(fnPkg.main, 'lib/index.js');
  assert.equal(fnPkg.engines?.node, '22');
  assert.equal(fnPkg.scripts?.build, 'tsc');

  const compiledSrc = fs.readFileSync(COMPILED_FUNCTIONS_PATH, 'utf8');
  assert.ok(fs.existsSync(path.join(ROOT, 'functions/lib/accessCodes.js')));
  for (const name of [
    'getStoryForTrigger',
    'redeemAccessCode',
    'redeemEncounterCode',
    'createAccessCode',
    'listAccessCodes',
    'setAccessCodeStatus',
    'deleteAccessCode',
    'deleteUserAccount',
    'newGame',
    'updateCharacterName',
  ]) {
    assert.equal(typeof compiledFns[name], 'function', `Expected compiled export ${name}`);
  }
  assert.ok(compiledSrc.includes("res.set('Allow', 'POST, OPTIONS')"));
  assert.ok(compiledSrc.includes('res.status(405)'));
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
  console.log(`\nF1.3-B-R5.2 Suite: ${passed} passed, ${failed} failed (total ${tests.length})`);
  if (failed > 0) process.exit(1);
})();
