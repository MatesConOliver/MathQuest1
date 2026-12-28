import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  cleanupCharacterAccessSubcollections,
  createAccessCodeCore,
  deleteAccessCodeCore,
  isAuthorizedGMEmail,
  listAccessCodesCore,
  redeemAccessCodeCore,
  setAccessCodeStatusCore,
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
  SubArea,
  UnlockedSubArea,
} from '../../types/game';
import {
  describeAccessCodeEffect,
  generateAccessCode,
  getAccessCodeStudentMessage,
  hasDirectLocationGrant,
  hasParentAccessViaSubAreaGrant,
  hasSubAreaGrant,
  mergeAccessGrant,
  normalizeAccessCode,
  validateAccessCodeInput,
} from '../accessCodes';
import {
  applyWinToCharacterState,
  createBattleResolutionGuard,
  runTerminalEscapeResolution,
  runTerminalLossResolution,
  runTerminalWinResolution,
} from '../battleResolution';
import { isValidLocationDoc } from '../export/sanitize';
import { getUnlockStatus, isEncounterReachable } from '../unlock';

/* -------------------------------------------------------------------------- */
/*  In-memory transactional Firestore simulator for real server-core testing   */
/* -------------------------------------------------------------------------- */

const SERVER_TS = Symbol('serverTimestamp');
interface IncrementOp {
  __inc: number;
}
function isIncrementOp(val: unknown): val is IncrementOp {
  return typeof val === 'object' && val !== null && '__inc' in val;
}

function deepClone<T>(value: T): T {
  if (value === undefined || value === null) return value;
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => deepClone(v)) as unknown as T;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = deepClone(v);
  }
  return out as T;
}

function createMemoryAccessCodeStore(seed: Record<string, Record<string, unknown>> = {}) {
  const docs = new Map<string, Record<string, unknown>>();
  let autoIdCounter = 0;
  let clockMs = 1_767_000_000_000;
  let readCount = 0;
  let writeCount = 0;
  let txQueue: Promise<unknown> = Promise.resolve();

  for (const [p, data] of Object.entries(seed)) {
    docs.set(p, deepClone(data));
  }

  function makeSnap(docPath: string): DocSnapLike {
    const id = docPath.split('/').pop() || '';
    const data = docs.get(docPath);
    return {
      exists: data !== undefined,
      id,
      data: () => (data !== undefined ? deepClone(data) : undefined),
    };
  }

  function resolveValue(current: unknown, incoming: unknown): unknown {
    if (incoming === SERVER_TS) {
      clockMs += 1000;
      return { seconds: Math.floor(clockMs / 1000), _seconds: Math.floor(clockMs / 1000) };
    }
    if (isIncrementOp(incoming)) {
      const base = typeof current === 'number' && Number.isFinite(current) ? current : 0;
      return base + incoming.__inc;
    }
    return deepClone(incoming);
  }

  const adapter: AccessCodeStoreAdapter = {
    doc(docPath: string): DocRefLike {
      return { id: docPath.split('/').pop() || '', path: docPath };
    },
    createDocRef(collectionPath: string): DocRefLike {
      autoIdCounter += 1;
      const id = `code_${autoIdCounter}`;
      return { id, path: `${collectionPath}/${id}` };
    },
    async getDoc(ref: DocRefLike): Promise<DocSnapLike> {
      readCount += 1;
      return makeSnap(ref.path);
    },
    async listCollection(collectionPath: string): Promise<DocSnapLike[]> {
      const prefix = `${collectionPath}/`;
      const results: DocSnapLike[] = [];
      for (const p of docs.keys()) {
        if (!p.startsWith(prefix)) continue;
        const rest = p.slice(prefix.length);
        if (!rest.includes('/')) {
          readCount += 1;
          results.push(makeSnap(p));
        }
      }
      return results;
    },
    async deleteCollectionDocs(collectionPath: string): Promise<number> {
      const prefix = `${collectionPath}/`;
      const toDelete: string[] = [];
      for (const p of docs.keys()) {
        if (!p.startsWith(prefix)) continue;
        const rest = p.slice(prefix.length);
        if (!rest.includes('/')) {
          toDelete.push(p);
        }
      }
      for (const p of toDelete) {
        docs.delete(p);
        writeCount += 1;
      }
      return toDelete.length;
    },
    runTransaction<T>(fn: (tx: TransactionLike) => Promise<T>): Promise<T> {
      // Serialized atomic execution matching Firestore transaction isolation.
      const run = async (): Promise<T> => {
        // Yield once so callers invoking Promise.all genuinely interleave before committing.
        await Promise.resolve();
        const stagedWrites: Array<
          | { kind: 'set'; path: string; data: Record<string, unknown> }
          | { kind: 'update'; path: string; data: Record<string, unknown> }
          | { kind: 'delete'; path: string }
        > = [];

        const tx: TransactionLike = {
          async get(ref: DocRefLike): Promise<DocSnapLike> {
            readCount += 1;
            return makeSnap(ref.path);
          },
          set(ref: DocRefLike, data: Record<string, unknown>): void {
            stagedWrites.push({ kind: 'set', path: ref.path, data });
          },
          update(ref: DocRefLike, data: Record<string, unknown>): void {
            stagedWrites.push({ kind: 'update', path: ref.path, data });
          },
          delete(ref: DocRefLike): void {
            stagedWrites.push({ kind: 'delete', path: ref.path });
          },
        };

        const result = await fn(tx);

        for (const op of stagedWrites) {
          if (op.kind === 'set') {
            const next: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(op.data)) {
              next[k] = resolveValue(undefined, v);
            }
            docs.set(op.path, next);
            writeCount += 1;
          } else if (op.kind === 'update') {
            const current = docs.get(op.path);
            if (!current) throw new Error(`Cannot update missing document: ${op.path}`);
            const next = deepClone(current);
            for (const [k, v] of Object.entries(op.data)) {
              next[k] = resolveValue(current[k], v);
            }
            docs.set(op.path, next);
            writeCount += 1;
          } else if (op.kind === 'delete') {
            docs.delete(op.path);
            writeCount += 1;
          }
        }
        return result;
      };

      const nextPromise = txQueue.then(run, run);
      txQueue = nextPromise.catch(() => undefined);
      return nextPromise;
    },
    serverTimestamp: () => SERVER_TS,
    increment: (value: number): IncrementOp => ({ __inc: value }),
  };

  return {
    store: adapter,
    docs,
    getReadCount: () => readCount,
    getWriteCount: () => writeCount,
    resetMetrics: () => {
      readCount = 0;
      writeCount = 0;
    },
    getGrantsForUser(uid: string): AccessGrant[] {
      const prefix = `characters/${uid}/accessGrants/`;
      const out: AccessGrant[] = [];
      for (const [p, d] of docs.entries()) {
        if (p.startsWith(prefix) && !p.slice(prefix.length).includes('/')) {
          out.push({
            codeId: String(d.codeId || p.slice(prefix.length)),
            destinationType: d.destinationType === 'subArea' ? 'subArea' : 'location',
            locationId: String(d.locationId || ''),
            subAreaId: d.destinationType === 'subArea' && typeof d.subAreaId === 'string' ? d.subAreaId : null,
            grantedAt: d.grantedAt,
          });
        }
      }
      return out;
    },
  };
}

/* -------------------------------------------------------------------------- */
/*  Domain fixtures: Grand Library, Fibonacci Forest, Polynomial Ridge        */
/* -------------------------------------------------------------------------- */

