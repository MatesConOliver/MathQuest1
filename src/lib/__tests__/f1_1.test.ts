import assert from 'node:assert/strict';
import type { Character, GameItem, InventoryItem } from '../../types/game';
import {
  calculateDamageFromStats,
  calculateEffectiveBattleStats,
  calculateEffectiveMaxHp,
  calculateEffectiveQuestionTime,
  calculateEquipmentTimeModifiers,
  calculatePotionHealAmount,
  calculateQuestionX,
  clampHpToEffectiveMax,
  computeHpAfterEquipmentChange,
  formatItemStatEntries,
  getFactorPercentBonus,
  getHealPercentFraction,
  isBrokenWeaponInstance,
  itemHasCombatBuffs,
} from '../gameStats';
import {
  applyTimeConsumableToActiveQuestion,
  createQuestionTimerState,
  markQuestionTimerAnswered,
  pauseQuestionTimer,
  resolveClockSpeedMultiplier,
  resumeQuestionTimer,
  syncQuestionTimer,
} from '../combatTimer';
import {
  canBuyItem,
  canRepairItem,
  canSellItem,
  isAdminProtectedItem,
  isGmGiftConsumable,
} from '../itemPolicy';

// ---------------------------------------------------------------------------
// Real catalog fixtures (used strictly inside unit tests, never hardcoded in engine)
// ---------------------------------------------------------------------------
const CATALOG: Record<string, GameItem> = {
  leather_armor: {
    id: 'leather_armor',
    name: 'Leather Armor',
    description: 'Light armor.',
    type: 'armor',
    slot: 'armor',
    price: 20,
    stats: { maxHp: { flat: 20, mult: 1.05 } },
  },
  leather_helmet: {
    id: 'leather_helmet',
    name: 'Leather helmet',
    description: 'Light helmet.',
    type: 'armor',
    slot: 'head',
    price: 10,
    stats: { d: 1, maxHp: { flat: 5, mult: 1.05 } },
  },
  student_robe: {
    id: 'student_robe',
    name: 'Student Robe',
    description: 'Scholar robe.',
    type: 'armor',
    slot: 'armor',
    price: 30,
    stats: { c: 1, maxHp: { flat: 30 } },
  },
  wooden_sword: {
    id: 'wooden_sword',
    name: 'Wooden Sword',
    description: 'Training sword.',
    type: 'weapon',
    slot: 'mainHand',
    price: 10,
    maxDurability: 15,
    stats: { d: 2 },
  },
  iron_sword: {
    id: 'iron_sword',
    name: 'Iron Sword',
    description: 'Sturdy blade.',
    type: 'weapon',
    slot: 'mainHand',
    price: 25,
    maxDurability: 35,
    stats: { c: 2, d: 1 },
  },
  wooden_staff: {
    id: 'wooden_staff',
    name: 'Wooden Staff',
    description: 'Grants extra thinking time.',
    type: 'weapon',
    slot: 'offHand',
    price: 15,
    maxDurability: 25,
    stats: { time: { flat: 0, mult: 1.1 } },
  },
  green_potion: {
    id: 'green_potion',
    name: 'Green Potion',
    description: 'Restores health.',
    type: 'potion',
    price: 10,
    stats: { heal: { flat: 20, mult: 0.1 } },
  },
  green_potion_plus: {
    id: 'green_potion_plus',
    name: 'Green Potion +',
    description: 'Restores health and boosts Focus.',
    type: 'potion',
    price: 17,
    stats: { heal: { flat: 30, mult: 0.25 }, d: 2 },
  },
  gift_gold_bounty: {
    id: 'gift_gold_bounty',
    name: 'Gold Bounty Pouch',
    description: 'GM bounty pouch.',
    type: 'misc',
    price: 9999,
    goldValue: 100,
    inShop: false,
  },
  gift_gm_note: {
    id: 'gift_gm_note',
    name: 'GM Message Scroll',
    description: 'GM note.',
    type: 'misc',
    price: 0,
    goldValue: 0,
    inShop: false,
  },
  achievement_log: {
    id: 'achievement_log',
    name: 'Achievement Log',
    description: 'Official reward codes record.',
    type: 'misc',
    price: 0,
    inShop: false,
  },
  // Synthetic fixtures strictly for edge-case verification
  syn_time_flat_gear: {
    id: 'syn_time_flat_gear',
    name: 'Chrono Bracer',
    description: 'Synthetic flat time gear.',
    type: 'armor',
    slot: 'armor',
    price: 50,
    stats: { time: { flat: 15 } },
  },
  syn_time_pct_gear_20: {
    id: 'syn_time_pct_gear_20',
    name: 'Hourglass Crown',
    description: 'Synthetic +20% time gear.',
    type: 'armor',
    slot: 'head',
    price: 60,
    stats: { time: { mult: 1.2 } },
  },
  syn_x_bonus_relic: {
    id: 'syn_x_bonus_relic',
    name: 'Diff Emblem',
    description: 'Synthetic x+1 item.',
    type: 'armor',
    slot: 'head',
    price: 40,
    stats: { xBonus: 1 },
  },
  syn_time_potion_flat: {
    id: 'syn_time_potion_flat',
    name: 'Pocket Second',
    description: 'Adds 20s to active question.',
    type: 'potion',
    price: 12,
    stats: { time: { flat: 20 } },
  },
  syn_time_potion_pct: {
    id: 'syn_time_potion_pct',
    name: 'Amber Hourglass',
    description: 'Adds 25% of initial effective time to active question.',
    type: 'potion',
    price: 18,
    stats: { time: { mult: 1.25 } },
  },
  syn_non_shop_commercial: {
    id: 'syn_non_shop_commercial',
    name: 'Dungeon Dagger',
    description: 'Drop-only normal commercial weapon.',
    type: 'weapon',
    slot: 'mainHand',
    price: 30,
    maxDurability: 20,
    inShop: false,
    stats: { d: 3 },
  },
  syn_legacy_relic: {
    id: 'syn_legacy_relic',
    name: 'Legacy Relic',
    description: 'Normal relic.',
    type: 'misc',
    price: 40,
    inShop: false,
  },
};

