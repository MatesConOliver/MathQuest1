import type {
  ExplanationDraftDoc,
  ExplanationDraftOrigin,
  ExplanationRequestDoc,
  GameLocation,
  QuestionDoc,
} from '@/types/game';
import {
  type LocationTagEntry,
  type ResolvedQuestionLocations,
  resolveBatchAiLocationDecision,
  resolveQuestionLocations,
} from '@/lib/gmDataIntegrity';

// ============================================================================
// CONSTANTS
// ============================================================================

export const GM_EMAIL = 'oliveru1996@gmail.com';
export const EXPLANATION_REQUESTS_COLLECTION = 'explanationRequests';
export const EXPLANATION_DRAFTS_COLLECTION = 'explanationDrafts';

export function isGmEmail(email?: string | null): boolean {
  return typeof email === 'string' && email.trim().toLowerCase() === GM_EMAIL;
}

// ============================================================================
// STUDENT-SIDE PUBLISHED EXPLANATION RESOLUTION
// ============================================================================

export type PublishedExplanationSource = 'gm' | 'ai' | 'url_only' | null;

export interface PublishedExplanation {
  hasExplanation: boolean;
  source: PublishedExplanationSource;
  text: string;
  solutionUrl: string | null;
}

/**
 * Strips any internal `### Verification` / `---VERIFICATION---` block from AI text
 * while keeping manual GM text completely untouched.
 */
export interface ParsedStreamingExplanation {
  displayText: string;
  verifiedIndex: number | null;
  isDiscrepancy: boolean;
  discrepancyNote: string;
  hasVerification: boolean;
}

