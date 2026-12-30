import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  createSystemIconsManager,
  normalizeIconUrlValue,
  readSystemIconsCache,
  resolveEffectiveSystemIcons,
  resolveGlobalOnlyIcons,
  resolveSystemIcons,
  sanitizeIconRecord,
  SYSTEM_ICONS_CACHE_KEY,
  type IconSourcesMap,
  type IconStorageAdapter,
  type SystemIconsAuthUser,
  type SystemIconsManagerState,
  type SystemIconsSnapshot,
} from '../systemIcons';
import {
  buildPendingProgressionFlagTransactionUpdate,
  createProgressionCodeCache,
  redeemProgressionCodeCore,
} from '../progressionCodes';
import { validateAccessCodeInput } from '../accessCodes';
import { getUnlockStatus } from '../unlock';
import { applyFinalizedProgressionToCharacter, applyPendingFlagToCharacter } from '../progression';
import type { AccessGrant, Character, GameLocation } from '../../types/game';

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

const LEGACY_21_ICONS: Record<string, string> = {
  map: '/Assets/Icons/map.png',
  character: '/Assets/Icons/character.png',
  home: '/Assets/Icons/home.png',
  shop: '/Assets/Icons/shop.png',
  gold: '/Assets/Icons/gold.png',
  bounty: '/Assets/Icons/bounty.png',
  fight: '/Assets/Icons/fight.png',
  bareFight: '/Assets/Icons/bareFight.png',
  escape: '/Assets/Icons/escape.png',
  inventory: '/Assets/Icons/inventory.png',
  foeAttack: '/Assets/Icons/foeAttack.png',
  equippedGear: '/Assets/Icons/equippedGear.png',
  equippedMainHand: '/Assets/Icons/equippedMainHand.png',
  equippedOffHand: '/Assets/Icons/equippedOffHand.png',
  equippedArmor: '/Assets/Icons/equippedArmor.png',
  equippedHead: '/Assets/Icons/equippedHead.png',
  potion: '/Assets/Icons/potion.png',
  hp: '/Assets/Icons/hp.png',
  xp: '/Assets/Icons/xp.png',
  victory: '/Assets/Icons/victory.png',
  defeat: '/Assets/Icons/defeat.png',
};

assert.equal(Object.keys(LEGACY_21_ICONS).length, 21);

function makeMemoryStorage(initial?: Record<string, string>): IconStorageAdapter & { data: Map<string, string> } {
  const data = new Map<string, string>(Object.entries(initial || {}));
  return {
    data,
    getItem: (k) => (data.has(k) ? data.get(k)! : null),
    setItem: (k, v) => {
      data.set(k, v);
    },
  };
}

interface SubController {
  id: number;
  uid?: string;
  active: boolean;
  next: (snap: SystemIconsSnapshot) => void;
  error: (err?: unknown) => void;
}

interface MockEnv {
  primarySubs: SubController[];
  legacySubs: SubController[];
  characterSubs: SubController[];
  authSubs: Array<{ active: boolean; emit: (user: SystemIconsAuthUser | null) => void }>;
  writes: Array<{ target: string; op: string; payload: unknown }>;
  states: SystemIconsManagerState[];
  currentUser: SystemIconsAuthUser | null;
  storage: IconStorageAdapter & { data: Map<string, string> };
  writeHandlers: {
    primarySet: (mapping: Record<string, string>) => Promise<void>;
    legacySet: (mapping: Record<string, string>) => Promise<void>;
    characterSet: (uid: string, mapping: Record<string, string>) => Promise<void>;
    primaryDelete: (key: string) => Promise<void>;
    legacyDelete: (key: string) => Promise<void>;
    characterDelete: (uid: string, key: string) => Promise<void>;
  };
  manager: ReturnType<typeof createSystemIconsManager>;
  emitAuth: (user: SystemIconsAuthUser | null) => void;
  latestPrimary: () => SubController;
  latestLegacy: () => SubController;
  latestCharacter: () => SubController;
}

function createMockEnv(options?: { storage?: IconStorageAdapter & { data: Map<string, string> } }): MockEnv {
  let subSeq = 0;
  const storage = options?.storage ?? makeMemoryStorage();

  const env: MockEnv = {
    primarySubs: [],
    legacySubs: [],
    characterSubs: [],
    authSubs: [],
    writes: [],
    states: [],
    currentUser: null,
    storage,
    writeHandlers: {
      primarySet: async (mapping) => {
        env.writes.push({ target: 'primary', op: 'set', payload: mapping });
      },
      legacySet: async (mapping) => {
        env.writes.push({ target: 'legacy', op: 'set', payload: mapping });
      },
      characterSet: async (uid, mapping) => {
        env.writes.push({ target: `character:${uid}`, op: 'set', payload: mapping });
      },
      primaryDelete: async (key) => {
        env.writes.push({ target: 'primary', op: 'delete', payload: key });
      },
      legacyDelete: async (key) => {
        env.writes.push({ target: 'legacy', op: 'delete', payload: key });
      },
      characterDelete: async (uid, key) => {
        env.writes.push({ target: `character:${uid}`, op: 'delete', payload: key });
      },
    },
    manager: null as unknown as ReturnType<typeof createSystemIconsManager>,
    emitAuth: (user) => {
      env.currentUser = user;
      for (const s of [...env.authSubs]) {
        if (s.active) s.emit(user);
      }
    },
    latestPrimary: () => {
      assert.ok(env.primarySubs.length > 0, 'Expected primary subscription');
      return env.primarySubs[env.primarySubs.length - 1];
    },
    latestLegacy: () => {
      assert.ok(env.legacySubs.length > 0, 'Expected legacy subscription');
      return env.legacySubs[env.legacySubs.length - 1];
    },
    latestCharacter: () => {
      assert.ok(env.characterSubs.length > 0, 'Expected character subscription');
      return env.characterSubs[env.characterSubs.length - 1];
    },
  };

  env.manager = createSystemIconsManager({
    subscribePrimary: (onNext, onError) => {
      const sub: SubController = { id: ++subSeq, active: true, next: onNext, error: onError };
      env.primarySubs.push(sub);
      return () => {
        sub.active = false;
      };
    },
    subscribeLegacy: (onNext, onError) => {
      const sub: SubController = { id: ++subSeq, active: true, next: onNext, error: onError };
      env.legacySubs.push(sub);
      return () => {
        sub.active = false;
      };
    },
    subscribeCharacter: (uid, onNext, onError) => {
      const sub: SubController = { id: ++subSeq, uid, active: true, next: onNext, error: onError };
      env.characterSubs.push(sub);
      return () => {
        sub.active = false;
      };
    },
    subscribeAuth: (onChange) => {
      const sub = { active: true, emit: onChange };
      env.authSubs.push(sub);
      return () => {
        sub.active = false;
      };
    },
    getCurrentUser: () => env.currentUser,
    writePrimarySet: (m) => env.writeHandlers.primarySet(m),
    writeLegacySet: (m) => env.writeHandlers.legacySet(m),
    writeCharacterSet: (uid, m) => env.writeHandlers.characterSet(uid, m),
    writePrimaryDelete: (k) => env.writeHandlers.primaryDelete(k),
    writeLegacyDelete: (k) => env.writeHandlers.legacyDelete(k),
    writeCharacterDelete: (uid, k) => env.writeHandlers.characterDelete(uid, k),
    storage,
    onStateChange: (s) => {
      env.states.push(s);
    },
  });

  return env;
}

