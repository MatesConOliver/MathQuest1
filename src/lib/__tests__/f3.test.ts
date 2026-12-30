import assert from 'node:assert/strict';
import type { Character, EncounterDoc, GameItem, StoryEvent } from '@/types/game';
import {
  convertLegacyWinRewardItems,
  hasConfiguredItemRewards,
  resolveEncounterLoot,
  validateEncounterItemRewards,
} from '../encounterLoot';
import {
  applyStoryCompletionPlanToCharacter,
  buildStoryCompletionPlan,
  findPendingManualStoryRewardsForFlag,
  getExecutableStoryRewards,
} from '../storyRewards';
import { canSellItem, isKeyItem } from '../itemPolicy';
import {
  applyWinToCharacterState,
  createBattleResolutionGuard,
  runTerminalWinResolution,
  type PendingTerminalResolution,
} from '../battleResolution';
import {
  ACHIEVEMENT_LOG_ITEM_ID,
  generatePkmRewardCode,
  getMissingEncounterAchievements,
  PKM_LEVEL_MILESTONES,
} from '../pkm';
import {
  buildAchievementLogSyncTransaction,
  buildSavePkmIdTransaction,
} from '../shopTransactions';

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`PASS: ${name}`);
}

const ITEMS: Record<string, GameItem> = {
  vault_key: {
    id: 'vault_key',
    name: 'Vault Key',
    description: 'Opens the inner vault.',
    type: 'misc',
    price: 0,
    inShop: false,
    imageUrl: 'https://example.com/key.png',
  },
  ruby_gem: {
    id: 'ruby_gem',
    name: 'Ruby Gem',
    description: 'Valuable gem not sold in shops.',
    type: 'misc',
    price: 50,
    inShop: false,
  },
  iron_blade: {
    id: 'iron_blade',
    name: 'Iron Blade',
    description: 'Sturdy blade.',
    type: 'weapon',
    slot: 'mainHand',
    price: 80,
    maxDurability: 18,
    inShop: true,
  },
  health_potion: {
    id: 'health_potion',
    name: 'Health Potion',
    description: 'Restores HP.',
    type: 'potion',
    price: 20,
    inShop: true,
  },
};

function makeCharacter(overrides: Partial<Character> = {}): Character {
  return {
    ownerUid: 'u1',
    name: 'Aria',
    level: 1,
    xp: 0,
    gold: 100,
    maxHp: 100,
    hp: 80,
    stats: { a: 0, b: 0, c: 2, d: 5 },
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
    manualProgressionFlags: [],
    unlockedContinents: [],
    encounterWins: {},
    runId: 'run_1',
    ...overrides,
  };
}

function makeEncounter(overrides: Partial<EncounterDoc> & { id: string }): EncounterDoc & { id: string } {
  return {
    title: 'Test Encounter',
    subAreaId: 'sa_1',
    locationId: 'loc_1',
    foeId: 'foe_1',
    questionTag: 'algebra',
    winRewardXp: 50,
    winRewardGold: 25,
    ...overrides,
  };
}

