"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
} from "firebase/firestore";
import { publishExplanation, saveNewBatchDraft } from "@/lib/explanationPublishing";
import { auth, db } from "@/lib/firebase";
import { QuestionPrompt } from "@/components/QuestionPrompt";
import { ChoiceLabel } from "@/components/ChoiceLabel";
import { MathMarkdown } from "@/components/MathMarkdown";
import { IB_MATH_AA_HL_SYLLABUS } from "@/lib/syllabus";
import {
  buildLocationTagIndex,
  type CurriculumScopeMode,
  resolveEffectiveSingleAiScope,
} from "@/lib/gmDataIntegrity";
import {
  buildDraftFromAiResult,
  buildDraftFromManualEdit,
  buildPublishPatch,
  EXPLANATION_DRAFTS_COLLECTION,
  EXPLANATION_REQUESTS_COLLECTION,
  type ExplanationBatchProgress,
  type ExplanationQueueItem,
  type ExplanationQueueStatus,
  generateAiSolutionForQuestion,
  getPublishableReviewedDrafts,
  getQuestionPreviewText,
  groupExplanationRequests,
  runExplanationBatch,
} from "@/lib/explanations";
import type {
  ContentBlock,
  ExplanationDraftDoc,
  ExplanationRequestDoc,
  GameLocation,
  QuestionDoc,
} from "@/types/game";

interface ExplanationsPanelProps {
  onSwitchToQuestions?: (questionId?: string) => void;
}

const OPTION_LETTERS = ["A", "B", "C", "D"];

function formatShortDate(ms: number): string {
  if (!ms || !Number.isFinite(ms)) return "—";
  try {
    return new Date(ms).toLocaleDateString(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric",
    });
  } catch {
    return "—";
  }
}

function getChoiceBlocks(q: QuestionDoc): Array<{ label: string; text: string; blocks?: ContentBlock[] }> {
  if (Array.isArray(q.choicesContent) && q.choicesContent.length > 0) {
    return q.choicesContent.map((choice, idx) => {
      const blocks = Array.isArray(choice.content) ? choice.content : [];
      const text = blocks
        .map((b) => {
          if (b.type === "latex") return `$${b.value}$`;
          if (b.type === "image") return `[image: ${b.value}]`;
          return b.value;
        })
        .join(" ")
        .trim();
      return {
        label: OPTION_LETTERS[idx] ?? String(idx + 1),
        text,
        blocks,
      };
    });
  }
  if (Array.isArray(q.choices) && q.choices.length > 0) {
    return q.choices.map((c, idx) => ({
      label: OPTION_LETTERS[idx] ?? String(idx + 1),
      text: String(c ?? ""),
    }));
  }
  return [];
}

function renderStatusBadge(status: ExplanationQueueStatus, draft: ExplanationDraftDoc | null) {
  if (status === "needs_review") {
    return (
      <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-bold bg-red-100 text-red-800 dark:bg-red-950/60 dark:text-red-300 border border-red-300 dark:border-red-800">
        Needs Review
      </span>
    );
  }
  if (status === "draft_ready") {
    return draft?.reviewed ? (
      <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-bold bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300 border border-emerald-300 dark:border-emerald-800">
        Reviewed
      </span>
    ) : (
      <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-bold bg-indigo-100 text-indigo-800 dark:bg-indigo-950/60 dark:text-indigo-300 border border-indigo-300 dark:border-indigo-800">
        Draft Ready
      </span>
    );
  }
  if (status === "published") {
    return (
      <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-bold bg-gray-200 text-gray-700 dark:bg-gray-700 dark:text-gray-200">
        Published
      </span>
    );
  }
  return (
    <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-bold bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300 border border-amber-300 dark:border-amber-800">
      Pending
    </span>
  );
}

