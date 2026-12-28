import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildGrantDocId,
  cleanupStaleRunSubcollections,
  createAccessCodeCore,
  deleteUserAccountCore,
  isAuthorizedGMEmail,
  listAccessCodesWithCatalogCore,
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
  GameLocation,
  SubArea,
  UnlockedSubArea,
} from '../../types/game';
import {
  ACCESS_CODE_SERVICE_UNAVAILABLE_GM_MSG,
  ACCESS_CODE_SERVICE_UNAVAILABLE_STUDENT_MSG,
  ACCESS_CODE_TEMP_UNAVAILABLE_MAP_NOTICE,
  filterAccessGrantsForRun,
  filterUnlockedSubAreasForRun,
  getAccessCodeStudentMessage,
  isAccessCodeServiceUnavailableError,
  loadOptionalAccessGrants,
  parseAccessGrantDoc,
} from '../accessCodes';
import { isValidLocationDoc } from '../export/sanitize';
import { getUnlockStatus, isEncounterReachable, isValidShopEncounter } from '../unlock';

/* -------------------------------------------------------------------------- */
/*  Transactional in-memory Firestore simulator with injectable failure hooks */
/* -------------------------------------------------------------------------- */

const SERVER_TS = Symbol('serverTimestamp');
interface IncOp {
  __inc: number;
}
function isIncOp(v: unknown): v is IncOp {
  return typeof v === 'object' && v !== null && '__inc' in v;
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

function createR1Store(seed: Record<string, Record<string, unknown>> = {}) {
  const docs = new Map<string, Record<string, unknown>>();
  let idSeq = 0;
  let clock = 1_767_000_000_000;
  let reads = 0;
  let writes = 0;
  let txChain: Promise<unknown> = Promise.resolve();
  let failNextTx: Error | null = null;
  let failDeleteMatching: Error | null = null;

  for (const [p, d] of Object.entries(seed)) {
    docs.set(p, clone(d));
  }

  function makeSnap(p: string): DocSnapLike {
    const data = docs.get(p);
    return {
      exists: data !== undefined,
      id: p.split('/').pop() || '',
      data: () => (data !== undefined ? clone(data) : undefined),
    };
  }

  function resolveVal(curr: unknown, inc: unknown): unknown {
    if (inc === SERVER_TS) {
      clock += 1000;
      return { seconds: Math.floor(clock / 1000), _seconds: Math.floor(clock / 1000) };
    }
    if (isIncOp(inc)) {
      return (typeof curr === 'number' && Number.isFinite(curr) ? curr : 0) + inc.__inc;
    }
    return clone(inc);
  }

  const adapter: AccessCodeStoreAdapter = {
    doc: (p: string): DocRefLike => ({ id: p.split('/').pop() || '', path: p }),
    createDocRef: (col: string): DocRefLike => {
      idSeq += 1;
      const id = `r1_code_${idSeq}`;
      return { id, path: `${col}/${id}` };
    },
    async getDoc(ref: DocRefLike): Promise<DocSnapLike> {
      reads += 1;
      return makeSnap(ref.path);
    },
    async listCollection(col: string): Promise<DocSnapLike[]> {
      const prefix = `${col}/`;
      const out: DocSnapLike[] = [];
      for (const p of docs.keys()) {
        if (p.startsWith(prefix) && !p.slice(prefix.length).includes('/')) {
          reads += 1;
          out.push(makeSnap(p));
        }
      }
      return out;
    },
    async deleteCollectionDocs(col: string): Promise<number> {
      const prefix = `${col}/`;
      const targets = [...docs.keys()].filter(
        (p) => p.startsWith(prefix) && !p.slice(prefix.length).includes('/')
      );
      for (const p of targets) {
        docs.delete(p);
        writes += 1;
      }
      return targets.length;
    },
    async deleteMatchingDocs(col: string, predicate: (d: DocSnapLike) => boolean): Promise<number> {
      if (failDeleteMatching) {
        const err = failDeleteMatching;
        failDeleteMatching = null;
        throw err;
      }
      const prefix = `${col}/`;
      const targets = [...docs.keys()].filter(
        (p) => p.startsWith(prefix) && !p.slice(prefix.length).includes('/') && predicate(makeSnap(p))
      );
      for (const p of targets) {
        docs.delete(p);
        writes += 1;
      }
      return targets.length;
    },
    async deleteMatchingDocsSafely(col: string, predicate: (d: DocSnapLike) => boolean): Promise<number> {
      return this.deleteMatchingDocs ? this.deleteMatchingDocs(col, predicate) : 0;
    },
    async deleteDoc(ref: DocRefLike): Promise<void> {
      docs.delete(ref.path);
      writes += 1;
    },
    runTransaction<T>(fn: (tx: TransactionLike) => Promise<T>): Promise<T> {
      const run = async (): Promise<T> => {
        await Promise.resolve();
        if (failNextTx) {
          const err = failNextTx;
          failNextTx = null;
          throw err;
        }
        const staged: Array<
          | { kind: 'set'; path: string; data: Record<string, unknown> }
          | { kind: 'update'; path: string; data: Record<string, unknown> }
          | { kind: 'delete'; path: string }
        > = [];
        const tx: TransactionLike = {
          async get(ref) {
            reads += 1;
            return makeSnap(ref.path);
          },
          set(ref, data) {
            staged.push({ kind: 'set', path: ref.path, data });
          },
          update(ref, data) {
            staged.push({ kind: 'update', path: ref.path, data });
          },
          delete(ref) {
            staged.push({ kind: 'delete', path: ref.path });
          },
        };
        const result = await fn(tx);
        for (const op of staged) {
          if (op.kind === 'set') {
            const next: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(op.data)) next[k] = resolveVal(undefined, v);
            docs.set(op.path, next);
            writes += 1;
          } else if (op.kind === 'update') {
            const cur = docs.get(op.path);
            if (!cur) throw new Error(`Missing doc ${op.path}`);
            const next = clone(cur);
            for (const [k, v] of Object.entries(op.data)) next[k] = resolveVal(cur[k], v);
            docs.set(op.path, next);
            writes += 1;
          } else {
            docs.delete(op.path);
            writes += 1;
          }
        }
        return result;
      };
      const next = txChain.then(run, run);
      txChain = next.catch(() => undefined);
      return next;
    },
    serverTimestamp: () => SERVER_TS,
    increment: (n: number): IncOp => ({ __inc: n }),
  };

  return {
    store: adapter,
    docs,
    getReads: () => reads,
    getWrites: () => writes,
    resetMetrics: () => {
      reads = 0;
      writes = 0;
    },
    injectNextTxFailure: (err: Error) => {
      failNextTx = err;
    },
    injectNextDeleteMatchingFailure: (err: Error) => {
      failDeleteMatching = err;
    },
  };
}

