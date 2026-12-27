import type {
  AnyExportRecord,
  ExportBundle,
  ExportCategory,
  ExportEncounterRecord,
  ExportFoeRecord,
  ExportItemRecord,
  ExportLocationRecord,
  ExportQuestionRecord,
  ExportStoryRecord,
  ExportSubAreaRecord,
  ExportTagRecord,
  ExportWarnings,
  IncompleteGroupWarning,
  ItemFilters,
  LoadedRawDatasets,
  QuestionExportOptions,
  QuestionFilters,
  QuestionPreset,
} from './types';
import {
  DEFAULT_ITEM_FILTERS,
  DEFAULT_QUESTION_FILTERS,
  EXPORT_CATEGORIES,
  EXPORT_VERSION,
  FULL_AUDIT_QUESTION_OPTIONS,
} from './types';
import {
  sanitizeEncounterRecord,
  sanitizeFoeRecord,
  sanitizeItemRecord,
  sanitizeLocations,
  sanitizeStoryRecord,
  sanitizeSubAreaBase,
} from './sanitize';
import {
  buildTagToLocationsMap,
  normalizeTag,
  parseQuestionMeta,
  transformQuestionForExport,
  type ParsedQuestionMeta,
} from './questionUtils';

export const READ_ONLY_EXPORT_NOTICE =
  'Read-only content export generated locally in the browser for inspection/auditing. ' +
  'NOT a restorable Firestore backup. Excludes student accounts, characters, progress, ' +
  'Pokemáticos student codes, auth data, reports, secrets, and private media tokens.';

function deduplicateById<T extends { id: string }>(entries: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const entry of entries) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    out.push(entry);
  }
  return out;
}

function compareNullableOrder(a?: number | null, b?: number | null): number {
  const aNum = typeof a === 'number' && Number.isFinite(a);
  const bNum = typeof b === 'number' && Number.isFinite(b);
  if (aNum && bNum) return (a as number) - (b as number);
  if (aNum) return -1;
  if (bNum) return 1;
  return 0;
}

export function buildAllItems(raw: LoadedRawDatasets): ExportItemRecord[] {
  const items = deduplicateById(raw.items ?? []).map(sanitizeItemRecord);
  return items.sort(
    (a, b) =>
      String(a.type ?? '').localeCompare(String(b.type ?? '')) ||
      compareNullableOrder(a.order, b.order) ||
      String(a.name ?? '').localeCompare(String(b.name ?? '')) ||
      a.documentId.localeCompare(b.documentId)
  );
}

export function filterItems(items: ExportItemRecord[], filters: ItemFilters): ExportItemRecord[] {
  const search = filters.search.trim().toLowerCase();
  return items.filter((item) => {
    if (filters.type !== 'all' && item.type !== filters.type) return false;
    if (filters.slot !== 'all' && item.slot !== filters.slot) return false;
    if (filters.shopStatus === 'inShop' && item.inShop === false) return false;
    if (filters.shopStatus === 'notInShop' && item.inShop !== false) return false;
    if (search) {
      const hay = [item.documentId, item.itemId ?? '', item.name ?? '', item.description ?? '']
        .join(' ')
        .toLowerCase();
      if (!hay.includes(search)) return false;
    }
    return true;
  });
}

export const WORKSHEET_EXPORT_NOTICE =
  'Student worksheet exported locally. Answers, solutions, and internal metadata are excluded.';

export interface QuestionFilterResult {
  records: ExportQuestionRecord[];
  incompleteGroupsDetected: IncompleteGroupWarning[];
  conflictQuestionCount: number;
  unlocatedQuestionCount: number;
  structuralDiscrepancyCount: number;
  allAvailableTags: string[];
  allAvailableGroupIds: string[];
  locations: Array<{ id: string; name: string; order: number }>;
  skippedAuxiliaryLocationIds: string[];
}

