import type {
  EquipmentSlot,
  GameItem,
  GameLocation,
  ItemType,
  StoryEvent,
  StoryScene,
  StoryTrigger,
} from '@/types/game';
import { buildTagToLocationsMap, normalizeTag } from './export/questionUtils';

export { normalizeTag };

// ============================================================================
// SHARED DEEP CLONE & SANITIZATION HELPERS
// ============================================================================

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Recursively clones arrays, plain objects, and Dates while preserving
 * non-plain class instances (e.g., Firestore Timestamp, GeoPoint,
 * DocumentReference, FieldValue) intact with their original prototype.
 */
export function deepClone<T>(value: T): T {
  if (value === undefined || value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => deepClone(item)) as unknown as T;
  }
  if (value instanceof Date) {
    return new Date(value.getTime()) as unknown as T;
  }
  if (!isPlainObject(value)) {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = deepClone(v);
  }
  return out as T;
}

/**
 * Strips `undefined` properties recursively from plain objects and recurses
 * through arrays, leaving Dates and non-plain instances (Firestore native
 * types such as Timestamp, GeoPoint, DocumentReference) untouched.
 */
export function stripUndefinedDeep<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripUndefinedDeep(item)) as unknown as T;
  }
  if (!isPlainObject(value)) {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (v !== undefined) {
      out[k] = stripUndefinedDeep(v);
    }
  }
  return out as T;
}

// ============================================================================
// F2-R1: DOCUMENT ID OVERWRITE PROTECTION
// ============================================================================

export const DUPLICATE_ID_ERROR_MSG = 'This ID already exists. Choose another ID.';
export const ID_CHECK_READ_ERROR_MSG =
  'Could not verify whether this ID already exists. Please try again.';

export type DocumentIdCheckResult =
  | { ok: true; id: string }
  | { ok: false; reason: 'empty' | 'duplicate' | 'read_error'; message: string };

/**
 * Checks whether a trimmed document ID is safe to save.
 * Skips the existence check only when editing the exact same document ID.
 * When creating a new document or saving a copy under a different ID, checks
 * both loaded IDs and the remote existence callback before allowing `setDoc`.
 */
export async function validateDocumentIdBeforeSave(params: {
  rawId: string;
  isEditingSameId: boolean;
  knownIds?: Iterable<string>;
  checkRemoteExists: (trimmedId: string) => Promise<boolean>;
}): Promise<DocumentIdCheckResult> {
  const trimmedId = params.rawId.trim();
  if (!trimmedId) {
    return {
      ok: false,
      reason: 'empty',
      message: 'ID is required.',
    };
  }

  if (params.isEditingSameId) {
    return { ok: true, id: trimmedId };
  }

  if (params.knownIds) {
    for (const existingId of params.knownIds) {
      if (existingId === trimmedId) {
        return {
          ok: false,
          reason: 'duplicate',
          message: DUPLICATE_ID_ERROR_MSG,
        };
      }
    }
  }

  try {
    const exists = await params.checkRemoteExists(trimmedId);
    if (exists) {
      return {
        ok: false,
        reason: 'duplicate',
        message: DUPLICATE_ID_ERROR_MSG,
      };
    }
  } catch {
    return {
      ok: false,
      reason: 'read_error',
      message: ID_CHECK_READ_ERROR_MSG,
    };
  }

  return { ok: true, id: trimmedId };
}

// ============================================================================
// F2-A: QUESTION TAG COUNTING (CASE-INSENSITIVE, DEDUPED PER QUESTION)
// ============================================================================

export interface QuestionTagCountResult {
  /** Normalized lowercase trimmed tag -> number of distinct questions containing it */
  normalizedCounts: Map<string, number>;
  /** Normalized lowercase trimmed tag -> representative display label */
  displayLabels: Map<string, string>;
  /** Sorted array of active question tags */
  sortedTags: Array<{ normalized: string; label: string; count: number }>;
}

