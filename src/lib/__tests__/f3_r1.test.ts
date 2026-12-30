import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { Character, GameItem, StoryEvent } from '@/types/game';
import {
  calculateXpToNextLevel,
  resolveExperienceProgression,
  resolveRareCandyProgression,
} from '@/lib/levelProgression';
import {
  applyAuthoritativeStoryPatchToCharacter,
  buildStoryCompletionPlan,
  buildStoryCompletionTransaction,
  getEquippedItemDefinitionIds,
} from '@/lib/storyRewards';
import {
  advanceStoryQueue,
  createEmptyStoryQueue,
  enqueueStories,
  getLevelsGainedList,
} from '@/lib/storyQueue';
import { buildStorySavePayload } from '@/lib/gmDataIntegrity';
import {
  selectStoriesForTrigger,
  selectStoryForTrigger,
} from '../../../functions/src/storySelection';

const ROOT = process.cwd();
const readSource = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const arrayUnionMock = (...vals: string[]) => ({ __op: 'arrayUnion', vals });
const arrayRemoveMock = (...vals: string[]) => ({ __op: 'arrayRemove', vals });
const incrementMock = (val: number) => ({ __op: 'increment', val });

function makeStudentRobeItem(): GameItem {
  return {
    id: 'student-robe',
    name: 'Student Robe',
    type: 'armor',
    price: 50,
    stats: { maxHp: { flat: 30 } },
    maxDurability: 100,
  } as GameItem;
}

function makeLeatherArmorItem(): GameItem {
  return {
    id: 'leather-armor',
    name: 'Leather Armor',
    type: 'armor',
    price: 120,
    stats: { maxHp: { flat: 20, mult: 1.1 } },
    maxDurability: 100,
  } as GameItem;
}

function makeCharacterWithRobe(overrides?: Partial<Character>): Character {
  return {
    name: 'Aria',
    level: 10,
    xp: 0,
    hp: 130,
    maxHp: 100,
    gold: 0,
    unspentPoints: 2,
    skills: {
      algebra: 0,
      functions: 0,
      geometry: 0,
      probabilityAndStatistics: 0,
      calculus: 0,
    },
    equipment: {
      weapon: null,
      armor: 'inst-robe-1',
      helmet: null,
      boots: null,
      accessory: null,
    },
    inventory: [
      {
        instanceId: 'inst-robe-1',
        itemId: 'student-robe',
        durability: 100,
        maxDurability: 100,
      },
    ],
    completedStoryEvents: [],
    rewardedStoryIds: [],
    storyFlags: [],
    pendingProgressionFlags: [],
    manualProgressionFlags: [],
    ...overrides,
  } as Character;
}

function runMockFirestoreTransaction<T>(
  initialDoc: Record<string, unknown>,
  callback: (currentData: Record<string, unknown>) => { data: Record<string, unknown>; result: T }
): { nextDoc: Record<string, unknown>; result: T } {
  const { data, result } = callback({ ...initialDoc });
  const nextDoc: Record<string, unknown> = { ...initialDoc };
  for (const [key, value] of Object.entries(data)) {
    if (value && typeof value === 'object' && '__op' in value) {
      const op = value as { __op: string; vals?: string[]; val?: number };
      if (op.__op === 'increment') {
        const cur = typeof nextDoc[key] === 'number' ? (nextDoc[key] as number) : 0;
        nextDoc[key] = cur + (op.val ?? 0);
      } else if (op.__op === 'arrayUnion') {
        const cur = Array.isArray(nextDoc[key]) ? [...(nextDoc[key] as string[])] : [];
        for (const v of op.vals ?? []) {
          if (!cur.includes(v)) cur.push(v);
        }
        nextDoc[key] = cur;
      } else if (op.__op === 'arrayRemove') {
        const cur = Array.isArray(nextDoc[key]) ? (nextDoc[key] as string[]) : [];
        const rem = new Set(op.vals ?? []);
        nextDoc[key] = cur.filter((v) => !rem.has(v));
      }
    } else if (key.includes('.')) {
      const [parent, child] = key.split('.');
      const prevMap =
        nextDoc[parent] && typeof nextDoc[parent] === 'object'
          ? { ...(nextDoc[parent] as Record<string, unknown>) }
          : {};
      prevMap[child] = value;
      nextDoc[parent] = prevMap;
    } else {
      nextDoc[key] = value;
    }
  }
  return { nextDoc, result };
}

