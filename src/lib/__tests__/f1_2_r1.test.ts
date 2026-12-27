import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { Character, EncounterDoc, GameItem, InventoryItem } from '../../types/game';
import {
  applyWinToCharacterState,
  createBattleResolutionGuard,
  runTerminalEscapeResolution,
  runTerminalLossResolution,
  runTerminalWinResolution,
} from '../battleResolution';
import {
  applyItemRepairToInstance,
  createInventoryItemInstance,
  isBrokenWeaponInstance,
  isWeaponItem,
  resolveItemDurability,
} from '../gameStats';
import {
  calculateXpToNextLevel,
  resolveExperienceProgression,
  resolveRareCandyProgression,
} from '../levelProgression';
import { getMissingLevelMilestoneAchievements, PKM_LEVEL_MILESTONES } from '../pkm';

const SYNTHETIC_STUDENT_ID = 'SYN_R1_TEST_0001';

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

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
  wooden_staff: {
    id: 'wooden_staff',
    name: 'Wooden Staff',
    description: 'Off-hand staff.',
    type: 'weapon',
    slot: 'offHand',
    price: 30,
    maxDurability: 25,
    stats: { b: 1 },
  },
  rare_candy: {
    id: 'rare-candy',
    name: 'Rare Candy',
    description: 'Raises level by 1 and resets XP to 0.',
    type: 'potion',
    price: 100,
    stats: {},
  },
  residual_potion: {
    id: 'res_potion',
    name: 'Residual Potion',
    description: 'Potion with stray maxDurability.',
    type: 'potion',
    price: 20,
    maxDurability: 10,
    stats: { heal: { flat: 20 } },
  },
  residual_misc: {
    id: 'res_misc',
    name: 'Residual Trinket',
    description: 'Misc item with stray maxDurability.',
    type: 'misc',
    price: 20,
    maxDurability: 10,
    stats: {},
  },
  residual_armor: {
    id: 'res_armor',
    name: 'Residual Armor',
    description: 'Armor with stray maxDurability.',
    type: 'armor',
    slot: 'armor',
    price: 40,
    maxDurability: 10,
    stats: { maxHp: { flat: 20 } },
  },
  residual_head: {
    id: 'res_head',
    name: 'Residual Helm',
    description: 'Head gear with stray maxDurability.',
    type: 'armor',
    slot: 'head',
    price: 30,
    maxDurability: 10,
    stats: { maxHp: { flat: 10 } },
  },
  contradictory_potion_weapon: {
    id: 'contra_item',
    name: 'Flask Blade',
    description: 'Contradictory potion with explicit mainHand slot.',
    type: 'potion',
    slot: 'mainHand',
    price: 50,
    maxDurability: 12,
    stats: { d: 1 },
  },
  legacy_untyped_weapon: {
    id: 'legacy_untyped',
    name: 'Old Blade',
    description: 'Legacy item without type/slot but with maxDurability.',
    type: undefined as unknown as GameItem['type'],
    price: 25,
    maxDurability: 15,
    stats: { d: 1 },
  },
};

function makeEquipment(
  overrides?: Partial<Character['equipment']>
): Character['equipment'] {
  return {
    mainHand: null,
    offHand: null,
    armor: null,
    head: null,
    ...overrides,
  };
}

function makeCharacter(overrides?: Partial<Character>): Character {
  return {
    ownerUid: 'test-uid',
    name: 'AuditHero',
    level: 9,
    xp: 210,
    gold: 75,
    maxHp: 55,
    hp: 40,
    stats: { a: 0, b: 0, c: 0, d: 2 },
    skills: {
      algebra: 0,
      functions: 0,
      geometry: 0,
      probabilityAndStatistics: 0,
      calculus: 0,
    },
    unspentPoints: 2,
    inventory: [],
    equipment: makeEquipment(),
    completedStoryEvents: [],
    storyFlags: [],
    unlockedContinents: [],
    encounterWins: {},
    pkmStudentId: SYNTHETIC_STUDENT_ID,
    pkmAchievements: {},
    ...overrides,
  };
}

function makeEncounter(overrides?: Partial<EncounterDoc & { id: string }>): EncounterDoc & { id: string } {
  return {
    id: 'enc_audit_01',
    name: 'Audit Goblin',
    locationId: 'loc_1',
    subAreaId: 'sub_1',
    foeId: 'foe_1',
    questionTags: ['alg'],
    winRewardXp: 6,
    winRewardGold: 10,
    winRewardSkills: { algebra: 1 },
    winRewardItems: ['wooden_sword'],
    ...overrides,
  } as EncounterDoc & { id: string };
}