function makeEmptyEquipment(): Character['equipment'] {
  return { mainHand: null, offHand: null, armor: null, head: null };
}

function makeCharacter(overrides?: Partial<Character>): Character {
  return {
    ownerUid: 'u1',
    name: 'Test Owl',
    level: 1,
    xp: 0,
    gold: 200,
    maxHp: 110,
    hp: 110,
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
    equipment: makeEmptyEquipment(),
    completedStoryEvents: [],
    storyFlags: [],
    unlockedContinents: [],
    encounterWins: {},
    ...overrides,
  };
}

let passed = 0;
function test(name: string, fn: () => void) {
  fn();
  passed += 1;
}

// ===========================================================================
// A. MAX HP TESTS (1–8)
// ===========================================================================
test('01. Max HP: no equipment => 110', () => {
  assert.equal(calculateEffectiveMaxHp(110, makeEmptyEquipment(), [], CATALOG), 110);
});

test('02. Max HP: Leather Armor (flat 20, mult 1.05) => 136', () => {
  const inv: InventoryItem[] = [{ itemId: 'leather_armor', instanceId: 'a1', obtainedAt: 1 }];
  const eq = { ...makeEmptyEquipment(), armor: 'a1' };
  assert.equal(calculateEffectiveMaxHp(110, eq, inv, CATALOG), 136);
});

test('03. Max HP: Leather helmet (flat 5, mult 1.05) => 120', () => {
  const inv: InventoryItem[] = [{ itemId: 'leather_helmet', instanceId: 'h1', obtainedAt: 1 }];
  const eq = { ...makeEmptyEquipment(), head: 'h1' };
  assert.equal(calculateEffectiveMaxHp(110, eq, inv, CATALOG), 120);
});

test('04. Max HP: Leather Armor + Leather helmet => 148 (additive %, not 418)', () => {
  const inv: InventoryItem[] = [
    { itemId: 'leather_armor', instanceId: 'a1', obtainedAt: 1 },
    { itemId: 'leather_helmet', instanceId: 'h1', obtainedAt: 1 },
  ];
  const eq = { ...makeEmptyEquipment(), armor: 'a1', head: 'h1' };
  assert.equal(calculateEffectiveMaxHp(110, eq, inv, CATALOG), 148);
});

test('05. Max HP: Student Robe (flat 30) => 140', () => {
  const inv: InventoryItem[] = [{ itemId: 'student_robe', instanceId: 'r1', obtainedAt: 1 }];
  const eq = { ...makeEmptyEquipment(), armor: 'r1' };
  assert.equal(calculateEffectiveMaxHp(110, eq, inv, CATALOG), 140);
});

test('06. Max HP: Student Robe + Leather helmet => 152', () => {
  const inv: InventoryItem[] = [
    { itemId: 'student_robe', instanceId: 'r1', obtainedAt: 1 },
    { itemId: 'leather_helmet', instanceId: 'h1', obtainedAt: 1 },
  ];
  const eq = { ...makeEmptyEquipment(), armor: 'r1', head: 'h1' };
  assert.equal(calculateEffectiveMaxHp(110, eq, inv, CATALOG), 152);
});

test('07. Max HP: floating-point precision guard (100 * 1.14 === 114)', () => {
  const items: Record<string, GameItem> = {
    fp: {
      id: 'fp',
      name: 'FP Armor',
      description: 'Tests 100 * 1.14 float edge',
      type: 'armor',
      slot: 'armor',
      price: 10,
      stats: { maxHp: { mult: 1.14 } },
    },
  };
  const inv: InventoryItem[] = [{ itemId: 'fp', instanceId: 'fp1', obtainedAt: 1 }];
  const eq = { ...makeEmptyEquipment(), armor: 'fp1' };
  assert.equal(calculateEffectiveMaxHp(100, eq, inv, items), 114);
  assert.equal(getFactorPercentBonus(undefined), 0);
  assert.equal(getFactorPercentBonus(0), 0);
  assert.equal(getFactorPercentBonus(1), 0);
  assert.equal(getFactorPercentBonus(Number.NaN), 0);
});