export function ExplanationsPanel({ onSwitchToQuestions }: ExplanationsPanelProps) {
  const [requests, setRequests] = useState<Array<Partial<ExplanationRequestDoc> & { id: string }>>([]);
  const [draftsById, setDraftsById] = useState<Map<string, ExplanationDraftDoc>>(new Map());
  const [questionsById, setQuestionsById] = useState<Map<string, QuestionDoc>>(new Map());
  const [locations, setLocations] = useState<GameLocation[]>([]);

  const [isLoading, setIsLoading] = useState(true);
  const [statusMessage, setStatusMessage] = useState<{ kind: "info" | "success" | "error"; text: string } | null>(null);

  // Filters & selection
  const [searchText, setSearchText] = useState("");
  const [statusFilter, setStatusFilter] = useState<"all" | "pending" | "draft_ready" | "needs_review" | "reviewed">("all");
  const [locationFilter, setLocationFilter] = useState<string>("all");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  // Batch generation config
  const [batchAutoDetect, setBatchAutoDetect] = useState(true);
  const [batchFallbackLocOrder, setBatchFallbackLocOrder] = useState<number | null>(null);
  const [isBatchModalOpen, setIsBatchModalOpen] = useState(false);
  const [batchRunning, setBatchRunning] = useState(false);
  const [batchProgress, setBatchProgress] = useState<ExplanationBatchProgress | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  // Bulk publishing state
  const [isBulkPublishing, setIsBulkPublishing] = useState(false);

  // Review/editor modal state
  const [activeQuestionId, setActiveQuestionId] = useState<string | null>(null);
  const [editorText, setEditorText] = useState("");
  const [editorScopeMode, setEditorScopeMode] = useState<CurriculumScopeMode>("auto");
  const [editorManualLocOrder, setEditorManualLocOrder] = useState<number | null>(null);
  const [isModalGenerating, setIsModalGenerating] = useState(false);
  const [isModalSaving, setIsModalSaving] = useState(false);
  const [isModalPublishing, setIsModalPublishing] = useState(false);
  const [isModalDiscarding, setIsModalDiscarding] = useState(false);
  const [modalMessage, setModalMessage] = useState<{ kind: "info" | "success" | "error"; text: string } | null>(null);

  const loadData = useCallback(async () => {
    setIsLoading(true);
    setStatusMessage(null);
    try {
      const [reqSnap, draftSnap, qSnap, locSnap] = await Promise.all([
        getDocs(collection(db, EXPLANATION_REQUESTS_COLLECTION)),
        getDocs(collection(db, EXPLANATION_DRAFTS_COLLECTION)),
        getDocs(collection(db, "questions")),
        getDocs(query(collection(db, "locations"), orderBy("order"))),
      ]);

      const nextRequests = reqSnap.docs.map((d) => ({
        id: d.id,
        ...(d.data() as Partial<ExplanationRequestDoc>),
      }));

      const nextDrafts = new Map<string, ExplanationDraftDoc>();
      for (const d of draftSnap.docs) {
        const data = d.data() as ExplanationDraftDoc;
        nextDrafts.set(d.id, { ...data, questionId: data.questionId || d.id });
      }

      const nextQuestions = new Map<string, QuestionDoc>();
      for (const d of qSnap.docs) {
        nextQuestions.set(d.id, { ...(d.data() as QuestionDoc), id: d.id });
      }

      const nextLocations = locSnap.docs.map((d) => ({
        id: d.id,
        ...(d.data() as Omit<GameLocation, "id">),
      }));

      setRequests(nextRequests);
      setDraftsById(nextDrafts);
      setQuestionsById(nextQuestions);
      setLocations(nextLocations);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Could not load explanation queue.";
      setStatusMessage({ kind: "error", text: `Error loading data: ${message}` });
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    loadData();
    return () => {
      abortControllerRef.current?.abort();
    };
  }, [loadData]);

  const tagToLocationsMap = useMemo(() => buildLocationTagIndex(locations), [locations]);

  const groupedQueue = useMemo(
    () =>
      groupExplanationRequests({
        requests,
        questionsById,
        draftsByQuestionId: draftsById,
        locationsOrIndex: tagToLocationsMap,
      }),
    [requests, questionsById, draftsById, tagToLocationsMap]
  );

  const filteredItems = useMemo(() => {
    const term = searchText.trim().toLowerCase();
    return groupedQueue.items.filter((item) => {
      if (statusFilter === "reviewed") {
        if (!item.draft?.reviewed || item.draft.isDiscrepancy || item.isDraftStale) return false;
      } else if (statusFilter !== "all" && item.status !== statusFilter) {
        return false;
      }

      if (locationFilter === "unassigned") {
        if (item.locationInfo.matchedLocations.length > 0) return false;
      } else if (locationFilter === "ambiguous") {
        if (!item.locationInfo.isAmbiguous) return false;
      } else if (locationFilter !== "all") {
        const orderNum = Number(locationFilter);
        if (item.locationInfo.locationOrder !== orderNum) return false;
      }

      if (term) {
        const q = item.question;
        const haystack = [
          item.questionId,
          q?.title || "",
          getQuestionPreviewText(q),
          ...(Array.isArray(q?.tags) ? q.tags : []),
          item.locationInfo.locationName || "",
        ]
          .join(" ")
          .toLowerCase();
        if (!haystack.includes(term)) return false;
      }

      return true;
    });
  }, [groupedQueue.items, searchText, statusFilter, locationFilter]);

  const visibleSelection = filteredItems.filter(item => selectedIds.has(item.questionId));
  const readyDrafts = useMemo(() =>
    getPublishableReviewedDrafts(Array.from(draftsById.values()), questionsById),
    [draftsById, questionsById]);
  const reviewedPublishableDrafts = readyDrafts.filter(d =>
    visibleSelection.some(item => item.questionId === d.questionId));

  const activeItem: ExplanationQueueItem | null = useMemo(() => {
    if (!activeQuestionId) return null;
    const found = groupedQueue.items.find((i) => i.questionId === activeQuestionId);
    if (found) return found;
    const question = questionsById.get(activeQuestionId) ?? null;
    if (!question) return null;
    const draft = draftsById.get(activeQuestionId) ?? null;
    return {
      questionId: activeQuestionId,
      requestCount: 0,
      firstRequestedAtMs: 0,
      question,
      missingQuestion: false,
      status: draft?.isDiscrepancy ? "needs_review" : draft ? "draft_ready" : "pending",
      draft,
      locationInfo: {
        matchedLocations: [],
        matchedTags: [],
        sharedTagConflicts: [],
        isAmbiguous: false,
        isConflict: false,
        locationOrder: null,
        locationName: null,
        conflicts: [],
      },
      isDraftStale: false,
    };
  }, [activeQuestionId, groupedQueue.items, questionsById, draftsById]);

  const getGmIdToken = useCallback(async () => {
    const user = auth.currentUser;
    if (!user) throw new Error("You must be signed in as GM.");
    return user.getIdToken();
  }, []);

  const openEditorModal = (item: ExplanationQueueItem) => {
    setActiveQuestionId(item.questionId);
    setEditorText(item.draft?.text || "");
    setEditorScopeMode("auto");
    setEditorManualLocOrder(null);
    setModalMessage(null);
  };

  const closeEditorModal = () => {
    if (isModalGenerating || isModalSaving || isModalPublishing || isModalDiscarding) return false;
    if (editorText.trim() !== (activeItem?.draft?.text ?? "").trim() && !confirm("Discard unsaved edits?")) return false;
    setActiveQuestionId(null);
    setEditorText("");
    setModalMessage(null);
    return true;
  };

  const toggleSelect = (questionId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(questionId)) next.delete(questionId);
      else next.add(questionId);
      return next;
    });
  };

  const selectAllFiltered = () => {
    setSelectedIds(new Set(filteredItems.map((i) => i.questionId)));
  };

  const clearSelection = () => {
    setSelectedIds(new Set());
  };

  const toggleReviewedFlag = async (draft: ExplanationDraftDoc) => {
    if (draft.isDiscrepancy || !draft.text.trim()) return;
    const nextReviewed = !draft.reviewed;
    try {
      await updateDoc(doc(db, EXPLANATION_DRAFTS_COLLECTION, draft.questionId), {
        reviewed: nextReviewed,
        updatedAt: serverTimestamp(),
      });
      setDraftsById((prev) => {
        const next = new Map(prev);
        next.set(draft.questionId, { ...draft, reviewed: nextReviewed, updatedAt: Date.now() });
        return next;
      });
      if (activeQuestionId === draft.questionId) {
        setModalMessage({
          kind: "success",
          text: nextReviewed ? "Draft marked as reviewed." : "Draft review mark removed.",
        });
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Could not update review status.";
      setStatusMessage({ kind: "error", text: message });
    }
  };

  const handleSaveDraft = async () => {
    if (!activeItem?.question) return;
    const trimmed = editorText.trim();
    if (!trimmed) {
      setModalMessage({ kind: "error", text: "Enter explanation text before saving a draft." });
      return;
    }

    setIsModalSaving(true);
    setModalMessage(null);
    try {
      const existingDraft = activeItem.draft;
      const draftDoc = buildDraftFromManualEdit({
        question: activeItem.question,
        text: trimmed,
        existingDraft,
        updatedAtValue: serverTimestamp(),
      });
      await setDoc(doc(db, EXPLANATION_DRAFTS_COLLECTION, activeItem.questionId), draftDoc);

      setDraftsById((prev) => {
        const next = new Map(prev);
        next.set(activeItem.questionId, { ...draftDoc, updatedAt: Date.now() });
        return next;
      });
      setModalMessage({ kind: "success", text: "Private draft saved (review reset to pending)." });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Could not save draft.";
      setModalMessage({ kind: "error", text: message });
    } finally {
      setIsModalSaving(false);
    }
  };

  const handleGenerateSingleDraft = async () => {
    if (!activeItem?.question) return;
    const q = activeItem.question;
    const scope = resolveEffectiveSingleAiScope({
      tags: q.tags,
      locationsOrIndex: tagToLocationsMap,
      scopeMode: editorScopeMode,
      manualLocationOrder: editorManualLocOrder,
    });
    if (!scope.ok) {
      setModalMessage({ kind: "error", text: scope.message || "Select a Curriculum Scope first." });
      return;
    }

    if (activeItem.draft && !confirm("Replace this private draft and any unsaved edits?")) return;
    setIsModalGenerating(true);
    setModalMessage({ kind: "info", text: "Generating private draft..." });
    try {
      const result = await generateAiSolutionForQuestion({
        question: q,
        locationOrder: scope.locationOrder,
        getIdToken: getGmIdToken,
      });

      const draftDoc = buildDraftFromAiResult(q, result, Date.now(), serverTimestamp());
      await setDoc(doc(db, EXPLANATION_DRAFTS_COLLECTION, activeItem.questionId), draftDoc);

      setDraftsById((prev) => {
        const next = new Map(prev);
        next.set(activeItem.questionId, { ...draftDoc, updatedAt: Date.now() });
        return next;
      });
      setEditorText(result.text);
      setModalMessage({
        kind: result.isDiscrepancy ? "info" : "success",
        text: result.isDiscrepancy
          ? "Draft saved privately. Discrepancy detected — review before publishing."
          : "Private draft generated and saved.",
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Could not generate explanation.";
      setModalMessage({ kind: "error", text: message });
    } finally {
      setIsModalGenerating(false);
    }
  };

  const handleDiscardDraft = async () => {
    if (!activeItem?.draft) return;
    setIsModalDiscarding(true);
    setModalMessage(null);
    try {
      await deleteDoc(doc(db, EXPLANATION_DRAFTS_COLLECTION, activeItem.questionId));
      setDraftsById((prev) => {
        const next = new Map(prev);
        next.delete(activeItem.questionId);
        return next;
      });
      setEditorText("");
      setModalMessage({ kind: "success", text: "Private draft discarded." });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Could not discard draft.";
      setModalMessage({ kind: "error", text: message });
    } finally {
      setIsModalDiscarding(false);
    }
  };

  const handlePublishSingleDraft = async () => {
    if (!activeItem?.question) return;
    const trimmed = editorText.trim();
    if (!trimmed) {
      setModalMessage({ kind: "error", text: "Explanation text cannot be empty." });
      return;
    }

    const effectiveDraft: ExplanationDraftDoc = activeItem.draft
      ? { ...activeItem.draft, text: trimmed }
      : buildDraftFromManualEdit({
          question: activeItem.question,
          text: trimmed,
          existingDraft: null,
          updatedAtValue: Date.now(),
          originOverride: "manual",
        });

    const patchResult = buildPublishPatch(activeItem.question, effectiveDraft, serverTimestamp());
    if (!patchResult.ok) {
      setModalMessage({ kind: "error", text: patchResult.message });
      return;
    }

    if (effectiveDraft.isDiscrepancy && !confirm("The proposed answer differs from the answer key. Have you checked the explanation and want to publish it?")) return;
    setIsModalPublishing(true);
    setModalMessage(null);
    try {
      await publishExplanation(db, effectiveDraft, activeItem.draft);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Could not publish explanation.";
      setModalMessage({
        kind: "error",
        text: `${message} Your private draft was kept intact.`,
      });
      setIsModalPublishing(false);
      return;
    }

    const localPatch = { ...patchResult.patch, updatedAt: Date.now() };
    setQuestionsById((prev) => {
      const next = new Map(prev);
      const existingQ = next.get(activeItem.questionId);
      if (existingQ) {
        next.set(activeItem.questionId, { ...existingQ, ...localPatch } as QuestionDoc);
      }
      return next;
    });

    setDraftsById(prev => {
      const next = new Map(prev);
      next.delete(activeItem.questionId);
      return next;
    });

    setStatusMessage({
      kind: "success",
      text: `Published explanation for "${activeItem.question.title || activeItem.questionId}".`,
    });
    setActiveQuestionId(null);
    setEditorText("");
    setIsModalPublishing(false);
  };

  const handleBulkPublishReviewed = async () => {
    if (reviewedPublishableDrafts.length === 0 || isBulkPublishing) return;
    if (!confirm(`Publish ${reviewedPublishableDrafts.length} selected, reviewed explanations to students?`)) return;
    setIsBulkPublishing(true);
    setStatusMessage(null);

    let published = 0;
    let failed = 0;
    let keptDueToError = 0;

    const nextQuestions = new Map(questionsById);
    const nextDrafts = new Map(draftsById);

    for (const draft of reviewedPublishableDrafts) {
      const question = nextQuestions.get(draft.questionId);
      if (!question) continue;
      const patchResult = buildPublishPatch(question, draft, serverTimestamp());
      if (!patchResult.ok) {
        failed += 1;
        keptDueToError += 1;
        continue;
      }

      try {
        await publishExplanation(db, draft, draft, true);
        nextQuestions.set(draft.questionId, {
          ...question,
          ...patchResult.patch,
          updatedAt: Date.now(),
        } as QuestionDoc);

        nextDrafts.delete(draft.questionId);
        published += 1;
      } catch {
        failed += 1;
        keptDueToError += 1;
      }
    }

    setQuestionsById(nextQuestions);
    setDraftsById(nextDrafts);
    setIsBulkPublishing(false);

    setStatusMessage({
      kind: failed > 0 ? "error" : "success",
      text:
        failed > 0
          ? `Published ${published} explanation${published === 1 ? "" : "s"}. ${failed} failed (${keptDueToError} draft${keptDueToError === 1 ? "" : "s"} kept).`
          : `Published ${published} reviewed explanation${published === 1 ? "" : "s"}.`,
    });
  };

  const startBatchForTargets = (targetIds: string[]) => {
    const targets = targetIds
      .map((id) => questionsById.get(id))
      .filter((q): q is QuestionDoc => Boolean(q && q.id));

    if (targets.length === 0) {
      setStatusMessage({ kind: "error", text: "No valid questions selected for generation." });
      return;
    }

    const controller = new AbortController();
    abortControllerRef.current = controller;
    setIsBatchModalOpen(true);
    setBatchRunning(true);
    setBatchProgress(null);

    const existingDraftIds = new Set(draftsById.keys());

    void runExplanationBatch({
      targets,
      existingDraftQuestionIds: existingDraftIds,
      locationsOrIndex: tagToLocationsMap,
      autoDetect: batchAutoDetect,
      fallbackLocationOrder: batchFallbackLocOrder,
      signal: controller.signal,
      generate: (question, locOrder, signal) =>
        generateAiSolutionForQuestion({
          question,
          locationOrder: locOrder,
          getIdToken: getGmIdToken,
          signal,
        }),
      saveDraft: async (question, result) => {
        const qId = question.id!;
        const draftDoc = buildDraftFromAiResult(question, result, Date.now(), serverTimestamp());
        await saveNewBatchDraft(db, draftDoc);
        setDraftsById((prev) => {
          const next = new Map(prev);
          next.set(qId, { ...draftDoc, updatedAt: Date.now() });
          return next;
        });
      },
      onProgress: (stats) => {
        setBatchProgress(stats);
      },
    }).finally(() => {
      setBatchRunning(false);
    });
  };

  const stopBatch = () => {
    abortControllerRef.current?.abort();
  };

  const pendingCount = groupedQueue.items.filter((i) => i.status === "pending").length;
  const draftReadyCount = groupedQueue.items.filter((i) => i.status === "draft_ready").length;
  const needsReviewCount = groupedQueue.items.filter((i) => i.status === "needs_review").length;

  return (
    <div className="p-5 space-y-5 bg-white dark:bg-gray-800 rounded-xl border dark:border-gray-700 shadow-sm">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 border-b border-gray-200 dark:border-gray-700 pb-4">
        <div>
          <h2 className="text-2xl font-bold text-gray-900 dark:text-gray-100">Explanations Queue</h2>
          <p className="text-sm text-gray-600 dark:text-gray-300">
            Review student requests, generate private drafts, and explicitly publish explanations.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={loadData}
            disabled={isLoading || batchRunning || isBulkPublishing}
            className="px-3 py-2 text-xs font-bold rounded-lg border border-gray-300 dark:border-gray-600 bg-gray-100 hover:bg-gray-200 dark:bg-gray-700 dark:hover:bg-gray-600 text-gray-800 dark:text-gray-100 disabled:opacity-50"
          >
            {isLoading ? "Refreshing..." : "Refresh"}
          </button>

          <button
            type="button"
            onClick={handleBulkPublishReviewed}
            disabled={reviewedPublishableDrafts.length === 0 || isBulkPublishing || batchRunning}
            className="px-3.5 py-2 text-xs font-bold rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white disabled:opacity-40 disabled:cursor-not-allowed shadow-sm"
          >
            {isBulkPublishing
              ? "Publishing..."
              : `Publish Reviewed (${reviewedPublishableDrafts.length})`}
          </button>
        </div>
      </div>

      {/* Status notice */}
      {statusMessage && (
        <div
          className={`p-3 rounded-lg text-sm font-medium border ${
            statusMessage.kind === "error"
              ? "bg-red-50 dark:bg-red-950/40 text-red-800 dark:text-red-200 border-red-300 dark:border-red-800"
              : statusMessage.kind === "success"
                ? "bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-200 border-emerald-300 dark:border-emerald-800"
                : "bg-indigo-50 dark:bg-indigo-950/40 text-indigo-800 dark:text-indigo-200 border-indigo-300 dark:border-indigo-800"
          }`}
        >
          {statusMessage.text}
        </div>
      )}

      {/* Discrete notices for missing/deleted or already-published requested questions */}
      {(groupedQueue.missingQuestionCount > 0 || groupedQueue.publishedCount > 0) && (
        <div className="flex flex-wrap gap-3 text-xs text-gray-600 dark:text-gray-300">
          {groupedQueue.publishedCount > 0 && (
            <span className="px-2.5 py-1 rounded-md bg-gray-100 dark:bg-gray-700/70 border border-gray-200 dark:border-gray-600">
              {groupedQueue.publishedCount} requested question{groupedQueue.publishedCount === 1 ? "" : "s"} already published (hidden from queue).
            </span>
          )}
          {groupedQueue.missingQuestionCount > 0 && (
            <span
              className="px-2.5 py-1 rounded-md bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300"
              title={groupedQueue.missingQuestionIds.join(", ")}
            >
              {groupedQueue.missingQuestionCount} deleted/missing question{groupedQueue.missingQuestionCount === 1 ? "" : "s"} ignored.
            </span>
          )}
        </div>
      )}

      {/* Summary strip */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <div className="p-3 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900/50">
          <div className="text-[11px] font-bold uppercase text-amber-700 dark:text-amber-300">Pending</div>
          <div className="text-2xl font-black text-amber-800 dark:text-amber-200">{pendingCount}</div>
        </div>
        <div className="p-3 rounded-xl bg-indigo-50 dark:bg-indigo-950/30 border border-indigo-200 dark:border-indigo-900/50">
          <div className="text-[11px] font-bold uppercase text-indigo-700 dark:text-indigo-300">Draft Ready</div>
          <div className="text-2xl font-black text-indigo-800 dark:text-indigo-200">{draftReadyCount}</div>
        </div>
        <div className="p-3 rounded-xl bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/50">
          <div className="text-[11px] font-bold uppercase text-red-700 dark:text-red-300">Needs Review</div>
          <div className="text-2xl font-black text-red-800 dark:text-red-200">{needsReviewCount}</div>
        </div>
        <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-900/50">
          <div className="text-[11px] font-bold uppercase text-emerald-700 dark:text-emerald-300">Ready to Publish</div>
          <div className="text-2xl font-black text-emerald-800 dark:text-emerald-200">
            {readyDrafts.length}
          </div>
        </div>
      </div>

      {/* Filters & batch controls */}
      <div className="p-4 rounded-xl bg-gray-50 dark:bg-gray-900/50 border border-gray-200 dark:border-gray-700 space-y-3">
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          <input
            type="text"
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
            placeholder="Search by question text, ID, or tag..."
            className="px-3 py-2 text-sm rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100"
          />

          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as typeof statusFilter)}
            className="px-3 py-2 text-sm rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100"
          >
            <option value="all">All Statuses</option>
            <option value="pending">Pending</option>
            <option value="draft_ready">Draft Ready</option>
            <option value="needs_review">Needs Review (Discrepancies)</option>
            <option value="reviewed">Reviewed & Publishable</option>
          </select>

          <select
            value={locationFilter}
            onChange={(e) => setLocationFilter(e.target.value)}
            className="px-3 py-2 text-sm rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100"
          >
            <option value="all">All Locations</option>
            <option value="unassigned">Unassigned</option>
            <option value="ambiguous">Ambiguous / Multiple Locations</option>
            {locations.map((loc) => (
              <option key={loc.id} value={String(loc.order)}>
                Loc {loc.order}: {loc.name}
              </option>
            ))}
          </select>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-gray-200 dark:border-gray-700">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <button
              type="button"
              onClick={selectAllFiltered}
              disabled={filteredItems.length === 0}
              className="px-2.5 py-1.5 rounded-lg bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 font-bold hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-40"
            >
              Select All ({filteredItems.length})
            </button>
            <button
              type="button"
              onClick={clearSelection}
              disabled={selectedIds.size === 0}
              className="px-2.5 py-1.5 rounded-lg bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 font-bold hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-40"
            >
              Clear Selection
            </button>
            <span className="font-bold text-indigo-700 dark:text-indigo-300">
              {visibleSelection.length} selected
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-1.5 text-xs font-medium text-gray-700 dark:text-gray-300 cursor-pointer">
              <input
                type="checkbox"
                checked={batchAutoDetect}
                onChange={(e) => setBatchAutoDetect(e.target.checked)}
                className="rounded border-gray-300 text-indigo-600"
              />
              Auto-detect unit from tags
            </label>

            <select
              value={batchFallbackLocOrder ?? ""}
              onChange={(e) => setBatchFallbackLocOrder(e.target.value ? Number(e.target.value) : null)}
              className="text-xs px-2 py-1.5 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100"
            >
              <option value="">{batchAutoDetect ? "Skip ambiguous / Universal fallback" : "Universal (Topics 1–16)"}</option>
              {IB_MATH_AA_HL_SYLLABUS.map((t) => (
                <option key={t.number} value={t.number}>
                  Loc {t.number}: {t.title.slice(0, 20)}
                </option>
              ))}
            </select>

            <button
              type="button"
              onClick={() => startBatchForTargets(visibleSelection.map(item => item.questionId))}
              disabled={!visibleSelection.length || batchRunning || isBulkPublishing}
              className="px-3.5 py-1.5 text-xs font-bold rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white disabled:opacity-40 disabled:cursor-not-allowed shadow-sm"
            >
              Generate Selected ({visibleSelection.length})
            </button>
          </div>
        </div>
      </div>

      {/* Queue List */}
      {isLoading ? (
        <div className="py-12 text-center text-sm font-bold text-gray-500 dark:text-gray-400">
          Loading explanation queue...
        </div>
      ) : filteredItems.length === 0 ? (
        <div className="py-12 px-4 text-center rounded-xl border border-dashed border-gray-300 dark:border-gray-700 text-gray-500 dark:text-gray-400">
          <p className="font-bold text-base text-gray-700 dark:text-gray-300">No questions in queue</p>
          <p className="text-sm mt-1">
            {groupedQueue.items.length === 0
              ? "Student explanation requests and private drafts will appear here."
              : "No items match your current filters."}
          </p>
        </div>
      ) : (
        <div className="space-y-2.5">
          {filteredItems.map((item) => {
            const q = item.question!;
            const isSelected = selectedIds.has(item.questionId);
            const preview = getQuestionPreviewText(q);
            const draft = item.draft;
            const canToggleReviewed = Boolean(draft && !draft.isDiscrepancy && draft.text.trim() && !item.isDraftStale);

            return (
              <div
                key={item.questionId}
                className={`p-4 rounded-xl border transition-colors flex flex-col lg:flex-row lg:items-center justify-between gap-3 ${
                  isSelected
                    ? "bg-indigo-50/70 dark:bg-indigo-950/30 border-indigo-400 dark:border-indigo-700"
                    : "bg-white dark:bg-gray-900/40 border-gray-200 dark:border-gray-700"
                }`}
              >
                <div className="flex items-start gap-3 min-w-0 flex-1">
                  <input
                    type="checkbox"
                    checked={isSelected}
                    onChange={() => toggleSelect(item.questionId)}
                    className="mt-1 w-4 h-4 rounded border-gray-300 text-indigo-600 cursor-pointer shrink-0"
                  />

                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-bold text-sm text-gray-900 dark:text-gray-100 truncate">
                        {q.title || "Untitled Question"}
                      </span>
                      <span className="text-[11px] font-mono text-gray-500 dark:text-gray-400">
                        {item.questionId}
                      </span>
                      {renderStatusBadge(item.status, draft)}
                      {item.isDraftStale && (
                        <span className="px-2 py-0.5 rounded-md text-[11px] font-bold bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300 border border-amber-300 dark:border-amber-800">
                          Question Edited Since Draft
                        </span>
                      )}
                    </div>

                    <p className="text-xs text-gray-600 dark:text-gray-300 line-clamp-2">
                      {preview || "(No text preview)"}
                    </p>

                    <div className="flex flex-wrap items-center gap-2 text-[11px] text-gray-500 dark:text-gray-400">
                      <span className="font-bold text-gray-800 dark:text-gray-200">
                        {item.requestCount} request{item.requestCount === 1 ? "" : "s"}
                      </span>
                      <span>•</span>
                      <span>First requested: {formatShortDate(item.firstRequestedAtMs)}</span>

                      {item.locationInfo.isAmbiguous ? (
                        <span className="px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 font-bold">
                          Multiple locations ({item.locationInfo.matchedLocations.map((l) => l.name).join(", ")})
                        </span>
                      ) : item.locationInfo.locationOrder !== null ? (
                        <span className="px-1.5 py-0.5 rounded bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-300 font-medium">
                          Loc {item.locationInfo.locationOrder}: {item.locationInfo.locationName}
                        </span>
                      ) : (
                        <span className="px-1.5 py-0.5 rounded bg-gray-100 dark:bg-gray-800 text-gray-500 dark:text-gray-400">
                          Unassigned
                        </span>
                      )}

                      {draft?.model && (
                        <span className="font-mono text-[10px] text-gray-500 dark:text-gray-400">
                          Model: {draft.model}
                        </span>
                      )}

                      {(q.tags || []).slice(0, 4).map((tag) => (
                        <span key={tag} className="font-mono text-[10px] text-gray-500 dark:text-gray-400">
                          #{tag}
                        </span>
                      ))}
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0 pl-7 lg:pl-0">
                  {canToggleReviewed && draft && (
                    <label className="flex items-center gap-1.5 text-xs font-bold text-gray-700 dark:text-gray-200 px-2.5 py-1.5 rounded-lg border border-gray-300 dark:border-gray-600 bg-gray-50 dark:bg-gray-800 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={draft.reviewed}
                        onChange={() => toggleReviewedFlag(draft)}
                        className="rounded border-gray-300 text-emerald-600"
                      />
                      <span>Reviewed</span>
                    </label>
                  )}

                  <button
                    type="button"
                    onClick={() => openEditorModal(item)}
                    className="px-3 py-1.5 text-xs font-bold rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white"
                  >
                    {draft ? "Review & Edit" : "Write / Generate"}
                  </button>

                  {onSwitchToQuestions && (
                    <button
                      type="button"
                      onClick={() => onSwitchToQuestions(item.questionId)}
                      className="px-2.5 py-1.5 text-xs font-bold rounded-lg border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-700"
                    >
                      Edit Question
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Batch Progress Modal */}
      {isBatchModalOpen && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-2xl shadow-2xl max-w-lg w-full p-6 space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="font-bold text-lg text-gray-900 dark:text-gray-100">
                  Private Draft Batch Generation
                </h3>
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  Saves drafts privately for review. Never publishes automatically.
                </p>
              </div>
              {!batchRunning && (
                <button
                  type="button"
                  onClick={() => setIsBatchModalOpen(false)}
                  className="text-gray-500 hover:text-gray-800 dark:hover:text-gray-200 font-bold text-lg px-2"
                >
                  ✕
                </button>
              )}
            </div>

            {batchProgress && (
              <>
                <div className="space-y-1">
                  <div className="flex justify-between text-xs font-bold text-gray-700 dark:text-gray-300">
                    <span>
                      {batchRunning
                        ? `Generating ${Math.min(batchProgress.processed + 1, batchProgress.total)} of ${batchProgress.total}...`
                        : `Processed ${batchProgress.processed} of ${batchProgress.total}`}
                    </span>
                    <span>
                      {batchProgress.total > 0
                        ? Math.round((batchProgress.processed / batchProgress.total) * 100)
                        : 0}
                      %
                    </span>
                  </div>
                  <div className="w-full h-2.5 rounded-full bg-gray-200 dark:bg-gray-800 overflow-hidden">
                    <div
                      className="h-full bg-indigo-600 transition-all"
                      style={{
                        width: `${
                          batchProgress.total > 0
                            ? Math.min(100, Math.round((batchProgress.processed / batchProgress.total) * 100))
                            : 0
                        }%`,
                      }}
                    />
                  </div>
                </div>

                <div className="p-3 rounded-lg bg-gray-50 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 text-xs space-y-1">
                  <div className="font-bold text-gray-800 dark:text-gray-100 truncate">
                    {batchProgress.currentTitle || "Preparing..."}
                  </div>
                  <div className="text-indigo-700 dark:text-indigo-300 font-mono text-[11px]">
                    {batchProgress.currentStatus}
                  </div>
                </div>

                <div className="grid grid-cols-3 sm:grid-cols-5 gap-2 text-center text-xs">
                  <div className="p-2 rounded-lg bg-emerald-50 dark:bg-emerald-950/40">
                    <div className="text-[10px] font-bold text-emerald-700 dark:text-emerald-300">Drafts</div>
                    <div className="text-lg font-black text-emerald-800 dark:text-emerald-200">
                      {batchProgress.generated}
                    </div>
                  </div>
                  <div className="p-2 rounded-lg bg-gray-100 dark:bg-gray-800">
                    <div className="text-[10px] font-bold text-gray-600 dark:text-gray-400">Skipped</div>
                    <div className="text-lg font-black text-gray-800 dark:text-gray-200">
                      {batchProgress.skipped}
                    </div>
                  </div>
                  <div className="p-2 rounded-lg bg-amber-50 dark:bg-amber-950/40">
                    <div className="text-[10px] font-bold text-amber-700 dark:text-amber-300">Ambiguous</div>
                    <div className="text-lg font-black text-amber-800 dark:text-amber-200">
                      {batchProgress.ambiguousSkipped}
                    </div>
                  </div>
                  <div className="p-2 rounded-lg bg-red-50 dark:bg-red-950/40">
                    <div className="text-[10px] font-bold text-red-700 dark:text-red-300">Discrep.</div>
                    <div className="text-lg font-black text-red-800 dark:text-red-200">
                      {batchProgress.discrepancies}
                    </div>
                  </div>
                  <div className="p-2 rounded-lg bg-red-50 dark:bg-red-950/40">
                    <div className="text-[10px] font-bold text-red-700 dark:text-red-300">Errors</div>
                    <div className="text-lg font-black text-red-800 dark:text-red-200">
                      {batchProgress.errors}
                    </div>
                  </div>
                </div>

                {batchProgress.fatalErrorMessage && (
                  <div className="p-2.5 rounded-lg bg-red-50 dark:bg-red-950/50 border border-red-300 dark:border-red-800 text-xs text-red-800 dark:text-red-200">
                    Stopped early: {batchProgress.fatalErrorMessage}
                  </div>
                )}
              </>
            )}

            <div className="flex flex-wrap justify-end gap-2 pt-2 border-t border-gray-200 dark:border-gray-700">
              {batchRunning ? (
                <button
                  type="button"
                  onClick={stopBatch}
                  className="px-4 py-2 text-xs font-bold rounded-lg bg-red-600 hover:bg-red-500 text-white"
                >
                  Cancel Queue
                </button>
              ) : (
                <>
                  {batchProgress && batchProgress.failedQuestionIds.length > 0 && (
                    <button
                      type="button"
                      onClick={() => startBatchForTargets(batchProgress.failedQuestionIds)}
                      className="px-4 py-2 text-xs font-bold rounded-lg bg-amber-600 hover:bg-amber-500 text-white"
                    >
                      Retry Failed ({batchProgress.failedQuestionIds.length})
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setIsBatchModalOpen(false)}
                    className="px-4 py-2 text-xs font-bold rounded-lg bg-gray-900 dark:bg-white text-white dark:text-gray-900"
                  >
                    Done
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Review / Editor Modal */}
      {activeItem?.question && (
        <div className="fixed inset-0 bg-black/75 backdrop-blur-sm z-50 flex items-center justify-center p-4 overflow-y-auto">
          <div className="bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-2xl shadow-2xl max-w-4xl w-full max-h-[92vh] flex flex-col overflow-hidden">
            {/* Modal Header */}
            <div className="flex items-start justify-between gap-3 p-5 border-b border-gray-200 dark:border-gray-700">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-lg font-bold text-gray-900 dark:text-gray-100 truncate">
                    {activeItem.question.title || "Untitled Question"}
                  </h3>
                  {renderStatusBadge(activeItem.status, activeItem.draft)}
                </div>
                <p className="text-xs font-mono text-gray-500 dark:text-gray-400 mt-0.5">
                  ID: {activeItem.questionId} • {activeItem.requestCount} distinct request
                  {activeItem.requestCount === 1 ? "" : "s"}
                  {activeItem.draft?.model ? ` • Model: ${activeItem.draft.model}` : ""}
                </p>
              </div>
              <button
                type="button"
                onClick={closeEditorModal}
                className="text-gray-500 hover:text-gray-900 dark:hover:text-white font-bold text-xl px-2"
              >
                ✕
              </button>
            </div>

            {/* Modal Body */}
            <div className="p-5 overflow-y-auto space-y-5 flex-1">
              {modalMessage && (
                <div
                  className={`p-3 rounded-lg text-xs font-bold border ${
                    modalMessage.kind === "error"
                      ? "bg-red-50 dark:bg-red-950/40 text-red-800 dark:text-red-200 border-red-300 dark:border-red-800"
                      : modalMessage.kind === "success"
                        ? "bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-200 border-emerald-300 dark:border-emerald-800"
                        : "bg-indigo-50 dark:bg-indigo-950/40 text-indigo-800 dark:text-indigo-200 border-indigo-300 dark:border-indigo-800"
                  }`}
                >
                  {modalMessage.text}
                </div>
              )}

              {/* Stale draft warning */}
              {activeItem.isDraftStale && (
                <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-800 text-xs text-amber-900 dark:text-amber-200">
                  <strong>Question changed since this draft was created.</strong> Review the new question, then save or regenerate the draft before publishing.
                </div>
              )}

              {/* Discrepancy warning */}
              {activeItem.draft?.isDiscrepancy && (
                <div className="p-3.5 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-300 dark:border-red-800 text-xs text-red-900 dark:text-red-200 space-y-1.5">
                  <div className="font-bold">Answer Discrepancy Detected</div>
                  <div>
                    Configured answer:{" "}
                    <strong>Option {OPTION_LETTERS[activeItem.question.correctIndex ?? 0] ?? "?"}</strong> •
                    Suggested by draft:{" "}
                    <strong>
                      Option{" "}
                      {activeItem.draft.verifiedCorrectIndex !== null
                        ? (OPTION_LETTERS[activeItem.draft.verifiedCorrectIndex] ?? "?")
                        : "?"}
                    </strong>
                  </div>
                  {activeItem.draft.discrepancyNote && <p>{activeItem.draft.discrepancyNote}</p>}
                  <p className="italic">
                    The question&apos;s correctIndex was NOT changed automatically. Bulk publish excludes this draft.
                  </p>
                  {onSwitchToQuestions && (
                    <button
                      type="button"
                      onClick={() => {
                        const targetId = activeItem.questionId;
                        if (closeEditorModal()) onSwitchToQuestions(targetId);
                      }}
                      className="mt-1 px-2.5 py-1 rounded bg-red-700 hover:bg-red-600 text-white font-bold text-[11px]"
                    >
                      Open in Questions Panel
                    </button>
                  )}
                </div>
              )}

              {/* Question preview */}
              <div className="p-4 rounded-xl bg-gray-900 text-gray-100 border border-gray-700 space-y-3">
                <div className="text-[11px] font-bold uppercase text-gray-400">Question Prompt</div>
                <QuestionPrompt q={{...activeItem.question, promptImageUrl: activeItem.question.promptImageUrl || activeItem.question.imageUrl}} />
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-2">
                  {getChoiceBlocks(activeItem.question).map((choice, idx) => {
                    const isCorrect = idx === (activeItem.question!.correctIndex ?? 0);
                    return (
                      <div
                        key={idx}
                        className={`p-2 rounded-lg border text-xs flex items-start gap-2 ${
                          isCorrect
                            ? "bg-emerald-950/60 border-emerald-500 text-emerald-100"
                            : "bg-gray-800/80 border-gray-700 text-gray-300"
                        }`}
                      >
                        <span className="font-bold shrink-0">{choice.label}.</span>
                        <div className="min-w-0 flex-1">
                          <ChoiceLabel question={activeItem.question!} index={idx} />
                        </div>
                        {isCorrect && <span className="text-emerald-400 font-bold shrink-0">Correct</span>}
                      </div>
                    );
                  })}
                </div>
                {activeItem.question.solutionUrl && (
                  <div className="text-xs text-sky-300 pt-1">
                    Existing resource URL: <span className="underline break-all">{activeItem.question.solutionUrl}</span>
                  </div>
                )}
              </div>

              {/* Scope & Generate bar */}
              <div className="flex flex-wrap items-center justify-between gap-2 p-3 rounded-xl bg-indigo-50/70 dark:bg-indigo-950/30 border border-indigo-200 dark:border-indigo-900/50">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="font-bold text-indigo-900 dark:text-indigo-200">Curriculum Scope:</span>
                  <select
                    value={
                      editorScopeMode === "auto"
                        ? ""
                        : editorManualLocOrder === null
                          ? "universal"
                          : String(editorManualLocOrder)
                    }
                    onChange={(e) => {
                      const val = e.target.value;
                      if (val === "") {
                        setEditorScopeMode("auto");
                        setEditorManualLocOrder(null);
                      } else if (val === "universal") {
                        setEditorScopeMode("manual");
                        setEditorManualLocOrder(null);
                      } else {
                        setEditorScopeMode("manual");
                        setEditorManualLocOrder(Number(val));
                      }
                    }}
                    className="px-2 py-1 rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100"
                  >
                    <option value="">Auto-detect from tags</option>
                    <option value="universal">Universal (Topics 1–16)</option>
                    {IB_MATH_AA_HL_SYLLABUS.map((t) => (
                      <option key={t.number} value={t.number}>
                        Loc {t.number}: {t.title.slice(0, 24)}
                      </option>
                    ))}
                  </select>
                </div>

                <button
                  type="button"
                  onClick={handleGenerateSingleDraft}
                  disabled={isModalGenerating || isModalPublishing || isModalSaving}
                  className="px-3.5 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold disabled:opacity-40"
                >
                  {isModalGenerating
                    ? "Generating..."
                    : activeItem.draft
                      ? "Regenerate Draft"
                      : "Generate Draft"}
                </button>
              </div>

              {/* Editor & Live Preview */}
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <label className="text-xs font-bold uppercase text-gray-600 dark:text-gray-300 block">
                    Draft Explanation (Markdown & LaTeX)
                  </label>
                  <textarea
                    value={editorText}
                    onChange={(e) => setEditorText(e.target.value)}
                    rows={11}
                    placeholder="Write a manual explanation or click Generate Draft..."
                    className="w-full p-3 text-xs font-mono rounded-xl border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100"
                  />
                </div>

                <div className="space-y-1.5">
                  <span className="text-xs font-bold uppercase text-gray-600 dark:text-gray-300 block">
                    Student Preview
                  </span>
                  <div className="p-4 rounded-xl bg-gray-900 border border-gray-700 min-h-[220px] max-h-[300px] overflow-y-auto">
                    {editorText.trim() ? (
                      <MathMarkdown content={editorText} />
                    ) : (
                      <p className="text-xs text-gray-400 italic">Preview will appear here.</p>
                    )}
                  </div>
                </div>
              </div>
            </div>

            {/* Modal Footer */}
            <div className="flex flex-wrap items-center justify-between gap-2 p-4 border-t border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800/60">
              <div className="flex flex-wrap items-center gap-2">
                {activeItem.draft && (
                  <button
                    type="button"
                    onClick={handleDiscardDraft}
                    disabled={isModalDiscarding || isModalPublishing || isModalGenerating}
                    className="px-3 py-2 rounded-lg text-xs font-bold bg-gray-200 hover:bg-red-100 text-gray-800 hover:text-red-700 dark:bg-gray-700 dark:text-gray-200 dark:hover:bg-red-950/60 dark:hover:text-red-300 disabled:opacity-40"
                  >
                    {isModalDiscarding ? "Discarding..." : "Discard Draft"}
                  </button>
                )}

                {activeItem.draft && !activeItem.isDraftStale && !activeItem.draft.isDiscrepancy && activeItem.draft.text.trim() === editorText.trim() && (
                  <label className="flex items-center gap-1.5 text-xs font-bold text-gray-700 dark:text-gray-200 px-3 py-2 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={activeItem.draft.reviewed}
                      onChange={() => toggleReviewedFlag(activeItem.draft!)}
                      className="rounded border-gray-300 text-emerald-600"
                    />
                    <span>Mark as Reviewed</span>
                  </label>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={handleSaveDraft}
                  disabled={isModalSaving || isModalPublishing || isModalGenerating || !editorText.trim()}
                  className="px-3.5 py-2 rounded-lg text-xs font-bold border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 hover:bg-gray-100 dark:hover:bg-gray-700 text-gray-900 dark:text-gray-100 disabled:opacity-40"
                >
                  {isModalSaving ? "Saving..." : "Save Draft"}
                </button>

                <button
                  type="button"
                  onClick={handlePublishSingleDraft}
                  disabled={activeItem.isDraftStale || isModalPublishing || isModalSaving || isModalGenerating || !editorText.trim()}
                  className="px-4 py-2 rounded-lg text-xs font-bold bg-emerald-600 hover:bg-emerald-500 text-white disabled:opacity-40 shadow-sm"
                >
                  {isModalPublishing ? "Publishing..." : "Publish Explanation"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