function makeSources(
  primary: Record<string, unknown> = {},
  legacy: Record<string, unknown> = {},
  character: Record<string, unknown> = {}
): IconSourcesMap {
  return {
    primary: { status: 'loaded', data: primary as Record<string, string> },
    legacy: { status: 'loaded', data: legacy as Record<string, string> },
    character: { status: 'loaded', data: character as Record<string, string> },
  };
}

/* -------------------------------------------------------------------------- */
/*  GROUP A — SOURCE RESOLUTION (A01–A12)                                     */
/* -------------------------------------------------------------------------- */

test('R5.3A-A01', 'Primary missing, legacy has 21 valid icons, ordinary player has no custom icons -> all 21 resolve', () => {
  const env = createMockEnv();
  env.manager.start();
  env.latestPrimary().next({ exists: false });
  env.emitAuth({ uid: 'student_1' });
  env.latestLegacy().next({ exists: true, data: LEGACY_21_ICONS });
  env.latestCharacter().next({ exists: true, data: { name: 'Ada', runId: 'run-1' } });

  const resolved = env.manager.getState().icons;
  assert.equal(Object.keys(resolved).length, 21);
  assert.deepEqual(resolved, LEGACY_21_ICONS);
  assert.equal(env.manager.getState().isLoading, false);
  env.manager.stop();
});

test('R5.3A-A02', 'Primary document exists but is empty -> all 21 legacy icons resolve', () => {
  const env = createMockEnv();
  env.manager.start();
  env.latestPrimary().next({ exists: true, data: {} });
  env.emitAuth({ uid: 'student_2' });
  env.latestLegacy().next({ exists: true, data: LEGACY_21_ICONS });
  env.latestCharacter().next({ exists: true, data: {} });

  assert.deepEqual(env.manager.getState().icons, LEGACY_21_ICONS);
  env.manager.stop();
});

test('R5.3A-A03', 'Primary contains partial configuration -> primary overrides its keys, legacy supplies the rest', () => {
  const resolved = resolveSystemIcons(
    makeSources(
      { gold: '/Assets/new-gold.png' },
      LEGACY_21_ICONS,
      {}
    )
  );
  assert.equal(Object.keys(resolved).length, 21);
  assert.equal(resolved.gold, '/Assets/new-gold.png');
  assert.equal(resolved.xp, LEGACY_21_ICONS.xp);
  assert.equal(resolved.shop, LEGACY_21_ICONS.shop);
});

test('R5.3A-A04', 'Primary and legacy contain conflicting values -> primary wins per key', () => {
  const resolved = resolveSystemIcons(
    makeSources(
      { gold: '/Assets/primary-gold.png', hp: '/Assets/primary-hp.png' },
      { gold: '/Assets/legacy-gold.png', hp: '/Assets/legacy-hp.png', xp: '/Assets/legacy-xp.png' }
    )
  );
  assert.equal(resolved.gold, '/Assets/primary-gold.png');
  assert.equal(resolved.hp, '/Assets/primary-hp.png');
  assert.equal(resolved.xp, '/Assets/legacy-xp.png');
});

test('R5.3A-A05', 'Primary value is blank or whitespace-only -> valid legacy value is NOT suppressed', () => {
  const resolved = resolveSystemIcons(
    makeSources(
      { gold: '', xp: '   \t\n  ' },
      { gold: '/Assets/legacy-gold.png', xp: '/Assets/legacy-xp.png' }
    )
  );
  assert.equal(resolved.gold, '/Assets/legacy-gold.png');
  assert.equal(resolved.xp, '/Assets/legacy-xp.png');
});

test('R5.3A-A06', 'Primary value is invalid (null, undefined, non-string) -> valid legacy value is NOT suppressed', () => {
  const resolved = resolveSystemIcons(
    makeSources(
      {
        gold: null,
        xp: undefined,
        hp: 42,
        shop: true,
        map: { url: '/bad.png' },
        home: ['/bad.png'],
      },
      {
        gold: '/Assets/legacy-gold.png',
        xp: '/Assets/legacy-xp.png',
        hp: '/Assets/legacy-hp.png',
        shop: '/Assets/legacy-shop.png',
        map: '/Assets/legacy-map.png',
        home: '/Assets/legacy-home.png',
      }
    )
  );
  assert.equal(resolved.gold, '/Assets/legacy-gold.png');
  assert.equal(resolved.xp, '/Assets/legacy-xp.png');
  assert.equal(resolved.hp, '/Assets/legacy-hp.png');
  assert.equal(resolved.shop, '/Assets/legacy-shop.png');
  assert.equal(resolved.map, '/Assets/legacy-map.png');
  assert.equal(resolved.home, '/Assets/legacy-home.png');
});

test('R5.3A-A07', 'Legacy document missing -> primary and character fallback resolve', () => {
  const env = createMockEnv();
  env.manager.start();
  env.latestPrimary().next({ exists: true, data: { gold: '/Assets/primary-gold.png' } });
  env.emitAuth({ uid: 'u1' });
  env.latestLegacy().next({ exists: false });
  env.latestCharacter().next({ exists: true, data: { customSystemIcons: { shop: '/Assets/personal-shop.png' } } });

  assert.deepEqual(env.manager.getState().icons, {
    gold: '/Assets/primary-gold.png',
    shop: '/Assets/personal-shop.png',
  });
  env.manager.stop();
});

test('R5.3A-A08', 'Both global documents missing -> character fallback resolves', () => {
  const env = createMockEnv();
  env.manager.start();
  env.latestPrimary().next({ exists: false });
  env.emitAuth({ uid: 'u1' });
  env.latestLegacy().next({ exists: false });
  env.latestCharacter().next({ exists: true, data: { customSystemIcons: { character: '/Assets/char.png' } } });

  assert.deepEqual(env.manager.getState().icons, { character: '/Assets/char.png' });
  env.manager.stop();
});