export function filterAndTransformQuestions(
  raw: LoadedRawDatasets,
  filters: QuestionFilters,
  options: QuestionExportOptions,
  preset?: QuestionPreset
): QuestionFilterResult {
  const isWorksheet = preset === 'studentWorksheet';
  const { locations: sanitizedLocs, skippedIds } = sanitizeLocations(deduplicateById(raw.locations ?? []));
  const tagToLocations = buildTagToLocationsMap(sanitizedLocs);
  const allMetas = deduplicateById(raw.questions ?? []).map((entry) =>
    parseQuestionMeta(entry, tagToLocations)
  );

  // Collect all tags and group IDs for filter pickers
  const tagDisplayMap = new Map<string, string>();
  for (const loc of sanitizedLocs) {
    for (const tag of loc.assignedTags) {
      const norm = normalizeTag(tag);
      if (norm && !tagDisplayMap.has(norm)) tagDisplayMap.set(norm, tag.trim());
    }
  }
  const groupSet = new Set<string>();
  const allGroupsMap = new Map<string, ParsedQuestionMeta[]>();
  for (const meta of allMetas) {
    for (const tag of meta.tags) {
      const norm = normalizeTag(tag);
      if (norm && !tagDisplayMap.has(norm)) tagDisplayMap.set(norm, tag.trim());
    }
    if (typeof meta.groupId === 'string' && meta.groupId.trim()) {
      const gid = meta.groupId.trim();
      groupSet.add(gid);
      const list = allGroupsMap.get(gid) ?? [];
      list.push(meta);
      allGroupsMap.set(gid, list);
    }
  }

  // Sort every group internally by order then documentId
  for (const list of allGroupsMap.values()) {
    list.sort(
      (a, b) =>
        compareNullableOrder(a.order, b.order) ||
        a.documentId.localeCompare(b.documentId)
    );
  }

  const filterNormTags = filters.tags.map(normalizeTag).filter(Boolean);
  const filterLocSet = new Set(filters.locationIds);
  const groupFilter = filters.groupId.trim().toLowerCase();
  const search = filters.search.trim().toLowerCase();
  const minTime = filters.minTimeLimit.trim() !== '' ? Number(filters.minTimeLimit) : undefined;
  const maxTime = filters.maxTimeLimit.trim() !== '' ? Number(filters.maxTimeLimit) : undefined;

  const matched = allMetas.filter((meta) => {
    if (filters.withoutTags && meta.normalizedTags.length > 0) return false;
    if (filters.withoutLocations && meta.associatedLocations.length > 0) return false;

    if (filterNormTags.length > 0) {
      const metaTagSet = new Set(meta.normalizedTags);
      if (filters.tagMatchMode === 'all') {
        if (!filterNormTags.every((t) => metaTagSet.has(t))) return false;
      } else {
        if (!filterNormTags.some((t) => metaTagSet.has(t))) return false;
      }
    }

    if (filterLocSet.size > 0) {
      if (!meta.associatedLocations.some((l) => filterLocSet.has(l.id))) return false;
    }

    if (filters.solutionStatus === 'none' && meta.hasAnySolution) return false;
    if (filters.solutionStatus === 'gm' && !meta.hasGmSolution) return false;
    if (filters.solutionStatus === 'ai' && !meta.hasAiSolution) return false;
    if (filters.solutionStatus === 'discrepancy' && !meta.hasAiDiscrepancy) return false;

    if (filters.hasNoSolution && meta.hasAnySolution) return false;
    if (filters.hasGmSolution && !meta.hasGmSolution) return false;
    if (filters.hasAiSolution && !meta.hasAiSolution) return false;
    if (filters.hasAiDiscrepancy && !meta.hasAiDiscrepancy) return false;

    if (minTime !== undefined && Number.isFinite(minTime)) {
      if (typeof meta.timeLimit !== 'number' || meta.timeLimit < minTime) return false;
    }
    if (maxTime !== undefined && Number.isFinite(maxTime)) {
      if (typeof meta.timeLimit !== 'number' || meta.timeLimit > maxTime) return false;
    }

    if (groupFilter) {
      const gid = typeof meta.groupId === 'string' ? meta.groupId.trim().toLowerCase() : '';
      if (filters.groupMatchMode === 'partial') {
        if (!gid.includes(groupFilter)) return false;
      } else {
        if (gid !== groupFilter) return false;
      }
    }

    if (search && !meta.searchableText.includes(search)) return false;

    return true;
  });

  // Detect incomplete groups BEFORE optional expansion
  const matchedIds = new Set(matched.map((m) => m.documentId));
  const matchedCountByGroup = new Map<string, number>();
  for (const meta of matched) {
    if (typeof meta.groupId === 'string' && meta.groupId.trim()) {
      const gid = meta.groupId.trim();
      matchedCountByGroup.set(gid, (matchedCountByGroup.get(gid) ?? 0) + 1);
    }
  }

  const incompleteGroupsDetected: IncompleteGroupWarning[] = [];
  for (const [gid, count] of matchedCountByGroup.entries()) {
    const fullGroup = allGroupsMap.get(gid) ?? [];
    if (count < fullGroup.length) {
      incompleteGroupsDetected.push({
        groupId: gid,
        matchedCount: count,
        totalCount: fullGroup.length,
        missingIds: fullGroup
          .filter((m) => !matchedIds.has(m.documentId))
          .map((m) => m.documentId),
      });
    }
  }
  incompleteGroupsDetected.sort((a, b) => a.groupId.localeCompare(b.groupId));

  // Optionally expand to complete groups (without duplicating any document)
  const finalMetaMap = new Map<string, ParsedQuestionMeta>();
  const addedForGroupIds = new Set<string>();
  for (const meta of matched) {
    finalMetaMap.set(meta.documentId, meta);
  }
  if (options.includeCompleteGroups) {
    for (const warning of incompleteGroupsDetected) {
      const fullGroup = allGroupsMap.get(warning.groupId) ?? [];
      for (const sibling of fullGroup) {
        if (!finalMetaMap.has(sibling.documentId)) {
          finalMetaMap.set(sibling.documentId, sibling);
          addedForGroupIds.add(sibling.documentId);
        }
      }
    }
  }

  // R2: Sort by contiguous units (each group is one unit; each ungrouped question is one unit)
  // so group members can NEVER be interleaved regardless of locations or input order.
  const unitMap = new Map<string, ParsedQuestionMeta[]>();
  for (const meta of finalMetaMap.values()) {
    const gid = typeof meta.groupId === 'string' && meta.groupId.trim() ? meta.groupId.trim() : '';
    const unitKey = gid ? `g:${gid}` : `q:${meta.documentId}`;
    const list = unitMap.get(unitKey) ?? [];
    list.push(meta);
    unitMap.set(unitKey, list);
  }

  const sortedUnits = Array.from(unitMap.entries())
    .map(([unitKey, members]) => {
      const sortedMembers = [...members].sort(
        (a, b) => compareNullableOrder(a.order, b.order) || a.documentId.localeCompare(b.documentId)
      );
      const locationKey = sortedMembers
        .map((m) => m.associatedLocations[0]?.name ?? '\uffff')
        .sort((a, b) => a.localeCompare(b))[0];
      const first = sortedMembers[0];
      return {
        unitKey,
        isGroup: unitKey.startsWith('g:'),
        groupKey: unitKey.startsWith('g:') ? unitKey.slice(2) : '',
        locationKey,
        minOrder: first?.order,
        titleKey: String(first?.title ?? ''),
        idKey: first?.documentId ?? '',
        members: sortedMembers,
      };
    })
    .sort(
      (a, b) =>
        a.locationKey.localeCompare(b.locationKey) ||
        a.groupKey.localeCompare(b.groupKey) ||
        compareNullableOrder(a.minOrder, b.minOrder) ||
        a.titleKey.localeCompare(b.titleKey) ||
        a.idKey.localeCompare(b.idKey)
    );

  // Flatten units and assign pedagogical numbering for Student Worksheet mode
  let exerciseCounter = 0;
  let groupCounter = 0;
  const groupNumberMap = new Map<string, number>();
  const finalMetas: ParsedQuestionMeta[] = [];
  const records: ExportQuestionRecord[] = [];

  for (const unit of sortedUnits) {
    let unitGroupNumber: number | undefined;
    if (unit.isGroup) {
      if (!groupNumberMap.has(unit.groupKey)) {
        groupNumberMap.set(unit.groupKey, ++groupCounter);
      }
      unitGroupNumber = groupNumberMap.get(unit.groupKey);
    }

    unit.members.forEach((meta, memberIdx) => {
      finalMetas.push(meta);
      exerciseCounter++;
      const gid = unit.isGroup ? unit.groupKey : '';
      const groupInfo = gid
        ? (() => {
            const totalCount = allGroupsMap.get(gid)?.length ?? 1;
            const matchedCount = matchedCountByGroup.get(gid) ?? 0;
            const expanded = options.includeCompleteGroups;
            return {
              matchedCount,
              totalCount,
              incomplete: !expanded && matchedCount < totalCount,
              addedToCompleteGroup: addedForGroupIds.has(meta.documentId),
            };
          })()
        : undefined;

      records.push(
        transformQuestionForExport(meta, options, groupInfo, {
          isWorksheet,
          exerciseNumber: isWorksheet ? exerciseCounter : undefined,
          groupNumber: isWorksheet ? unitGroupNumber : undefined,
          partNumber: isWorksheet && unit.isGroup ? memberIdx + 1 : undefined,
        })
      );
    });
  }

  const conflictQuestionCount = finalMetas.filter((m) => m.hasLocationConflict).length;
  const unlocatedQuestionCount = finalMetas.filter((m) => m.associatedLocations.length === 0).length;
  const structuralDiscrepancyCount = finalMetas.filter((m) => m.hasStructuralDiscrepancy).length;

  return {
    records,
    incompleteGroupsDetected,
    conflictQuestionCount,
    unlocatedQuestionCount,
    structuralDiscrepancyCount,
    allAvailableTags: Array.from(tagDisplayMap.values()).sort((a, b) =>
      a.localeCompare(b, undefined, { sensitivity: 'base' })
    ),
    allAvailableGroupIds: Array.from(groupSet).sort((a, b) => a.localeCompare(b)),
    locations: sanitizedLocs.map((l) => ({ id: l.documentId, name: l.name, order: l.order })),
    skippedAuxiliaryLocationIds: skippedIds,
  };
}

