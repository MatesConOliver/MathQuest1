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
  sanitizeMarkdownImages,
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
  hasStructuralDiscrepancy: boolean;
  searchableText: string;
}

export function normalizeTag(tag: string): string {
  return tag.trim().toLowerCase();
}

export function choiceIndexToLetter(index: number | null | undefined): string | null {
  if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) return null;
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
): { blocks: ExportContentBlock[]; imageRefs: string[]; text: string; hasImage: boolean } {
  if (!Array.isArray(rawBlocks)) {
    return { blocks: [], imageRefs: [], text: '', hasImage: false };
  }

  const blocks: ExportContentBlock[] = [];
  const imageRefs: string[] = [];
  const parts: string[] = [];
  let imageCounter = 0;
  let hasImage = false;

  rawBlocks.forEach((raw, idx) => {
    if (!isPlainRecord(raw)) return;
    const type = raw.type === 'latex' || raw.type === 'image' ? raw.type : 'text';
    const rawValue = typeof raw.value === 'string' ? raw.value : String(raw.value ?? '');

    if (type === 'image') {
      hasImage = true;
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
      const md = sanitizeMarkdownImages(rawValue, includeImageReferences);
      if (md.hasMarkdownImage) {
        hasImage = true;
        if (includeImageReferences) imageRefs.push(...md.imageRefs);
      }
      blocks.push({ type: 'text', value: md.text, position: idx });
      parts.push(md.text);
    }
  });

  return {
    blocks,
    imageRefs,
    text: parts.join(' ').replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]+/g, '\n').trim(),
    hasImage,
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

function normalizeChoiceComparable(text: string): string {
  return text.replace(/^\$|\$$/g, '').replace(/\s+/g, ' ').trim();
}

/**
 * Resolves choices per index across `choicesContent` (modern) and `choices` (legacy)
 * so extra legacy options or empty modern slots are never silently dropped.
 * Preserves original order and never alters `correctIndex`.
 */