let passed = 0;
function test(name: string, fn: () => void) {
  fn();
  passed += 1;
  console.log(`PASS: ${name}`);
}

// A. HP & equipment preservation
test('A1: Student Robe 130/130 + 10 XP without level-up preserves 130 HP (complete catalog)', () => {
  const char = makeCharacterWithRobe();
  const res = resolveExperienceProgression({
    level: char.level,
    xp: char.xp,
    xpGain: 10,
    baseMaxHp: char.maxHp,
    currentHp: char.hp,
    unspentPoints: char.unspentPoints,
    equipment: char.equipment,
    inventory: char.inventory,
    gameItems: { 'student-robe': makeStudentRobeItem() },
  });
  assert.equal(res.newLevel, 10);
  assert.equal(res.newXp, 10);
  assert.equal(res.oldEffectiveMaxHp, 130);
  assert.equal(res.newHp, 130);
});

test('A2: Student Robe 130/130 + 10 XP via story with missing or empty gameItems never crushes HP to 100', () => {
  const char = makeCharacterWithRobe();
  const story: Pick<StoryEvent, 'id' | 'rewards'> = {
    id: 'story_small_xp',
    rewards: { xp: 10, gold: 0 },
  };
  const planUndefined = buildStoryCompletionPlan({
    character: char,
    story,
    gameItems: undefined,
    buildArrayUnion: arrayUnionMock,
    buildIncrement: incrementMock,
  });
  const planEmpty = buildStoryCompletionPlan({
    character: char,
    story,
    gameItems: {},
    buildArrayUnion: arrayUnionMock,
    buildIncrement: incrementMock,
  });
  assert.equal(planUndefined.newHp, 130);
  assert.equal(planEmpty.newHp, 130);
});

test('A3: Flat + percentage Max HP armor (Leather Armor) calculated accurately', () => {
  const armor = makeLeatherArmorItem();
  const char = makeCharacterWithRobe({
    hp: 132,
    inventory: [{ instanceId: 'inst-robe-1', itemId: 'leather-armor', durability: 100, maxDurability: 100, obtainedAt: 0 }],
  });
  const res = resolveExperienceProgression({
    level: 10,
    xp: 0,
    xpGain: 10,
    baseMaxHp: 100,
    currentHp: 132,
    unspentPoints: 0,
    equipment: char.equipment,
    inventory: char.inventory,
    gameItems: { 'leather-armor': armor },
  });
  assert.equal(res.oldEffectiveMaxHp, 132);
  assert.equal(res.newHp, 132);
});

test('A4: Injured character (50/130) stays at 50 HP on non-level-up XP', () => {
  const char = makeCharacterWithRobe({ hp: 50 });
  const res = resolveExperienceProgression({
    level: 10,
    xp: 0,
    xpGain: 10,
    baseMaxHp: 100,
    currentHp: 50,
    unspentPoints: 0,
    equipment: char.equipment,
    inventory: char.inventory,
    gameItems: { 'student-robe': makeStudentRobeItem() },
  });
  assert.equal(res.newHp, 50);
});

test('A5: Level-up with equipment adds +5 base Max HP, +5 current HP capped, +1 point, preserves leftover XP', () => {
  const needed = calculateXpToNextLevel(10);
  const char = makeCharacterWithRobe({ level: 10, xp: needed - 10, hp: 128, maxHp: 100, unspentPoints: 0 });
  const res = resolveExperienceProgression({
    level: char.level,
    xp: char.xp,
    xpGain: 30,
    baseMaxHp: char.maxHp,
    currentHp: char.hp,
    unspentPoints: char.unspentPoints,
    equipment: char.equipment,
    inventory: char.inventory,
    gameItems: { 'student-robe': makeStudentRobeItem() },
  });
  assert.equal(res.newLevel, 11);
  assert.equal(res.newBaseMaxHp, 105);
  assert.equal(res.newEffectiveMaxHp, 135);
  assert.equal(res.newHp, 133);
  assert.equal(res.pointsGain, 1);
  assert.equal(res.newXp, 20);
});

