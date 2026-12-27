import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { Character, GameItem, InventoryItem } from '../../types/game';
import {
  calculateEffectiveBattleStats,
  calculatePotionHealAmount,
  clampHpToEffectiveMax,
  computeHpAfterEquipmentChange,
  INSUFFICIENT_HP_EQUIPMENT_CHANGE_MSG,
  itemHasCombatBuffs,
} from '../gameStats';
import {
  applyTimeConsumableToActiveQuestion,
  createQuestionTimerState,
  pauseQuestionTimer,
  resolveClockSpeedMultiplier,
  resolvePhase2SpeedPercent,
  resolveQuestionAction,
  resumeQuestionTimer,
  syncQuestionTimer,
  validateActiveQuestionForConsumable,
} from '../combatTimer';
import {
  canRepairItem,
  canSellItem,
  getEquippedSlotForInstance,
  isInstanceEquipped,
  UNEQUIP_BEFORE_SELL_MSG,
} from '../itemPolicy';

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
  cloth_tunic: {
    id: 'cloth_tunic',
    name: 'Cloth Tunic',
    description: 'No HP bonus.',
    type: 'armor',
    slot: 'armor',
    price: 5,
    stats: {},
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
  wooden_staff: {
    id: 'wooden_staff',
    name: 'Wooden Staff',
    description: 'Time staff.',
    type: 'weapon',
    slot: 'offHand',
    price: 15,
    maxDurability: 25,
    stats: { time: { flat: 0, mult: 1.1 } },
  },
  green_potion_plus: {
    id: 'green_potion_plus',
    name: 'Green Potion +',
    description: 'Restores health and boosts Focus.',
    type: 'potion',
    price: 17,
    stats: { heal: { flat: 30, mult: 0.25 }, d: 2 },
  },
  syn_time_flat: {
    id: 'syn_time_flat',
    name: 'Pocket Second',
    description: 'Adds 20s.',
    type: 'potion',
    price: 12,
    stats: { time: { flat: 20 } },
  },
  syn_time_pct: {
    id: 'syn_time_pct',
    name: 'Amber Hourglass',
    description: 'Adds 25%.',
    type: 'potion',
    price: 18,
    stats: { time: { mult: 1.25 } },
  },
  syn_drop_dagger: {
    id: 'syn_drop_dagger',
    name: 'Dungeon Dagger',
    description: 'Drop-only commercial weapon.',
    type: 'weapon',
    slot: 'mainHand',
    price: 30,
    maxDurability: 20,
    inShop: false,
    stats: { d: 3 },
  },
  achievement_log: {
    id: 'achievement_log',
    name: 'Achievement Log',
    description: 'Official reward codes record.',
    type: 'misc',
    price: 0,
    inShop: false,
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
};

function emptyEq(): Character['equipment'] {
  return { mainHand: null, offHand: null, armor: null, head: null };
}

function makeCharacter(overrides?: Partial<Character>): Character {
  return {
    ownerUid: 'u-r1',
    name: 'Test Hero',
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
    equipment: emptyEq(),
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
// R1-A — BLOCK LETHAL EQUIPMENT CHANGES (R1-01 .. R1-10)
// ===========================================================================
const bothInv: InventoryItem[] = [
  { itemId: 'leather_armor', instanceId: 'a1', obtainedAt: 1 },
  { itemId: 'leather_helmet', instanceId: 'h1', obtainedAt: 1 },
];
const eqBoth = { ...emptyEq(), armor: 'a1', head: 'h1' };
const eqNoArmor = { ...emptyEq(), head: 'h1' };
const eqNoHead = { ...emptyEq(), armor: 'a1' };

test('R1-01. Repro 5/148 removing Leather Armor is blocked with no 1 HP fallback', () => {
  const res = computeHpAfterEquipmentChange(110, 5, eqBoth, eqNoArmor, bothInv, CATALOG);
  assert.equal(res.allowed, false);
  assert.equal(res.oldMax, 148);
  assert.equal(res.newMax, 120);
  assert.equal(res.rawProposedHp, -23);
  assert.equal(res.proposedHp, null);
  assert.equal(res.reason, INSUFFICIENT_HP_EQUIPMENT_CHANGE_MSG);
});

test('R1-02. Repro 5/148 removing Leather helmet is blocked with no free HP', () => {
  const res = computeHpAfterEquipmentChange(110, 5, eqBoth, eqNoHead, bothInv, CATALOG);
  assert.equal(res.allowed, false);
  assert.equal(res.oldMax, 148);
  assert.equal(res.newMax, 136);
  assert.equal(res.rawProposedHp, -7);
  assert.equal(res.proposedHp, null);
});

test('R1-03. Full repro sequence from 5/148 yields 0 free HP gain', () => {
  let hp = 5;
  let eq: Character['equipment'] = eqBoth;
  const attempts: Character['equipment'][] = [eqNoArmor, eqNoHead, emptyEq()];
  for (const nextEq of attempts) {
    const res = computeHpAfterEquipmentChange(110, hp, eq, nextEq, bothInv, CATALOG);
    assert.equal(res.allowed, false);
    if (res.allowed && res.proposedHp !== null) {
      hp = res.proposedHp;
      eq = nextEq;
    }
  }
  assert.equal(hp, 5);
  assert.deepEqual(eq, eqBoth);
});

test('R1-04. Exact boundary 29/148 removing Leather Armor is allowed -> 1/120', () => {
  const res = computeHpAfterEquipmentChange(110, 29, eqBoth, eqNoArmor, bothInv, CATALOG);
  assert.equal(res.allowed, true);
  assert.equal(res.oldMax, 148);
  assert.equal(res.newMax, 120);
  assert.equal(res.proposedHp, 1);
});

test('R1-05. Exact boundary 28/148 removing Leather Armor is blocked (rawProposed 0)', () => {
  const res = computeHpAfterEquipmentChange(110, 28, eqBoth, eqNoArmor, bothInv, CATALOG);
  assert.equal(res.allowed, false);
  assert.equal(res.rawProposedHp, 0);
  assert.equal(res.proposedHp, null);
});

test('R1-06. Direct slot replacement reducing max HP lethally is blocked', () => {
  const inv: InventoryItem[] = [
    { itemId: 'student_robe', instanceId: 'r1', obtainedAt: 1 },
    { itemId: 'cloth_tunic', instanceId: 't1', obtainedAt: 1 },
  ];
  const res = computeHpAfterEquipmentChange(
    110,
    20,
    { ...emptyEq(), armor: 'r1' },
    { ...emptyEq(), armor: 't1' },
    inv,
    CATALOG
  );
  assert.equal(res.allowed, false);
  assert.equal(res.oldMax, 140);
  assert.equal(res.newMax, 110);
  assert.equal(res.rawProposedHp, -10);
  assert.equal(res.proposedHp, null);
});

test('R1-07. Direct slot replacement reducing max HP non-lethally succeeds symmetrically', () => {
  const inv: InventoryItem[] = [
    { itemId: 'student_robe', instanceId: 'r1', obtainedAt: 1 },
    { itemId: 'leather_armor', instanceId: 'a1', obtainedAt: 1 },
  ];
  const res = computeHpAfterEquipmentChange(
    110,
    50,
    { ...emptyEq(), armor: 'r1' },
    { ...emptyEq(), armor: 'a1' },
    inv,
    CATALOG
  );
  assert.equal(res.allowed, true);
  assert.equal(res.oldMax, 140);
  assert.equal(res.newMax, 136);
  assert.equal(res.proposedHp, 46);
});

test('R1-08. Legacy save 418/148 clamps cleanly to 148 and round-trips without inflation', () => {
  assert.equal(clampHpToEffectiveMax(418, 148), 148);
  const down = computeHpAfterEquipmentChange(110, 418, eqBoth, eqNoArmor, bothInv, CATALOG);
  assert.equal(down.allowed, true);
  assert.equal(down.proposedHp, 120);
  const up = computeHpAfterEquipmentChange(110, 120, eqNoArmor, eqBoth, bothInv, CATALOG);
  assert.equal(up.allowed, true);
  assert.equal(up.proposedHp, 148);
});

test('R1-09. Injured 80/148 and full 148/148 round-trips remain exact', () => {
  const iDown = computeHpAfterEquipmentChange(110, 80, eqBoth, eqNoArmor, bothInv, CATALOG);
  assert.equal(iDown.proposedHp, 52);
  const iUp = computeHpAfterEquipmentChange(110, 52, eqNoArmor, eqBoth, bothInv, CATALOG);
  assert.equal(iUp.proposedHp, 80);

  const fDown = computeHpAfterEquipmentChange(110, 148, eqBoth, eqNoArmor, bothInv, CATALOG);
  assert.equal(fDown.proposedHp, 120);
  const fUp = computeHpAfterEquipmentChange(110, 120, eqNoArmor, eqBoth, bothInv, CATALOG);
  assert.equal(fUp.proposedHp, 148);
});

test('R1-10. Equipping HP gear at 5/110 increases symmetrically and exposes exact English message', () => {
  const up = computeHpAfterEquipmentChange(110, 5, emptyEq(), eqNoArmor, bothInv, CATALOG);
  assert.equal(up.allowed, true);
  assert.equal(up.proposedHp, 15);
  const down = computeHpAfterEquipmentChange(110, 15, eqNoArmor, emptyEq(), bothInv, CATALOG);
  assert.equal(down.allowed, true);
  assert.equal(down.proposedHp, 5);
  assert.equal(
    INSUFFICIENT_HP_EQUIPMENT_CHANGE_MSG,
    "You don't have enough HP to change this equipment. Heal before trying again."
  );
});

// ===========================================================================
// R1-B — ATOMIC TIMER RESOLUTION (R1-11 .. R1-20)
// ===========================================================================
test('R1-11. Repro answer at 165,050ms on 165s question resolves strictly as timeout (-1)', () => {
  const running = resumeQuestionTimer(createQuestionTimerState(1, 165, 1), 0);
  const res = resolveQuestionAction(running, 2, 165050);
  assert.equal(res.accepted, true);
  assert.equal(res.reason, 'timeout');
  assert.equal(res.effectiveChoiceIndex, -1);
  assert.equal(res.displaySeconds, 0);
  assert.equal(res.state.timedOut, true);
  assert.equal(res.state.answered, true);
  assert.equal(res.state.resolution, 'timeout');
});

test('R1-12. Exact deadline 165,000ms resolves strictly as timeout (-1)', () => {
  const running = resumeQuestionTimer(createQuestionTimerState(1, 165, 1), 0);
  const res = resolveQuestionAction(running, 0, 165000);
  assert.equal(res.accepted, true);
  assert.equal(res.reason, 'timeout');
  assert.equal(res.effectiveChoiceIndex, -1);
});

test('R1-13. One millisecond before deadline (164,999ms) accepts valid answer', () => {
  const running = resumeQuestionTimer(createQuestionTimerState(1, 165, 1), 0);
  const res = resolveQuestionAction(running, 3, 164999);
  assert.equal(res.accepted, true);
  assert.equal(res.reason, 'answered');
  assert.equal(res.effectiveChoiceIndex, 3);
  assert.equal(res.state.timedOut, false);
  assert.equal(res.state.answered, true);
  assert.equal(res.state.resolution, 'answered');
});

test('R1-14. Repro click after justTimedOut detection (before processing) still resolves as timeout', () => {
  const running = resumeQuestionTimer(createQuestionTimerState(1, 165, 1), 0);
  const tick = syncQuestionTimer(running, 165010);
  assert.equal(tick.justTimedOut, true);
  assert.equal(tick.state.timedOut, true);
  assert.equal(tick.state.answered, false);

  const click = resolveQuestionAction(tick.state, 1, 165015);
  assert.equal(click.accepted, true);
  assert.equal(click.reason, 'timeout');
  assert.equal(click.effectiveChoiceIndex, -1);
  assert.equal(click.state.answered, true);
  assert.equal(click.state.resolution, 'timeout');
});

test('R1-15. Skip (-2) at or after deadline resolves strictly as timeout (-1)', () => {
  const running = resumeQuestionTimer(createQuestionTimerState(1, 30, 1), 0);
  const res = resolveQuestionAction(running, -2, 30001);
  assert.equal(res.accepted, true);
  assert.equal(res.reason, 'timeout');
  assert.equal(res.effectiveChoiceIndex, -1);
});

test('R1-16. Skip (-2) before deadline resolves as skipped (-2)', () => {
  const running = resumeQuestionTimer(createQuestionTimerState(1, 30, 1), 0);
  const res = resolveQuestionAction(running, -2, 12000);
  assert.equal(res.accepted, true);
  assert.equal(res.reason, 'skipped');
  assert.equal(res.effectiveChoiceIndex, -2);
  assert.equal(res.state.resolution, 'skipped');
});

test('R1-17. Duplicate timeout/answer after resolution is rejected (at-most-once)', () => {
  const running = resumeQuestionTimer(createQuestionTimerState(1, 30, 1), 0);
  const first = resolveQuestionAction(running, -1, 30500);
  assert.equal(first.accepted, true);
  assert.equal(first.reason, 'timeout');

  const secondTimeout = resolveQuestionAction(first.state, -1, 31000);
  const lateAnswer = resolveQuestionAction(first.state, 2, 31000);
  assert.equal(secondTimeout.accepted, false);
  assert.equal(secondTimeout.reason, 'already_resolved');
  assert.equal(lateAnswer.accepted, false);
  assert.equal(lateAnswer.reason, 'already_resolved');
});

test('R1-18. Premature timeout (-1) when time remains is rejected without closing question', () => {
  const running = resumeQuestionTimer(createQuestionTimerState(1, 30, 1), 0);
  const res = resolveQuestionAction(running, -1, 10000);
  assert.equal(res.accepted, false);
  assert.equal(res.reason, 'not_expired');
  assert.equal(res.state.answered, false);
  assert.equal(res.state.timedOut, false);
  assert.equal(res.displaySeconds, 20);
});

test('R1-19. Stale instanceId action cannot affect a newer question instance', () => {
  const q2 = resumeQuestionTimer(createQuestionTimerState(2, 60, 1), 1000);
  const res = resolveQuestionAction(q2, -1, 5000, { expectedInstanceId: 1 });
  assert.equal(res.accepted, false);
  assert.equal(res.reason, 'stale_instance');
  assert.equal(res.state.answered, false);
});

test('R1-20. Paused flag blocks click; resuming already-expired unresolved state stays timedOut', () => {
  const paused = pauseQuestionTimer(resumeQuestionTimer(createQuestionTimerState(1, 30, 1), 0), 5000);
  const blocked = resolveQuestionAction(paused.state, 1, 6000, { isPaused: true });
  assert.equal(blocked.accepted, false);
  assert.equal(blocked.reason, 'paused');

  const expiredTick = syncQuestionTimer(resumeQuestionTimer(createQuestionTimerState(2, 10, 1), 0), 12000);
  const resumed = resumeQuestionTimer(expiredTick.state, 15000);
  assert.equal(resumed.lastWallMs, null);
  assert.equal(resumed.timedOut, true);
  assert.equal(resumed.answered, false);
  const resolved = resolveQuestionAction(resumed, -1, 15000, { expectedInstanceId: 2 });
  assert.equal(resolved.accepted, true);
  assert.equal(resolved.reason, 'timeout');
});

// ===========================================================================
// R1-C — BLOCK CONSUMABLES AFTER DEADLINE (R1-21 .. R1-29)
// ===========================================================================
test('R1-21. Repro Green Potion + attempted at 165,050ms is blocked and flags expiration', () => {
  const running = resumeQuestionTimer(createQuestionTimerState(1, 165, 1), 0);
  const check = validateActiveQuestionForConsumable(running, 165050);
  assert.equal(check.allowed, false);
  assert.equal(check.expired, true);
  assert.equal(check.reason, 'expired');
  assert.equal(check.displaySeconds, 0);
  assert.equal(check.state.timedOut, true);
  assert.equal(check.state.lastWallMs, null);

  // Follow-up timeout resolves cleanly (never freezes)
  const timeout = resolveQuestionAction(check.state, -1, 165050, { expectedInstanceId: 1 });
  assert.equal(timeout.accepted, true);
  assert.equal(timeout.reason, 'timeout');
});

test('R1-22. Repro synthetic time.flat=20 after timedOut does NOT reactivate timer', () => {
  const running = resumeQuestionTimer(createQuestionTimerState(1, 30, 1), 0);
  const expired = syncQuestionTimer(running, 31000).state;
  const res = applyTimeConsumableToActiveQuestion(expired, { flatSeconds: 20 }, 31500);
  assert.equal(res.applied, false);
  assert.equal(res.expired, true);
  assert.equal(res.addedSeconds, 0);
  assert.equal(res.displaySeconds, 0);
  assert.equal(res.state.remainingGameMs, 0);
  assert.equal(res.state.lastWallMs, null);
  assert.equal(res.state.timedOut, true);
});

test('R1-23. Synthetic time.flat=20 at 165,050ms before tick is rejected and zeroes timer', () => {
  const running = resumeQuestionTimer(createQuestionTimerState(1, 165, 1), 0);
  const res = applyTimeConsumableToActiveQuestion(running, { flatSeconds: 20 }, 165050);
  assert.equal(res.applied, false);
  assert.equal(res.expired, true);
  assert.equal(res.addedSeconds, 0);
  assert.equal(res.displaySeconds, 0);
  assert.equal(res.state.lastWallMs, null);
});

test('R1-24. Synthetic time.mult=1.25 after deadline is rejected', () => {
  const running = resumeQuestionTimer(createQuestionTimerState(1, 120, 1), 0);
  const res = applyTimeConsumableToActiveQuestion(running, { multFactor: 1.25 }, 120000);
  assert.equal(res.applied, false);
  assert.equal(res.expired, true);
  assert.equal(res.addedSeconds, 0);
  assert.equal(res.displaySeconds, 0);
});

test('R1-25. Consumable on already-answered question is rejected as already_resolved', () => {
  const running = resumeQuestionTimer(createQuestionTimerState(1, 120, 1), 0);
  const resolved = resolveQuestionAction(running, 1, 5000).state;
  const res = applyTimeConsumableToActiveQuestion(resolved, { flatSeconds: 20 }, 6000);
  assert.equal(res.applied, false);
  assert.equal(res.reason, 'already_resolved');
  assert.equal(res.addedSeconds, 0);
});

test('R1-26. Consumable on inactive/paused (unexpired) question is blocked without false timeout', () => {
  const paused = pauseQuestionTimer(resumeQuestionTimer(createQuestionTimerState(1, 90, 1), 0), 10000);
  const check = validateActiveQuestionForConsumable(paused.state, 15000);
  assert.equal(check.allowed, false);
  assert.equal(check.expired, false);
  assert.equal(check.reason, 'inactive');
  assert.equal(check.displaySeconds, 80);
});

test('R1-27. Valid Green Potion + before deadline heals properly and keeps uncapped Focus stacking', () => {
  const running = resumeQuestionTimer(createQuestionTimerState(1, 120, 1), 0);
  const check = validateActiveQuestionForConsumable(running, 10000);
  assert.equal(check.allowed, true);
  assert.equal(itemHasCombatBuffs(CATALOG.green_potion_plus), true);
  assert.equal(calculatePotionHealAmount(CATALOG.green_potion_plus, 148), 67);

  const char = makeCharacter({ stats: { a: 0, b: 0, c: 0, d: 1 } });
  let dBuff = 0;
  for (let i = 1; i <= 3; i += 1) {
    dBuff += CATALOG.green_potion_plus.stats?.d || 0;
    assert.equal(calculateEffectiveBattleStats(char, [], CATALOG, { d: dBuff }).d, 1 + i * 2);
  }
});

test('R1-28. Valid time consumables apply cleanly and keep % non-compounding', () => {
  const running = resumeQuestionTimer(createQuestionTimerState(1, 120, 1), 0);
  const flatRes = applyTimeConsumableToActiveQuestion(running, { flatSeconds: 20 }, 20000);
  assert.equal(flatRes.applied, true);
  assert.equal(flatRes.addedSeconds, 20);
  assert.equal(flatRes.displaySeconds, 120);

  const pct1 = applyTimeConsumableToActiveQuestion(flatRes.state, { multFactor: 1.25 }, 20000);
  assert.equal(pct1.applied, true);
  assert.equal(pct1.addedSeconds, 30);
  assert.equal(pct1.displaySeconds, 150);

  const pct2 = applyTimeConsumableToActiveQuestion(pct1.state, { multFactor: 1.25 }, 20000);
  assert.equal(pct2.applied, true);
  assert.equal(pct2.addedSeconds, 30);
  assert.equal(pct2.displaySeconds, 180);
});

test('R1-29. Negative flat time dropping remainingMs to 0 safely expires without running at 0s', () => {
  const running = resumeQuestionTimer(createQuestionTimerState(1, 10, 1), 0);
  const res = applyTimeConsumableToActiveQuestion(running, { flatSeconds: -15 }, 2000);
  assert.equal(res.applied, true);
  assert.equal(res.expired, true);
  assert.equal(res.displaySeconds, 0);
  assert.equal(res.state.timedOut, true);
  assert.equal(res.state.lastWallMs, null);
});

// ===========================================================================
// R1-D — BLOCK SELLING EQUIPPED ITEMS BY INSTANCE ID (R1-30 .. R1-35)
// ===========================================================================
test('R1-30. Equipped Leather Armor is blocked from selling with exact required message', () => {
  const decision = canSellItem(bothInv[0], CATALOG.leather_armor, eqBoth);
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, UNEQUIP_BEFORE_SELL_MSG);
  assert.equal(UNEQUIP_BEFORE_SELL_MSG, 'Unequip this item before selling it.');
});

test('R1-31. Two Wooden Swords: equipped instance blocked, unequipped duplicate allowed', () => {
  const swordA: InventoryItem = { itemId: 'wooden_sword', instanceId: 'ws-eq', obtainedAt: 1, durability: 12, maxDurability: 15 };
  const swordB: InventoryItem = { itemId: 'wooden_sword', instanceId: 'ws-bag', obtainedAt: 2, durability: 15, maxDurability: 15 };
  const eq = { ...emptyEq(), mainHand: 'ws-eq' };

  assert.equal(canSellItem(swordA, CATALOG.wooden_sword, eq).allowed, false);
  assert.equal(canSellItem(swordB, CATALOG.wooden_sword, eq).allowed, true);
});

test('R1-32. Broken equipped weapon blocked from scrap sale; unequipped broken duplicate allowed', () => {
  const brokenEq: InventoryItem = { itemId: 'wooden_sword', instanceId: 'ws-b1', obtainedAt: 1, durability: 0, maxDurability: 15 };
  const brokenBag: InventoryItem = { itemId: 'wooden_sword', instanceId: 'ws-b2', obtainedAt: 2, durability: 0, maxDurability: 15 };
  const eq = { ...emptyEq(), mainHand: 'ws-b1' };

  assert.equal(canSellItem(brokenEq, CATALOG.wooden_sword, eq).allowed, false);
  assert.equal(canSellItem(brokenBag, CATALOG.wooden_sword, eq).allowed, true);
});

test('R1-33. Equipped non-broken weapon remains repairable', () => {
  const swordEq: InventoryItem = { itemId: 'wooden_sword', instanceId: 'ws-eq', obtainedAt: 1, durability: 5, maxDurability: 15 };
  assert.equal(canRepairItem(swordEq, CATALOG.wooden_sword).allowed, true);
});

test('R1-34. inShop:false commercial item allowed when unequipped; protected items stay blocked', () => {
  const dagger: InventoryItem = { itemId: 'syn_drop_dagger', instanceId: 'dd1', obtainedAt: 1, durability: 10, maxDurability: 20 };
  const eq = { ...emptyEq(), mainHand: 'dd1' };
  assert.equal(canSellItem(dagger, CATALOG.syn_drop_dagger, emptyEq()).allowed, true);
  assert.equal(canSellItem(dagger, CATALOG.syn_drop_dagger, eq).allowed, false);

  const log: InventoryItem = { itemId: 'achievement_log', instanceId: 'l1', obtainedAt: 1 };
  const bounty: InventoryItem = { itemId: 'gift_gold_bounty', instanceId: 'g1', obtainedAt: 1, customData: { goldAmount: 100 } };
  const note: InventoryItem = { itemId: 'gift_gm_note', instanceId: 'n1', obtainedAt: 1, customData: { goldAmount: 0 } };
  assert.equal(canSellItem(log, CATALOG.achievement_log, emptyEq()).allowed, false);
  assert.equal(canSellItem(bounty, CATALOG.gift_gold_bounty, emptyEq()).allowed, false);
  assert.equal(canSellItem(note, CATALOG.gift_gm_note, emptyEq()).allowed, false);
});

test('R1-35. Slot detection helpers match all 4 slots cleanly by instanceId', () => {
  const eq = { mainHand: 'm1', offHand: 'o1', armor: 'a1', head: 'h1' };
  assert.equal(getEquippedSlotForInstance('m1', eq), 'mainHand');
  assert.equal(getEquippedSlotForInstance('o1', eq), 'offHand');
  assert.equal(getEquippedSlotForInstance('a1', eq), 'armor');
  assert.equal(getEquippedSlotForInstance('h1', eq), 'head');
  assert.equal(getEquippedSlotForInstance('other', eq), null);
  assert.equal(isInstanceEquipped({ itemId: 'wooden_sword', instanceId: 'm1', obtainedAt: 1 }, eq), true);
  assert.equal(isInstanceEquipped({ itemId: 'wooden_sword', instanceId: 'x1', obtainedAt: 1 }, eq), false);
});

// ===========================================================================
// R1-E & R1-F & COHERENCE CHECKS (R1-36 .. R1-38)
// ===========================================================================
test('R1-36. Phase 2 speed percent preserves explicit 0% and defaults null/undefined to 25%', () => {
  assert.equal(resolvePhase2SpeedPercent(0), 0);
  assert.equal(resolvePhase2SpeedPercent(undefined), 25);
  assert.equal(resolvePhase2SpeedPercent(null), 25);
  assert.equal(resolvePhase2SpeedPercent(-10), 0);
  assert.equal(resolvePhase2SpeedPercent(40), 40);

  assert.equal(resolveClockSpeedMultiplier(true, 0), 1);
  assert.equal(resolveClockSpeedMultiplier(true, undefined), 1.25);
  assert.equal(resolveClockSpeedMultiplier(true, null), 1.25);
  assert.equal(resolveClockSpeedMultiplier(true, 40), 1.4);
  assert.equal(resolveClockSpeedMultiplier(false, 40), 1);
});

test('R1-37. Phase 2 accelerated clock (1.25x) enforces atomic deadline accurately', () => {
  const speed = resolveClockSpeedMultiplier(true, 25);
  const running = resumeQuestionTimer(createQuestionTimerState(1, 165, speed), 0);
  // 131,999 * 1.25 = 164,998.75ms < 165,000ms => valid
  const before = resolveQuestionAction(running, 0, 131999);
  assert.equal(before.accepted, true);
  assert.equal(before.reason, 'answered');
  // 132,001 * 1.25 = 165,001.25ms >= 165,000ms => timeout
  const after = resolveQuestionAction(running, 0, 132001);
  assert.equal(after.accepted, true);
  assert.equal(after.reason, 'timeout');
  assert.equal(after.effectiveChoiceIndex, -1);
});

test('R1-38. Static integration coherence checks and unused prompt file deletion', () => {
  const root = process.cwd();
  const playClient = fs.readFileSync(path.join(root, 'src/app/play/PlayClient.tsx'), 'utf8');
  assert.equal(playClient.includes('phase2TimeSpeedPercent || 25'), false);
  assert.equal(playClient.includes('resolvePhase2SpeedPercent('), true);

  const shopPage = fs.readFileSync(path.join(root, 'src/app/shop/page.tsx'), 'utf8');
  assert.equal(shopPage.includes('automatically unequip'), false);
  assert.equal(shopPage.includes('canSellItem(invItem, def, character.equipment)'), true);

  const charPage = fs.readFileSync(path.join(root, 'src/app/character/page.tsx'), 'utf8');
  assert.equal(charPage.includes('Your HP will be set to 1 instead'), false);
  assert.equal(charPage.includes('canSellItem(item, def, char.equipment)'), true);

  const battleHook = fs.readFileSync(path.join(root, 'src/app/play/hooks/useBattle.ts'), 'utf8');
  assert.equal(battleHook.includes('setTimeout(() => handleAnswerRef.current(-1), 0)'), false);
  assert.equal(battleHook.includes('resolveQuestionAction('), true);
  assert.equal(battleHook.includes('validateActiveQuestionForConsumable('), true);

  const pastePath = path.join(root, 'public/assets/aistudio/Paste_December_27__2026_-_12_26AM_c5b17619');
  assert.equal(fs.existsSync(pastePath), false);
});

console.log(`ALL ${passed} F1.1-R1 REGRESSION TESTS PASSED`);