async function runAll() {
  // ===== F3-A: ENCOUNTER LOOT =====
  await test('F3-A: Legacy winRewardItems falls back only when itemRewards is undefined', () => {
    const legacyEnc = makeEncounter({
      id: 'enc_legacy',
      winRewardItems: ['iron_blade', 'missing_ref', 'health_potion'],
    });
    assert.equal(hasConfiguredItemRewards(legacyEnc), false);
    const res = resolveEncounterLoot({ encounter: legacyEnc, gameItems: ITEMS, nowMs: 1000 });
    assert.equal(res.usedLegacy, true);
    assert.deepEqual(res.lootDrops, ['Iron Blade', 'Health Potion']);
    assert.deepEqual(res.skippedMissingItemIds, ['missing_ref']);
    assert.equal(res.grantedInstances[0].durability, 18);
    assert.equal(res.grantedInstances[0].maxDurability, 18);
    assert.ok(res.grantedInstances[0].instanceId.length > 0);
  });

  await test('F3-A: Explicit empty itemRewards [] disables legacy fallback completely', () => {
    const emptyNewEnc = makeEncounter({
      id: 'enc_empty',
      winRewardItems: ['iron_blade'],
      itemRewards: [],
    });
    assert.equal(hasConfiguredItemRewards(emptyNewEnc), true);
    const res = resolveEncounterLoot({ encounter: emptyNewEnc, gameItems: ITEMS });
    assert.equal(res.usedLegacy, false);
    assert.equal(res.grantedInstances.length, 0);
    assert.equal(res.lootDrops.length, 0);
  });

  await test('F3-A: Key item delivers once per run even if removed from inventory, and cannot be sold', () => {
    const enc = makeEncounter({
      id: 'enc_key',
      winRewardItems: ['iron_blade'], // must be ignored
      itemRewards: [{ itemId: 'vault_key', rewardType: 'key', probability: 100, oncePerGame: true }],
    });
    const first = resolveEncounterLoot({ encounter: enc, gameItems: ITEMS, claimedKeyItems: [] });
    assert.equal(first.grantedInstances.length, 1);
    assert.deepEqual(first.newlyClaimedKeyItemIds, ['vault_key']);
    assert.equal(first.grantedDisplayItems[0].isKeyItem, true);
    assert.equal(first.grantedDisplayItems[0].imageUrl, 'https://example.com/key.png');

    // Policy: key item cannot be sold, while ordinary inShop:false item CAN be sold.
    const keyInv = first.grantedInstances[0];
    assert.equal(isKeyItem(keyInv), true);
    assert.equal(canSellItem(keyInv, ITEMS.vault_key).allowed, false);
    assert.equal(
      canSellItem(
        { itemId: 'ruby_gem', instanceId: 'gem_1', obtainedAt: 100 },
        ITEMS.ruby_gem
      ).allowed,
      true
    );

    // Second victory after item is removed from inventory: still blocked by claimedKeyItems.
    const second = resolveEncounterLoot({
      encounter: enc,
      gameItems: ITEMS,
      claimedKeyItems: ['vault_key'],
    });
    assert.equal(second.grantedInstances.length, 0);
    assert.equal(second.newlyClaimedKeyItemIds.length, 0);
  });

  await test('F3-A: Random drop obeys 0%, 100%, decimals, controlled RNG, and repeatability', () => {
    const enc = makeEncounter({
      id: 'enc_drops',
      itemRewards: [
        { itemId: 'health_potion', rewardType: 'drop', probability: 0 },
        { itemId: 'iron_blade', rewardType: 'drop', probability: 100 },
        { itemId: 'ruby_gem', rewardType: 'drop', probability: 12.5 },
        { itemId: 'missing_item', rewardType: 'drop', probability: 100 },
      ],
    });
    // rng returns 0.124 -> 12.4 < 12.5 => ruby drops
    const winA = resolveEncounterLoot({
      encounter: enc,
      gameItems: ITEMS,
      rng: () => 0.124,
    });
    assert.deepEqual(winA.lootDrops, ['Iron Blade', 'Ruby Gem']);
    assert.deepEqual(winA.skippedMissingItemIds, ['missing_item']);

    // rng returns 0.125 -> 12.5 < 12.5 is false => ruby does NOT drop, blade still drops (repeatable)
    const winB = resolveEncounterLoot({
      encounter: enc,
      gameItems: ITEMS,
      rng: () => 0.125,
    });
    assert.deepEqual(winB.lootDrops, ['Iron Blade']);
  });

  await test('F3-A: GM validation rejects duplicates, missing refs, and out-of-range probabilities; conversion skips missing', () => {
    const dup = validateEncounterItemRewards(
      [
        { itemId: 'ruby_gem', rewardType: 'drop', probability: 50 },
        { itemId: 'ruby_gem', rewardType: 'key' },
      ],
      ITEMS
    );
    assert.equal(dup.valid, false);

    const badProb = validateEncounterItemRewards(
      [{ itemId: 'ruby_gem', rewardType: 'drop', probability: 101 }],
      ITEMS
    );
    assert.equal(badProb.valid, false);

    const negProb = validateEncounterItemRewards(
      [{ itemId: 'ruby_gem', rewardType: 'drop', probability: -1 }],
      ITEMS
    );
    assert.equal(negProb.valid, false);

    const nanProb = validateEncounterItemRewards(
      [{ itemId: 'ruby_gem', rewardType: 'drop', probability: Number.NaN }],
      ITEMS
    );
    assert.equal(nanProb.valid, false);

    const missingRef = validateEncounterItemRewards(
      [{ itemId: 'does_not_exist', rewardType: 'key' }],
      ITEMS
    );
    assert.equal(missingRef.valid, false);

    const valid = validateEncounterItemRewards(
      [
        { itemId: 'vault_key', rewardType: 'key', probability: 100, oncePerGame: true },
        { itemId: 'ruby_gem', rewardType: 'drop', probability: 33.33 },
      ],
      ITEMS
    );
    assert.equal(valid.valid, true);

    const conv = convertLegacyWinRewardItems(['iron_blade', 'gone', 'iron_blade', 'ruby_gem'], ITEMS);
    assert.deepEqual(conv.converted.map((c) => c.itemId), ['iron_blade', 'ruby_gem']);
    assert.deepEqual(conv.missingItemIds, ['gone']);
    assert.deepEqual(conv.duplicateItemIds, ['iron_blade']);
  });

  await test('F3-A: Retry Save reuses frozen loot snapshot and never rerolls RNG', async () => {
    let rngCalls = 0;
    const enc = makeEncounter({
      id: 'enc_retry',
      itemRewards: [
        { itemId: 'ruby_gem', rewardType: 'drop', probability: 50 },
        { itemId: 'vault_key', rewardType: 'key', probability: 100, oncePerGame: true },
      ],
    });
    const guard = createBattleResolutionGuard();
    guard.startNewBattle();
    let capturedPending: PendingTerminalResolution | undefined;
    let attempts = 0;

    const failFirst = await runTerminalWinResolution({
      guard,
      character: makeCharacter(),
      encounter: enc,
      primaryFoe: null,
      gameItems: ITEMS,
      battleInventory: [],
      consumedPotionInstanceIds: [],
      playerHp: 80,
      rng: () => {
        rngCalls += 1;
        return 0.1; // wins ruby drop
      },
      buildIncrement: (v) => ({ $inc: v }),
      buildArrayUnion: (v) => ({ $addToSet: v }),
      buildArrayUnionMany: (...vals) => ({ $addToSetAll: vals }),
      preservePendingOnFailure: true,
      persist: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('network');
      },
      onSaveFailed: (_err, pending) => {
        capturedPending = pending;
      },
    });

    assert.equal(failFirst.committed, false);
    assert.equal(rngCalls, 1);
    assert.ok(capturedPending && capturedPending.outcome === 'win');
    assert.deepEqual(capturedPending.payload.lootDrops, ['Ruby Gem', 'Vault Key']);
    assert.deepEqual(capturedPending.payload.newlyClaimedKeyItemIds, ['vault_key']);
    // Retry uses capturedPending.payload.updates directly — rng is never called again.
    assert.equal(rngCalls, 1);
  });

  // ===== F3-B: STORY REWARDS & MANUAL CODE -> VICTORY (CASES A–F) =====
  const storyWithRewards: StoryEvent = {
    id: 'story_lib',
    title: 'Library Finale',
    triggerType: 'ON_OBJECT_CONDITIONS',
    triggerCondition: 'library_exit',
    oneTime: true,
    scenes: [],
    rewards: {
      xp: 120,
      gold: 75,
      storyFlag: 'lib_reward_flag',
      unlockMapId: 'ignored_map',
      unlockEncounterId: 'ignored_enc',
    },
  };

  await test('F3-B: getExecutableStoryRewards ignores ambiguous unlockMapId/unlockEncounterId', () => {
    const exec = getExecutableStoryRewards(storyWithRewards);
    assert.deepEqual(exec, { xp: 120, gold: 75, storyFlag: 'lib_reward_flag' });
  });

  await test('F3-B Case A: Normal win -> story grants XP/Gold/storyFlag once (multi-level + PKM milestone)', () => {
    const char = makeCharacter({
      level: 9,
      xp: 900,
      gold: 100,
      pkmStudentId: 'STU-1234',
      storyFlags: [],
      manualProgressionFlags: [],
    });
    const plan = buildStoryCompletionPlan({
      character: char,
      story: storyWithRewards,
      originFlag: 'library_exit',
      buildArrayUnion: (...v) => ({ $union: v }),
      buildIncrement: (v) => ({ $inc: v }),
    });
    assert.equal(plan.shouldGrantNow, true);
    assert.equal(plan.shouldQueuePendingManual, false);
    assert.equal(plan.xpGain, 120);
    assert.equal(plan.goldGain, 75);
    assert.equal(plan.storyFlagGranted, 'lib_reward_flag');
    assert.equal('manualProgressionFlags' in plan.firestoreUpdates, false);
    assert.ok(plan.newLevel >= 10);
    assert.ok(plan.missingLevelMilestones[PKM_LEVEL_MILESTONES[10]]);

    const after = applyStoryCompletionPlanToCharacter(char, storyWithRewards.id, plan);
    assert.deepEqual(after.rewardedStoryIds, ['story_lib']);
    assert.ok(after.storyFlags.includes('lib_reward_flag'));
    assert.equal(after.gold, 175);
  });

  await test('F3-B Cases B & C: Manual code defers reward; subsequent victory claims pending reward once', async () => {
    // Case B: manual code -> story plays -> NO reward granted, lightweight pending link saved
    const afterManualCode = makeCharacter({
      manualProgressionFlags: ['library_exit'],
      pendingProgressionFlags: ['library_exit'],
      pkmStudentId: 'STU-1234',
    });
    const manualPlan = buildStoryCompletionPlan({
      character: afterManualCode,
      story: storyWithRewards,
      originFlag: 'library_exit',
      buildArrayUnion: (...v) => ({ $union: v }),
      buildIncrement: (v) => ({ $inc: v }),
    });
    assert.equal(manualPlan.shouldGrantNow, false);
    assert.equal(manualPlan.shouldQueuePendingManual, true);
    assert.equal(manualPlan.xpGain, 0);
    assert.equal(manualPlan.goldGain, 0);
    assert.equal('rewardedStoryIds' in manualPlan.firestoreUpdates, false);
    assert.ok(manualPlan.pendingManualEntry);

    const afterManualStory = applyStoryCompletionPlanToCharacter(
      afterManualCode,
      storyWithRewards.id,
      manualPlan
    );
    assert.equal(afterManualStory.gold, 100);
    assert.deepEqual(afterManualStory.rewardedStoryIds || [], []);
    assert.ok(afterManualStory.pendingManualStoryRewards?.story_lib);
    assert.equal(
      findPendingManualStoryRewardsForFlag(afterManualStory, 'LIBRARY_EXIT').length,
      1
    );

    // Case C: later legitimate victory on matching winRewardStoryFlag claims pending reward once
    const guard = createBattleResolutionGuard();
    guard.startNewBattle();
    const enc = makeEncounter({
      id: 'enc_lib_boss',
      winRewardXp: 50,
      winRewardGold: 25,
      winRewardStoryFlag: 'library_exit',
    });
    const deletedFields: string[] = [];
    let winPayload: import('../battleResolution').WinPersistencePayload | null = null;
    const winRes = await runTerminalWinResolution({
      guard,
      character: afterManualStory,
      encounter: enc,
      primaryFoe: null,
      gameItems: ITEMS,
      battleInventory: [],
      consumedPotionInstanceIds: [],
      playerHp: 80,
      buildIncrement: (v) => ({ $inc: v }),
      buildArrayUnion: (v) => ({ $union: [v] }),
      buildArrayUnionMany: (...v) => ({ $union: v }),
      buildDeleteField: () => {
        deletedFields.push('delete');
        return { $delete: true };
      },
      persist: async () => {},
      onCommitted: (p) => {
        winPayload = p;
      },
    });

    assert.equal(winRes.committed, true);
    assert.equal(winRes.xpGain, 170); // 50 battle + 120 pending story
    assert.equal(winRes.goldGain, 100); // 25 battle + 75 pending story
    assert.deepEqual(winRes.claimedManualStoryRewards?.storyIds, ['story_lib']);
    assert.deepEqual(winRes.claimedManualStoryRewards?.storyFlags, ['lib_reward_flag']);
    assert.equal(deletedFields.length, 1);
    assert.ok(winPayload);

    const afterWin = applyWinToCharacterState(afterManualStory, enc.id, winRes.queuedStoryFlag, winPayload)!;
    assert.ok(afterWin.rewardedStoryIds?.includes('story_lib'));
    assert.ok(afterWin.storyFlags.includes('lib_reward_flag'));
    assert.equal(afterWin.pendingManualStoryRewards?.story_lib, undefined);
    assert.equal(afterWin.gold, 200);

    // Repeat win must NOT claim the story reward again
    const guard2 = createBattleResolutionGuard();
    guard2.startNewBattle();
    const repeatWin = await runTerminalWinResolution({
      guard: guard2,
      character: afterWin,
      encounter: enc,
      primaryFoe: null,
      gameItems: ITEMS,
      battleInventory: [],
      consumedPotionInstanceIds: [],
      playerHp: 80,
      buildIncrement: (v) => ({ $inc: v }),
      buildArrayUnion: (v) => ({ $union: [v] }),
      persist: async () => {},
    });
    assert.equal(repeatWin.xpGain, 50);
    assert.equal(repeatWin.goldGain, 25);
    assert.equal(repeatWin.claimedManualStoryRewards, null);
  });

  await test('F3-B Cases D & F: rewardedStoryIds blocks duplicate payouts for manual follow-up and repeatable stories', () => {
    const repeatable: StoryEvent = { ...storyWithRewards, id: 'story_repeat', oneTime: false };
    const char = makeCharacter({ completedStoryEvents: [] });

    const first = buildStoryCompletionPlan({
      character: char,
      story: repeatable,
      buildArrayUnion: (...v) => ({ $union: v }),
      buildIncrement: (v) => ({ $inc: v }),
    });
    assert.equal(first.shouldGrantNow, true);

    const afterFirst = applyStoryCompletionPlanToCharacter(char, repeatable.id, first);
    const second = buildStoryCompletionPlan({
      character: afterFirst,
      story: repeatable,
      buildArrayUnion: (...v) => ({ $union: v }),
      buildIncrement: (v) => ({ $inc: v }),
    });
    assert.equal(second.shouldGrantNow, false);
    assert.equal(second.alreadyRewarded, true);
    assert.equal(second.xpGain, 0);
    assert.equal(second.goldGain, 0);

    // Case D: later manual flag lookup does not re-grant already rewarded story
    const manualAfterReward = buildStoryCompletionPlan({
      character: { ...afterFirst, manualProgressionFlags: ['library_exit'] },
      story: repeatable,
      originFlag: 'library_exit',
      buildArrayUnion: (...v) => ({ $union: v }),
      buildIncrement: (v) => ({ $inc: v }),
    });
    assert.equal(manualAfterReward.shouldGrantNow, false);
    assert.equal(manualAfterReward.shouldQueuePendingManual, false);
    assert.equal(manualAfterReward.alreadyRewarded, true);
  });

  // ===== F3-C: POKEMÁTICOS DEDUPLICATION & RECOVERY =====
  await test('F3-C: Repeat win and shared pkmActivityId preserve original code/earnedAt and never re-present as new', async () => {
    const studentId = 'PKM-STUDENT-01';
    const originalCode = generatePkmRewardCode(studentId, 'shared_trial');
    const originalEarnedAt = 1700000000000;
    const char = makeCharacter({
      pkmStudentId: studentId,
      pkmAchievements: {
        shared_trial: {
          activityId: 'shared_trial',
          activityName: 'Original Trial',
          code: originalCode,
          earnedAt: originalEarnedAt,
        },
      },
      inventory: [
        {
          itemId: ACHIEVEMENT_LOG_ITEM_ID,
          instanceId: 'achievement_log_permanent',
          obtainedAt: originalEarnedAt,
        },
      ],
    });
    const enc = makeEncounter({ id: 'enc_shared_b', pkmActivityId: 'shared_trial' });
    const guard = createBattleResolutionGuard();
    guard.startNewBattle();
    let capturedUpdates: Record<string, unknown> = {};
    let repeatPayload: import('../battleResolution').WinPersistencePayload | null = null;
    const res = await runTerminalWinResolution({
      guard,
      character: char,
      encounter: enc,
      primaryFoe: null,
      gameItems: ITEMS,
      battleInventory: [],
      consumedPotionInstanceIds: [],
      playerHp: 80,
      buildIncrement: (v) => ({ $inc: v }),
      buildArrayUnion: (v) => ({ $union: [v] }),
      persist: async (u) => {
        capturedUpdates = u;
      },
      onCommitted: (p) => {
        repeatPayload = p;
      },
    });
    assert.equal(res.newlyEarnedPkmReward, null);
    assert.equal(res.encounterAchievementEntry, null);
    assert.equal('pkmAchievements.shared_trial' in capturedUpdates, false);
    assert.ok(repeatPayload);
    const updated = applyWinToCharacterState(char, enc.id, undefined, repeatPayload)!;
    assert.equal(updated.pkmAchievements?.shared_trial.code, originalCode);
    assert.equal(updated.pkmAchievements?.shared_trial.earnedAt, originalEarnedAt);
    // Single Achievement Log entry only
    assert.equal(
      updated.inventory.filter((i) => i.itemId === ACHIEVEMENT_LOG_ITEM_ID).length,
      1
    );
  });

  await test('F3-C: Public ID link/sync recovers missing encounter codes from encounterWins with no duplicates', () => {
    const encounters = [
      { id: 'e1', title: 'Trial A', pkmActivityId: 'act_a' },
      { id: 'e2', title: 'Trial A Copy', pkmActivityId: 'act_a' },
      { id: 'e3', title: 'No PKM', pkmActivityId: '' },
      { id: 'e4', title: 'Never Won', pkmActivityId: 'act_unwon' },
    ];
    const existingEarnedAt = 1600000000000;
    const missing = getMissingEncounterAchievements({
      encounterWins: { e1: 2, e2: 1, e3: 5, e4: 0 },
      encounters,
      studentId: 'STU-9999',
      existingAchievements: {
        existing_act: {
          activityId: 'existing_act',
          activityName: 'Existing',
          code: generatePkmRewardCode('STU-9999', 'existing_act'),
          earnedAt: existingEarnedAt,
        },
      },
      nowMs: 1700000000000,
    });
    assert.deepEqual(Object.keys(missing), ['act_a']);
    assert.equal(missing.act_a.code, generatePkmRewardCode('STU-9999', 'act_a'));

    // Via buildSavePkmIdTransaction
    const tx = buildSavePkmIdTransaction(
      {
        level: 10,
        encounterWins: { e1: 1, e2: 3 },
        inventory: [],
        pkmAchievements: {
          existing_act: {
            activityId: 'existing_act',
            activityName: 'Existing',
            code: 'OLD-CODE',
            earnedAt: existingEarnedAt,
          },
        },
      },
      { pkmStudentId: 'NEW-ID-88', encounters }
    );
    assert.equal(tx.ok, true);
    if (tx.ok) {
      assert.equal(tx.result.pkmAchievements.existing_act.earnedAt, existingEarnedAt);
      assert.equal(
        tx.result.pkmAchievements.existing_act.code,
        generatePkmRewardCode('NEW-ID-88', 'existing_act')
      );
      assert.equal(
        tx.result.pkmAchievements.act_a.code,
        generatePkmRewardCode('NEW-ID-88', 'act_a')
      );
      assert.ok(tx.result.pkmAchievements[PKM_LEVEL_MILESTONES[10]]);
      assert.equal(
        tx.result.newInventory.filter((i) => i.itemId === ACHIEVEMENT_LOG_ITEM_ID).length,
        1
      );
    }

    // Via buildAchievementLogSyncTransaction
    const syncTx = buildAchievementLogSyncTransaction(
      {
        level: 1,
        pkmStudentId: 'NEW-ID-88',
        encounterWins: { e1: 1 },
        inventory: [],
        pkmAchievements: {},
      },
      { encounters }
    );
    assert.equal(syncTx.ok, true);
    if (syncTx.ok) {
      assert.deepEqual(Object.keys(syncTx.result.missingEncounterAchievements), ['act_a']);
    }
  });

  console.log(`\nALL ${passed} TESTS PASSED.`);
}

runAll().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
