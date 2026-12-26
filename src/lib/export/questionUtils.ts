import type {
  ExportChoiceRecord,
  ExportContentBlock,
  ExportLocationRecord,
  ExportQuestionRecord,
  QuestionExportOptions,
  RawDocumentEntry,
} from './types';
import {
  isPlainRecord,
  omitUndefined,
  readExactNumber,
  readOptionalString,
  sanitizeAssetRef,
  serializeTimestamp,
} from './sanitize';

export interface NormalizedLocationMatch {
  id: string;
  name: string;
}

export interface ParsedQuestionMeta {
  entry: RawDocumentEntry;
  documentId: string;
  title?: string | null;
  structureType: 'modern' | 'legacy' | 'mixed' | 'empty';
  tags: string[];
  normalizedTags: string[];
  associatedLocations: NormalizedLocationMatch[];
  hasLocationConflict: boolean;
  groupId?: string | null;
  order?: number | null;
  packId?: string | null;
  timeLimit?: number | null;
  rewardXp?: number | null;
  rewardGold?: number | null;
  hasGmSolution: boolean;
  hasAiSolution: boolean;
  hasAnySolution: boolean;
  hasAiDiscrepancy: boolean;
  searchableText: string;
}

export function normalizeTag(tag: string): string {
  return tag.trim().toLowerCase();
}

export function choiceIndexToLetter(index: number | null | undefined): string | null {
  if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) return null;
  // Standard A-Z, then AA.. for unusual choice counts > 26
  let n = index;
  let result = '';
  do {
    result = String.fromCharCode(65 + (n % 26)) + result;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return result;
}

/**
 * Builds a tag -> all matching locations map using normalized lowercase tags,
 * preserving EVERY match so duplicate/conflicting assignments are surfaced.
 */
export function buildTagToLocationsMap(
  locations: Array<Pick<ExportLocationRecord, 'documentId' | 'name' | 'assignedTags'>>
): Map<string, NormalizedLocationMatch[]> {
  const map = new Map<string, NormalizedLocationMatch[]>();
  for (const loc of locations) {
    for (const rawTag of loc.assignedTags) {
      const key = normalizeTag(rawTag);
      if (!key) continue;
      const list = map.get(key) ?? [];
      if (!list.some((item) => item.id === loc.documentId)) {
        list.push({ id: loc.documentId, name: loc.name });
      }
      map.set(key, list);
    }
  }
  return map;
}

function parseContentBlocks(
  rawBlocks: unknown,
  includeImageReferences: boolean
): { blocks: ExportContentBlock[]; imageRefs: string[]; text: string } {
  if (!Array.isArray(rawBlocks)) {
    return { blocks: [], imageRefs: [], text: '' };
  }

  const blocks: ExportContentBlock[] = [];
  const imageRefs: string[] = [];
  const parts: string[] = [];
  let imageCounter = 0;

  rawBlocks.forEach((raw, idx) => {
    if (!isPlainRecord(raw)) return;
    const type = raw.type === 'latex' || raw.type === 'image' ? raw.type : 'text';
    const rawValue = typeof raw.value === 'string' ? raw.value : String(raw.value ?? '');

    if (type === 'image') {
      imageCounter++;
      const safeRef = sanitizeAssetRef(rawValue) || '[IMAGE_OMITTED]';
      if (includeImageReferences) {
        blocks.push({ type: 'image', value: safeRef, position: idx });
        imageRefs.push(safeRef);
        parts.push(`[Image ${imageCounter}: ${safeRef}]`);
      } else {
        blocks.push({ type: 'image', value: '[IMAGE_OMITTED]', position: idx });
        parts.push(`[Image ${imageCounter} omitted]`);
      }
    } else if (type === 'latex') {
      blocks.push({ type: 'latex', value: rawValue, position: idx });
      parts.push(`$${rawValue}$`);
    } else {
      blocks.push({ type: 'text', value: rawValue, position: idx });
      parts.push(rawValue);
    }
  });

  return {
    blocks,
    imageRefs,
    text: parts.join(' ').replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]+/g, '\n').trim(),
  };
}

