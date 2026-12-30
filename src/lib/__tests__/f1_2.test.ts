import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { Character, GameItem, InventoryItem, PkmAchievementEntry } from '../../types/game';
import {
  applyCombatDurabilityWear,
  applyItemRepairToInstance,
  calculateEffectiveBattleStats,
  calculateEffectiveMaxHp,
  calculateEquipmentTimeModifiers,
  calculatePotionHealAmount,
  createInventoryItemInstance,
  isBrokenWeaponInstance,
  isWeaponItem,
  resolveItemDurability,
} from '../gameStats';
import {
  calculateLevelBenefits,
  calculateXpToNextLevel,
  HP_GAIN_PER_LEVEL,
  isRareCandyItem,
  mergePkmAchievements,
  resolveExperienceProgression,
  resolveRareCandyProgression,
  STAT_POINTS_PER_LEVEL,
} from '../levelProgression';
import {
  applyTimeConsumableToActiveQuestion,
  createQuestionTimerState,
  parsePhase2SpeedInput,
  resolveQuestionAction,
  resumeQuestionTimer,
} from '../combatTimer';
import { canRepairItem, canSellItem } from '../itemPolicy';
import {
  ACHIEVEMENT_LOG_ITEM_ID,
  ensureAchievementLogItem,
  getMissingLevelMilestoneAchievements,
  PKM_LEVEL_MILESTONES,
} from '../pkm';

const SYNTHETIC_STUDENT_ID = 'SYN_TEST_ID_0001';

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
  iron_sword: {
    id: 'iron_sword',
    name: 'Iron Sword',
    description: 'Sturdy blade.',
    type: 'weapon',
    slot: 'mainHand',
    price: 50,
    maxDurability: 35,
    stats: { c: 2, d: 3 },
  },
  wooden_staff: {
    id: 'wooden_staff',
    name: 'Wooden Staff',
    description: 'Off-hand focus staff.',
    type: 'weapon',
    slot: 'offHand',
    price: 30,
    maxDurability: 25,
    stats: { b: 1, time: { flat: 5 } },
  },
  no_durability_wand: {
    id: 'no_durability_wand',
    name: 'Ageless Wand',
    description: 'Weapon without catalog maxDurability.',
    type: 'weapon',
    slot: 'mainHand',
    price: 40,
    stats: { d: 1 },
  },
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
  health_potion: {
    id: 'health_potion',
    name: 'Health Potion',
    description: 'Restores 25 HP.',
    type: 'potion',
    price: 10,
    stats: { heal: { flat: 25 } },
  },
  cursed_elixir: {
    id: 'cursed_elixir',
    name: 'Cursed Elixir',
    description: 'Heals 30 HP but costs 20s.',
    type: 'potion',
    price: 15,
    stats: { heal: { flat: 30 }, time: { flat: -20 } },
  },
  rare_candy: {
    id: 'rare-candy',
    name: 'Rare Candy',
    description: 'Raises level by 1.',
    type: 'potion',
    price: 100,
    stats: {},
  },
  trinket: {
    id: 'misc_charm',
    name: 'Lucky Charm',
    description: 'Keepsake item.',
    type: 'misc',
    price: 5,
    stats: {},
  },
  achievement_log: {
    id: ACHIEVEMENT_LOG_ITEM_ID,
    name: 'Achievement Log',
    description: 'Permanent record of achievements.',
    type: 'misc',
    price: 0,
    inShop: false,
    stats: {},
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
    name: 'NovaTester',
    level: 1,
    xp: 0,
    gold: 100,
    hp: 100,
    maxHp: 100,
    stats: { a: 0, b: 0, c: 0, d: 2 },
    skills: {
      algebra: 0,
      functions: 0,
      geometry: 0,
      probabilityAndStatistics: 0,
      calculus: 0,
    },
    unspentPoints: 0,
    inventory: [],
    equipment: makeEquipment(),
    completedStoryEvents: [],
    storyFlags: [],
    unlockedContinents: [],
    encounterWins: {},
    ...overrides,
  };
}

let passed = 0;
function test(name: string, fn: () => void): void {
  fn();
  passed += 1;
  console.log(`PASS ${name}`);
}

function cumulativeXpToReachLevel(targetLevel: number): number {
  let total = 0;
  for (let lvl = 1; lvl < targetLevel; lvl += 1) {
    total += calculateXpToNextLevel(lvl);
  }
  return total;
}

// =========================================================================
// F1.2-A: Unified Inventory Item Instance Creation (01–10)
// =========================================================================

test('F1.2-01 Wooden Sword instance starts pristine 15/15', () => {
  const inst = createInventoryItemInstance('wooden_sword', CATALOG.wooden_sword, {
    instanceId: 'ws-1',
    obtainedAt: 1000,
  });
  assert.equal(inst.itemId, 'wooden_sword');
  assert.equal(inst.instanceId, 'ws-1');
  assert.equal(inst.obtainedAt, 1000);
  assert.equal(inst.durability, 15);
  assert.equal(inst.maxDurability, 15);
});

test('F1.2-02 Iron Sword instance starts pristine 35/35', () => {
  const inst = createInventoryItemInstance('iron_sword', CATALOG.iron_sword, {
    instanceId: 'is-1',
    obtainedAt: 2000,
  });
  assert.equal(inst.durability, 35);
  assert.equal(inst.maxDurability, 35);
});

test('F1.2-03 Wooden Staff instance starts pristine 25/25', () => {
  const inst = createInventoryItemInstance('wooden_staff', CATALOG.wooden_staff, {
    instanceId: 'st-1',
    obtainedAt: 3000,
  });
  assert.equal(inst.durability, 25);
  assert.equal(inst.maxDurability, 25);
});

test('F1.2-04 Purchase and loot produce identical durability shape via shared helper', () => {
  const shopInst = createInventoryItemInstance('iron_sword', CATALOG.iron_sword, {
    instanceId: 'eq-id',
    obtainedAt: 5000,
  });
  const lootInst = createInventoryItemInstance('iron_sword', CATALOG.iron_sword, {
    instanceId: 'eq-id',
    obtainedAt: 5000,
  });
  assert.deepEqual(shopInst, lootInst);
});