test('R5.3A-A09', 'Character fallback supplies globally missing keys without replacing global keys', () => {
  const resolved = resolveSystemIcons(
    makeSources(
      { gold: '/Assets/new-gold.png' },
      { xp: '/Assets/xp.png', shop: '/Assets/shop.png' },
      { gold: '/Assets/personal-gold.png', character: '/Assets/character.png' }
    )
  );
  assert.deepEqual(resolved, {
    gold: '/Assets/new-gold.png',
    xp: '/Assets/xp.png',
    shop: '/Assets/shop.png',
    character: '/Assets/character.png',
  });
});

test('R5.3A-A10', 'All three sources contain same key -> primary > legacy > character', () => {
  assert.equal(
    resolveSystemIcons(
      makeSources(
        { gold: '/p.png' },
        { gold: '/l.png' },
        { gold: '/c.png' }
      )
    ).gold,
    '/p.png'
  );
  assert.equal(
    resolveSystemIcons(
      makeSources(
        { gold: '   ' },
        { gold: '/l.png' },
        { gold: '/c.png' }
      )
    ).gold,
    '/l.png'
  );
  assert.equal(
    resolveSystemIcons(
      makeSources(
        { gold: null },
        { gold: '' },
        { gold: '/c.png' }
      )
    ).gold,
    '/c.png'
  );
});

test('R5.3A-A11', 'All sources missing -> map omits keys so default emojis are preserved', () => {
  const resolved = resolveSystemIcons({
    primary: { status: 'missing', data: {} },
    legacy: { status: 'missing', data: {} },
    character: { status: 'missing', data: {} },
  });
  assert.deepEqual(resolved, {});
});

test('R5.3A-A12', 'Existing valid URL formats are preserved verbatim (case, encoded chars, query strings, data URLs)', () => {
  const samples = {
    a: '/Assets/Location%20Specific/Gold_Icon.PNG',
    b: 'https://firebasestorage.googleapis.com/v0/b/proj/o/icons%2Fgold.png?alt=media&token=AbC-123_XYZ',
    c: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    d: '/Assets/Icons/special (1)+[v2].webp?v=2026',
  };
  const sanitized = sanitizeIconRecord(samples);
  assert.deepEqual(sanitized, samples);
  for (const val of Object.values(samples)) {
    assert.equal(normalizeIconUrlValue(val), val);
  }
});

/* -------------------------------------------------------------------------- */
/*  GROUP B — ASYNCHRONOUS BEHAVIOR (B01–B10)                                 */
/* -------------------------------------------------------------------------- */

test('R5.3A-B01', 'Primary snapshot arrives first, then legacy, then character', () => {
  const env = createMockEnv();
  env.manager.start();
  env.emitAuth({ uid: 'u1' });
  env.latestPrimary().next({ exists: true, data: { gold: '/p-gold.png' } });
  env.latestLegacy().next({ exists: true, data: { gold: '/l-gold.png', xp: '/l-xp.png' } });
  env.latestCharacter().next({ exists: true, data: { customSystemIcons: { gold: '/c-gold.png', shop: '/c-shop.png' } } });

  assert.deepEqual(env.manager.getState().icons, {
    gold: '/p-gold.png',
    xp: '/l-xp.png',
    shop: '/c-shop.png',
  });
  env.manager.stop();
});

test('R5.3A-B02', 'Legacy snapshot arrives first, then primary, then character', () => {
  const env = createMockEnv();
  env.manager.start();
  env.emitAuth({ uid: 'u1' });
  env.latestLegacy().next({ exists: true, data: { gold: '/l-gold.png', xp: '/l-xp.png' } });
  assert.equal(env.manager.getState().icons.gold, '/l-gold.png');
  env.latestPrimary().next({ exists: true, data: { gold: '/p-gold.png' } });
  assert.equal(env.manager.getState().icons.gold, '/p-gold.png');
  env.latestCharacter().next({ exists: true, data: { customSystemIcons: { gold: '/c-gold.png', shop: '/c-shop.png' } } });
  assert.deepEqual(env.manager.getState().icons, {
    gold: '/p-gold.png',
    xp: '/l-xp.png',
    shop: '/c-shop.png',
  });
  env.manager.stop();
});

test('R5.3A-B03', 'Character snapshot arrives first, then legacy, then primary', () => {
  const env = createMockEnv();
  env.manager.start();
  env.emitAuth({ uid: 'u1' });
  env.latestCharacter().next({ exists: true, data: { customSystemIcons: { gold: '/c-gold.png', shop: '/c-shop.png' } } });
  assert.equal(env.manager.getState().icons.gold, '/c-gold.png');
  env.latestLegacy().next({ exists: true, data: { gold: '/l-gold.png', xp: '/l-xp.png' } });
  assert.equal(env.manager.getState().icons.gold, '/l-gold.png');
  env.latestPrimary().next({ exists: true, data: { gold: '/p-gold.png' } });
  assert.deepEqual(env.manager.getState().icons, {
    gold: '/p-gold.png',
    xp: '/l-xp.png',
    shop: '/c-shop.png',
  });
  env.manager.stop();
});

test('R5.3A-B04', 'Primary snapshot arrives late with no document -> all 21 legacy icons remain intact', () => {
  const env = createMockEnv();
  env.manager.start();
  env.emitAuth({ uid: 'student_1' });
  env.latestLegacy().next({ exists: true, data: LEGACY_21_ICONS });
  env.latestCharacter().next({ exists: false });
  assert.equal(Object.keys(env.manager.getState().icons).length, 21);

  env.latestPrimary().next({ exists: false });
  assert.deepEqual(env.manager.getState().icons, LEGACY_21_ICONS);
  env.manager.stop();
});

test('R5.3A-B05', 'Legacy snapshot arrives after character data -> legacy overrides personal fallback', () => {
  const env = createMockEnv();
  env.manager.start();
  env.latestPrimary().next({ exists: false });
  env.emitAuth({ uid: 'u1' });
  env.latestCharacter().next({ exists: true, data: { customSystemIcons: { gold: '/c-gold.png', map: '/c-map.png' } } });
  assert.equal(env.manager.getState().icons.gold, '/c-gold.png');

  env.latestLegacy().next({ exists: true, data: { gold: '/l-gold.png' } });
  assert.equal(env.manager.getState().icons.gold, '/l-gold.png');
  assert.equal(env.manager.getState().icons.map, '/c-map.png');
  env.manager.stop();
});