/* -------------------------------------------------------------------------- */
/*  Fixtures                                                                  */
/* -------------------------------------------------------------------------- */

const LOC_ORDINARY: GameLocation = {
  id: 'loc_library',
  name: 'Grand Library',
  description: 'Open starting area.',
  order: 1,
  x: 15,
  y: 50,
  unlockRequirements: { storyFlags: [], skills: {} },
} as GameLocation;

const LOC_RESTRICTED: GameLocation = {
  id: 'loc_polynomial_ridge',
  name: 'Polynomial Ridge',
  description: 'Requires library_exit.',
  order: 2,
  x: 65,
  y: 40,
  unlockRequirements: { storyFlags: ['library_exit'], skills: { functions: 10 } },
} as GameLocation;

const SUB_ORDINARY: SubArea = {
  id: 'sub_library_hall',
  locationId: 'loc_library',
  name: 'Library Hall',
  order: 1,
  x: 20,
  y: 50,
  unlockRequirements: { storyFlags: [], skills: {} },
} as unknown as SubArea;

const SUB_RESTRICTED: SubArea = {
  id: 'sub_ironroot_armoury',
  locationId: 'loc_polynomial_ridge',
  name: 'Ironroot Armoury',
  order: 2,
  x: 70,
  y: 45,
  unlockRequirements: { storyFlags: ['CLIFF_CLEAR'], skills: {} },
} as unknown as SubArea;

const ENC_ORDINARY_BATTLE: EncounterDoc & { id: string } = {
  id: 'enc_lib_battle',
  title: 'Archive Slime',
  encounterType: 'battle',
  foeId: 'foe_slime',
  locationId: 'loc_library',
  subAreaId: 'sub_library_hall',
  questionTag: 'algebra',
};

const ENC_ORDINARY_SHOP: EncounterDoc & { id: string } = {
  id: 'enc_lib_shop',
  title: 'Library Merchant',
  encounterType: 'shop',
  foeId: '',
  locationId: 'loc_library',
  subAreaId: 'sub_library_hall',
  questionTag: '',
};

const ENC_RESTRICTED_SHOP: EncounterDoc & { id: string } = {
  id: 'enc_ironroot_shop',
  title: 'Ironroot Armoury',
  encounterType: 'shop',
  foeId: '',
  locationId: 'loc_polynomial_ridge',
  subAreaId: 'sub_ironroot_armoury',
  questionTag: '',
};

const ENC_UNTYPED_LEGACY: EncounterDoc & { id: string } = {
  id: 'enc_untyped',
  title: 'Untyped Legacy Encounter',
  foeId: '',
  locationId: 'loc_library',
  subAreaId: 'sub_library_hall',
  questionTag: '',
};

function makeChar(overrides: Partial<Character> = {}): Character {
  return {
    ownerUid: 'u1',
    name: 'Hero',
    level: 1,
    xp: 0,
    gold: 100,
    hp: 30,
    maxHp: 30,
    stats: { a: 0, b: 0, c: 0, d: 0 },
    skills: { algebra: 0, functions: 0, geometry: 0, probabilityAndStatistics: 0, calculus: 0 },
    unspentPoints: 0,
    inventory: [],
    equipment: { mainHand: null, offHand: null, armor: null, head: null },
    completedStoryEvents: [],
    storyFlags: [],
    pendingProgressionFlags: [],
    unlockedContinents: [],
    encounterWins: {},
    ...overrides,
  };
}