export function buildLocationsExport(raw: LoadedRawDatasets, search = ''): {
  records: ExportLocationRecord[];
  skippedIds: string[];
} {
  const { locations, skippedIds } = sanitizeLocations(deduplicateById(raw.locations ?? []));
  const subAreas = deduplicateById(raw.subAreas ?? []).map(sanitizeSubAreaBase);
  const byLocation = new Map<string, Array<{ id: string; name: string; order?: number | null }>>();

  for (const sa of subAreas) {
    if (typeof sa.locationId !== 'string' || !sa.locationId) continue;
    const list = byLocation.get(sa.locationId) ?? [];
    list.push({ id: sa.documentId, name: sa.name, order: sa.order });
    byLocation.set(sa.locationId, list);
  }

  const q = search.trim().toLowerCase();
  const records: ExportLocationRecord[] = locations
    .map((loc) => {
      const linked = (byLocation.get(loc.documentId) ?? []).sort(
        (a, b) => compareNullableOrder(a.order, b.order) || a.name.localeCompare(b.name)
      );
      return {
        ...loc,
        subAreaCount: linked.length,
        subAreaIds: linked.map((s) => s.id),
        subAreaNames: linked.map((s) => s.name),
      };
    })
    .filter((loc) => {
      if (!q) return true;
      return [loc.documentId, loc.name, loc.description ?? '', ...loc.assignedTags]
        .join(' ')
        .toLowerCase()
        .includes(q);
    });

  return { records, skippedIds };
}