test('R5.3A-B06', 'Primary listener permission failure does not block legacy 21 icons', () => {
  const env = createMockEnv();
  env.manager.start();
  env.emitAuth({ uid: 'student_1' });
  env.latestPrimary().error(new Error('permission-denied'));
  env.latestLegacy().next({ exists: true, data: LEGACY_21_ICONS });
  env.latestCharacter().next({ exists: false });

  assert.deepEqual(env.manager.getState().icons, LEGACY_21_ICONS);
  assert.equal(env.manager.getState().isLoading, false);
  env.manager.stop();
});

test('R5.3A-B07', 'Legacy listener permission failure does not block primary or character', () => {
  const env = createMockEnv();
  env.manager.start();
  env.emitAuth({ uid: 'student_1' });
  env.latestPrimary().next({ exists: true, data: { gold: '/p-gold.png' } });
  env.latestLegacy().error(new Error('permission-denied'));
  env.latestCharacter().next({ exists: true, data: { customSystemIcons: { shop: '/c-shop.png' } } });

  assert.deepEqual(env.manager.getState().icons, { gold: '/p-gold.png', shop: '/c-shop.png' });
  env.manager.stop();
});

test('R5.3A-B08', 'Character listener failure does not block primary or legacy', () => {
  const env = createMockEnv();
  env.manager.start();
  env.emitAuth({ uid: 'student_1' });
  env.latestPrimary().next({ exists: false });
  env.latestLegacy().next({ exists: true, data: LEGACY_21_ICONS });
  env.latestCharacter().error(new Error('permission-denied'));

  assert.deepEqual(env.manager.getState().icons, LEGACY_21_ICONS);
  env.manager.stop();
});

test('R5.3A-B09', 'Source becoming empty after holding valid values drops its overrides cleanly', () => {
  const env = createMockEnv();
  env.manager.start();
  env.emitAuth({ uid: 'u1' });
  env.latestPrimary().next({ exists: true, data: { gold: '/p-gold.png', timer: '/p-timer.png' } });
  env.latestLegacy().next({ exists: true, data: { gold: '/l-gold.png' } });
  env.latestCharacter().next({ exists: false });
  assert.equal(env.manager.getState().icons.gold, '/p-gold.png');
  assert.equal(env.manager.getState().icons.timer, '/p-timer.png');

  env.latestPrimary().next({ exists: true, data: {} });
  assert.deepEqual(env.manager.getState().icons, { gold: '/l-gold.png' });

  env.latestLegacy().next({ exists: false });
  assert.deepEqual(env.manager.getState().icons, {});
  env.manager.stop();
});

test('R5.3A-B10', 'All 6 snapshot arrival permutations yield the exact same final effective configuration', () => {
  const orders: Array<Array<'primary' | 'legacy' | 'character'>> = [
    ['primary', 'legacy', 'character'],
    ['primary', 'character', 'legacy'],
    ['legacy', 'primary', 'character'],
    ['legacy', 'character', 'primary'],
    ['character', 'primary', 'legacy'],
    ['character', 'legacy', 'primary'],
  ];

  const expected = {
    gold: '/p-gold.png',
    xp: '/l-xp.png',
    shop: '/c-shop.png',
  };

  for (const order of orders) {
    const env = createMockEnv();
    env.manager.start();
    env.emitAuth({ uid: 'u1' });
    for (const src of order) {
      if (src === 'primary') env.latestPrimary().next({ exists: true, data: { gold: '/p-gold.png' } });
      if (src === 'legacy') env.latestLegacy().next({ exists: true, data: { gold: '/l-gold.png', xp: '/l-xp.png' } });
      if (src === 'character') env.latestCharacter().next({ exists: true, data: { customSystemIcons: { gold: '/c-gold.png', xp: '/c-xp.png', shop: '/c-shop.png' } } });
    }
    assert.deepEqual(env.manager.getState().icons, expected, `Order failed: ${order.join('>')}`);
    env.manager.stop();
  }
});

/* -------------------------------------------------------------------------- */
/*  GROUP C — AUTHENTICATION (C01–C12)                                        */
/* -------------------------------------------------------------------------- */

test('R5.3A-C01', 'Opened while logged out subscribes primary only; no legacy or character subscription', () => {
  const env = createMockEnv();
  env.manager.start();
  env.emitAuth(null);
  env.latestPrimary().next({ exists: false });

  assert.equal(env.primarySubs.length, 1);
  assert.equal(env.legacySubs.length, 0);
  assert.equal(env.characterSubs.length, 0);
  assert.equal(env.manager.getState().isLoading, false);
  env.manager.stop();
});

test('R5.3A-C02', 'Delayed auth restoration starts legacy even after primary already returned missing', () => {
  const env = createMockEnv();
  env.manager.start();
  env.latestPrimary().next({ exists: false });
  assert.equal(env.legacySubs.length, 0);

  env.emitAuth({ uid: 'student_delayed' });
  assert.equal(env.legacySubs.length, 1);
  assert.equal(env.characterSubs.length, 1);

  env.latestLegacy().next({ exists: true, data: LEGACY_21_ICONS });
  env.latestCharacter().next({ exists: false });
  assert.deepEqual(env.manager.getState().icons, LEGACY_21_ICONS);
  env.manager.stop();
});

test('R5.3A-C03', 'GM switches to ordinary player -> GM personal icons disappear, shared legacy 21 icons load', () => {
  const env = createMockEnv();
  env.manager.start();
  env.latestPrimary().next({ exists: false });

  env.emitAuth({ uid: 'gm_uid' });
  env.latestLegacy().next({ exists: true, data: LEGACY_21_ICONS });
  env.latestCharacter().next({ exists: true, data: { customSystemIcons: { hint: '/gm-only-hint.png' } } });
  assert.equal(env.manager.getState().icons.hint, '/gm-only-hint.png');

  env.emitAuth({ uid: 'student_uid' });
  assert.equal(env.manager.getState().icons.hint, undefined);

  env.latestLegacy().next({ exists: true, data: LEGACY_21_ICONS });
  env.latestCharacter().next({ exists: true, data: { name: 'Student' } });
  assert.equal(env.manager.getState().icons.hint, undefined);
  assert.deepEqual(env.manager.getState().icons, LEGACY_21_ICONS);
  env.manager.stop();
});

test('R5.3A-C04', 'Ordinary player A switches to player B -> personal fallback never leaks', () => {
  const env = createMockEnv();
  env.manager.start();
  env.latestPrimary().next({ exists: false });

  env.emitAuth({ uid: 'player_a' });
  env.latestLegacy().next({ exists: false });
  env.latestCharacter().next({ exists: true, data: { customSystemIcons: { timer: '/a-timer.png' } } });
  assert.equal(env.manager.getState().icons.timer, '/a-timer.png');

  env.emitAuth({ uid: 'player_b' });
  assert.equal(env.manager.getState().icons.timer, undefined);

  env.latestLegacy().next({ exists: false });
  env.latestCharacter().next({ exists: true, data: {} });
  assert.equal(env.manager.getState().icons.timer, undefined);
  env.manager.stop();
});