test('A6: Rare Candy resets XP to 0 and grants identical +1 level benefits', () => {
  const char = makeCharacterWithRobe({ level: 4, xp: 85, hp: 128, maxHp: 100, unspentPoints: 1 });
  const res = resolveRareCandyProgression({
    level: char.level,
    xp: char.xp,
    baseMaxHp: char.maxHp,
    currentHp: char.hp,
    unspentPoints: char.unspentPoints,
    equipment: char.equipment,
    inventory: char.inventory,
    gameItems: { 'student-robe': makeStudentRobeItem() },
  });
  assert.equal(res.newLevel, 5);
  assert.equal(res.newXp, 0);
  assert.equal(res.newBaseMaxHp, 105);
  assert.equal(res.newHp, 133);
  assert.equal(res.newUnspentPoints, 2);
});

test('A7: getEquippedItemDefinitionIds extracts only equipped item defs', () => {
  const char = makeCharacterWithRobe({
    inventory: [
      { instanceId: 'inst-robe-1', itemId: 'student-robe', durability: 50, maxDurability: 100, obtainedAt: 0 },
      { instanceId: 'inst-bag-2', itemId: 'unused-potion', durability: 1, maxDurability: 1, obtainedAt: 0 },
    ],
  });
  assert.deepEqual(getEquippedItemDefinitionIds(char), ['student-robe']);
});

// B. Atomic story rewards & idempotency
test('B1: Concurrent story completions grant 50 gold once (NOT 100 gold)', () => {
  const initialDoc = makeCharacterWithRobe({ gold: 0 }) as unknown as Record<string, unknown>;
  const story: Pick<StoryEvent, 'id' | 'rewards'> = {
    id: 'story_gold_50',
    rewards: { xp: 0, gold: 50, storyFlag: 'found_treasure' },
  };
  const tx1 = runMockFirestoreTransaction(initialDoc, (currentData) =>
    buildStoryCompletionTransaction(currentData, {
      story,
      gameItems: { 'student-robe': makeStudentRobeItem() },
      buildArrayUnion: arrayUnionMock,
      buildIncrement: incrementMock,
    })
  );
  // Second completion sees live post-tx1 doc inside transaction
  const tx2 = runMockFirestoreTransaction(tx1.nextDoc, (currentData) =>
    buildStoryCompletionTransaction(currentData, {
      story,
      gameItems: { 'student-robe': makeStudentRobeItem() },
      buildArrayUnion: arrayUnionMock,
      buildIncrement: incrementMock,
    })
  );
  assert.equal(tx1.result.granted, true);
  assert.equal(tx1.nextDoc.gold, 50);
  assert.equal(tx2.result.granted, false);
  assert.equal(tx2.result.alreadyRewarded, true);
  assert.equal(tx2.nextDoc.gold, 50);
});