/**
 * Counts how many distinct questions carry each normalized tag.
 * A question that repeats the same tag (even with different casing/whitespace)
 * is counted at most once for that normalized tag.
 */
export function buildQuestionTagCounts(
  questions: Array<{ tags?: unknown }>
): QuestionTagCountResult {
  const normalizedCounts = new Map<string, number>();
  const displayLabels = new Map<string, string>();

  for (const q of questions) {
    if (!Array.isArray(q.tags)) continue;
    const seenInQuestion = new Set<string>();
    for (const raw of q.tags) {
      if (typeof raw !== 'string') continue;
      const trimmed = raw.trim();
      const norm = normalizeTag(trimmed);
      if (!norm) continue;
      if (!displayLabels.has(norm)) {
        displayLabels.set(norm, trimmed);
      }
      if (!seenInQuestion.has(norm)) {
        seenInQuestion.add(norm);
        normalizedCounts.set(norm, (normalizedCounts.get(norm) ?? 0) + 1);
      }
    }
  }

  const sortedTags = Array.from(normalizedCounts.entries())
    .map(([normalized, count]) => ({
      normalized,
      label: displayLabels.get(normalized) ?? normalized,
      count,
    }))
    .sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }));

  return { normalizedCounts, displayLabels, sortedTags };
}

// ============================================================================
// F2-B: MULTI-LOCATION TAG RESOLUTION (KEYED BY AUTHORITATIVE location.id)
// ============================================================================

export interface LocationTagEntry {
  id: string;
  name: string;
  order: number;
}

export interface SharedTagConflict {
  tag: string;
  normalizedTag: string;
  locations: LocationTagEntry[];
}

export interface ResolvedQuestionLocations {
  /** All distinct matching locations deduplicated strictly by location.id */
  matchedLocations: LocationTagEntry[];
  /** Matching tags (trimmed original values from question) */
  matchedTags: string[];
  /** Tags that are assigned to >1 distinct location.id */
  sharedTagConflicts: SharedTagConflict[];
  /** True when the question matches more than one distinct location.id */
  isAmbiguous: boolean;
  /** True when ambiguous or any matched tag is shared across multiple locations */
  isConflict: boolean;
  /** Single resolved order ONLY when matchedLocations.length === 1; otherwise null */
  locationOrder: number | null;
  /** Single resolved name ONLY when matchedLocations.length === 1; otherwise null */
  locationName: string | null;
  /** Concise human-readable conflict descriptions */
  conflicts: string[];
}

/**
 * Reuses `buildTagToLocationsMap` from export helpers and enriches entries with
 * `order`, preserving ALL matching locations per normalized tag.
 */
export function buildLocationTagIndex(
  locations: Array<Pick<GameLocation, 'id' | 'name' | 'order' | 'assignedTags'>>
): Map<string, LocationTagEntry[]> {
  const byId = new Map<string, Pick<GameLocation, 'id' | 'name' | 'order'>>();
  const exportInput = locations.map((loc) => {
    byId.set(loc.id, loc);
    return {
      documentId: loc.id,
      name: loc.name,
      assignedTags: Array.isArray(loc.assignedTags) ? loc.assignedTags : [],
    };
  });

  const baseMap = buildTagToLocationsMap(exportInput);
  const result = new Map<string, LocationTagEntry[]>();

  for (const [normTag, matches] of baseMap.entries()) {
    const enriched: LocationTagEntry[] = matches.map((m) => {
      const full = byId.get(m.id);
      return {
        id: m.id,
        name: full?.name ?? m.name,
        order: full?.order ?? 0,
      };
    });
    result.set(normTag, enriched);
  }

  return result;
}

/**
 * Returns every normalized tag assigned to more than one distinct location ID.
 */
export function getSharedTagConflicts(
  locations: Array<Pick<GameLocation, 'id' | 'name' | 'order' | 'assignedTags'>>
): Map<string, LocationTagEntry[]> {
  const index = buildLocationTagIndex(locations);
  const conflicts = new Map<string, LocationTagEntry[]>();
  for (const [normTag, entries] of index.entries()) {
    if (entries.length > 1) {
      conflicts.set(normTag, entries);
    }
  }
  return conflicts;
}