test('R5.3A-C05', 'Logout while listeners active unsubscribes legacy & character and clears personal icons', () => {
  const env = createMockEnv();
  env.manager.start();
  env.latestPrimary().next({ exists: false });
  env.emitAuth({ uid: 'u1' });
  const legSub = env.latestLegacy();
  const charSub = env.latestCharacter();
  legSub.next({ exists: true, data: LEGACY_21_ICONS });
  charSub.next({ exists: true, data: { customSystemIcons: { hint: '/u1-hint.png' } } });

  env.emitAuth(null);
  assert.equal(legSub.active, false);
  assert.equal(charSub.active, false);
  assert.equal(env.manager.getState().icons.hint, undefined);
  assert.deepEqual(env.manager.getState().icons, {});
  env.manager.stop();
});

test('R5.3A-C06', 'Stale callback after logout is ignored', () => {
  const env = createMockEnv();
  env.manager.start();
  env.latestPrimary().next({ exists: false });
  env.emitAuth({ uid: 'u1' });
  const legSub = env.latestLegacy();
  const charSub = env.latestCharacter();

  env.emitAuth(null);
  legSub.next({ exists: true, data: LEGACY_21_ICONS });
  charSub.next({ exists: true, data: { customSystemIcons: { hint: '/stale.png' } } });

  assert.deepEqual(env.manager.getState().icons, {});
  env.manager.stop();
});

test('R5.3A-C07', 'Stale callback from previous account is ignored after account switch', () => {
  const env = createMockEnv();
  env.manager.start();
  env.latestPrimary().next({ exists: false });

  env.emitAuth({ uid: 'user_old' });
  const oldLegacy = env.latestLegacy();
  const oldChar = env.latestCharacter();

  env.emitAuth({ uid: 'user_new' });
  env.latestLegacy().next({ exists: true, data: { gold: '/new-gold.png' } });
  env.latestCharacter().next({ exists: true, data: { customSystemIcons: { hint: '/new-hint.png' } } });

  oldLegacy.next({ exists: true, data: { gold: '/old-gold.png' } });
  oldChar.next({ exists: true, data: { customSystemIcons: { hint: '/old-hint.png' } } });

  assert.deepEqual(env.manager.getState().icons, {
    gold: '/new-gold.png',
    hint: '/new-hint.png',
  });
  env.manager.stop();
});

test('R5.3A-C08', 'Character document initially missing does not prevent loading 21 global icons', () => {
  const env = createMockEnv();
  env.manager.start();
  env.latestPrimary().next({ exists: false });
  env.emitAuth({ uid: 'new_account' });
  env.latestLegacy().next({ exists: true, data: LEGACY_21_ICONS });
  env.latestCharacter().next({ exists: false });

  assert.deepEqual(env.manager.getState().icons, LEGACY_21_ICONS);
  env.manager.stop();
});

test('R5.3A-C09', 'Character created after login merges fallback cleanly without losing global icons', () => {
  const env = createMockEnv();
  env.manager.start();
  env.latestPrimary().next({ exists: false });
  env.emitAuth({ uid: 'new_account' });
  env.latestLegacy().next({ exists: true, data: LEGACY_21_ICONS });
  env.latestCharacter().next({ exists: false });
  assert.equal(Object.keys(env.manager.getState().icons).length, 21);

  env.latestCharacter().next({ exists: true, data: { name: 'Hero', customSystemIcons: { timer: '/custom-timer.png' } } });
  assert.equal(Object.keys(env.manager.getState().icons).length, 22);
  assert.equal(env.manager.getState().icons.timer, '/custom-timer.png');
  assert.equal(env.manager.getState().icons.gold, LEGACY_21_ICONS.gold);
  env.manager.stop();
});

test('R5.3A-C10', 'New Game character reset preserves all 21 global shared icons', () => {
  const env = createMockEnv();
  env.manager.start();
  env.latestPrimary().next({ exists: false });
  env.emitAuth({ uid: 'student_1' });
  env.latestLegacy().next({ exists: true, data: LEGACY_21_ICONS });
  env.latestCharacter().next({ exists: true, data: { runId: 'run-1', customSystemIcons: { hint: '/old-hint.png' } } });

  env.latestCharacter().next({ exists: true, data: { runId: 'run-2' } });
  assert.deepEqual(env.manager.getState().icons, LEGACY_21_ICONS);
  env.manager.stop();
});

test('R5.3A-C11', 'Legacy character without runId resolves all 21 global icons', () => {
  const env = createMockEnv();
  env.manager.start();
  env.latestPrimary().next({ exists: false });
  env.emitAuth({ uid: 'legacy_student' });
  env.latestLegacy().next({ exists: true, data: LEGACY_21_ICONS });
  env.latestCharacter().next({ exists: true, data: { name: 'Legacy Hero', level: 5 } });

  assert.deepEqual(env.manager.getState().icons, LEGACY_21_ICONS);
  env.manager.stop();
});

test('R5.3A-C12', 'Character with runId resolves all 21 global icons', () => {
  const env = createMockEnv();
  env.manager.start();
  env.latestPrimary().next({ exists: false });
  env.emitAuth({ uid: 'modern_student' });
  env.latestLegacy().next({ exists: true, data: LEGACY_21_ICONS });
  env.latestCharacter().next({ exists: true, data: { name: 'Modern Hero', runId: 'run-abc' } });

  assert.deepEqual(env.manager.getState().icons, LEGACY_21_ICONS);
  env.manager.stop();
});

/* -------------------------------------------------------------------------- */
/*  GROUP D — CACHE (D01–D07)                                                 */
/* -------------------------------------------------------------------------- */

test('R5.3A-D01', 'Empty localStorage starts cleanly with no errors', () => {
  const storage = makeMemoryStorage();
  const parsed = readSystemIconsCache(storage);
  assert.deepEqual(parsed, { v: 2, global: {}, byUid: {} });
});

test('R5.3A-D02', 'Malformed cached JSON is gracefully ignored', () => {
  const storage = makeMemoryStorage({ [SYSTEM_ICONS_CACHE_KEY]: '{not-valid-json' });
  assert.deepEqual(readSystemIconsCache(storage), { v: 2, global: {}, byUid: {} });

  const env = createMockEnv({ storage });
  env.manager.start();
  assert.deepEqual(env.manager.getState().icons, {});
  env.manager.stop();
});