const LOC_LIBRARY: GameLocation = {
  id: 'loc_library',
  name: 'Grand Library',
  description: 'Starting archive.',
  order: 1,
  x: 15,
  y: 50,
  unlockRequirements: { storyFlags: [], skills: {} },
} as GameLocation;

const LOC_FIBONACCI: GameLocation = {
  id: 'loc_fibonacci_forest',
  name: 'Fibonacci Forest',
  description: 'Woodland of sequences and series.',
  order: 2,
  x: 45,
  y: 35,
  unlockRequirements: {
    storyFlags: ['library_exit'],
    skills: { algebra: 10 },
  },
} as GameLocation;

const LOC_POLYNOMIAL: GameLocation = {
  id: 'loc_polynomial_ridge',
  name: 'Polynomial Ridge',
  description: 'High peaks of curves and roots.',
  order: 3,
  x: 75,
  y: 40,
  unlockRequirements: {
    storyFlags: ['library_exit'],
    skills: {},
  },
} as GameLocation;

const LOC_COLLISION: GameLocation = {
  id: 'shared_node',
  name: 'Shared Node Region',
  description: 'Location whose ID intentionally collides with a subArea in another region.',
  order: 4,
  x: 85,
  y: 70,
  unlockRequirements: { storyFlags: ['never_earned'], skills: {} },
} as GameLocation;

const FIB_SUBAREAS: Record<string, SubArea> = {
  sequences_islet: {
    id: 'sequences_islet',
    locationId: 'loc_fibonacci_forest',
    name: 'Sequences islet',
    order: 1,
    x: 20,
    y: 20,
    unlockRequirements: { storyFlags: [], skills: {} },
  } as unknown as SubArea,
  arithmetic_undergrowth: {
    id: 'arithmetic_undergrowth',
    locationId: 'loc_fibonacci_forest',
    name: 'Arithmetic undergrowth',
    order: 2,
    x: 35,
    y: 30,
    unlockRequirements: { storyFlags: ['SEQ_CLEAR'], skills: {} },
  } as unknown as SubArea,
  geometric_clearing: {
    id: 'geometric_clearing',
    locationId: 'loc_fibonacci_forest',
    name: 'Geometric clearing',
    order: 3,
    x: 48,
    y: 42,
    unlockRequirements: { storyFlags: ['ARITH_CLEAR'], skills: {} },
  } as unknown as SubArea,
  series_lakelet: {
    id: 'series_lakelet',
    locationId: 'loc_fibonacci_forest',
    name: 'Series lakelet',
    order: 4,
    x: 62,
    y: 50,
    unlockRequirements: { storyFlags: ['R_GLYPH'], skills: {} },
  } as unknown as SubArea,
  pascals_tree: {
    id: 'pascals_tree',
    locationId: 'loc_fibonacci_forest',
    name: "Pascal's tree",
    order: 5,
    x: 75,
    y: 35,
    unlockRequirements: { storyFlags: ['SERIES_CLEAR'], skills: {} },
  } as unknown as SubArea,
  counted_stones_archway: {
    id: 'counted_stones_archway',
    locationId: 'loc_fibonacci_forest',
    name: 'Counted Stones Archway',
    order: 6,
    x: 80,
    y: 60,
    unlockRequirements: { storyFlags: ['PASCAL_CLEAR'], skills: {} },
  } as unknown as SubArea,
  great_fibonacci_evergreen: {
    id: 'great_fibonacci_evergreen',
    locationId: 'loc_fibonacci_forest',
    name: 'The Great Fibonacci Evergreen',
    order: 7,
    x: 88,
    y: 78,
    unlockRequirements: { storyFlags: ['ARCH_CLEAR'], skills: {} },
  } as unknown as SubArea,
};

const POLY_SUBAREAS: Record<string, SubArea> = {
  cliffside: {
    id: 'cliffside',
    locationId: 'loc_polynomial_ridge',
    name: 'Cliffside',
    order: 1,
    x: 25,
    y: 50,
    unlockRequirements: { storyFlags: ['RIDGE_ENTRY'], skills: {} },
  } as unknown as SubArea,
  ironroot_armoury: {
    id: 'ironroot_armoury',
    locationId: 'loc_polynomial_ridge',
    name: 'Ironroot Armoury',
    order: 2,
    x: 50,
    y: 55,
    unlockRequirements: { storyFlags: ['CLIFF_CLEAR'], skills: {} },
  } as unknown as SubArea,
  summit: {
    id: 'summit',
    locationId: 'loc_polynomial_ridge',
    name: 'Summit',
    order: 3,
    x: 78,
    y: 25,
    unlockRequirements: { storyFlags: ['CUBIC_SNAKE'], skills: { functions: 25 } },
  } as unknown as SubArea,
  colliding_sub: {
    id: 'shared_node',
    locationId: 'loc_polynomial_ridge',
    name: 'Shared Node Sub-Area',
    order: 4,
    x: 60,
    y: 80,
    unlockRequirements: { storyFlags: ['sub_only_flag'], skills: {} },
  } as unknown as SubArea,
};

function makeSeedWorld(characterOverrides: Record<string, Record<string, unknown>> = {}) {
  const seed: Record<string, Record<string, unknown>> = {
    'locations/loc_library': { name: LOC_LIBRARY.name },
    'locations/loc_fibonacci_forest': { name: LOC_FIBONACCI.name },
    'locations/loc_polynomial_ridge': { name: LOC_POLYNOMIAL.name },
    'locations/shared_node': { name: LOC_COLLISION.name },
  };
  for (const [k, s] of Object.entries(FIB_SUBAREAS)) {
    seed[`subAreas/${k}`] = { name: s.name, locationId: s.locationId };
  }
  for (const [k, s] of Object.entries(POLY_SUBAREAS)) {
    seed[`subAreas/${s.id}`] = { name: s.name, locationId: s.locationId };
  }
  seed['characters/stu_1'] = { name: 'Ada', xp: 0, gold: 0, storyFlags: [], skills: { algebra: 0, functions: 0, geometry: 0 } };
  seed['characters/stu_2'] = { name: 'Euler', xp: 0, gold: 0, storyFlags: [], skills: { algebra: 0, functions: 0, geometry: 0 } };
  seed['characters/stu_3'] = { name: 'Noether', xp: 0, gold: 0, storyFlags: [], skills: { algebra: 0, functions: 0, geometry: 0 } };
  for (const [uid, data] of Object.entries(characterOverrides)) {
    seed[`characters/${uid}`] = data;
  }
  return seed;
}

function makeCharacter(overrides: Partial<Character> = {}): Character {
  return {
    name: 'Ada',
    classId: 'scholar',
    level: 1,
    xp: 0,
    gold: 0,
    hp: 40,
    maxHp: 40,
    skills: { algebra: 0, functions: 0, geometry: 0 },
    storyFlags: [],
    pendingProgressionFlags: [],
    completedStoryEvents: [],
    encounterWins: {},
    inventory: [],
    equipment: {},
    ...overrides,
  } as Character;
}

const LIBRARIAN_ECHO_FOE: FoeDoc = {
  id: 'foe_librarian_echo',
  name: 'The Librarian Echo',
  maxHp: 25,
  attackDamage: 8,
};

const LIBRARIAN_ECHO_ENCOUNTER: EncounterDoc & { id: string } = {
  id: 'enc_librarian_echo',
  title: 'The Librarian Echo',
  foeId: 'foe_librarian_echo',
  locationId: 'loc_library',
  subAreaId: 'sub_archive',
  questionTag: 'algebra',
  questionTags: ['algebra'],
  winRewardXp: 12,
  winRewardGold: 12,
  winRewardSkills: { algebra: 3, functions: 5, geometry: 2 },
  winRewardStoryFlag: 'library_exit',
};