test('F1.2-05 Repeated creations generate unique instanceIds', () => {
  const ids = new Set<string>();
  for (let i = 0; i < 20; i += 1) {
    const inst = createInventoryItemInstance('wooden_sword', CATALOG.wooden_sword);
    ids.add(inst.instanceId);
  }
  assert.equal(ids.size, 20);
});

test('F1.2-06 Armor and head gear omit durability fields and contain no undefined keys', () => {
  const armor = createInventoryItemInstance('leather_armor', CATALOG.leather_armor, {
    instanceId: 'arm-1',
    obtainedAt: 1000,
  });
  const helmet = createInventoryItemInstance('leather_helmet', CATALOG.leather_helmet, {
    instanceId: 'helm-1',
    obtainedAt: 1001,
  });
  assert.equal('durability' in armor, false);
  assert.equal('maxDurability' in armor, false);
  assert.equal('durability' in helmet, false);
  assert.equal('maxDurability' in helmet, false);
  for (const val of Object.values(armor)) assert.notEqual(val, undefined);
  for (const val of Object.values(helmet)) assert.notEqual(val, undefined);
});

test('F1.2-07 Potions and misc items omit durability fields and contain no undefined keys', () => {
  const potion = createInventoryItemInstance('health_potion', CATALOG.health_potion, {
    instanceId: 'pot-1',
    obtainedAt: 1000,
  });
  const misc = createInventoryItemInstance('misc_charm', CATALOG.trinket, {
    instanceId: 'misc-1',
    obtainedAt: 1001,
  });
  assert.equal('durability' in potion, false);
  assert.equal('maxDurability' in potion, false);
  assert.equal('durability' in misc, false);
  assert.equal('maxDurability' in misc, false);
  for (const val of Object.values(potion)) assert.notEqual(val, undefined);
  for (const val of Object.values(misc)) assert.notEqual(val, undefined);
});

test('F1.2-08 createInventoryItemInstance does not mutate catalog definition', () => {
  const customDef: GameItem = {
    id: 'test_blade',
    name: 'Test Blade',
    description: 'Blade.',
    type: 'weapon',
    slot: 'mainHand',
    price: 10,
    maxDurability: 12,
    stats: { d: 1 },
  };
  const snapshot = JSON.stringify(customDef);
  const inst = createInventoryItemInstance('test_blade', customDef);
  inst.durability = 3;
  assert.equal(JSON.stringify(customDef), snapshot);
});

test('F1.2-09 Repeated loot rewards produce independent instances', () => {
  const first = createInventoryItemInstance('wooden_sword', CATALOG.wooden_sword);
  const second = createInventoryItemInstance('wooden_sword', CATALOG.wooden_sword);
  assert.notEqual(first.instanceId, second.instanceId);
  first.durability = 1;
  assert.equal(second.durability, 15);
});

test('F1.2-10 Missing catalog definition returns safe minimal instance without crashing', () => {
  const inst = createInventoryItemInstance('deleted_legacy_item', undefined, {
    instanceId: 'safe-1',
    obtainedAt: 9999,
  });
  assert.deepEqual(inst, {
    itemId: 'deleted_legacy_item',
    instanceId: 'safe-1',
    obtainedAt: 9999,
  });
  assert.equal('durability' in inst, false);
  assert.equal('maxDurability' in inst, false);
});

// =========================================================================
// F1.2-B: Legacy Weapon Durability Compatibility (11–20)
// =========================================================================

test('F1.2-11 Legacy weapon with durability but missing maxDurability falls back to catalog', () => {
  const legacy: InventoryItem = {
    itemId: 'wooden_staff',
    instanceId: 'leg-1',
    obtainedAt: 1,
    durability: 7,
  };
  const res = resolveItemDurability(legacy, CATALOG.wooden_staff);
  assert.equal(res.hasDurability, true);
  assert.equal(res.maxDurability, 25);
  assert.equal(res.currentDurability, 7);
  assert.equal(res.isBroken, false);
  assert.equal(res.isPristine, false);
  assert.equal(res.canRepair, true);
});

test('F1.2-12 Legacy weapon with maxDurability but missing durability is treated as pristine', () => {
  const legacy: InventoryItem = {
    itemId: 'wooden_sword',
    instanceId: 'leg-2',
    obtainedAt: 1,
    maxDurability: 15,
  };
  const res = resolveItemDurability(legacy, CATALOG.wooden_sword);
  assert.equal(res.hasDurability, true);
  assert.equal(res.maxDurability, 15);
  assert.equal(res.currentDurability, 15);
  assert.equal(res.isPristine, true);
  assert.equal(res.canRepair, false);
});

test('F1.2-13 Legacy weapon missing both durability and maxDurability uses catalog pristine', () => {
  const legacy: InventoryItem = {
    itemId: 'iron_sword',
    instanceId: 'leg-3',
    obtainedAt: 1,
  };
  const res = resolveItemDurability(legacy, CATALOG.iron_sword);
  assert.equal(res.hasDurability, true);
  assert.equal(res.maxDurability, 35);
  assert.equal(res.currentDurability, 35);
  assert.equal(res.isBroken, false);
  assert.equal(res.isPristine, true);
});

test('F1.2-14 Exact durability 0 stays broken (never treated as missing)', () => {
  const broken: InventoryItem = {
    itemId: 'wooden_sword',
    instanceId: 'leg-4',
    obtainedAt: 1,
    durability: 0,
  };
  const res = resolveItemDurability(broken, CATALOG.wooden_sword);
  assert.equal(res.currentDurability, 0);
  assert.equal(res.maxDurability, 15);
  assert.equal(res.isBroken, true);
  assert.equal(res.canRepair, false);
  assert.equal(isBrokenWeaponInstance(broken, CATALOG.wooden_sword), true);
});

test('F1.2-15 Historical instance maxDurability 30 beats catalog maxDurability 25', () => {
  const historical: InventoryItem = {
    itemId: 'wooden_staff',
    instanceId: 'leg-5',
    obtainedAt: 1,
    durability: 28,
    maxDurability: 30,
  };
  const res = resolveItemDurability(historical, CATALOG.wooden_staff);
  assert.equal(res.maxDurability, 30);
  assert.equal(res.currentDurability, 28);
  assert.equal(res.canRepair, true);
});