export function formatLocationConflictMessage(locations: LocationTagEntry[]): string {
  return `Shared tag: ${locations.map((l) => l.name).join(', ')}`;
}

export function resolveQuestionLocations(
  tags: string[] | undefined,
  locationsOrIndex:
    | Array<Pick<GameLocation, 'id' | 'name' | 'order' | 'assignedTags'>>
    | Map<string, LocationTagEntry[]>
): ResolvedQuestionLocations {
  const index =
    locationsOrIndex instanceof Map
      ? locationsOrIndex
      : buildLocationTagIndex(locationsOrIndex);

  if (!Array.isArray(tags) || tags.length === 0) {
    return {
      matchedLocations: [],
      matchedTags: [],
      sharedTagConflicts: [],
      isAmbiguous: false,
      isConflict: false,
      locationOrder: null,
      locationName: null,
      conflicts: [],
    };
  }

  const matchedLocMap = new Map<string, LocationTagEntry>();
  const matchedTags: string[] = [];
  const seenTags = new Set<string>();
  const sharedTagConflicts: SharedTagConflict[] = [];
  const seenConflictTags = new Set<string>();

  for (const rawTag of tags) {
    if (typeof rawTag !== 'string') continue;
    const trimmed = rawTag.trim();
    const norm = normalizeTag(trimmed);
    if (!norm) continue;
    const locs = index.get(norm);
    if (!locs || locs.length === 0) continue;

    if (!seenTags.has(norm)) {
      seenTags.add(norm);
      matchedTags.push(trimmed);
    }

    for (const loc of locs) {
      if (!matchedLocMap.has(loc.id)) {
        matchedLocMap.set(loc.id, loc);
      }
    }

    if (locs.length > 1 && !seenConflictTags.has(norm)) {
      seenConflictTags.add(norm);
      sharedTagConflicts.push({
        tag: trimmed,
        normalizedTag: norm,
        locations: locs,
      });
    }
  }

  const matchedLocations = Array.from(matchedLocMap.values());
  const isAmbiguous = matchedLocations.length > 1;
  const isConflict = isAmbiguous || sharedTagConflicts.length > 0;
  const conflicts: string[] = [];

  if (sharedTagConflicts.length > 0) {
    for (const c of sharedTagConflicts) {
      conflicts.push(`${c.tag}: ${c.locations.map((l) => `Loc ${l.order} (${l.name})`).join(' / ')}`);
    }
  } else if (isAmbiguous) {
    conflicts.push(matchedLocations.map((l) => `Loc ${l.order} (${l.name})`).join(' / '));
  }

  if (matchedLocations.length === 1) {
    return {
      matchedLocations,
      matchedTags,
      sharedTagConflicts,
      isAmbiguous: false,
      isConflict,
      locationOrder: matchedLocations[0].order,
      locationName: matchedLocations[0].name,
      conflicts,
    };
  }

  return {
    matchedLocations,
    matchedTags,
    sharedTagConflicts,
    isAmbiguous,
    isConflict,
    locationOrder: null,
    locationName: null,
    conflicts,
  };
}

export function formatSearchableLocations(resolved: ResolvedQuestionLocations): string {
  if (resolved.matchedLocations.length === 0) return 'unassigned';
  return resolved.matchedLocations
    .map((l) => `location ${l.order} loc ${l.order} ${l.name}`)
    .join(' ');
}

// ============================================================================
// F2-B: AI LOCATION CONTEXT RESOLUTION
// ============================================================================

export type SingleAiLocationResult =
  | { ok: true; locationOrder: number | null; source: 'explicit' | 'detected' | 'universal' }
  | { ok: false; reason: 'ambiguous'; matchedLocations: LocationTagEntry[]; message: string };