export function parseStreamingContent(fullText: string): ParsedStreamingExplanation {
  if (!fullText) {
    return {
      displayText: '',
      verifiedIndex: null,
      isDiscrepancy: false,
      discrepancyNote: '',
      hasVerification: false,
    };
  }

  const markerMatch = fullText.match(/(?:###\s*Verification|##\s*Verification|---VERIFICATION---)/i);
  const markerIndex = markerMatch && markerMatch.index !== undefined ? markerMatch.index : -1;

  let displayText = fullText;
  let vBlock = '';

  if (markerIndex !== -1) {
    const candidateText = fullText.slice(0, markerIndex).trim();
    vBlock = fullText.slice(markerIndex);
    displayText = candidateText;
  }

  const optMatch = vBlock.match(/CORRECT_OPTION:\s*([A-D])/i);
  const discMatch = vBlock.match(/IS_DISCREPANCY:\s*(TRUE|FALSE)/i);
  const noteMatch = vBlock.match(/DISCREPANCY_NOTE:\s*([^\n\r]+)/i);

  const optionLetter = optMatch ? optMatch[1].toUpperCase() : null;
  const verifiedIndex = optionLetter ? optionLetter.charCodeAt(0) - 65 : null;
  const isDiscrepancy = discMatch ? discMatch[1].toUpperCase() === 'TRUE' : false;
  const note =
    noteMatch && noteMatch[1].trim().toLowerCase() !== 'none' ? noteMatch[1].trim() : '';

  return {
    displayText,
    verifiedIndex,
    isDiscrepancy,
    discrepancyNote: note,
    hasVerification: verifiedIndex !== null,
  };
}

/**
 * Resolves the published explanation for a question following F4 priority:
 * 1. Manual GM `solutionText` (when non-empty after trim)
 * 2. Published `aiSolution.text` (when non-empty after trim)
 * 3. `solutionUrl` resource (shown alone or alongside written text)
 */
export function resolvePublishedExplanation(
  question: Pick<QuestionDoc, 'solutionText' | 'aiSolution' | 'solutionUrl'> | null | undefined
): PublishedExplanation {
  if (!question) {
    return { hasExplanation: false, source: null, text: '', solutionUrl: null };
  }

  const cleanUrl =
    typeof question.solutionUrl === 'string' && question.solutionUrl.trim().length > 0
      ? question.solutionUrl.trim()
      : null;

  const cleanGmText =
    typeof question.solutionText === 'string' ? question.solutionText.trim() : '';
  if (cleanGmText.length > 0) {
    return {
      hasExplanation: true,
      source: 'gm',
      text: cleanGmText,
      solutionUrl: cleanUrl,
    };
  }

  const rawAiText =
    typeof question.aiSolution?.text === 'string' ? question.aiSolution.text.trim() : '';
  if (rawAiText.length > 0) {
    const cleanedAi = parseStreamingContent(rawAiText).displayText.trim();
    return {
      hasExplanation: true,
      source: 'ai',
      text: cleanedAi,
      solutionUrl: cleanUrl,
    };
  }

  if (cleanUrl) {
    return {
      hasExplanation: true,
      source: 'url_only',
      text: '',
      solutionUrl: cleanUrl,
    };
  }

  return { hasExplanation: false, source: null, text: '', solutionUrl: null };
}

export function hasPublishedExplanation(
  question: Pick<QuestionDoc, 'solutionText' | 'aiSolution' | 'solutionUrl'> | null | undefined
): boolean {
  return resolvePublishedExplanation(question).hasExplanation;
}

/**
 * Returns a plain-text preview for a question (supports structured & legacy fields).
 */
export function getQuestionPreviewText(q: QuestionDoc | null | undefined): string {
  if (!q) return '';
  if (Array.isArray(q.promptContent) && q.promptContent.length > 0) {
    return q.promptContent
      .map((b) => {
        if (b.type === 'latex') return `$${b.value}$`;
        if (b.type === 'image') return '[image]';
        return b.value;
      })
      .join(' ')
      .trim();
  }
  if (typeof q.promptText === 'string' && q.promptText.trim()) return q.promptText.trim();
  if (typeof q.promptLatex === 'string' && q.promptLatex.trim()) return `$${q.promptLatex.trim()}$`;
  if (typeof q.promptImageUrl === 'string' && q.promptImageUrl.trim()) return '[image]';
  return '';
}

// ============================================================================
// DETERMINISTIC REQUEST ID & STUDENT SUBMISSION
// ============================================================================

export function isValidQuestionIdForRequest(questionId: unknown): questionId is string {
  if (typeof questionId !== 'string') return false;
  const trimmed = questionId.trim();
  return trimmed.length > 0 && trimmed.length <= 200 && !trimmed.includes('/');
}

/**
 * Deterministic ID validated directly in `firestore.rules`:
 * `requestId == request.auth.uid + '__' + request.resource.data.questionId`
 */
export function buildExplanationRequestId(uid: string, questionId: string): string {
  const cleanUid = uid.trim();
  const cleanQuestionId = questionId.trim();
  if (!cleanUid) throw new Error('User ID is required.');
  if (!isValidQuestionIdForRequest(cleanQuestionId)) {
    throw new Error('Invalid question ID.');
  }
  return `${cleanUid}__${cleanQuestionId}`;
}

export type ExplanationRequestResult =
  | { status: 'created'; requestId: string }
  | { status: 'already_requested'; requestId: string }
  | { status: 'invalid_question' }
  | { status: 'unauthenticated' }
  | { status: 'error'; message: string };

export interface SubmitExplanationRequestDeps {
  uid: string | null | undefined;
  questionId: string | null | undefined;
  checkExists: (requestId: string) => Promise<boolean>;
  createDoc: (requestId: string, payload: ExplanationRequestDoc) => Promise<void>;
  serverTimestamp: () => unknown;
}

/**
 * Creates a single per-(user, question) explanation request without inflating counters
 * or reporting false success on errors.
 */
export async function submitExplanationRequest(
  deps: SubmitExplanationRequestDeps
): Promise<ExplanationRequestResult> {
  const uid = typeof deps.uid === 'string' ? deps.uid.trim() : '';
  if (!uid) {
    return { status: 'unauthenticated' };
  }
  if (!isValidQuestionIdForRequest(deps.questionId)) {
    return { status: 'invalid_question' };
  }

  const questionId = deps.questionId.trim();
  const requestId = buildExplanationRequestId(uid, questionId);

  try {
    const exists = await deps.checkExists(requestId);
    if (exists) {
      return { status: 'already_requested', requestId };
    }
  } catch {
    return { status: 'error', message: 'Could not send request. Try again.' };
  }

  try {
    await deps.createDoc(requestId, {
      questionId,
      ownerUid: uid,
      requestedAt: deps.serverTimestamp(),
    });
    return { status: 'created', requestId };
  } catch (err: unknown) {
    const code = (err as { code?: string })?.code ?? '';
    // Handle race conditions (e.g. double-click from another tab) safely by verifying existence.
    if (code === 'permission-denied' || code === 'already-exists') {
      try {
        const existsNow = await deps.checkExists(requestId);
        if (existsNow) {
          return { status: 'already_requested', requestId };
        }
      } catch {
        // Fall through to error return below.
      }
    }
    return { status: 'error', message: 'Could not send request. Try again.' };
  }
}

// ============================================================================
// QUESTION SNAPSHOT HASH (DETECTS EDITS AFTER DRAFT GENERATION)
// ============================================================================

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * Lightweight deterministic hash of question content & correct answer.
 * Avoids storing duplicate question bodies or heavy Base64 images in drafts.
 */
export function computeQuestionSnapshotHash(
  q: Pick<
    QuestionDoc,
    | 'promptContent'
    | 'promptType'
    | 'promptText'
    | 'promptLatex'
    | 'promptImageUrl'
    | 'imageUrl'
    | 'choicesContent'
    | 'choices'
    | 'correctIndex'
  >
): string {
  const promptPart = Array.isArray(q.promptContent)
    ? q.promptContent.map((b) => `${b.type}:${b.value}`).join('|')
    : `${q.promptType ?? ''}:${q.promptText ?? ''}:${q.promptLatex ?? ''}:${q.promptImageUrl ?? ''}:${q.imageUrl ?? ''}`;

  const choicesPart = Array.isArray(q.choicesContent)
    ? q.choicesContent
        .map((c) => (Array.isArray(c.content) ? c.content.map((b) => `${b.type}:${b.value}`).join('+') : ''))
        .join('||')
    : Array.isArray(q.choices)
      ? q.choices.join('||')
      : '';

  const payload = JSON.stringify({
    p: promptPart,
    c: choicesPart,
    ci: typeof q.correctIndex === 'number' ? q.correctIndex : 0,
  });

  return fnv1aHex(payload);
}

export function isDraftStaleForQuestion(
  draft: Pick<ExplanationDraftDoc, 'questionSnapshotHash'> | null | undefined,
  question: QuestionDoc | null | undefined
): boolean {
  if (!draft || !question) return false;
  if (!draft.questionSnapshotHash) return false;
  return draft.questionSnapshotHash !== computeQuestionSnapshotHash(question);
}

// ============================================================================
// GM QUEUE GROUPING, DEDUPLICATION & SORTING
// ============================================================================

export type ExplanationQueueStatus = 'pending' | 'draft_ready' | 'needs_review' | 'published';

export interface ExplanationQueueItem {
  questionId: string;
  requestCount: number;
  firstRequestedAtMs: number;
  question: QuestionDoc | null;
  missingQuestion: boolean;
  status: ExplanationQueueStatus;
  draft: ExplanationDraftDoc | null;
  locationInfo: ResolvedQuestionLocations;
  isDraftStale: boolean;
}

export interface GroupedExplanationQueue {
  /** Active queue items (excludes questions that already have a published explanation and deleted questions). */
  items: ExplanationQueueItem[];
  /** Count of unique questions that have requests AND already have a published explanation. */
  publishedCount: number;
  /** Deleted or non-existent question IDs referenced by requests (never sent to Gemini). */
  missingQuestionIds: string[];
  /** Total count of distinct missing questions. */
  missingQuestionCount: number;
}

export function timestampToMillis(ts: unknown): number {
  if (typeof ts === 'number' && Number.isFinite(ts)) return ts;
  if (ts instanceof Date) return ts.getTime();
  if (ts && typeof ts === 'object') {
    const maybe = ts as { toMillis?: () => number; seconds?: number; nanoseconds?: number };
    if (typeof maybe.toMillis === 'function') {
      const val = maybe.toMillis();
      if (Number.isFinite(val)) return val;
    }
    if (typeof maybe.seconds === 'number' && Number.isFinite(maybe.seconds)) {
      return maybe.seconds * 1000 + Math.floor((maybe.nanoseconds ?? 0) / 1e6);
    }
  }
  return 0;
}

const EMPTY_LOCATION_INFO: ResolvedQuestionLocations = {
  matchedLocations: [],
  matchedTags: [],
  sharedTagConflicts: [],
  isAmbiguous: false,
  isConflict: false,
  locationOrder: null,
  locationName: null,
  conflicts: [],
};

export function deriveExplanationQueueStatus(
  question: QuestionDoc | null,
  draft: ExplanationDraftDoc | null
): ExplanationQueueStatus {
  if (question && hasPublishedExplanation(question)) {
    return 'published';
  }
  if (draft && draft.text.trim().length > 0) {
    if (draft.isDiscrepancy) return 'needs_review';
    return 'draft_ready';
  }
  return 'pending';
}

export function groupExplanationRequests(params: {
  requests: Array<Partial<ExplanationRequestDoc> & { id?: string }>;
  questionsById: Map<string, QuestionDoc>;
  draftsByQuestionId: Map<string, ExplanationDraftDoc>;
  locationsOrIndex:
    | Array<Pick<GameLocation, 'id' | 'name' | 'order' | 'assignedTags'>>
    | Map<string, LocationTagEntry[]>;
}): GroupedExplanationQueue {
  const { requests, questionsById, draftsByQuestionId, locationsOrIndex } = params;

  const grouped = new Map<string, { owners: Set<string>; firstMs: number }>();

  for (const req of requests) {
    const questionId = typeof req.questionId === 'string' ? req.questionId.trim() : '';
    const ownerUid = typeof req.ownerUid === 'string' ? req.ownerUid.trim() : '';
    if (!questionId || !ownerUid) continue;

    const ms = timestampToMillis(req.requestedAt);
    const existing = grouped.get(questionId);
    if (!existing) {
      grouped.set(questionId, {
        owners: new Set([ownerUid]),
        firstMs: ms > 0 ? ms : Number.MAX_SAFE_INTEGER,
      });
    } else {
      existing.owners.add(ownerUid);
      if (ms > 0 && ms < existing.firstMs) {
        existing.firstMs = ms;
      }
    }
  }

  const items: ExplanationQueueItem[] = [];
  const missingQuestionIds: string[] = [];
  let publishedCount = 0;

  for (const [questionId, meta] of grouped.entries()) {
    const question = questionsById.get(questionId) ?? null;
    if (!question) {
      missingQuestionIds.push(questionId);
      continue;
    }

    const draft = draftsByQuestionId.get(questionId) ?? null;
    const status = deriveExplanationQueueStatus(question, draft);
    if (status === 'published') {
      publishedCount += 1;
      continue;
    }

    const locationInfo = resolveQuestionLocations(question.tags, locationsOrIndex);
    items.push({
      questionId,
      requestCount: meta.owners.size,
      firstRequestedAtMs: meta.firstMs === Number.MAX_SAFE_INTEGER ? 0 : meta.firstMs,
      question,
      missingQuestion: false,
      status,
      draft,
      locationInfo,
      isDraftStale: isDraftStaleForQuestion(draft, question),
    });
  }

  // Include private drafts that currently have 0 student requests (e.g. generated from QuestionsPanel)
  for (const [questionId, draft] of draftsByQuestionId.entries()) {
    if (grouped.has(questionId)) continue;
    const question = questionsById.get(questionId) ?? null;
    if (!question) {
      missingQuestionIds.push(questionId);
      continue;
    }
    const status = deriveExplanationQueueStatus(question, draft);
    if (status === 'published') continue;

    const locationInfo = resolveQuestionLocations(question.tags, locationsOrIndex);
    items.push({
      questionId,
      requestCount: 0,
      firstRequestedAtMs: timestampToMillis(draft.updatedAt ?? draft.generatedAt),
      question,
      missingQuestion: false,
      status,
      draft,
      locationInfo,
      isDraftStale: isDraftStaleForQuestion(draft, question),
    });
  }

  // Sort by distinct request count DESC, then oldest firstRequestedAtMs ASC, then questionId ASC.
  items.sort((a, b) => {
    if (b.requestCount !== a.requestCount) return b.requestCount - a.requestCount;
    const aTime = a.firstRequestedAtMs || Number.MAX_SAFE_INTEGER;
    const bTime = b.firstRequestedAtMs || Number.MAX_SAFE_INTEGER;
    if (aTime !== bTime) return aTime - bTime;
    return a.questionId.localeCompare(b.questionId);
  });

  missingQuestionIds.sort();

  return {
    items,
    publishedCount,
    missingQuestionIds,
    missingQuestionCount: missingQuestionIds.length,
  };
}

export function createEmptyLocationInfo(): ResolvedQuestionLocations {
  return EMPTY_LOCATION_INFO;
}

// ============================================================================
// DRAFT BUILDERS & SAFE PUBLISH PATCH BUILDER
// ============================================================================

export interface GeneratedAiExplanationResult {
  text: string;
  verifiedIndex: number;
  isDiscrepancy: boolean;
  discrepancyNote: string;
  model: string | null;
  locationOrder: number | null;
}

export function buildDraftFromAiResult(
  question: QuestionDoc,
  result: GeneratedAiExplanationResult,
  nowMs: number,
  updatedAtValue: unknown
): ExplanationDraftDoc {
  const questionId = (question.id || '').trim();
  return {
    questionId,
    text: result.text.trim(),
    verifiedCorrectIndex:
      typeof result.verifiedIndex === 'number' ? result.verifiedIndex : (question.correctIndex ?? 0),
    isDiscrepancy: Boolean(result.isDiscrepancy) || (typeof result.verifiedIndex === "number" && result.verifiedIndex !== question.correctIndex),
    discrepancyNote: (result.discrepancyNote || '').trim(),
    generatedAt: nowMs,
    updatedAt: updatedAtValue,
    model: result.model && result.model.trim() ? result.model.trim() : null,
    locationOrder:
      typeof result.locationOrder === 'number' && result.locationOrder > 0
        ? Math.round(result.locationOrder)
        : null,
    origin: 'ai',
    // Never auto-mark as reviewed after generation.
    reviewed: false,
    questionSnapshotHash: computeQuestionSnapshotHash(question),
  };
}

export function buildDraftFromManualEdit(params: {
  question: QuestionDoc;
  text: string;
  existingDraft: ExplanationDraftDoc | null;
  updatedAtValue: unknown;
  originOverride?: ExplanationDraftOrigin;
}): ExplanationDraftDoc {
  const { question, text, existingDraft, updatedAtValue, originOverride } = params;
  const questionId = (question.id || '').trim();
  const origin: ExplanationDraftOrigin =
    originOverride ?? (existingDraft?.origin === 'ai' ? 'ai' : 'manual');
  const trimmedText = text.trim();

  // Editing an AI draft keeps the original model metadata only if origin stays 'ai'.
  return {
    questionId,
    text: trimmedText,
    verifiedCorrectIndex: existingDraft?.verifiedCorrectIndex ?? null,
    isDiscrepancy: origin === 'ai' ? Boolean(existingDraft?.isDiscrepancy) : false,
    discrepancyNote: origin === 'ai' ? (existingDraft?.discrepancyNote ?? '') : '',
    generatedAt: existingDraft?.generatedAt ?? null,
    updatedAt: updatedAtValue,
    model: origin === 'ai' ? (existingDraft?.model ?? null) : null,
    locationOrder: existingDraft?.locationOrder ?? null,
    origin,
    // Editing always invalidates any previous review approval.
    reviewed: false,
    questionSnapshotHash: computeQuestionSnapshotHash(question),
  };
}

export type BuildPublishPatchResult =
  | {
      ok: true;
      patch: Record<string, unknown>;
    }
  | {
      ok: false;
      reason: 'empty_draft' | 'manual_solution_exists';
      message: string;
    };

/**
 * Builds the minimal Firestore update payload for publishing a draft onto `questions/{id}`.
 * - Never overwrites an existing manual `solutionText`.
 * - Never changes `correctIndex`, prompts, choices, tags, IDs, groups, order, or `solutionUrl`.
 * - Never leaks private discrepancy notes into student-facing question docs.
 */
export function buildPublishPatch(
  question: QuestionDoc,
  draft: ExplanationDraftDoc,
  updatedAtValue: unknown
): BuildPublishPatchResult {
  const cleanText = draft.text.trim();
  if (!cleanText) {
    return {
      ok: false,
      reason: 'empty_draft',
      message: 'Draft explanation text is empty.',
    };
  }

  const hasExistingManual =
    typeof question.solutionText === 'string' && question.solutionText.trim().length > 0;
  if (hasExistingManual) {
    return {
      ok: false,
      reason: 'manual_solution_exists',
      message: 'A manual GM explanation already exists for this question and will not be overwritten.',
    };
  }

  if (draft.origin === 'manual') {
    return {
      ok: true,
      patch: {
        solutionText: cleanText,
        updatedAt: updatedAtValue,
      },
    };
  }

  const aiSolutionPayload: Record<string, unknown> = {
    text: cleanText,
    locationOrder: draft.locationOrder ?? null,
    isDiscrepancy: false,
  };
  if (typeof draft.generatedAt === 'number' && Number.isFinite(draft.generatedAt)) {
    aiSolutionPayload.generatedAt = draft.generatedAt;
  }
  if (typeof draft.model === 'string' && draft.model.trim().length > 0) {
    aiSolutionPayload.model = draft.model.trim();
  }

  return {
    ok: true,
    patch: {
      aiSolution: aiSolutionPayload,
      updatedAt: updatedAtValue,
    },
  };
}

/**
 * Filters selected drafts eligible for bulk "Publish Reviewed".
 * Discrepancies and unreviewed drafts are strictly excluded.
 */
export function getPublishableReviewedDrafts(
  drafts: ExplanationDraftDoc[],
  questionsById: Map<string, QuestionDoc>
): ExplanationDraftDoc[] {
  return drafts.filter((d) => {
    if (!d.reviewed) return false;
    if (d.isDiscrepancy) return false;
    if (!d.text.trim()) return false;
    const q = questionsById.get(d.questionId);
    if (!q) return false;
    if (hasPublishedExplanation(q) || isDraftStaleForQuestion(d, q)) return false;
    return true;
  });
}

// ============================================================================
// SHARED GM GEMINI CLIENT (AUTHENTICATED VIA FIREBASE ID TOKEN)
// ============================================================================

export class ExplanationGenerationError extends Error {
  status?: number;
  isFatalBatchError: boolean;

  constructor(message: string, options?: { status?: number; isFatalBatchError?: boolean }) {
    super(message);
    this.name = 'ExplanationGenerationError';
    this.status = options?.status;
    this.isFatalBatchError = Boolean(options?.isFatalBatchError);
  }
}

export function isFatalBatchGenerationError(err: unknown): boolean {
  if (err instanceof ExplanationGenerationError && err.isFatalBatchError) return true;
  const status = (err as { status?: number })?.status;
  if (status === 401 || status === 402 || status === 403 || status === 429) return true;
  const msg = String((err as { message?: string })?.message || err || '').toLowerCase();
  return (
    msg.includes('authentication configuration is missing') ||
    msg.includes('quota exhausted') ||
    msg.includes('billing') ||
    msg.includes('api key is missing') ||
    msg.includes('api key error') ||
    msg.includes('invalid or denied permission') ||
    msg.includes('gm permissions required') ||
    msg.includes('authentication required') ||
    msg.includes('resource_exhausted')
  );
}

export interface GenerateAiSolutionParams {
  question: QuestionDoc;
  locationOrder: number | null;
  getIdToken: () => Promise<string>;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  endpoint?: string;
}

/**
 * Shared GM client for calling `POST /api/questions/solve` with a Firebase ID token.
 * - Never sends client-supplied Gemini API keys.
 * - Rejects incomplete SSE streams that end without a `done` event or contain an error.
 * - Captures the exact model name returned by the server (or `null` if unknown).
 */
export async function generateAiSolutionForQuestion(
  params: GenerateAiSolutionParams
): Promise<GeneratedAiExplanationResult> {
  const {
    question,
    locationOrder,
    getIdToken,
    signal,
    fetchImpl = fetch,
    endpoint = '/api/questions/solve',
  } = params;

  const token = await getIdToken();
  if (!token) {
    throw new ExplanationGenerationError('Authentication required.', {
      status: 401,
      isFatalBatchError: true,
    });
  }

  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      questionId: question.id,
      questionData: question,
      forceRefresh: true,
      locationOrder,
    }),
    signal,
  });

  const contentType = res.headers.get('content-type') || '';
  if (!res.ok) {
    const errorJson = await res.json().catch(() => ({} as { error?: string }));
    const message = errorJson.error || `HTTP ${res.status}`;
    throw new ExplanationGenerationError(message, {
      status: res.status,
      isFatalBatchError:
        res.status === 401 ||
        res.status === 402 ||
        res.status === 403 ||
        Boolean((errorJson as { isBillingError?: boolean }).isBillingError) ||
        Boolean((errorJson as { needsApiKey?: boolean }).needsApiKey) ||
        isFatalBatchGenerationError({ status: res.status, message }),
    });
  }

  if (contentType.includes('application/json')) {
    const data = (await res.json()) as {
      solutionText?: string;
      verifiedCorrectIndex?: number;
      isDiscrepancy?: boolean;
      discrepancyNote?: string;
      model?: string | null;
      locationOrder?: number | null;
    };
    const text = (data.solutionText || '').trim();
    if (!text) {
      throw new ExplanationGenerationError('Server returned an empty explanation.');
    }
    return {
      text,
      verifiedIndex: data.verifiedCorrectIndex ?? (question.correctIndex ?? 0),
      isDiscrepancy: Boolean(data.isDiscrepancy),
      discrepancyNote: data.discrepancyNote || '',
      model: typeof data.model === 'string' && data.model.trim() ? data.model.trim() : null,
      locationOrder:
        typeof data.locationOrder === 'number' && data.locationOrder > 0
          ? Math.round(data.locationOrder)
          : locationOrder,
    };
  }

  const reader = res.body?.getReader();
  if (!reader) {
    throw new ExplanationGenerationError('No response body stream received.');
  }

  const decoder = new TextDecoder();
  let rawAccumulated = '';
  let streamBuffer = '';
  let streamError = '';
  let streamErrorFatal = false;
  let receivedDone = false;
  let modelFromDone: string | null = null;
  let locationOrderFromDone: number | null = locationOrder;

  const processEventBlock = (block: string) => {
    const lines = block.split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data: ')) continue;
      const jsonStr = trimmed.slice(6);
      try {
        const data = JSON.parse(jsonStr) as {
          type?: string;
          text?: string;
          error?: string;
          model?: string | null;
          locationOrder?: number | null;
          isBillingError?: boolean;
          needsApiKey?: boolean;
        };
        if (data.type === 'chunk' && typeof data.text === 'string') {
          rawAccumulated += data.text;
        } else if (data.type === 'done') {
          receivedDone = true;
          if (typeof data.model === 'string' && data.model.trim()) {
            modelFromDone = data.model.trim();
          }
          if (typeof data.locationOrder === 'number' && data.locationOrder > 0) {
            locationOrderFromDone = Math.round(data.locationOrder);
          }
        } else if (data.type === 'error') {
          streamError = data.error || 'Streaming error';
          if (data.isBillingError || data.needsApiKey) {
            streamErrorFatal = true;
          }
        }
      } catch {
        // Ignore malformed SSE event line.
      }
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    streamBuffer += decoder.decode(value, { stream: true });
    const parts = streamBuffer.split('\n\n');
    streamBuffer = parts.pop() || '';
    for (const part of parts) {
      processEventBlock(part);
    }
  }

  if (streamBuffer.trim()) {
    processEventBlock(streamBuffer);
  }

  if (streamError) {
    throw new ExplanationGenerationError(streamError, {
      isFatalBatchError: streamErrorFatal || isFatalBatchGenerationError({ message: streamError }),
    });
  }

  if (!receivedDone) {
    throw new ExplanationGenerationError(
      'Stream ended unexpectedly before completion. No draft was saved.'
    );
  }

  const parsed = parseStreamingContent(rawAccumulated);
  const cleanSolutionText = parsed.displayText.trim();
  if (!cleanSolutionText) {
    throw new ExplanationGenerationError('AI returned an empty explanation.');
  }

  return {
    text: cleanSolutionText,
    verifiedIndex: parsed.verifiedIndex ?? (question.correctIndex ?? 0),
    isDiscrepancy: parsed.isDiscrepancy || (parsed.verifiedIndex !== null && parsed.verifiedIndex !== question.correctIndex),
    discrepancyNote: parsed.discrepancyNote || '',
    model: modelFromDone,
    locationOrder: locationOrderFromDone,
  };
}

