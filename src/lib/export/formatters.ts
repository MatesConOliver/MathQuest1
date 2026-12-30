import type {
  AnyExportRecord,
  ExportBundle,
  ExportCategory,
  ExportEncounterRecord,
  ExportFoeRecord,
  ExportFormat,
  ExportItemRecord,
  ExportLocationRecord,
  ExportQuestionRecord,
  ExportStoryRecord,
  ExportSubAreaRecord,
  ExportTagRecord,
} from './types';
import { escapeCsvCell, omitUndefined } from './sanitize';

const UTF8_BOM = '\uFEFF';

function sanitizeFilenameSegment(raw: string): string {
  return raw
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '')
    .slice(0, 40);
}

/**
 * Generates descriptive, filesystem-safe export filenames such as:
 * - MathQuest_Items_2026-12-26.json
 * - MathQuest_Questions_All_2026-12-26.txt
 * - MathQuest_Questions_Location03_2026-12-26.csv
 * - MathQuest_Tags_2026-12-26.csv
 */
export function buildExportFilename(
  category: ExportCategory,
  filters: Record<string, unknown>,
  format: ExportFormat,
  options?: {
    date?: Date;
    locationLabelMap?: Map<string, { name: string; order?: number }>;
    preset?: string;
  }
): string {
  const d = options?.date ?? new Date();
  const datePart = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;

  const categoryLabels: Record<ExportCategory, string> = {
    items: 'Items',
    questions: 'Questions',
    locations: 'Locations',
    subAreas: 'SubAreas',
    encounters: 'Encounters',
    foes: 'Foes',
    stories: 'Stories',
    tags: 'Tags',
  };

  const parts = ['MathQuest', categoryLabels[category]];

  if (category === 'questions') {
    const locIds = Array.isArray(filters.locationIds)
      ? (filters.locationIds as string[]).filter(Boolean)
      : [];
    const tags = Array.isArray(filters.tags) ? (filters.tags as string[]).filter(Boolean) : [];
    const hasCustomFilter =
      locIds.length > 0 ||
      tags.length > 0 ||
      filters.withoutTags === true ||
      filters.withoutLocations === true ||
      (typeof filters.solutionStatus === 'string' && filters.solutionStatus !== 'all') ||
      filters.hasGmSolution === true ||
      filters.hasAiSolution === true ||
      filters.hasNoSolution === true ||
      filters.hasAiDiscrepancy === true ||
      (typeof filters.minTimeLimit === 'string' && filters.minTimeLimit.trim() !== '') ||
      (typeof filters.maxTimeLimit === 'string' && filters.maxTimeLimit.trim() !== '') ||
      (typeof filters.groupId === 'string' && filters.groupId.trim() !== '') ||
      (typeof filters.search === 'string' && filters.search.trim() !== '');

    if (locIds.length === 1 && tags.length === 0) {
      const locInfo = options?.locationLabelMap?.get(locIds[0]);
      if (locInfo && typeof locInfo.order === 'number' && Number.isFinite(locInfo.order)) {
        parts.push(`Location${String(locInfo.order).padStart(2, '0')}`);
      } else {
        parts.push(sanitizeFilenameSegment(locInfo?.name || locIds[0]) || 'Filtered');
      }
    } else if (tags.length === 1 && locIds.length === 0) {
      parts.push(`Tag_${sanitizeFilenameSegment(tags[0]) || 'Filtered'}`);
    } else if (hasCustomFilter) {
      parts.push('Filtered');
    } else {
      parts.push('All');
    }

    if (options?.preset === 'studentWorksheet') {
      parts.push('Worksheet');
    }
  } else if (category === 'items') {
    const shopStatus = filters.shopStatus;
    const type = filters.type;
    if (typeof type === 'string' && type !== 'all') {
      parts.push(sanitizeFilenameSegment(type));
    }
    if (shopStatus === 'inShop') parts.push('InShop');
    if (shopStatus === 'notInShop') parts.push('NotInShop');
  }

  parts.push(datePart);
  return `${parts.filter(Boolean).join('_')}.${format}`;
}

export function getMimeType(format: ExportFormat): string {
  switch (format) {
    case 'json':
      return 'application/json;charset=utf-8';
    case 'csv':
      return 'text/csv;charset=utf-8';
    case 'txt':
      return 'text/plain;charset=utf-8';
  }
}

/**
 * Formats an ExportBundle as pretty-printed JSON while preserving exact
 * numeric types, `null`, booleans, arrays, and omitting absent keys.
 */
export function formatExportToJson<T extends AnyExportRecord>(bundle: ExportBundle<T>): string {
  const cleanBundle = omitUndefined(bundle as unknown as Record<string, unknown>);
  return JSON.stringify(cleanBundle, null, 2);
}

