import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { GameItem, GameLocation, StoryEvent } from '../../types/game';
import {
  buildItemSavePayload,
  buildLocationTagIndex,
  buildQuestionTagCounts,
  buildStorySavePayload,
  cloneStoryEvent,
  formatLocationConflictMessage,
  formatSearchableLocations,
  generateUniqueSceneId,
  getSharedTagConflicts,
  resolveBatchAiLocationDecision,
  resolveQuestionLocations,
  resolveSingleAiLocationOrder,
  validateStoryDraft,
} from '../gmDataIntegrity';
import { canBuyItem, canSellItem } from '../itemPolicy';

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`PASS: ${name}`);
}

const ROOT = path.resolve(__dirname, '../../..');

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

function assertNoUndefinedDeep(value: unknown, trail = 'root') {
  assert.notEqual(value, undefined, `Unexpected undefined at ${trail}`);
  if (Array.isArray(value)) {
    value.forEach((item, idx) => assertNoUndefinedDeep(item, `${trail}[${idx}]`));
  } else if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      assertNoUndefinedDeep(v, `${trail}.${k}`);
    }
  }
}

const LOCATIONS_FIXTURE: Array<Pick<GameLocation, 'id' | 'name' | 'order' | 'assignedTags'>> = [
  { id: 'loc_lib', name: 'Library', order: 1, assignedTags: ['Linear', 'zero-q-tag'] },
  { id: 'loc_ridge', name: 'Polynomial Ridge', order: 2, assignedTags: ['Quadratics', ' shared '] },
  { id: 'loc_grove', name: 'Calculus Grove', order: 3, assignedTags: ['SHARED', 'Derivatives'] },
  { id: 'loc_twin_a', name: 'Twin Tower A', order: 4, assignedTags: ['TwinTag'] },
  { id: 'loc_twin_b', name: 'Twin Tower B', order: 4, assignedTags: ['TwinTag'] },
];