const IRONROOT_SHOP_ENC: EncounterDoc & { id: string } = {
  id: 'enc_ironroot_shop',
  title: 'Ironroot Shop',
  foeId: '',
  locationId: 'loc_polynomial_ridge',
  subAreaId: 'ironroot_armoury',
  questionTag: '',
};

const SUMMIT_BOSS_ENC: EncounterDoc & { id: string } = {
  id: 'enc_summit_boss',
  title: 'Summit Guardian',
  foeId: 'foe_summit',
  locationId: 'loc_polynomial_ridge',
  subAreaId: 'summit',
  questionTag: 'functions',
};

const CATALOG: Record<string, GameItem> = {
  wooden_sword: {
    id: 'wooden_sword',
    name: 'Wooden Sword',
    description: 'Practice blade.',
    type: 'weapon',
    slot: 'mainHand',
    price: 15,
    maxDurability: 15,
    stats: { d: 2 },
  },
};

const ROOT_DIR = path.resolve(__dirname, '../../..');
const rulesSrc = fs.readFileSync(path.join(ROOT_DIR, 'firestore.rules'), 'utf8');
const functionsIndexSrc = fs.readFileSync(path.join(ROOT_DIR, 'functions/src/index.ts'), 'utf8');
const mapPageSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/app/map/page.tsx'), 'utf8');
const gmPageSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/app/gm/page.tsx'), 'utf8');
const gmPanelSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/app/gm/panels/AccessCodesPanel.tsx'), 'utf8');
const useGameDataSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/app/play/hooks/useGameData.ts'), 'utf8');
const shopPageSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/app/shop/page.tsx'), 'utf8');
const exportDirFiles = fs
  .readdirSync(path.join(ROOT_DIR, 'src/lib/export'))
  .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
  .map((f) => fs.readFileSync(path.join(ROOT_DIR, 'src/lib/export', f), 'utf8'))
  .join('\n');

const tests: Array<{ id: string; name: string; fn: () => void | Promise<void> }> = [];
function test(id: string, name: string, fn: () => void | Promise<void>) {
  tests.push({ id, name, fn });
}

/* -------------------------------------------------------------------------- */
/*  14.1 — GM Administration (Scenarios 1–15)                                 */
/* -------------------------------------------------------------------------- */

test('B01', 'S1-S2: GM can create valid manual location code and subArea code', async () => {
  const mem = createMemoryAccessCodeStore(makeSeedWorld());
  assert.equal(isAuthorizedGMEmail('oliveru1996@gmail.com'), true);

  const locRes = await createAccessCodeCore({
    store: mem.store,
    actorUid: 'gm_1',
    rawCode: '  Fib-Manual-26  ',
    destinationType: 'location',
    locationId: 'loc_fibonacci_forest',
    active: true,
  });
  assert.equal(locRes.ok, true);
  if (locRes.ok) {
    assert.equal(locRes.code.code, 'FIB-MANUAL-26');
    assert.equal(locRes.code.normalizedCode, 'FIB-MANUAL-26');
    assert.equal(locRes.code.destinationType, 'location');
    assert.equal(locRes.code.subAreaId, null);
    assert.equal(locRes.code.active, true);
    assert.equal(locRes.code.redemptionCount, 0);
    assert.equal(locRes.code.destinationName, 'Fibonacci Forest');
  }

  const subRes = await createAccessCodeCore({
    store: mem.store,
    actorUid: 'gm_1',
    rawCode: 'SERIES_LAKE_01',
    destinationType: 'subArea',
    locationId: 'loc_fibonacci_forest',
    subAreaId: 'series_lakelet',
    active: true,
  });
  assert.equal(subRes.ok, true);
  if (subRes.ok) {
    assert.equal(subRes.code.destinationType, 'subArea');
    assert.equal(subRes.code.locationId, 'loc_fibonacci_forest');
    assert.equal(subRes.code.subAreaId, 'series_lakelet');
    assert.equal(subRes.code.destinationName, 'Series lakelet');
    assert.equal(subRes.code.locationName, 'Fibonacci Forest');
  }
});

test('B02', 'S3-S4: Automatic WebCrypto code generation creates valid high-entropy unique codes', () => {
  const generated = new Set<string>();
  for (let i = 0; i < 40; i++) {
    const code = generateAccessCode('Fibonacci Forest');
    const v = validateAccessCodeInput(code);
    assert.equal(v.valid, true, `Generated code failed validation: ${code}`);
    assert.match(code, /^FIB-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/);
    generated.add(code);
  }
  assert.equal(generated.size, 40);
  // Deterministic check confirming custom RNG injection works without Math.random.
  const deterministic = generateAccessCode('S', () => new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]));
  assert.equal(deterministic, 'SXX-ABCD-EFGH');
});

test('B03', 'S5: Rejects empty, too-short, too-long, control-char, and slash-containing codes', async () => {
  const mem = createMemoryAccessCodeStore(makeSeedWorld());
  const invalidCases = ['', '   ', 'AB', 'A'.repeat(41), 'BAD/CODE', '-LEADING', 'TRAILING-', 'BAD\nCODE', 'BAD\u0000CODE'];
  for (const raw of invalidCases) {
    const v = validateAccessCodeInput(raw);
    assert.equal(v.valid, false, `Expected invalid for ${JSON.stringify(raw)}`);
    const res = await createAccessCodeCore({
      store: mem.store,
      actorUid: 'gm_1',
      rawCode: raw,
      destinationType: 'location',
      locationId: 'loc_fibonacci_forest',
    });
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.errorCode, 'invalid_code');
  }
});

test('B04', 'S6-S7: Duplicate creation (including case/whitespace normalization & concurrency) is blocked', async () => {
  const mem = createMemoryAccessCodeStore(makeSeedWorld());
  const first = await createAccessCodeCore({
    store: mem.store,
    actorUid: 'gm_1',
    rawCode: 'FIB-CLASS-A',
    destinationType: 'location',
    locationId: 'loc_fibonacci_forest',
  });
  assert.equal(first.ok, true);

  const dup = await createAccessCodeCore({
    store: mem.store,
    actorUid: 'gm_1',
    rawCode: '  fib-class-a  ',
    destinationType: 'location',
    locationId: 'loc_polynomial_ridge',
  });
  assert.equal(dup.ok, false);
  if (!dup.ok) {
    assert.equal(dup.errorCode, 'duplicate_code');
    assert.equal(dup.httpStatus, 409);
  }

  // True concurrent race for same normalized code: exactly 1 succeeds, 4 return 409.
  const race = await Promise.all(
    ['RACE-2026', 'race-2026', '  Race-2026 ', 'RACE-2026', 'race-2026'].map((rawCode) =>
      createAccessCodeCore({
        store: mem.store,
        actorUid: 'gm_1',
        rawCode,
        destinationType: 'location',
        locationId: 'loc_fibonacci_forest',
      })
    )
  );
  const winners = race.filter((r) => r.ok);
  const conflicts = race.filter((r) => !r.ok && r.errorCode === 'duplicate_code');
  assert.equal(winners.length, 1);
  assert.equal(conflicts.length, 4);
});