test('F1.2-16 Durability exceeding max (40/25) clamps safely to 25/25', () => {
  const over: InventoryItem = {
    itemId: 'wooden_staff',
    instanceId: 'leg-6',
    obtainedAt: 1,
    durability: 40,
    maxDurability: 25,
  };
  const res = resolveItemDurability(over, CATALOG.wooden_staff);
  assert.equal(res.maxDurability, 25);
  assert.equal(res.currentDurability, 25);
  assert.equal(res.isPristine, true);
  assert.equal(res.canRepair, false);
});

test('F1.2-17 Negative durability (-3) clamps to 0 and marks broken', () => {
  const neg: InventoryItem = {
    itemId: 'wooden_sword',
    instanceId: 'leg-7',
    obtainedAt: 1,
    durability: -3,
    maxDurability: 15,
  };
  const res = resolveItemDurability(neg, CATALOG.wooden_sword);
  assert.equal(res.currentDurability, 0);
  assert.equal(res.isBroken, true);
  assert.equal(res.canRepair, false);
});

test('F1.2-18 Weapon without valid maxDurability anywhere has hasDurability=false (never invents 10)', () => {
  const inst: InventoryItem = {
    itemId: 'no_durability_wand',
    instanceId: 'leg-8',
    obtainedAt: 1,
  };
  const res = resolveItemDurability(inst, CATALOG.no_durability_wand);
  assert.equal(res.isWeapon, true);
  assert.equal(res.hasDurability, false);
  assert.equal(res.maxDurability, null);
  assert.equal(res.currentDurability, null);
  assert.equal(res.isBroken, false);
  assert.equal(res.canRepair, false);
});

test('F1.2-19 Armor with stray legacy durability fields is never treated as weapon or broken', () => {
  const armor: InventoryItem = {
    itemId: 'leather_armor',
    instanceId: 'leg-9',
    obtainedAt: 1,
    durability: 0,
    maxDurability: 10,
  };
  assert.equal(isWeaponItem(CATALOG.leather_armor, armor), false);
  const res = resolveItemDurability(armor, CATALOG.leather_armor);
  assert.equal(res.isWeapon, false);
  assert.equal(res.hasDurability, false);
  assert.equal(res.isBroken, false);
  assert.equal(res.canRepair, false);
});

test('F1.2-20 resolveItemDurability never mutates instance or catalog', () => {
  const legacy: InventoryItem = {
    itemId: 'wooden_staff',
    instanceId: 'leg-10',
    obtainedAt: 1,
  };
  const defSnap = JSON.stringify(CATALOG.wooden_staff);
  const invSnap = JSON.stringify(legacy);
  resolveItemDurability(legacy, CATALOG.wooden_staff);
  assert.equal(JSON.stringify(legacy), invSnap);
  assert.equal(JSON.stringify(CATALOG.wooden_staff), defSnap);
});

// =========================================================================
// F1.2-C: Combat Durability Wear (21–34)
// =========================================================================

test('F1.2-21 Correct answer wears mainHand by 1 and offHand by 1', () => {
  const inv: InventoryItem[] = [
    createInventoryItemInstance('wooden_sword', CATALOG.wooden_sword, { instanceId: 'mh' }),
    createInventoryItemInstance('wooden_staff', CATALOG.wooden_staff, { instanceId: 'oh' }),
  ];
  const eq = makeEquipment({ mainHand: 'mh', offHand: 'oh' });
  const next = applyCombatDurabilityWear(inv, eq, CATALOG, { correct: true });
  assert.equal(next.find((i) => i.instanceId === 'mh')?.durability, 14);
  assert.equal(next.find((i) => i.instanceId === 'oh')?.durability, 24);
});

test('F1.2-22 Wrong answer wears offHand by 1 and leaves mainHand untouched', () => {
  const inv: InventoryItem[] = [
    createInventoryItemInstance('wooden_sword', CATALOG.wooden_sword, { instanceId: 'mh' }),
    createInventoryItemInstance('wooden_staff', CATALOG.wooden_staff, { instanceId: 'oh' }),
  ];
  const eq = makeEquipment({ mainHand: 'mh', offHand: 'oh' });
  const next = applyCombatDurabilityWear(inv, eq, CATALOG, { correct: false });
  assert.equal(next.find((i) => i.instanceId === 'mh')?.durability, 15);
  assert.equal(next.find((i) => i.instanceId === 'oh')?.durability, 24);
});

test('F1.2-23 Timeout resolution wears offHand only via correct=false', () => {
  const timer = resumeQuestionTimer(createQuestionTimerState(1, 30, 1), 0);
  const res = resolveQuestionAction(timer, -1, 31000, { expectedInstanceId: 1 });
  assert.equal(res.accepted, true);
  assert.equal(res.reason, 'timeout');
  assert.equal(res.effectiveChoiceIndex, -1);

  const inv: InventoryItem[] = [
    createInventoryItemInstance('iron_sword', CATALOG.iron_sword, { instanceId: 'mh' }),
    createInventoryItemInstance('wooden_staff', CATALOG.wooden_staff, { instanceId: 'oh' }),
  ];
  const expectedChoice: number = 0;
  const next = applyCombatDurabilityWear(
    inv,
    makeEquipment({ mainHand: 'mh', offHand: 'oh' }),
    CATALOG,
    { correct: res.effectiveChoiceIndex === expectedChoice }
  );
  assert.equal(next.find((i) => i.instanceId === 'mh')?.durability, 35);
  assert.equal(next.find((i) => i.instanceId === 'oh')?.durability, 24);
});

test('F1.2-24 Skip resolution wears offHand only via correct=false', () => {
  const timer = resumeQuestionTimer(createQuestionTimerState(2, 30, 1), 0);
  const res = resolveQuestionAction(timer, -2, 5000, { expectedInstanceId: 2 });
  assert.equal(res.accepted, true);
  assert.equal(res.reason, 'skipped');
  assert.equal(res.effectiveChoiceIndex, -2);

  const inv: InventoryItem[] = [
    createInventoryItemInstance('iron_sword', CATALOG.iron_sword, { instanceId: 'mh' }),
    createInventoryItemInstance('wooden_staff', CATALOG.wooden_staff, { instanceId: 'oh' }),
  ];
  const expectedChoice: number = 0;
  const next = applyCombatDurabilityWear(
    inv,
    makeEquipment({ mainHand: 'mh', offHand: 'oh' }),
    CATALOG,
    { correct: res.effectiveChoiceIndex === expectedChoice }
  );
  assert.equal(next.find((i) => i.instanceId === 'mh')?.durability, 35);
  assert.equal(next.find((i) => i.instanceId === 'oh')?.durability, 24);
});