// ============================================================================
// SHARED SEQUENTIAL BATCH RUNNER (SAVES PRIVATE DRAFTS ONLY)
// ============================================================================

export interface ExplanationBatchProgress {
  total: number;
  processed: number;
  generated: number;
  skipped: number;
  alreadyHasDraft: number;
  alreadyPublished: number;
  ambiguousSkipped: number;
  discrepancies: number;
  errors: number;
  currentTitle: string;
  currentStatus: string;
  isComplete: boolean;
  stoppedReason: 'completed' | 'cancelled' | 'fatal_error' | null;
  failedQuestionIds: string[];
  completedQuestionIds: string[];
  fatalErrorMessage: string | null;
}

export interface RunExplanationBatchParams {
  targets: QuestionDoc[];
  existingDraftQuestionIds: Set<string>;
  locationsOrIndex:
    | Array<Pick<GameLocation, 'id' | 'name' | 'order' | 'assignedTags'>>
    | Map<string, LocationTagEntry[]>;
  autoDetect: boolean;
  fallbackLocationOrder: number | null;
  signal: AbortSignal;
  generate: (question: QuestionDoc, locOrder: number | null, signal: AbortSignal) => Promise<GeneratedAiExplanationResult>;
  saveDraft: (question: QuestionDoc, result: GeneratedAiExplanationResult) => Promise<void>;
  onProgress?: (stats: ExplanationBatchProgress) => void;
  paceMs?: number;
  retryDelayMs?: number;
  maxAttempts?: number;
}

