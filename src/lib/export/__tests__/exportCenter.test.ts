import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildExportBundle,
  deriveTagInventory,
  filterAndTransformQuestions,
  filterItems,
  buildAllItems,
} from '../filters';
import {
  buildExportFilename,
  formatExportToCsv,
  formatExportToJson,
  formatExportToTxt,
} from '../formatters';
import {
  escapeCsvCell,
  isValidLocationDoc,
  sanitizeAssetRef,
  sanitizeMarkdownImages,
  serializeTimestamp,
} from '../sanitize';
import {
  getRequiredCollectionsForCategory,
  loadCategoryDatasets,
} from '../reader';
import {
  DEFAULT_ITEM_FILTERS,
  DEFAULT_QUESTION_FILTERS,
  FULL_AUDIT_QUESTION_OPTIONS,
  STUDENT_WORKSHEET_QUESTION_OPTIONS,
  type LoadedRawDatasets,
} from '../types';

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`PASS: ${name}`);
}

const FIXED_DATE = new Date('2026-12-26T12:00:00.000Z');
const FIXED_ISO = FIXED_DATE.toISOString();

const SYNTHETIC_RAW: LoadedRawDatasets = {
  items: [
    {
      id: 'item_sword_1',
      data: {
        id: 'sword_of_primes',
        name: 'Sword of Primes',
        description: 'Deals 1.5x damage, "sharp", line1\nline2',
        type: 'weapon',
        slot: 'mainHand',
        price: 120,
        order: 1,
        inShop: true,
        maxDurability: 25,
        imageUrl: 'https://firebasestorage.googleapis.com/v0/b/app/o/sword.png?alt=media&token=SECRET_TOKEN_123',
        stats: {
          a: 0,
          b: 0.5,
          c: -2.5,
          d: null,
          damage: { mult: 1.5 },
          time: { flat: -5, mult: 0.5 },
        },
        // Injected forbidden/private fields (must never appear in export)
        ownerUid: 'student_uid_secret',
        pkmStudentId: 'PKM_SECRET_999',
        apiKey: 'AIzaSySECRET',
      },
    },
    {
      id: 'item_hidden_relic',
      data: {
        id: 'hidden_relic',
        name: 'Hidden Relic',
        description: '=SUM(A1:A5) dangerous formula description',
        type: 'misc',
        price: 0,
        order: 2,
        inShop: false,
        goldValue: 50,
        imageUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ',
      },
    },
    {
      id: 'item_omitted_shop',
      data: {
        id: 'legacy_potion',
        name: 'Legacy Potion',
        description: 'No inShop key, no stats key',
        type: 'potion',
        price: 30,
        order: 3,
        imageUrl: 'javascript:alert(1)',
      },
    },
  ],
  locations: [
    {
      id: 'loc_1',
      data: {
        name: 'Forest of Algebra',
        description: 'Linear basics',
        order: 1,
        assignedTags: ['algebra', 'shared_tag', 'empty_unit_tag'],
      },
    },
    {
      id: 'loc_3',
      data: {
        name: 'Peak of Quadratics',
        description: 'Quadratic equations',
        order: 3,
        assignedTags: ['quadratics', 'shared_tag', 'Geometry'],
      },
    },
    // Auxiliary documents that MUST be excluded
    {
      id: 'loading_screen_settings',
      data: { tips: ['Read carefully'], backgroundUrl: 'https://example.com/bg.png' },
    },
    {
      id: 'system_icons',
      data: { gold: 'https://example.com/gold.png', hp: 'https://example.com/hp.png' },
    },
    {
      id: 'special_fight_loc2_sprite_boss',
      data: { name: 'Sprite Entry', imageUrl: 'https://example.com/sprite.png' },
    },
    {
      id: 'custom_config_no_order',
      data: { name: 'Not a real location' },
    },
  ],
  subAreas: [
    {
      id: 'sa_1',
      data: {
        locationId: 'loc_1',
        name: 'Entrance Glade',
        description: 'First clearing',
        order: 1,
        nodeType: 'encounter',
        x: 15.5,
        y: 80,
        previousSubAreaIds: [],
        unlockRequirements: { storyFlags: ['INTRO_DONE'], flagExpression: 'INTRO_DONE' },
      },
    },
  ],
  foes: [
    {
      id: 'foe_slime',
      data: {
        name: 'Number Slime',
        description: 'Basic jelly foe',
        emoji: '🟢',
        maxHp: 40,
        attackDamage: 8,
        imageUrl: 'https://cdn.example.com/slime.png?X-Goog-Signature=ABCDEF&expires=12345',
      },
    },
  ],
  encounters: [
    {
      id: 'enc_1',
      data: {
        title: '',
        description: '',
        order: 1,
        locationId: 'loc_1',
        subAreaId: 'sa_1',
        encounterType: 'battle',
        waves: [{ foeId: 'foe_slime', questionTags: ['algebra'] }],
        questionTags: ['algebra'],
        shuffleQuestions: true,
        timeMultiplier: 1.25,
        winRewardXp: 100,
        winRewardGold: 25,
        winRewardStoryFlag: 'SLIME_CLEARED',
        pkmActivityId: 'algebra_trial_01',
        pkmStudentId: 'SHOULD_NOT_EXPORT',
        studentCode: 'SECRET-CODE-XYZ',
      },
    },
  ],
  stories: [
    {
      id: 'story_intro',
      data: {
        id: 'intro_01',
        title: 'Opening Scene',
        triggerType: 'ON_LOGIN',
        triggerCondition: '',
        oneTime: true,
        scenes: [
          {
            id: 's1',
            speakerName: 'Wizard',
            text: 'Welcome to MathQuest!',
            speakerSprite: 'data:image/png;base64,SECRETBASE64',
            choices: [{ text: 'Ready!', nextSceneId: 'END' }],
          },
        ],
        rewards: { xp: 50, gold: 10, storyFlag: 'INTRO_DONE' },
      },
    },
  ],
  questions: [
    {
      id: 'q_modern_zero',
      data: {
        title: 'Solve linear equation',
        promptContent: [
          { type: 'text', value: 'Find x in:' },
          { type: 'latex', value: '\\frac{2x + 4}{2} = 5' },
          { type: 'image', value: 'https://storage.example.com/graph.png?token=TOPSECRET' },
        ],
        choicesContent: [
          { content: [{ type: 'latex', value: 'x = 3' }] },
          { content: [{ type: 'text', value: 'x = 4, or "maybe" 5' }] },
        ],
        correctIndex: 0, // Must NOT be treated as falsy!
        tags: ['Algebra'],
        groupId: 'grp_lin',
        order: 1,
        packId: 'pack_a',
        timeLimit: 60,
        rewardXp: 15,
        rewardGold: 5,
        solutionText: 'Multiply both sides by 2: 2x+4=10 => x=3',
        solutionUrl: 'https://example.com/sol?Signature=SIG999',
        aiSolution: {
          text: 'AI says x = 4',
          verifiedCorrectIndex: 1,
          isDiscrepancy: true,
          discrepancyNote: 'GM=A, AI=B',
          model: 'test-model',
          generatedAt: 1735214400000,
          locationOrder: 1,
        },
        createdAt: { seconds: 1735214400, nanoseconds: 0 },
        updatedAt: { toDate: () => new Date('2026-01-02T00:00:00.000Z') },
        password: 'LEAK_CHECK_PASSWORD',
      },
    },
    {
      id: 'q_group_part2',
      data: {
        title: 'Linear follow-up',
        promptType: 'text',
        promptText: 'Check with √(9) + π ≤ 10 and áñ symbols',
        promptLatex: 'x^2 - 9 = 0',
        promptImageUrl: 'data:image/jpeg;base64,HUGEBASE64DATA',
        choices: ['±3', '3', '-3'],
        choiceType: 'latex',
        correctIndex: 0,
        tags: ['algebra', 'quadratics'],
        groupId: 'grp_lin',
        order: 2,
        timeLimit: 90,
      },
    },
    {
      id: 'q_conflict',
      data: {
        title: 'Shared tag conflict',
        promptContent: [{ type: 'text', value: 'Conflict check' }],
        choicesContent: [
          { content: [{ type: 'text', value: 'Yes' }] },
          { content: [{ type: 'text', value: 'No' }] },
        ],
        correctIndex: 1,
        tags: ['shared_tag'],
        timeLimit: 45,
        solutionText: 'GM only solution',
      },
    },
    {
      id: 'q_untagged_unlocated',
      data: {
        title: 'Orphan question',
        promptText: '-2x + 3 formula-like start',
        choices: ['A', 'B'],
        correctIndex: 0,
        tags: [],
        timeLimit: 30,
      },
    },
  ],
};

