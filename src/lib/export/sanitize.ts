import type {
  CharacterSkills,
  FlagLogic,
  FlagLogicGroup,
} from '@/types/game';
import type {
  ExportEncounterRecord,
  ExportFoeRecord,
  ExportItemRecord,
  ExportLocationRecord,
  ExportStatsExact,
  ExportStoryRecord,
  ExportStoryScene,
  ExportSubAreaRecord,
  ExportUnlockRequirements,
  RawDocumentEntry,
} from './types';
import { getEncounterWaveConfigs, resolveEncounterDisplay } from '../encounterDisplay';

/**
 * Document IDs inside the `locations` collection that hold graphics, icons,
 * or UI settings rather than actual playable `GameLocation` documents.
 */
export const AUXILIARY_LOCATION_DOC_IDS = new Set<string>([
  'loading_screen_settings',
  'system_icons',
]);

export const AUXILIARY_LOCATION_PREFIXES = [
  'special_fight_',
  'system_',
  'loading_',
  'settings_',
  'config_',
];

const SENSITIVE_QUERY_PARAM_RE =
  /^(token|access_token|id_token|auth|api_?key|key|signature|sig|x-goog-signature|x-goog-credential|x-goog-algorithm|x-goog-date|x-goog-expires|x-goog-signedheaders|x-amz-signature|x-amz-credential|x-amz-security-token|x-amz-algorithm|x-amz-date|x-amz-expires|awsaccesskeyid|googleaccessid|expires|se|sv|sp|sr|st|policy|key-pair-id|secret|session|nonce|jwt|bearer)$/i;

/**
 * Safely checks whether a value is a plain object record.
 */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Reads an optional string without replacing missing or null values.
 */
export function readOptionalString(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return typeof value === 'string' ? value : String(value);
}

/**
 * Reads an optional boolean without fabricating defaults.
 */
export function readOptionalBoolean(value: unknown): boolean | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return typeof value === 'boolean' ? value : undefined;
}

/**
 * Preserves exact numeric values (`0`, negative, decimal, `null`, `undefined`).
 * Never replaces missing values with `0`, never normalizes multipliers, and
 * rejects `NaN` / `Infinity`.
 */
export function readExactNumber(value: unknown): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }
  return undefined;
}

/**
 * Safely serializes Firestore Timestamp-like objects, Dates, and numbers
 * without throwing or losing information.
 */
export function serializeTimestamp(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;

  if (typeof value === 'string') return value;

  if (typeof value === 'number' && Number.isFinite(value)) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
  }

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value.toISOString();
  }

  if (isPlainRecord(value)) {
    if (typeof value.toDate === 'function') {
      try {
        const d = (value.toDate as () => Date)();
        if (d instanceof Date && !Number.isNaN(d.getTime())) {
          return d.toISOString();
        }
      } catch {
        // Fall through to seconds/nanoseconds inspection
      }
    }
    const seconds =
      typeof value.seconds === 'number'
        ? value.seconds
        : typeof value._seconds === 'number'
          ? value._seconds
          : undefined;
    const nanos =
      typeof value.nanoseconds === 'number'
        ? value.nanoseconds
        : typeof value._nanoseconds === 'number'
          ? value._nanoseconds
          : 0;
    if (seconds !== undefined && Number.isFinite(seconds)) {
      const ms = seconds * 1000 + Math.floor(nanos / 1_000_000);
      const d = new Date(ms);
      return Number.isNaN(d.getTime()) ? `seconds:${seconds}` : d.toISOString();
    }
  }

  return undefined;
}

/**
 * Sanitizes an image/media/resource URL or inline data URI so exports never
 * include Base64 payloads, unsafe URL schemes, signed query signatures, or
 * Firebase Storage download tokens.
 */