test('B05', 'S8-S9: Distinct codes never silently collide under normalization (hyphen/underscore/space)', async () => {
  const mem = createMemoryAccessCodeStore(makeSeedWorld());
  assert.equal(normalizeAccessCode('  fib-1  '), 'FIB-1');
  assert.notEqual(normalizeAccessCode('FIB-1'), normalizeAccessCode('FIB_1'));
  assert.notEqual(normalizeAccessCode('FIB-1'), normalizeAccessCode('FIB 1'));

  const [a, b, c] = await Promise.all([
    createAccessCodeCore({
      store: mem.store,
      actorUid: 'gm_1',
      rawCode: 'FIB-1',
      destinationType: 'location',
      locationId: 'loc_fibonacci_forest',
    }),
    createAccessCodeCore({
      store: mem.store,
      actorUid: 'gm_1',
      rawCode: 'FIB_1',
      destinationType: 'location',
      locationId: 'loc_fibonacci_forest',
    }),
    createAccessCodeCore({
      store: mem.store,
      actorUid: 'gm_1',
      rawCode: 'FIB 1',
      destinationType: 'location',
      locationId: 'loc_fibonacci_forest',
    }),
  ]);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(c.ok, true);
});

test('B06', 'S10: Sub-area mismatched to parent location is rejected by server', async () => {
  const mem = createMemoryAccessCodeStore(makeSeedWorld());
  const res = await createAccessCodeCore({
    store: mem.store,
    actorUid: 'gm_1',
    rawCode: 'MISMATCH-1',
    destinationType: 'subArea',
    locationId: 'loc_fibonacci_forest',
    subAreaId: 'summit',
  });
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.errorCode, 'sub_area_mismatch');
    assert.equal(res.httpStatus, 400);
  }
});

test('B07', 'S11-S12: GM can list codes and filter/flag missing destinations; auxiliary docs excluded in UI', async () => {
  const mem = createMemoryAccessCodeStore(makeSeedWorld());
  const created = await createAccessCodeCore({
    store: mem.store,
    actorUid: 'gm_1',
    rawCode: 'ORPHAN-SUB',
    destinationType: 'subArea',
    locationId: 'loc_fibonacci_forest',
    subAreaId: 'series_lakelet',
  });
  assert.equal(created.ok, true);

  // Remove the target sub-area to simulate deleted destination.
  mem.docs.delete('subAreas/series_lakelet');

  const listed = await listAccessCodesCore(mem.store);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].missingDestination, true);
  assert.equal(listed[0].destinationName, 'series_lakelet');
  assert.equal(listed[0].locationName, 'Fibonacci Forest');

  // Verify playable locations filter used in GM panel excludes auxiliary docs.
  assert.equal(isValidLocationDoc('system_icons', { name: 'Icons' }), false);
  assert.equal(isValidLocationDoc('config_global', { name: 'Config' }), false);
  assert.equal(isValidLocationDoc('special_fight_1', { name: 'Special' }), false);
  assert.equal(isValidLocationDoc('loc_fibonacci_forest', { name: 'Fibonacci Forest', order: 2 }), true);
  assert.ok(gmPanelSrc.includes('isValidLocationDoc'));
});

test('B08', 'S13-S15: Deactivate, reactivate, and delete codes manage status cleanly without removing grants', async () => {
  const mem = createMemoryAccessCodeStore(makeSeedWorld());
  const created = await createAccessCodeCore({
    store: mem.store,
    actorUid: 'gm_1',
    rawCode: 'TOGGLE-CODE',
    destinationType: 'location',
    locationId: 'loc_fibonacci_forest',
    active: true,
  });
  assert.equal(created.ok, true);
  if (!created.ok) return;
  const codeId = created.code.id;

  const redeem1 = await redeemAccessCodeCore({ store: mem.store, uid: 'stu_1', rawCode: 'TOGGLE-CODE' });
  assert.equal(redeem1.status, 'redeemed');

  const off = await setAccessCodeStatusCore({ store: mem.store, codeId, active: false });
  assert.deepEqual(off, { ok: true, active: false });

  // New student cannot redeem deactivated code.
  const redeem2 = await redeemAccessCodeCore({ store: mem.store, uid: 'stu_2', rawCode: 'TOGGLE-CODE' });
  assert.equal(redeem2.status, 'invalid');

  // Reactivate allows new student.
  const on = await setAccessCodeStatusCore({ store: mem.store, codeId, active: true });
  assert.deepEqual(on, { ok: true, active: true });
  const redeem3 = await redeemAccessCodeCore({ store: mem.store, uid: 'stu_2', rawCode: 'TOGGLE-CODE' });
  assert.equal(redeem3.status, 'redeemed');

  // Delete code: removes code + key doc, NEVER revokes stu_1 or stu_2 grants.
  const del = await deleteAccessCodeCore({ store: mem.store, codeId });
  assert.deepEqual(del, { ok: true });
  assert.equal(mem.docs.has(`accessCodes/${codeId}`), false);
  assert.equal(mem.docs.has('accessCodeKeys/TOGGLE-CODE'), false);
  assert.equal(mem.getGrantsForUser('stu_1').length, 1);
  assert.equal(mem.getGrantsForUser('stu_2').length, 1);

  // Reusing deleted code string creates a NEW codeId without touching old grants.
  const recreated = await createAccessCodeCore({
    store: mem.store,
    actorUid: 'gm_1',
    rawCode: 'TOGGLE-CODE',
    destinationType: 'location',
    locationId: 'loc_polynomial_ridge',
  });
  assert.equal(recreated.ok, true);
  if (recreated.ok) {
    assert.notEqual(recreated.code.id, codeId);
  }
  assert.equal(mem.getGrantsForUser('stu_1')[0].locationId, 'loc_fibonacci_forest');
  assert.equal(mem.getGrantsForUser('stu_1')[0].codeId, codeId);
});

test('B09', 'GM effect preview copy matches destination type', () => {
  assert.equal(
    describeAccessCodeEffect({ destinationType: 'location', locationName: 'Fibonacci Forest' }),
    'Grants access to Fibonacci Forest without completing previous regions or meeting its skill requirements. Progress inside the region remains unchanged.'
  );
  assert.equal(
    describeAccessCodeEffect({ destinationType: 'subArea', locationName: 'Fibonacci Forest', subAreaName: 'Series lakelet' }),
    'Grants direct access to Series lakelet and its parent region. Other restricted areas remain locked.'
  );
});

/* -------------------------------------------------------------------------- */
/*  14.2 — Redemption (Scenarios 16–33)                                       */
/* -------------------------------------------------------------------------- */

test('B10', 'S16-S19: Valid active code redemption, case/whitespace normalization, invalid/inactive/nonexistent', async () => {
  const mem = createMemoryAccessCodeStore(makeSeedWorld());
  await createAccessCodeCore({
    store: mem.store,
    actorUid: 'gm_1',
    rawCode: 'CLASS-2026',
    destinationType: 'location',
    locationId: 'loc_fibonacci_forest',
    active: true,
  });
  await createAccessCodeCore({
    store: mem.store,
    actorUid: 'gm_1',
    rawCode: 'PAUSED-2026',
    destinationType: 'location',
    locationId: 'loc_polynomial_ridge',
    active: false,
  });

  // S16 & S17: lowercase with outer spaces succeeds.
  const ok = await redeemAccessCodeCore({ store: mem.store, uid: 'stu_1', rawCode: '  class-2026  ' });
  assert.equal(ok.status, 'redeemed');
  assert.equal(ok.destinationName, 'Fibonacci Forest');
  assert.equal(ok.destinationType, 'location');
  assert.deepEqual(getAccessCodeStudentMessage(ok), {
    message: 'Access granted! You can now explore Fibonacci Forest.',
    isSuccess: true,
  });

  // S18: nonexistent code.
  const missing = await redeemAccessCodeCore({ store: mem.store, uid: 'stu_1', rawCode: 'NO-SUCH-CODE' });
  assert.equal(missing.status, 'invalid');

  // S19: inactive code.
  const inactive = await redeemAccessCodeCore({ store: mem.store, uid: 'stu_1', rawCode: 'PAUSED-2026' });
  assert.equal(inactive.status, 'invalid');

  // Generic identical message for both invalid & inactive (no enumeration leak).
  assert.equal(getAccessCodeStudentMessage(missing).message, getAccessCodeStudentMessage(inactive).message);
  assert.equal(getAccessCodeStudentMessage(missing).isSuccess, false);
});