test('R5.3A-D03', 'Unavailable localStorage is gracefully handled on read and write', () => {
  const brokenStorage: IconStorageAdapter = {
    getItem: () => {
      throw new Error('SecurityError');
    },
    setItem: () => {
      throw new Error('QuotaExceededError');
    },
  };
  const env = createMockEnv({
    storage: Object.assign(brokenStorage, { data: new Map<string, string>() }),
  });
  env.manager.start();
  env.latestPrimary().next({ exists: false });
  env.emitAuth({ uid: 'u1' });
  env.latestLegacy().next({ exists: true, data: LEGACY_21_ICONS });
  env.latestCharacter().next({ exists: false });

  assert.deepEqual(env.manager.getState().icons, LEGACY_21_ICONS);
  env.manager.stop();
});

test('R5.3A-D04', 'Cached icon is replaced by updated cloud icon', () => {
  const storage = makeMemoryStorage({
    [SYSTEM_ICONS_CACHE_KEY]: JSON.stringify({
      v: 2,
      global: { gold: '/Assets/old-gold.png' },
      byUid: {},
    }),
  });
  const env = createMockEnv({ storage });
  env.manager.start();
  assert.equal(env.manager.getState().icons.gold, '/Assets/old-gold.png');

  env.emitAuth({ uid: 'u1' });
  env.latestPrimary().next({ exists: false });
  env.latestLegacy().next({ exists: true, data: { gold: '/Assets/new-gold.png' } });
  env.latestCharacter().next({ exists: false });

  assert.equal(env.manager.getState().icons.gold, '/Assets/new-gold.png');
  assert.equal(readSystemIconsCache(storage).global.gold, '/Assets/new-gold.png');
  env.manager.stop();
});

test('R5.3A-D05', 'Deleted icon does not reappear from stale cache after cloud sources resolve', () => {
  const storage = makeMemoryStorage({
    [SYSTEM_ICONS_CACHE_KEY]: JSON.stringify({
      v: 2,
      global: { gold: '/Assets/gold.png', deletedKey: '/Assets/deleted.png' },
      byUid: {},
    }),
  });
  const env = createMockEnv({ storage });
  env.manager.start();
  env.emitAuth({ uid: 'u1' });
  env.latestPrimary().next({ exists: false });
  env.latestLegacy().next({ exists: true, data: { gold: '/Assets/gold.png' } });
  env.latestCharacter().next({ exists: false });

  assert.equal(env.manager.getState().icons.deletedKey, undefined);
  assert.equal(readSystemIconsCache(storage).global.deletedKey, undefined);
  env.manager.stop();
});

test('R5.3A-D06', 'Character-specific cached values never leak between accounts (and legacy flat v1 cache is dropped)', () => {
  const v2Storage = makeMemoryStorage({
    [SYSTEM_ICONS_CACHE_KEY]: JSON.stringify({
      v: 2,
      global: { gold: '/Assets/shared-gold.png' },
      byUid: { gm_uid: { hint: '/Assets/gm-private.png' } },
    }),
  });
  const env = createMockEnv({ storage: v2Storage });
  env.manager.start();
  env.emitAuth({ uid: 'student_uid' });
  assert.equal(env.manager.getState().icons.hint, undefined);
  assert.equal(env.manager.getState().icons.gold, '/Assets/shared-gold.png');
  env.manager.stop();

  const v1Storage = makeMemoryStorage({
    [SYSTEM_ICONS_CACHE_KEY]: JSON.stringify({ hint: '/Assets/unattributed-v1.png' }),
  });
  assert.deepEqual(readSystemIconsCache(v1Storage), { v: 2, global: {}, byUid: {} });
});

test('R5.3A-D07', 'Cached global legacy icons remain visible while legacy listener is still loading', () => {
  const storage = makeMemoryStorage({
    [SYSTEM_ICONS_CACHE_KEY]: JSON.stringify({
      v: 2,
      global: LEGACY_21_ICONS,
      byUid: {},
    }),
  });
  const env = createMockEnv({ storage });
  env.manager.start();
  env.emitAuth({ uid: 'student_1' });
  // Primary returns missing before legacy arrives
  env.latestPrimary().next({ exists: false });
  assert.deepEqual(env.manager.getState().icons, LEGACY_21_ICONS);
  // Once legacy resolves with all 21 icons, live values are kept
  env.latestLegacy().next({ exists: true, data: LEGACY_21_ICONS });
  assert.deepEqual(env.manager.getState().icons, LEGACY_21_ICONS);
  env.manager.stop();
});

/* -------------------------------------------------------------------------- */
/*  GROUP E — GM OPERATIONS AND SIDE EFFECTS (E01–E11)                        */
/* -------------------------------------------------------------------------- */

test('R5.3A-E01', 'Explicit updateIcon replaces value across targets and updates UI immediately', async () => {
  const env = createMockEnv();
  env.manager.start();
  env.emitAuth({ uid: 'gm' });
  env.latestPrimary().next({ exists: false });
  env.latestLegacy().next({ exists: true, data: { gold: '/old.png' } });
  env.latestCharacter().next({ exists: true, data: {} });

  const res = await env.manager.updateIcon('gold', '/new.png');
  assert.equal(res.success, true);
  assert.equal(res.permissionNotice, false);
  assert.equal(env.manager.getState().icons.gold, '/new.png');
  assert.equal(env.writes.length, 3);
  assert.equal(readSystemIconsCache(env.storage).global.gold, '/new.png');
  env.manager.stop();
});

test('R5.3A-E02', 'Explicit resetIcon deletes key, purges cache, and restores emoji fallback', async () => {
  const env = createMockEnv();
  env.manager.start();
  env.emitAuth({ uid: 'gm' });
  env.latestPrimary().next({ exists: true, data: { gold: '/p.png' } });
  env.latestLegacy().next({ exists: true, data: { gold: '/l.png' } });
  env.latestCharacter().next({ exists: true, data: { customSystemIcons: { gold: '/c.png' } } });

  const res = await env.manager.resetIcon('gold');
  assert.equal(res.success, true);
  assert.equal(res.permissionNotice, false);
  assert.equal(env.manager.getState().icons.gold, undefined);
  assert.equal(readSystemIconsCache(env.storage).global.gold, undefined);
  assert.equal(readSystemIconsCache(env.storage).byUid.gm, undefined);
  env.manager.stop();
});