export function sanitizeAssetRef(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== 'string') return undefined;

  const trimmed = raw.trim();
  if (!trimmed) return '';

  // Block inline Base64 data URIs completely
  if (/^data:/i.test(trimmed)) {
    if (/^data:image\//i.test(trimmed)) return '[BASE64_IMAGE_OMITTED]';
    if (/^data:audio\//i.test(trimmed)) return '[BASE64_AUDIO_OMITTED]';
    if (/^data:video\//i.test(trimmed)) return '[BASE64_VIDEO_OMITTED]';
    return '[BASE64_DATA_OMITTED]';
  }

  // Block unsafe schemes
  if (/^(javascript|vbscript|file|blob):/i.test(trimmed)) {
    return '[UNSAFE_URL_REMOVED]';
  }

  // Preserve safe relative paths after checking for sensitive query strings
  if (trimmed.startsWith('/') || trimmed.startsWith('./') || trimmed.startsWith('../')) {
    const qIdx = trimmed.indexOf('?');
    if (qIdx === -1) return trimmed;
    const pathPart = trimmed.slice(0, qIdx);
    const queryPart = trimmed.slice(qIdx + 1).split('#')[0];
    const sanitizedParams = sanitizeQueryString(queryPart);
    return sanitizedParams ? `${pathPart}?${sanitizedParams}` : pathPart;
  }

  // Parse absolute http/https URLs
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '[UNSAFE_URL_REMOVED]';
    }

    // Never include embedded URL credentials
    if (parsed.username || parsed.password) {
      parsed.username = '';
      parsed.password = '';
    }

    let redactedAny = false;
    const safeParams = new URLSearchParams();
    parsed.searchParams.forEach((val, key) => {
      if (SENSITIVE_QUERY_PARAM_RE.test(key) || /jwt|eyJ[a-zA-Z0-9_-]{10,}/.test(val)) {
        redactedAny = true;
      } else {
        safeParams.append(key, val);
      }
    });

    const hashPart = parsed.hash && !/token|sig|key|secret/i.test(parsed.hash) ? parsed.hash : '';
    const queryString = safeParams.toString();
    const base = `${parsed.origin}${parsed.pathname}`;

    if (redactedAny) {
      const marker = 'REDACTED_SIGNED_PARAMS=true';
      return queryString ? `${base}?${queryString}&${marker}${hashPart}` : `${base}?${marker}${hashPart}`;
    }

    return queryString ? `${base}?${queryString}${hashPart}` : `${base}${hashPart}`;
  } catch {
    // If it is not a valid URL and doesn't start with /, check for obvious tokens/secrets
    if (SENSITIVE_QUERY_PARAM_RE.test(trimmed) || /token=|signature=|eyJ[a-zA-Z0-9_-]{15,}/i.test(trimmed)) {
      return '[REDACTED_SIGNED_URL]';
    }
    return trimmed;
  }
}

function sanitizeQueryString(rawQuery: string): string {
  const params = new URLSearchParams(rawQuery);
  const safe = new URLSearchParams();
  let redacted = false;
  params.forEach((val, key) => {
    if (SENSITIVE_QUERY_PARAM_RE.test(key) || /eyJ[a-zA-Z0-9_-]{10,}/.test(val)) {
      redacted = true;
    } else {
      safe.append(key, val);
    }
  });
  if (redacted) safe.append('REDACTED_SIGNED_PARAMS', 'true');
  return safe.toString();
}

/**
 * Scans free text for embedded Markdown images `![alt](url)` (supporting
 * `<url>`, balanced parentheses, and optional titles) and sanitizes every
 * image reference without disturbing LaTeX, math parentheses, normal links
 * `[label](url)`, or line breaks.
 */