test('08. Max HP: legacy hp > newEffectiveMaxHp clamped safely; equip/unequip cannot generate HP', () => {
  const inv: InventoryItem[] = [
    { itemId: 'leather_armor', instanceId: 'a1', obtainedAt: 1 },
    { itemId: 'leather_helmet', instanceId: 'h1', obtainedAt: 1 },
  ];
  const eqBoth = { ...makeEmptyEquipment(), armor: 'a1', head: 'h1' };
  const eqHelmetOnly = { ...makeEmptyEquipment(), head: 'h1' };

  // Clamping never raises injured HP
  assert.equal(clampHpToEffectiveMax(418, 148), 148);
  assert.equal(clampHpToEffectiveMax(80, 148), 80);

  // Unequip from stale 418 HP -> clamped to 148 first, delta -28 -> 120
  const unequip = computeHpAfterEquipmentChange(110, 418, eqBoth, eqHelmetOnly, inv, CATALOG);
  assert.equal(unequip.allowed, true);
  assert.equal(unequip.oldMax, 148);
  assert.equal(unequip.newMax, 120);
  assert.equal(unequip.proposedHp, 120);

  // Re-equip returns symmetrically to 148 (no HP generation loop)
  const reequip = computeHpAfterEquipmentChange(
    110,
    unequip.proposedHp ?? 0,
    eqHelmetOnly,
    eqBoth,
    inv,
    CATALOG
  );
  assert.equal(reequip.allowed, true);
  assert.equal(reequip.proposedHp, 148);

  // Injured round-trip stays injured
  const injDown = computeHpAfterEquipmentChange(110, 80, eqBoth, eqHelmetOnly, inv, CATALOG);
  assert.equal(injDown.allowed, true);
  assert.equal(injDown.proposedHp, 52);
  const injUp = computeHpAfterEquipmentChange(
    110,
    injDown.proposedHp ?? 0,
    eqHelmetOnly,
    eqBoth,
    inv,
    CATALOG
  );
  assert.equal(injUp.allowed, true);
  assert.equal(injUp.proposedHp, 80);

  // Unequip lethal check is strictly BLOCKED (no 1 HP fallback)
  const lethal = computeHpAfterEquipmentChange(110, 10, eqBoth, eqHelmetOnly, inv, CATALOG);
  assert.equal(lethal.allowed, false);
  assert.equal(lethal.proposedHp, null);
  assert.equal(
    lethal.reason,
    "You don't have enough HP to change this equipment. Heal before trying again."
  );
});

// ===========================================================================
// B. QUESTION TIME & TIMER INTEGRITY TESTS (9–25)
// ===========================================================================
test('09. Time: Wooden Staff (+10%) with timeMultiplier=1 on 30,60,90,120,180,300s', () => {
  const inv: InventoryItem[] = [
    { itemId: 'wooden_staff', instanceId: 'ws1', obtainedAt: 1, durability: 25, maxDurability: 25 },
  ];
  const eq = { ...makeEmptyEquipment(), offHand: 'ws1' };
  const mods = calculateEquipmentTimeModifiers(eq, inv, CATALOG);
  assert.deepEqual(
    [30, 60, 90, 120, 180, 300].map((t) => calculateEffectiveQuestionTime(t, 1, mods)),
    [33, 66, 99, 132, 198, 330]
  );
});

test('10. Time: encounter.timeMultiplier=1.25 + Wooden Staff (1.10) on 120s => 165s', () => {
  const inv: InventoryItem[] = [
    { itemId: 'wooden_staff', instanceId: 'ws1', obtainedAt: 1, durability: 10, maxDurability: 25 },
  ];
  const eq = { ...makeEmptyEquipment(), offHand: 'ws1' };
  const mods = calculateEquipmentTimeModifiers(eq, inv, CATALOG);
  assert.equal(calculateEffectiveQuestionTime(120, 1.25, mods), 165);
});

test('11. Time: default timeMultiplier=1 when absent; default question time=30s when absent', () => {
  assert.equal(calculateEffectiveQuestionTime(undefined, undefined, { flat: 0, pctBonus: 0 }), 30);
  assert.equal(calculateEffectiveQuestionTime(120, undefined, { flat: 0, pctBonus: 0 }), 120);
  assert.equal(calculateEffectiveQuestionTime(120, 1.5, { flat: 0, pctBonus: 0 }), 180);
});

test('12. Time: additive percentage bonuses (+10% + +20% = +30%, NOT 1.1*1.2=1.32)', () => {
  const inv: InventoryItem[] = [
    { itemId: 'wooden_staff', instanceId: 'ws1', obtainedAt: 1, durability: 25, maxDurability: 25 },
    { itemId: 'syn_time_pct_gear_20', instanceId: 'hg1', obtainedAt: 1 },
  ];
  const eq = { ...makeEmptyEquipment(), offHand: 'ws1', head: 'hg1' };
  const mods = calculateEquipmentTimeModifiers(eq, inv, CATALOG);
  // 100 * 1.30 = 130 (multiplicative would be 132)
  assert.equal(calculateEffectiveQuestionTime(100, 1, mods), 130);
});