function detectStructureType(data: Record<string, unknown>): 'modern' | 'legacy' | 'mixed' | 'empty' {
  const hasModern =
    (Array.isArray(data.promptContent) && data.promptContent.length > 0) ||
    (Array.isArray(data.choicesContent) && data.choicesContent.length > 0);
  const hasLegacy =
    (typeof data.promptText === 'string' && data.promptText.trim().length > 0) ||
    (typeof data.promptLatex === 'string' && data.promptLatex.trim().length > 0) ||
    (typeof data.promptImageUrl === 'string' && data.promptImageUrl.trim().length > 0) ||
    (Array.isArray(data.choices) && data.choices.length > 0);

  if (hasModern && hasLegacy) return 'mixed';
  if (hasModern) return 'modern';
  if (hasLegacy) return 'legacy';
  return 'empty';
}

function buildChoices(
  data: Record<string, unknown>,
  includeImageReferences: boolean
): { choices: ExportChoiceRecord[]; imageRefs: string[] } {
  const imageRefs: string[] = [];

  if (Array.isArray(data.choicesContent) && data.choicesContent.length > 0) {
    const choices = data.choicesContent.map((rawChoice, index): ExportChoiceRecord => {
      const contentArr = isPlainRecord(rawChoice) ? rawChoice.content : [];
      const parsed = parseContentBlocks(contentArr, includeImageReferences);
      imageRefs.push(...parsed.imageRefs);
      return omitUndefined({
        index,
        letter: choiceIndexToLetter(index) || String(index),
        text: parsed.text,
        blocks: parsed.blocks,
        imageRefs: parsed.imageRefs.length > 0 ? parsed.imageRefs : undefined,
      }) as ExportChoiceRecord;
    });
    return { choices, imageRefs };
  }

  if (Array.isArray(data.choices) && data.choices.length > 0) {
    const choices = data.choices.map((rawChoice, index): ExportChoiceRecord => {
      const rawText = typeof rawChoice === 'string' ? rawChoice : String(rawChoice ?? '');
      const text =
        data.choiceType === 'latex' && rawText && !rawText.startsWith('$')
          ? `$${rawText}$`
          : rawText;
      return {
        index,
        letter: choiceIndexToLetter(index) || String(index),
        text,
      };
    });
    return { choices, imageRefs };
  }

  return { choices: [], imageRefs };
}

function buildPrompt(
  data: Record<string, unknown>,
  includeImageReferences: boolean
): {
  promptDisplay: string;
  promptContent?: ExportContentBlock[];
  promptText?: string | null;
  promptLatex?: string | null;
  promptType?: string | null;
  promptImageRef?: string | null;
  legacyImageRef?: string | null;
  imageRefs: string[];
} {
  const imageRefs: string[] = [];
  const promptText = readOptionalString(data.promptText);
  const promptLatex = readOptionalString(data.promptLatex);
  const promptType = readOptionalString(data.promptType);
  const promptImageRef = includeImageReferences ? sanitizeAssetRef(data.promptImageUrl) : undefined;
  const legacyImageRef = includeImageReferences ? sanitizeAssetRef(data.imageUrl) : undefined;

  let promptContent: ExportContentBlock[] | undefined;
  let promptDisplay = '';

  if (Array.isArray(data.promptContent) && data.promptContent.length > 0) {
    const parsed = parseContentBlocks(data.promptContent, includeImageReferences);
    promptContent = parsed.blocks;
    imageRefs.push(...parsed.imageRefs);
    promptDisplay = parsed.text;
  }

  const legacyParts: string[] = [];
  if (typeof promptText === 'string' && promptText.trim()) legacyParts.push(promptText);
  if (typeof promptLatex === 'string' && promptLatex.trim()) legacyParts.push(`$${promptLatex}$`);
  if (typeof data.promptImageUrl === 'string' && data.promptImageUrl.trim()) {
    if (includeImageReferences && promptImageRef) {
      imageRefs.push(promptImageRef);
      legacyParts.push(`[Prompt Image: ${promptImageRef}]`);
    } else {
      legacyParts.push('[Prompt Image omitted]');
    }
  }
  if (typeof data.imageUrl === 'string' && data.imageUrl.trim()) {
    if (includeImageReferences && legacyImageRef && !imageRefs.includes(legacyImageRef)) {
      imageRefs.push(legacyImageRef);
      legacyParts.push(`[Legacy Image: ${legacyImageRef}]`);
    } else if (!includeImageReferences) {
      legacyParts.push('[Legacy Image omitted]');
    }
  }

  if (!promptDisplay) {
    promptDisplay = legacyParts.join('\n').trim();
  }

  return {
    promptDisplay,
    promptContent,
    promptText,
    promptLatex,
    promptType,
    promptImageRef,
    legacyImageRef,
    imageRefs,
  };
}