const ROOT_DIR = path.resolve(__dirname, '../../..');
const functionsPkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'functions/package.json'), 'utf8'));
const useGameDataSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/app/play/hooks/useGameData.ts'), 'utf8');
const playClientSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/app/play/PlayClient.tsx'), 'utf8');
const mapPageSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/app/map/page.tsx'), 'utf8');
const shopPageSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/app/shop/page.tsx'), 'utf8');
const gmPanelSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/app/gm/panels/AccessCodesPanel.tsx'), 'utf8');
const rulesSrc = fs.readFileSync(path.join(ROOT_DIR, 'firestore.rules'), 'utf8');
const functionsIndexSrc = fs.readFileSync(path.join(ROOT_DIR, 'functions/src/index.ts'), 'utf8');

const tests: Array<{ id: string; name: string; fn: () => void | Promise<void> }> = [];
function test(id: string, name: string, fn: () => void | Promise<void>) {
  tests.push({ id, name, fn });
}

/* -------------------------------------------------------------------------- */
/*  R1 — Compatibility with previous Firebase (Scenarios 1–18)                */
/* -------------------------------------------------------------------------- */

test('R1-01', 'S1-S2: loadOptionalAccessGrants handles empty list and valid grants', async () => {
  const empty = await loadOptionalAccessGrants(async () => []);
  assert.deepEqual(empty, { grants: [], unavailable: false });

  const parsed = parseAccessGrantDoc('code_1', {
    codeId: 'code_1',
    destinationType: 'location',
    locationId: 'loc_polynomial_ridge',
    subAreaId: null,
  });
  assert.ok(parsed);
  const valid = await loadOptionalAccessGrants(async () => [parsed!]);
  assert.equal(valid.unavailable, false);
  assert.equal(valid.grants.length, 1);
  assert.equal(valid.grants[0].locationId, 'loc_polynomial_ridge');
});

test('R1-02', 'S3-S4, S9-S11: permission-denied and network error isolate cleanly without inventing or deleting grants', async () => {
  const permErr = Object.assign(new Error('Missing or insufficient permissions.'), { code: 'permission-denied' });
  const resPerm = await loadOptionalAccessGrants(async () => {
    throw permErr;
  });
  assert.deepEqual(resPerm, { grants: [], unavailable: true });
  assert.equal(isAccessCodeServiceUnavailableError(permErr), true);

  const netErr = new Error('TypeError: Failed to fetch');
  const resNet = await loadOptionalAccessGrants(async () => {
    throw netErr;
  });
  assert.deepEqual(resNet, { grants: [], unavailable: true });
  assert.equal(isAccessCodeServiceUnavailableError(netErr), true);

  // Restricted area stays strictly locked when grants cannot be verified.
  const char = makeChar();
  assert.equal(getUnlockStatus(LOC_RESTRICTED, char, {}, resPerm.grants).locked, true);
  assert.equal(
    isEncounterReachable({
      encounter: ENC_RESTRICTED_SHOP,
      location: LOC_RESTRICTED,
      subArea: SUB_RESTRICTED,
      character: char,
      accessGrants: resPerm.grants,
      requireEncounterType: 'shop',
    }),
    false
  );
  // Zero storyFlags invented.
  assert.deepEqual(char.storyFlags, []);
});

test('R1-03', 'S5-S8, S18: Ordinary play/map/shop remain usable during isolated accessGrants failure and recover afterwards', async () => {
  const char = makeChar();
  const failedGrants = await loadOptionalAccessGrants(async () => {
    throw new Error('permission-denied');
  });
  assert.equal(failedGrants.unavailable, true);

  // Ordinary regions, battles, and shops remain reachable.
  assert.equal(getUnlockStatus(LOC_ORDINARY, char, {}, failedGrants.grants).locked, false);
  assert.equal(
    isEncounterReachable({
      encounter: ENC_ORDINARY_BATTLE,
      location: LOC_ORDINARY,
      subArea: SUB_ORDINARY,
      character: char,
      accessGrants: failedGrants.grants,
      requireEncounterType: 'battle',
    }),
    true
  );
  assert.equal(
    isEncounterReachable({
      encounter: ENC_ORDINARY_SHOP,
      location: LOC_ORDINARY,
      subArea: SUB_ORDINARY,
      character: char,
      accessGrants: failedGrants.grants,
      requireEncounterType: 'shop',
    }),
    true
  );

  // Once Firebase responds again, grants are honored immediately.
  const recovered = await loadOptionalAccessGrants(async () => [
    {
      codeId: 'c_ridge',
      destinationType: 'subArea',
      locationId: 'loc_polynomial_ridge',
      subAreaId: 'sub_ironroot_armoury',
    },
  ]);
  assert.equal(recovered.unavailable, false);
  assert.equal(
    isEncounterReachable({
      encounter: ENC_RESTRICTED_SHOP,
      location: LOC_RESTRICTED,
      subArea: SUB_RESTRICTED,
      character: char,
      accessGrants: recovered.grants,
      requireEncounterType: 'shop',
    }),
    true
  );
});