function formatFiltersSummary(filters: Record<string, unknown>): string {
  const entries = Object.entries(filters).filter(([, val]) => {
    if (val === undefined || val === null || val === '' || val === false || val === 'all') {
      return false;
    }
    if (Array.isArray(val) && val.length === 0) return false;
    return true;
  });

  if (entries.length === 0) return 'None (all records)';
  return entries
    .map(([k, v]) => `${k}=${Array.isArray(v) ? v.join('|') : String(v)}`)
    .join('; ');
}

function formatCsvTable(headers: string[], rows: Array<Array<unknown>>): string {
  const lines = [
    headers.map((h) => escapeCsvCell(h)).join(','),
    ...rows.map((row) =>
      row.map((cell) => escapeCsvCell(cell, { nullLiteral: 'null' })).join(',')
    ),
  ];
  return UTF8_BOM + lines.join('\r\n');
}

function buildItemsCsv(records: ExportItemRecord[]): string {
  const headers = [
    'documentId',
    'itemId',
    'name',
    'description',
    'type',
    'slot',
    'price',
    'order',
    'inShop',
    'maxDurability',
    'goldValue',
    'stats.a',
    'stats.b',
    'stats.c',
    'stats.d',
    'stats.xBonus',
    'stats.damage.mult',
    'stats.maxHp.flat',
    'stats.maxHp.mult',
    'stats.heal.flat',
    'stats.heal.mult',
    'stats.time.flat',
    'stats.time.mult',
    'imageRef',
  ];

  const rows = records.map((item) => [
    item.documentId,
    item.itemId,
    item.name,
    item.description,
    item.type,
    item.slot,
    item.price,
    item.order,
    item.inShop,
    item.maxDurability,
    item.goldValue,
    item.stats?.a,
    item.stats?.b,
    item.stats?.c,
    item.stats?.d,
    item.stats?.xBonus,
    item.stats?.damage?.mult,
    item.stats?.maxHp?.flat,
    item.stats?.maxHp?.mult,
    item.stats?.heal?.flat,
    item.stats?.heal?.mult,
    item.stats?.time?.flat,
    item.stats?.time?.mult,
    item.imageRef,
  ]);

  return formatCsvTable(headers, rows);
}

function buildQuestionsCsv(
  records: ExportQuestionRecord[],
  options?: Record<string, unknown>,
  preset?: string
): string {
  const includeImages = options?.includeImageReferences !== false;

  if (preset === 'studentWorksheet') {
    const wsHeaders: string[] = [
      'exerciseNumber',
      'group',
      'part',
      'title',
      'prompt',
      'choiceCount',
      'choices',
      'timeLimit',
    ];
    if (includeImages) {
      wsHeaders.push('hasImageDependency', 'imageRefs');
    }

    const wsRows = records.map((q) => {
      const row: Array<unknown> = [
        q.exerciseNumber,
        q.groupNumber !== undefined ? `Group ${q.groupNumber}` : undefined,
        q.partNumber,
        q.title,
        q.promptDisplay,
        q.choices.length,
        q.choices.map((c) => `${c.letter}) ${c.text}`).join(' || '),
        q.timeLimit,
      ];
      if (includeImages) {
        row.push(q.hasImageDependency, q.imageRefs?.join('; '));
      }
      return row;
    });

    return formatCsvTable(wsHeaders, wsRows);
  }

  const includeAnswers = options?.includeCorrectAnswers !== false;
  const includeGm = options?.includeGmSolutions !== false;
  const includeAi = options?.includeAiSolutions !== false;
  const includeAiVerify = options?.includeAiVerification !== false;
  const includeTech = options?.includeTechnicalMetadata !== false;

  const headers: string[] = [
    'documentId',
    'title',
    'structureType',
    'groupId',
    'order',
    'groupIncomplete',
    'prompt',
    'choiceCount',
    'choices',
    'hasStructuralDiscrepancy',
    'structuralDiscrepancies',
    'tags',
    'associatedLocations',
    'hasLocationConflict',
    'timeLimit',
  ];

  if (includeImages) {
    headers.push('hasImageDependency', 'imageRefs');
  }
  if (includeAnswers) {
    headers.push('correctIndex', 'correctLetter', 'correctAnswerContent');
  }
  if (includeGm) {
    headers.push('gmSolutionText', 'solutionUrl');
  }
  if (includeAi) {
    headers.push('aiSolutionText');
  }
  if (includeAiVerify) {
    headers.push(
      'aiIsDiscrepancy',
      'aiDiscrepancyNote',
      'aiVerifiedCorrectIndex',
      'aiVerifiedCorrectLetter'
    );
  }
  if (includeTech) {
    headers.push('packId', 'rewardXp', 'rewardGold', 'aiModel', 'aiGeneratedAt', 'aiLocationOrder');
  }

  const rows = records.map((q) => {
    const row: Array<unknown> = [
      q.documentId,
      q.title,
      q.structureType,
      q.groupId,
      q.order,
      q.groupIncomplete,
      q.promptDisplay,
      q.choices.length,
      q.choices.map((c) => `${c.letter}) ${c.text}`).join(' || '),
      q.hasStructuralDiscrepancy,
      q.structuralDiscrepancies?.join(' | '),
      q.tags?.join('; '),
      q.associatedLocationNames?.join('; '),
      q.hasLocationConflict,
      q.timeLimit,
    ];

    if (includeImages) {
      row.push(q.hasImageDependency, q.imageRefs?.join('; '));
    }
    if (includeAnswers) {
      row.push(q.correctIndex, q.correctLetter, q.correctAnswerContent);
    }
    if (includeGm) {
      row.push(q.solutionText, q.solutionUrl);
    }
    if (includeAi) {
      row.push(q.aiSolutionText);
    }
    if (includeAiVerify) {
      row.push(
        q.aiIsDiscrepancy,
        q.aiDiscrepancyNote,
        q.aiVerifiedCorrectIndex,
        q.aiVerifiedCorrectLetter
      );
    }
    if (includeTech) {
      row.push(q.packId, q.rewardXp, q.rewardGold, q.aiModel, q.aiGeneratedAt, q.aiLocationOrder);
    }

    return row;
  });

  return formatCsvTable(headers, rows);
}