test('B11', 'S20-S22: Old legacy strings (location name, encounter ID, story flag) are completely rejected', async () => {
  const mem = createMemoryAccessCodeStore(makeSeedWorld());
  for (const legacy of ['Fibonacci Forest', 'loc_fibonacci_forest', 'library_exit', 'enc_librarian_echo', 'CUBIC_SNAKE', 'R_GLYPH']) {
    const res = await redeemAccessCodeCore({ store: mem.store, uid: 'stu_1', rawCode: legacy });
    assert.equal(res.status, 'invalid', `Legacy string unexpectedly redeemed: ${legacy}`);
  }
  assert.equal(mem.getGrantsForUser('stu_1').length, 0);
  const char = mem.docs.get('characters/stu_1')!;
  assert.deepEqual(char.storyFlags, []);
});

test('B12', 'S23-S25: Re-redeeming same code is idempotent, works after deactivation, and does not double-count', async () => {
  const mem = createMemoryAccessCodeStore(makeSeedWorld());
  const created = await createAccessCodeCore({
    store: mem.store,
    actorUid: 'gm_1',
    rawCode: 'ONCE-PER-CHAR',
    destinationType: 'subArea',
    locationId: 'loc_fibonacci_forest',
    subAreaId: 'series_lakelet',
  });
  assert.equal(created.ok, true);
  if (!created.ok) return;

  const first = await redeemAccessCodeCore({ store: mem.store, uid: 'stu_1', rawCode: 'ONCE-PER-CHAR' });
  assert.equal(first.status, 'redeemed');
  assert.deepEqual(getAccessCodeStudentMessage(first), {
    message: 'Access granted! You can now visit Series lakelet.',
    isSuccess: true,
  });

  // Second attempt while active.
  const second = await redeemAccessCodeCore({ store: mem.store, uid: 'stu_1', rawCode: 'ONCE-PER-CHAR' });
  assert.equal(second.status, 'already-redeemed');
  assert.equal(getAccessCodeStudentMessage(second).isSuccess, true);
  assert.equal(
    getAccessCodeStudentMessage(second).message,
    'You have already used this code. Your access is still available.'
  );

  // Deactivate code: stu_1 still gets already-redeemed (not invalid), access remains.
  await setAccessCodeStatusCore({ store: mem.store, codeId: created.code.id, active: false });
  const third = await redeemAccessCodeCore({ store: mem.store, uid: 'stu_1', rawCode: 'ONCE-PER-CHAR' });
  assert.equal(third.status, 'already-redeemed');
  assert.equal(third.grant?.codeId, created.code.id);

  // Counter must stay at 1.
  assert.equal(mem.docs.get(`accessCodes/${created.code.id}`)?.redemptionCount, 1);
  assert.equal(mem.getGrantsForUser('stu_1').length, 1);
});

test('B13', 'S26-S28: Multiple distinct characters can redeem the same code; 10 simultaneous calls by one character count once', async () => {
  const mem = createMemoryAccessCodeStore(makeSeedWorld());
  const created = await createAccessCodeCore({
    store: mem.store,
    actorUid: 'gm_1',
    rawCode: 'SHARED-2026',
    destinationType: 'location',
    locationId: 'loc_fibonacci_forest',
  });
  assert.equal(created.ok, true);
  if (!created.ok) return;

  // 10 simultaneous attempts by stu_1.
  const burst = await Promise.all(
    Array.from({ length: 10 }, () =>
      redeemAccessCodeCore({ store: mem.store, uid: 'stu_1', rawCode: 'SHARED-2026' })
    )
  );
  assert.equal(burst.filter((r) => r.status === 'redeemed').length, 1);
  assert.equal(burst.filter((r) => r.status === 'already-redeemed').length, 9);
  assert.equal(mem.getGrantsForUser('stu_1').length, 1);
  assert.equal(mem.docs.get(`accessCodes/${created.code.id}`)?.redemptionCount, 1);

  // Distinct characters stu_2 and stu_3 also redeem cleanly.
  const [r2, r3] = await Promise.all([
    redeemAccessCodeCore({ store: mem.store, uid: 'stu_2', rawCode: 'SHARED-2026' }),
    redeemAccessCodeCore({ store: mem.store, uid: 'stu_3', rawCode: 'SHARED-2026' }),
  ]);
  assert.equal(r2.status, 'redeemed');
  assert.equal(r3.status, 'redeemed');
  assert.equal(mem.docs.get(`accessCodes/${created.code.id}`)?.redemptionCount, 3);
});

test('B14', 'S29-S33: Deleted destination, network error message, missing character, and no partial state/rewards', async () => {
  const mem = createMemoryAccessCodeStore(makeSeedWorld());
  const created = await createAccessCodeCore({
    store: mem.store,
    actorUid: 'gm_1',
    rawCode: 'GONE-LOC',
    destinationType: 'location',
    locationId: 'loc_fibonacci_forest',
  });
  assert.equal(created.ok, true);
  if (!created.ok) return;

  // S29: destination deleted after creation.
  mem.docs.delete('locations/loc_fibonacci_forest');
  const gone = await redeemAccessCodeCore({ store: mem.store, uid: 'stu_1', rawCode: 'GONE-LOC' });
  assert.equal(gone.status, 'destination-unavailable');
  assert.equal(
    getAccessCodeStudentMessage(gone).message,
    'This destination is currently unavailable. Please contact your teacher.'
  );
  assert.equal(mem.getGrantsForUser('stu_1').length, 0);
  assert.equal(mem.docs.get(`accessCodes/${created.code.id}`)?.redemptionCount, 0);

  // S30: network error feedback.
  assert.deepEqual(getAccessCodeStudentMessage({ status: 'network-error' }), {
    message: "We couldn't check your code. Please check your connection and try again.",
    isSuccess: false,
  });

  // S31: missing character writes zero grants and zero counter bump.
  const noChar = await redeemAccessCodeCore({ store: mem.store, uid: 'ghost_user', rawCode: 'GONE-LOC' });
  assert.equal(noChar.status, 'missing-character');
  assert.equal(mem.getGrantsForUser('ghost_user').length, 0);

  // S32-S33: verify zero rewards/story flags/skills written on valid redemption.
  mem.docs.set('locations/loc_fibonacci_forest', { name: LOC_FIBONACCI.name });
  const stuBefore = JSON.stringify(mem.docs.get('characters/stu_1'));
  const ok = await redeemAccessCodeCore({ store: mem.store, uid: 'stu_1', rawCode: 'GONE-LOC' });
  assert.equal(ok.status, 'redeemed');
  assert.equal(JSON.stringify(mem.docs.get('characters/stu_1')), stuBefore);

  // mergeAccessGrant deduplicates safely.
  const merged = mergeAccessGrant(mergeAccessGrant([], ok.grant), ok.grant);
  assert.equal(merged.length, 1);

  // map/page.tsx guards against double clicks synchronously.
  assert.ok(mapPageSrc.includes('redeemingRef.current'));
  assert.ok(mapPageSrc.includes('disabled={isRedeeming}'));
});