export function sanitizeMarkdownImages(
  raw: string,
  includeImageReferences = true
): { text: string; imageRefs: string[]; hasMarkdownImage: boolean } {
  if (!raw || !raw.includes('![')) {
    return { text: raw, imageRefs: [], hasMarkdownImage: false };
  }

  let out = '';
  let i = 0;
  const imageRefs: string[] = [];
  let hasMarkdownImage = false;

  while (i < raw.length) {
    const start = raw.indexOf('![', i);
    if (start === -1) {
      out += raw.slice(i);
      break;
    }

    out += raw.slice(i, start);
    const altEnd = raw.indexOf(']', start + 2);
    if (altEnd === -1 || raw[altEnd + 1] !== '(') {
      out += raw.slice(start, start + 2);
      i = start + 2;
      continue;
    }

    const alt = raw.slice(start + 2, altEnd);
    let cursor = altEnd + 2;
    let depth = 1;
    while (cursor < raw.length && depth > 0) {
      const ch = raw[cursor];
      if (ch === '\\' && cursor + 1 < raw.length) {
        cursor += 2;
        continue;
      }
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      cursor++;
    }

    if (depth !== 0) {
      out += raw.slice(start, altEnd + 2);
      i = altEnd + 2;
      continue;
    }

    hasMarkdownImage = true;
    const inner = raw.slice(altEnd + 2, cursor - 1).trim();
    let urlPart = inner;
    let titlePart = '';

    if (inner.startsWith('<')) {
      const closeAngle = inner.indexOf('>');
      if (closeAngle !== -1) {
        urlPart = inner.slice(1, closeAngle).trim();
        titlePart = inner.slice(closeAngle + 1).trim();
      }
    } else {
      const spaceMatch = inner.match(/^(\S+)(\s+["'][\s\S]*["'])$/);
      if (spaceMatch) {
        urlPart = spaceMatch[1];
        titlePart = spaceMatch[2].trim();
      }
    }

    if (includeImageReferences) {
      const safeRef = sanitizeAssetRef(urlPart) || '[IMAGE_OMITTED]';
      imageRefs.push(safeRef);
      out += `![${alt}](${safeRef}${titlePart ? ` ${titlePart}` : ''})`;
    } else {
      out += alt ? `[Image omitted: ${alt}]` : '[Image omitted]';
    }

    i = cursor;
  }

  return { text: out, imageRefs, hasMarkdownImage };
}

function readSanitizedText(value: unknown): string | null | undefined {
  const str = readOptionalString(value);
  return typeof str === 'string' ? sanitizeMarkdownImages(str, true).text : str;
}

/**
 * Strips keys whose value is strictly `undefined`, preserving `null`, `0`,
 * `false`, empty strings, and negative numbers.
 */
export function omitUndefined<T extends Record<string, unknown>>(obj: T): T {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      result[key] = value.map((item) =>
        isPlainRecord(item) ? omitUndefined(item) : item
      );
    } else if (isPlainRecord(value)) {
      result[key] = omitUndefined(value);
    } else {
      result[key] = value;
    }
  }
  return result as T;
}

/**
 * Neutralizes spreadsheet formula injection on string cells (`=`, `+`, `-`,
 * `@`, `\t`, `\r`) while leaving real numeric values (including negative
 * numbers like `-5` or `-0.5`) completely untouched.
 */
export function protectCsvFormula(value: string): string {
  if (!value) return '';
  if (/^[=+\-@\t\r]/.test(value)) {
    return `'${value}`;
  }
  return value;
}

/**
 * Formats and escapes a single CSV cell following RFC 4180 rules.
 * - Real finite numbers (including `0`, negatives, decimals) stay raw numeric.
 * - `undefined` emits empty cell `""` (not `"0"`).
 * - `null` emits `null` marker only when caller opts in, or empty string.
 * - Booleans emit `true` / `false`.
 * - Strings are protected from formula injection and quoted when needed.
 */
export function escapeCsvCell(
  value: unknown,
  options?: { nullLiteral?: string }
): string {
  if (value === undefined) return '';
  if (value === null) return options?.nullLiteral ?? '';
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : '';
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }

  const str = String(value);
  const safe = protectCsvFormula(str);
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

/**
 * Identifies whether a Firestore document from the `locations` collection is a
 * real playable `GameLocation` rather than an auxiliary settings/icon/sprite doc.
 */
export function isValidLocationDoc(id: string, data: Record<string, unknown>): boolean {
  const lowerId = id.trim().toLowerCase();
  if (!lowerId) return false;
  if (AUXILIARY_LOCATION_DOC_IDS.has(lowerId)) return false;
  if (AUXILIARY_LOCATION_PREFIXES.some((prefix) => lowerId.startsWith(prefix))) {
    return false;
  }

  // Real GameLocation docs always have a non-empty string `name` and finite numeric `order`
  const hasName = typeof data.name === 'string' && data.name.trim().length > 0;
  const hasNumericOrder = typeof data.order === 'number' && Number.isFinite(data.order);
  return hasName && hasNumericOrder;
}

function sanitizeSkills(raw: unknown): Partial<CharacterSkills> | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const out: Partial<CharacterSkills> = {};
  const keys: Array<keyof CharacterSkills> = [
    'algebra',
    'functions',
    'geometry',
    'probabilityAndStatistics',
    'calculus',
  ];
  for (const key of keys) {
    const val = readExactNumber(raw[key]);
    if (typeof val === 'number') {
      out[key] = val;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeFlagLogic(raw: unknown): FlagLogic | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const rawGroups = Array.isArray(raw.groups) ? raw.groups : [];
  const groups: FlagLogicGroup[] = rawGroups
    .filter(isPlainRecord)
    .map((g) => ({
      ...(typeof g.id === 'string' ? { id: g.id } : {}),
      ...(g.op === 'AND' || g.op === 'OR' ? { op: g.op } : {}),
      ...(g.operator === 'AND' || g.operator === 'OR' ? { operator: g.operator } : {}),
      flags: Array.isArray(g.flags) ? g.flags.filter((f): f is string => typeof f === 'string') : [],
    }));

  const logic: FlagLogic = {
    groups,
    ...(raw.rootOp === 'AND' || raw.rootOp === 'OR' ? { rootOp: raw.rootOp } : {}),
    ...(raw.rootOperator === 'AND' || raw.rootOperator === 'OR' ? { rootOperator: raw.rootOperator } : {}),
    ...(typeof raw.expressionText === 'string' ? { expressionText: raw.expressionText } : {}),
  };

  return logic;
}

function sanitizeUnlockRequirements(raw: unknown): ExportUnlockRequirements | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const req: ExportUnlockRequirements = {};
  if (Array.isArray(raw.storyFlags)) {
    req.storyFlags = raw.storyFlags.filter((f): f is string => typeof f === 'string');
  }
  const flagLogic = sanitizeFlagLogic(raw.flagLogic);
  if (flagLogic) req.flagLogic = flagLogic;
  if (typeof raw.flagExpression === 'string') req.flagExpression = raw.flagExpression;
  const skills = sanitizeSkills(raw.skills);
  if (skills) req.skills = skills;

  return Object.keys(req).length > 0 ? req : undefined;
}

function sanitizeItemStats(raw: unknown): ExportStatsExact | undefined {
  if (!isPlainRecord(raw)) return undefined;

  const stats: ExportStatsExact = {};
  const assignExact = (key: 'a' | 'b' | 'c' | 'd' | 'xBonus') => {
    const val = readExactNumber(raw[key]);
    if (val !== undefined) stats[key] = val;
  };

  assignExact('a');
  assignExact('b');
  assignExact('c');
  assignExact('d');
  assignExact('xBonus');

  if (isPlainRecord(raw.damage)) {
    const mult = readExactNumber(raw.damage.mult);
    if (mult !== undefined) stats.damage = { mult };
  }

  for (const group of ['maxHp', 'heal', 'time'] as const) {
    const rawGroup = raw[group];
    if (isPlainRecord(rawGroup)) {
      const obj: { flat?: number | null; mult?: number | null } = {};
      const flat = readExactNumber(rawGroup.flat);
      const mult = readExactNumber(rawGroup.mult);
      if (flat !== undefined) obj.flat = flat;
      if (mult !== undefined) obj.mult = mult;
      if (Object.keys(obj).length > 0) stats[group] = obj;
    }
  }

  return Object.keys(stats).length > 0 ? stats : undefined;
}

/**
 * Explicit allowlist sanitizer for `items` documents.
 */
export function sanitizeItemRecord(entry: RawDocumentEntry): ExportItemRecord {
  const d = entry.data;
  return omitUndefined({
    documentId: entry.id,
    itemId: readOptionalString(d.id),
    name: readOptionalString(d.name),
    description: readSanitizedText(d.description),
    type: readOptionalString(d.type),
    slot: readOptionalString(d.slot),
    price: readExactNumber(d.price),
    order: readExactNumber(d.order),
    inShop: readOptionalBoolean(d.inShop),
    maxDurability: readExactNumber(d.maxDurability),
    goldValue: readExactNumber(d.goldValue),
    imageRef: sanitizeAssetRef(d.imageUrl),
    stats: sanitizeItemStats(d.stats),
  } as ExportItemRecord & Record<string, unknown>);
}

/**
 * Explicit allowlist sanitizer for `locations` documents (filters auxiliary docs).
 */
export function sanitizeLocations(entries: RawDocumentEntry[]): {
  locations: Array<Omit<ExportLocationRecord, 'subAreaCount' | 'subAreaIds' | 'subAreaNames'>>;
  skippedIds: string[];
} {
  const locations: Array<Omit<ExportLocationRecord, 'subAreaCount' | 'subAreaIds' | 'subAreaNames'>> = [];
  const skippedIds: string[] = [];

  for (const entry of entries) {
    if (!isValidLocationDoc(entry.id, entry.data)) {
      skippedIds.push(entry.id);
      continue;
    }
    const d = entry.data;
    const assignedTags = Array.isArray(d.assignedTags)
      ? d.assignedTags.filter((t): t is string => typeof t === 'string')
      : [];

    locations.push(
      omitUndefined({
        documentId: entry.id,
        name: String(d.name),
        description: readSanitizedText(d.description),
        order: d.order as number,
        assignedTags,
        pathColor: readOptionalString(d.pathColor),
        imageRef: sanitizeAssetRef(d.imageUrl),
        unlockRequirements: sanitizeUnlockRequirements(d.unlockRequirements),
      } as Omit<ExportLocationRecord, 'subAreaCount' | 'subAreaIds' | 'subAreaNames'> & Record<string, unknown>)
    );
  }

  locations.sort((a, b) => a.order - b.order || a.name.localeCompare(b.name) || a.documentId.localeCompare(b.documentId));
  return { locations, skippedIds };
}

/**
 * Explicit allowlist sanitizer for `subAreas` documents.
 */
export function sanitizeSubAreaBase(entry: RawDocumentEntry): Omit<ExportSubAreaRecord, 'locationName' | 'encounterCount' | 'encounterIds' | 'encounterTitles'> {
  const d = entry.data;
  const waypoints = Array.isArray(d.waypoints)
    ? d.waypoints
        .filter((w): w is Record<string, unknown> => isPlainRecord(w) && typeof w.x === 'number' && typeof w.y === 'number')
        .map((w) => ({ x: w.x as number, y: w.y as number }))
    : undefined;
  const previousSubAreaIds = Array.isArray(d.previousSubAreaIds)
    ? d.previousSubAreaIds.filter((s): s is string => typeof s === 'string')
    : undefined;

  return omitUndefined({
    documentId: entry.id,
    name: typeof d.name === 'string' ? d.name : entry.id,
    description: readSanitizedText(d.description),
    customDescription: readSanitizedText(d.customDescription),
    order: readExactNumber(d.order),
    locationId: readOptionalString(d.locationId),
    nodeType: readOptionalString(d.nodeType),
    x: readExactNumber(d.x),
    y: readExactNumber(d.y),
    waypoints: waypoints && waypoints.length > 0 ? waypoints : undefined,
    previousSubAreaIds: previousSubAreaIds && previousSubAreaIds.length > 0 ? previousSubAreaIds : undefined,
    customEmoji: readOptionalString(d.customEmoji),
    pinColor: readOptionalString(d.pinColor),
    imageRef: sanitizeAssetRef(d.imageUrl),
    unlockRequirements: sanitizeUnlockRequirements(d.unlockRequirements),
  } as Omit<ExportSubAreaRecord, 'locationName' | 'encounterCount' | 'encounterIds' | 'encounterTitles'> & Record<string, unknown>);
}

/**
 * Explicit allowlist sanitizer for `foes` documents.
 */
export function sanitizeFoeRecord(entry: RawDocumentEntry): ExportFoeRecord {
  const d = entry.data;
  return omitUndefined({
    documentId: entry.id,
    name: typeof d.name === 'string' ? d.name : entry.id,
    description: readSanitizedText(d.description),
    emoji: readOptionalString(d.emoji),
    maxHp: readExactNumber(d.maxHp),
    attackDamage: readExactNumber(d.attackDamage),
    imageRef: sanitizeAssetRef(d.imageUrl),
  } as ExportFoeRecord & Record<string, unknown>);
}

/**
 * Explicit allowlist sanitizer for `encounters` documents.
 * Uses `resolveEncounterDisplay` and `getEncounterWaveConfigs` from the app's
 * shared pure helper while keeping raw values visible.
 */
export function sanitizeEncounterRecord(
  entry: RawDocumentEntry,
  locationNameMap: Map<string, string>,
  subAreaNameMap: Map<string, string>,
  foeMap: Map<string, ExportFoeRecord>
): ExportEncounterRecord {
  const d = entry.data;
  const rawWaves = getEncounterWaveConfigs({
    encounterType: d.encounterType === 'shop' ? 'shop' : 'battle',
    waves: Array.isArray(d.waves) ? (d.waves as never) : undefined,
    foes: Array.isArray(d.foes) ? (d.foes as string[]) : undefined,
    foeId: typeof d.foeId === 'string' ? d.foeId : undefined,
  });

  const primaryFoe = rawWaves[0]?.foeId ? foeMap.get(rawWaves[0].foeId) : undefined;
  const resolved = resolveEncounterDisplay(
    {
      title: typeof d.title === 'string' ? d.title : undefined,
      description: typeof d.description === 'string' ? d.description : undefined,
      imageUrl: typeof d.imageUrl === 'string' ? d.imageUrl : undefined,
      emoji: typeof d.emoji === 'string' ? d.emoji : undefined,
      encounterType: d.encounterType === 'shop' ? 'shop' : 'battle',
    },
    primaryFoe
      ? {
          name: primaryFoe.name,
          description: primaryFoe.description ?? undefined,
          imageUrl: primaryFoe.imageRef ?? undefined,
          emoji: primaryFoe.emoji ?? undefined,
        }
      : undefined
  );

  const locationId = readOptionalString(d.locationId);
  const subAreaId = readOptionalString(d.subAreaId);
  const questionTags = Array.isArray(d.questionTags)
    ? d.questionTags.filter((t): t is string => typeof t === 'string')
    : [];
  const foesList = Array.isArray(d.foes)
    ? d.foes.filter((f): f is string => typeof f === 'string')
    : undefined;
  const winRewardItems = Array.isArray(d.winRewardItems)
    ? d.winRewardItems.filter((item): item is string => typeof item === 'string')
    : undefined;
  const itemRewards = Array.isArray(d.itemRewards)
    ? d.itemRewards
        .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === 'object'))
        .map((entry) => {
          const itemId = readOptionalString(entry.itemId);
          if (!itemId) return null;
          const rewardType = entry.rewardType === 'key' ? 'key' : 'drop';
          const oncePerGame = rewardType === 'key' ? true : Boolean(entry.oncePerGame);
          const rawProb = readExactNumber(entry.probability);
          return omitUndefined({
            itemId,
            rewardType,
            probability: rewardType === 'key' ? 100 : rawProb,
            oncePerGame,
          });
        })
        .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    : undefined;
  const shopItemIds = Array.isArray(d.shopItemIds)
    ? d.shopItemIds.filter((item): item is string => typeof item === 'string')
    : undefined;

  return omitUndefined({
    documentId: entry.id,
    title: resolved.title,
    rawTitle: readOptionalString(d.title),
    description: readSanitizedText(resolved.description || readOptionalString(d.description)),
    rawDescription: readSanitizedText(d.description),
    order: readExactNumber(d.order),
    encounterType: d.encounterType === 'shop' ? 'shop' : typeof d.encounterType === 'string' ? d.encounterType : 'battle',
    locationId,
    locationName: typeof locationId === 'string' ? locationNameMap.get(locationId) : undefined,
    subAreaId,
    subAreaName: typeof subAreaId === 'string' ? subAreaNameMap.get(subAreaId) : undefined,
    foeId: readOptionalString(d.foeId),
    foes: foesList && foesList.length > 0 ? foesList : undefined,
    waves:
      rawWaves.length > 0
        ? rawWaves.map((w, idx) =>
            omitUndefined({
              waveNumber: idx + 1,
              foeId: w.foeId,
              foeName: foeMap.get(w.foeId)?.name,
              questionTags: w.questionTags,
            })
          )
        : undefined,
    questionTags,
    legacyQuestionTag: readOptionalString(d.questionTag),
    shuffleQuestions: readOptionalBoolean(d.shuffleQuestions),
    timeMultiplier: readExactNumber(d.timeMultiplier),
    damagePerCorrect: readExactNumber(d.damagePerCorrect),
    winRewardXp: readExactNumber(d.winRewardXp),
    winRewardGold: readExactNumber(d.winRewardGold),
    winRewardSkills: sanitizeSkills(d.winRewardSkills),
    winRewardItems: winRewardItems && winRewardItems.length > 0 ? winRewardItems : undefined,
    itemRewards: itemRewards !== undefined ? itemRewards : undefined,
    winRewardStoryFlag: readOptionalString(d.winRewardStoryFlag),
    pkmActivityId: readOptionalString(d.pkmActivityId),
    specialFightId: readOptionalString(d.specialFightId),
    phase2TimeSpeedPercent: readExactNumber(d.phase2TimeSpeedPercent),
    shopItemIds: shopItemIds && shopItemIds.length > 0 ? shopItemIds : undefined,
    shopGreeting: readSanitizedText(d.shopGreeting),
    imageRef: sanitizeAssetRef(resolved.imageUrl || d.imageUrl),
    emoji: readOptionalString(resolved.emoji || d.emoji),
  } as ExportEncounterRecord & Record<string, unknown>);
}