function buildLocationsCsv(records: ExportLocationRecord[]): string {
  const headers = [
    'documentId',
    'name',
    'order',
    'description',
    'assignedTags',
    'subAreaCount',
    'subAreaNames',
    'unlockStoryFlags',
    'unlockFlagExpression',
    'unlockSkills',
    'pathColor',
    'imageRef',
  ];

  const rows = records.map((l) => [
    l.documentId,
    l.name,
    l.order,
    l.description,
    l.assignedTags.join('; '),
    l.subAreaCount,
    l.subAreaNames.join('; '),
    l.unlockRequirements?.storyFlags?.join('; '),
    l.unlockRequirements?.flagExpression ?? l.unlockRequirements?.flagLogic?.expressionText,
    l.unlockRequirements?.skills ? JSON.stringify(l.unlockRequirements.skills) : undefined,
    l.pathColor,
    l.imageRef,
  ]);

  return formatCsvTable(headers, rows);
}

function buildSubAreasCsv(records: ExportSubAreaRecord[]): string {
  const headers = [
    'documentId',
    'name',
    'locationId',
    'locationName',
    'order',
    'nodeType',
    'x',
    'y',
    'description',
    'customDescription',
    'previousSubAreaIds',
    'encounterCount',
    'encounterTitles',
    'unlockStoryFlags',
    'unlockFlagExpression',
    'customEmoji',
    'pinColor',
    'imageRef',
  ];

  const rows = records.map((sa) => [
    sa.documentId,
    sa.name,
    sa.locationId,
    sa.locationName,
    sa.order,
    sa.nodeType,
    sa.x,
    sa.y,
    sa.description,
    sa.customDescription,
    sa.previousSubAreaIds?.join('; '),
    sa.encounterCount,
    sa.encounterTitles.join('; '),
    sa.unlockRequirements?.storyFlags?.join('; '),
    sa.unlockRequirements?.flagExpression ?? sa.unlockRequirements?.flagLogic?.expressionText,
    sa.customEmoji,
    sa.pinColor,
    sa.imageRef,
  ]);

  return formatCsvTable(headers, rows);
}

function buildEncountersCsv(records: ExportEncounterRecord[]): string {
  const headers = [
    'documentId',
    'title',
    'rawTitle',
    'encounterType',
    'locationId',
    'locationName',
    'subAreaId',
    'subAreaName',
    'order',
    'foeId',
    'waves',
    'questionTags',
    'legacyQuestionTag',
    'shuffleQuestions',
    'timeMultiplier',
    'damagePerCorrect',
    'winRewardXp',
    'winRewardGold',
    'winRewardItems',
    'itemRewards',
    'winRewardStoryFlag',
    'pkmActivityId',
    'specialFightId',
    'phase2TimeSpeedPercent',
    'shopItemIds',
    'emoji',
    'imageRef',
    'description',
  ];

  const rows = records.map((enc) => [
    enc.documentId,
    enc.title,
    enc.rawTitle,
    enc.encounterType,
    enc.locationId,
    enc.locationName,
    enc.subAreaId,
    enc.subAreaName,
    enc.order,
    enc.foeId,
    enc.waves
      ?.map((w) =>
        `Wave ${w.waveNumber}: ${w.foeName || w.foeId}${w.questionTags?.length ? ` [${w.questionTags.join('|')}]` : ''}`
      )
      .join(' ; '),
    enc.questionTags.join('; '),
    enc.legacyQuestionTag,
    enc.shuffleQuestions,
    enc.timeMultiplier,
    enc.damagePerCorrect,
    enc.winRewardXp,
    enc.winRewardGold,
    enc.winRewardItems?.join('; '),
    Array.isArray(enc.itemRewards)
      ? enc.itemRewards.length === 0
        ? '[]'
        : enc.itemRewards
            .map(
              (r) =>
                `${r.itemId} (${r.rewardType}${r.probability !== undefined && r.probability !== null ? `, ${r.probability}%` : ''}${r.oncePerGame ? ', oncePerGame' : ''})`
            )
            .join('; ')
      : undefined,
    enc.winRewardStoryFlag,
    enc.pkmActivityId,
    enc.specialFightId,
    enc.phase2TimeSpeedPercent,
    enc.shopItemIds?.join('; '),
    enc.emoji,
    enc.imageRef,
    enc.description,
  ]);

  return formatCsvTable(headers, rows);
}