test('R1-04', 'S12-S14: useGameData & PlayClient isolate accessGrants, avoid infinite spinner, and redirect confirmed missing doc to /login', () => {
  // accessGrants must NOT be inside the core Promise.all with characters/encounters/items.
  const promiseAllBlock = useGameDataSrc.match(/Promise\.all\(\[[\s\S]*?\]\)/);
  assert.ok(promiseAllBlock);
  assert.equal(promiseAllBlock![0].includes('accessGrants'), false);
  assert.ok(useGameDataSrc.includes('loadOptionalAccessGrants('));
  assert.ok(useGameDataSrc.includes('setLoadError(true)'));
  assert.ok(useGameDataSrc.includes("router.replace('/login')"));
  assert.equal(useGameDataSrc.includes('/character/new'), false);

  // PlayClient renders explicit recovery screen before LoadingScreen fallback.
  assert.ok(playClientSrc.includes('loadError && !character'));
  assert.ok(playClientSrc.includes("We couldn&apos;t load your adventure"));
  assert.ok(playClientSrc.includes('Try again'));
  assert.ok(playClientSrc.includes('Return to World Map'));
  assert.ok(playClientSrc.includes('retryLoad'));
  assert.ok(
    playClientSrc.indexOf('loadError && !character') < playClientSrc.indexOf('<LoadingScreen />')
  );
});

test('R1-05', 'S15-S17: Undeployed Cloud Functions show clear English messages and never reactivate legacy redemption', () => {
  assert.equal(isAccessCodeServiceUnavailableError(new Error('API call to redeemAccessCode failed with status 404')), true);
  assert.equal(isAccessCodeServiceUnavailableError(new Error('API call to listAccessCodes failed with status 503')), true);
  assert.deepEqual(getAccessCodeStudentMessage({ status: 'service-unavailable' }), {
    message: ACCESS_CODE_SERVICE_UNAVAILABLE_STUDENT_MSG,
    isSuccess: false,
  });
  assert.ok(mapPageSrc.includes('ACCESS_CODE_TEMP_UNAVAILABLE_MAP_NOTICE'));
  assert.ok(mapPageSrc.includes('isAccessCodeServiceUnavailableError'));
  assert.ok(gmPanelSrc.includes('ACCESS_CODE_SERVICE_UNAVAILABLE_GM_MSG'));
  // Legacy text fallback remains strictly removed.
  assert.equal(mapPageSrc.includes('matchedStoryFlag'), false);
  assert.equal(mapPageSrc.includes('pendingProgressionFlags: arrayUnion'), false);
});

/* -------------------------------------------------------------------------- */
/*  R2 — Backend runtime & compatibility (Scenarios 19–24)                    */
/* -------------------------------------------------------------------------- */

test('R2-01', 'S19-S24: functions/package.json targets Node.js 22 and keeps all endpoints and GM allowlist intact', () => {
  assert.equal(functionsPkg.engines?.node, '22');
  for (const fn of [
    'redeemAccessCode',
    'redeemEncounterCode',
    'createAccessCode',
    'listAccessCodes',
    'setAccessCodeStatus',
    'deleteAccessCode',
    'newGame',
    'deleteUserAccount',
    'getStoryForTrigger',
    'updateCharacterName',
  ]) {
    assert.ok(functionsIndexSrc.includes(`export const ${fn}`), `Missing endpoint ${fn}`);
  }
  assert.equal(isAuthorizedGMEmail('oliveru1996@gmail.com'), true);
  assert.equal(isAuthorizedGMEmail('student@school.edu'), false);
  assert.ok(functionsIndexSrc.includes('includeCatalog'));
  assert.ok(functionsIndexSrc.includes('deleteMatchingDocs'));
});

/* -------------------------------------------------------------------------- */
/*  R3 — Strict shop validation (Scenarios 25–40)                             */
/* -------------------------------------------------------------------------- */

test('R3-01', 'S25-S28: Only encounters with encounterType === "shop" pass shop validation', () => {
  const char = makeChar();
  assert.equal(isValidShopEncounter(ENC_ORDINARY_SHOP), true);
  assert.equal(isValidShopEncounter(ENC_ORDINARY_BATTLE), false);
  assert.equal(isValidShopEncounter(ENC_UNTYPED_LEGACY), false);
  assert.equal(isValidShopEncounter(null), false);

  assert.equal(
    isEncounterReachable({
      encounter: ENC_ORDINARY_SHOP,
      location: LOC_ORDINARY,
      subArea: SUB_ORDINARY,
      character: char,
      requireEncounterType: 'shop',
    }),
    true
  );
  assert.equal(
    isEncounterReachable({
      encounter: ENC_ORDINARY_BATTLE,
      location: LOC_ORDINARY,
      subArea: SUB_ORDINARY,
      character: char,
      requireEncounterType: 'shop',
    }),
    false
  );
  assert.equal(
    isEncounterReachable({
      encounter: ENC_UNTYPED_LEGACY,
      location: LOC_ORDINARY,
      subArea: SUB_ORDINARY,
      character: char,
      requireEncounterType: 'shop',
    }),
    false
  );
});