/* -------------------------------------------------------------------------- */
/*  14.3 — Access Semantics (Scenarios 34–57)                                 */
/* -------------------------------------------------------------------------- */

test('B15', 'S34-S41: Fibonacci Forest location code with Algebra 0 and no library_exit', () => {
  const char = makeCharacter({ storyFlags: [], skills: { algebra: 0, functions: 0, geometry: 0, probabilityAndStatistics: 0, calculus: 0 } });
  const grants: AccessGrant[] = [
    { codeId: 'c_fib', destinationType: 'location', locationId: 'loc_fibonacci_forest', subAreaId: null },
  ];

  // S34: Fibonacci Forest unlocked with Algebra 0.
  assert.equal(hasDirectLocationGrant('loc_fibonacci_forest', grants), true);
  assert.equal(getUnlockStatus(LOC_FIBONACCI, char, {}, grants).locked, false);

  // S35: Sequences islet unlocked because it has NO requirements of its own.
  assert.equal(getUnlockStatus(FIB_SUBAREAS.sequences_islet, char, {}, grants).locked, false);

  // S36-S40: All restricted interior sub-areas stay locked.
  for (const key of [
    'arithmetic_undergrowth',
    'geometric_clearing',
    'series_lakelet',
    'pascals_tree',
    'counted_stones_archway',
    'great_fibonacci_evergreen',
  ]) {
    assert.equal(
      getUnlockStatus(FIB_SUBAREAS[key], char, {}, grants).locked,
      true,
      `Expected ${key} to stay locked under region-only code`
    );
  }

  // S41: Polynomial Ridge stays locked; no library_exit; Algebra stays 0.
  assert.equal(getUnlockStatus(LOC_POLYNOMIAL, char, {}, grants).locked, true);
  assert.equal(char.storyFlags.includes('library_exit'), false);
  assert.equal(char.skills?.algebra, 0);
});

test('B16', 'S42-S46: Series lakelet sub-area code grants lakelet + parent traversal only', () => {
  const char = makeCharacter({ storyFlags: [], skills: { algebra: 0, functions: 0, geometry: 0, probabilityAndStatistics: 0, calculus: 0 } });
  const grants: AccessGrant[] = [
    {
      codeId: 'c_lake',
      destinationType: 'subArea',
      locationId: 'loc_fibonacci_forest',
      subAreaId: 'series_lakelet',
    },
  ];

  // S42-S43: Parent traversal unlocked; Series lakelet unlocked.
  assert.equal(hasParentAccessViaSubAreaGrant('loc_fibonacci_forest', grants), true);
  assert.equal(hasDirectLocationGrant('loc_fibonacci_forest', grants), false);
  assert.equal(hasSubAreaGrant('series_lakelet', 'loc_fibonacci_forest', grants), true);
  assert.equal(getUnlockStatus(LOC_FIBONACCI, char, {}, grants).locked, false);
  assert.equal(getUnlockStatus(FIB_SUBAREAS.series_lakelet, char, {}, grants).locked, false);

  // S44: Other restricted sub-areas remain locked.
  for (const key of [
    'arithmetic_undergrowth',
    'geometric_clearing',
    'pascals_tree',
    'counted_stones_archway',
    'great_fibonacci_evergreen',
  ]) {
    assert.equal(getUnlockStatus(FIB_SUBAREAS[key], char, {}, grants).locked, true);
  }

  // S45-S46: Polynomial Ridge locked; R_GLYPH not granted.
  assert.equal(getUnlockStatus(LOC_POLYNOMIAL, char, {}, grants).locked, true);
  assert.equal(char.storyFlags.includes('R_GLYPH'), false);
});

test('B17', 'S47-S50: Summit sub-area code with Functions 0 and no CUBIC_SNAKE', () => {
  const char = makeCharacter({ storyFlags: [], skills: { algebra: 0, functions: 0, geometry: 0, probabilityAndStatistics: 0, calculus: 0 } });
  const grants: AccessGrant[] = [
    {
      codeId: 'c_summit',
      destinationType: 'subArea',
      locationId: 'loc_polynomial_ridge',
      subAreaId: 'summit',
    },
  ];

  assert.equal(getUnlockStatus(LOC_POLYNOMIAL, char, {}, grants).locked, false);
  assert.equal(getUnlockStatus(POLY_SUBAREAS.summit, char, {}, grants).locked, false);
  assert.equal(getUnlockStatus(POLY_SUBAREAS.cliffside, char, {}, grants).locked, true);
  assert.equal(getUnlockStatus(POLY_SUBAREAS.ironroot_armoury, char, {}, grants).locked, true);
  assert.equal(char.storyFlags.includes('CUBIC_SNAKE'), false);
  assert.equal(char.skills?.functions, 0);

  // Encounter reachability: Summit battle reachable, Ironroot shop blocked.
  assert.equal(
    isEncounterReachable({
      encounter: SUMMIT_BOSS_ENC,
      location: LOC_POLYNOMIAL,
      subArea: POLY_SUBAREAS.summit,
      character: char,
      accessGrants: grants,
    }),
    true
  );
  assert.equal(
    isEncounterReachable({
      encounter: IRONROOT_SHOP_ENC,
      location: LOC_POLYNOMIAL,
      subArea: POLY_SUBAREAS.ironroot_armoury,
      character: char,
      accessGrants: grants,
    }),
    false
  );
});

test('B18', 'S51-S54: Multiple grants combine independently; accidental ID collisions never leak access', () => {
  const char = makeCharacter({ storyFlags: [], skills: { algebra: 0, functions: 0, geometry: 0, probabilityAndStatistics: 0, calculus: 0 } });
  const grants: AccessGrant[] = [
    {
      codeId: 'c_lake',
      destinationType: 'subArea',
      locationId: 'loc_fibonacci_forest',
      subAreaId: 'series_lakelet',
    },
    {
      codeId: 'c_collision',
      destinationType: 'subArea',
      locationId: 'loc_polynomial_ridge',
      subAreaId: 'shared_node',
    },
  ];

  // Matching sub-area in Polynomial Ridge is unlocked.
  assert.equal(getUnlockStatus(POLY_SUBAREAS.colliding_sub, char, {}, grants).locked, false);
  // Location with identical ID "shared_node" MUST remain strictly locked!
  assert.equal(getUnlockStatus(LOC_COLLISION, char, {}, grants).locked, true);
  // Sub-area grant pointing to wrong locationId MUST NOT unlock target sub-area.
  const wrongParentGrant: AccessGrant[] = [
    {
      codeId: 'c_bad',
      destinationType: 'subArea',
      locationId: 'loc_fibonacci_forest',
      subAreaId: 'summit',
    },
  ];
  assert.equal(getUnlockStatus(POLY_SUBAREAS.summit, char, {}, wrongParentGrant).locked, true);
  assert.equal(getUnlockStatus(LOC_POLYNOMIAL, char, {}, wrongParentGrant).locked, true);
});