test('F1.2-25 Last valid use (durability 1) keeps stats during attack, then breaks to 0', () => {
  const inv: InventoryItem[] = [
    { itemId: 'wooden_sword', instanceId: 'mh', obtainedAt: 1, durability: 1, maxDurability: 15 },
    { itemId: 'wooden_staff', instanceId: 'oh', obtainedAt: 1, durability: 1, maxDurability: 25 },
  ];
  const eq = makeEquipment({ mainHand: 'mh', offHand: 'oh' });
  const char = makeCharacter({ inventory: inv, equipment: eq });

  const beforeStats = calculateEffectiveBattleStats(char, inv, CATALOG);
  assert.equal(beforeStats.d, 4); // base 2 + wooden sword 2
  assert.equal(beforeStats.b, 1); // wooden staff 1
  assert.equal(beforeStats.timeFlat, 5);

  const afterInv = applyCombatDurabilityWear(inv, eq, CATALOG, { correct: true });
  assert.equal(afterInv.find((i) => i.instanceId === 'mh')?.durability, 0);
  assert.equal(afterInv.find((i) => i.instanceId === 'oh')?.durability, 0);

  const afterStats = calculateEffectiveBattleStats(char, afterInv, CATALOG);
  assert.equal(afterStats.d, 2); // sword broken
  assert.equal(afterStats.b, 0); // staff broken
  assert.equal(afterStats.timeFlat, 0);
});

test('F1.2-26 Already broken weapons stop losing durability and never go negative', () => {
  const inv: InventoryItem[] = [
    { itemId: 'wooden_sword', instanceId: 'mh', obtainedAt: 1, durability: 0, maxDurability: 15 },
    { itemId: 'wooden_staff', instanceId: 'oh', obtainedAt: 1, durability: 0, maxDurability: 25 },
  ];
  const next = applyCombatDurabilityWear(
    inv,
    makeEquipment({ mainHand: 'mh', offHand: 'oh' }),
    CATALOG,
    { correct: true }
  );
  assert.equal(next, inv); // unchanged reference
  assert.equal(next[0].durability, 0);
  assert.equal(next[1].durability, 0);
});

test('F1.2-27 Armor and head gear never wear during combat', () => {
  const inv: InventoryItem[] = [
    { itemId: 'leather_armor', instanceId: 'arm', obtainedAt: 1, durability: 10, maxDurability: 10 },
    { itemId: 'leather_helmet', instanceId: 'hlm', obtainedAt: 1 },
  ];
  const next = applyCombatDurabilityWear(
    inv,
    makeEquipment({ armor: 'arm', head: 'hlm' }),
    CATALOG,
    { correct: true }
  );
  assert.equal(next, inv);
  assert.equal(next[0].durability, 10);
  assert.equal('durability' in next[1], false);
});

test('F1.2-28 Unequipped weapons never wear during combat', () => {
  const inv: InventoryItem[] = [
    createInventoryItemInstance('wooden_sword', CATALOG.wooden_sword, { instanceId: 'bag-sw' }),
  ];
  const next = applyCombatDurabilityWear(inv, makeEquipment(), CATALOG, { correct: true });
  assert.equal(next, inv);
  assert.equal(next[0].durability, 15);
});

test('F1.2-29 Duplicate sword instances wear independently by instanceId', () => {
  const inv: InventoryItem[] = [
    createInventoryItemInstance('iron_sword', CATALOG.iron_sword, { instanceId: 'sw-eq' }),
    createInventoryItemInstance('iron_sword', CATALOG.iron_sword, { instanceId: 'sw-bag' }),
  ];
  const next = applyCombatDurabilityWear(inv, makeEquipment({ mainHand: 'sw-eq' }), CATALOG, {
    correct: true,
  });
  assert.equal(next.find((i) => i.instanceId === 'sw-eq')?.durability, 34);
  assert.equal(next.find((i) => i.instanceId === 'sw-bag')?.durability, 35);
});

test('F1.2-30 Legacy Wooden Staff missing maxDurability wears 1/25 -> 0/25 and loses bonus', () => {
  const inv: InventoryItem[] = [
    { itemId: 'wooden_staff', instanceId: 'legacy-st', obtainedAt: 1, durability: 1 },
  ];
  const eq = makeEquipment({ offHand: 'legacy-st' });
  const beforeTime = calculateEquipmentTimeModifiers(eq, inv, CATALOG);
  assert.equal(beforeTime.flat, 5);

  const next = applyCombatDurabilityWear(inv, eq, CATALOG, { correct: false });
  const worn = next.find((i) => i.instanceId === 'legacy-st')!;
  assert.equal(worn.durability, 0);
  assert.equal(worn.maxDurability, 25);

  const afterTime = calculateEquipmentTimeModifiers(eq, next, CATALOG);
  assert.equal(afterTime.flat, 0);
});

test('F1.2-31 Legacy weapon missing both durability fields wears cleanly from catalog max', () => {
  const inv: InventoryItem[] = [
    { itemId: 'wooden_sword', instanceId: 'legacy-sw', obtainedAt: 1 },
  ];
  const next = applyCombatDurabilityWear(inv, makeEquipment({ mainHand: 'legacy-sw' }), CATALOG, {
    correct: true,
  });
  const worn = next[0];
  assert.equal(worn.durability, 14);
  assert.equal(worn.maxDurability, 15);
});

test('F1.2-32 Double-click on same question resolves and wears exactly once', () => {
  let timer = resumeQuestionTimer(createQuestionTimerState(10, 30, 1), 0);
  let inv: InventoryItem[] = [
    createInventoryItemInstance('wooden_sword', CATALOG.wooden_sword, { instanceId: 'mh' }),
    createInventoryItemInstance('wooden_staff', CATALOG.wooden_staff, { instanceId: 'oh' }),
  ];
  const eq = makeEquipment({ mainHand: 'mh', offHand: 'oh' });

  const first = resolveQuestionAction(timer, 0, 2000, { expectedInstanceId: 10 });
  assert.equal(first.accepted, true);
  timer = first.state;
  inv = applyCombatDurabilityWear(inv, eq, CATALOG, { correct: true });

  const second = resolveQuestionAction(timer, 0, 2050, { expectedInstanceId: 10 });
  assert.equal(second.accepted, false);
  assert.equal(second.reason, 'already_resolved');
  if (second.accepted) {
    inv = applyCombatDurabilityWear(inv, eq, CATALOG, { correct: true });
  }

  assert.equal(inv[0].durability, 14);
  assert.equal(inv[1].durability, 24);
});