test('R3-02', 'S29-S35: Locked, region-grant, subArea-grant, mismatched IDs, and ordinary store without accessGrants', () => {
  const char = makeChar();

  // Locked location / sub-area.
  assert.equal(
    isEncounterReachable({
      encounter: ENC_RESTRICTED_SHOP,
      location: LOC_RESTRICTED,
      subArea: SUB_RESTRICTED,
      character: char,
      accessGrants: [],
      requireEncounterType: 'shop',
    }),
    false
  );

  // Region-only code unlocks parent region, NOT restricted Ironroot Armoury shop.
  const regionGrant: AccessGrant[] = [
    { codeId: 'c_loc', destinationType: 'location', locationId: 'loc_polynomial_ridge', subAreaId: null },
  ];
  assert.equal(
    isEncounterReachable({
      encounter: ENC_RESTRICTED_SHOP,
      location: LOC_RESTRICTED,
      subArea: SUB_RESTRICTED,
      character: char,
      accessGrants: regionGrant,
      requireEncounterType: 'shop',
    }),
    false
  );
  // Region code DOES unlock a shop inside an unrestricted sub-area of that region.
  const openRidgeSub: SubArea = {
    id: 'sub_open_ridge',
    locationId: 'loc_polynomial_ridge',
    name: 'Open Ridge Camp',
    order: 1,
    x: 30,
    y: 30,
    unlockRequirements: { storyFlags: [], skills: {} },
  } as unknown as SubArea;
  const openRidgeShop: EncounterDoc & { id: string } = {
    id: 'enc_open_ridge_shop',
    title: 'Ridge Camp Shop',
    encounterType: 'shop',
    foeId: '',
    locationId: 'loc_polynomial_ridge',
    subAreaId: 'sub_open_ridge',
    questionTag: '',
  };
  assert.equal(
    isEncounterReachable({
      encounter: openRidgeShop,
      location: LOC_RESTRICTED,
      subArea: openRidgeSub,
      character: char,
      accessGrants: regionGrant,
      requireEncounterType: 'shop',
    }),
    true
  );

  // Sub-area code DOES unlock Ironroot Armoury shop.
  const subGrant: AccessGrant[] = [
    { codeId: 'c_sub', destinationType: 'subArea', locationId: 'loc_polynomial_ridge', subAreaId: 'sub_ironroot_armoury' },
  ];
  assert.equal(
    isEncounterReachable({
      encounter: ENC_RESTRICTED_SHOP,
      location: LOC_RESTRICTED,
      subArea: SUB_RESTRICTED,
      character: char,
      accessGrants: subGrant,
      requireEncounterType: 'shop',
    }),
    true
  );

  // Mismatched subAreaId or locationId rejected strictly.
  assert.equal(
    isEncounterReachable({
      encounter: { ...ENC_ORDINARY_SHOP, subAreaId: 'wrong_sub' },
      location: LOC_ORDINARY,
      subArea: SUB_ORDINARY,
      character: char,
      requireEncounterType: 'shop',
    }),
    false
  );
  assert.equal(
    isEncounterReachable({
      encounter: { ...ENC_ORDINARY_SHOP, locationId: '' },
      location: LOC_ORDINARY,
      subArea: SUB_ORDINARY,
      character: char,
      requireEncounterType: 'shop',
    }),
    false
  );
});

test('R3-03', 'S36-S40: shop/page.tsx cancels stale loads on encounterId change, guards buy/sell/repair, and separates unavailable/denied/verification_error', () => {
  assert.ok(shopPageSrc.includes('let cancelled = false;'));
  assert.ok(shopPageSrc.includes("setShopStatus('loading');"));
  assert.ok(shopPageSrc.includes('setEncounter(null);'));
  assert.ok(shopPageSrc.includes('setItems([]);'));
  assert.ok(shopPageSrc.includes("if (!user || !character || shopStatus !== 'ready' || !encounter || encounter.id !== encounterId) return;"));
  assert.ok(shopPageSrc.includes('This store is unavailable.'));
  assert.ok(shopPageSrc.includes("shopStatus === 'verification_error'"));
  assert.ok(shopPageSrc.includes("requireEncounterType: 'shop'"));
  assert.ok(shopPageSrc.includes('loadOptionalAccessGrants('));
  // Commerce handler guards must appear in all three handlers (buy, sell, repair).
  const guardMatches = shopPageSrc.match(
    /if \(!user \|\| !character \|\| shopStatus !== 'ready' \|\| !encounter \|\| encounter\.id !== encounterId\) return;/g
  );
  assert.equal(guardMatches?.length, 3);
  // Pricing formulas preserved untouched inside shared shopTransactions helper.
  const shopTxSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/lib/shopTransactions.ts'), 'utf8');
  assert.ok(shopPageSrc.includes('getAuthoritativeSellPrice'));
  assert.ok(shopTxSrc.includes('Math.floor(basePrice * 0.1)'));
});

/* -------------------------------------------------------------------------- */
/*  R4 — Atomic New Game & deleteUserAccount integrity (Scenarios 41–54)      */
/* -------------------------------------------------------------------------- */