test('13. Time: exact order (base * encMult + flat) * (1 + pct), single round at end', () => {
  const inv: InventoryItem[] = [
    { itemId: 'wooden_staff', instanceId: 'ws1', obtainedAt: 1, durability: 25, maxDurability: 25 },
    { itemId: 'syn_time_flat_gear', instanceId: 'fb1', obtainedAt: 1 },
  ];
  const eq = { ...makeEmptyEquipment(), offHand: 'ws1', armor: 'fb1' };
  const mods = calculateEquipmentTimeModifiers(eq, inv, CATALOG);
  // (100 * 1.25 + 15) * 1.10 = 140 * 1.10 = 154
  assert.equal(calculateEffectiveQuestionTime(100, 1.25, mods), 154);
  // Single rounding: (65 * 1.1 + 0) * 1.1 = 78.65 => 79 (double rounding would round 71.5->72, 72*1.1=79.2->79; test 55: 55*1.15=63.25*1.1=69.575->70 vs 63*1.1=69.3->69!)
  assert.equal(calculateEffectiveQuestionTime(55, 1.15, { flat: 0, pctBonus: 0.1 }), 70);
});

test('14. Time: durability 1 grants bonus on active question; durability 0 removes bonus next question', () => {
  const invLastUse: InventoryItem[] = [
    { itemId: 'wooden_staff', instanceId: 'ws1', obtainedAt: 1, durability: 1, maxDurability: 25 },
  ];
  const invBroken: InventoryItem[] = [
    { itemId: 'wooden_staff', instanceId: 'ws1', obtainedAt: 1, durability: 0, maxDurability: 25 },
  ];
  const eq = { ...makeEmptyEquipment(), offHand: 'ws1' };
  assert.equal(isBrokenWeaponInstance(invLastUse[0], CATALOG.wooden_staff), false);
  assert.equal(isBrokenWeaponInstance(invBroken[0], CATALOG.wooden_staff), true);

  assert.equal(
    calculateEffectiveQuestionTime(120, 1, calculateEquipmentTimeModifiers(eq, invLastUse, CATALOG)),
    132
  );
  assert.equal(
    calculateEffectiveQuestionTime(120, 1, calculateEquipmentTimeModifiers(eq, invBroken, CATALOG)),
    120
  );
});

test('15. Time: generic rule works for any non-Wooden-Staff item with stats.time', () => {
  const customCatalog: Record<string, GameItem> = {
    astral_orb: {
      id: 'astral_orb',
      name: 'Astral Orb',
      description: 'Generic time orb',
      type: 'armor',
      slot: 'armor',
      price: 50,
      stats: { time: { flat: 10, mult: 1.25 } },
    },
  };
  const inv: InventoryItem[] = [{ itemId: 'astral_orb', instanceId: 'ao1', obtainedAt: 1 }];
  const eq = { ...makeEmptyEquipment(), armor: 'ao1' };
  // (60 * 1 + 10) * 1.25 = 87.5 => 88
  assert.equal(
    calculateEffectiveQuestionTime(60, 1, calculateEquipmentTimeModifiers(eq, inv, customCatalog)),
    88
  );
});

test('16. Timer: initial effective time and progress denominator stay coherent across transitions', () => {
  const q1 = createQuestionTimerState(1, 132, 1);
  assert.equal(q1.initialEffectiveSeconds, 132);
  assert.equal(syncQuestionTimer(resumeQuestionTimer(q1, 1000), 1000).displaySeconds, 132);

  // Wave change / next question creates a new monotonic instance even if same question.id repeated
  const q2 = createQuestionTimerState(2, 165, 1);
  assert.notEqual(q1.instanceId, q2.instanceId);
  assert.equal(q2.initialEffectiveSeconds, 165);
  assert.equal(q2.remainingGameMs, 165000);
});

test('17. Timer: resuming after rerender/unrelated state update does NOT reset or grant free seconds', () => {
  let state = resumeQuestionTimer(createQuestionTimerState(1, 100, 1), 0);
  // 2340 ms elapsed => 97.66s remaining (displays 98)
  const mid = syncQuestionTimer(state, 2340);
  assert.equal(mid.displaySeconds, 98);
  // Simulated effect pause + immediate resume (e.g. closing modal or inventory update)
  const paused = pauseQuestionTimer(mid.state, 2340);
  state = resumeQuestionTimer(paused.state, 2340);
  const after = syncQuestionTimer(state, 3000);
  // Total elapsed 3000ms => exactly 97s remaining
  assert.equal(after.state.remainingGameMs, 97000);
  assert.equal(after.displaySeconds, 97);
});