function buildChoices(
  data: Record<string, unknown>,
  includeImageReferences: boolean
): {
  choices: ExportChoiceRecord[];
  legacyChoices?: ExportChoiceRecord[];
  imageRefs: string[];
  hasImage: boolean;
  discrepancies: string[];
} {
  const modernArr = Array.isArray(data.choicesContent) ? data.choicesContent : [];
  const legacyArr = Array.isArray(data.choices) ? data.choices : [];
  const maxLen = Math.max(modernArr.length, legacyArr.length);
  const imageRefs: string[] = [];
  const discrepancies: string[] = [];
  let hasImage = false;
  let hasLegacyDiff = false;

  if (modernArr.length > 0 && legacyArr.length > 0 && modernArr.length !== legacyArr.length) {
    discrepancies.push(
      `Choice count mismatch: choicesContent has ${modernArr.length}, legacy choices has ${legacyArr.length}.`
    );
  }

  const choices: ExportChoiceRecord[] = [];
  const legacyChoices: ExportChoiceRecord[] = [];

  for (let index = 0; index < maxLen; index++) {
    const letter = choiceIndexToLetter(index) || String(index);

    let modernText = '';
    let modernBlocks: ExportContentBlock[] | undefined;
    let modernRefs: string[] = [];
    let modernHasImage = false;
    let hasValidModern = false;

    if (index < modernArr.length) {
      const rawChoice = modernArr[index];
      const contentArr = isPlainRecord(rawChoice) ? rawChoice.content : [];
      const parsed = parseContentBlocks(contentArr, includeImageReferences);
      modernText = parsed.text;
      modernBlocks = parsed.blocks;
      modernRefs = parsed.imageRefs;
      modernHasImage = parsed.hasImage;
      hasValidModern =
        parsed.text.trim().length > 0 ||
        parsed.blocks.some((b) => b.type === 'image' || b.value.trim().length > 0);
    }

    let legacyText = '';
    let legacyRefs: string[] = [];
    let legacyHasImage = false;
    let hasValidLegacy = false;

    if (index < legacyArr.length) {
      const rawLegacy = typeof legacyArr[index] === 'string' ? legacyArr[index] : String(legacyArr[index] ?? '');
      const md = sanitizeMarkdownImages(rawLegacy, includeImageReferences);
      legacyHasImage = md.hasMarkdownImage;
      legacyRefs = includeImageReferences ? md.imageRefs : [];
      legacyText =
        data.choiceType === 'latex' && md.text && !md.text.startsWith('$') && !md.hasMarkdownImage
          ? `$${md.text}$`
          : md.text;
      hasValidLegacy = legacyText.trim().length > 0 || legacyHasImage;
      legacyChoices.push(
        omitUndefined({
          index,
          letter,
          text: legacyText,
          imageRefs: legacyRefs.length > 0 ? legacyRefs : undefined,
        }) as ExportChoiceRecord
      );
    }

    if (hasValidModern) {
      if (modernHasImage) hasImage = true;
      imageRefs.push(...modernRefs);
      choices.push(
        omitUndefined({
          index,
          letter,
          text: modernText,
          blocks: modernBlocks,
          imageRefs: modernRefs.length > 0 ? modernRefs : undefined,
        }) as ExportChoiceRecord
      );
      if (
        hasValidLegacy &&
        normalizeChoiceComparable(modernText) !== normalizeChoiceComparable(legacyText)
      ) {
        hasLegacyDiff = true;
        discrepancies.push(
          `Choice ${letter} (index ${index}) differs between choicesContent and legacy choices.`
        );
      }
    } else if (hasValidLegacy) {
      if (legacyHasImage) hasImage = true;
      imageRefs.push(...legacyRefs);
      choices.push(
        omitUndefined({
          index,
          letter,
          text: legacyText,
          imageRefs: legacyRefs.length > 0 ? legacyRefs : undefined,
        }) as ExportChoiceRecord
      );
      if (modernArr.length > 0) {
        hasLegacyDiff = true;
        discrepancies.push(
          index < modernArr.length
            ? `Choice ${letter} (index ${index}) is empty in choicesContent; used legacy choice fallback.`
            : `Choice ${letter} (index ${index}) exists only in legacy choices (missing from choicesContent).`
        );
      }
    } else {
      choices.push({ index, letter, text: '' });
      if (modernArr.length > 0 || legacyArr.length > 0) {
        discrepancies.push(`Choice ${letter} (index ${index}) is empty in both structures.`);
      }
    }
  }

  const correctIndex = readExactNumber(data.correctIndex);
  if (typeof correctIndex === 'number' && Number.isInteger(correctIndex)) {
    if (correctIndex < 0 || correctIndex >= choices.length) {
      discrepancies.push(
        `Configured correctIndex (${correctIndex}) is out of range for ${choices.length} choice(s).`
      );
    } else if (!choices[correctIndex]?.text.trim()) {
      discrepancies.push(
        `Configured correctIndex (${correctIndex}) points to an empty choice.`
      );
    }
  }

  return {
    choices,
    legacyChoices: hasLegacyDiff && legacyChoices.length > 0 ? legacyChoices : undefined,
    imageRefs,
    hasImage,
    discrepancies,
  };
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
  hasModernPrompt: boolean;
  hasImage: boolean;
  imageRefs: string[];
} {
  const imageRefs: string[] = [];
  let hasImage = false;
  const rawPromptText = readOptionalString(data.promptText);
  const sanitizedPromptText =
    typeof rawPromptText === 'string'
      ? sanitizeMarkdownImages(rawPromptText, includeImageReferences)
      : undefined;
  const promptText = sanitizedPromptText ? sanitizedPromptText.text : rawPromptText;
  if (sanitizedPromptText?.hasMarkdownImage) {
    hasImage = true;
    if (includeImageReferences) imageRefs.push(...sanitizedPromptText.imageRefs);
  }

  const promptLatex = readOptionalString(data.promptLatex);
  const promptType = readOptionalString(data.promptType);
  const promptImageRef = includeImageReferences ? sanitizeAssetRef(data.promptImageUrl) : undefined;
  const legacyImageRef = includeImageReferences ? sanitizeAssetRef(data.imageUrl) : undefined;

  let promptContent: ExportContentBlock[] | undefined;
  let promptDisplay = '';
  let hasModernPrompt = false;

  if (Array.isArray(data.promptContent) && data.promptContent.length > 0) {
    const parsed = parseContentBlocks(data.promptContent, includeImageReferences);
    if (parsed.text.length > 0 || parsed.hasImage) {
      hasModernPrompt = true;
      promptContent = parsed.blocks;
      if (parsed.hasImage) hasImage = true;
      if (includeImageReferences) imageRefs.push(...parsed.imageRefs);
      promptDisplay = parsed.text;
    }
  }

  const legacyParts: string[] = [];
  if (typeof promptText === 'string' && promptText.trim()) legacyParts.push(promptText);
  if (typeof promptLatex === 'string' && promptLatex.trim()) legacyParts.push(`$${promptLatex}$`);
  if (typeof data.promptImageUrl === 'string' && data.promptImageUrl.trim()) {
    hasImage = true;
    if (includeImageReferences && promptImageRef) {
      imageRefs.push(promptImageRef);
      legacyParts.push(`[Prompt Image: ${promptImageRef}]`);
    } else {
      legacyParts.push('[Prompt Image omitted]');
    }
  }
  if (typeof data.imageUrl === 'string' && data.imageUrl.trim()) {
    hasImage = true;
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
    hasModernPrompt,
    hasImage,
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
  const associatedLocations = Array.from(matchedLocMap.values()).sort(
    (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)
  );
  const hasLocationConflict = associatedLocations.length > 1;

  const hasGmSolution =
    (typeof d.solutionText === 'string' && d.solutionText.trim().length > 0) ||
    (typeof d.solutionUrl === 'string' && d.solutionUrl.trim().length > 0);

  const aiObj = isPlainRecord(d.aiSolution) ? d.aiSolution : undefined;
  const hasAiSolution =
    !!aiObj && typeof aiObj.text === 'string' && aiObj.text.trim().length > 0;
  const hasAiDiscrepancy = !!aiObj && aiObj.isDiscrepancy === true;

  const promptParsed = buildPrompt(d, false);
  const choiceCheck = buildChoices(d, false);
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
    hasStructuralDiscrepancy: choiceCheck.discrepancies.length > 0,
    searchableText,
  };
}