test('R4-01', 'S41-S43, S54: New Game isolates old grants & unlockedSubAreas via runId and lets new character redeem active codes', async () => {
  const mem = createR1Store({
    'locations/loc_polynomial_ridge': { name: 'Polynomial Ridge', order: 2 },
    'characters/p1': { name: 'Old', runId: 'run_A', storyFlags: ['library_exit'], xp: 50 },
    'activeEncounters/p1': { encounterId: 'enc_old' },
    'characters/p1/unlockedSubAreas/sub_ironroot_armoury': { unlockedAt: 1, runId: 'run_A' },
  });

  const created = await createAccessCodeCore({
    store: mem.store,
    actorUid: 'gm_1',
    rawCode: 'RIDGE-2026',
    destinationType: 'location',
    locationId: 'loc_polynomial_ridge',
  });
  assert.equal(created.ok, true);
  if (!created.ok) return;

  const r1 = await redeemAccessCodeCore({
    store: mem.store,
    uid: 'p1',
    rawCode: 'RIDGE-2026',
    expectedRunId: 'run_A',
  });
  assert.equal(r1.status, 'redeemed');
  assert.equal(r1.grant?.runId, 'run_A');
  assert.ok(mem.docs.has(`characters/p1/accessGrants/${buildGrantDocId(created.code.id, 'run_A')}`));

  // Reset character atomically to run_B.
  const resetRes = await resetCharacterRunCore({
    store: mem.store,
    uid: 'p1',
    newRunId: 'run_B',
    buildNewCharacter: (runId) => ({ name: 'New', runId, storyFlags: [], xp: 0 }),
  });
  assert.equal(resetRes.ok, true);
  assert.equal(resetRes.previousRunId, 'run_A');
  assert.equal(mem.docs.has('activeEncounters/p1'), false);

  // Even BEFORE cleanup runs, run_B cannot see run_A grants or unlockedSubAreas!
  const newChar = makeChar({ runId: 'run_B' });
  const rawGrantsBeforeCleanup: AccessGrant[] = [r1.grant!];
  const rawUnlockedBeforeCleanup: Record<string, UnlockedSubArea> = {
    sub_ironroot_armoury: { unlockedAt: 1, runId: 'run_A' },
  };
  assert.deepEqual(filterAccessGrantsForRun(rawGrantsBeforeCleanup, newChar), []);
  assert.deepEqual(filterUnlockedSubAreasForRun(rawUnlockedBeforeCleanup, newChar), {});
  assert.equal(
    getUnlockStatus(LOC_RESTRICTED, newChar, rawUnlockedBeforeCleanup, rawGrantsBeforeCleanup).locked,
    true
  );

  // Cleanup removes stale run_A docs.
  const cleaned = await cleanupStaleRunSubcollections(mem.store, 'p1');
  assert.deepEqual(cleaned, { liveRunId: 'run_B', deletedGrants: 1, deletedUnlockedSubAreas: 1 });

  // Active code can be redeemed again for run_B!
  const r2 = await redeemAccessCodeCore({
    store: mem.store,
    uid: 'p1',
    rawCode: 'RIDGE-2026',
    expectedRunId: 'run_B',
  });
  assert.equal(r2.status, 'redeemed');
  assert.equal(r2.grant?.runId, 'run_B');
});

test('R4-02', 'S44-S45: Failed reset transaction NEVER strips old character grants or unlockedSubAreas', async () => {
  const mem = createR1Store({
    'locations/loc_polynomial_ridge': { name: 'Polynomial Ridge', order: 2 },
    'characters/p1': { name: 'Old', runId: 'run_A', storyFlags: ['library_exit'] },
    'characters/p1/unlockedSubAreas/sub_1': { unlockedAt: 1, runId: 'run_A' },
    'characters/p1/accessGrants/code_1__run_A': {
      codeId: 'code_1',
      destinationType: 'location',
      locationId: 'loc_polynomial_ridge',
      subAreaId: null,
      runId: 'run_A',
    },
  });

  mem.injectNextTxFailure(new Error('Simulated Firestore write failure'));
  await assert.rejects(() =>
    resetCharacterRunCore({
      store: mem.store,
      uid: 'p1',
      newRunId: 'run_B',
      buildNewCharacter: (runId) => ({ name: 'New', runId, storyFlags: [] }),
    })
  );

  // Old character and ALL its accesses remain intact.
  assert.equal(mem.docs.get('characters/p1')?.runId, 'run_A');
  assert.equal(mem.docs.has('characters/p1/accessGrants/code_1__run_A'), true);
  assert.equal(mem.docs.has('characters/p1/unlockedSubAreas/sub_1'), true);
});