export function buildSubAreasExport(raw: LoadedRawDatasets, search = ''): {
  records: ExportSubAreaRecord[];
  skippedIds: string[];
} {
  const { locations, skippedIds } = sanitizeLocations(deduplicateById(raw.locations ?? []));
  const locMap = new Map(locations.map((l) => [l.documentId, l]));
  const subAreas = deduplicateById(raw.subAreas ?? []).map(sanitizeSubAreaBase);
  const encounters = deduplicateById(raw.encounters ?? []);

  const encBySubArea = new Map<string, Array<{ id: string; title: string; order?: number | null }>>();
  for (const enc of encounters) {
    const saId = typeof enc.data.subAreaId === 'string' ? enc.data.subAreaId : '';
    if (!saId) continue;
    const list = encBySubArea.get(saId) ?? [];
    list.push({
      id: enc.id,
      title: typeof enc.data.title === 'string' && enc.data.title.trim() ? enc.data.title.trim() : enc.id,
      order: typeof enc.data.order === 'number' ? enc.data.order : null,
    });
    encBySubArea.set(saId, list);
  }

  const q = search.trim().toLowerCase();
  const records: ExportSubAreaRecord[] = subAreas
    .map((sa) => {
      const loc = typeof sa.locationId === 'string' ? locMap.get(sa.locationId) : undefined;
      const linked = (encBySubArea.get(sa.documentId) ?? []).sort(
        (a, b) => compareNullableOrder(a.order, b.order) || a.title.localeCompare(b.title)
      );
      return {
        ...sa,
        locationName: loc?.name,
        encounterCount: linked.length,
        encounterIds: linked.map((e) => e.id),
        encounterTitles: linked.map((e) => e.title),
      };
    })
    .sort((a, b) => {
      const aLocOrder = typeof a.locationId === 'string' ? locMap.get(a.locationId)?.order ?? 9999 : 9999;
      const bLocOrder = typeof b.locationId === 'string' ? locMap.get(b.locationId)?.order ?? 9999 : 9999;
      return (
        aLocOrder - bLocOrder ||
        compareNullableOrder(a.order, b.order) ||
        a.name.localeCompare(b.name) ||
        a.documentId.localeCompare(b.documentId)
      );
    })
    .filter((sa) => {
      if (!q) return true;
      return [
        sa.documentId,
        sa.name,
        sa.description ?? '',
        sa.customDescription ?? '',
        sa.locationName ?? '',
        sa.nodeType ?? '',
      ]
        .join(' ')
        .toLowerCase()
        .includes(q);
    });

  return { records, skippedIds };
}