/**
 * Transforms a parsed question into a safe export record BEFORE serialization.
 * When `isWorksheet` is true (Student Worksheet preset), strictly strips all
 * internal IDs, tags, location IDs, structure types, conflicts, rewards, AI
 * metadata, answers, solutions, and duplicate legacy prompt fields.
 */
export function transformQuestionForExport(
  meta: ParsedQuestionMeta,
  options: QuestionExportOptions,
  groupInfo?: {
    matchedCount: number;
    totalCount: number;
    incomplete: boolean;
    addedToCompleteGroup: boolean;
  },
  extra?: {
    isWorksheet?: boolean;
    exerciseNumber?: number;
    groupNumber?: number;
    partNumber?: number;
  }
): ExportQuestionRecord {
  const isWorksheet = extra?.isWorksheet === true;
  const d = meta.entry.data;
  const prompt = buildPrompt(d, options.includeImageReferences);
  const {
    choices,
    legacyChoices,
    imageRefs: choiceImages,
    hasImage: choiceHasImage,
    discrepancies: choiceDiscrepancies,
  } = buildChoices(d, options.includeImageReferences);

  const allImageRefs = Array.from(new Set([...prompt.imageRefs, ...choiceImages]));
  const hasImageDependency = prompt.hasImage || choiceHasImage;

  if (isWorksheet) {
    const worksheetChoices: ExportChoiceRecord[] = choices.map((c) =>
      omitUndefined({
        index: c.index,
        letter: c.letter,
        text: c.text,
        imageRefs: options.includeImageReferences && c.imageRefs?.length ? c.imageRefs : undefined,
      }) as ExportChoiceRecord
    );

    const worksheetRecord: ExportQuestionRecord = {
      exerciseNumber: extra?.exerciseNumber,
      groupNumber: extra?.groupNumber,
      partNumber: extra?.partNumber,
      title: meta.title,
      promptDisplay: prompt.promptDisplay,
      ...(prompt.hasModernPrompt && prompt.promptContent ? { promptContent: prompt.promptContent } : {}),
      hasImageDependency: hasImageDependency || undefined,
      imageRefs: options.includeImageReferences && allImageRefs.length > 0 ? allImageRefs : undefined,
      choices: worksheetChoices,
      timeLimit: meta.timeLimit,
    };

    return omitUndefined(worksheetRecord as ExportQuestionRecord & Record<string, unknown>);
  }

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
    legacyChoices,
    choiceType: readOptionalString(d.choiceType),
    hasStructuralDiscrepancy: choiceDiscrepancies.length > 0 ? true : undefined,
    structuralDiscrepancies: choiceDiscrepancies.length > 0 ? choiceDiscrepancies : undefined,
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
      record.correctAnswerContent = matchedChoice && matchedChoice.text ? matchedChoice.text : null;
    } else {
      record.correctLetter = null;
      record.correctAnswerContent = null;
    }
  }

  if (options.includeGmSolutions) {
    const rawSol = readOptionalString(d.solutionText);
    record.solutionText =
      typeof rawSol === 'string'
        ? sanitizeMarkdownImages(rawSol, options.includeImageReferences).text
        : rawSol;
    record.solutionUrl = sanitizeAssetRef(d.solutionUrl);
  }

  const aiObj = isPlainRecord(d.aiSolution) ? d.aiSolution : undefined;
  if (aiObj) {
    if (options.includeAiSolutions) {
      const rawAiSol = readOptionalString(aiObj.text);
      record.aiSolutionText =
        typeof rawAiSol === 'string'
          ? sanitizeMarkdownImages(rawAiSol, options.includeImageReferences).text
          : rawAiSol;
    }
    if (options.includeAiVerification) {
      record.aiIsDiscrepancy = typeof aiObj.isDiscrepancy === 'boolean' ? aiObj.isDiscrepancy : undefined;
      const rawNote = readOptionalString(aiObj.discrepancyNote);
      record.aiDiscrepancyNote =
        typeof rawNote === 'string'
          ? sanitizeMarkdownImages(rawNote, options.includeImageReferences).text
          : rawNote;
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