function buildFoesCsv(records: ExportFoeRecord[]): string {
  const headers = ['documentId', 'name', 'emoji', 'maxHp', 'attackDamage', 'description', 'imageRef'];
  const rows = records.map((f) => [
    f.documentId,
    f.name,
    f.emoji,
    f.maxHp,
    f.attackDamage,
    f.description,
    f.imageRef,
  ]);
  return formatCsvTable(headers, rows);
}

function buildStoriesCsv(records: ExportStoryRecord[]): string {
  const headers = [
    'documentId',
    'storyId',
    'title',
    'triggerType',
    'triggerCondition',
    'oneTime',
    'sceneCount',
    'rewardXp',
    'rewardGold',
    'rewardUnlockMapId',
    'rewardUnlockEncounterId',
    'rewardStoryFlag',
    'scenesSummary',
  ];

  const rows = records.map((s) => [
    s.documentId,
    s.storyId,
    s.title,
    s.triggerType,
    s.triggerCondition,
    s.oneTime,
    s.sceneCount,
    s.rewards?.xp,
    s.rewards?.gold,
    s.rewards?.unlockMapId,
    s.rewards?.unlockEncounterId,
    s.rewards?.storyFlag,
    s.scenes
      .map((sc) => `[${sc.id}] ${sc.speakerName ? `${sc.speakerName}: ` : ''}${sc.text}`)
      .join(' || '),
  ]);

  return formatCsvTable(headers, rows);
}

function buildTagsCsv(records: ExportTagRecord[]): string {
  const headers = [
    'tag',
    'questionCount',
    'associatedLocations',
    'hasLocationConflict',
    'assignedToLocationWithZeroQuestions',
    'gmSolutionCount',
    'aiSolutionCount',
    'noSolutionCount',
    'aiDiscrepancyCount',
  ];

  const rows = records.map((t) => [
    t.tag,
    t.questionCount,
    t.associatedLocationNames.join('; '),
    t.hasLocationConflict,
    t.assignedToLocationWithZeroQuestions,
    t.gmSolutionCount,
    t.aiSolutionCount,
    t.noSolutionCount,
    t.aiDiscrepancyCount,
  ]);

  return formatCsvTable(headers, rows);
}

export function formatExportToCsv<T extends AnyExportRecord>(bundle: ExportBundle<T>): string {
  switch (bundle.category) {
    case 'items':
      return buildItemsCsv(bundle.records as unknown as ExportItemRecord[]);
    case 'questions':
      return buildQuestionsCsv(
        bundle.records as unknown as ExportQuestionRecord[],
        bundle.options,
        bundle.preset
      );
    case 'locations':
      return buildLocationsCsv(bundle.records as unknown as ExportLocationRecord[]);
    case 'subAreas':
      return buildSubAreasCsv(bundle.records as unknown as ExportSubAreaRecord[]);
    case 'encounters':
      return buildEncountersCsv(bundle.records as unknown as ExportEncounterRecord[]);
    case 'foes':
      return buildFoesCsv(bundle.records as unknown as ExportFoeRecord[]);
    case 'stories':
      return buildStoriesCsv(bundle.records as unknown as ExportStoryRecord[]);
    case 'tags':
      return buildTagsCsv(bundle.records as unknown as ExportTagRecord[]);
  }
}

function fmtExact(val: unknown): string {
  if (val === undefined) return '(missing)';
  if (val === null) return 'null';
  return String(val);
}

function pushIfPresent(lines: string[], label: string, value: unknown): void {
  if (value === undefined) return;
  if (Array.isArray(value)) {
    if (value.length === 0) return;
    lines.push(`${label}: ${value.join(', ')}`);
    return;
  }
  lines.push(`${label}: ${fmtExact(value)}`);
}