async function run() {
  // ============================================================================
  // F2-A: TAG PRESERVATION & DEDUPED CASE-INSENSITIVE COUNTS
  // ============================================================================

  await test('F2-A: buildQuestionTagCounts normalizes case/whitespace and dedupes per question', () => {
    const result = buildQuestionTagCounts([
      { tags: ['Quadratics', ' quadratics ', 'QUADRATICS', 'Linear'] },
      { tags: ['quadratics', ''] },
      { tags: ['  linear'] },
      { tags: undefined },
    ]);

    assert.equal(result.normalizedCounts.get('quadratics'), 2);
    assert.equal(result.normalizedCounts.get('linear'), 2);
    assert.equal(result.normalizedCounts.has(''), false);
    assert.equal(result.sortedTags.length, 2);
    assert.equal(result.sortedTags[0].label, 'Linear');
    assert.equal(result.sortedTags[1].label, 'Quadratics');
  });

  await test('F2-A: zero-question assigned tags remain preserved in location tag index', () => {
    const index = buildLocationTagIndex(LOCATIONS_FIXTURE);
    assert.deepEqual(index.get('zero-q-tag'), [{ id: 'loc_lib', name: 'Library', order: 1 }]);
    const resolved = resolveQuestionLocations(['zero-q-tag'], index);
    assert.equal(resolved.locationOrder, 1);
    assert.equal(resolved.locationName, 'Library');
  });

  await test('F2-A: static guard ensures zero automatic tag pruning writes in LocationsPanel and QuestionsPanel', () => {
    const locationsSrc = readRepoFile('src/app/gm/panels/LocationsPanel.tsx');
    const questionsSrc = readRepoFile('src/app/gm/panels/QuestionsPanel.tsx');

    // Neither panel may issue updateDoc against locations collection
    assert.doesNotMatch(locationsSrc, /updateDoc\s*\(/);
    assert.doesNotMatch(questionsSrc, /updateDoc\s*\(\s*doc\s*\(\s*db\s*,\s*['"]locations['"]/);

    // No misleading auto-prune messages or alert() in LocationsPanel
    assert.doesNotMatch(locationsSrc, /Automatically pruned/i);
    assert.doesNotMatch(locationsSrc, /\balert\s*\(/);
    assert.doesNotMatch(questionsSrc, /Auto-pruned dead tag/i);
    assert.doesNotMatch(questionsSrc, /has no remaining questions and was removed/i);

    // Both panels use the shared integrity helpers
    assert.match(locationsSrc, /buildQuestionTagCounts/);
    assert.match(locationsSrc, /buildLocationTagIndex/);
    assert.match(locationsSrc, /getSharedTagConflicts/);
    assert.match(questionsSrc, /buildQuestionTagCounts/);
    assert.match(questionsSrc, /buildLocationTagIndex/);
    assert.match(questionsSrc, /resolveQuestionLocations/);
    assert.match(questionsSrc, /resolveEffectiveSingleAiScope/);
    assert.match(questionsSrc, /runExplanationBatch/);
    assert.match(readRepoFile('src/lib/explanations.ts'), /resolveBatchAiLocationDecision/);
  });

  // ============================================================================
  // F2-B: MULTI-LOCATION RESOLUTION & AI LOCATION CONTEXT
  // ============================================================================

  await test('F2-B: resolves 1 tag -> 1 loc, many tags -> 1 loc, unassigned tags', () => {
    const index = buildLocationTagIndex(LOCATIONS_FIXTURE);

    const single = resolveQuestionLocations(['linear'], index);
    assert.equal(single.isAmbiguous, false);
    assert.equal(single.isConflict, false);
    assert.equal(single.locationOrder, 1);
    assert.equal(single.locationName, 'Library');

    const manySame = resolveQuestionLocations(['linear', '  ZERO-Q-TAG '], index);
    assert.equal(manySame.matchedLocations.length, 1);
    assert.equal(manySame.isAmbiguous, false);
    assert.equal(manySame.locationOrder, 1);

    const none = resolveQuestionLocations(['unknown-tag'], index);
    assert.equal(none.matchedLocations.length, 0);
    assert.equal(none.locationOrder, null);
    assert.equal(none.isAmbiguous, false);
    assert.equal(formatSearchableLocations(none), 'unassigned');
  });

  await test('F2-B: preserves shared-tag conflicts and multi-location matches without picking first/last', () => {
    const index = buildLocationTagIndex(LOCATIONS_FIXTURE);

    // 1 shared tag -> 2 locations
    const shared = resolveQuestionLocations(['Shared'], index);
    assert.equal(shared.isAmbiguous, true);
    assert.equal(shared.isConflict, true);
    assert.equal(shared.locationOrder, null);
    assert.equal(shared.locationName, null);
    assert.deepEqual(
      shared.matchedLocations.map((l) => l.id),
      ['loc_ridge', 'loc_grove']
    );
    assert.equal(
      formatLocationConflictMessage(shared.matchedLocations),
      'Shared tag: Polynomial Ridge, Calculus Grove'
    );

    // Many tags -> many locations
    const multi = resolveQuestionLocations(['Linear', 'Derivatives'], index);
    assert.equal(multi.isAmbiguous, true);
    assert.equal(multi.locationOrder, null);
    assert.deepEqual(
      multi.matchedLocations.map((l) => l.id),
      ['loc_lib', 'loc_grove']
    );

    // Searchable string contains ALL matching location names and orders
    const searchable = formatSearchableLocations(multi).toLowerCase();
    assert.ok(searchable.includes('library'));
    assert.ok(searchable.includes('calculus grove'));
    assert.ok(searchable.includes('loc 1'));
    assert.ok(searchable.includes('loc 3'));

    // Conflict map flags shared and twin tags
    const conflicts = getSharedTagConflicts(LOCATIONS_FIXTURE);
    assert.equal(conflicts.has('shared'), true);
    assert.equal(conflicts.has('twintag'), true);
    assert.equal(conflicts.has('linear'), false);
  });

  await test('F2-B: deduplicates strictly by location.id even when two locations share the same order', () => {
    const resolved = resolveQuestionLocations(['twintag'], LOCATIONS_FIXTURE);
    assert.equal(resolved.matchedLocations.length, 2);
    assert.equal(resolved.isAmbiguous, true);
    assert.equal(resolved.locationOrder, null);
    assert.deepEqual(
      resolved.matchedLocations.map((l) => l.id),
      ['loc_twin_a', 'loc_twin_b']
    );
  });

  await test('F2-B: single and batch AI location resolution handle ambiguity without guessing', () => {
    const index = buildLocationTagIndex(LOCATIONS_FIXTURE);

    // Single AI
    assert.deepEqual(
      resolveSingleAiLocationOrder({
        tags: ['linear'],
        locationsOrIndex: index,
        explicitLocationOrder: null,
      }),
      { ok: true, locationOrder: 1, source: 'detected' }
    );
    assert.deepEqual(
      resolveSingleAiLocationOrder({
        tags: ['unmapped'],
        locationsOrIndex: index,
        explicitLocationOrder: null,
      }),
      { ok: true, locationOrder: null, source: 'universal' }
    );
    const singleAmbig = resolveSingleAiLocationOrder({
      tags: ['shared'],
      locationsOrIndex: index,
      explicitLocationOrder: null,
    });
    assert.equal(singleAmbig.ok, false);
    if (!singleAmbig.ok) {
      assert.equal(singleAmbig.reason, 'ambiguous');
      assert.equal(singleAmbig.matchedLocations.length, 2);
    }
    assert.deepEqual(
      resolveSingleAiLocationOrder({
        tags: ['shared'],
        locationsOrIndex: index,
        explicitLocationOrder: 2,
      }),
      { ok: true, locationOrder: 2, source: 'explicit' }
    );

    // Batch AI
    const batchUnique = resolveBatchAiLocationDecision({
      tags: ['linear'],
      locationsOrIndex: index,
      autoDetect: true,
      fallbackLocationOrder: null,
    });
    assert.equal(batchUnique.action, 'generate');
    if (batchUnique.action === 'generate') assert.equal(batchUnique.locationOrder, 1);

    const batchZero = resolveBatchAiLocationDecision({
      tags: ['unmapped'],
      locationsOrIndex: index,
      autoDetect: true,
      fallbackLocationOrder: null,
    });
    assert.equal(batchZero.action, 'generate');
    if (batchZero.action === 'generate') assert.equal(batchZero.locationOrder, null);

    const batchSkip = resolveBatchAiLocationDecision({
      tags: ['shared'],
      locationsOrIndex: index,
      autoDetect: true,
      fallbackLocationOrder: null,
    });
    assert.equal(batchSkip.action, 'skip');
    if (batchSkip.action === 'skip') assert.equal(batchSkip.reason, 'ambiguous');

    const batchFallback = resolveBatchAiLocationDecision({
      tags: ['shared'],
      locationsOrIndex: index,
      autoDetect: true,
      fallbackLocationOrder: 5,
    });
    assert.equal(batchFallback.action, 'generate');
    if (batchFallback.action === 'generate') assert.equal(batchFallback.locationOrder, 5);

    const batchManual = resolveBatchAiLocationDecision({
      tags: ['shared'],
      locationsOrIndex: index,
      autoDetect: false,
      fallbackLocationOrder: 4,
    });
    assert.equal(batchManual.action, 'generate');
    if (batchManual.action === 'generate') assert.equal(batchManual.locationOrder, 4);
  });

  // ============================================================================
  // F2-C: ITEM EDITOR DATA INTEGRITY
  // ============================================================================

  await test('F2-C: static guard ensures no placehold.co, inShop checkbox present, and 0 bugs fixed', () => {
    const itemsSrc = readRepoFile('src/app/gm/panels/ItemsPanel.tsx');
    assert.doesNotMatch(itemsSrc, /placehold\.co/);
    assert.match(itemsSrc, /Available in shops/);
    assert.match(itemsSrc, /buildItemSavePayload/);
    assert.doesNotMatch(itemsSrc, /item\.maxDurability\s*\|\|\s*""/);
    assert.doesNotMatch(itemsSrc, /item\.price\s*\|\|\s*0/);
  });

  await test('F2-C: preserves omitted inShop on legacy items unless explicitly toggled, no placehold.co', () => {
    const legacyItem: GameItem & Record<string, unknown> = {
      id: 'legacy_potion',
      name: 'Legacy Tonic',
      description: 'Old item',
      type: 'potion',
      price: 0,
      order: 2,
      customVendorFlag: 'keep-me',
      stats: {
        heal: { flat: 25 },
        legacyMeta: { tier: 'bronze' },
      } as any,
    };

    const untouchedPayload = buildItemSavePayload({
      originalItem: legacyItem,
      inShopTouched: false,
      form: {
        id: 'legacy_potion',
        name: 'Legacy Tonic Updated',
        description: 'Old item',
        price: 0,
        type: 'potion',
        slot: 'mainHand',
        order: 2,
        imageUrl: '',
        maxDurability: '',
        inShop: true,
        valA: '',
        valB: '',
        valC: '',
        valD: '',
        valX: '',
        dmgMult: '',
        healFlat: 25,
        healMult: '',
        maxHpFlat: '',
        maxHpMult: '',
        timeFlat: '',
        timeMult: '',
      },
    });

    assert.equal('inShop' in untouchedPayload, false);
    assert.equal('imageUrl' in untouchedPayload, false);
    assert.equal(untouchedPayload.price, 0);
    assert.equal(untouchedPayload.customVendorFlag, 'keep-me');
    assert.deepEqual((untouchedPayload.stats as any).legacyMeta, { tier: 'bronze' });
    assertNoUndefinedDeep(untouchedPayload);

    // Explicitly unchecking sets inShop: false
    const hiddenPayload = buildItemSavePayload({
      originalItem: legacyItem,
      inShopTouched: true,
      form: {
        id: 'legacy_potion',
        name: 'Legacy Tonic Updated',
        description: 'Old item',
        price: 0,
        type: 'potion',
        slot: 'mainHand',
        order: 2,
        imageUrl: '',
        maxDurability: '',
        inShop: false,
        valA: '',
        valB: '',
        valC: '',
        valD: '',
        valX: '',
        dmgMult: '',
        healFlat: 25,
        healMult: '',
        maxHpFlat: '',
        maxHpMult: '',
        timeFlat: '',
        timeMult: '',
      },
    });
    assert.equal(hiddenPayload.inShop, false);

    // New item defaults inShop: true
    const newPayload = buildItemSavePayload({
      originalItem: null,
      inShopTouched: false,
      form: {
        id: 'new_blade',
        name: 'New Blade',
        description: 'Fresh',
        price: 15,
        type: 'weapon',
        slot: 'mainHand',
        order: 1,
        imageUrl: '   ',
        maxDurability: 0,
        inShop: true,
        valA: -1.5,
        valB: 0,
        valC: '',
        valD: '',
        valX: 0,
        dmgMult: 0,
        healFlat: '',
        healMult: '',
        maxHpFlat: '',
        maxHpMult: '',
        timeFlat: '',
        timeMult: 1.15,
      },
    });
    assert.equal(newPayload.inShop, true);
    assert.equal('imageUrl' in newPayload, false);
    assert.equal(newPayload.maxDurability, 0);
    assert.equal(newPayload.slot, 'mainHand');
    assert.equal((newPayload.stats as any).a, -1.5);
    assert.equal((newPayload.stats as any).b, 0);
    assert.equal((newPayload.stats as any).xBonus, 0);
    assert.equal((newPayload.stats as any).damage.mult, 0);
    assert.equal((newPayload.stats as any).time.mult, 1.15);
    assertNoUndefinedDeep(newPayload);
  });

  await test('F2-C: explicitly deletes cleared optional fields (slot, maxDurability, imageUrl, stats)', () => {
    const existingWeapon: GameItem & Record<string, unknown> = {
      id: 'hero_blade',
      name: 'Hero Blade',
      description: 'Sharp',
      type: 'weapon',
      slot: 'mainHand',
      price: 50,
      imageUrl: 'https://example.com/blade.png',
      maxDurability: 20,
      inShop: true,
      archiveNote: 'keep',
      stats: {
        a: 1,
        damage: { mult: 0.25 },
        heal: { flat: 10 },
      },
    };

    const cleared = buildItemSavePayload({
      originalItem: existingWeapon,
      inShopTouched: false,
      form: {
        id: 'hero_blade',
        name: 'Hero Blade',
        description: 'Converted to misc',
        price: 50,
        type: 'misc',
        slot: 'mainHand',
        order: 1,
        imageUrl: '',
        maxDurability: '',
        inShop: true,
        valA: '',
        valB: '',
        valC: '',
        valD: '',
        valX: '',
        dmgMult: '',
        healFlat: '',
        healMult: '',
        maxHpFlat: '',
        maxHpMult: '',
        timeFlat: '',
        timeMult: '',
      },
    });

    assert.equal('slot' in cleared, false);
    assert.equal('maxDurability' in cleared, false);
    assert.equal('imageUrl' in cleared, false);
    assert.equal('a' in (cleared.stats as any), false);
    assert.equal('damage' in (cleared.stats as any), false);
    assert.equal('heal' in (cleared.stats as any), false);
    assert.equal(cleared.archiveNote, 'keep');
    assert.equal(cleared.inShop, true);
    assertNoUndefinedDeep(cleared);
  });

  await test('F2-C: itemPolicy canBuyItem/canSellItem remain unchanged', () => {
    const defBase: GameItem = { id: 'a', name: 'A', description: '', type: 'potion', price: 10 };
    assert.equal(canBuyItem(defBase).allowed, true);
    assert.equal(canBuyItem({ ...defBase, inShop: true }).allowed, true);
    assert.equal(canBuyItem({ ...defBase, inShop: false }).allowed, true);
    assert.equal(canBuyItem({ ...defBase, id: 'gift_gm_note' }).allowed, false);
    assert.equal(
      canSellItem({ itemId: 'a', instanceId: 'inst_1', obtainedAt: 1 }, { ...defBase, inShop: false }).allowed,
      true
    );
    assert.equal(
      canSellItem({ itemId: 'gift_gm_note', instanceId: 'inst_2', obtainedAt: 1 }, { ...defBase, id: 'gift_gm_note' }).allowed,
      false
    );
  });

  // ============================================================================
  // F2-D: STORY EDITOR DATA INTEGRITY
  // ============================================================================

  await test('F2-D: static guard verifies Story Flag, Choices, legacy unlock preservation, and runtime note', () => {
    const storiesSrc = readRepoFile('src/app/gm/panels/StoriesPanel.tsx');
    assert.match(storiesSrc, /Story Flag/);
    assert.match(storiesSrc, /Choices \(Optional\)/);
    assert.match(storiesSrc, /XP, Gold, and Story Flag are granted once per game/i);
    assert.match(storiesSrc, /Rewards are granted only once per game, even if this story can be replayed\./i);
    assert.match(storiesSrc, /buildStorySavePayload/);
    assert.match(storiesSrc, /validateStoryDraft/);
    assert.match(storiesSrc, /generateUniqueSceneId/);
    assert.match(storiesSrc, /cloneStoryEvent/);
  });

  await test('F2-D: cloneStoryEvent prevents draft mutation of original loaded story', () => {
    const original: StoryEvent = {
      id: 'story_1',
      title: 'Intro',
      triggerType: 'ON_LOGIN',
      triggerCondition: '',
      oneTime: false,
      scenes: [
        {
          id: 'scene_1',
          text: 'Hello',
          speakerName: 'Guide',
          nextSceneId: 'END',
          choices: [{ text: 'Go', nextSceneId: 'END' }],
        },
      ],
      rewards: { xp: 10, gold: 5, storyFlag: 'FLAG_INTRO' },
    };

    const draft = cloneStoryEvent(original);
    draft.scenes[0].text = 'Modified';
    draft.scenes[0].choices![0].text = 'Changed choice';
    draft.rewards!.xp = 999;

    assert.equal(original.scenes[0].text, 'Hello');
    assert.equal(original.scenes[0].choices![0].text, 'Go');
    assert.equal(original.rewards!.xp, 10);
    assert.equal(original.oneTime, false);
  });

  await test('F2-D: generateUniqueSceneId avoids collisions after deletions', () => {
    assert.equal(generateUniqueSceneId([]), 'scene_1');
    assert.equal(
      generateUniqueSceneId([{ id: 'scene_1' }, { id: 'scene_3' }]),
      'scene_4'
    );
    assert.equal(
      generateUniqueSceneId([{ id: 'intro' }, { id: 'scene_2' }]),
      'scene_3'
    );
  });

  await test('F2-D: buildStorySavePayload preserves unknown metadata, removes empty choices[], and deletes cleared optionals', () => {
    const originalStory: StoryEvent & Record<string, unknown> = {
      id: 'story_meta',
      title: 'Original',
      triggerType: 'ON_VICTORY',
      triggerCondition: 'boss_1',
      oneTime: false,
      authorNote: 'do-not-drop',
      scenes: [
        {
          id: 's1',
          text: 'Welcome',
          speakerName: 'Sage',
          speakerSprite: 'https://example.com/sage.png',
          backgroundUrl: 'https://example.com/bg.png',
          musicUrl: 'https://example.com/bgm.mp3',
          videoUrl: 'https://example.com/intro.mp4',
          loopVideo: false,
          fadeIn: false,
          fadeOut: true,
          nextSceneId: 's2',
          choices: [{ text: 'Continue', nextSceneId: 's2', choiceMeta: 'keep' } as any],
          sceneMeta: 'preserve-me',
        } as any,
        {
          id: 's2',
          text: 'Name?',
          command: 'PROMPT_NAME',
          nextSceneId: 'END',
        },
      ],
      rewards: {
        xp: 0,
        gold: 100,
        unlockMapId: 'map_2',
        unlockEncounterId: 'enc_9',
        storyFlag: 'FLAG_DONE',
        customRewardTag: 'silver',
      } as any,
    };

    // Round-trip preserving choices & all fields
    const roundTrip = buildStorySavePayload({
      originalStory,
      draft: {
        id: 'story_meta',
        title: 'Original',
        triggerType: 'ON_VICTORY',
        triggerCondition: 'boss_1',
        oneTime: false,
        scenes: cloneStoryEvent(originalStory).scenes,
        rewardXp: 0,
        rewardGold: 100,
        unlockMapId: 'map_2',
        unlockEncounterId: 'enc_9',
        storyFlag: 'FLAG_DONE',
      },
    });

    assert.equal(roundTrip.oneTime, false);
    assert.equal(roundTrip.authorNote, 'do-not-drop');
    assert.equal((roundTrip.scenes as any[])[0].sceneMeta, 'preserve-me');
    assert.equal((roundTrip.scenes as any[])[0].choices[0].choiceMeta, 'keep');
    assert.equal((roundTrip.scenes as any[])[0].loopVideo, false);
    assert.equal((roundTrip.scenes as any[])[0].fadeIn, false);
    assert.equal((roundTrip.scenes as any[])[1].command, 'PROMPT_NAME');
    assert.equal((roundTrip.rewards as any).xp, 0);
    assert.equal((roundTrip.rewards as any).gold, 100);
    assert.equal((roundTrip.rewards as any).customRewardTag, 'silver');
    assertNoUndefinedDeep(roundTrip);

    // Removing last choice MUST omit `choices` completely (never `choices: []`)
    // Clearing unlockMapId & storyFlag MUST delete them without dropping unlockEncounterId or customRewardTag
    const editedScenes = cloneStoryEvent(originalStory).scenes;
    editedScenes[0].choices = [];
    const cleaned = buildStorySavePayload({
      originalStory,
      draft: {
        id: 'story_meta',
        title: 'Original',
        triggerType: 'ON_VICTORY',
        triggerCondition: 'boss_1',
        oneTime: false,
        scenes: editedScenes,
        rewardXp: 0,
        rewardGold: 0,
        unlockMapId: '',
        unlockEncounterId: 'enc_9',
        storyFlag: '',
      },
    });

    assert.equal('choices' in (cleaned.scenes as any[])[0], false);
    assert.equal('unlockMapId' in (cleaned.rewards as any), false);
    assert.equal('storyFlag' in (cleaned.rewards as any), false);
    assert.equal((cleaned.rewards as any).unlockEncounterId, 'enc_9');
    assert.equal((cleaned.rewards as any).customRewardTag, 'silver');
    assert.equal((cleaned.rewards as any).gold, 0);
    assertNoUndefinedDeep(cleaned);
  });

  await test('F2-D: validateStoryDraft distinguishes legacy warnings from new blocking errors', () => {
    const legacyStory: StoryEvent = {
      id: 'legacy_s',
      title: 'Legacy',
      triggerType: 'ON_LOGIN',
      triggerCondition: '',
      oneTime: true,
      scenes: [
        { id: 's1', text: 'Hi', nextSceneId: 'ghost_scene' },
        { id: 's2', text: 'End', nextSceneId: 'END' },
      ],
    };

    // Unchanged legacy dangling ref -> warning, NOT blocking
    const unchanged = validateStoryDraft(cloneStoryEvent(legacyStory).scenes, legacyStory);
    assert.equal(unchanged.hasBlockingErrors, false);
    assert.equal(unchanged.legacyWarnings.length, 1);

    // Deleting s2 referenced by a NEW target or creating duplicate ID -> blocking
    const withDup = cloneStoryEvent(legacyStory).scenes;
    withDup.push({ id: 's1', text: 'Dup', nextSceneId: 'END' });
    const dupCheck = validateStoryDraft(withDup, legacyStory);
    assert.equal(dupCheck.hasBlockingErrors, true);
    assert.ok(dupCheck.newErrors.some((e) => e.kind === 'duplicate_scene_id'));

    // New dangling choice target -> blocking
    const withBadChoice = cloneStoryEvent(legacyStory).scenes;
    withBadChoice[1].choices = [{ text: 'Bad', nextSceneId: 'missing_target' }];
    const choiceCheck = validateStoryDraft(withBadChoice, legacyStory);
    assert.equal(choiceCheck.hasBlockingErrors, true);
    assert.ok(choiceCheck.newErrors.some((e) => e.kind === 'dangling_choice'));

    // PROMPT_NAME + choices -> blocking
    const withPromptChoices = cloneStoryEvent(legacyStory).scenes;
    withPromptChoices[1].command = 'PROMPT_NAME';
    withPromptChoices[1].choices = [{ text: 'Oops', nextSceneId: 'END' }];
    const promptCheck = validateStoryDraft(withPromptChoices, legacyStory);
    assert.equal(promptCheck.hasBlockingErrors, true);
    assert.ok(promptCheck.newErrors.some((e) => e.kind === 'prompt_name_with_choices'));
  });

  console.log(`\nALL ${passed} F2 TESTS PASSED`);
}

run().catch((err) => {
  console.error('F2 TEST FAILED:', err);
  process.exit(1);
});