export function resolveSingleAiLocationOrder(params: {
  tags: string[] | undefined;
  locationsOrIndex:
    | Array<Pick<GameLocation, 'id' | 'name' | 'order' | 'assignedTags'>>
    | Map<string, LocationTagEntry[]>;
  explicitLocationOrder: number | null;
}): SingleAiLocationResult {
  const { tags, locationsOrIndex, explicitLocationOrder } = params;

  if (explicitLocationOrder !== null) {
    return { ok: true, locationOrder: explicitLocationOrder, source: 'explicit' };
  }

  const resolved = resolveQuestionLocations(tags, locationsOrIndex);
  if (resolved.isAmbiguous) {
    const names = resolved.matchedLocations.map((l) => `Loc ${l.order} (${l.name})`).join(', ');
    return {
      ok: false,
      reason: 'ambiguous',
      matchedLocations: resolved.matchedLocations,
      message: `Multiple matching locations (${names}). Select a Curriculum Scope before generating.`,
    };
  }

  if (resolved.locationOrder !== null) {
    return { ok: true, locationOrder: resolved.locationOrder, source: 'detected' };
  }

  return { ok: true, locationOrder: null, source: 'universal' };
}

export type CurriculumScopeMode = 'auto' | 'manual';

export interface EffectiveSingleAiScope {
  ok: boolean;
  locationOrder: number | null;
  source:
    | 'explicit_unit'
    | 'explicit_universal'
    | 'auto_detected'
    | 'auto_universal'
    | 'ambiguous';
  matchedLocations: LocationTagEntry[];
  message?: string;
}

/**
 * Resolves single-question AI curriculum scope while distinguishing automatic
 * tag-based detection from an explicit GM selection (including explicit Universal).
 */
export function resolveEffectiveSingleAiScope(params: {
  tags: string[] | undefined;
  locationsOrIndex:
    | Array<Pick<GameLocation, 'id' | 'name' | 'order' | 'assignedTags'>>
    | Map<string, LocationTagEntry[]>;
  scopeMode: CurriculumScopeMode;
  manualLocationOrder: number | null;
}): EffectiveSingleAiScope {
  const { tags, locationsOrIndex, scopeMode, manualLocationOrder } = params;

  if (scopeMode === 'manual') {
    return {
      ok: true,
      locationOrder: manualLocationOrder,
      source: manualLocationOrder === null ? 'explicit_universal' : 'explicit_unit',
      matchedLocations: [],
    };
  }

  const resolved = resolveQuestionLocations(tags, locationsOrIndex);
  if (resolved.isAmbiguous) {
    const names = resolved.matchedLocations.map((l) => `Loc ${l.order} (${l.name})`).join(', ');
    return {
      ok: false,
      locationOrder: null,
      source: 'ambiguous',
      matchedLocations: resolved.matchedLocations,
      message: `Multiple matching locations (${names}). Select a Curriculum Scope before generating.`,
    };
  }

  if (resolved.locationOrder !== null) {
    return {
      ok: true,
      locationOrder: resolved.locationOrder,
      source: 'auto_detected',
      matchedLocations: resolved.matchedLocations,
    };
  }

  return {
    ok: true,
    locationOrder: null,
    source: 'auto_universal',
    matchedLocations: [],
  };
}

export type BatchAiLocationDecision =
  | { action: 'generate'; locationOrder: number | null; note: string }
  | { action: 'skip'; reason: 'ambiguous'; matchedLocations: LocationTagEntry[]; note: string };