/**
 * Extracts normalized metadata used for filtering, grouping, and tag inventory
 * without mutating the source question document.
 */
export function parseQuestionMeta(
  entry: RawDocumentEntry,
  tagToLocations: Map<string, NormalizedLocationMatch[]>
): ParsedQuestionMeta {
  const d = entry.data;
  const tags = Array.isArray(d.tags)
    ? d.tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
    : [];
  const normalizedTags = Array.from(new Set(tags.map(normalizeTag).filter(Boolean)));

  const matchedLocMap = new Map<string, NormalizedLocationMatch>();
  for (const normTag of normalizedTags) {
    const matches = tagToLocations.get(normTag) ?? [];
    for (const m of matches) {
      matchedLocMap.set(m.id, m);
    }
  }
  const associatedLocations = Array.from(matchedLocMap.values());
  const hasLocationConflict = associatedLocations.length > 1;

  const hasGmSolution =
    (typeof d.solutionText === 'string' && d.solutionText.trim().length > 0) ||
    (typeof d.solutionUrl === 'string' && d.solutionUrl.trim().length > 0);

  const aiObj = isPlainRecord(d.aiSolution) ? d.aiSolution : undefined;
  const hasAiSolution =
    !!aiObj && typeof aiObj.text === 'string' && aiObj.text.trim().length > 0;
  const hasAiDiscrepancy = !!aiObj && aiObj.isDiscrepancy === true;

  const promptParsed = buildPrompt(d, false);
  const title = readOptionalString(d.title);

  const searchableText = [
    entry.id,
    typeof title === 'string' ? title : '',
    promptParsed.promptDisplay,
    typeof d.promptText === 'string' ? d.promptText : '',
    typeof d.promptLatex === 'string' ? d.promptLatex : '',
    typeof d.groupId === 'string' ? d.groupId : '',
    ...tags,
  ]
    .join('\n')
    .toLowerCase();

  return {
    entry,
    documentId: entry.id,
    title,
    structureType: detectStructureType(d),
    tags,
    normalizedTags,
    associatedLocations,
    hasLocationConflict,
    groupId: typeof d.groupId === 'string' && d.groupId.trim() ? d.groupId.trim() : readOptionalString(d.groupId),
    order: readExactNumber(d.order),
    packId: readOptionalString(d.packId),
    timeLimit: readExactNumber(d.timeLimit),
    rewardXp: readExactNumber(d.rewardXp),
    rewardGold: readExactNumber(d.rewardGold),
    hasGmSolution,
    hasAiSolution,
    hasAnySolution: hasGmSolution || hasAiSolution,
    hasAiDiscrepancy,
    searchableText,
  };
}

/**
 * Transforms a parsed question into a safe export record respecting EVERY
 * `QuestionExportOptions` checkbox BEFORE serialization.
 *
 * When `includeCorrectAnswers` is false, NO answer index, letter, or answer
 * marker appears anywhere in the returned object.
 * When `includeGmSolutions` is false, NO `solutionText` or `solutionUrl` appears.
 * When `includeAiSolutions` is false, NO `aiSolutionText` appears.
 * When `includeAiVerification` is false, NO discrepancy/verification info appears.
 * When `includeTechnicalMetadata` is false, NO internal/AI/timestamp metadata appears.
 */