async function runAll() {
  // 1. Exact numeric preservation on items
  await test('Items preserve exact numbers (1.5, 0.5, 0, null, missing, negative) and omit forbidden keys', () => {
    const items = buildAllItems(SYNTHETIC_RAW);
    assert.equal(items.length, 3);
    const sword = items.find((i) => i.documentId === 'item_sword_1')!;
    assert.equal(sword.stats?.a, 0);
    assert.equal(sword.stats?.b, 0.5);
    assert.equal(sword.stats?.c, -2.5);
    assert.equal(sword.stats?.d, null);
    assert.equal('xBonus' in (sword.stats ?? {}), false);
    assert.equal(sword.stats?.damage?.mult, 1.5);
    assert.equal(sword.stats?.time?.flat, -5);
    assert.equal(sword.stats?.time?.mult, 0.5);
    assert.equal('ownerUid' in sword, false);
    assert.equal('pkmStudentId' in sword, false);
    assert.equal('apiKey' in sword, false);
    assert.ok(sword.imageRef?.includes('REDACTED_SIGNED_PARAMS=true'));
    assert.ok(!sword.imageRef?.includes('SECRET_TOKEN_123'));

    const hidden = items.find((i) => i.documentId === 'item_hidden_relic')!;
    assert.equal(hidden.inShop, false);
    assert.equal(hidden.price, 0);
    assert.equal('stats' in hidden, false);
    assert.equal(hidden.imageRef, '[BASE64_IMAGE_OMITTED]');

    const omitted = items.find((i) => i.documentId === 'item_omitted_shop')!;
    assert.equal('inShop' in omitted, false);
    assert.equal(omitted.imageRef, '[UNSAFE_URL_REMOVED]');
  });

  // 2. Item filters
  await test('Item filters handle type, slot, shop status (true/false/omitted), and search', () => {
    const all = buildAllItems(SYNTHETIC_RAW);
    assert.equal(filterItems(all, { ...DEFAULT_ITEM_FILTERS, shopStatus: 'inShop' }).length, 2);
    assert.equal(filterItems(all, { ...DEFAULT_ITEM_FILTERS, shopStatus: 'notInShop' }).length, 1);
    assert.equal(filterItems(all, { ...DEFAULT_ITEM_FILTERS, type: 'weapon', slot: 'mainHand' }).length, 1);
    assert.equal(filterItems(all, { ...DEFAULT_ITEM_FILTERS, search: 'sword_of_primes' }).length, 1);
  });

  // 3. Auxiliary location doc filtering
  await test('Auxiliary docs inside locations are excluded and reported', () => {
    assert.equal(isValidLocationDoc('loading_screen_settings', { name: 'X', order: 1 }), false);
    assert.equal(isValidLocationDoc('system_icons', { gold: 'url' }), false);
    assert.equal(isValidLocationDoc('special_fight_loc2_sprite_a', { name: 'A', order: 1 }), false);
    assert.equal(isValidLocationDoc('custom_config_no_order', { name: 'No Order' }), false);
    assert.equal(isValidLocationDoc('loc_1', { name: 'Forest', order: 1 }), true);

    const bundle = buildExportBundle({ category: 'locations', raw: SYNTHETIC_RAW, exportedAt: FIXED_ISO });
    assert.equal(bundle.recordCount, 2);
    assert.equal(bundle.warnings?.skippedAuxiliaryLocations, 4);
  });

  // 4. Questions: modern, mixed, correctIndex: 0, GM vs AI discrepancy, image positions
  await test('Questions handle modern/mixed/legacy, correctIndex 0, GM vs AI separation, and image position', () => {
    const res = filterAndTransformQuestions(SYNTHETIC_RAW, DEFAULT_QUESTION_FILTERS, FULL_AUDIT_QUESTION_OPTIONS);
    assert.equal(res.records.length, 4);
    const q1 = res.records.find((q) => q.documentId === 'q_modern_zero')!;
    assert.equal(q1.structureType, 'modern');
    assert.equal(q1.correctIndex, 0);
    assert.equal(q1.correctLetter, 'A');
    assert.equal(q1.aiVerifiedCorrectIndex, 1);
    assert.equal(q1.aiVerifiedCorrectLetter, 'B');
    assert.equal(q1.aiIsDiscrepancy, true);
    assert.ok(q1.promptDisplay.includes('[Image 1:'));
    assert.ok(!q1.promptDisplay.includes('TOPSECRET'));
    assert.ok(q1.solutionUrl && !q1.solutionUrl.includes('SIG999'));
    assert.equal(q1.hasImageDependency, true);
    assert.equal('password' in q1, false);
    assert.equal(typeof q1.createdAt, 'string');
    assert.equal(q1.updatedAt, '2026-01-02T00:00:00.000Z');

    const q2 = res.records.find((q) => q.documentId === 'q_group_part2')!;
    assert.equal(q2.structureType, 'legacy');
    assert.ok(q2.promptDisplay.includes('√(9) + π ≤ 10'));
    assert.ok(q2.imageRefs?.includes('[BASE64_IMAGE_OMITTED]'));
  });

  // 5. Multi-tag ANY/ALL, multi-location conflict, untagged & unlocated
  await test('Question filters support ANY/ALL tags, conflicts, untagged, unlocated, and zero duplicates', () => {
    const anyRes = filterAndTransformQuestions(
      SYNTHETIC_RAW,
      { ...DEFAULT_QUESTION_FILTERS, tags: ['algebra', 'quadratics'], tagMatchMode: 'any' },
      { ...FULL_AUDIT_QUESTION_OPTIONS, includeCompleteGroups: false }
    );
    assert.equal(anyRes.records.length, 2);

    const allRes = filterAndTransformQuestions(
      SYNTHETIC_RAW,
      { ...DEFAULT_QUESTION_FILTERS, tags: ['algebra', 'quadratics'], tagMatchMode: 'all' },
      { ...FULL_AUDIT_QUESTION_OPTIONS, includeCompleteGroups: false }
    );
    assert.equal(allRes.records.length, 1);
    assert.equal(allRes.records[0].documentId, 'q_group_part2');
    // Should detect grp_lin as incomplete!
    assert.equal(allRes.incompleteGroupsDetected.length, 1);
    assert.equal(allRes.incompleteGroupsDetected[0].groupId, 'grp_lin');
    assert.equal(allRes.records[0].groupIncomplete, true);

    // Expanding complete groups pulls in q_modern_zero in exact order (1 then 2), no duplicates
    const expandedRes = filterAndTransformQuestions(
      SYNTHETIC_RAW,
      { ...DEFAULT_QUESTION_FILTERS, tags: ['algebra', 'quadratics'], tagMatchMode: 'all' },
      { ...FULL_AUDIT_QUESTION_OPTIONS, includeCompleteGroups: true }
    );
    assert.equal(expandedRes.records.length, 2);
    assert.deepEqual(expandedRes.records.map((r) => r.documentId), ['q_modern_zero', 'q_group_part2']);
    assert.equal(expandedRes.records[0].addedToCompleteGroup, true);

    const conflictRes = filterAndTransformQuestions(SYNTHETIC_RAW, DEFAULT_QUESTION_FILTERS, FULL_AUDIT_QUESTION_OPTIONS);
    const conflictQ = conflictRes.records.find((q) => q.documentId === 'q_conflict')!;
    assert.equal(conflictQ.hasLocationConflict, true);
    assert.equal(conflictQ.associatedLocationIds?.length, 2);

    const withoutTags = filterAndTransformQuestions(
      SYNTHETIC_RAW,
      { ...DEFAULT_QUESTION_FILTERS, withoutTags: true },
      FULL_AUDIT_QUESTION_OPTIONS
    );
    assert.equal(withoutTags.records.length, 1);
    assert.equal(withoutTags.records[0].documentId, 'q_untagged_unlocated');

    const withoutLocs = filterAndTransformQuestions(
      SYNTHETIC_RAW,
      { ...DEFAULT_QUESTION_FILTERS, withoutLocations: true },
      FULL_AUDIT_QUESTION_OPTIONS
    );
    assert.equal(withoutLocs.records.length, 1);
  });

  // 6. Combinable filters
  await test('Combinable filters apply AND logic across time range, discrepancy, and location', () => {
    const res = filterAndTransformQuestions(
      SYNTHETIC_RAW,
      {
        ...DEFAULT_QUESTION_FILTERS,
        locationIds: ['loc_1'],
        hasAiDiscrepancy: true,
        minTimeLimit: '50',
        maxTimeLimit: '70',
      },
      { ...FULL_AUDIT_QUESTION_OPTIONS, includeCompleteGroups: false }
    );
    assert.equal(res.records.length, 1);
    assert.equal(res.records[0].documentId, 'q_modern_zero');
  });

  // 7. Student Worksheet strict stripping across TXT, CSV, and JSON
  await test('Student Worksheet strips all answers, solutions, verification, and internal metadata across TXT/CSV/JSON', () => {
    const bundle = buildExportBundle({
      category: 'questions',
      raw: SYNTHETIC_RAW,
      questionOptions: STUDENT_WORKSHEET_QUESTION_OPTIONS,
      questionPreset: 'studentWorksheet',
      exportedAt: FIXED_ISO,
    });

    const jsonStr = formatExportToJson(bundle);
    const csvStr = formatExportToCsv(bundle);
    const txtStr = formatExportToTxt(bundle);

    const forbidden = [
      'correctIndex',
      'correctLetter',
      'correctAnswerContent',
      'solutionText',
      'solutionUrl',
      'aiSolutionText',
      'aiIsDiscrepancy',
      'aiDiscrepancyNote',
      'aiVerifiedCorrectIndex',
      'aiVerifiedCorrectLetter',
      'Multiply both sides by 2',
      'AI says x = 4',
      'GM=A, AI=B',
      'SIG999',
      'test-model',
      'rewardXp',
      'rewardGold',
      'packId',
    ];

    for (const token of forbidden) {
      assert.ok(!jsonStr.includes(token), `JSON leaked ${token}`);
      assert.ok(!csvStr.includes(token), `CSV leaked ${token}`);
      assert.ok(!txtStr.includes(token), `TXT leaked ${token}`);
    }

    // R1: Also verify internal metadata & IDs are completely excluded
    const wsInternalForbidden = [
      'documentId',
      'q_modern_zero',
      'q_group_part2',
      'q_conflict',
      'q_untagged_unlocated',
      'groupId',
      'grp_lin',
      'structureType',
      'associatedLocationIds',
      'associatedLocationNames',
      'hasLocationConflict',
      'loc_1',
      'loc_3',
      'loading_screen_settings',
      'system_icons',
      'skippedAuxiliaryLocationIds',
      'missingIds',
      'filters',
      '"tags"',
      'shared_tag',
      'Algebra',
      'includeCorrectAnswers',
      'incompleteGroups',
      'conflictQuestionCount',
    ];
    for (const token of wsInternalForbidden) {
      assert.ok(!jsonStr.includes(token), `Worksheet JSON leaked internal metadata: ${token}`);
      assert.ok(!csvStr.includes(token), `Worksheet CSV leaked internal metadata: ${token}`);
      assert.ok(!txtStr.includes(token), `Worksheet TXT leaked internal metadata: ${token}`);
    }

    // Pedagogical content & numbering MUST still be present
    assert.ok(txtStr.includes('Exercise #1'));
    assert.ok(txtStr.includes('Group 1'));
    assert.ok(txtStr.includes('Solve linear equation'));
    assert.ok(csvStr.includes('exerciseNumber,group,part,title,prompt,choiceCount,choices,timeLimit'));
    const wsParsed = JSON.parse(jsonStr);
    assert.equal(wsParsed.records[0].exerciseNumber, 1);
    assert.equal('warnings' in wsParsed, false);
    assert.equal('filters' in wsParsed, false);
  });

  // 8. Tags inventory including zero-question tag
  await test('Derived Tags inventory includes tags assigned to locations with 0 questions', () => {
    const { records } = deriveTagInventory(SYNTHETIC_RAW);
    const emptyTag = records.find((t) => t.normalizedTag === 'empty_unit_tag')!;
    assert.ok(emptyTag);
    assert.equal(emptyTag.questionCount, 0);
    assert.equal(emptyTag.assignedToLocationWithZeroQuestions, true);
    assert.deepEqual(emptyTag.associatedLocationNames, ['Forest of Algebra']);

    const shared = records.find((t) => t.normalizedTag === 'shared_tag')!;
    assert.equal(shared.hasLocationConflict, true);
    assert.equal(shared.questionCount, 1);

    const alg = records.find((t) => t.normalizedTag === 'algebra')!;
    assert.equal(alg.questionCount, 2);
    assert.equal(alg.gmSolutionCount, 1);
    assert.equal(alg.aiSolutionCount, 1);
    assert.equal(alg.aiDiscrepancyCount, 1);
    assert.equal(alg.noSolutionCount, 1);
  });

  // 9. CSV escaping, BOM, formula injection protection vs negative numbers
  await test('CSV preserves UTF-8 BOM, escapes quotes/newlines, guards formulas, and keeps negative numbers numeric', () => {
    assert.equal(escapeCsvCell(-5), '-5');
    assert.equal(escapeCsvCell(-0.5), '-0.5');
    assert.equal(escapeCsvCell(0), '0');
    assert.equal(escapeCsvCell(1.5), '1.5');
    assert.equal(escapeCsvCell(undefined), '');
    assert.equal(escapeCsvCell('=SUM(A1:A5)'), "'=SUM(A1:A5)");
    assert.equal(escapeCsvCell('+1+1'), "'+1+1");
    assert.equal(escapeCsvCell('-2x + 3'), "'-2x + 3");
    assert.equal(escapeCsvCell('@cmd'), "'@cmd");
    assert.equal(escapeCsvCell('a, "b"\nc'), '"a, ""b""\nc"');

    const itemBundle = buildExportBundle({ category: 'items', raw: SYNTHETIC_RAW, exportedAt: FIXED_ISO });
    const csv = formatExportToCsv(itemBundle);
    assert.ok(csv.startsWith('\uFEFF'));
    assert.ok(csv.includes('stats.damage.mult'));
    assert.ok(csv.includes(',1.5,'));
    assert.ok(csv.includes(',-2.5,'));
    assert.ok(csv.includes("'=SUM(A1:A5) dangerous formula description"));
    assert.ok(!csv.includes("'-2.5"));
  });

  // 10. JSON validity and exact numeric types
  await test('JSON export parses cleanly and retains exact types and non-restorable notice', () => {
    const bundle = buildExportBundle({ category: 'items', raw: SYNTHETIC_RAW, exportedAt: FIXED_ISO });
    const parsed = JSON.parse(formatExportToJson(bundle));
    assert.equal(parsed.exportVersion, '1.0.0');
    assert.equal(parsed.recordCount, 3);
    assert.ok(String(parsed.notice).includes('NOT a restorable Firestore backup'));
    const sword = parsed.records.find((r: { documentId: string }) => r.documentId === 'item_sword_1');
    assert.strictEqual(sword.stats.damage.mult, 1.5);
    assert.strictEqual(sword.stats.a, 0);
    assert.strictEqual(sword.stats.c, -2.5);
    assert.strictEqual(sword.stats.d, null);
    assert.strictEqual('xBonus' in sword.stats, false);
  });

  // 11. Filename generation
  await test('Export filenames follow safe descriptive conventions', () => {
    const locMap = new Map([['loc_3', { name: 'Peak of Quadratics', order: 3 }]]);
    assert.equal(
      buildExportFilename('items', {}, 'json', { date: FIXED_DATE }),
      'MathQuest_Items_2026-12-26.json'
    );
    assert.equal(
      buildExportFilename('questions', {}, 'txt', { date: FIXED_DATE }),
      'MathQuest_Questions_All_2026-12-26.txt'
    );
    assert.equal(
      buildExportFilename('questions', { locationIds: ['loc_3'] }, 'csv', {
        date: FIXED_DATE,
        locationLabelMap: locMap,
      }),
      'MathQuest_Questions_Location03_2026-12-26.csv'
    );
    assert.equal(
      buildExportFilename('questions', {}, 'txt', { date: FIXED_DATE, preset: 'studentWorksheet' }),
      'MathQuest_Questions_All_Worksheet_2026-12-26.txt'
    );
    assert.equal(
      buildExportFilename('tags', {}, 'csv', { date: FIXED_DATE }),
      'MathQuest_Tags_2026-12-26.csv'
    );
  });

  // 12. Remaining categories (subAreas, encounters, foes, stories)
  await test('Sub-Areas, Encounters (waves + pkmActivityId only), Foes, and Stories export cleanly', () => {
    const sa = buildExportBundle({ category: 'subAreas', raw: SYNTHETIC_RAW, exportedAt: FIXED_ISO });
    assert.equal(sa.recordCount, 1);

    const enc = buildExportBundle({ category: 'encounters', raw: SYNTHETIC_RAW, exportedAt: FIXED_ISO });
    const encJson = formatExportToJson(enc);
    assert.ok(encJson.includes('Number Slime')); // resolved from wave 1 foe!
    assert.ok(encJson.includes('algebra_trial_01'));
    assert.ok(!encJson.includes('SHOULD_NOT_EXPORT'));
    assert.ok(!encJson.includes('SECRET-CODE-XYZ'));

    const foes = buildExportBundle({ category: 'foes', raw: SYNTHETIC_RAW, exportedAt: FIXED_ISO });
    const foeTxt = formatExportToTxt(foes);
    assert.ok(!foeTxt.includes('ABCDEF'));

    const stories = buildExportBundle({ category: 'stories', raw: SYNTHETIC_RAW, exportedAt: FIXED_ISO });
    const storyJson = formatExportToJson(stories);
    assert.ok(storyJson.includes('[BASE64_IMAGE_OMITTED]'));
    assert.ok(!storyJson.includes('SECRETBASE64'));
  });

  // 13. URL sanitizer & timestamp edge cases
  await test('Sanitizer strips signed query params, credentials, and handles Timestamp-like objects', () => {
    assert.equal(
      sanitizeAssetRef('https://user:pass@cdn.example.com/img.png?Signature=XYZ&v=2'),
      'https://cdn.example.com/img.png?v=2&REDACTED_SIGNED_PARAMS=true'
    );
    assert.equal(sanitizeAssetRef('vbscript:msgbox(1)'), '[UNSAFE_URL_REMOVED]');
    assert.equal(serializeTimestamp({ _seconds: 0, _nanoseconds: 0 }), '1970-01-01T00:00:00.000Z');
  });

  // 14. On-demand read-only loader: collection allowlist & full-failure error handling
  await test('Loader fetches only required collections and throws on any failure without partial return', async () => {
    const called: string[] = [];
    const data = await loadCategoryDatasets({} as never, 'items', {
      fetchCollection: async (name) => {
        called.push(name);
        return [];
      },
    });
    assert.deepEqual(called, ['items']);
    assert.ok('items' in data);

    const allowedAll = new Set([
      ...getRequiredCollectionsForCategory('items'),
      ...getRequiredCollectionsForCategory('questions'),
      ...getRequiredCollectionsForCategory('locations'),
      ...getRequiredCollectionsForCategory('subAreas'),
      ...getRequiredCollectionsForCategory('encounters'),
      ...getRequiredCollectionsForCategory('foes'),
      ...getRequiredCollectionsForCategory('stories'),
      ...getRequiredCollectionsForCategory('tags'),
    ]);
    assert.equal(allowedAll.has('characters' as never), false);
    assert.equal(allowedAll.has('users' as never), false);
    assert.equal(allowedAll.has('reports' as never), false);

    await assert.rejects(
      () =>
        loadCategoryDatasets({} as never, 'questions', {
          fetchCollection: async (name) => {
            if (name === 'locations') throw new Error('permission-denied');
            return [{ id: 'q1', data: {} }];
          },
        }),
      /permission-denied/
    );
  });

  // 15. Static safety check: zero writes, zero onSnapshot, zero AI calls, zero side-effect panel imports
  await test('Static safety checks verify read-only architecture and /gm?tab=exports isolation', () => {
    const root = process.cwd();
    const filesToCheck = [
      'src/app/gm/panels/ExportCenterPanel.tsx',
      'src/lib/export/types.ts',
      'src/lib/export/sanitize.ts',
      'src/lib/export/questionUtils.ts',
      'src/lib/export/filters.ts',
      'src/lib/export/formatters.ts',
      'src/lib/export/reader.ts',
    ];

    const forbiddenPatterns = [
      /\b(setDoc|addDoc|updateDoc|deleteDoc|writeBatch|runTransaction|onSnapshot)\b/,
      /@google\/genai/,
      /LocationsPanel|QuestionsPanel/,
      /localStorage|sessionStorage/,
    ];

    for (const rel of filesToCheck) {
      const content = fs.readFileSync(path.join(root, rel), 'utf8');
      for (const re of forbiddenPatterns) {
        assert.equal(re.test(content), false, `Forbidden pattern ${re} found in ${rel}`);
      }
    }

    const gmPage = fs.readFileSync(path.join(root, 'src/app/gm/page.tsx'), 'utf8');
    assert.ok(gmPage.includes('useSearchParams()'));
    assert.ok(gmPage.includes('resolveInitialTab(searchParams.get("tab"))'));
    assert.ok(gmPage.includes('<Suspense'));
    assert.ok(gmPage.includes('activeTab === "exports" && <ExportCenterPanel />'));
  });

  // 16. R1 regression: Mixed question in Student Worksheet uses modern prompt only (no duplicate legacy prompt)
  await test('R1: Student Worksheet omits duplicate legacy prompt when modern promptContent exists', () => {
    const rawMixed: LoadedRawDatasets = {
      locations: [{ id: 'loc_1', data: { name: 'Alpha', order: 1, assignedTags: ['t1'] } }],
      questions: [
        {
          id: 'q_mix_ws',
          data: {
            title: 'Mixed Worksheet Check',
            promptContent: [{ type: 'text', value: 'MODERN_PROMPT_TEXT' }],
            promptText: 'LEGACY_PROMPT_DUPLICATE',
            promptLatex: 'LEGACY_LATEX_DUPLICATE',
            choicesContent: [{ content: [{ type: 'text', value: 'Opt A' }] }],
            choices: ['Opt A'],
            correctIndex: 0,
            tags: ['t1'],
            groupId: 'INTERNAL_GRP_99',
            order: 1,
            timeLimit: 60,
          },
        },
      ],
    };

    const wsBundle = buildExportBundle({
      category: 'questions',
      raw: rawMixed,
      questionOptions: STUDENT_WORKSHEET_QUESTION_OPTIONS,
      questionPreset: 'studentWorksheet',
      exportedAt: FIXED_ISO,
    });

    const jsonStr = formatExportToJson(wsBundle);
    const txtStr = formatExportToTxt(wsBundle);
    const csvStr = formatExportToCsv(wsBundle);

    for (const out of [jsonStr, txtStr, csvStr]) {
      assert.ok(out.includes('MODERN_PROMPT_TEXT'));
      assert.ok(!out.includes('LEGACY_PROMPT_DUPLICATE'));
      assert.ok(!out.includes('LEGACY_LATEX_DUPLICATE'));
      assert.ok(!out.includes('INTERNAL_GRP_99'));
      assert.ok(!out.includes('q_mix_ws'));
    }

    // Full Audit still keeps legacy fields for inspection
    const auditBundle = buildExportBundle({
      category: 'questions',
      raw: rawMixed,
      questionOptions: FULL_AUDIT_QUESTION_OPTIONS,
      questionPreset: 'fullAudit',
      exportedAt: FIXED_ISO,
    });
    const auditJson = formatExportToJson(auditBundle);
    assert.ok(auditJson.includes('LEGACY_PROMPT_DUPLICATE'));
    assert.ok(auditJson.includes('INTERNAL_GRP_99'));
  });

  // 17. R2 regression: Grouped questions across different locations remain contiguous regardless of input order
  await test('R2: Grouped questions across different locations never interleave across input permutations', () => {
    const locations = [
      { id: 'loc_a', data: { name: 'Location A', order: 1, assignedTags: ['ta'] } },
      { id: 'loc_b', data: { name: 'Location B', order: 2, assignedTags: ['tb'] } },
      { id: 'loc_c', data: { name: 'Location C', order: 3, assignedTags: ['tc'] } },
    ];
    const qA = {
      id: 'q_a',
      data: { title: 'G1', groupId: 'G', order: 1, tags: ['ta'], promptText: 'G1', choices: ['1'], correctIndex: 0, timeLimit: 30 },
    };
    const qB = {
      id: 'q_b',
      data: { title: 'X1', groupId: 'X', order: 1, tags: ['tb'], promptText: 'X1', choices: ['1'], correctIndex: 0, timeLimit: 30 },
    };
    const qC = {
      id: 'q_c',
      data: { title: 'G2', groupId: 'G', order: 2, tags: ['tc'], promptText: 'G2', choices: ['1'], correctIndex: 0, timeLimit: 30 },
    };

    const permutations = [
      [qA, qB, qC],
      [qC, qB, qA],
      [qB, qC, qA],
      [qB, qA, qC],
    ];

    for (const perm of permutations) {
      const res = filterAndTransformQuestions(
        { locations, questions: perm },
        DEFAULT_QUESTION_FILTERS,
        FULL_AUDIT_QUESTION_OPTIONS,
        'fullAudit'
      );
      const ids = res.records.map((r) => r.documentId);
      assert.deepEqual(ids, ['q_a', 'q_c', 'q_b'], `Unexpected order for permutation: ${ids.join(',')}`);
    }
  });

  // 18. R3 regression: Embedded Markdown images sanitized in all text fields while preserving math/links/newlines
  await test('R3: Embedded Markdown images are sanitized across text fields while preserving math, links, and newlines', () => {
    const sample =
      'Compute f(x) = (x+1)^2\nSee [docs](https://example.com/guide) and ![chart](https://cdn.example.com/a(1).png?token=SECRET&v=2) and ![b64](data:image/png;base64,ABC123)';
    const sanitizedKeep = sanitizeMarkdownImages(sample, true);
    assert.equal(sanitizedKeep.hasMarkdownImage, true);
    assert.ok(sanitizedKeep.text.includes('Compute f(x) = (x+1)^2\n'));
    assert.ok(sanitizedKeep.text.includes('[docs](https://example.com/guide)'));
    assert.ok(sanitizedKeep.text.includes('![chart](https://cdn.example.com/a(1).png?v=2&REDACTED_SIGNED_PARAMS=true)'));
    assert.ok(sanitizedKeep.text.includes('![b64]([BASE64_IMAGE_OMITTED])'));
    assert.ok(!sanitizedKeep.text.includes('SECRET'));
    assert.ok(!sanitizedKeep.text.includes('ABC123'));

    const sanitizedOmit = sanitizeMarkdownImages(sample, false);
    assert.ok(sanitizedOmit.text.includes('[Image omitted: chart]'));
    assert.ok(sanitizedOmit.text.includes('[Image omitted: b64]'));
    assert.ok(!sanitizedOmit.text.includes('cdn.example.com'));

    const rawMd: LoadedRawDatasets = {
      items: [
        {
          id: 'i_md',
          data: {
            id: 'i_md',
            name: 'Map Scroll',
            description: 'Shows ![map](https://cdn.example.com/map.png?Signature=SIGITEM)',
            type: 'misc',
            price: 10,
            order: 1,
          },
        },
      ],
      questions: [
        {
          id: 'q_md',
          data: {
            title: 'Markdown Question',
            promptText: 'Look at ![fig](https://cdn.example.com/fig.png?token=TOK_PROMPT)\nUse $f(x)$',
            choices: ['![c0](data:image/png;base64,CHOICE_B64)', 'Normal (x+1)'],
            correctIndex: 1,
            solutionText: 'Step 1 ![sol](https://cdn.example.com/sol.png?X-Goog-Signature=TOK_SOL)',
            aiSolution: { text: 'AI ![ai](https://cdn.example.com/ai.png?token=TOK_AI)' },
            tags: [],
            timeLimit: 60,
          },
        },
      ],
    };

    const itemJson = formatExportToJson(buildExportBundle({ category: 'items', raw: rawMd, exportedAt: FIXED_ISO }));
    assert.ok(!itemJson.includes('SIGITEM'));
    assert.ok(itemJson.includes('REDACTED_SIGNED_PARAMS=true'));

    const qAuditBundle = buildExportBundle({
      category: 'questions',
      raw: rawMd,
      questionOptions: FULL_AUDIT_QUESTION_OPTIONS,
      questionPreset: 'fullAudit',
      exportedAt: FIXED_ISO,
    });
    for (const out of [
      formatExportToJson(qAuditBundle),
      formatExportToTxt(qAuditBundle),
      formatExportToCsv(qAuditBundle),
    ]) {
      assert.ok(!out.includes('TOK_PROMPT'));
      assert.ok(!out.includes('CHOICE_B64'));
      assert.ok(!out.includes('TOK_SOL'));
      assert.ok(!out.includes('TOK_AI'));
      assert.ok(out.includes('Normal (x+1)'));
    }

    const qOmitBundle = buildExportBundle({
      category: 'questions',
      raw: rawMd,
      questionOptions: { ...STUDENT_WORKSHEET_QUESTION_OPTIONS, includeImageReferences: false },
      questionPreset: 'studentWorksheet',
      exportedAt: FIXED_ISO,
    });
    assert.ok(!formatExportToTxt(qOmitBundle).includes('cdn.example.com'));
    assert.ok(formatExportToTxt(qOmitBundle).includes('[Image omitted: fig]'));
  });

  // 19. R4 regression: Mixed question choice length mismatch preserves all 4 choices & flags discrepancy
  await test('R4: Mixed choices resolve per index, preserve extra legacy options, keep correctIndex, and flag discrepancies', () => {
    const rawMixedChoices: LoadedRawDatasets = {
      questions: [
        {
          id: 'q_mix_4',
          data: {
            title: 'Mixed Choices',
            promptText: 'Pick D',
            choicesContent: [
              { content: [{ type: 'text', value: 'Modern A' }] },
              { content: [] }, // empty modern slot -> fallback to legacy B
            ],
            choices: ['Legacy A', 'Legacy B', 'Legacy C', 'Legacy D'],
            correctIndex: 3,
            tags: [],
            timeLimit: 60,
          },
        },
      ],
    };

    const auditRes = filterAndTransformQuestions(
      rawMixedChoices,
      DEFAULT_QUESTION_FILTERS,
      FULL_AUDIT_QUESTION_OPTIONS,
      'fullAudit'
    );
    assert.equal(auditRes.structuralDiscrepancyCount, 1);
    const q = auditRes.records[0];
    assert.equal(q.choices.length, 4);
    assert.equal(q.choices[0].text, 'Modern A');
    assert.equal(q.choices[1].text, 'Legacy B');
    assert.equal(q.choices[2].text, 'Legacy C');
    assert.equal(q.choices[3].text, 'Legacy D');
    assert.equal(q.correctIndex, 3);
    assert.equal(q.correctLetter, 'D');
    assert.equal(q.correctAnswerContent, 'Legacy D');
    assert.equal(q.hasStructuralDiscrepancy, true);
    assert.ok(q.structuralDiscrepancies && q.structuralDiscrepancies.length >= 2);
    assert.equal(q.legacyChoices?.length, 4);

    // Student Worksheet keeps all 4 choices without leaking internal discrepancy metadata
    const wsRes = filterAndTransformQuestions(
      rawMixedChoices,
      DEFAULT_QUESTION_FILTERS,
      STUDENT_WORKSHEET_QUESTION_OPTIONS,
      'studentWorksheet'
    );
    assert.equal(wsRes.structuralDiscrepancyCount, 1); // GM UI still sees the warning!
    const wsRec = wsRes.records[0];
    assert.equal(wsRec.choices.length, 4);
    assert.equal(wsRec.choices[3].text, 'Legacy D');
    assert.equal('structuralDiscrepancies' in wsRec, false);
    assert.equal('legacyChoices' in wsRec, false);
  });

  // 20. R5 regression: Group ID exact match vs partial search (G1, G10, G11)
  await test('R5: Group ID exact match returns only G1 while partial search matches G1, G10, G11', () => {
    const rawGroups: LoadedRawDatasets = {
      questions: [
        { id: 'q1', data: { title: 'One', groupId: 'G1', order: 1, promptText: '1', choices: ['a'], correctIndex: 0, tags: [], timeLimit: 30 } },
        { id: 'q10', data: { title: 'Ten', groupId: 'G10', order: 1, promptText: '10', choices: ['a'], correctIndex: 0, tags: [], timeLimit: 30 } },
        { id: 'q11', data: { title: 'Eleven', groupId: 'G11', order: 1, promptText: '11', choices: ['a'], correctIndex: 0, tags: [], timeLimit: 30 } },
      ],
    };

    const exactRes = filterAndTransformQuestions(
      rawGroups,
      { ...DEFAULT_QUESTION_FILTERS, groupId: 'G1', groupMatchMode: 'exact' },
      FULL_AUDIT_QUESTION_OPTIONS
    );
    assert.deepEqual(exactRes.records.map((r) => r.documentId), ['q1']);

    const partialRes = filterAndTransformQuestions(
      rawGroups,
      { ...DEFAULT_QUESTION_FILTERS, groupId: 'G1', groupMatchMode: 'partial' },
      FULL_AUDIT_QUESTION_OPTIONS
    );
    assert.deepEqual(partialRes.records.map((r) => r.documentId), ['q1', 'q10', 'q11']);
  });

  // 21. R6 & R7 checks: stale refresh protection and single-pass precomputedQuestionResult reuse
  await test('R6 & R7: ExportCenterPanel guards failed refreshes and reuses single-pass question transformation', () => {
    const panel = fs.readFileSync(path.join(process.cwd(), 'src/app/gm/panels/ExportCenterPanel.tsx'), 'utf8');
    assert.ok(panel.includes('refreshErrorByCategory'));
    assert.ok(panel.includes('allowStaleDownloadByCategory'));
    assert.ok(panel.includes('isDownloadBlockedByStaleRefresh'));
    assert.ok(panel.includes('Use Previous Snapshot'));
    assert.ok(panel.includes('Refresh failed — keeping previous snapshot'));
    assert.ok(panel.includes('precomputedQuestionResult: questionMetaInfo ?? undefined'));
  });

  // 22. F3-D: Encounter itemRewards export (key, drop, explicit [], and legacy winRewardItems)
  await test('F3-D: Encounters export itemRewards and legacy winRewardItems across JSON/CSV/TXT without secrets', () => {
    const rawF3: LoadedRawDatasets = {
      ...SYNTHETIC_RAW,
      encounters: [
        {
          id: 'enc_new_rewards',
          data: {
            title: 'Vault Guardian',
            order: 1,
            encounterType: 'battle',
            questionTags: ['algebra'],
            winRewardItems: ['legacy_ignored_sword'],
            itemRewards: [
              { itemId: 'vault_key', rewardType: 'key', probability: 100, oncePerGame: true, secret: 'NOPE' },
              { itemId: 'ruby_gem', rewardType: 'drop', probability: 12.5, oncePerGame: false },
            ],
            pkmStudentId: 'SHOULD_NOT_LEAK',
          },
        },
        {
          id: 'enc_explicit_empty',
          data: {
            title: 'No Loot Fight',
            order: 2,
            encounterType: 'battle',
            questionTags: ['algebra'],
            winRewardItems: ['old_potion'],
            itemRewards: [],
          },
        },
      ],
    };

    const bundle = buildExportBundle({ category: 'encounters', raw: rawF3, exportedAt: FIXED_ISO });
    assert.equal(bundle.recordCount, 2);

    const json = formatExportToJson(bundle);
    assert.ok(json.includes('"itemId": "vault_key"'));
    assert.ok(json.includes('"rewardType": "key"'));
    assert.ok(json.includes('"oncePerGame": true'));
    assert.ok(json.includes('"itemId": "ruby_gem"'));
    assert.ok(json.includes('"probability": 12.5'));
    assert.ok(json.includes('"legacy_ignored_sword"'));
    assert.ok(json.includes('"itemRewards": []'));
    assert.ok(!json.includes('SHOULD_NOT_LEAK'));
    assert.ok(!json.includes('NOPE'));

    const csv = formatExportToCsv(bundle);
    assert.ok(csv.includes('itemRewards'));
    assert.ok(csv.includes('vault_key (key, 100%, oncePerGame)'));
    assert.ok(csv.includes('ruby_gem (drop, 12.5%)'));
    assert.ok(csv.includes('old_potion'));
    assert.ok(csv.includes('[]'));

    const txt = formatExportToTxt(bundle);
    assert.ok(txt.includes('Item Rewards:'));
    assert.ok(txt.includes('- vault_key | type: key | probability: 100% | oncePerGame: true'));
    assert.ok(txt.includes('- ruby_gem | type: drop | probability: 12.5% | oncePerGame: false'));
    assert.ok(txt.includes('Item Rewards: (explicitly empty)'));
  });

  console.log(`\nALL ${passed} TESTS PASSED.`);
}

runAll().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