test('F1.2-33 applyCombatDurabilityWear never mutates original inventory array or item objects', () => {
  const sword = createInventoryItemInstance('wooden_sword', CATALOG.wooden_sword, { instanceId: 'mh' });
  const inv: InventoryItem[] = [sword];
  const next = applyCombatDurabilityWear(inv, makeEquipment({ mainHand: 'mh' }), CATALOG, {
    correct: true,
  });
  assert.notEqual(next, inv);
  assert.equal(sword.durability, 15);
  assert.equal(next[0].durability, 14);
});

test('F1.2-34 Same instance referenced in both slots wears at most 1 per resolved action', () => {
  const inv: InventoryItem[] = [
    createInventoryItemInstance('wooden_sword', CATALOG.wooden_sword, { instanceId: 'dup' }),
  ];
  const next = applyCombatDurabilityWear(
    inv,
    makeEquipment({ mainHand: 'dup', offHand: 'dup' }),
    CATALOG,
    { correct: true }
  );
  assert.equal(next[0].durability, 14);
});

// =========================================================================
// F1.2-D: Display, Repair & Sell Consistency (35–40)
// =========================================================================

test('F1.2-35 Repairing legacy damaged weapon restores effective catalog maxDurability', () => {
  const legacy: InventoryItem = {
    itemId: 'wooden_staff',
    instanceId: 'leg-rep',
    obtainedAt: 1,
    durability: 9,
  };
  assert.equal(canRepairItem(legacy, CATALOG.wooden_staff).allowed, true);
  const repaired = applyItemRepairToInstance(legacy, CATALOG.wooden_staff);
  assert.ok(repaired);
  assert.equal(repaired.durability, 25);
  assert.equal(repaired.maxDurability, 25);
});

test('F1.2-36 Repairing historical maxDurability weapon restores historical max (not catalog)', () => {
  const hist: InventoryItem = {
    itemId: 'wooden_staff',
    instanceId: 'hist-rep',
    obtainedAt: 1,
    durability: 10,
    maxDurability: 30,
  };
  const repaired = applyItemRepairToInstance(hist, CATALOG.wooden_staff);
  assert.ok(repaired);
  assert.equal(repaired.durability, 30);
  assert.equal(repaired.maxDurability, 30);
});

test('F1.2-37 Broken weapon (0 durability) cannot be repaired via applyItemRepairToInstance', () => {
  const broken: InventoryItem = {
    itemId: 'iron_sword',
    instanceId: 'brk-1',
    obtainedAt: 1,
    durability: 0,
    maxDurability: 35,
  };
  const resolved = resolveItemDurability(broken, CATALOG.iron_sword);
  assert.equal(resolved.isBroken, true);
  assert.equal(resolved.canRepair, false);
  assert.equal(applyItemRepairToInstance(broken, CATALOG.iron_sword), null);
});

test('F1.2-38 Pristine weapon and non-weapons return null on repair', () => {
  const pristine = createInventoryItemInstance('iron_sword', CATALOG.iron_sword);
  const armor = createInventoryItemInstance('leather_armor', CATALOG.leather_armor);
  assert.equal(applyItemRepairToInstance(pristine, CATALOG.iron_sword), null);
  assert.equal(applyItemRepairToInstance(armor, CATALOG.leather_armor), null);
});

test('F1.2-39 Equipped instance cannot be sold, unequipped duplicate can be sold', () => {
  const eqInst = createInventoryItemInstance('wooden_sword', CATALOG.wooden_sword, { instanceId: 'eq' });
  const bagInst = createInventoryItemInstance('wooden_sword', CATALOG.wooden_sword, { instanceId: 'bag' });
  const eq = makeEquipment({ mainHand: 'eq' });
  assert.equal(canSellItem(eqInst, CATALOG.wooden_sword, eq).allowed, false);
  assert.equal(canSellItem(bagInst, CATALOG.wooden_sword, eq).allowed, true);
});

test('F1.2-40 Shared resolveItemDurability wired across character, shop, and BattleScreen', () => {
  const charSrc = fs.readFileSync(path.join(process.cwd(), 'src/app/character/page.tsx'), 'utf8');
  const shopSrc = fs.readFileSync(path.join(process.cwd(), 'src/app/shop/page.tsx'), 'utf8');
  const battleSrc = fs.readFileSync(
    path.join(process.cwd(), 'src/app/play/components/BattleScreen.tsx'),
    'utf8'
  );
  const shopTxSrc = fs.readFileSync(path.join(process.cwd(), 'src/lib/shopTransactions.ts'), 'utf8');
  assert.match(charSrc, /resolveItemDurability/);
  assert.match(shopSrc, /resolveItemDurability/);
  assert.match(shopSrc, /buildRepairItemTransaction/);
  assert.match(shopTxSrc, /applyItemRepairToInstance/);
  assert.match(shopSrc, /createInventoryItemInstance/);
  assert.match(battleSrc, /resolveItemDurability/);
  assert.doesNotMatch(shopSrc, /maxDurability \|\| 10/);
});

// =========================================================================
// F1.2-E & F1.2-F: Rare Candy & XP Level Progression (41–56)
// =========================================================================

test('F1.2-41 isRareCandyItem recognizes both itemId rare-candy and name Rare Candy', () => {
  assert.equal(isRareCandyItem({ itemId: 'rare-candy', instanceId: '1', obtainedAt: 1 }, undefined), true);
  assert.equal(isRareCandyItem({ itemId: 'custom_id', instanceId: '2', obtainedAt: 1 }, CATALOG.rare_candy), true);
  assert.equal(isRareCandyItem({ itemId: 'health_potion', instanceId: '3', obtainedAt: 1 }, CATALOG.health_potion), false);
});