export function transformQuestionForExport(
  meta: ParsedQuestionMeta,
  options: QuestionExportOptions,
  groupInfo?: {
    matchedCount: number;
    totalCount: number;
    incomplete: boolean;
    addedToCompleteGroup: boolean;
  }
): ExportQuestionRecord {
  const d = meta.entry.data;
  const prompt = buildPrompt(d, options.includeImageReferences);
  const { choices, imageRefs: choiceImages } = buildChoices(d, options.includeImageReferences);

  const allImageRefs = Array.from(new Set([...prompt.imageRefs, ...choiceImages]));
  const hasImageDependency =
    (Array.isArray(d.promptContent) &&
      d.promptContent.some((b) => isPlainRecord(b) && b.type === 'image')) ||
    (Array.isArray(d.choicesContent) &&
      d.choicesContent.some(
        (c) =>
          isPlainRecord(c) &&
          Array.isArray(c.content) &&
          c.content.some((b) => isPlainRecord(b) && b.type === 'image')
      )) ||
    (typeof d.promptImageUrl === 'string' && d.promptImageUrl.trim().length > 0) ||
    (typeof d.imageUrl === 'string' && d.imageUrl.trim().length > 0);

  const record: ExportQuestionRecord = {
    documentId: meta.documentId,
    title: meta.title,
    structureType: meta.structureType,
    promptDisplay: prompt.promptDisplay,
    promptContent: prompt.promptContent,
    promptText: prompt.promptText,
    promptLatex: prompt.promptLatex,
    promptType: prompt.promptType,
    promptImageRef: options.includeImageReferences ? prompt.promptImageRef : undefined,
    legacyImageRef: options.includeImageReferences ? prompt.legacyImageRef : undefined,
    hasImageDependency: hasImageDependency || undefined,
    imageRefs: options.includeImageReferences && allImageRefs.length > 0 ? allImageRefs : undefined,
    choices,
    choiceType: readOptionalString(d.choiceType),
    tags: meta.tags,
    associatedLocationIds: meta.associatedLocations.map((l) => l.id),
    associatedLocationNames: meta.associatedLocations.map((l) => l.name),
    hasLocationConflict: meta.hasLocationConflict,
    groupId: meta.groupId,
    order: meta.order,
    groupMatchedCount: groupInfo?.matchedCount,
    groupTotalCount: groupInfo?.totalCount,
    groupIncomplete: groupInfo?.incomplete || undefined,
    addedToCompleteGroup: groupInfo?.addedToCompleteGroup || undefined,
    timeLimit: meta.timeLimit,
  };

  if (options.includeTechnicalMetadata) {
    record.packId = meta.packId;
    record.rewardXp = meta.rewardXp;
    record.rewardGold = meta.rewardGold;
    record.createdAt = serializeTimestamp(d.createdAt);
    record.updatedAt = serializeTimestamp(d.updatedAt);
  }

  if (options.includeCorrectAnswers) {
    const correctIndex = readExactNumber(d.correctIndex);
    record.correctIndex = correctIndex;
    if (typeof correctIndex === 'number' && Number.isInteger(correctIndex) && correctIndex >= 0) {
      record.correctLetter = choiceIndexToLetter(correctIndex);
      const matchedChoice = choices[correctIndex];
      record.correctAnswerContent = matchedChoice ? matchedChoice.text : null;
    } else {
      record.correctLetter = null;
      record.correctAnswerContent = null;
    }
  }

  if (options.includeGmSolutions) {
    record.solutionText = readOptionalString(d.solutionText);
    record.solutionUrl = sanitizeAssetRef(d.solutionUrl);
  }

  const aiObj = isPlainRecord(d.aiSolution) ? d.aiSolution : undefined;
  if (aiObj) {
    if (options.includeAiSolutions) {
      record.aiSolutionText = readOptionalString(aiObj.text);
    }
    if (options.includeAiVerification) {
      record.aiIsDiscrepancy = typeof aiObj.isDiscrepancy === 'boolean' ? aiObj.isDiscrepancy : undefined;
      record.aiDiscrepancyNote = readOptionalString(aiObj.discrepancyNote);
      const verifiedIdx = readExactNumber(aiObj.verifiedCorrectIndex);
      record.aiVerifiedCorrectIndex = verifiedIdx;
      record.aiVerifiedCorrectLetter =
        typeof verifiedIdx === 'number' ? choiceIndexToLetter(verifiedIdx) : verifiedIdx === null ? null : undefined;
    }
    if (options.includeTechnicalMetadata) {
      record.aiModel = readOptionalString(aiObj.model);
      const generatedAt = aiObj.generatedAt;
      if (typeof generatedAt === 'number' && Number.isFinite(generatedAt)) {
        record.aiGeneratedAt = serializeTimestamp(generatedAt) ?? generatedAt;
      } else if (generatedAt !== undefined) {
        record.aiGeneratedAt = serializeTimestamp(generatedAt);
      }
      record.aiLocationOrder = readExactNumber(aiObj.locationOrder);
    }
  }

  return omitUndefined(record as ExportQuestionRecord & Record<string, unknown>);
}