test('B2: Applying authoritative patch after snapshot arrived does NOT double-sum gold, maxHp, or points', () => {
  const needed = calculateXpToNextLevel(10);
  const initial = makeCharacterWithRobe({ level: 10, xp: needed - 5, gold: 10, maxHp: 100, unspentPoints: 1 });
  const story: Pick<StoryEvent, 'id' | 'rewards'> = {
    id: 'story_level_and_gold',
    rewards: { xp: 20, gold: 50, storyFlag: 'hero_badge' },
  };
  const tx = runMockFirestoreTransaction(
    initial as unknown as Record<string, unknown>,
    (currentData) =>
      buildStoryCompletionTransaction(currentData, {
        story,
        originFlag: 'flag_a',
        gameItems: { 'student-robe': makeStudentRobeItem() },
        buildArrayUnion: arrayUnionMock,
        buildIncrement: incrementMock,
        buildArrayRemove: arrayRemoveMock,
      })
  );
  // Simulate Firestore snapshot updating React state BEFORE transaction promise resolves
  const afterSnapshot = tx.nextDoc as unknown as Character;
  const afterLocalApply = applyAuthoritativeStoryPatchToCharacter(
    afterSnapshot,
    tx.result.authoritativePatch
  );
  assert.equal(afterLocalApply.gold, 60);
  assert.equal(afterLocalApply.maxHp, 105);
  assert.equal(afterLocalApply.unspentPoints, 2);
  assert.equal(afterLocalApply.level, 11);
  assert.deepEqual(afterLocalApply.storyFlags, ['hero_badge']);
  assert.deepEqual(afterLocalApply.rewardedStoryIds, ['story_level_and_gold']);
});

test('B3: Manual progression flag still defers story rewards without marking rewardedStoryIds', () => {
  const char = makeCharacterWithRobe({
    gold: 0,
    manualProgressionFlags: ['gate_code'],
    pendingProgressionFlags: ['gate_code'],
  });
  const tx = runMockFirestoreTransaction(
    char as unknown as Record<string, unknown>,
    (currentData) =>
      buildStoryCompletionTransaction(currentData, {
        story: { id: 'gate_story', rewards: { xp: 25, gold: 40, storyFlag: 'gate_done' } },
        originFlag: 'gate_code',
        gameItems: { 'student-robe': makeStudentRobeItem() },
        buildArrayUnion: arrayUnionMock,
        buildIncrement: incrementMock,
        buildArrayRemove: arrayRemoveMock,
      })
  );
  assert.equal(tx.result.granted, false);
  assert.equal(tx.result.plan.shouldQueuePendingManual, true);
  assert.equal(tx.nextDoc.gold, 0);
  assert.deepEqual(tx.nextDoc.pendingProgressionFlags, []);
  assert.deepEqual(tx.nextDoc.rewardedStoryIds, []);
  assert.ok((tx.nextDoc.pendingManualStoryRewards as Record<string, unknown>).gate_story);
});

test('B4: ON_DEFEAT story grants its own rewards once per run without battle rewards', () => {
  const char = makeCharacterWithRobe({ gold: 20, encounterWins: {} });
  const tx = runMockFirestoreTransaction(
    char as unknown as Record<string, unknown>,
    (currentData) =>
      buildStoryCompletionTransaction(currentData, {
        story: { id: 'defeat_lesson', rewards: { xp: 15, gold: 30, storyFlag: 'learned_from_loss' } },
        gameItems: { 'student-robe': makeStudentRobeItem() },
        buildArrayUnion: arrayUnionMock,
        buildIncrement: incrementMock,
      })
  );
  assert.equal(tx.result.granted, true);
  assert.equal(tx.nextDoc.gold, 50);
  assert.deepEqual(tx.nextDoc.storyFlags, ['learned_from_loss']);
  assert.deepEqual(tx.nextDoc.encounterWins, {});
});

// C. getStoryForTrigger pure selection (functions/src/storySelection.ts)
test('C1: Legacy story missing oneTime defaults conservatively to one-time', () => {
  const docs = [{ id: 'legacy_intro', data: { triggerType: 'ON_LOGIN' } }];
  assert.equal(
    selectStoryForTrigger({ docs, trigger: 'ON_LOGIN', completedStoryEvents: [] })?.id,
    'legacy_intro'
  );
  assert.equal(
    selectStoryForTrigger({ docs, trigger: 'ON_LOGIN', completedStoryEvents: ['legacy_intro'] }),
    null
  );
});