export function buildFoesExport(raw: LoadedRawDatasets, search = ''): ExportFoeRecord[] {
  const q = search.trim().toLowerCase();
  return deduplicateById(raw.foes ?? [])
    .map(sanitizeFoeRecord)
    .sort((a, b) => a.name.localeCompare(b.name) || a.documentId.localeCompare(b.documentId))
    .filter((foe) => {
      if (!q) return true;
      return [foe.documentId, foe.name, foe.description ?? ''].join(' ').toLowerCase().includes(q);
    });
}

export function buildEncountersExport(raw: LoadedRawDatasets, search = ''): {
  records: ExportEncounterRecord[];
  skippedIds: string[];
} {
  const { locations, skippedIds } = sanitizeLocations(deduplicateById(raw.locations ?? []));
  const locNameMap = new Map(locations.map((l) => [l.documentId, l.name]));
  const subAreas = deduplicateById(raw.subAreas ?? []).map(sanitizeSubAreaBase);
  const subAreaNameMap = new Map(subAreas.map((s) => [s.documentId, s.name]));
  const foes = deduplicateById(raw.foes ?? []).map(sanitizeFoeRecord);
  const foeMap = new Map(foes.map((f) => [f.documentId, f]));

  const q = search.trim().toLowerCase();
  const records = deduplicateById(raw.encounters ?? [])
    .map((entry) => sanitizeEncounterRecord(entry, locNameMap, subAreaNameMap, foeMap))
    .sort(
      (a, b) =>
        String(a.locationName ?? '\uffff').localeCompare(String(b.locationName ?? '\uffff')) ||
        String(a.subAreaName ?? '\uffff').localeCompare(String(b.subAreaName ?? '\uffff')) ||
        compareNullableOrder(a.order, b.order) ||
        a.title.localeCompare(b.title) ||
        a.documentId.localeCompare(b.documentId)
    )
    .filter((enc) => {
      if (!q) return true;
      return [
        enc.documentId,
        enc.title,
        enc.description ?? '',
        enc.locationName ?? '',
        enc.subAreaName ?? '',
        enc.encounterType,
        enc.pkmActivityId ?? '',
        ...enc.questionTags,
      ]
        .join(' ')
        .toLowerCase()
        .includes(q);
    });

  return { records, skippedIds };
}

export function buildStoriesExport(raw: LoadedRawDatasets, search = ''): ExportStoryRecord[] {
  const q = search.trim().toLowerCase();
  return deduplicateById(raw.stories ?? [])
    .map(sanitizeStoryRecord)
    .sort(
      (a, b) =>
        String(a.triggerType).localeCompare(String(b.triggerType)) ||
        a.title.localeCompare(b.title) ||
        a.documentId.localeCompare(b.documentId)
    )
    .filter((story) => {
      if (!q) return true;
      return [
        story.documentId,
        story.storyId ?? '',
        story.title,
        story.triggerType,
        story.triggerCondition ?? '',
      ]
        .join(' ')
        .toLowerCase()
        .includes(q);
    });
}