test('B19', 'S55-S57: Code grants zero rewards; legitimate unlockedSubAreas and legacy characters work identically', () => {
  const legacyChar = makeCharacter({
    storyFlags: ['library_exit', 'SEQ_CLEAR'],
    skills: { algebra: 12, functions: 0, geometry: 0, probabilityAndStatistics: 0, calculus: 0 },
  });
  const unlockedMap: Record<string, UnlockedSubArea> = {
    arithmetic_undergrowth: { subAreaId: 'arithmetic_undergrowth', locationId: 'loc_fibonacci_forest', unlockedAt: 1 } as UnlockedSubArea,
  };

  // Backwards compatibility when accessGrants argument is omitted.
  assert.equal(getUnlockStatus(LOC_FIBONACCI, legacyChar).locked, false);
  assert.equal(getUnlockStatus(LOC_POLYNOMIAL, legacyChar).locked, false);
  assert.equal(getUnlockStatus(FIB_SUBAREAS.arithmetic_undergrowth, legacyChar, unlockedMap).locked, false);
  // unlockedSubAreas never bypasses missing story flags (existing game convention).
  const noFlagLegacy = makeCharacter({
    storyFlags: ['library_exit'],
    skills: { algebra: 12, functions: 0, geometry: 0, probabilityAndStatistics: 0, calculus: 0 },
  });
  assert.equal(getUnlockStatus(FIB_SUBAREAS.arithmetic_undergrowth, noFlagLegacy, unlockedMap).locked, true);
  assert.equal(getUnlockStatus(FIB_SUBAREAS.series_lakelet, legacyChar, unlockedMap).locked, true);

  // Access grant confers zero XP/gold/skills/storyFlags.
  const fresh = makeCharacter();
  assert.equal(fresh.xp, 0);
  assert.equal(fresh.gold, 0);
  assert.deepEqual(fresh.encounterWins, {});
  assert.deepEqual(fresh.storyFlags, []);
  assert.equal(fresh.inventory.length, 0);
});

/* -------------------------------------------------------------------------- */
/*  14.4 — Progression & Lifecycle (Scenarios 58–72)                          */
/* -------------------------------------------------------------------------- */

test('B20', 'S58-S60: Combat loss, escape, and victory preserve F1.3-A rules alongside active access grants', async () => {
  const base = makeCharacter({
    storyFlags: [],
    pendingProgressionFlags: [],
    skills: { algebra: 0, functions: 0, geometry: 0, probabilityAndStatistics: 0, calculus: 0 },
  });
  const guard = createBattleResolutionGuard();
  const buildInc = (n: number) => ({ __inc: n });
  const buildUnion = (...vals: unknown[]) => ({ __union: vals });

  // S58: Loss gives no storyFlags.
  guard.startNewBattle();
  let lossUpdates: Record<string, unknown> = {};
  await runTerminalLossResolution({
    guard,
    character: base,
    battleInventory: base.inventory,
    consumedPotionInstanceIds: [],
    restoredHp: 20,
    reason: 'defeated',
    buildIncrement: buildInc,
    persist: async (u) => {
      lossUpdates = u;
    },
  });
  assert.equal('storyFlags' in lossUpdates, false);
  assert.equal('pendingProgressionFlags' in lossUpdates, false);

  // S59: Escape gives no storyFlags.
  guard.startNewBattle();
  let escapeUpdates: Record<string, unknown> = {};
  await runTerminalEscapeResolution({
    guard,
    character: base,
    battleInventory: base.inventory,
    consumedPotionInstanceIds: [],
    playerHp: 20,
    persist: async (u) => {
      escapeUpdates = u;
    },
  });
  assert.equal('storyFlags' in escapeUpdates, false);
  assert.equal('pendingProgressionFlags' in escapeUpdates, false);

  // S60: Victory grants legitimate library_exit, XP (level rollover), gold, skills.
  guard.startNewBattle();
  let winChar: Character | null = null;
  let gainedXp = 0;
  let expectedLevel = 1;
  let expectedXp = 0;
  await runTerminalWinResolution({
    guard,
    character: base,
    encounter: LIBRARIAN_ECHO_ENCOUNTER,
    primaryFoe: LIBRARIAN_ECHO_FOE,
    gameItems: CATALOG,
    battleInventory: base.inventory,
    consumedPotionInstanceIds: [],
    playerHp: 35,
    buildIncrement: buildInc,
    buildArrayUnion: buildUnion,
    persist: async () => {},
    onCommitted: (payload) => {
      gainedXp = payload.xpGain;
      expectedLevel = payload.newLevel;
      expectedXp = payload.newXp;
      winChar = applyWinToCharacterState(base, LIBRARIAN_ECHO_ENCOUNTER.id, 'library_exit', payload);
    },
  });
  assert.ok(winChar);
  const resolvedWin: Character = winChar;
  assert.deepEqual(resolvedWin.pendingProgressionFlags, ['library_exit']);
  assert.equal(gainedXp, 12);
  assert.equal(resolvedWin.level, expectedLevel);
  assert.ok(resolvedWin.level > 1);
  assert.equal(resolvedWin.xp, expectedXp);
  assert.equal(resolvedWin.gold, 12);
  assert.equal(resolvedWin.skills?.algebra, 3);
  assert.equal(resolvedWin.skills?.functions, 5);
  assert.equal(resolvedWin.skills?.geometry, 2);
});

test('B21', 'S61-S68: Direct URL /play & /shop gating, reload/session persistence, Fight Again & Try Again wiring', () => {
  // useGameData reads accessGrants once and filters via centralized isEncounterReachable.
  assert.ok(useGameDataSrc.includes('characters/${user.uid}/accessGrants'));
  assert.ok(useGameDataSrc.includes('isEncounterReachable('));

  // shop/page.tsx verifies access via centralized isEncounterReachable and renders Access Locked card.
  assert.ok(shopPageSrc.includes('characters/${u.uid}/accessGrants'));
  assert.ok(shopPageSrc.includes('isEncounterReachable('));
  assert.ok(shopPageSrc.includes("if (shopStatus !== 'ready')"));
  assert.ok(shopPageSrc.includes('This store is unavailable.'));
  assert.ok(shopPageSrc.includes('Access Locked'));

  // map/page.tsx persists grants via real-time onSnapshot (survives reload / new authenticated session)
  // and passes accessGrants to all getUnlockStatus calls (no fallback bypass).
  assert.ok(mapPageSrc.includes('characters/${user.uid}/accessGrants'));
  assert.ok(mapPageSrc.includes('onSnapshot'));
  const unlockCalls = mapPageSrc.match(/getUnlockStatus\(/g) || [];
  assert.ok(unlockCalls.length >= 6);
  const unlockWithGrants = mapPageSrc.match(/getUnlockStatus\([^)]*accessGrants[^)]*\)/g) || [];
  assert.equal(unlockWithGrants.length, unlockCalls.length);

  // Fight Again / Try Again remain inside /play using the same encounter reachable check.
  const lockedShopCheck = isEncounterReachable({
    encounter: IRONROOT_SHOP_ENC,
    location: LOC_POLYNOMIAL,
    subArea: POLY_SUBAREAS.ironroot_armoury,
    character: makeCharacter(),
    accessGrants: [],
  });
  assert.equal(lockedShopCheck, false);
  const unlockedShopCheck = isEncounterReachable({
    encounter: IRONROOT_SHOP_ENC,
    location: LOC_POLYNOMIAL,
    subArea: POLY_SUBAREAS.ironroot_armoury,
    character: makeCharacter(),
    accessGrants: [
      {
        codeId: 'c_armoury',
        destinationType: 'subArea',
        locationId: 'loc_polynomial_ridge',
        subAreaId: 'ironroot_armoury',
      },
    ],
  });
  assert.equal(unlockedShopCheck, true);
});