test('C2: Repeatable story (oneTime: false) replays across triggers unless excluded for current chain', () => {
  const docs = [
    { id: 'repeat_loc', data: { triggerType: 'ON_ENTER_MAP', triggerCondition: 'forest', oneTime: false } },
  ];
  assert.equal(
    selectStoryForTrigger({
      docs,
      trigger: 'ON_ENTER_MAP',
      triggerCondition: 'forest',
      completedStoryEvents: ['repeat_loc'],
    })?.id,
    'repeat_loc'
  );
  assert.equal(
    selectStoryForTrigger({
      docs,
      trigger: 'ON_ENTER_MAP',
      triggerCondition: 'forest',
      completedStoryEvents: ['repeat_loc'],
      excludeStoryIds: ['repeat_loc'],
    }),
    null
  );
});

test('C3: Condition-scoped triggers return null when no condition is supplied', () => {
  const docs = [
    { id: 'boss_win', data: { triggerType: 'ON_VICTORY', triggerCondition: 'rat_king', oneTime: true } },
  ];
  assert.equal(selectStoryForTrigger({ docs, trigger: 'ON_VICTORY' }), null);
  assert.equal(selectStoryForTrigger({ docs, trigger: 'ON_VICTORY', triggerCondition: '' }), null);
});

test('C4: Eligible oneTime story always beats repeatable story (no permanent starvation)', () => {
  const docs = [
    { id: 'a_repeat', data: { triggerType: 'ON_ENTER_MAP', triggerCondition: 'town', oneTime: false } },
    { id: 'z_onetime', data: { triggerType: 'ON_ENTER_MAP', triggerCondition: 'town', oneTime: true } },
  ];
  assert.equal(
    selectStoryForTrigger({ docs, trigger: 'ON_ENTER_MAP', triggerCondition: 'town' })?.id,
    'z_onetime'
  );
  assert.equal(
    selectStoryForTrigger({
      docs,
      trigger: 'ON_ENTER_MAP',
      triggerCondition: 'town',
      completedStoryEvents: ['z_onetime'],
    })?.id,
    'a_repeat'
  );
});

test('C5: Multi-level batched ON_LEVEL_UP selection returns ascending numeric order (9, 10, 11)', () => {
  const docs = [
    { id: 'lvl_11', data: { triggerType: 'ON_LEVEL_UP', triggerCondition: '11', oneTime: true } },
    { id: 'lvl_9', data: { triggerType: 'ON_LEVEL_UP', triggerCondition: '9', oneTime: true } },
    { id: 'lvl_10', data: { triggerType: 'ON_LEVEL_UP', triggerCondition: '10', oneTime: true } },
    { id: 'lvl_5', data: { triggerType: 'ON_LEVEL_UP', triggerCondition: '5', oneTime: true } },
  ];
  const matched = selectStoriesForTrigger({
    docs,
    trigger: 'ON_LEVEL_UP',
    triggerConditions: ['9', '10', '11'],
  });
  assert.deepEqual(matched.map((d) => d.id), ['lvl_9', 'lvl_10', 'lvl_11']);
});

// D. Story queue
test('D1: Story queue plays sequentially, deduplicates eventKeys, and filters stale origins', () => {
  const originA = { uid: 'u1', runId: 'runA' };
  const originB = { uid: 'u1', runId: 'runB' };
  const story = (id: string) => ({ id, title: id, triggerType: 'ON_VICTORY', triggerCondition: '', oneTime: true, scenes: [] }) as StoryEvent;

  let q = createEmptyStoryQueue();
  q = enqueueStories(q, [
    { story: story('s1'), origin: originA, eventKey: 'win:1' },
    { story: story('s1'), origin: originA, eventKey: 'win:1' },
    { story: story('s2'), origin: originB, eventKey: 'lvl:10' },
    { story: story('s3'), origin: originA, eventKey: 'lvl:11' },
  ]);
  assert.equal(q.active?.story.id, 's1');
  assert.equal(q.pending.length, 2);

  q = advanceStoryQueue(q, originA);
  assert.equal(q.active?.story.id, 's3');
  assert.equal(q.pending.length, 0);

  assert.deepEqual(getLevelsGainedList(8, 11), [9, 10, 11]);
});