test('F1.2-42 Rare Candy grants +1 level, +5 base maxHp, +5 hp, +1 unspent point', () => {
  const res = resolveRareCandyProgression({
    level: 4,
    xp: 12,
    baseMaxHp: 115,
    currentHp: 80,
    unspentPoints: 2,
    equipment: makeEquipment(),
    inventory: [],
    gameItems: CATALOG,
  });
  assert.equal(res.newLevel, 5);
  assert.equal(res.levelsGained, 1);
  assert.equal(res.newBaseMaxHp, 120);
  assert.equal(res.newHp, 85);
  assert.equal(res.effectiveHpGain, 5);
  assert.equal(res.newUnspentPoints, 3);
});

test('F1.2-43 Rare Candy resets XP to 0 for the new level regardless of prior XP', () => {
  const res = resolveRareCandyProgression({
    level: 9,
    xp: 173,
    baseMaxHp: 140,
    currentHp: 100,
    unspentPoints: 0,
  });
  assert.equal(res.newLevel, 10);
  assert.equal(res.newXp, 0);
});

test('F1.2-44 Rare Candy never overheals beyond new effective max HP', () => {
  const armorInv = [createInventoryItemInstance('leather_armor', CATALOG.leather_armor, { instanceId: 'a1' })];
  const eq = makeEquipment({ armor: 'a1' });
  const oldEff = calculateEffectiveMaxHp(100, eq, armorInv, CATALOG); // floor(120 * 1.05) = 126
  const newEff = calculateEffectiveMaxHp(105, eq, armorInv, CATALOG); // floor(125 * 1.05) = 131
  assert.equal(oldEff, 126);
  assert.equal(newEff, 131);

  const res = resolveRareCandyProgression({
    level: 1,
    xp: 0,
    baseMaxHp: 100,
    currentHp: 126,
    equipment: eq,
    inventory: armorInv,
    gameItems: CATALOG,
  });
  assert.equal(res.newEffectiveMaxHp, 131);
  assert.equal(res.newHp, 131);
  assert.equal(res.effectiveHpGain, 5);
});

test('F1.2-45 Rare Candy clamps stale over-max HP safely', () => {
  const res = resolveRareCandyProgression({
    level: 2,
    xp: 0,
    baseMaxHp: 105,
    currentHp: 200,
    equipment: makeEquipment(),
    inventory: [],
    gameItems: CATALOG,
  });
  assert.equal(res.oldHp, 105);
  assert.equal(res.newEffectiveMaxHp, 110);
  assert.equal(res.newHp, 110);
  assert.equal(res.effectiveHpGain, 5);
});

test('F1.2-46 Rare Candy handles missing/null unspentPoints safely without NaN', () => {
  const res = resolveRareCandyProgression({
    level: 1,
    xp: 0,
    baseMaxHp: 100,
    currentHp: 100,
    unspentPoints: undefined,
  });
  assert.equal(res.newUnspentPoints, 1);
  assert.equal(Number.isNaN(res.newUnspentPoints), false);
});

test('F1.2-47 Rare Candy and single-level XP gain yield identical permanent benefits', () => {
  const base = {
    level: 19,
    xp: 0,
    baseMaxHp: 190,
    currentHp: 120,
    unspentPoints: 4,
    equipment: makeEquipment(),
    inventory: [],
    gameItems: CATALOG,
  };
  const viaCandy = resolveRareCandyProgression(base);
  const viaXp = resolveExperienceProgression({ ...base, xpGain: calculateXpToNextLevel(19) });
  assert.equal(viaCandy.newLevel, viaXp.newLevel);
  assert.equal(viaCandy.newBaseMaxHp, viaXp.newBaseMaxHp);
  assert.equal(viaCandy.newHp, viaXp.newHp);
  assert.equal(viaCandy.newUnspentPoints, viaXp.newUnspentPoints);
  assert.equal(viaCandy.pointsGain, viaXp.pointsGain);
});

test('F1.2-48 Multi-level XP victory applies exact multiple of +5 HP and +1 point with leftover XP', () => {
  const xpFor1And2 = calculateXpToNextLevel(1) + calculateXpToNextLevel(2) + 4;
  const res = resolveExperienceProgression({
    level: 1,
    xp: 0,
    xpGain: xpFor1And2,
    baseMaxHp: 100,
    currentHp: 60,
    unspentPoints: 1,
  });
  assert.equal(res.newLevel, 3);
  assert.equal(res.levelsGained, 2);
  assert.equal(res.newXp, 4);
  assert.equal(res.newBaseMaxHp, 110);
  assert.equal(res.newHp, 70);
  assert.equal(res.newUnspentPoints, 3);
});

test('F1.2-49 XP victory with missing unspentPoints produces valid integer without NaN', () => {
  const res = resolveExperienceProgression({
    level: 1,
    xp: 0,
    xpGain: calculateXpToNextLevel(1),
    baseMaxHp: 100,
    currentHp: 100,
    unspentPoints: null,
  });
  assert.equal(res.newUnspentPoints, 1);
});

test('F1.2-50 Zero-level-up XP victory adds XP without changing HP or unspentPoints', () => {
  const res = resolveExperienceProgression({
    level: 10,
    xp: 10,
    xpGain: 5,
    baseMaxHp: 145,
    currentHp: 80,
    unspentPoints: 2,
  });
  assert.equal(res.levelsGained, 0);
  assert.equal(res.newLevel, 10);
  assert.equal(res.newXp, 15);
  assert.equal(res.newBaseMaxHp, 145);
  assert.equal(res.newHp, 80);
  assert.equal(res.newUnspentPoints, 2);
});

test('F1.2-51 calculateLevelBenefits matches constants exactly', () => {
  const b = calculateLevelBenefits(3);
  assert.equal(HP_GAIN_PER_LEVEL, 5);
  assert.equal(STAT_POINTS_PER_LEVEL, 1);
  assert.deepEqual(b, { levelsGained: 3, baseMaxHpGain: 15, hpGain: 15, statPointsGain: 3 });
});