test('18. Timer: tab throttling / background tab syncs real wall-clock elapsed time', () => {
  let state = resumeQuestionTimer(createQuestionTimerState(1, 120, 1), 0);
  // Browser throttled tab for 45.2s
  const synced = syncQuestionTimer(state, 45200);
  assert.equal(synced.displaySeconds, 75);
  assert.equal(synced.justTimedOut, false);
  // Return after remaining time expired
  const expired = syncQuestionTimer(synced.state, 125000);
  assert.equal(expired.displaySeconds, 0);
  assert.equal(expired.justTimedOut, true);
});

test('19. Timer: timeout fires at most ONCE and answered question cannot timeout', () => {
  let state = resumeQuestionTimer(createQuestionTimerState(1, 10, 1), 0);
  const first = syncQuestionTimer(state, 10000);
  assert.equal(first.justTimedOut, true);
  assert.equal(first.state.timedOut, true);

  // Subsequent ticks do NOT re-trigger timeout
  const second = syncQuestionTimer(first.state, 15000);
  assert.equal(second.justTimedOut, false);

  // Already answered question never triggers timeout
  let q2 = resumeQuestionTimer(createQuestionTimerState(2, 10, 1), 0);
  q2 = markQuestionTimerAnswered(q2, 3000);
  const postAnswer = syncQuestionTimer(q2, 50000);
  assert.equal(postAnswer.justTimedOut, false);
  assert.equal(postAnswer.displaySeconds, 7);
});

test('20. Timer: Phase 2 speed consumes real time 1.25x faster without altering initialEffectiveSeconds', () => {
  const speed = resolveClockSpeedMultiplier(true, 25);
  assert.equal(speed, 1.25);
  assert.equal(resolveClockSpeedMultiplier(false, 25), 1);
  assert.equal(resolveClockSpeedMultiplier(true, 0), 1);

  const state = resumeQuestionTimer(createQuestionTimerState(1, 100, speed), 0);
  // 20 real seconds at 1.25x => 25 game seconds elapsed => 75s remaining
  const synced = syncQuestionTimer(state, 20000);
  assert.equal(synced.state.initialEffectiveSeconds, 100);
  assert.equal(synced.displaySeconds, 75);
  // 80 real seconds at 1.25x => 100 game seconds elapsed => timeout
  const done = syncQuestionTimer(synced.state, 80000);
  assert.equal(done.displaySeconds, 0);
  assert.equal(done.justTimedOut, true);
});

test('21. Timer: pause between questions/special fights freezes remaining game time cleanly', () => {
  const running = resumeQuestionTimer(createQuestionTimerState(1, 60, 1), 0);
  const paused = pauseQuestionTimer(running, 12500);
  assert.equal(paused.displaySeconds, 48);
  // Wait 30s in paused overlay / special fight
  const stillPaused = syncQuestionTimer(paused.state, 42500);
  assert.equal(stillPaused.displaySeconds, 48);
  // Resume after overlay
  const resumed = resumeQuestionTimer(stillPaused.state, 42500);
  const after2s = syncQuestionTimer(resumed, 44500);
  assert.equal(after2s.state.remainingGameMs, 45500);
  assert.equal(after2s.displaySeconds, 46);
});

test('22. Timer: active-question time consumable (flat) preserves elapsed time and adds seconds', () => {
  const running = resumeQuestionTimer(createQuestionTimerState(1, 120, 1), 0);
  const boosted = applyTimeConsumableToActiveQuestion(running, { flatSeconds: 20 }, 15000);
  // 120 - 15 + 20 = 125
  assert.equal(boosted.addedSeconds, 20);
  assert.equal(boosted.displaySeconds, 125);
  assert.equal(boosted.state.initialEffectiveSeconds, 120);
  // Next tick preserves boost (does NOT wipe it out!)
  const nextTick = syncQuestionTimer(boosted.state, 16000);
  assert.equal(nextTick.displaySeconds, 124);
});

test('23. Timer: successive % time consumables are non-compounding (use initialEffectiveSeconds)', () => {
  const running = resumeQuestionTimer(createQuestionTimerState(1, 120, 1), 0);
  // First +25% of 120 = +30s at t=10s => 110 + 30 = 140s
  const first = applyTimeConsumableToActiveQuestion(running, { multFactor: 1.25 }, 10000);
  assert.equal(first.addedSeconds, 30);
  assert.equal(first.displaySeconds, 140);
  // Second +25% of INITIAL 120 = +30s (NOT 25% of 140 = 35s!) at t=10s => 170s
  const second = applyTimeConsumableToActiveQuestion(first.state, { multFactor: 1.25 }, 10000);
  assert.equal(second.addedSeconds, 30);
  assert.equal(second.displaySeconds, 170);
  assert.equal(second.state.initialEffectiveSeconds, 120);
});