function formatTxtRecord(
  category: ExportCategory,
  record: AnyExportRecord,
  index: number,
  options?: Record<string, unknown>,
  preset?: string
): string {
  const isWorksheet = category === 'questions' && preset === 'studentWorksheet';
  const lines: string[] = [
    isWorksheet ? `--- Exercise #${(record as ExportQuestionRecord).exerciseNumber ?? index + 1} ---` : `--- Record #${index + 1} ---`,
  ];

  switch (category) {
    case 'items': {
      const item = record as ExportItemRecord;
      lines.push(`Document ID: ${item.documentId}`);
      pushIfPresent(lines, 'Logical Item ID', item.itemId);
      pushIfPresent(lines, 'Name', item.name);
      pushIfPresent(lines, 'Type', item.type);
      pushIfPresent(lines, 'Equipment Slot', item.slot);
      lines.push(`Price: ${fmtExact(item.price)}`);
      lines.push(`Order: ${fmtExact(item.order)}`);
      lines.push(`In Shop: ${fmtExact(item.inShop)}`);
      pushIfPresent(lines, 'Max Durability', item.maxDurability);
      pushIfPresent(lines, 'Gold Value', item.goldValue);
      pushIfPresent(lines, 'Description', item.description);
      pushIfPresent(lines, 'Image Ref', item.imageRef);
      lines.push('Stats (exact stored values, unmodified):');
      if (!item.stats) {
        lines.push('  (no stats object present)');
      } else {
        lines.push(`  stats.a: ${fmtExact(item.stats.a)}`);
        lines.push(`  stats.b: ${fmtExact(item.stats.b)}`);
        lines.push(`  stats.c: ${fmtExact(item.stats.c)}`);
        lines.push(`  stats.d: ${fmtExact(item.stats.d)}`);
        lines.push(`  stats.xBonus: ${fmtExact(item.stats.xBonus)}`);
        lines.push(`  stats.damage.mult: ${fmtExact(item.stats.damage?.mult)}`);
        lines.push(`  stats.maxHp.flat: ${fmtExact(item.stats.maxHp?.flat)}`);
        lines.push(`  stats.maxHp.mult: ${fmtExact(item.stats.maxHp?.mult)}`);
        lines.push(`  stats.heal.flat: ${fmtExact(item.stats.heal?.flat)}`);
        lines.push(`  stats.heal.mult: ${fmtExact(item.stats.heal?.mult)}`);
        lines.push(`  stats.time.flat: ${fmtExact(item.stats.time?.flat)}`);
        lines.push(`  stats.time.mult: ${fmtExact(item.stats.time?.mult)}`);
      }
      break;
    }

    case 'questions': {
      const q = record as ExportQuestionRecord;
      const includeImages = options?.includeImageReferences !== false;

      if (isWorksheet) {
        if (q.groupNumber !== undefined) {
          lines.push(`Group ${q.groupNumber}${q.partNumber !== undefined ? ` · Part ${q.partNumber}` : ''}`);
        }
        pushIfPresent(lines, 'Title', q.title);
        pushIfPresent(lines, 'Time Limit (s)', q.timeLimit);
        if (q.hasImageDependency && includeImages && q.imageRefs?.length) {
          lines.push(`Images: ${q.imageRefs.join(' | ')}`);
        }
        lines.push('Prompt:');
        lines.push(
          q.promptDisplay
            .split('\n')
            .map((l) => `  ${l}`)
            .join('\n') || '  (empty prompt)'
        );
        lines.push('Choices:');
        if (q.choices.length === 0) {
          lines.push('  (no choices)');
        } else {
          for (const c of q.choices) {
            lines.push(`  ${c.letter}) ${c.text}`);
          }
        }
        break;
      }

      const includeAnswers = options?.includeCorrectAnswers !== false;
      const includeGm = options?.includeGmSolutions !== false;
      const includeAi = options?.includeAiSolutions !== false;
      const includeAiVerify = options?.includeAiVerification !== false;
      const includeTech = options?.includeTechnicalMetadata !== false;

      lines.push(`Document ID: ${q.documentId}`);
      pushIfPresent(lines, 'Title', q.title);
      lines.push(`Structure: ${q.structureType}`);
      if (q.groupId) {
        const groupStatus = q.groupIncomplete
          ? `INCOMPLETE (${q.groupMatchedCount}/${q.groupTotalCount} matched)`
          : q.addedToCompleteGroup
            ? `COMPLETE (auto-included sibling, ${q.groupTotalCount} total)`
            : `(${q.groupTotalCount ?? 1} total)`;
        lines.push(`Group ID: ${q.groupId} | Order: ${fmtExact(q.order)} | ${groupStatus}`);
      }
      lines.push(`Tags: ${q.tags && q.tags.length > 0 ? q.tags.join(', ') : '(none)'}`);
      lines.push(
        `Locations: ${
          q.associatedLocationNames && q.associatedLocationNames.length > 0
            ? q.associatedLocationNames.join(', ') + (q.hasLocationConflict ? ' [CONFLICT]' : '')
            : '(none)'
        }`
      );
      pushIfPresent(lines, 'Time Limit (s)', q.timeLimit);
      if (includeTech) {
        pushIfPresent(lines, 'Pack ID', q.packId);
        pushIfPresent(lines, 'Reward XP', q.rewardXp);
        pushIfPresent(lines, 'Reward Gold', q.rewardGold);
      }
      if (q.hasImageDependency) {
        lines.push(
          `Image Dependency: Yes${includeImages && q.imageRefs?.length ? ` (${q.imageRefs.join(' | ')})` : ''}`
        );
      }
      if (q.hasStructuralDiscrepancy && q.structuralDiscrepancies?.length) {
        lines.push(`Structural Discrepancies: ${q.structuralDiscrepancies.join(' | ')}`);
      }
      lines.push('Prompt:');
      lines.push(
        q.promptDisplay
          .split('\n')
          .map((l) => `  ${l}`)
          .join('\n') || '  (empty prompt)'
      );
      if (q.structureType === 'mixed') {
        if (q.promptText) lines.push(`Legacy promptText: ${q.promptText}`);
        if (q.promptLatex) lines.push(`Legacy promptLatex: ${q.promptLatex}`);
      }
      lines.push('Choices (original order):');
      if (q.choices.length === 0) {
        lines.push('  (no choices)');
      } else {
        for (const c of q.choices) {
          lines.push(`  ${c.letter}) ${c.text}`);
        }
      }
      if (q.legacyChoices?.length) {
        lines.push('Legacy Choices (retained for review):');
        for (const c of q.legacyChoices) {
          lines.push(`  ${c.letter}) ${c.text}`);
        }
      }

      if (includeAnswers) {
        lines.push(
          `Configured Answer (GM): index=${fmtExact(q.correctIndex)} | letter=${fmtExact(q.correctLetter)}${q.correctAnswerContent ? ` | content=${q.correctAnswerContent}` : ''}`
        );
      }
      if (includeGm) {
        if (q.solutionText) {
          lines.push('GM Solution:');
          lines.push(
            q.solutionText
              .split('\n')
              .map((l) => `  ${l}`)
              .join('\n')
          );
        }
        pushIfPresent(lines, 'GM Solution URL', q.solutionUrl);
      }
      if (includeAi && q.aiSolutionText) {
        lines.push('AI Solution (separate from GM):');
        lines.push(
          q.aiSolutionText
            .split('\n')
            .map((l) => `  ${l}`)
            .join('\n')
        );
      }
      if (includeAiVerify) {
        if (q.aiVerifiedCorrectIndex !== undefined) {
          lines.push(
            `AI Verified Answer: index=${fmtExact(q.aiVerifiedCorrectIndex)} | letter=${fmtExact(q.aiVerifiedCorrectLetter)}`
          );
        }
        if (q.aiIsDiscrepancy !== undefined) {
          lines.push(`AI Discrepancy Flag: ${q.aiIsDiscrepancy}`);
        }
        pushIfPresent(lines, 'AI Discrepancy Note', q.aiDiscrepancyNote);
      }
      if (includeTech) {
        pushIfPresent(lines, 'AI Model', q.aiModel);
        pushIfPresent(lines, 'AI Generated At', q.aiGeneratedAt);
        pushIfPresent(lines, 'AI Location Order', q.aiLocationOrder);
      }
      break;
    }

    case 'locations': {
      const l = record as ExportLocationRecord;
      lines.push(`Document ID: ${l.documentId}`);
      lines.push(`Name: ${l.name}`);
      lines.push(`Order: ${l.order}`);
      pushIfPresent(lines, 'Description', l.description);
      lines.push(`Assigned Tags: ${l.assignedTags.length > 0 ? l.assignedTags.join(', ') : '(none)'}`);
      lines.push(`Sub-Areas (${l.subAreaCount}): ${l.subAreaNames.join(', ') || '(none)'}`);
      if (l.unlockRequirements?.storyFlags?.length) {
        lines.push(`Unlock Story Flags: ${l.unlockRequirements.storyFlags.join(', ')}`);
      }
      if (l.unlockRequirements?.flagExpression) {
        lines.push(`Unlock Flag Expression: ${l.unlockRequirements.flagExpression}`);
      }
      pushIfPresent(lines, 'Path Color', l.pathColor);
      pushIfPresent(lines, 'Image Ref', l.imageRef);
      break;
    }

    case 'subAreas': {
      const sa = record as ExportSubAreaRecord;
      lines.push(`Document ID: ${sa.documentId}`);
      lines.push(`Name: ${sa.name}`);
      lines.push(`Location: ${sa.locationName ?? '(unknown)'} (${sa.locationId ?? 'missing'})`);
      pushIfPresent(lines, 'Order', sa.order);
      pushIfPresent(lines, 'Node Type', sa.nodeType);
      lines.push(`Coordinates: x=${fmtExact(sa.x)}, y=${fmtExact(sa.y)}`);
      pushIfPresent(lines, 'Description', sa.description);
      pushIfPresent(lines, 'Custom Description', sa.customDescription);
      pushIfPresent(lines, 'Previous Sub-Areas', sa.previousSubAreaIds);
      lines.push(`Encounters (${sa.encounterCount}): ${sa.encounterTitles.join(', ') || '(none)'}`);
      if (sa.unlockRequirements?.storyFlags?.length) {
        lines.push(`Unlock Story Flags: ${sa.unlockRequirements.storyFlags.join(', ')}`);
      }
      if (sa.unlockRequirements?.flagExpression) {
        lines.push(`Unlock Flag Expression: ${sa.unlockRequirements.flagExpression}`);
      }
      pushIfPresent(lines, 'Emoji', sa.customEmoji);
      pushIfPresent(lines, 'Pin Color', sa.pinColor);
      pushIfPresent(lines, 'Image Ref', sa.imageRef);
      break;
    }

    case 'encounters': {
      const enc = record as ExportEncounterRecord;
      lines.push(`Document ID: ${enc.documentId}`);
      lines.push(`Title: ${enc.title}${enc.rawTitle && enc.rawTitle !== enc.title ? ` (raw: ${enc.rawTitle})` : ''}`);
      lines.push(`Type: ${enc.encounterType}`);
      lines.push(`Location: ${enc.locationName ?? '(unknown)'} (${enc.locationId ?? 'missing'})`);
      lines.push(`Sub-Area: ${enc.subAreaName ?? '(unknown)'} (${enc.subAreaId ?? 'missing'})`);
      pushIfPresent(lines, 'Order', enc.order);
      if (enc.waves?.length) {
        lines.push('Waves:');
        for (const w of enc.waves) {
          lines.push(
            `  Wave ${w.waveNumber}: ${w.foeName || w.foeId} (${w.foeId})${w.questionTags?.length ? ` | tags: ${w.questionTags.join(', ')}` : ' | inherits encounter tags'}`
          );
        }
      }
      lines.push(`Question Tags: ${enc.questionTags.join(', ') || '(none)'}`);
      pushIfPresent(lines, 'Legacy Question Tag', enc.legacyQuestionTag);
      pushIfPresent(lines, 'Shuffle Questions', enc.shuffleQuestions);
      pushIfPresent(lines, 'Time Multiplier', enc.timeMultiplier);
      pushIfPresent(lines, 'Damage Per Correct', enc.damagePerCorrect);
      pushIfPresent(lines, 'Win Reward XP', enc.winRewardXp);
      pushIfPresent(lines, 'Win Reward Gold', enc.winRewardGold);
      pushIfPresent(lines, 'Win Reward Items', enc.winRewardItems);
      if (Array.isArray(enc.itemRewards)) {
        if (enc.itemRewards.length === 0) {
          lines.push('Item Rewards: (explicitly empty)');
        } else {
          lines.push('Item Rewards:');
          for (const r of enc.itemRewards) {
            lines.push(
              `  - ${r.itemId} | type: ${r.rewardType} | probability: ${r.probability ?? 'n/a'}% | oncePerGame: ${r.oncePerGame ? 'true' : 'false'}`
            );
          }
        }
      }
      pushIfPresent(lines, 'Win Reward Story Flag', enc.winRewardStoryFlag);
      pushIfPresent(lines, 'PKM Activity ID', enc.pkmActivityId);
      pushIfPresent(lines, 'Special Fight ID', enc.specialFightId);
      pushIfPresent(lines, 'Phase 2 Speed %', enc.phase2TimeSpeedPercent);
      pushIfPresent(lines, 'Shop Item IDs', enc.shopItemIds);
      pushIfPresent(lines, 'Shop Greeting', enc.shopGreeting);
      pushIfPresent(lines, 'Emoji', enc.emoji);
      pushIfPresent(lines, 'Image Ref', enc.imageRef);
      pushIfPresent(lines, 'Description', enc.description);
      break;
    }

    case 'foes': {
      const f = record as ExportFoeRecord;
      lines.push(`Document ID: ${f.documentId}`);
      lines.push(`Name: ${f.name}`);
      pushIfPresent(lines, 'Emoji', f.emoji);
      lines.push(`Max HP: ${fmtExact(f.maxHp)}`);
      lines.push(`Attack Damage: ${fmtExact(f.attackDamage)}`);
      pushIfPresent(lines, 'Description', f.description);
      pushIfPresent(lines, 'Image Ref', f.imageRef);
      break;
    }

    case 'stories': {
      const s = record as ExportStoryRecord;
      lines.push(`Document ID: ${s.documentId}`);
      pushIfPresent(lines, 'Story ID', s.storyId);
      lines.push(`Title: ${s.title}`);
      lines.push(`Trigger: ${s.triggerType} | Condition: ${fmtExact(s.triggerCondition)}`);
      pushIfPresent(lines, 'One-Time', s.oneTime);
      if (s.rewards) {
        lines.push(
          `Rewards: xp=${fmtExact(s.rewards.xp)}, gold=${fmtExact(s.rewards.gold)}, unlockMapId=${fmtExact(s.rewards.unlockMapId)}, unlockEncounterId=${fmtExact(s.rewards.unlockEncounterId)}, storyFlag=${fmtExact(s.rewards.storyFlag)}`
        );
      }
      lines.push(`Scenes (${s.sceneCount}):`);
      for (const sc of s.scenes) {
        lines.push(`  [${sc.id}] ${sc.speakerName ? `${sc.speakerName}: ` : ''}${sc.text}`);
        if (sc.choices?.length) {
          for (const ch of sc.choices) {
            lines.push(`    -> Choice: "${ch.text}" => ${ch.nextSceneId}`);
          }
        } else if (sc.nextSceneId) {
          lines.push(`    -> Next: ${sc.nextSceneId}`);
        }
        if (sc.command) lines.push(`    Command: ${sc.command}`);
        if (sc.backgroundRef) lines.push(`    Background: ${sc.backgroundRef}`);
        if (sc.speakerSpriteRef) lines.push(`    Sprite: ${sc.speakerSpriteRef}`);
        if (sc.musicRef) lines.push(`    Music: ${sc.musicRef}`);
        if (sc.videoRef) lines.push(`    Video: ${sc.videoRef}`);
      }
      break;
    }

    case 'tags': {
      const t = record as ExportTagRecord;
      lines.push(`Tag: ${t.tag}`);
      lines.push(`Questions: ${t.questionCount}`);
      lines.push(
        `Locations: ${t.associatedLocationNames.join(', ') || '(none)'}${t.hasLocationConflict ? ' [CONFLICT]' : ''}`
      );
      if (t.assignedToLocationWithZeroQuestions) {
        lines.push('Note: Assigned to location with 0 questions.');
      }
      lines.push(
        `Solutions: GM=${t.gmSolutionCount}, AI=${t.aiSolutionCount}, None=${t.noSolutionCount}, AI Discrepancies=${t.aiDiscrepancyCount}`
      );
      break;
    }
  }

  return lines.join('\n');
}