/**
 * Explicit allowlist sanitizer for `stories` documents.
 */
export function sanitizeStoryRecord(entry: RawDocumentEntry): ExportStoryRecord {
  const d = entry.data;
  const rawScenes = Array.isArray(d.scenes) ? d.scenes : [];
  const scenes: ExportStoryScene[] = rawScenes.filter(isPlainRecord).map((s, idx) => {
    const choices = Array.isArray(s.choices)
      ? s.choices
          .filter(isPlainRecord)
          .map((c) => ({
            text: typeof c.text === 'string' ? c.text : '',
            nextSceneId: typeof c.nextSceneId === 'string' ? c.nextSceneId : '',
          }))
      : undefined;

    return omitUndefined({
      id: typeof s.id === 'string' ? s.id : `scene_${idx + 1}`,
      speakerName: readOptionalString(s.speakerName),
      speakerSpriteRef: sanitizeAssetRef(s.speakerSprite),
      text: typeof s.text === 'string' ? sanitizeMarkdownImages(s.text, true).text : '',
      backgroundRef: sanitizeAssetRef(s.backgroundUrl),
      musicRef: sanitizeAssetRef(s.musicUrl),
      videoRef: sanitizeAssetRef(s.videoUrl),
      loopVideo: readOptionalBoolean(s.loopVideo),
      fadeIn: readOptionalBoolean(s.fadeIn),
      fadeOut: readOptionalBoolean(s.fadeOut),
      command: readOptionalString(s.command),
      choices: choices && choices.length > 0 ? choices : undefined,
      nextSceneId: readOptionalString(s.nextSceneId),
    } as ExportStoryScene & Record<string, unknown>);
  });

  const rewards = isPlainRecord(d.rewards)
    ? omitUndefined({
        xp: readExactNumber(d.rewards.xp),
        gold: readExactNumber(d.rewards.gold),
        unlockMapId: readOptionalString(d.rewards.unlockMapId),
        unlockEncounterId: readOptionalString(d.rewards.unlockEncounterId),
        storyFlag: readOptionalString(d.rewards.storyFlag),
      })
    : undefined;

  return omitUndefined({
    documentId: entry.id,
    storyId: readOptionalString(d.id),
    title: typeof d.title === 'string' ? d.title : entry.id,
    triggerType: typeof d.triggerType === 'string' ? d.triggerType : '',
    triggerCondition: readOptionalString(d.triggerCondition),
    oneTime: readOptionalBoolean(d.oneTime),
    sceneCount: scenes.length,
    scenes,
    rewards: rewards && Object.keys(rewards).length > 0 ? rewards : undefined,
  } as ExportStoryRecord & Record<string, unknown>);
}