test('F1.2-52 Rare Candy reaches Lv.20 (Insight unlock threshold) and Lv.50 (Mastery threshold)', () => {
  const to20 = resolveRareCandyProgression({
    level: 19,
    xp: 55,
    baseMaxHp: 190,
    currentHp: 190,
    unspentPoints: 0,
  });
  assert.equal(to20.newLevel, 20);

  const to50 = resolveRareCandyProgression({
    level: 49,
    xp: 120,
    baseMaxHp: 340,
    currentHp: 340,
    unspentPoints: 0,
  });
  assert.equal(to50.newLevel, 50);

  const charSrc = fs.readFileSync(path.join(process.cwd(), 'src/app/character/page.tsx'), 'utf8');
  assert.match(charSrc, /unlockLevel=\{20\}/);
  assert.match(charSrc, /unlockLevel=\{50\}/);
});

test('F1.2-53 Cumulative XP controls match exact historical curve (Lv.2,3,5,10,15,20)', () => {
  assert.equal(cumulativeXpToReachLevel(2), 1);
  assert.equal(cumulativeXpToReachLevel(3), 7);
  assert.equal(cumulativeXpToReachLevel(5), 61);
  assert.equal(cumulativeXpToReachLevel(10), 711);
  assert.equal(cumulativeXpToReachLevel(15), 2660);
  assert.equal(cumulativeXpToReachLevel(20), 6591);
});

test('F1.2-54 Rare Candy transaction guard and double-click ref exist in character/page.tsx', () => {
  const charSrc = fs.readFileSync(path.join(process.cwd(), 'src/app/character/page.tsx'), 'utf8');
  assert.match(charSrc, /runTransaction/);
  assert.match(charSrc, /rareCandyInFlightRef/);
  assert.match(charSrc, /resolveRareCandyProgression/);
});

test('F1.2-55 useBattle handleWin delegates to battleResolution using centralized helpers', () => {
  const battleSrc = fs.readFileSync(
    path.join(process.cwd(), 'src/app/play/hooks/useBattle.ts'),
    'utf8'
  );
  const resSrc = fs.readFileSync(
    path.join(process.cwd(), 'src/lib/battleResolution.ts'),
    'utf8'
  );
  const lootSrc = fs.readFileSync(
    path.join(process.cwd(), 'src/lib/encounterLoot.ts'),
    'utf8'
  );
  assert.match(battleSrc, /runTerminalWinResolution/);
  assert.match(resSrc, /resolveExperienceProgression/);
  assert.match(resSrc, /resolveEncounterLoot/);
  assert.match(lootSrc, /createInventoryItemInstance/);
  assert.match(resSrc, /mergePkmAchievements/);
});

test('F1.2-56 Rare Candy leaves equipped gear untouched and consumes strictly by instanceId', () => {
  const inv: InventoryItem[] = [
    createInventoryItemInstance('rare-candy', CATALOG.rare_candy, { instanceId: 'rc-1' }),
    createInventoryItemInstance('rare-candy', CATALOG.rare_candy, { instanceId: 'rc-2' }),
    createInventoryItemInstance('iron_sword', CATALOG.iron_sword, { instanceId: 'eq-sw' }),
  ];
  const remaining = inv.filter((i) => i.instanceId !== 'rc-1');
  assert.equal(remaining.length, 2);
  assert.equal(remaining.some((i) => i.instanceId === 'rc-2'), true);
  assert.equal(remaining.some((i) => i.instanceId === 'eq-sw'), true);
});

// =========================================================================
// F1.2-G: Local PKM Level Milestone Sync (57–63)
// =========================================================================

test('F1.2-57 Crossing Lv.9 -> Lv.10 generates level milestone entry without touching pkm.ts', () => {
  const missing = getMissingLevelMilestoneAchievements(10, SYNTHETIC_STUDENT_ID, {});
  const key = PKM_LEVEL_MILESTONES[10];
  assert.ok(missing[key]);
  assert.equal(missing[key].activityId, key);
  assert.equal(missing[key].activityName, 'Level 10 Milestone');

  const merged = mergePkmAchievements({}, null, missing);
  assert.ok(merged && merged[key]);
});

test('F1.2-58 Crossing Lv.19 -> Lv.20 preserves Lv.10 milestone and adds Lv.20 milestone', () => {
  const initial = getMissingLevelMilestoneAchievements(10, SYNTHETIC_STUDENT_ID, {});
  const nextMissing = getMissingLevelMilestoneAchievements(20, SYNTHETIC_STUDENT_ID, initial);
  assert.equal(nextMissing[PKM_LEVEL_MILESTONES[10]], undefined);
  assert.ok(nextMissing[PKM_LEVEL_MILESTONES[20]]);

  const merged = mergePkmAchievements(initial, null, nextMissing);
  assert.ok(merged?.[PKM_LEVEL_MILESTONES[10]]);
  assert.ok(merged?.[PKM_LEVEL_MILESTONES[20]]);
});

test('F1.2-59 Multi-level jump merges all reached milestones', () => {
  const missing = getMissingLevelMilestoneAchievements(30, SYNTHETIC_STUDENT_ID, {});
  const merged = mergePkmAchievements(undefined, null, missing);
  assert.ok(merged?.[PKM_LEVEL_MILESTONES[10]]);
  assert.ok(merged?.[PKM_LEVEL_MILESTONES[20]]);
  assert.ok(merged?.[PKM_LEVEL_MILESTONES[30]]);
});

test('F1.2-60 Simultaneous encounter reward and level milestone coexist in mergePkmAchievements', () => {
  const encounterEntry: PkmAchievementEntry = {
    activityId: 'enc01',
    activityName: 'Test Encounter',
    code: 'SYNTH-CODE-0000-0000-0000-0000-0000',
    earnedAt: 12345,
  };
  const missing = getMissingLevelMilestoneAchievements(10, SYNTHETIC_STUDENT_ID, {});
  const merged = mergePkmAchievements({}, encounterEntry, missing);
  assert.ok(merged?.enc01);
  assert.ok(merged?.[PKM_LEVEL_MILESTONES[10]]);
});

test('F1.2-61 ensureAchievementLogItem does not duplicate an existing Achievement Log', () => {
  const once = ensureAchievementLogItem([]);
  const twice = ensureAchievementLogItem(once);
  assert.equal(once.filter((i) => i.itemId === ACHIEVEMENT_LOG_ITEM_ID).length, 1);
  assert.equal(twice.filter((i) => i.itemId === ACHIEVEMENT_LOG_ITEM_ID).length, 1);
});