function createFakeStore(initial: Character) {
  let state: Character = structuredClone(initial);
  const writes: Array<Record<string, unknown>> = [];

  const buildIncrement = (n: number) => ({ __inc: n });
  const buildArrayUnion = (v: string) => ({ __union: v });

  const applyUpdates = (updates: Record<string, unknown>) => {
    const next = structuredClone(state);
    for (const [key, val] of Object.entries(updates)) {
      if (key.startsWith('encounterWins.')) {
        const encId = key.slice('encounterWins.'.length);
        const inc = (val as { __inc: number }).__inc;
        next.encounterWins = { ...(next.encounterWins || {}), [encId]: (next.encounterWins?.[encId] || 0) + inc };
      } else if (key.startsWith('skills.')) {
        const sk = key.slice('skills.'.length) as keyof Character['skills'];
        const inc = (val as { __inc: number }).__inc;
        next.skills = { ...next.skills, [sk]: (next.skills[sk] || 0) + inc };
      } else if (key.startsWith('pkmAchievements.')) {
        const actId = key.slice('pkmAchievements.'.length);
        next.pkmAchievements = { ...(next.pkmAchievements || {}), [actId]: val as Character['pkmAchievements'] extends Record<string, infer T> | undefined ? T : never };
      } else if (key === 'gold') {
        next.gold += (val as { __inc: number }).__inc;
      } else if (key === 'maxHp') {
        next.maxHp += (val as { __inc: number }).__inc;
      } else if (key === 'unspentPoints') {
        next.unspentPoints += (val as { __inc: number }).__inc;
      } else if (key === 'hp') {
        next.hp = val as number;
      } else if (key === 'xp') {
        next.xp = val as number;
      } else if (key === 'level') {
        next.level = val as number;
      } else if (key === 'inventory') {
        next.inventory = structuredClone(val as InventoryItem[]);
      } else if (key === 'pendingProgressionFlags') {
        const flag = (val as { __union: string }).__union;
        next.pendingProgressionFlags = [...new Set([...(next.pendingProgressionFlags || []), flag])];
      }
    }
    state = next;
  };

  return {
    getState: () => structuredClone(state),
    getWrites: () => writes,
    buildIncrement,
    buildArrayUnion,
    persistImmediate: async (updates: Record<string, unknown>) => {
      writes.push(structuredClone(updates));
      applyUpdates(updates);
    },
    persistWithDeferred: (deferred: Deferred<void>) => async (updates: Record<string, unknown>) => {
      writes.push(structuredClone(updates));
      await deferred.promise;
      applyUpdates(updates);
    },
  };
}

let passed = 0;
async function testAsync(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed += 1;
  console.log(`PASS ${name}`);
}