export function deriveTagInventory(raw: LoadedRawDatasets, search = ''): {
  records: ExportTagRecord[];
  skippedIds: string[];
} {
  const { locations, skippedIds } = sanitizeLocations(deduplicateById(raw.locations ?? []));
  const tagToLocations = buildTagToLocationsMap(locations);
  const metas = deduplicateById(raw.questions ?? []).map((entry) =>
    parseQuestionMeta(entry, tagToLocations)
  );

  const displayName = new Map<string, string>();
  const stats = new Map<
    string,
    {
      questionCount: number;
      gmSolutionCount: number;
      aiSolutionCount: number;
      noSolutionCount: number;
      aiDiscrepancyCount: number;
    }
  >();

  const ensure = (rawTag: string) => {
    const norm = normalizeTag(rawTag);
    if (!norm) return null;
    if (!displayName.has(norm)) displayName.set(norm, rawTag.trim());
    if (!stats.has(norm)) {
      stats.set(norm, {
        questionCount: 0,
        gmSolutionCount: 0,
        aiSolutionCount: 0,
        noSolutionCount: 0,
        aiDiscrepancyCount: 0,
      });
    }
    return norm;
  };

  // Seed with ALL location-assigned tags so tags with 0 questions appear
  for (const loc of locations) {
    for (const rawTag of loc.assignedTags) {
      ensure(rawTag);
    }
  }

  // Aggregate question counts per unique normalized tag per question
  for (const meta of metas) {
    const seenInQuestion = new Set<string>();
    for (const rawTag of meta.tags) {
      const norm = ensure(rawTag);
      if (!norm || seenInQuestion.has(norm)) continue;
      seenInQuestion.add(norm);
      const entry = stats.get(norm)!;
      entry.questionCount++;
      if (meta.hasGmSolution) entry.gmSolutionCount++;
      if (meta.hasAiSolution) entry.aiSolutionCount++;
      if (!meta.hasAnySolution) entry.noSolutionCount++;
      if (meta.hasAiDiscrepancy) entry.aiDiscrepancyCount++;
    }
  }

  const q = search.trim().toLowerCase();
  const records: ExportTagRecord[] = Array.from(stats.entries())
    .map(([norm, s]) => {
      const locs = tagToLocations.get(norm) ?? [];
      return {
        tag: displayName.get(norm) ?? norm,
        normalizedTag: norm,
        questionCount: s.questionCount,
        associatedLocationIds: locs.map((l) => l.id),
        associatedLocationNames: locs.map((l) => l.name),
        hasLocationConflict: locs.length > 1,
        assignedToLocationWithZeroQuestions: locs.length > 0 && s.questionCount === 0,
        gmSolutionCount: s.gmSolutionCount,
        aiSolutionCount: s.aiSolutionCount,
        noSolutionCount: s.noSolutionCount,
        aiDiscrepancyCount: s.aiDiscrepancyCount,
      };
    })
    .sort((a, b) => a.normalizedTag.localeCompare(b.normalizedTag))
    .filter((rec) => {
      if (!q) return true;
      return [rec.tag, ...rec.associatedLocationNames].join(' ').toLowerCase().includes(q);
    });

  return { records, skippedIds };
}

export interface BuildExportBundleParams {
  category: ExportCategory;
  raw: LoadedRawDatasets;
  itemFilters?: ItemFilters;
  questionFilters?: QuestionFilters;
  questionOptions?: QuestionExportOptions;
  questionPreset?: QuestionPreset;
  precomputedQuestionResult?: QuestionFilterResult;
  search?: string;
  exportedAt?: string;
}