test('R5.3A-E03', 'Explicit setMultipleIcons writes to primary and updates global cache', async () => {
  const env = createMockEnv();
  env.manager.start();
  env.emitAuth({ uid: 'gm' });
  env.latestPrimary().next({ exists: false });
  env.latestLegacy().next({ exists: false });
  env.latestCharacter().next({ exists: false });

  await env.manager.setMultipleIcons({ gold: '/batch-gold.png', xp: '/batch-xp.png' });
  assert.equal(env.manager.getState().icons.gold, '/batch-gold.png');
  assert.equal(env.manager.getState().icons.xp, '/batch-xp.png');
  assert.equal(env.manager.getState().hasPermissionNotice, false);
  assert.equal(readSystemIconsCache(env.storage).global.gold, '/batch-gold.png');
  env.manager.stop();
});

test('R5.3A-E04', 'Reset followed by late pre-reset snapshot does not resurrect deleted icon', async () => {
  const env = createMockEnv();
  env.manager.start();
  env.emitAuth({ uid: 'gm' });
  env.latestPrimary().next({ exists: true, data: { gold: '/old-gold.png' } });
  env.latestLegacy().next({ exists: true, data: { gold: '/old-gold.png' } });
  env.latestCharacter().next({ exists: true, data: { customSystemIcons: { gold: '/old-gold.png' } } });

  await env.manager.resetIcon('gold');
  assert.equal(env.manager.getState().icons.gold, undefined);

  // Simulate late stale snapshots still carrying the deleted URL
  env.latestPrimary().next({ exists: true, data: { gold: '/old-gold.png' } });
  env.latestLegacy().next({ exists: true, data: { gold: '/old-gold.png' } });
  env.latestCharacter().next({ exists: true, data: { customSystemIcons: { gold: '/old-gold.png' } } });
  assert.equal(env.manager.getState().icons.gold, undefined);

  // Once server confirms absence, a subsequent genuine reassignment applies normally
  env.latestPrimary().next({ exists: true, data: {} });
  env.latestPrimary().next({ exists: true, data: { gold: '/reassigned-gold.png' } });
  assert.equal(env.manager.getState().icons.gold, '/reassigned-gold.png');
  env.manager.stop();
});

test('R5.3A-E05', 'Partial write failure is surfaced honestly without overwriting failed primary conflict', async () => {
  const env = createMockEnv();
  env.manager.start();
  env.emitAuth({ uid: 'gm' });
  env.latestPrimary().next({ exists: true, data: { gold: '/old-primary.png' } });
  env.latestLegacy().next({ exists: true, data: { gold: '/old-legacy.png' } });
  env.latestCharacter().next({ exists: true, data: {} });

  env.writeHandlers.primarySet = async () => {
    throw new Error('permission-denied');
  };

  const res = await env.manager.updateIcon('gold', '/new-gold.png');
  assert.equal(res.partialFailure, true);
  assert.equal(res.permissionNotice, true);
  assert.equal(res.success, false);
  // Primary still holds conflicting old value so effective icon reflects truth
  assert.equal(env.manager.getState().icons.gold, '/old-primary.png');
  env.manager.stop();
});

test('R5.3A-E06', 'Complete cloud write failure is never misrepresented as confirmed cloud success', async () => {
  const env = createMockEnv();
  env.manager.start();
  env.emitAuth({ uid: 'gm' });
  env.latestPrimary().next({ exists: false });
  env.latestLegacy().next({ exists: true, data: { gold: '/old.png' } });
  env.latestCharacter().next({ exists: true, data: {} });

  env.writeHandlers.primarySet = async () => { throw new Error('denied'); };
  env.writeHandlers.legacySet = async () => { throw new Error('denied'); };
  env.writeHandlers.characterSet = async () => { throw new Error('denied'); };
  env.writeHandlers.primaryDelete = async () => { throw new Error('denied'); };
  env.writeHandlers.legacyDelete = async () => { throw new Error('denied'); };
  env.writeHandlers.characterDelete = async () => { throw new Error('denied'); };

  const upd = await env.manager.updateIcon('gold', '/new.png');
  assert.equal(upd.success, false);
  assert.equal(upd.permissionNotice, true);
  assert.equal(env.manager.getState().icons.gold, '/old.png');
  assert.equal(readSystemIconsCache(env.storage).global.gold, '/old.png');

  const rst = await env.manager.resetIcon('gold');
  assert.equal(rst.success, false);
  assert.equal(rst.permissionNotice, true);
  assert.equal(env.manager.getState().icons.gold, '/old.png');

  await env.manager.setMultipleIcons({ xp: '/fail-xp.png' });
  assert.equal(env.manager.getState().icons.xp, undefined);
  assert.equal(env.manager.getState().hasPermissionNotice, true);
  env.manager.stop();
});

test('R5.3A-E07', 'Zero automatic writes during initialization', () => {
  const env = createMockEnv();
  env.manager.start();
  assert.equal(env.writes.length, 0);
  env.manager.stop();
});

test('R5.3A-E08', 'Zero automatic writes during auth changes (login, switch, logout)', () => {
  const env = createMockEnv();
  env.manager.start();
  env.emitAuth({ uid: 'u1' });
  env.emitAuth({ uid: 'u2' });
  env.emitAuth(null);
  assert.equal(env.writes.length, 0);
  env.manager.stop();
});

test('R5.3A-E09', 'Zero automatic writes during snapshot processing, missing docs, and errors', () => {
  const env = createMockEnv();
  env.manager.start();
  env.latestPrimary().next({ exists: false });
  env.emitAuth({ uid: 'student_1' });
  env.latestLegacy().next({ exists: true, data: LEGACY_21_ICONS });
  env.latestCharacter().next({ exists: false });
  env.latestPrimary().error(new Error('permission-denied'));
  env.latestPrimary().next({ exists: true, data: { gold: '/partial.png' } });
  assert.equal(env.writes.length, 0);
  env.manager.stop();
});

test('R5.3A-E10', 'stop() cleanly unsubscribes every registered listener', () => {
  const env = createMockEnv();
  env.manager.start();
  env.emitAuth({ uid: 'u1' });
  env.manager.stop();

  assert.ok(env.primarySubs.every((s) => !s.active));
  assert.ok(env.legacySubs.every((s) => !s.active));
  assert.ok(env.characterSubs.every((s) => !s.active));
  assert.ok(env.authSubs.every((s) => !s.active));
});

test('R5.3A-E11', 'No duplicate subscriptions on repeated start() or Strict Mode stop+start remount', () => {
  const env = createMockEnv();
  env.manager.start();
  env.manager.start(); // duplicate start must be ignored
  assert.equal(env.primarySubs.length, 1);
  assert.equal(env.authSubs.length, 1);

  env.emitAuth({ uid: 'u1' });
  env.emitAuth({ uid: 'u1' }); // repeated auth callback for same uid must not duplicate listeners
  assert.equal(env.legacySubs.length, 1);
  assert.equal(env.characterSubs.length, 1);

  // Strict Mode cleanup + remount
  env.manager.stop();
  assert.equal(env.primarySubs[0].active, false);
  assert.equal(env.legacySubs[0].active, false);
  assert.equal(env.characterSubs[0].active, false);

  env.manager.start();
  env.emitAuth({ uid: 'u1' });
  assert.equal(env.primarySubs.filter((s) => s.active).length, 1);
  assert.equal(env.legacySubs.filter((s) => s.active).length, 1);
  assert.equal(env.characterSubs.filter((s) => s.active).length, 1);
  env.manager.stop();
});