async function run() {
  // =========================================================================
  // R1 — BATTLE RESOLUTION PROTECTION (01–20)
  // =========================================================================

  await testAsync('R1-01 Single victory produces exactly 1 write and exact prompt rewards', async () => {
    const store = createFakeStore(makeCharacter());
    const guard = createBattleResolutionGuard();
    guard.startNewBattle();
    let localChar: Character | null = store.getState();

    const res = await runTerminalWinResolution({
      guard,
      character: store.getState(),
      encounter: makeEncounter(),
      primaryFoe: null,
      gameItems: CATALOG,
      battleInventory: [],
      consumedPotionInstanceIds: [],
      playerHp: 40,
      buildIncrement: store.buildIncrement,
      buildArrayUnion: store.buildArrayUnion,
      persist: store.persistImmediate,
      onCommitted: (payload) => {
        localChar = applyWinToCharacterState(localChar, 'enc_audit_01', undefined, payload);
      },
    });

    assert.equal(res.committed, true);
    assert.equal(store.getWrites().length, 1);
    const saved = store.getState();
    assert.equal(saved.level, 10);
    assert.equal(saved.xp, 4); // 210 + 6 = 216; Lv9->10 needs 212; leftover 4
    assert.equal(saved.gold, 85);
    assert.equal(saved.maxHp, 60);
    assert.equal(saved.unspentPoints, 3);
    assert.equal(saved.encounterWins.enc_audit_01, 1);
    assert.equal(saved.skills.algebra, 1);
    assert.ok(saved.pkmAchievements?.[PKM_LEVEL_MILESTONES[10]]);
    assert.equal(localChar?.gold, 85);
    assert.equal(localChar?.encounterWins.enc_audit_01, 1);
  });

  await testAsync('R1-02 Two immediate concurrent victories produce exactly 1 write', async () => {
    const deferred = createDeferred<void>();
    const store = createFakeStore(makeCharacter());
    const guard = createBattleResolutionGuard();
    guard.startNewBattle();
    const enc = makeEncounter();
    const snapshot = store.getState();

    const p1 = runTerminalWinResolution({
      guard,
      character: snapshot,
      encounter: enc,
      primaryFoe: null,
      gameItems: CATALOG,
      battleInventory: [],
      consumedPotionInstanceIds: [],
      playerHp: 40,
      buildIncrement: store.buildIncrement,
      buildArrayUnion: store.buildArrayUnion,
      persist: store.persistWithDeferred(deferred),
    });
    const p2 = runTerminalWinResolution({
      guard,
      character: snapshot,
      encounter: enc,
      primaryFoe: null,
      gameItems: CATALOG,
      battleInventory: [],
      consumedPotionInstanceIds: [],
      playerHp: 40,
      buildIncrement: store.buildIncrement,
      buildArrayUnion: store.buildArrayUnion,
      persist: store.persistWithDeferred(deferred),
    });

    assert.equal(store.getWrites().length, 1);
    deferred.resolve();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.committed, true);
    assert.equal(r2.executed, false);
    assert.equal(r2.reason, 'already_pending');
    assert.equal(store.getWrites().length, 1);
    assert.equal(store.getState().gold, 85);
  });

  await testAsync('R1-03 Two victory calls separated by a render/tick while pending produce 1 write', async () => {
    const deferred = createDeferred<void>();
    const store = createFakeStore(makeCharacter());
    const guard = createBattleResolutionGuard();
    guard.startNewBattle();
    const enc = makeEncounter();
    const snapshot = store.getState();

    const p1 = runTerminalWinResolution({
      guard,
      character: snapshot,
      encounter: enc,
      primaryFoe: null,
      gameItems: CATALOG,
      battleInventory: [],
      consumedPotionInstanceIds: [],
      playerHp: 40,
      buildIncrement: store.buildIncrement,
      buildArrayUnion: store.buildArrayUnion,
      persist: store.persistWithDeferred(deferred),
    });

    await Promise.resolve(); // simulate async tick / React re-render while write still pending

    const r2 = await runTerminalWinResolution({
      guard,
      character: snapshot,
      encounter: enc,
      primaryFoe: null,
      gameItems: CATALOG,
      battleInventory: [],
      consumedPotionInstanceIds: [],
      playerHp: 40,
      buildIncrement: store.buildIncrement,
      buildArrayUnion: store.buildArrayUnion,
      persist: store.persistWithDeferred(deferred),
    });

    assert.equal(r2.executed, false);
    assert.equal(r2.reason, 'already_pending');
    deferred.resolve();
    const r1 = await p1;
    assert.equal(r1.committed, true);

    // Calling again AFTER resolution succeeded must also remain blocked!
    const r3 = await runTerminalWinResolution({
      guard,
      character: store.getState(),
      encounter: enc,
      primaryFoe: null,
      gameItems: CATALOG,
      battleInventory: [],
      consumedPotionInstanceIds: [],
      playerHp: 40,
      buildIncrement: store.buildIncrement,
      buildArrayUnion: store.buildArrayUnion,
      persist: store.persistImmediate,
    });
    assert.equal(r3.executed, false);
    assert.equal(r3.reason, 'already_resolved');
    assert.equal(store.getWrites().length, 1);
  });

  await testAsync('R1-04 Ten rapid victory calls produce exactly 1 write and 1 reward grant', async () => {
    const deferred = createDeferred<void>();
    const store = createFakeStore(makeCharacter());
    const guard = createBattleResolutionGuard();
    guard.startNewBattle();
    const enc = makeEncounter();
    const snapshot = store.getState();

    const calls = Array.from({ length: 10 }, () =>
      runTerminalWinResolution({
        guard,
        character: snapshot,
        encounter: enc,
        primaryFoe: null,
        gameItems: CATALOG,
        battleInventory: [],
        consumedPotionInstanceIds: [],
        playerHp: 40,
        buildIncrement: store.buildIncrement,
        buildArrayUnion: store.buildArrayUnion,
        persist: store.persistWithDeferred(deferred),
      })
    );

    assert.equal(store.getWrites().length, 1);
    deferred.resolve();
    const results = await Promise.all(calls);
    assert.equal(results.filter((r) => r.committed).length, 1);
    assert.equal(results.filter((r) => !r.executed).length, 9);
    const saved = store.getState();
    assert.equal(saved.gold, 85);
    assert.equal(saved.maxHp, 60);
    assert.equal(saved.unspentPoints, 3);
    assert.equal(saved.skills.algebra, 1);
    assert.equal(saved.encounterWins.enc_audit_01, 1);
    assert.equal(saved.inventory.filter((i) => i.itemId === 'wooden_sword').length, 1);
  });

  await testAsync('R1-05 to R1-11 Single victory commits gold, points, maxHp, skills, encounterWins, loot, and PKM exactly once', async () => {
    const store = createFakeStore(makeCharacter({ pkmAchievements: {} }));
    const guard = createBattleResolutionGuard();
    guard.startNewBattle();
    const enc = makeEncounter({ winRewardItems: ['wooden_sword', 'wooden_staff'], pkmActivityId: 'act_01' });

    const r1 = await runTerminalWinResolution({
      guard,
      character: store.getState(),
      encounter: enc,
      primaryFoe: null,
      gameItems: CATALOG,
      battleInventory: [],
      consumedPotionInstanceIds: [],
      playerHp: 40,
      buildIncrement: store.buildIncrement,
      buildArrayUnion: store.buildArrayUnion,
      persist: store.persistImmediate,
    });
    const r2 = await runTerminalWinResolution({
      guard,
      character: store.getState(),
      encounter: enc,
      primaryFoe: null,
      gameItems: CATALOG,
      battleInventory: [],
      consumedPotionInstanceIds: [],
      playerHp: 40,
      buildIncrement: store.buildIncrement,
      buildArrayUnion: store.buildArrayUnion,
      persist: store.persistImmediate,
    });

    assert.equal(r1.committed, true);
    assert.equal(r2.committed, false);
    const saved = store.getState();
    assert.equal(saved.gold, 85); // R1-05
    assert.equal(saved.unspentPoints, 3); // R1-06
    assert.equal(saved.maxHp, 60); // R1-07
    assert.equal(saved.skills.algebra, 1); // R1-08
    assert.equal(saved.encounterWins.enc_audit_01, 1); // R1-09
    assert.equal(saved.inventory.filter((i) => i.itemId === 'wooden_sword').length, 1); // R1-10
    assert.equal(saved.inventory.filter((i) => i.itemId === 'wooden_staff').length, 1); // R1-10
    assert.ok(saved.pkmAchievements?.act_01); // R1-11
    assert.ok(saved.pkmAchievements?.[PKM_LEVEL_MILESTONES[10]]); // R1-11
    assert.equal(saved.inventory.filter((i) => i.itemId === 'achievement_log').length, 1);
  });

  await testAsync('R1-12 Defeat applies 20% gold penalty exactly once (75 -> 60, never 45)', async () => {
    const deferred = createDeferred<void>();
    const store = createFakeStore(makeCharacter({ gold: 75 }));
    const guard = createBattleResolutionGuard();
    guard.startNewBattle();
    const snapshot = store.getState();

    const p1 = runTerminalLossResolution({
      guard,
      character: snapshot,
      battleInventory: [],
      consumedPotionInstanceIds: [],
      restoredHp: 55,
      reason: 'Defeated!',
      buildIncrement: store.buildIncrement,
      persist: store.persistWithDeferred(deferred),
    });
    const p2 = runTerminalLossResolution({
      guard,
      character: snapshot,
      battleInventory: [],
      consumedPotionInstanceIds: [],
      restoredHp: 55,
      reason: 'Defeated!',
      buildIncrement: store.buildIncrement,
      persist: store.persistWithDeferred(deferred),
    });

    deferred.resolve();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.committed, true);
    assert.equal(r1.goldLoss, 15);
    assert.equal(r2.executed, false);
    assert.equal(store.getWrites().length, 1);
    assert.equal(store.getState().gold, 60);
  });

  await testAsync('R1-13 Escape produces exactly 1 save on double click', async () => {
    const deferred = createDeferred<void>();
    const store = createFakeStore(makeCharacter({ hp: 32 }));
    const guard = createBattleResolutionGuard();
    guard.startNewBattle();
    const snapshot = store.getState();

    const p1 = runTerminalEscapeResolution({
      guard,
      character: snapshot,
      battleInventory: [],
      consumedPotionInstanceIds: [],
      playerHp: 32,
      persist: store.persistWithDeferred(deferred),
    });
    const p2 = runTerminalEscapeResolution({
      guard,
      character: snapshot,
      battleInventory: [],
      consumedPotionInstanceIds: [],
      playerHp: 32,
      persist: store.persistWithDeferred(deferred),
    });

    deferred.resolve();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.committed, true);
    assert.equal(r2.executed, false);
    assert.equal(store.getWrites().length, 1);
    assert.equal(store.getState().hp, 32);
  });

  await testAsync('R1-14 Concurrent win and escape resolve only once (win wins)', async () => {
    const deferred = createDeferred<void>();
    const store = createFakeStore(makeCharacter());
    const guard = createBattleResolutionGuard();
    guard.startNewBattle();
    const snapshot = store.getState();

    const pWin = runTerminalWinResolution({
      guard,
      character: snapshot,
      encounter: makeEncounter(),
      primaryFoe: null,
      gameItems: CATALOG,
      battleInventory: [],
      consumedPotionInstanceIds: [],
      playerHp: 40,
      buildIncrement: store.buildIncrement,
      buildArrayUnion: store.buildArrayUnion,
      persist: store.persistWithDeferred(deferred),
    });
    const pEsc = runTerminalEscapeResolution({
      guard,
      character: snapshot,
      battleInventory: [],
      consumedPotionInstanceIds: [],
      playerHp: 40,
      persist: store.persistImmediate,
    });

    deferred.resolve();
    const [rw, re] = await Promise.all([pWin, pEsc]);
    assert.equal(rw.committed, true);
    assert.equal(re.executed, false);
    assert.equal(store.getWrites().length, 1);
    assert.equal(store.getState().gold, 85);
  });

  await testAsync('R1-15 Concurrent loss and escape resolve only once (loss wins)', async () => {
    const deferred = createDeferred<void>();
    const store = createFakeStore(makeCharacter({ gold: 75 }));
    const guard = createBattleResolutionGuard();
    guard.startNewBattle();
    const snapshot = store.getState();

    const pLoss = runTerminalLossResolution({
      guard,
      character: snapshot,
      battleInventory: [],
      consumedPotionInstanceIds: [],
      restoredHp: 55,
      reason: 'Fallen',
      buildIncrement: store.buildIncrement,
      persist: store.persistWithDeferred(deferred),
    });
    const pEsc = runTerminalEscapeResolution({
      guard,
      character: snapshot,
      battleInventory: [],
      consumedPotionInstanceIds: [],
      playerHp: 0,
      persist: store.persistImmediate,
    });

    deferred.resolve();
    const [rl, re] = await Promise.all([pLoss, pEsc]);
    assert.equal(rl.committed, true);
    assert.equal(re.executed, false);
    assert.equal(store.getWrites().length, 1);
    assert.equal(store.getState().gold, 60);
  });

  await testAsync('R1-16 Failed save releases lock for recovery, and late prior session cannot overwrite new battle', async () => {
    const store = createFakeStore(makeCharacter());
    const guard = createBattleResolutionGuard();
    guard.startNewBattle();
    let errorCalled = false;

    const failed = await runTerminalWinResolution({
      guard,
      character: store.getState(),
      encounter: makeEncounter(),
      primaryFoe: null,
      gameItems: CATALOG,
      battleInventory: [],
      consumedPotionInstanceIds: [],
      playerHp: 40,
      buildIncrement: store.buildIncrement,
      buildArrayUnion: store.buildArrayUnion,
      persist: async () => {
        throw new Error('Network error');
      },
      onError: () => {
        errorCalled = true;
      },
    });
    assert.equal(failed.committed, false);
    assert.equal(failed.reason, 'error');
    assert.equal(errorCalled, true);
    assert.equal(guard.isLocked(), false);

    // Retry succeeds cleanly
    const retried = await runTerminalWinResolution({
      guard,
      character: store.getState(),
      encounter: makeEncounter(),
      primaryFoe: null,
      gameItems: CATALOG,
      battleInventory: [],
      consumedPotionInstanceIds: [],
      playerHp: 40,
      buildIncrement: store.buildIncrement,
      buildArrayUnion: store.buildArrayUnion,
      persist: store.persistImmediate,
    });
    assert.equal(retried.committed, true);
    assert.equal(guard.getState().status, 'resolved');

    // Late resolution from a stale session cannot call onCommitted on a new battle
    const staleDeferred = createDeferred<void>();
    guard.startNewBattle(); // battle 2
    let staleCommitted = false;
    const stalePromise = runTerminalEscapeResolution({
      guard,
      character: store.getState(),
      battleInventory: [],
      consumedPotionInstanceIds: [],
      playerHp: 30,
      persist: async () => staleDeferred.promise,
      onCommitted: () => {
        staleCommitted = true;
      },
    });

    guard.startNewBattle(); // battle 3 starts before battle 2's write finishes!
    staleDeferred.resolve();
    const staleRes = await stalePromise;
    assert.equal(staleRes.reason, 'stale_session');
    assert.equal(staleCommitted, false);
    assert.equal(guard.isLocked(), false);
  });

  await testAsync('R1-17 New battle works after victory', async () => {
    const store = createFakeStore(makeCharacter());
    const guard = createBattleResolutionGuard();
    guard.startNewBattle();

    await runTerminalWinResolution({
      guard,
      character: store.getState(),
      encounter: makeEncounter({ id: 'enc_a' }),
      primaryFoe: null,
      gameItems: CATALOG,
      battleInventory: [],
      consumedPotionInstanceIds: [],
      playerHp: 40,
      buildIncrement: store.buildIncrement,
      buildArrayUnion: store.buildArrayUnion,
      persist: store.persistImmediate,
    });
    assert.equal(guard.isLocked(), true);

    guard.startNewBattle();
    const next = await runTerminalWinResolution({
      guard,
      character: store.getState(),
      encounter: makeEncounter({ id: 'enc_b' }),
      primaryFoe: null,
      gameItems: CATALOG,
      battleInventory: [],
      consumedPotionInstanceIds: [],
      playerHp: 40,
      buildIncrement: store.buildIncrement,
      buildArrayUnion: store.buildArrayUnion,
      persist: store.persistImmediate,
    });
    assert.equal(next.committed, true);
    assert.equal(store.getState().encounterWins.enc_a, 1);
    assert.equal(store.getState().encounterWins.enc_b, 1);
  });

  await testAsync('R1-18 Retry works after defeat', async () => {
    const store = createFakeStore(makeCharacter({ gold: 100 }));
    const guard = createBattleResolutionGuard();
    guard.startNewBattle();

    const loss = await runTerminalLossResolution({
      guard,
      character: store.getState(),
      battleInventory: [],
      consumedPotionInstanceIds: [],
      restoredHp: 55,
      reason: 'Fallen',
      buildIncrement: store.buildIncrement,
      persist: store.persistImmediate,
    });
    assert.equal(loss.committed, true);
    assert.equal(store.getState().gold, 80);

    guard.startNewBattle();
    const retryWin = await runTerminalWinResolution({
      guard,
      character: store.getState(),
      encounter: makeEncounter(),
      primaryFoe: null,
      gameItems: CATALOG,
      battleInventory: [],
      consumedPotionInstanceIds: [],
      playerHp: 55,
      buildIncrement: store.buildIncrement,
      buildArrayUnion: store.buildArrayUnion,
      persist: store.persistImmediate,
    });
    assert.equal(retryWin.committed, true);
    assert.equal(store.getState().gold, 90);
  });

  await testAsync('R1-19 Two legitimate consecutive victories against the same encounter grant full rewards both times', async () => {
    const store = createFakeStore(makeCharacter());
    const guard = createBattleResolutionGuard();
    const enc = makeEncounter({ id: 'same_foe', winRewardGold: 10, winRewardXp: 6, winRewardSkills: { algebra: 1 } });

    guard.startNewBattle();
    await runTerminalWinResolution({
      guard,
      character: store.getState(),
      encounter: enc,
      primaryFoe: null,
      gameItems: CATALOG,
      battleInventory: [],
      consumedPotionInstanceIds: [],
      playerHp: 40,
      buildIncrement: store.buildIncrement,
      buildArrayUnion: store.buildArrayUnion,
      persist: store.persistImmediate,
    });

    guard.startNewBattle();
    await runTerminalWinResolution({
      guard,
      character: store.getState(),
      encounter: enc,
      primaryFoe: null,
      gameItems: CATALOG,
      battleInventory: [],
      consumedPotionInstanceIds: [],
      playerHp: 45,
      buildIncrement: store.buildIncrement,
      buildArrayUnion: store.buildArrayUnion,
      persist: store.persistImmediate,
    });

    const saved = store.getState();
    assert.equal(saved.gold, 95);
    assert.equal(saved.encounterWins.same_foe, 2);
    assert.equal(saved.skills.algebra, 2);
    assert.equal(saved.inventory.filter((i) => i.itemId === 'wooden_sword').length, 2);
  });

  await testAsync('R1-20 Wave and phase transitions never reset or acquire the terminal guard', async () => {
    const useBattleSrc = fs.readFileSync(
      path.join(process.cwd(), 'src/app/play/hooks/useBattle.ts'),
      'utf8'
    );
    const guard = createBattleResolutionGuard();
    const session = guard.startNewBattle();
    // Only handleStartEncounter calls startNewBattle()
    assert.equal((useBattleSrc.match(/startNewBattle\(/g) || []).length, 1);
    assert.equal(guard.isActiveSession(session), true);
    assert.equal(guard.isLocked(), false);
  });

  // =========================================================================
  // R2 — RARE CANDY XP RESET & NORMAL XP PRESERVATION
  // =========================================================================

  await testAsync('R2-01 Rare Candy: Level 10 XP 0/264 -> Level 11 XP 0/321', () => {
    assert.equal(calculateXpToNextLevel(10), 264);
    assert.equal(calculateXpToNextLevel(11), 321);
    const res = resolveRareCandyProgression({
      level: 10,
      xp: 0,
      baseMaxHp: 145,
      currentHp: 120,
      unspentPoints: 1,
    });
    assert.equal(res.newLevel, 11);
    assert.equal(res.newXp, 0);
    assert.equal(res.xpToNextLevel, 321);
    assert.equal(res.newBaseMaxHp, 150);
    assert.equal(res.newHp, 125);
    assert.equal(res.newUnspentPoints, 2);
  });

  await testAsync('R2-02 Rare Candy: Level 10 XP 100/264 -> Level 11 XP 0/321', () => {
    const res = resolveRareCandyProgression({
      level: 10,
      xp: 100,
      baseMaxHp: 145,
      currentHp: 145,
      unspentPoints: 0,
    });
    assert.equal(res.newLevel, 11);
    assert.equal(res.newXp, 0);
    assert.equal(res.xpToNextLevel, 321);
  });

  await testAsync('R2-03 Rare Candy: Level 10 XP 263/264 -> Level 11 XP 0/321', () => {
    const res = resolveRareCandyProgression({
      level: 10,
      xp: 263,
      baseMaxHp: 145,
      currentHp: 100,
      unspentPoints: 3,
    });
    assert.equal(res.newLevel, 11);
    assert.equal(res.newXp, 0);
    assert.equal(res.xpToNextLevel, 321);
  });

  await testAsync('R2-04 Normal XP: Level 10 XP 250/264 + 20 XP -> Level 11 XP 6/321', () => {
    const res = resolveExperienceProgression({
      level: 10,
      xp: 250,
      xpGain: 20,
      baseMaxHp: 145,
      currentHp: 100,
      unspentPoints: 1,
    });
    assert.equal(res.newLevel, 11);
    assert.equal(res.newXp, 6);
    assert.equal(res.xpToNextLevel, 321);
    assert.equal(res.levelsGained, 1);
  });

  await testAsync('R2-05 Normal XP multi-level win still preserves leftover XP', () => {
    const xpGain = calculateXpToNextLevel(1) + calculateXpToNextLevel(2) + 9;
    const res = resolveExperienceProgression({
      level: 1,
      xp: 0,
      xpGain,
      baseMaxHp: 100,
      currentHp: 100,
      unspentPoints: 0,
    });
    assert.equal(res.newLevel, 3);
    assert.equal(res.newXp, 9);
    assert.equal(res.levelsGained, 2);
  });

  await testAsync('R2-06 Two different Rare Candies consumed consecutively reset XP and keep milestones', () => {
    const candy1 = createInventoryItemInstance('rare-candy', CATALOG.rare_candy, { instanceId: 'rc-a' });
    const candy2 = createInventoryItemInstance('rare-candy', CATALOG.rare_candy, { instanceId: 'rc-b' });
    let inv: InventoryItem[] = [candy1, candy2];

    const p1 = resolveRareCandyProgression({
      level: 19,
      xp: 180,
      baseMaxHp: 190,
      currentHp: 190,
      unspentPoints: 2,
    });
    inv = inv.filter((i) => i.instanceId !== 'rc-a');
    assert.equal(p1.newLevel, 20);
    assert.equal(p1.newXp, 0);
    assert.equal(p1.newBaseMaxHp, 195);
    assert.equal(p1.newUnspentPoints, 3);
    assert.equal(inv.some((i) => i.instanceId === 'rc-b'), true);
    assert.ok(getMissingLevelMilestoneAchievements(p1.newLevel, SYNTHETIC_STUDENT_ID, {})[PKM_LEVEL_MILESTONES[20]]);

    const p2 = resolveRareCandyProgression({
      level: p1.newLevel,
      xp: 99, // even if XP was gained in between
      baseMaxHp: p1.newBaseMaxHp,
      currentHp: p1.newHp,
      unspentPoints: p1.newUnspentPoints,
    });
    inv = inv.filter((i) => i.instanceId !== 'rc-b');
    assert.equal(p2.newLevel, 21);
    assert.equal(p2.newXp, 0);
    assert.equal(p2.newBaseMaxHp, 200);
    assert.equal(p2.newUnspentPoints, 4);
    assert.equal(inv.length, 0);

    const to50 = resolveRareCandyProgression({
      level: 49,
      xp: 500,
      baseMaxHp: 340,
      currentHp: 340,
      unspentPoints: 0,
    });
    assert.equal(to50.newLevel, 50);
    assert.equal(to50.newXp, 0);
    assert.ok(getMissingLevelMilestoneAchievements(to50.newLevel, SYNTHETIC_STUDENT_ID, {})[PKM_LEVEL_MILESTONES[50]]);
  });

  await testAsync('R2-07 character/page.tsx persists xp: progression.newXp atomically and syncs local state', () => {
    const charSrc = fs.readFileSync(path.join(process.cwd(), 'src/app/character/page.tsx'), 'utf8');
    assert.match(charSrc, /candyUpdates[\s\S]*?xp:\s*progression\.newXp/);
    assert.match(charSrc, /setChar[\s\S]*?xp:\s*committed\.progression\.newXp/);
    assert.match(charSrc, /rareCandyInFlightRef/);
    assert.match(charSrc, /runTransaction/);
    assert.match(charSrc, /if \(!currentInv\.some\(i => i\.instanceId === item\.instanceId\)\)/);
  });

  // =========================================================================
  // R3 — RESIDUAL DURABILITY CLASSIFICATION ON NON-WEAPONS
  // =========================================================================

  await testAsync('R3-01 Explicit potion with residual maxDurability and durability=0 is NOT a weapon or broken', () => {
    const inst: InventoryItem = {
      itemId: 'res_potion',
      instanceId: 'rp-1',
      obtainedAt: 1,
      durability: 0,
      maxDurability: 10,
    };
    assert.equal(isWeaponItem(CATALOG.residual_potion, inst), false);
    const res = resolveItemDurability(inst, CATALOG.residual_potion);
    assert.deepEqual(res, {
      isWeapon: false,
      hasDurability: false,
      maxDurability: null,
      currentDurability: null,
      isBroken: false,
      isPristine: false,
      canRepair: false,
    });
    assert.equal(isBrokenWeaponInstance(inst, CATALOG.residual_potion), false);
    assert.equal(applyItemRepairToInstance(inst, CATALOG.residual_potion), null);

    const created = createInventoryItemInstance('res_potion', CATALOG.residual_potion);
    assert.equal('durability' in created, false);
    assert.equal('maxDurability' in created, false);
  });

  await testAsync('R3-02 Explicit misc with residual maxDurability and durability=0 is NOT a weapon or broken', () => {
    const inst: InventoryItem = {
      itemId: 'res_misc',
      instanceId: 'rm-1',
      obtainedAt: 1,
      durability: 0,
      maxDurability: 10,
    };
    assert.equal(isWeaponItem(CATALOG.residual_misc, inst), false);
    const res = resolveItemDurability(inst, CATALOG.residual_misc);
    assert.equal(res.isWeapon, false);
    assert.equal(res.hasDurability, false);
    assert.equal(res.isBroken, false);
    assert.equal(res.canRepair, false);
    assert.equal(isBrokenWeaponInstance(inst, CATALOG.residual_misc), false);
    assert.equal(applyItemRepairToInstance(inst, CATALOG.residual_misc), null);

    const created = createInventoryItemInstance('res_misc', CATALOG.residual_misc);
    assert.equal('durability' in created, false);
    assert.equal('maxDurability' in created, false);
  });

  await testAsync('R3-03 Armor and head with residual maxDurability and durability=0 remain excluded', () => {
    for (const [def, id] of [
      [CATALOG.residual_armor, 'res_armor'],
      [CATALOG.residual_head, 'res_head'],
    ] as const) {
      const inst: InventoryItem = {
        itemId: id,
        instanceId: `${id}-1`,
        obtainedAt: 1,
        durability: 0,
        maxDurability: 10,
      };
      assert.equal(isWeaponItem(def, inst), false);
      assert.equal(resolveItemDurability(inst, def).hasDurability, false);
      assert.equal(isBrokenWeaponInstance(inst, def), false);
      assert.equal(applyItemRepairToInstance(inst, def), null);
      const created = createInventoryItemInstance(id, def);
      assert.equal('durability' in created, false);
      assert.equal('maxDurability' in created, false);
    }
  });

  await testAsync('R3-04 Legacy untyped weapon and missing-catalog fallback remain compatible', () => {
    const legacyUntyped: InventoryItem = {
      itemId: 'legacy_untyped',
      instanceId: 'lu-1',
      obtainedAt: 1,
      durability: 0,
    };
    assert.equal(isWeaponItem(CATALOG.legacy_untyped_weapon, legacyUntyped), true);
    assert.equal(resolveItemDurability(legacyUntyped, CATALOG.legacy_untyped_weapon).isBroken, true);

    const missingCatalog: InventoryItem = {
      itemId: 'deleted_sword',
      instanceId: 'ds-1',
      obtainedAt: 1,
      durability: 5,
      maxDurability: 12,
    };
    assert.equal(isWeaponItem(undefined, missingCatalog), true);
    assert.equal(resolveItemDurability(missingCatalog, undefined).currentDurability, 5);
    assert.equal(resolveItemDurability(missingCatalog, undefined).maxDurability, 12);
  });

  await testAsync('R3-05 Contradictory type=potion with explicit slot=mainHand keeps explicit slot precedence (documented)', () => {
    const inst: InventoryItem = {
      itemId: 'contra_item',
      instanceId: 'ci-1',
      obtainedAt: 1,
      durability: 4,
      maxDurability: 12,
    };
    assert.equal(isWeaponItem(CATALOG.contradictory_potion_weapon, inst), true);
    assert.equal(resolveItemDurability(inst, CATALOG.contradictory_potion_weapon).canRepair, true);
  });

  await testAsync('R4-01 Unused F1.2 prompt paste file has been removed', () => {
    const pastePath = path.join(
      process.cwd(),
      'public/assets/aistudio/Paste_December_27__2026_-_9_21PM_cb9be0b7'
    );
    assert.equal(fs.existsSync(pastePath), false);
  });

  console.log(`\nALL ${passed} F1.2-R1 TESTS PASSED.`);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