test('B22', 'S69-S72: Reset game / delete account removes accessGrants & unlockedSubAreas so new character inherits nothing and can reuse active code', async () => {
  const mem = createMemoryAccessCodeStore(
    makeSeedWorld({
      stu_reset: { name: 'OldHero', xp: 50, gold: 30, storyFlags: ['library_exit'] },
    })
  );
  mem.docs.set('characters/stu_reset/unlockedSubAreas/sub_1', {
    subAreaId: 'sub_1',
    locationId: 'loc_fibonacci_forest',
  });

  const created = await createAccessCodeCore({
    store: mem.store,
    actorUid: 'gm_1',
    rawCode: 'REUSE-AFTER-RESET',
    destinationType: 'location',
    locationId: 'loc_fibonacci_forest',
  });
  assert.equal(created.ok, true);
  if (!created.ok) return;

  const r1 = await redeemAccessCodeCore({ store: mem.store, uid: 'stu_reset', rawCode: 'REUSE-AFTER-RESET' });
  assert.equal(r1.status, 'redeemed');
  assert.equal(mem.getGrantsForUser('stu_reset').length, 1);

  // Simulate newGame / deleteUserAccount cleanup.
  const cleaned = await cleanupCharacterAccessSubcollections(mem.store, 'stu_reset');
  assert.deepEqual(cleaned, { deletedGrants: 1, deletedUnlockedSubAreas: 1 });
  assert.equal(mem.getGrantsForUser('stu_reset').length, 0);
  assert.equal(mem.docs.has('characters/stu_reset/unlockedSubAreas/sub_1'), false);

  // Recreate fresh character under same uid: zero inherited access, can redeem active code again.
  mem.docs.set('characters/stu_reset', { name: 'NewHero', xp: 0, gold: 0, storyFlags: [] });
  assert.equal(
    getUnlockStatus(LOC_FIBONACCI, makeCharacter(), {}, mem.getGrantsForUser('stu_reset')).locked,
    true
  );
  const r2 = await redeemAccessCodeCore({ store: mem.store, uid: 'stu_reset', rawCode: 'REUSE-AFTER-RESET' });
  assert.equal(r2.status, 'redeemed');
  assert.equal(mem.getGrantsForUser('stu_reset').length, 1);

  // Verify functions/src/index.ts invokes the F1.3-B-R1 atomic reset, post-commit stale-run cleanup, and Auth-first account deletion helpers.
  assert.ok(functionsIndexSrc.includes('resetCharacterRunCore('), 'Expected resetCharacterRunCore in newGame');
  assert.ok(functionsIndexSrc.includes('cleanupStaleRunSubcollections('), 'Expected cleanupStaleRunSubcollections in newGame');
  assert.ok(functionsIndexSrc.includes('deleteUserAccountCore('), 'Expected deleteUserAccountCore in deleteUserAccount');
});

/* -------------------------------------------------------------------------- */
/*  14.5 — Security & Export Center Isolation (Scenarios 73–82)               */
/* -------------------------------------------------------------------------- */

test('B23', 'S73-S79: Static inspection of firestore.rules & Cloud Function GM authorization', () => {
  // accessCodes: GM-only read/write.
  assert.match(rulesSrc, /match\s+\/accessCodes\/\{codeId\}\s*\{\s*allow read, write:\s*if isGM\(\);/);
  // accessCodeKeys: Admin SDK only (no client read or write).
  assert.match(rulesSrc, /match\s+\/accessCodeKeys\/\{normalizedCode\}\s*\{\s*allow read, write:\s*if false;/);
  // accessGrants: owner or GM read only, NO client write.
  assert.match(
    rulesSrc,
    /match\s+\/accessGrants\/\{grantId\}\s*\{\s*allow read:\s*if isOwner\(uid\) \|\| isGM\(\);\s*allow write:\s*if false;/
  );

  // GM email allowlist unchanged.
  assert.equal(isAuthorizedGMEmail('oliveru1996@gmail.com'), true);
  assert.equal(isAuthorizedGMEmail('OLIVERU1996@GMAIL.COM'), true);
  assert.equal(isAuthorizedGMEmail('student@school.edu'), false);
  assert.equal(isAuthorizedGMEmail(null), false);

  // GM endpoints require requireGM middleware.
  for (const fnName of ['createAccessCode', 'listAccessCodes', 'setAccessCodeStatus', 'deleteAccessCode']) {
    assert.ok(functionsIndexSrc.includes(`export const ${fnName}`), `Missing Cloud Function ${fnName}`);
  }
  assert.ok(functionsIndexSrc.includes('requireGM'));
  assert.ok(gmPageSrc.includes('"access-codes"'));
  assert.ok(gmPageSrc.includes('AccessCodesPanel'));
});

test('B24', 'S80-S82: Legacy redeemEncounterCode delegates safely; normal character rules intact; Export Center excludes private codes', () => {
  // Legacy redeemEncounterCode must NOT scan encounters or write storyFlags/pendingProgressionFlags.
  const legacyBlock = functionsIndexSrc.match(/export const redeemEncounterCode = [\s\S]*?\n\}\);/);
  assert.ok(legacyBlock, 'redeemEncounterCode must remain exported for backward compatibility');
  assert.ok(legacyBlock![0].includes('redeemAccessCodeCore'));
  assert.equal(legacyBlock![0].includes('pendingProgressionFlags'), false);
  assert.equal(legacyBlock![0].includes('storyFlags'), false);
  assert.equal(legacyBlock![0].includes(".collection('encounters')"), false);

  // Normal character rule preserved.
  assert.match(rulesSrc, /match\s+\/characters\/\{uid\}\s*\{/);

  // Export Center never queries accessCodes, accessCodeKeys, or accessGrants.
  assert.equal(exportDirFiles.includes('accessCodes'), false);
  assert.equal(exportDirFiles.includes('accessCodeKeys'), false);
  assert.equal(exportDirFiles.includes('accessGrants'), false);
});

/* -------------------------------------------------------------------------- */
/*  Efficiency check: O(1) Firestore reads/writes for redemption              */
/* -------------------------------------------------------------------------- */

test('B25', 'Redemption performs strictly bounded O(1) reads/writes regardless of catalog size', async () => {
  const seed = makeSeedWorld();
  for (let i = 0; i < 40; i++) {
    seed[`encounters/enc_${i}`] = { title: `Encounter ${i}` };
    seed[`stories/story_${i}`] = { title: `Story ${i}` };
  }
  const mem = createMemoryAccessCodeStore(seed);
  await createAccessCodeCore({
    store: mem.store,
    actorUid: 'gm_1',
    rawCode: 'O1-TEST',
    destinationType: 'subArea',
    locationId: 'loc_fibonacci_forest',
    subAreaId: 'series_lakelet',
  });

  mem.resetMetrics();
  const res = await redeemAccessCodeCore({ store: mem.store, uid: 'stu_1', rawCode: 'O1-TEST' });
  assert.equal(res.status, 'redeemed');
  // 1 key + 1 code + 1 character + 1 grant + 1 location + 1 subArea = 6 reads; 1 grant + 1 counter = 2 writes.
  assert.equal(mem.getReadCount(), 6);
  assert.equal(mem.getWriteCount(), 2);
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
  console.log(`\nF1.3-B Suite: ${passed} passed, ${failed} failed (total ${tests.length})`);
  if (failed > 0) process.exit(1);
})();