export function resolveBatchAiLocationDecision(params: {
  tags: string[] | undefined;
  locationsOrIndex:
    | Array<Pick<GameLocation, 'id' | 'name' | 'order' | 'assignedTags'>>
    | Map<string, LocationTagEntry[]>;
  autoDetect: boolean;
  fallbackLocationOrder: number | null;
}): BatchAiLocationDecision {
  const { tags, locationsOrIndex, autoDetect, fallbackLocationOrder } = params;

  if (!autoDetect) {
    return {
      action: 'generate',
      locationOrder: fallbackLocationOrder,
      note: fallbackLocationOrder !== null ? `Unit ${fallbackLocationOrder}` : 'Universal',
    };
  }

  const resolved = resolveQuestionLocations(tags, locationsOrIndex);
  if (resolved.matchedLocations.length === 1) {
    const loc = resolved.matchedLocations[0];
    return {
      action: 'generate',
      locationOrder: loc.order,
      note: `Tag Unit ${loc.order} (${loc.name})`,
    };
  }

  if (resolved.matchedLocations.length > 1) {
    if (fallbackLocationOrder !== null) {
      return {
        action: 'generate',
        locationOrder: fallbackLocationOrder,
        note: `Fallback Unit ${fallbackLocationOrder} (ambiguous tags)`,
      };
    }
    const names = resolved.matchedLocations.map((l) => l.name).join(', ');
    return {
      action: 'skip',
      reason: 'ambiguous',
      matchedLocations: resolved.matchedLocations,
      note: `Skipped: multiple matching locations (${names})`,
    };
  }

  if (fallbackLocationOrder !== null) {
    return {
      action: 'generate',
      locationOrder: fallbackLocationOrder,
      note: `Fallback Unit ${fallbackLocationOrder}`,
    };
  }

  return {
    action: 'generate',
    locationOrder: null,
    note: 'Universal (Unassigned Tag)',
  };
}

// ============================================================================
// F2-C: ITEM EDITOR SAVE PAYLOAD BUILDER
// ============================================================================

export interface ItemFormState {
  id: string;
  name: string;
  description: string;
  price: number | string;
  type: ItemType;
  slot: EquipmentSlot;
  order: number | string;
  imageUrl: string;
  maxDurability: number | '';
  inShop: boolean;
  valA: number | string;
  valB: number | string;
  valC: number | string;
  valD: number | string;
  valX: number | string;
  dmgMult: number | string;
  healFlat: number | string;
  healMult: number | string;
  maxHpFlat: number | string;
  maxHpMult: number | string;
  timeFlat: number | string;
  timeMult: number | string;
}

function parseOptionalNumber(raw: number | string | ''): number | undefined {
  if (raw === '' || raw === null || raw === undefined) return undefined;
  const num = Number(raw);
  return Number.isFinite(num) ? num : undefined;
}


/**
 * Builds a complete Firestore item document preserving unrelated unknown fields
 * and explicitly omitting cleared optional fields (no `placehold.co`, preserves
 * 0/negative/decimal values, and preserves omitted `inShop` when untouched).
 */