export function formatExportToTxt<T extends AnyExportRecord>(bundle: ExportBundle<T>): string {
  const isWorksheet = bundle.category === 'questions' && bundle.preset === 'studentWorksheet';
  const skippedAux = bundle.warnings?.skippedAuxiliaryLocations ?? 0;
  const incompleteGroups = bundle.warnings?.incompleteGroups ?? [];
  const header: string[] = isWorksheet
    ? [
        '============================================================',
        'MathQuest — Dungeons and Papers | Student Worksheet',
        `Exported At: ${bundle.exportedAt}`,
        `Total Exercises: ${bundle.recordCount}`,
        `Notice: ${bundle.notice}`,
        '============================================================',
      ]
    : [
        '============================================================',
        'MathQuest — Dungeons and Papers | GM Export Center',
        `Category: ${bundle.categoryLabel}`,
        ...(bundle.preset
          ? [
              `Preset: ${
                bundle.preset === 'fullAudit' ? 'FULL AUDIT' : 'CUSTOM'
              }`,
            ]
          : []),
        `Exported At: ${bundle.exportedAt}`,
        ...(bundle.filters ? [`Filters: ${formatFiltersSummary(bundle.filters)}`] : []),
        `Total Records: ${bundle.recordCount}`,
        ...(skippedAux > 0
          ? [
              `Auxiliary docs skipped in locations: ${skippedAux} (${(bundle.warnings?.skippedAuxiliaryLocationIds ?? []).join(', ')})`,
            ]
          : []),
        ...(incompleteGroups.length > 0
          ? [
              `Incomplete Groups Detected: ${incompleteGroups.map((g) => `${g.groupId} (${g.matchedCount}/${g.totalCount})`).join(', ')}`,
            ]
          : []),
        `Notice: ${bundle.notice}`,
        '============================================================',
      ];

  if (bundle.records.length === 0) {
    return `${header.join('\n')}\n\n(No records matched the selected filters.)\n`;
  }

  const body = bundle.records
    .map((rec, idx) => formatTxtRecord(bundle.category, rec, idx, bundle.options, bundle.preset))
    .join('\n\n');

  return `${header.join('\n')}\n\n${body}\n`;
}

export function formatExport<T extends AnyExportRecord>(
  bundle: ExportBundle<T>,
  format: ExportFormat
): string {
  switch (format) {
    case 'json':
      return formatExportToJson(bundle);
    case 'csv':
      return formatExportToCsv(bundle);
    case 'txt':
      return formatExportToTxt(bundle);
  }
}