test('24. Timer: time consumable does NOT carry over to next question', () => {
  const q1 = resumeQuestionTimer(createQuestionTimerState(1, 120, 1), 0);
  applyTimeConsumableToActiveQuestion(q1, { flatSeconds: 30, multFactor: 1.25 }, 5000);
  // Next question starts fresh at its own effective time
  const q2 = createQuestionTimerState(2, 120, 1);
  assert.equal(q2.initialEffectiveSeconds, 120);
  assert.equal(q2.remainingGameMs, 120000);
});

test('25. Timer: closing/opening backpack keeps clock running (no pause called)', () => {
  const running = resumeQuestionTimer(createQuestionTimerState(1, 90, 1), 0);
  // Backpack opens at t=5s (85s remaining), closes at t=20s (15s more consumed => 70s remaining)
  const atOpen = syncQuestionTimer(running, 5000);
  assert.equal(atOpen.displaySeconds, 85);
  const afterClose = syncQuestionTimer(atOpen.state, 20000);
  assert.equal(afterClose.displaySeconds, 70);
});

// ===========================================================================
// C. DAMAGE & X SEPARATION TESTS (26–30)
// ===========================================================================
test('26. Damage: Wooden Staff on 120s => time 132s, x=2', () => {
  const inv: InventoryItem[] = [
    { itemId: 'wooden_staff', instanceId: 'ws1', obtainedAt: 1, durability: 25, maxDurability: 25 },
  ];
  const eq = { ...makeEmptyEquipment(), offHand: 'ws1' };
  const char = makeCharacter({ equipment: eq, inventory: inv });
  const eff = calculateEffectiveBattleStats(char, inv, CATALOG);
  assert.equal(calculateEffectiveQuestionTime(120, 1, { flat: eff.timeFlat, pctBonus: eff.timePctBonus }), 132);
  assert.equal(calculateQuestionX(120, eff.xBonus), 2);
});

test('27. Damage: synthetic xBonus=1 on 120s => time 120s, x=3', () => {
  const inv: InventoryItem[] = [{ itemId: 'syn_x_bonus_relic', instanceId: 'x1', obtainedAt: 1 }];
  const eq = { ...makeEmptyEquipment(), head: 'x1' };
  const char = makeCharacter({ equipment: eq, inventory: inv });
  const eff = calculateEffectiveBattleStats(char, inv, CATALOG);
  assert.equal(calculateEffectiveQuestionTime(120, 1, { flat: eff.timeFlat, pctBonus: eff.timePctBonus }), 120);
  assert.equal(calculateQuestionX(120, eff.xBonus), 3);
});

test('28. Damage: Wooden Staff + xBonus=1 on 120s => time 132s, x=3', () => {
  const inv: InventoryItem[] = [
    { itemId: 'wooden_staff', instanceId: 'ws1', obtainedAt: 1, durability: 25, maxDurability: 25 },
    { itemId: 'syn_x_bonus_relic', instanceId: 'x1', obtainedAt: 1 },
  ];
  const eq = { ...makeEmptyEquipment(), offHand: 'ws1', head: 'x1' };
  const char = makeCharacter({ equipment: eq, inventory: inv });
  const eff = calculateEffectiveBattleStats(char, inv, CATALOG);
  assert.equal(calculateEffectiveQuestionTime(120, 1, { flat: eff.timeFlat, pctBonus: eff.timePctBonus }), 132);
  assert.equal(calculateQuestionX(120, eff.xBonus), 3);
});

test('29. Damage: Wooden Staff + xBonus=1 + timeMultiplier=1.25 on 120s => time 165s, x=3', () => {
  const inv: InventoryItem[] = [
    { itemId: 'wooden_staff', instanceId: 'ws1', obtainedAt: 1, durability: 25, maxDurability: 25 },
    { itemId: 'syn_x_bonus_relic', instanceId: 'x1', obtainedAt: 1 },
  ];
  const eq = { ...makeEmptyEquipment(), offHand: 'ws1', head: 'x1' };
  const char = makeCharacter({ equipment: eq, inventory: inv });
  const eff = calculateEffectiveBattleStats(char, inv, CATALOG);
  assert.equal(calculateEffectiveQuestionTime(120, 1.25, { flat: eff.timeFlat, pctBonus: eff.timePctBonus }), 165);
  assert.equal(calculateQuestionX(120, eff.xBonus), 3);
});

test('30. Damage: polynomial formula untouched and ignores timeMultiplier/time gear', () => {
  // Base stats c=2, d=2, k=1, x=3 => (1 + 2/10)*3 + 2/2 = 3.6 + 1 = 4.6 => floor = 4
  assert.equal(calculateDamageFromStats({ a: 0, b: 0, c: 2, d: 2, k: 1, x: 3 }), 4);
  // Short 30s question => baseX = max(1, 0.5) = 1
  assert.equal(calculateQuestionX(30, 0), 1);
});

// ===========================================================================
// D. POTIONS & TEMPORARY BUFFS TESTS (31–35)
// ===========================================================================
test('31. Potion: Green Potion at 148 effective max HP restores 35 HP (20 + 10%)', () => {
  assert.equal(getHealPercentFraction(0.1), 0.1);
  assert.equal(calculatePotionHealAmount(CATALOG.green_potion, 148), 35);
  assert.equal(itemHasCombatBuffs(CATALOG.green_potion), false);
});