export function buildItemSavePayload(params: {
  originalItem: (GameItem & Record<string, unknown>) | null;
  form: ItemFormState;
  inShopTouched: boolean;
}): Record<string, unknown> {
  const { originalItem, form, inShopTouched } = params;
  const trimmedId = form.id.trim();
  const isSameDoc = Boolean(originalItem && originalItem.id === trimmedId);

  const payload: Record<string, unknown> = isSameDoc && originalItem
    ? (deepClone(originalItem) as Record<string, unknown>)
    : {};

  // Parse safe order (default 1, positive integer)
  const rawOrder = Number(form.order);
  const safeOrder = Number.isFinite(rawOrder) && rawOrder > 0 ? Math.floor(rawOrder) : 1;

  // Parse price (preserves 0, decimals, and rejects NaN to 0)
  const rawPrice = Number(form.price);
  const safePrice = Number.isFinite(rawPrice) ? rawPrice : 0;

  payload.id = trimmedId;
  payload.name = form.name;
  payload.description = form.description;
  payload.price = safePrice;
  payload.type = form.type;
  payload.order = safeOrder;

  // Image URL: never generate placehold.co; remove field when intentionally empty
  const trimmedImageUrl = form.imageUrl.trim();
  if (trimmedImageUrl) {
    payload.imageUrl = trimmedImageUrl;
  } else {
    delete payload.imageUrl;
  }

  // Slot: only applicable to equipment (weapon / armor)
  if (form.type !== 'potion' && form.type !== 'misc') {
    payload.slot = form.slot;
  } else {
    delete payload.slot;
  }

  // Durability: preserve 0 and positive/valid numbers; delete when cleared
  const parsedDur = parseOptionalNumber(form.maxDurability);
  if (parsedDur !== undefined) {
    payload.maxDurability = parsedDur;
  } else {
    delete payload.maxDurability;
  }

  // inShop: preserve omitted state on legacy items unless explicitly toggled
  if (inShopTouched) {
    payload.inShop = Boolean(form.inShop);
  } else if (!isSameDoc) {
    payload.inShop = Boolean(form.inShop);
  } else if (originalItem && typeof originalItem.inShop === 'boolean') {
    payload.inShop = originalItem.inShop;
  } else {
    delete payload.inShop;
  }

  // Stats: start from deep clone of existing stats to preserve any unknown keys
  const baseStats: Record<string, unknown> =
    isSameDoc && isPlainObject(originalItem?.stats)
      ? (deepClone(originalItem!.stats) as Record<string, unknown>)
      : {};

  const scalarKeys: Array<[string, number | string]> = [
    ['a', form.valA],
    ['b', form.valB],
    ['c', form.valC],
    ['d', form.valD],
    ['xBonus', form.valX],
  ];
  for (const [key, raw] of scalarKeys) {
    const num = parseOptionalNumber(raw);
    if (num !== undefined) {
      baseStats[key] = num;
    } else {
      delete baseStats[key];
    }
  }

  // Damage multiplier group
  const existingDamage = isPlainObject(baseStats.damage) ? { ...baseStats.damage } : {};
  const parsedDmgMult = parseOptionalNumber(form.dmgMult);
  if (parsedDmgMult !== undefined) {
    existingDamage.mult = parsedDmgMult;
  } else {
    delete existingDamage.mult;
  }
  if (Object.keys(existingDamage).length > 0) {
    baseStats.damage = existingDamage;
  } else {
    delete baseStats.damage;
  }

  // Pair stat groups (maxHp, heal, time)
  const pairGroups: Array<[string, number | string, number | string]> = [
    ['maxHp', form.maxHpFlat, form.maxHpMult],
    ['heal', form.healFlat, form.healMult],
    ['time', form.timeFlat, form.timeMult],
  ];
  for (const [groupKey, rawFlat, rawMult] of pairGroups) {
    const existingGroup = isPlainObject(baseStats[groupKey])
      ? { ...(baseStats[groupKey] as Record<string, unknown>) }
      : {};
    const parsedFlat = parseOptionalNumber(rawFlat);
    const parsedMult = parseOptionalNumber(rawMult);

    if (parsedFlat !== undefined) existingGroup.flat = parsedFlat;
    else delete existingGroup.flat;

    if (parsedMult !== undefined) existingGroup.mult = parsedMult;
    else delete existingGroup.mult;

    if (Object.keys(existingGroup).length > 0) {
      baseStats[groupKey] = existingGroup;
    } else {
      delete baseStats[groupKey];
    }
  }

  payload.stats = baseStats;

  return stripUndefinedDeep(payload);
}

// ============================================================================
// F2-D: STORY EDITOR HELPERS, VALIDATION & SAVE PAYLOAD BUILDER
// ============================================================================

export function cloneStoryEvent(story: StoryEvent): StoryEvent {
  return deepClone(story);
}

/**
 * Generates a collision-free scene ID independent of array length.
 */
export function generateUniqueSceneId(scenes: Array<{ id?: string }>): string {
  const existing = new Set(
    scenes.map((s) => (s.id ?? '').trim()).filter(Boolean)
  );
  let maxNum = 0;
  for (const id of existing) {
    const match = /^scene_(\d+)$/.exec(id);
    if (match) {
      const n = Number(match[1]);
      if (Number.isFinite(n) && n > maxNum) maxNum = n;
    }
  }
  let candidateNum = Math.max(maxNum + 1, 1);
  let candidate = `scene_${candidateNum}`;
  while (existing.has(candidate)) {
    candidateNum++;
    candidate = `scene_${candidateNum}`;
  }
  return candidate;
}