// E. GM buildStorySavePayload legacy preservation
test('E1: buildStorySavePayload preserves legacy unlockMapId and unlockEncounterId when omitted', () => {
  const original = {
    id: 'old_story',
    title: 'Old Story',
    triggerType: 'ON_VICTORY',
    triggerCondition: 'boss_1',
    oneTime: true,
    scenes: [],
    rewards: {
      xp: 10,
      gold: 20,
      unlockMapId: 'secret_cave',
      unlockEncounterId: 'secret_boss',
      storyFlag: 'old_flag',
    },
  } as StoryEvent & Record<string, unknown>;

  const saved = buildStorySavePayload({
    originalStory: original,
    draft: {
      id: 'old_story',
      title: 'Old Story Edited',
      triggerType: 'ON_VICTORY',
      triggerCondition: 'boss_1',
      oneTime: false,
      scenes: [],
      rewardXp: 15,
      rewardGold: 25,
      storyFlag: 'old_flag',
    },
  });
  const rewards = saved.rewards as Record<string, unknown>;
  assert.equal(rewards.xp, 15);
  assert.equal(rewards.gold, 25);
  assert.equal(rewards.unlockMapId, 'secret_cave');
  assert.equal(rewards.unlockEncounterId, 'secret_boss');
  assert.equal(saved.oneTime, false);

  const created = buildStorySavePayload({
    originalStory: null,
    draft: {
      id: 'brand_new',
      title: 'New Story',
      triggerType: 'ON_DEFEAT',
      triggerCondition: 'boss_2',
      oneTime: true,
      scenes: [],
      rewardXp: 10,
      rewardGold: 5,
      storyFlag: '',
    },
  });
  const newRewards = created.rewards as Record<string, unknown>;
  assert.equal('unlockMapId' in newRewards, false);
  assert.equal('unlockEncounterId' in newRewards, false);
});

// F. Targeted static regression checks on active files
test('F1: Key source integrations match F3-R1 contracts', () => {
  const home = readSource('src/app/page.tsx');
  assert.match(home, /ID saved\. Some previous codes couldn't be recovered\. Please sync again\./);
  assert.match(home, /encountersLoadFailed/);
  assert.match(home, /mq_login_story_checked:/);
  assert.match(home, /buildStoryCompletionTransaction/);

  const gameData = readSource('src/app/play/hooks/useGameData.ts');
  assert.doesNotMatch(gameData, /trigger:\s*'LOGIN'/);
  assert.match(gameData, /buildStoryCompletionTransaction/);

  const mapPage = readSource('src/app/map/page.tsx');
  assert.match(mapPage, /trigger:\s*'ON_ENTER_MAP'/);
  assert.match(mapPage, /loadEquippedGameItems/);
  assert.match(mapPage, /buildStoryCompletionTransaction/);

  const useBattle = readSource('src/app/play/hooks/useBattle.ts');
  const postBattleStories = readSource('src/lib/postBattleStories.ts');
  assert.match(postBattleStories, /ON_VICTORY/);
  assert.match(postBattleStories, /ON_DEFEAT/);
  assert.match(postBattleStories, /ON_LEVEL_UP/);
  assert.match(useBattle, /fetchPostBattleStoryEntries/);
  assert.match(useBattle, /buildChainedLevelUpQueries/);
  assert.match(useBattle, /triggeredOutcomeBattleIdsRef/);
  assert.match(useBattle, /hasPendingOutcomeStory/);

  const charPage = readSource('src/app/character/page.tsx');
  assert.match(charPage, /checkLevelUpStoriesForCharacter/);
  assert.match(charPage, /<StoryPlayer/);

  const panel = readSource('src/app/gm/panels/StoriesPanel.tsx');
  assert.doesNotMatch(panel, /Unlock Map ID/);
  assert.doesNotMatch(panel, /Unlock Encounter ID/);
  assert.match(panel, /Rewards are granted only once per game, even if this story can be replayed\./);
  assert.match(panel, /encounterType !== 'shop'/);
});

console.log(`\nALL ${passed} F3-R1 TESTS PASSED.`);