export async function runExplanationBatch(
  params: RunExplanationBatchParams
): Promise<ExplanationBatchProgress> {
  const {
    targets,
    existingDraftQuestionIds,
    locationsOrIndex,
    autoDetect,
    fallbackLocationOrder,
    signal,
    generate,
    saveDraft,
    onProgress,
    paceMs = 3500,
    retryDelayMs = 2500,
    maxAttempts = 2,
  } = params;

  const stats: ExplanationBatchProgress = {
    total: targets.length,
    processed: 0,
    generated: 0,
    skipped: 0,
    alreadyHasDraft: 0,
    alreadyPublished: 0,
    ambiguousSkipped: 0,
    discrepancies: 0,
    errors: 0,
    currentTitle: '',
    currentStatus: 'Starting batch queue...',
    isComplete: false,
    stoppedReason: null,
    failedQuestionIds: [],
    completedQuestionIds: [],
    fatalErrorMessage: null,
  };

  const emit = () => {
    onProgress?.({
      ...stats,
      failedQuestionIds: [...stats.failedQuestionIds],
      completedQuestionIds: [...stats.completedQuestionIds],
    });
  };

  const sleep = async (ms: number) => {
    if (ms <= 0 || signal.aborted) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
  };

  emit();

  for (let i = 0; i < targets.length; i++) {
    if (signal.aborted) {
      stats.stoppedReason = 'cancelled';
      break;
    }

    const q = targets[i];
    const qId = (q.id || '').trim();
    const qTitle = q.title || getQuestionPreviewText(q).slice(0, 60) || `Question ${i + 1}`;
    stats.currentTitle = qTitle;

    if (!qId) {
      stats.processed = i + 1;
      stats.skipped += 1;
      stats.currentStatus = `Skipped ${i + 1} of ${targets.length}: missing question ID.`;
      emit();
      continue;
    }

    if (hasPublishedExplanation(q)) {
      stats.processed = i + 1;
      stats.skipped += 1;
      stats.alreadyPublished += 1;
      stats.currentStatus = `Skipped: already has published explanation.`;
      emit();
      continue;
    }

    if (existingDraftQuestionIds.has(qId)) {
      stats.processed = i + 1;
      stats.skipped += 1;
      stats.alreadyHasDraft += 1;
      stats.currentStatus = `Skipped: private draft already exists.`;
      emit();
      continue;
    }

    const locDecision = resolveBatchAiLocationDecision({
      tags: q.tags,
      locationsOrIndex,
      autoDetect,
      fallbackLocationOrder,
    });

    if (locDecision.action === 'skip') {
      stats.processed = i + 1;
      stats.skipped += 1;
      stats.ambiguousSkipped += 1;
      stats.currentStatus = locDecision.note;
      emit();
      continue;
    }

    stats.currentStatus = `Generating ${i + 1} of ${targets.length}... [${locDecision.note}]`;
    emit();

    let result: GeneratedAiExplanationResult | null = null;
    let lastErr: unknown = null;
    let fatalStop = false;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        result = await generate(q, locDecision.locationOrder, signal);
        break;
      } catch (err) {
        lastErr = err;
        if (signal.aborted) break;
        if (isFatalBatchGenerationError(err)) {
          fatalStop = true;
          break;
        }
        if (attempt < maxAttempts) {
          stats.currentStatus = `Temporary error on ${i + 1} of ${targets.length}. Retrying...`;
          emit();
          await sleep(retryDelayMs);
        }
      }
    }

    if (signal.aborted) {
      stats.stoppedReason = 'cancelled';
      break;
    }

    if (fatalStop) {
      stats.errors += 1;
      stats.failedQuestionIds.push(qId);
      const errMsg = (lastErr as { message?: string })?.message || 'Fatal configuration or quota error.';
      stats.fatalErrorMessage = errMsg;
      stats.stoppedReason = 'fatal_error';
      stats.currentStatus = `Stopped: ${errMsg}`;
      emit();
      break;
    }

    stats.processed = i + 1;

    if (!result) {
      stats.errors += 1;
      stats.failedQuestionIds.push(qId);
      const errMsg = (lastErr as { message?: string })?.message || 'Generation failed.';
      stats.currentStatus = `Error on ${i + 1} of ${targets.length}: ${errMsg}`;
      emit();
      if (i < targets.length - 1 && !signal.aborted) {
        await sleep(paceMs);
      }
      continue;
    }

    try {
      await saveDraft(q, result);
      stats.generated += 1;
      stats.completedQuestionIds.push(qId);
      if (result.isDiscrepancy) {
        stats.discrepancies += 1;
      }
      stats.currentStatus = `Saved private draft (${stats.generated} generated).`;
      emit();
    } catch (saveErr) {
      stats.errors += 1;
      stats.failedQuestionIds.push(qId);
      const errMsg = (saveErr as { message?: string })?.message || 'Failed to save draft.';
      stats.currentStatus = `Error saving draft for ${qTitle}: ${errMsg}`;
      emit();
    }

    if (i < targets.length - 1 && !signal.aborted) {
      await sleep(paceMs);
    }
  }

  stats.isComplete = true;
  if (!stats.stoppedReason) {
    stats.stoppedReason = signal.aborted ? 'cancelled' : 'completed';
  }
  if (stats.stoppedReason === 'cancelled') {
    stats.currentStatus = `Cancelled. ${stats.generated} draft${stats.generated === 1 ? '' : 's'} saved.`;
  } else if (stats.stoppedReason === 'completed') {
    stats.currentStatus = `Batch complete. ${stats.generated} draft${stats.generated === 1 ? '' : 's'} generated.`;
  }

  emit();
  return {
    ...stats,
    failedQuestionIds: [...stats.failedQuestionIds],
    completedQuestionIds: [...stats.completedQuestionIds],
  };
}