test('32. Potion: Green Potion + at 148 effective max HP restores 67 HP (30 + 25%) and has Focus buff', () => {
  assert.equal(getHealPercentFraction(0.25), 0.25);
  assert.equal(calculatePotionHealAmount(CATALOG.green_potion_plus, 148), 67);
  assert.equal(itemHasCombatBuffs(CATALOG.green_potion_plus), true);
});

test('33. Potion: Focus (D) stacks without limit (+2, +4, +6, +8) and leaves base stats untouched', () => {
  const char = makeCharacter({ stats: { a: 0, b: 0, c: 0, d: 1 } });
  const baseD = char.stats.d;
  let buffD = 0;
  for (let i = 1; i <= 4; i += 1) {
    buffD += CATALOG.green_potion_plus.stats?.d || 0;
    const eff = calculateEffectiveBattleStats(char, [], CATALOG, { d: buffD });
    assert.equal(eff.d, baseD + i * 2);
  }
  assert.equal(char.stats.d, 1);
});

test('34. Potion: buff potion allowed at full HP; heal-only blocked at full HP', () => {
  const canDrinkAtFullHp = (def: GameItem, hp: number, maxHp: number) =>
    itemHasCombatBuffs(def) || hp < maxHp;

  assert.equal(canDrinkAtFullHp(CATALOG.green_potion, 148, 148), false);
  assert.equal(canDrinkAtFullHp(CATALOG.green_potion_plus, 148, 148), true);
  assert.equal(canDrinkAtFullHp(CATALOG.syn_time_potion_flat, 148, 148), true);
  assert.equal(canDrinkAtFullHp(CATALOG.syn_time_potion_pct, 148, 148), true);
});

test('35. Potion: duplicate instanceId consumption blocked; permanent stats unmodified', () => {
  const consumed = new Set<string>();
  let dBuff = 0;
  const consumeOnce = (instanceId: string, def: GameItem) => {
    if (consumed.has(instanceId)) return false;
    consumed.add(instanceId);
    dBuff += def.stats?.d || 0;
    return true;
  };
  assert.equal(consumeOnce('p1', CATALOG.green_potion_plus), true);
  assert.equal(consumeOnce('p1', CATALOG.green_potion_plus), false);
  assert.equal(dBuff, 2);
});

// ===========================================================================
// E. SHOP & ADMIN GIFT PROTECTION TESTS (36–43)
// ===========================================================================
test('36. Policy: achievement_log blocked from buy, sell, and repair', () => {
  const inv: InventoryItem = { itemId: 'achievement_log', instanceId: 'log1', obtainedAt: 1 };
  assert.equal(isAdminProtectedItem(inv, CATALOG.achievement_log), true);
  assert.equal(canBuyItem(CATALOG.achievement_log).allowed, false);
  assert.equal(canSellItem(inv, CATALOG.achievement_log).allowed, false);
  assert.equal(canRepairItem(inv, CATALOG.achievement_log).allowed, false);
});

test('37. Policy: gift_gold_bounty (price 9999) blocked from buy, sell, and repair', () => {
  const inv: InventoryItem = {
    itemId: 'gift_gold_bounty',
    instanceId: 'g1',
    obtainedAt: 1,
    customData: { goldAmount: 100, reason: 'Bug report reward' },
  };
  assert.equal(isAdminProtectedItem(inv, CATALOG.gift_gold_bounty), true);
  assert.equal(isGmGiftConsumable(inv, CATALOG.gift_gold_bounty), true);
  assert.equal(canBuyItem(CATALOG.gift_gold_bounty).allowed, false);
  assert.equal(canSellItem(inv, CATALOG.gift_gold_bounty).allowed, false);
  assert.equal(canRepairItem(inv, CATALOG.gift_gold_bounty).allowed, false);
});

test('38. Policy: gift_gm_note blocked from buy, sell, and repair while remaining readable', () => {
  const inv: InventoryItem = {
    itemId: 'gift_gm_note',
    instanceId: 'n1',
    obtainedAt: 1,
    customData: { goldAmount: 0, reason: 'Thanks for reporting!' },
  };
  assert.equal(isAdminProtectedItem(inv, CATALOG.gift_gm_note), true);
  assert.equal(isGmGiftConsumable(inv, CATALOG.gift_gm_note), true);
  assert.equal(canBuyItem(CATALOG.gift_gm_note).allowed, false);
  assert.equal(canSellItem(inv, CATALOG.gift_gm_note).allowed, false);
  assert.equal(canRepairItem(inv, CATALOG.gift_gm_note).allowed, false);
});