/* -------------------------------------------------------------------------- */
/*  GROUP F — EXISTING GAME REGRESSIONS (F01–F05)                             */
/* -------------------------------------------------------------------------- */

const ROOT = path.resolve(__dirname, '..', '..', '..');

function makeTestCharacter(overrides: Partial<Character> = {}): Character {
  return {
    ownerUid: 'student_1',
    name: 'Ada',
    level: 1,
    xp: 0,
    hp: 30,
    maxHp: 30,
    gold: 0,
    unspentPoints: 0,
    stats: { a: 0, b: 0, c: 1, d: 1 },
    skills: { algebra: 0, functions: 0, geometry: 0, probabilityAndStatistics: 0, calculus: 0 },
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

test('R5.3A-F01', 'R5.3-B manual progression codes remain functional and respect math skills', async () => {
  const locations: GameLocation[] = [
    {
      id: 'loc_poly',
      name: 'Polynomial Ridge',
      description: 'Polynomial region',
      order: 2,
      unlockRequirements: { storyFlags: ['library_exit'] },
    },
    {
      id: 'loc_fib',
      name: 'Fibonacci Forest',
      description: 'Fibonacci region',
      order: 3,
      unlockRequirements: { storyFlags: ['library_exit'], skills: { algebra: 10 } },
    },
  ];
  const student = makeTestCharacter({
    level: 2,
    skills: { algebra: 5, functions: 0, geometry: 0, probabilityAndStatistics: 0, calculus: 0 },
    runId: 'run-1',
  });
  let savedPending: string[] = [];
  const res = await redeemProgressionCodeCore({
    rawInput: '  LIBRARY_EXIT  ',
    uid: 'student_1',
    expectedRunId: 'run-1',
    cache: createProgressionCodeCache(),
    locations,
    character: student,
    loadEncounters: async () => ({
      encounters: [{ encounterType: 'battle', winRewardStoryFlag: 'library_exit' }],
    }),
    persistPendingFlag: async (_uid, _runId, flag) => {
      const dec = buildPendingProgressionFlagTransactionUpdate(
        { storyFlags: [], pendingProgressionFlags: [] },
        flag,
        (v) => [v]
      );
      if (dec.action === 'update') {
        savedPending = [flag];
        return 'queued';
      }
      return dec.status;
    },
  });
  assert.equal(res.status, 'queued');
  assert.equal(res.canonicalFlag, 'library_exit');
  assert.equal(res.skillOutcome, 'partial-skill-locked');
  assert.deepEqual(savedPending, ['library_exit']);
});

test('R5.3A-F02', 'Teacher access codes remain independent and bypass math skills', () => {
  assert.equal(validateAccessCodeInput('MATH2026').valid, true);
  assert.equal(validateAccessCodeInput('(n-1)_glyph').valid, false);
  const fib: GameLocation = {
    id: 'loc_fib',
    name: 'Fibonacci Forest',
    description: 'Fibonacci region',
    order: 3,
    unlockRequirements: { storyFlags: ['library_exit'], skills: { algebra: 10 } },
  };
  const student = makeTestCharacter({
    skills: { algebra: 5, functions: 0, geometry: 0, probabilityAndStatistics: 0, calculus: 0 },
    runId: 'run-1',
  });
  const grant: AccessGrant[] = [
    { codeId: 'c1', destinationType: 'location', locationId: 'loc_fib', subAreaId: null, runId: 'run-1' },
  ];
  assert.equal(getUnlockStatus(fib, student, undefined, grant).locked, false);
  assert.equal(getUnlockStatus(fib, { ...student, storyFlags: ['library_exit'] }).locked, true);
});

test('R5.3A-F03', 'Automatic victory progression pipeline remains unchanged', () => {
  const char = makeTestCharacter({ pendingProgressionFlags: ['library_exit'] });
  const withStoryFlag = applyPendingFlagToCharacter(char, 'library_exit');
  assert.ok(withStoryFlag);
  assert.ok(withStoryFlag!.storyFlags.includes('library_exit'));
  const finalized = applyFinalizedProgressionToCharacter(withStoryFlag, 'library_exit', 'story_exit');
  assert.ok(finalized);
  assert.ok(finalized!.storyFlags.includes('library_exit'));
  assert.equal(finalized!.pendingProgressionFlags?.includes('library_exit'), false);
  assert.ok(finalized!.completedStoryEvents.includes('story_exit'));
});

test('R5.3A-F04', 'All 24 system icon definitions preserve non-empty default emojis', () => {
  const ctxSrc = fs.readFileSync(path.join(ROOT, 'src/context/SystemIconsContext.tsx'), 'utf8');
  const matches = [...ctxSrc.matchAll(/defaultEmoji:\s*'([^']+)'/g)];
  assert.equal(matches.length, 24);
  for (const m of matches) {
    assert.ok(m[1].trim().length > 0);
  }
  assert.ok(ctxSrc.includes("doc(db, 'system_settings', 'icons')"));
  assert.ok(ctxSrc.includes("doc(db, 'locations', 'system_icons')"));
});

test('R5.3A-F05', 'GameIcon keeps its public API, emoji fallback, lazy loading, and error recovery on URL change', () => {
  const gameIconSrc = fs.readFileSync(path.join(ROOT, 'src/components/GameIcon.tsx'), 'utf8');
  assert.ok(gameIconSrc.includes('export interface GameIconProps'));
  assert.ok(gameIconSrc.includes('export function GameIcon('));
  assert.ok(gameIconSrc.includes('setHasImgError(false)'));
  assert.ok(gameIconSrc.includes('[iconUrl]'));
  assert.ok(gameIconSrc.includes('loading="lazy"'));
  assert.ok(gameIconSrc.includes('resolvedFallback'));
  assert.deepEqual(
    resolveGlobalOnlyIcons({
      primary: { status: 'missing', data: {} },
      legacy: { status: 'loaded', data: { gold: '/l.png' } },
    }),
    { gold: '/l.png' }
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
  console.log(`\nF1.3-B-R5.3-A Suite: ${passed} passed, ${failed} failed (total ${tests.length})`);
  if (failed > 0) process.exit(1);
})();