export function buildExportBundle(params: BuildExportBundleParams): ExportBundle<AnyExportRecord> {
  const { category, raw } = params;
  const meta = EXPORT_CATEGORIES.find((c) => c.id === category)!;
  const exportedAt = params.exportedAt ?? new Date().toISOString();

  const warnings: ExportWarnings = {
    skippedAuxiliaryLocations: 0,
    skippedAuxiliaryLocationIds: [],
    incompleteGroups: [],
    conflictQuestionCount: 0,
    unlocatedQuestionCount: 0,
  };

  let records: AnyExportRecord[] = [];
  let filtersSummary: Record<string, unknown> | undefined = {};
  let optionsSummary: Record<string, unknown> | undefined;
  let preset: QuestionPreset | undefined;
  let omitWarnings = false;

  switch (category) {
    case 'items': {
      const f = params.itemFilters ?? DEFAULT_ITEM_FILTERS;
      records = filterItems(buildAllItems(raw), f);
      filtersSummary = { ...f };
      break;
    }
    case 'questions': {
      const f = params.questionFilters ?? DEFAULT_QUESTION_FILTERS;
      const o = params.questionOptions ?? FULL_AUDIT_QUESTION_OPTIONS;
      preset = params.questionPreset ?? 'fullAudit';
      const isWorksheet = preset === 'studentWorksheet';
      const result =
        params.precomputedQuestionResult ?? filterAndTransformQuestions(raw, f, o, preset);
      records = result.records;
      if (isWorksheet) {
        filtersSummary = undefined;
        optionsSummary = { includeImageReferences: o.includeImageReferences };
        omitWarnings = true;
      } else {
        warnings.skippedAuxiliaryLocations = result.skippedAuxiliaryLocationIds.length;
        warnings.skippedAuxiliaryLocationIds = result.skippedAuxiliaryLocationIds;
        warnings.incompleteGroups = result.incompleteGroupsDetected;
        warnings.conflictQuestionCount = result.conflictQuestionCount;
        warnings.unlocatedQuestionCount = result.unlocatedQuestionCount;
        warnings.structuralDiscrepancyCount = result.structuralDiscrepancyCount;
        filtersSummary = { ...f };
        optionsSummary = { ...o };
      }
      break;
    }
    case 'locations': {
      const search = params.search ?? '';
      const result = buildLocationsExport(raw, search);
      records = result.records;
      warnings.skippedAuxiliaryLocations = result.skippedIds.length;
      warnings.skippedAuxiliaryLocationIds = result.skippedIds;
      filtersSummary = { search };
      break;
    }
    case 'subAreas': {
      const search = params.search ?? '';
      const result = buildSubAreasExport(raw, search);
      records = result.records;
      warnings.skippedAuxiliaryLocations = result.skippedIds.length;
      warnings.skippedAuxiliaryLocationIds = result.skippedIds;
      filtersSummary = { search };
      break;
    }
    case 'encounters': {
      const search = params.search ?? '';
      const result = buildEncountersExport(raw, search);
      records = result.records;
      warnings.skippedAuxiliaryLocations = result.skippedIds.length;
      warnings.skippedAuxiliaryLocationIds = result.skippedIds;
      filtersSummary = { search };
      break;
    }
    case 'foes': {
      const search = params.search ?? '';
      records = buildFoesExport(raw, search);
      filtersSummary = { search };
      break;
    }
    case 'stories': {
      const search = params.search ?? '';
      records = buildStoriesExport(raw, search);
      filtersSummary = { search };
      break;
    }
    case 'tags': {
      const search = params.search ?? '';
      const result = deriveTagInventory(raw, search);
      records = result.records;
      warnings.skippedAuxiliaryLocations = result.skippedIds.length;
      warnings.skippedAuxiliaryLocationIds = result.skippedIds;
      filtersSummary = { search };
      break;
    }
  }

  const isWorksheet = category === 'questions' && preset === 'studentWorksheet';
  return {
    exportVersion: EXPORT_VERSION,
    exportedAt,
    category,
    categoryLabel: isWorksheet ? 'Student Worksheet' : meta.label,
    notice: isWorksheet ? WORKSHEET_EXPORT_NOTICE : READ_ONLY_EXPORT_NOTICE,
    ...(preset ? { preset } : {}),
    ...(filtersSummary !== undefined ? { filters: filtersSummary } : {}),
    ...(optionsSummary ? { options: optionsSummary } : {}),
    recordCount: records.length,
    ...(!omitWarnings ? { warnings } : {}),
    records,
  };
}