test('R4-03', 'S46-S49: Concurrent redeem, stale expectedRunId, double New Game, and late cleanup never wipe new-run grants', async () => {
  const mem = createR1Store({
    'locations/loc_polynomial_ridge': { name: 'Polynomial Ridge', order: 2 },
    'characters/p1': { name: 'Old', runId: 'run_A', storyFlags: [] },
  });
  const created = await createAccessCodeCore({
    store: mem.store,
    actorUid: 'gm_1',
    rawCode: 'RACE-RESET',
    destinationType: 'location',
    locationId: 'loc_polynomial_ridge',
  });
  assert.equal(created.ok, true);
  if (!created.ok) return;

  // Concurrent redemption + double New Game.
  const [redeemA, resetB, resetC] = await Promise.all([
    redeemAccessCodeCore({
      store: mem.store,
      uid: 'p1',
      rawCode: 'RACE-RESET',
      expectedRunId: 'run_A',
    }),
    resetCharacterRunCore({
      store: mem.store,
      uid: 'p1',
      newRunId: 'run_B',
      buildNewCharacter: (runId) => ({ name: 'B', runId, storyFlags: [] }),
    }),
    resetCharacterRunCore({
      store: mem.store,
      uid: 'p1',
      newRunId: 'run_C',
      buildNewCharacter: (runId) => ({ name: 'C', runId, storyFlags: [] }),
    }),
  ]);
  assert.equal(resetB.ok, true);
  assert.equal(resetC.ok, true);
  assert.equal(mem.docs.get('characters/p1')?.runId, 'run_C');
  // Regardless of ordering, run_A grant (if written before reset) is NOT valid for run_C.
  if (redeemA.status === 'redeemed') {
    assert.equal(redeemA.grant?.runId, 'run_A');
  }

  // Late redemption claiming old run_A MUST be rejected as stale-run.
  const staleRes = await redeemAccessCodeCore({
    store: mem.store,
    uid: 'p1',
    rawCode: 'RACE-RESET',
    expectedRunId: 'run_A',
  });
  assert.equal(staleRes.status, 'stale-run');

  // Redeem legitimately in run_C, then run a late cleanup call: run_C grant MUST survive!
  const freshRes = await redeemAccessCodeCore({
    store: mem.store,
    uid: 'p1',
    rawCode: 'RACE-RESET',
    expectedRunId: 'run_C',
  });
  assert.equal(freshRes.status, 'redeemed');
  assert.equal(freshRes.grant?.runId, 'run_C');

  await cleanupStaleRunSubcollections(mem.store, 'p1');
  assert.equal(
    mem.docs.has(`characters/p1/accessGrants/${buildGrantDocId(created.code.id, 'run_C')}`),
    true
  );
  assert.equal(
    mem.docs.has(`characters/p1/accessGrants/${buildGrantDocId(created.code.id, 'run_A')}`),
    false
  );

  // Simulated cleanup failure does not corrupt active run_C.
  mem.injectNextDeleteMatchingFailure(new Error('Transient cleanup error'));
  await assert.rejects(() => cleanupStaleRunSubcollections(mem.store, 'p1'));
  assert.equal(
    mem.docs.has(`characters/p1/accessGrants/${buildGrantDocId(created.code.id, 'run_C')}`),
    true
  );
});

test('R4-04', 'S50: Legacy characters without runId keep full compatibility with legacy grants and unlockedSubAreas', async () => {
  const mem = createR1Store({
    'locations/loc_polynomial_ridge': { name: 'Polynomial Ridge', order: 2 },
    'characters/legacy': { name: 'LegacyHero', storyFlags: [] },
    'characters/legacy/unlockedSubAreas/sub_1': { unlockedAt: 1 },
  });
  const created = await createAccessCodeCore({
    store: mem.store,
    actorUid: 'gm_1',
    rawCode: 'LEGACY-OK',
    destinationType: 'location',
    locationId: 'loc_polynomial_ridge',
  });
  assert.equal(created.ok, true);
  if (!created.ok) return;

  const res = await redeemAccessCodeCore({
    store: mem.store,
    uid: 'legacy',
    rawCode: 'LEGACY-OK',
  });
  assert.equal(res.status, 'redeemed');
  assert.equal(res.grant?.runId, null);
  // Legacy doc ID remains bare codeId (no suffix).
  assert.equal(mem.docs.has(`characters/legacy/accessGrants/${created.code.id}`), true);

  // Legacy cleanup helper never wipes unversioned docs.
  const noopClean = await cleanupStaleRunSubcollections(mem.store, 'legacy');
  assert.deepEqual(noopClean, { liveRunId: null, deletedGrants: 0, deletedUnlockedSubAreas: 0 });
  assert.equal(mem.docs.has(`characters/legacy/accessGrants/${created.code.id}`), true);
  assert.equal(mem.docs.has('characters/legacy/unlockedSubAreas/sub_1'), true);
});