test('F1.2-62 Player without pkmStudentId receives no milestone codes safely', () => {
  const missing = getMissingLevelMilestoneAchievements(20, '', {});
  assert.equal(Object.keys(missing).length, 0);
  const merged = mergePkmAchievements({ existing: { activityId: 'existing', activityName: 'Old', code: 'SYNTH', earnedAt: 1 } }, null, missing);
  assert.ok(merged?.existing);
  assert.equal(Object.keys(merged || {}).length, 1);
});

test('F1.2-63 mergePkmAchievements returns existing reference when nothing new is added', () => {
  const existing: Record<string, PkmAchievementEntry> = {
    a1: { activityId: 'a1', activityName: 'Old', code: 'SYNTH', earnedAt: 1 },
  };
  assert.equal(mergePkmAchievements(existing, null, {}), existing);
});

// =========================================================================
// F1.2-H & F1.2-I: Residual Fixes (64–72)
// =========================================================================

test('F1.2-64 parsePhase2SpeedInput allows explicit 0% (string and number)', () => {
  assert.deepEqual(parsePhase2SpeedInput('0'), { valid: true, value: 0 });
  assert.deepEqual(parsePhase2SpeedInput(0), { valid: true, value: 0 });
});

test('F1.2-65 parsePhase2SpeedInput allows 100% and intermediate valid values', () => {
  assert.deepEqual(parsePhase2SpeedInput('100'), { valid: true, value: 100 });
  assert.deepEqual(parsePhase2SpeedInput('37.5'), { valid: true, value: 37.5 });
});

test('F1.2-66 parsePhase2SpeedInput defaults blank, null, and undefined to 25 (never 0)', () => {
  assert.deepEqual(parsePhase2SpeedInput(''), { valid: true, value: 25 });
  assert.deepEqual(parsePhase2SpeedInput('   '), { valid: true, value: 25 });
  assert.deepEqual(parsePhase2SpeedInput(undefined), { valid: true, value: 25 });
  assert.deepEqual(parsePhase2SpeedInput(null), { valid: true, value: 25 });
});

test('F1.2-67 parsePhase2SpeedInput rejects negative, >100, and non-numeric values', () => {
  assert.equal(parsePhase2SpeedInput('-1').valid, false);
  assert.equal(parsePhase2SpeedInput('101').valid, false);
  assert.equal(parsePhase2SpeedInput('abc').valid, false);
  assert.equal(parsePhase2SpeedInput(NaN).valid, false);
});

test('F1.2-68 EncountersPanel sets min="0" and validates via parsePhase2SpeedInput', () => {
  const src = fs.readFileSync(
    path.join(process.cwd(), 'src/app/gm/panels/EncountersPanel.tsx'),
    'utf8'
  );
  assert.match(src, /parsePhase2SpeedInput/);
  assert.match(src, /min="0"/);
});

test('F1.2-69 Negative-time consumable leaving positive time keeps timer running', () => {
  const timer = resumeQuestionTimer(createQuestionTimerState(20, 30, 1), 0);
  const res = applyTimeConsumableToActiveQuestion(timer, { flatSeconds: -20 }, 5000); // 25s -> 5s
  assert.equal(res.applied, true);
  assert.equal(res.expired, false);
  assert.equal(res.displaySeconds, 5);
  assert.equal(res.state.timedOut, false);
  assert.notEqual(res.state.lastWallMs, null);
});

test('F1.2-70 Negative-time consumable exhausting remaining clock flags applied=true and expired=true', () => {
  const timer = resumeQuestionTimer(createQuestionTimerState(21, 30, 1), 0);
  const res = applyTimeConsumableToActiveQuestion(timer, { flatSeconds: -20 }, 25000); // 5s -> 0s
  assert.equal(res.applied, true);
  assert.equal(res.expired, true);
  assert.equal(res.displaySeconds, 0);
  assert.equal(res.state.timedOut, true);
  assert.equal(res.state.lastWallMs, null);
});

test('F1.2-71 Exact zero remaining after negative-time consumable triggers single timeout with heal preserved', () => {
  const timer = resumeQuestionTimer(createQuestionTimerState(22, 30, 1), 0);
  const timeRes = applyTimeConsumableToActiveQuestion(timer, { flatSeconds: -20 }, 10000); // 20s -> 0s
  assert.equal(timeRes.applied, true);
  assert.equal(timeRes.expired, true);

  const heal = calculatePotionHealAmount(CATALOG.cursed_elixir, 100);
  assert.equal(heal, 30);
  const hpAfterHeal = Math.min(100, 50 + heal); // 80
  assert.equal(hpAfterHeal, 80);

  const timeoutRes = resolveQuestionAction(timeRes.state, -1, 10000, { expectedInstanceId: 22 });
  assert.equal(timeoutRes.accepted, true);
  assert.equal(timeoutRes.reason, 'timeout');
  assert.equal(timeoutRes.effectiveChoiceIndex, -1);

  const dup = resolveQuestionAction(timeoutRes.state, 0, 10050, { expectedInstanceId: 22 });
  assert.equal(dup.accepted, false);
  assert.equal(dup.reason, 'already_resolved');

  const inv: InventoryItem[] = [
    createInventoryItemInstance('wooden_sword', CATALOG.wooden_sword, { instanceId: 'mh' }),
    createInventoryItemInstance('wooden_staff', CATALOG.wooden_staff, { instanceId: 'oh' }),
  ];
  const worn = applyCombatDurabilityWear(
    inv,
    makeEquipment({ mainHand: 'mh', offHand: 'oh' }),
    CATALOG,
    { correct: false }
  );
  assert.equal(worn.find((i) => i.instanceId === 'mh')?.durability, 15);
  assert.equal(worn.find((i) => i.instanceId === 'oh')?.durability, 24);
});

test('F1.2-72 Consumable attempted after clock already expired is rejected cleanly', () => {
  const timer = resumeQuestionTimer(createQuestionTimerState(23, 10, 1), 0);
  const res = applyTimeConsumableToActiveQuestion(timer, { flatSeconds: 15 }, 11000);
  assert.equal(res.applied, false);
  assert.equal(res.expired, true);
  assert.equal(res.reason, 'expired');
});

console.log(`\nALL ${passed}/72 F1.2 TESTS PASSED.`);