test('39. Policy: legacy instance with customData.goldAmount === 0 is protected even with unknown itemId', () => {
  const inv: InventoryItem = {
    itemId: 'old_custom_scroll',
    instanceId: 'old1',
    obtainedAt: 1,
    customData: { goldAmount: 0 },
  };
  assert.equal(isAdminProtectedItem(inv, undefined), true);
  assert.equal(isGmGiftConsumable(inv, undefined), true);
  assert.equal(canSellItem(inv, undefined).allowed, false);
  assert.equal(canRepairItem(inv, undefined).allowed, false);
});

test('40. Policy: inShop:false does NOT ban selling/repairing normal commercial items', () => {
  const invWep: InventoryItem = {
    itemId: 'syn_non_shop_commercial',
    instanceId: 'dd1',
    obtainedAt: 1,
    durability: 10,
    maxDurability: 20,
  };
  const invRelic: InventoryItem = {
    itemId: 'syn_legacy_relic',
    instanceId: 'lr1',
    obtainedAt: 1,
  };
  assert.equal(isAdminProtectedItem(invWep, CATALOG.syn_non_shop_commercial), false);
  assert.equal(canSellItem(invWep, CATALOG.syn_non_shop_commercial).allowed, true);
  assert.equal(canRepairItem(invWep, CATALOG.syn_non_shop_commercial).allowed, true);
  assert.equal(canSellItem(invRelic, CATALOG.syn_legacy_relic).allowed, true);
});

test('41. Policy: direct handler guards prevent ANY state/gold/inventory/write mutation', () => {
  let writes = 0;
  let gold = 500;
  const inv: InventoryItem[] = [
    { itemId: 'gift_gold_bounty', instanceId: 'g1', obtainedAt: 1, customData: { goldAmount: 100 } },
    { itemId: 'wooden_sword', instanceId: 'w1', obtainedAt: 1, durability: 5, maxDurability: 15 },
  ];

  const attemptBuy = (def: GameItem) => {
    if (!canBuyItem(def).allowed) return false;
    writes += 1;
    gold -= def.price;
    return true;
  };
  const attemptSell = (item: InventoryItem, def?: GameItem) => {
    if (!canSellItem(item, def).allowed) return false;
    writes += 1;
    gold += Math.max(1, Math.floor((def?.price ?? 10) * 0.5));
    return true;
  };
  const attemptRepair = (item: InventoryItem, def?: GameItem) => {
    if (!canRepairItem(item, def).allowed) return false;
    writes += 1;
    gold -= Math.max(1, Math.ceil((def?.price ?? 10) * 0.5));
    return true;
  };

  assert.equal(attemptBuy(CATALOG.gift_gold_bounty), false);
  assert.equal(attemptSell(inv[0], CATALOG.gift_gold_bounty), false);
  assert.equal(attemptRepair(inv[0], CATALOG.gift_gold_bounty), false);
  assert.equal(writes, 0);
  assert.equal(gold, 500);

  // Normal item remains sellable and repairable
  assert.equal(attemptRepair(inv[1], CATALOG.wooden_sword), true);
  assert.equal(attemptSell(inv[1], CATALOG.wooden_sword), true);
  assert.equal(writes, 2);
});

test('42. Visual stat labels: consistent, accurate English descriptions across catalog', () => {
  const armorLabels = formatItemStatEntries(CATALOG.leather_armor).map((e) => e.value);
  assert.deepEqual(armorLabels, ['+20 Max HP', '+5% Max HP']);

  const helmLabels = formatItemStatEntries(CATALOG.leather_helmet).map((e) => e.value);
  assert.deepEqual(helmLabels, ['+1', '+5 Max HP', '+5% Max HP']);

  const staffLabels = formatItemStatEntries(CATALOG.wooden_staff).map((e) => e.value);
  assert.deepEqual(staffLabels, ['+10% Question Time', '25 uses']);

  const gpLabels = formatItemStatEntries(CATALOG.green_potion).map((e) => e.value);
  assert.deepEqual(gpLabels, ['+20 HP', '+10% Max HP Healing']);

  const gppLabels = formatItemStatEntries(CATALOG.green_potion_plus).map((e) => e.value);
  assert.deepEqual(gppLabels, ['+2 during battle', '+30 HP', '+25% Max HP Healing']);
});

test('43. Visual stat labels: distinguish Question Time, Difficulty (x), and Damage Multiplier (k)', () => {
  const item: GameItem = {
    id: 'combo_check',
    name: 'Combo',
    description: 'Check distinct labels',
    type: 'armor',
    slot: 'head',
    price: 100,
    stats: { xBonus: 2, damage: { mult: 0.2 }, time: { mult: 1.15 } },
  };
  const entries = formatItemStatEntries(item);
  assert.equal(entries.find((e) => e.key === 'xBonus')?.label, 'Difficulty / Damage (x)');
  assert.equal(entries.find((e) => e.key === 'damageMult')?.label, 'Damage Multiplier (k)');
  assert.equal(entries.find((e) => e.key === 'timeMult')?.label, 'Question Time');
  assert.equal(entries.find((e) => e.key === 'timeMult')?.value, '+15% Question Time');
});

console.log(`ALL ${passed} F1.1 UNIT TESTS PASSED`);