export interface StoryValidationIssue {
  key: string;
  kind: 'empty_scene_id' | 'duplicate_scene_id' | 'dangling_next' | 'dangling_choice' | 'prompt_name_with_choices';
  message: string;
  sceneId?: string;
  targetId?: string;
  isNew: boolean;
}

export interface StoryValidationResult {
  issues: StoryValidationIssue[];
  newErrors: StoryValidationIssue[];
  legacyWarnings: StoryValidationIssue[];
  hasBlockingErrors: boolean;
  duplicateSceneIds: Set<string>;
}

function collectStoryRawIssues(scenes: StoryScene[]): {
  issues: Omit<StoryValidationIssue, 'isNew'>[];
  duplicateSceneIds: Set<string>;
} {
  const issues: Omit<StoryValidationIssue, 'isNew'>[] = [];
  const counts = new Map<string, number>();

  for (const scene of scenes) {
    const sid = (scene.id ?? '').trim();
    if (!sid) {
      issues.push({
        key: 'empty_scene_id',
        kind: 'empty_scene_id',
        message: 'Every scene must have a non-empty Scene ID.',
      });
      continue;
    }
    counts.set(sid, (counts.get(sid) ?? 0) + 1);
  }

  const duplicateSceneIds = new Set<string>();
  for (const [sid, count] of counts.entries()) {
    if (count > 1) {
      duplicateSceneIds.add(sid);
      issues.push({
        key: `dup:${sid}`,
        kind: 'duplicate_scene_id',
        sceneId: sid,
        message: `Duplicate Scene ID "${sid}" (${count} scenes share this ID).`,
      });
    }
  }

  const validIds = new Set(counts.keys());

  for (const scene of scenes) {
    const sid = (scene.id ?? '').trim() || '(unnamed)';
    const nextId = (scene.nextSceneId ?? '').trim();
    if (nextId && nextId !== 'END' && !validIds.has(nextId)) {
      issues.push({
        key: `next:${sid}->${nextId}`,
        kind: 'dangling_next',
        sceneId: sid,
        targetId: nextId,
        message: `Scene "${sid}" nextSceneId points to missing scene "${nextId}".`,
      });
    }

    const choices = Array.isArray(scene.choices) ? scene.choices : [];
    if (scene.command === 'PROMPT_NAME' && choices.length > 0) {
      issues.push({
        key: `prompt_choices:${sid}`,
        kind: 'prompt_name_with_choices',
        sceneId: sid,
        message: `Scene "${sid}" combines PROMPT_NAME with choices. Remove choices or disable PROMPT_NAME.`,
      });
    }

    for (let i = 0; i < choices.length; i++) {
      const target = (choices[i]?.nextSceneId ?? '').trim();
      if (target && target !== 'END' && !validIds.has(target)) {
        issues.push({
          key: `choice:${sid}:${i}->${target}`,
          kind: 'dangling_choice',
          sceneId: sid,
          targetId: target,
          message: `Scene "${sid}" choice #${i + 1} points to missing scene "${target}".`,
        });
      }
    }
  }

  return { issues, duplicateSceneIds };
}

/**
 * Validates story scenes for empty IDs, duplicate IDs, dangling references,
 * and PROMPT_NAME + choices conflicts. When editing an existing story,
 * pre-existing legacy issues are surfaced as warnings rather than silently
 * fixed or blocking unrelated edits; newly introduced issues block save.
 */
export function validateStoryDraft(
  draftScenes: StoryScene[],
  originalStory: StoryEvent | null
): StoryValidationResult {
  const current = collectStoryRawIssues(draftScenes);
  const legacyKeys = new Set<string>();

  if (originalStory && Array.isArray(originalStory.scenes)) {
    const orig = collectStoryRawIssues(originalStory.scenes);
    for (const issue of orig.issues) {
      legacyKeys.add(issue.key);
    }
  }

  const issues: StoryValidationIssue[] = current.issues.map((issue) => ({
    ...issue,
    isNew: issue.kind === 'empty_scene_id' || !legacyKeys.has(issue.key),
  }));

  const newErrors = issues.filter((i) => i.isNew);
  const legacyWarnings = issues.filter((i) => !i.isNew);

  return {
    issues,
    newErrors,
    legacyWarnings,
    hasBlockingErrors: newErrors.length > 0,
    duplicateSceneIds: current.duplicateSceneIds,
  };
}