test('R4-05', 'S51-S53: deleteUserAccountCore deletes Auth first and safely retries partial Firestore cleanup', async () => {
  const mem = createR1Store({
    'characters/del_1': { name: 'Bye', runId: 'run_X' },
    'activeEncounters/del_1': { encounterId: 'enc_1' },
    'characters/del_1/accessGrants/c1__run_X': { codeId: 'c1', runId: 'run_X' },
    'characters/del_1/unlockedSubAreas/s1': { unlockedAt: 1, runId: 'run_X' },
  });

  // First attempt: Auth delete fails -> Firestore accesses MUST stay untouched (no broken active account!).
  await assert.rejects(() =>
    deleteUserAccountCore({
      store: mem.store,
      uid: 'del_1',
      deleteAuthUser: async () => {
        throw new Error('Auth service down');
      },
      deleteUserSubmissions: async () => 0,
    })
  );
  assert.equal(mem.docs.has('characters/del_1'), true);
  assert.equal(mem.docs.has('characters/del_1/accessGrants/c1__run_X'), true);

  // Second attempt: Auth delete succeeds, submissions cleanup fails transiently.
  let authDeleted = false;
  await assert.rejects(() =>
    deleteUserAccountCore({
      store: mem.store,
      uid: 'del_1',
      deleteAuthUser: async () => {
        authDeleted = true;
      },
      deleteUserSubmissions: async () => {
        throw new Error('Submissions batch timeout');
      },
    })
  );
  assert.equal(authDeleted, true);
  // Because deleteUserSubmissions failed inside Promise.all, character & activeEncounter docs were NOT deleted yet.
  assert.equal(mem.docs.has('characters/del_1'), true);
  assert.equal(mem.docs.has('activeEncounters/del_1'), true);

  // Third attempt (idempotent retry): Auth returns auth/user-not-found -> completes remaining Firestore cleanup cleanly.
  const final = await deleteUserAccountCore({
    store: mem.store,
    uid: 'del_1',
    deleteAuthUser: async () => {
      throw Object.assign(new Error('User not found'), { code: 'auth/user-not-found' });
    },
    deleteUserSubmissions: async () => 2,
  });
  assert.deepEqual(final, {
    authDeleted: true,
    firestoreCleaned: true,
    deletedGrants: 0,
    deletedUnlockedSubAreas: 0,
    deletedSubmissions: 2,
  });
  assert.equal(mem.docs.has('characters/del_1'), false);
  assert.equal(mem.docs.has('activeEncounters/del_1'), false);
  assert.equal(mem.docs.has('characters/del_1/accessGrants/c1__run_X'), false);
  assert.equal(mem.docs.has('characters/del_1/unlockedSubAreas/sub_1__run_X'), false);
});

/* -------------------------------------------------------------------------- */
/*  R5 & R6 — Catalog optimization & rules static checks (Scenarios 55–60)    */
/* -------------------------------------------------------------------------- */

test('R5-01', 'S55-S58: Single-pass listAccessCodesWithCatalogCore avoids redundant catalog reads, flags missing destinations, and excludes auxiliary docs', async () => {
  const mem = createR1Store({
    'locations/loc_library': { name: 'Grand Library', order: 1 },
    'locations/system_icons': { name: 'System Icons', order: 99 },
    'locations/config_global': { name: 'Config' },
    'subAreas/sub_1': { name: 'Archive', locationId: 'loc_library', order: 1 },
  });
  const created = await createAccessCodeCore({
    store: mem.store,
    actorUid: 'gm_1',
    rawCode: 'CAT-TEST',
    destinationType: 'subArea',
    locationId: 'loc_library',
    subAreaId: 'sub_1',
  });
  assert.equal(created.ok, true);
  mem.docs.delete('subAreas/sub_1');

  mem.resetMetrics();
  const payload = await listAccessCodesWithCatalogCore(mem.store);
  // Single pass: 1 accessCode + 3 locations + 0 subAreas = 4 reads total (no client re-fetch!).
  assert.equal(mem.getReads(), 4);
  assert.equal(payload.codes.length, 1);
  assert.equal(payload.codes[0].missingDestination, true);
  assert.equal(payload.locations.filter((l) => isValidLocationDoc(l.id, { ...l })).length, 1);
  assert.equal(gmPanelSrc.includes("getAllDocs<"), false);
  assert.ok(gmPanelSrc.includes("includeCatalog: true"));
});

test('R6-01', 'S59-S60: Static check confirms firestore.rules protects runId, accessCodes, accessCodeKeys, and accessGrants', () => {
  assert.match(rulesSrc, /match\s+\/characters\/\{uid\}\s*\{[\s\S]*?!\('runId' in request\.resource\.data\)/);
  assert.match(
    rulesSrc,
    /affectedKeys\(\)\.hasAny\(\['runId'\]\)/
  );
  assert.match(
    rulesSrc,
    /match\s+\/accessGrants\/\{grantId\}\s*\{\s*allow read:\s*if isOwner\(uid\) \|\| isGM\(\);\s*allow write:\s*if false;/
  );
  assert.match(
    rulesSrc,
    /match\s+\/accessCodes\/\{codeId\}\s*\{\s*allow read, write:\s*if isGM\(\);/
  );
  assert.match(
    rulesSrc,
    /match\s+\/accessCodeKeys\/\{normalizedCode\}\s*\{\s*allow read, write:\s*if false;/
  );
  assert.match(
    rulesSrc,
    /match\s+\/unlockedSubAreas\/\{subAreaId\}\s*\{\s*allow read, write:\s*if isOwner\(uid\) \|\| isGM\(\);/
  );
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
  console.log(`\nF1.3-B-R1 Suite: ${passed} passed, ${failed} failed (total ${tests.length})`);
  if (failed > 0) process.exit(1);
})();