export interface StoryDraftData {
  id: string;
  title: string;
  triggerType: StoryTrigger;
  triggerCondition: string;
  oneTime: boolean;
  scenes: StoryScene[];
  rewardXp: number;
  rewardGold: number;
  unlockMapId?: string;
  unlockEncounterId?: string;
  storyFlag: string;
}

/**
 * Builds the persisted StoryEvent payload preserving unrelated unknown metadata
 * at story, scene, choice, and reward levels. Omits `choices` completely when
 * empty so StoryPlayer never soft-locks on `choices: []`.
 * Legacy `unlockMapId` / `unlockEncounterId` values on existing stories are preserved
 * untouched when omitted (`undefined`) from the draft.
 */
export function buildStorySavePayload(params: {
  originalStory: (StoryEvent & Record<string, unknown>) | null;
  draft: StoryDraftData;
}): Record<string, unknown> {
  const { originalStory, draft } = params;
  const trimmedId = draft.id.trim();
  const isSameDoc = Boolean(originalStory && originalStory.id === trimmedId);

  const payload: Record<string, unknown> = isSameDoc && originalStory
    ? (deepClone(originalStory) as Record<string, unknown>)
    : {};

  payload.id = trimmedId;
  payload.title = draft.title;
  payload.triggerType = draft.triggerType;
  payload.triggerCondition = draft.triggerCondition;
  payload.oneTime = Boolean(draft.oneTime);

  // Clean scenes: never emit choices: [] (StoryPlayer treats [] as truthy!)
  payload.scenes = draft.scenes.map((scene) => {
    const cleanScene: Record<string, unknown> = deepClone(scene) as unknown as Record<string, unknown>;
    delete cleanScene._draftKey;

    if (Array.isArray(scene.choices) && scene.choices.length > 0) {
      cleanScene.choices = scene.choices.map((c) => {
        const cleanChoice: Record<string, unknown> = deepClone(c) as unknown as Record<string, unknown>;
        cleanChoice.text = c.text ?? '';
        cleanChoice.nextSceneId = c.nextSceneId ?? 'END';
        return cleanChoice;
      });
    } else {
      delete cleanScene.choices;
    }

    if (cleanScene.command === undefined || cleanScene.command === '') {
      delete cleanScene.command;
    }

    return stripUndefinedDeep(cleanScene);
  });

  // Rewards: preserve unknown sibling keys, accurately persist 0, delete cleared optionals
  const baseRewards: Record<string, unknown> =
    isSameDoc && isPlainObject(originalStory?.rewards)
      ? (deepClone(originalStory!.rewards) as Record<string, unknown>)
      : {};

  const safeXp = Number.isFinite(Number(draft.rewardXp)) ? Number(draft.rewardXp) : 0;
  const safeGold = Number.isFinite(Number(draft.rewardGold)) ? Number(draft.rewardGold) : 0;
  baseRewards.xp = safeXp;
  baseRewards.gold = safeGold;

  const optionalRewardFields: Array<[string, string | undefined]> = [
    ['unlockMapId', draft.unlockMapId],
    ['unlockEncounterId', draft.unlockEncounterId],
    ['storyFlag', draft.storyFlag],
  ];
  for (const [key, raw] of optionalRewardFields) {
    // When omitted (undefined), preserve existing historical value untouched without creating empty keys.
    if (raw === undefined) continue;
    const trimmed = raw.trim();
    if (trimmed) {
      baseRewards[key] = trimmed;
    } else {
      delete baseRewards[key];
    }
  }

  payload.rewards = baseRewards;

  return stripUndefinedDeep(payload);
}
