"use client";

import { useEffect, useState, useMemo, useCallback, useRef } from "react";
import { publishExplanation, saveNewBatchDraft } from "@/lib/explanationPublishing";
import { auth, db } from "@/lib/firebase";
import {
  collection,
  doc,
  getDoc,
  getDocs,
  setDoc,
  writeBatch,
  deleteDoc,
  query,
  where,
  serverTimestamp,
  updateDoc,
  onSnapshot,
  orderBy,
} from "firebase/firestore";

import { InlineMath, BlockMath } from 'react-katex';
import { QuestionDoc, ContentBlock, GameLocation, ExplanationDraftDoc } from "@/types/game";
import { Input } from "@/app/gm/components/Input";
import { QuestionBatchImporter } from "./QuestionBatchImporter";
import { IB_MATH_AA_HL_SYLLABUS } from "@/lib/syllabus";
import {
  buildLocationTagIndex,
  buildQuestionTagCounts,
  type CurriculumScopeMode,
  formatSearchableLocations,
  normalizeTag,
  resolveEffectiveSingleAiScope,
  resolveQuestionLocations,
} from "@/lib/gmDataIntegrity";
import {
  buildDraftFromAiResult,
  buildPublishPatch,
  EXPLANATION_DRAFTS_COLLECTION,
  generateAiSolutionForQuestion,
  isDraftStaleForQuestion,
  runExplanationBatch,
} from "@/lib/explanations";

// ==================================================================================
// 👇 CONTENT BLOCK HELPERS for structured content
// ==================================================================================

const stringToContentBlocks = (text: string): ContentBlock[] => {
    if (!text) return [];
    const parts = text.split(/(!\[.*?\]\(.*?\)|\$.*?\$)/g).filter(Boolean);
  
    return parts.map(part => {
      if (part.startsWith('![')) {
        const altMatch = part.match(/!\[(.*?)\]/);
        const urlMatch = part.match(/\((.*?)\)/);
        return { type: 'image', value: urlMatch ? urlMatch[1] : '' };
      }
      if (part.startsWith('$') && part.endsWith('$')) {
        return { type: 'latex', value: part.slice(1, -1) };
      }
      return { type: 'text', value: part };
    });
};

const contentBlocksToString = (blocks: ContentBlock[] | undefined): string => {
    if (!blocks) return "";
    return blocks.map(block => {
        if (block.type === 'latex') {
            return `$${block.value}$`;
        }
        if (block.type === 'image') {
            return `![image](${block.value})`;
        }
        return block.value;
    }).join('');
};

const renderContent = (blocks: ContentBlock[] | undefined, isBlockMath = false) => {
    if (!blocks) return null;
    const MathComponent = isBlockMath ? BlockMath : InlineMath;
    return (
      <>
        {blocks.map((block, index) => {
          switch (block.type) {
            case 'text':
              return <span key={index}>{block.value}</span>;
            case 'latex':
              try {
                return <span key={index} className="inline-block mx-1 text-blue-600 dark:text-blue-400"><MathComponent math={block.value} /></span>;
              } catch { return <span key={index} className="text-red-500 font-mono">{`$${block.value}$`}</span>; }
            case 'image':
              return <img key={index} src={block.value} alt="Content" className="my-2 rounded-lg max-w-full h-auto" />;
            default:
              return null;
          }
        })}
      </>
    );
};

interface QuestionsPanelProps {
  initialQuestionId?: string | null;
  onClearInitialQuestion?: () => void;
  onSwitchToExplanations?: () => void;
}

export function QuestionsPanel({
  initialQuestionId,
  onClearInitialQuestion,
  onSwitchToExplanations,
}: QuestionsPanelProps = {}) {
    const [msg, setMsg] = useState("");
    const [editingId, setEditingId] = useState("");
  
    // Live Questions & Strict Reactive Tag State
    const [allQuestions, setAllQuestions] = useState<QuestionDoc[]>([]);
    const [dbTagSearch, setDbTagSearch] = useState("");
    const [selectedDropdownTag, setSelectedDropdownTag] = useState("");
    const [isLoadingQuestions, setIsLoadingQuestions] = useState(true);
    const [localFilter, setLocalFilter] = useState("");
    const [debouncedFilter, setDebouncedFilter] = useState("");
    const [hasLoadedAllQuestions, setHasLoadedAllQuestions] = useState(false);
  
    // UNIFIED FORM STATE
    const [title, setTitle] = useState("");
    const [promptString, setPromptString] = useState("");
    const [choices, setChoices] = useState(["", "", "", ""]);
    const [correctIndex, setCorrectIndex] = useState(0);
    const [tagsText, setTagsText] = useState("");
    const [order, setOrder] = useState("");
    const [groupId, setGroupId] = useState("");
    const [solutionUrl, setSolutionUrl] = useState("");
    const [solutionText, setSolutionText] = useState("");
    const [currentAiSolution, setCurrentAiSolution] = useState("");
    const [qMinutes, setQMinutes] = useState(0);
    const [qSeconds, setQSeconds] = useState(30);

    // AI SOLUTION GENERATION STATE (SINGLE QUESTION)
    const [singleScopeMode, setSingleScopeMode] = useState<CurriculumScopeMode>("auto");
    const [manualLocOrder, setManualLocOrder] = useState<number | null>(null);
    const [isSingleGenerating, setIsSingleGenerating] = useState(false);
    const [unsavedDraftPreview, setUnsavedDraftPreview] = useState<ExplanationDraftDoc | null>(null);
    const [draftsByQuestionId, setDraftsByQuestionId] = useState<Map<string, ExplanationDraftDoc>>(new Map());

    // BATCH SELECTION & GENERATION STATE
    const [selectedQIds, setSelectedQIds] = useState<Set<string>>(new Set());
    const [batchLocOrder, setBatchLocOrder] = useState<number | null>(null);
    const [batchAutoDetectLoc, setBatchAutoDetectLoc] = useState(true);
    const [isBatchModalOpen, setIsBatchModalOpen] = useState(false);
    const [batchRunning, setBatchRunning] = useState(false);
    const [batchStats, setBatchStats] = useState({
      total: 0,
      processed: 0,
      generated: 0,
      skipped: 0,
      alreadyHasDraft: 0,
      ambiguousSkipped: 0,
      discrepancies: 0,
      errors: 0,
      fatalErrorMessage: "" as string,
      currentTitle: "",
      currentStatus: "",
      isComplete: false,
    });
    const abortControllerRef = useRef<AbortController | null>(null);

    // LOCATIONS & CURRICULUM TAG MAPPINGS
    const [locations, setLocations] = useState<GameLocation[]>([]);

    useEffect(() => {
      const q = query(collection(db, "locations"), orderBy("order"));
      const unsubscribe = onSnapshot(q, (snapshot) => {
        const fetched = snapshot.docs.map((d) => ({ id: d.id, ...d.data() } as GameLocation));
        setLocations(fetched);
      });
      return () => unsubscribe();
    }, []);

    // 1. LIVE SUBSCRIPTION TO ALL QUESTIONS IN FIRESTORE
    useEffect(() => {
      setIsLoadingQuestions(true);
      const unsub = onSnapshot(
        collection(db, "questions"),
        (snapshot) => {
          const fetched = snapshot.docs.map(
            (d) => ({ ...d.data(), id: d.id } as QuestionDoc)
          );
          setAllQuestions(fetched);
          setIsLoadingQuestions(false);
          setHasLoadedAllQuestions(true);
        },
        (error) => {
          console.error("Error subscribing to questions:", error);
          setMsg("Error loading questions: " + error.message);
          setIsLoadingQuestions(false);
        }
      );
      return () => unsub();
    }, []);

    // Load private explanation drafts once on mount (updated locally when generating/publishing)
    useEffect(() => {
      let active = true;
      getDocs(collection(db, EXPLANATION_DRAFTS_COLLECTION))
        .then((snap) => {
          if (!active) return;
          const map = new Map<string, ExplanationDraftDoc>();
          for (const d of snap.docs) {
            const data = d.data() as ExplanationDraftDoc;
            map.set(d.id, { ...data, questionId: data.questionId || d.id });
          }
          setDraftsByQuestionId(map);
        })
        .catch(() => {
          // Non-fatal: batch generation will still succeed on the server side.
        });
      return () => {
        active = false;
      };
    }, []);

    // 2. ACTIVE TAG DERIVATION (case-insensitive, deduped per question; read-only, never prunes locations)
    const { normalizedCounts: tagCountMap, sortedTags: sortedActiveTags } = useMemo(
      () => buildQuestionTagCounts(allQuestions),
      [allQuestions]
    );

    const availableTags = useMemo(
      () => sortedActiveTags.map((t) => t.label),
      [sortedActiveTags]
    );

    // 3. Reset dropdown selection quietly if the tag is no longer present in the dropdown options
    // (Never claims or performs removal from location documents.)
    useEffect(() => {
      if (!hasLoadedAllQuestions || !selectedDropdownTag) return;
      const tagLower = normalizeTag(selectedDropdownTag);
      const stillExists = availableTags.some((t) => normalizeTag(t) === tagLower);
      if (!stillExists) {
        setSelectedDropdownTag("");
      }
    }, [availableTags, selectedDropdownTag, hasLoadedAllQuestions]);

    // Global Mapping: normalized tag -> ALL matching locations (keyed by location.id)
    const tagToLocationsMap = useMemo(
      () => buildLocationTagIndex(locations),
      [locations]
    );

    // Resolve ALL matching locations from question tags (never picks first/last on conflict)
    const getQuestionLocation = useCallback(
      (q: { tags?: string[] }) => resolveQuestionLocations(q.tags, tagToLocationsMap),
      [tagToLocationsMap]
    );

    // Memoized preview content
    const promptPreview = useMemo(() => stringToContentBlocks(promptString), [promptString]);
    const choicesPreview = useMemo(() => choices.map(c => stringToContentBlocks(c)), [choices]);

    // 5. UNIFIED FILTERING: TAG FILTER + FULL TEXT & METADATA SEARCH
    const loadAllQuestions = useCallback(async () => {
      setSelectedDropdownTag("");
      setDbTagSearch("");
      setLocalFilter("");
      setDebouncedFilter("");
      setMsg(`✅ Showing all ${allQuestions.length} questions`);
      return allQuestions;
    }, [allQuestions]);

    const loadByTag = useCallback(async (tagToSearch?: string) => {
      const tag = (tagToSearch !== undefined ? tagToSearch : dbTagSearch).trim();
      if (!tag || tag === "__ALL__") {
        await loadAllQuestions();
        return;
      }
      setSelectedDropdownTag(tag);
      setDbTagSearch(tag);
      const count = allQuestions.filter((q) =>
        (q.tags || []).some((t) => t.trim().toLowerCase() === tag.toLowerCase())
      ).length;
      setMsg(`✅ Filtered to ${count} question${count === 1 ? "" : "s"} matching tag '${tag}'`);
    }, [dbTagSearch, loadAllQuestions, allQuestions]);

    // Debounce for local search filter (300ms)
    useEffect(() => {
      const timer = setTimeout(() => {
        setDebouncedFilter(localFilter);
      }, 300);
      return () => clearTimeout(timer);
    }, [localFilter]);

    const getQuestionDisplayText = (q: QuestionDoc): string => {
        if (q.promptContent) return contentBlocksToString(q.promptContent);
        if (q.promptText) return q.promptText;
        if (q.promptLatex) return `$${q.promptLatex}$`;
        if (q.promptImageUrl) return `![image](${q.promptImageUrl})`;
        return "Untitled";
    };
  
    const visibleQuestions = useMemo(() => {
      const activeTag = (selectedDropdownTag || dbTagSearch || "").trim().toLowerCase();
      const searchTerms = debouncedFilter.trim().toLowerCase().split(/\s+/).filter(Boolean);

      return allQuestions
        .filter((q) => {
          // 1. Tag Filtering: Matches exact tag from dropdown or substring/exact from manual tag search
          if (activeTag) {
            const hasMatchingTag = (q.tags || []).some((t) => {
              const clean = t.trim().toLowerCase();
              return clean === activeTag || clean.includes(activeTag);
            });
            if (!hasMatchingTag) return false;
          }

          // 2. Text Search Filtering: Matches across title, prompt content, choices, tags, location, and solutions
          if (searchTerms.length > 0) {
            const promptStr = getQuestionDisplayText(q);
            const choicesStr = (q.choicesContent || [])
              .map((c) => contentBlocksToString(c.content))
              .concat(q.choices || [])
              .join(" ");
            const tagsStr = (q.tags || []).join(" ");
            const locInfo = getQuestionLocation(q);
            const locStr = formatSearchableLocations(locInfo);
            const solutionsStr = `${q.solutionText || ""} ${q.aiSolution?.text || ""}`;

            const haystack = `${q.title || ""} ${promptStr} ${choicesStr} ${tagsStr} ${q.groupId || ""} ${locStr} ${solutionsStr}`.toLowerCase();

            const allTermsMatch = searchTerms.every((term) => haystack.includes(term));
            if (!allTermsMatch) return false;
          }

          return true;
        })
        .sort((a, b) => {
          // If in the same multi-part question group, sort by order within that group
          if (a.groupId && b.groupId && a.groupId === b.groupId) {
            if (a.order != null && b.order != null && a.order !== b.order) {
              return a.order - b.order;
            }
          }
          // Otherwise, sort naturally by title
          const titleComparison = (a.title || "").localeCompare(b.title || "", undefined, {
            numeric: true,
            sensitivity: "base",
          });
          if (titleComparison !== 0) return titleComparison;

          return (a.order ?? 0) - (b.order ?? 0);
        });
    }, [allQuestions, selectedDropdownTag, dbTagSearch, debouncedFilter, getQuestionLocation]);
  
    function loadQuestionToEdit(q: QuestionDoc) {
      if (!q.id) return;
      setEditingId(q.id);
      setTitle(q.title || "");
      
      if (q.promptContent) {
        setPromptString(contentBlocksToString(q.promptContent));
        const choicesStrings = (q.choicesContent || []).map(choice => contentBlocksToString(choice.content));
        setChoices(choicesStrings.length === 4 ? choicesStrings : ["","","",""]);
      } else {
        let legacyPrompt = q.promptText || "";
        if (q.promptType === 'latex' && q.promptLatex) legacyPrompt = `$${q.promptLatex}$`;
        if (q.promptType === 'image' && q.promptImageUrl) legacyPrompt = `![image](${q.promptImageUrl})`;
        setPromptString(legacyPrompt);
        setChoices(q.choices && q.choices.length === 4 ? q.choices : ["","","",""]);
      }

      setCorrectIndex(q.correctIndex || 0);
      setTagsText(q.tags ? q.tags.join(", ") : "");
      setOrder(q.order ? String(q.order) : "");
      setGroupId(q.groupId || "");
      setSolutionUrl(q.solutionUrl || "");
      setSolutionText(q.solutionText || "");
      setCurrentAiSolution(q.aiSolution?.text || "");
      // Start in auto mode so editing tags recalculates scope without altering historical AI metadata
      setSingleScopeMode("auto");
      setManualLocOrder(null);
      setUnsavedDraftPreview(null);
      const totalSecs = q.timeLimit || 30; 
      setQMinutes(Math.floor(totalSecs / 60));
      setQSeconds(totalSecs % 60);
      setMsg(`✏️ Editing: ${q.title || "Untitled"}`);
    }
  
    function resetForm() {
      setEditingId(""); setTitle(""); setPromptString("");
      setChoices(["", "", "", ""]);
      setCorrectIndex(0); 
      setQMinutes(0); setQSeconds(30);
      setTagsText(""); setOrder(""); setGroupId("");
      setSolutionUrl(""); setSolutionText(""); setCurrentAiSolution("");
      setUnsavedDraftPreview(null);
      setSingleScopeMode("auto");
      setManualLocOrder(null);
      setMsg("");
    }

    const handledInitialIdRef = useRef<string | null>(null);

    useEffect(() => {
      if (!initialQuestionId) return;
      if (handledInitialIdRef.current === initialQuestionId && editingId === initialQuestionId) return;

      // Clear search filters so the selected question is guaranteed to be visible in the list
      setSelectedDropdownTag("");
      setDbTagSearch("");
      setLocalFilter("");
      setDebouncedFilter("");

      const targetQ = allQuestions.find((q) => q.id === initialQuestionId);
      if (targetQ) {
        handledInitialIdRef.current = initialQuestionId;
        loadQuestionToEdit(targetQ);
        window.scrollTo({ top: 0, behavior: "smooth" });
        setTimeout(() => {
          const el = document.getElementById(`question-card-${initialQuestionId}`);
          if (el) {
            el.scrollIntoView({ behavior: "smooth", block: "center" });
          }
        }, 150);
        onClearInitialQuestion?.();
        return;
      }

      // If allQuestions has not loaded targetQ yet (e.g., initial snapshot pending), fetch doc directly
      const fetchDirect = async () => {
        try {
          const snap = await getDoc(doc(db, "questions", initialQuestionId));
          if (snap.exists()) {
            const qData = { ...snap.data(), id: snap.id } as QuestionDoc;
            handledInitialIdRef.current = initialQuestionId;
            loadQuestionToEdit(qData);
            window.scrollTo({ top: 0, behavior: "smooth" });
            onClearInitialQuestion?.();
          }
        } catch (err) {
          console.error("Failed to load question directly", err);
        }
      };

      fetchDirect();
    }, [initialQuestionId, allQuestions, editingId, onClearInitialQuestion]);
  
    async function saveQuestion() {
      setMsg("Saving...");
      const tagsArray = tagsText.split(",").map((s) => s.trim()).filter(Boolean);
      const totalSecs = (Number(qMinutes) * 60) + Number(qSeconds);
      const safeTime = totalSecs > 0 ? totalSecs : 30;
    
      const docData: any = {
        title: title || "Untitled",
        promptContent: stringToContentBlocks(promptString),
        choicesContent: choices.map(c => ({ content: stringToContentBlocks(c) })),
        correctIndex,
        tags: tagsArray,
        timeLimit: safeTime,
        order: order ? Number(order) : null,
        groupId: groupId.trim() || null,
        solutionUrl: solutionUrl.trim() || null,
        solutionText: solutionText.trim() || null,
        updatedAt: serverTimestamp(),
      };

      // Preserve existing published AI solution metadata without inventing a model name
      if (currentAiSolution.trim()) {
        const existingAi = allQuestions.find(q => q.id === editingId)?.aiSolution;
        const currentTagsForScope = tagsArray;
        const effectiveScope = resolveEffectiveSingleAiScope({
          tags: currentTagsForScope,
          locationsOrIndex: tagToLocationsMap,
          scopeMode: singleScopeMode,
          manualLocationOrder: manualLocOrder,
        });
        const preservedLocationOrder =
          singleScopeMode === "manual"
            ? manualLocOrder
            : existingAi && Object.prototype.hasOwnProperty.call(existingAi, "locationOrder")
              ? existingAi.locationOrder
              : effectiveScope.locationOrder;

        const nextAiSolution: Record<string, unknown> = {
          ...(existingAi || {}),
          text: currentAiSolution.trim(),
          verifiedCorrectIndex: existingAi?.verifiedCorrectIndex ?? correctIndex,
          isDiscrepancy: existingAi?.isDiscrepancy ?? false,
          discrepancyNote: existingAi?.discrepancyNote ?? "",
          locationOrder: preservedLocationOrder,
        };
        if (typeof existingAi?.generatedAt === "number") {
          nextAiSolution.generatedAt = existingAi.generatedAt;
        }
        if (typeof existingAi?.model === "string" && existingAi.model.trim()) {
          nextAiSolution.model = existingAi.model.trim();
        } else {
          delete nextAiSolution.model;
        }
        docData.aiSolution = nextAiSolution;
      } else {
        docData.aiSolution = null;
      }
    
      try {
        if (editingId) {
          await setDoc(doc(db, "questions", editingId), docData, { merge: true });
          setMsg("✅ Updated & Saved Question!");
        } else {
          docData.createdAt = serverTimestamp();
          const ref = doc(collection(db, "questions"));
          const batch = writeBatch(db);
          batch.set(ref, docData);
          if (unsavedDraftPreview) {
            batch.set(doc(db, EXPLANATION_DRAFTS_COLLECTION, ref.id), {
              ...unsavedDraftPreview, questionId: ref.id,
            });
          }
          await batch.commit();
          if (unsavedDraftPreview) {
            const saved = { ...unsavedDraftPreview, questionId: ref.id, updatedAt: Date.now() };
            setDraftsByQuestionId(prev => new Map(prev).set(ref.id, saved));
          }
          setMsg("✅ Created New Question!");
        }

        if (!editingId) resetForm(); 
      } catch (e: any) { setMsg("Error: " + e.message); }
    }    
  
    async function deleteQuestion(qId: string) {
      if (!confirm("Permanently delete this question?")) return;
      try {
        await deleteDoc(doc(db, "questions", qId));
        setSelectedQIds((prev) => {
          const next = new Set(prev);
          next.delete(qId);
          return next;
        });

        setMsg("🗑️ Question deleted.");
        if (editingId === qId) resetForm();
      } catch (e: any) { setMsg("Error: " + e.message); }
    }

    // ==================================================================================
    // 💡 SINGLE QUESTION PRIVATE DRAFT GENERATION & CLEAR
    // ==================================================================================
    const getGmIdToken = useCallback(async () => {
      const user = auth.currentUser;
      if (!user) throw new Error("You must be signed in as GM.");
      return user.getIdToken();
    }, []);

    async function handleGenerateSingleAi() {
      const hasGm = Boolean(solutionText && solutionText.trim());
      const hasPublishedAi = Boolean(currentAiSolution && currentAiSolution.trim());

      if (hasGm || hasPublishedAi || solutionUrl.trim()) {
        setMsg("⚠️ A published explanation already exists. Clear it first to generate a new draft.");
        return;
      }

      if (editingId && draftsByQuestionId.has(editingId) && !confirm("Replace the existing private draft?")) return;
      const currentTags = tagsText.split(",").map((s) => s.trim()).filter(Boolean);
      const resolvedAiLoc = resolveEffectiveSingleAiScope({
        tags: currentTags,
        locationsOrIndex: tagToLocationsMap,
        scopeMode: singleScopeMode,
        manualLocationOrder: manualLocOrder,
      });

      if (!resolvedAiLoc.ok) {
        setMsg(`⚠️ ${resolvedAiLoc.message}`);
        return;
      }

      const effectiveSingleLocOrder = resolvedAiLoc.locationOrder;

      setIsSingleGenerating(true);
      setMsg("⏳ Generating private AI draft...");

      try {
        const questionDataToSolve: QuestionDoc = {
          id: editingId || "temp_id",
          title: title || "Untitled",
          promptContent: stringToContentBlocks(promptString),
          choicesContent: choices.map((c) => ({ content: stringToContentBlocks(c) })),
          correctIndex,
          tags: currentTags,
          timeLimit: Number(qMinutes) * 60 + Number(qSeconds),
          order: order ? Number(order) : undefined,
          groupId: groupId.trim() || undefined,
        };

        const result = await generateAiSolutionForQuestion({
          question: questionDataToSolve,
          locationOrder: effectiveSingleLocOrder,
          getIdToken: getGmIdToken,
        });

        if (editingId) {
          const draftDoc = buildDraftFromAiResult(
            questionDataToSolve,
            result,
            Date.now(),
            serverTimestamp()
          );
          await setDoc(doc(db, EXPLANATION_DRAFTS_COLLECTION, editingId), draftDoc);
          setDraftsByQuestionId((prev) => {
            const next = new Map(prev);
            next.set(editingId, { ...draftDoc, updatedAt: Date.now() });
            return next;
          });
          setMsg(
            result.isDiscrepancy
              ? "⚠️ Private draft saved. Discrepancy detected — review in Explanations before publishing."
              : "✅ Private draft saved! Review and publish from here or the Explanations tab."
          );
        } else {
          setUnsavedDraftPreview(buildDraftFromAiResult(questionDataToSolve, result, Date.now(), serverTimestamp()));
          setMsg("✅ Preview generated (save the question first to store a private draft).");
        }
      } catch (err: any) {
        setMsg(`❌ Error generating AI draft: ${err.message || err}`);
      } finally {
        setIsSingleGenerating(false);
      }
    }

    async function handlePublishActiveDraft() {
      if (!editingId) return;
      const draft = draftsByQuestionId.get(editingId);
      const question = allQuestions.find((q) => q.id === editingId);
      if (!draft || !question) return;

      const patchResult = buildPublishPatch(question, draft, serverTimestamp());
      if (!patchResult.ok) {
        setMsg(`⚠️ ${patchResult.message}`);
        return;
      }

      try {
        if (solutionText.trim() || solutionUrl.trim() || currentAiSolution.trim()) {
          setMsg("Check the existing solution before publishing.");
          return;
        }
        await publishExplanation(db, draft, draft);
      } catch (err: any) {
        setMsg(`❌ Could not publish draft (draft kept intact): ${err.message || err}`);
        return;
      }

      setAllQuestions((prev) =>
        prev.map((q) =>
          q.id === editingId ? ({ ...q, ...patchResult.patch, updatedAt: Date.now() } as QuestionDoc) : q
        )
      );
      if (draft.origin === "manual") {
        setSolutionText(draft.text);
      } else {
        setCurrentAiSolution(draft.text);
      }

      setDraftsByQuestionId(prev => {
        const next = new Map(prev);
        next.delete(editingId);
        return next;
      });
      setMsg("✅ Draft published to students.");
    }

    async function handleDiscardActiveDraft() {
      if (!editingId || !draftsByQuestionId.has(editingId)) return;
      try {
        await deleteDoc(doc(db, EXPLANATION_DRAFTS_COLLECTION, editingId));
        setDraftsByQuestionId((prev) => {
          const next = new Map(prev);
          next.delete(editingId);
          return next;
        });
        setMsg("🗑️ Private draft discarded.");
      } catch (err: any) {
        setMsg(`Error discarding draft: ${err.message || err}`);
      }
    }

    async function handleClearSingleAi() {
      setCurrentAiSolution("");
      if (editingId) {
        try {
          await updateDoc(doc(db, "questions", editingId), {
            aiSolution: null,
            updatedAt: serverTimestamp(),
          });
          setAllQuestions((prev) =>
            prev.map((q) => (q.id === editingId ? { ...q, aiSolution: undefined } : q))
          );
          setMsg("🗑️ AI Solution cleared. You can generate a new one now.");
        } catch (err: any) {
          setMsg(`Error clearing: ${err.message || err}`);
        }
      } else {
        setMsg("AI Solution field cleared.");
      }
    }

    // ==================================================================================
    // ⚡ BATCH QUESTION SELECTION & AI GENERATION QUEUE
    // ==================================================================================
    function toggleSelectQuestion(id: string) {
      setSelectedQIds((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });
    }

    function selectAllVisible() {
      const ids = visibleQuestions.map((q) => q.id).filter(Boolean) as string[];
      setSelectedQIds(new Set(ids));
    }

    function deselectAll() {
      setSelectedQIds(new Set());
    }

    function startBatchGeneration() {
      const selectedSet = selectedQIds;
      const targetQuestions = allQuestions
        .filter((q) => q.id && selectedSet.has(q.id))
        .sort((a, b) => {
          if (a.groupId && b.groupId && a.groupId === b.groupId) {
            if (a.order != null && b.order != null && a.order !== b.order) {
              return a.order - b.order;
            }
          }
          const comp = (a.title || "").localeCompare(b.title || "", undefined, {
            numeric: true,
            sensitivity: "base",
          });
          if (comp !== 0) return comp;
          return (a.order ?? 0) - (b.order ?? 0);
        });

      if (targetQuestions.length === 0) {
        setMsg("⚠️ No questions selected for batch AI generation.");
        return;
      }

      setIsBatchModalOpen(true);
      setBatchRunning(true);
      setBatchStats({
        total: targetQuestions.length,
        processed: 0,
        generated: 0,
        skipped: 0,
        alreadyHasDraft: 0,
        ambiguousSkipped: 0,
        discrepancies: 0,
        errors: 0,
        fatalErrorMessage: "",
        currentTitle: "",
        currentStatus: "Starting private draft queue...",
        isComplete: false,
      });

      const controller = new AbortController();
      abortControllerRef.current = controller;

      void runExplanationBatch({
        targets: targetQuestions,
        existingDraftQuestionIds: new Set(draftsByQuestionId.keys()),
        locationsOrIndex: tagToLocationsMap,
        autoDetect: batchAutoDetectLoc,
        fallbackLocationOrder: batchLocOrder,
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
          const draftDoc = buildDraftFromAiResult(
            question,
            result,
            Date.now(),
            serverTimestamp()
          );
          await saveNewBatchDraft(db, draftDoc);
          setDraftsByQuestionId((prev) => {
            const next = new Map(prev);
            next.set(qId, { ...draftDoc, updatedAt: Date.now() });
            return next;
          });
        },
        onProgress: (stats) => {
          setBatchStats({
            total: stats.total,
            processed: stats.processed,
            generated: stats.generated,
            skipped: stats.skipped,
            alreadyHasDraft: stats.alreadyHasDraft,
            ambiguousSkipped: stats.ambiguousSkipped,
            discrepancies: stats.discrepancies,
            errors: stats.errors,
            fatalErrorMessage: stats.fatalErrorMessage || "",
            currentTitle: stats.currentTitle,
            currentStatus: stats.currentStatus,
            isComplete: stats.isComplete,
          });
        },
      }).finally(() => {
        setBatchRunning(false);
      });
    }

    function stopBatchGeneration() {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
      setBatchRunning(false);
    }

    const hasAnyExistingAnswer = Boolean(solutionText?.trim() || currentAiSolution?.trim());
  
    return (
      <>
        <QuestionBatchImporter />
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6 bg-white dark:bg-gray-800 dark:text-gray-100 p-6 rounded-xl border dark:border-gray-700 shadow-sm transition-colors">
        {/* FORM SIDE */}
        <div className="space-y-4">
          <div className="flex justify-between items-center">
            <h2 className="text-xl font-bold">{editingId ? "✏️ Edit Mode" : "📝 New Question"}</h2>
          </div>
  
          {msg && <div className="text-center bg-blue-50 dark:bg-blue-900/30 p-2 rounded text-blue-800 dark:text-blue-200 font-bold text-sm">{msg}</div>}
          
          <Input label="Internal Title" value={title} onChange={(e:any) => setTitle(e.target.value)} />
          
          <Input 
             label="Prompt (Supports Text, $LaTeX$, and ![img](url))"
             value={promptString} 
             onChange={(e:any) => setPromptString(e.target.value)} 
             isTextarea={true}
          />
          
          {promptString && (
             <div className="mt-2 p-3 bg-gray-50 dark:bg-gray-900 border dark:border-gray-700 rounded-lg">
               <span className="font-bold text-[10px] uppercase text-gray-600 dark:text-gray-300 block mb-2">Prompt Preview:</span>
               <div className="leading-relaxed text-lg font-serif text-gray-800 dark:text-gray-200 text-center">
                 {renderContent(promptPreview, true)}
               </div>
             </div>
          )}
          
          <div className="grid grid-cols-2 gap-3 bg-gray-50 dark:bg-gray-700/50 p-3 rounded-xl border dark:border-gray-700">
            {choices.map((c, i) => (
              <div key={i}>
                <label className="text-[10px] font-bold uppercase flex justify-between px-1 mb-1 cursor-pointer items-center">
                  <span>Option {i + 1}</span>
                  <input type="radio" name="correct-choice" checked={correctIndex === i} onChange={() => setCorrectIndex(i)} />
                </label>
                <input 
                  className={`input w-full text-sm transition-all ${correctIndex === i ? 'border-green-500 bg-green-50 dark:bg-green-900/20 ring-1 ring-green-500' : 'dark:border-gray-600'}`}
                  value={c}
                  onChange={(e) => { const copy = [...choices]; copy[i] = e.target.value; setChoices(copy); }}
                  placeholder={`Answer ${i+1}`}
                />
                {c && (
                  <div className="text-xs text-blue-600 dark:text-blue-300 mt-2 p-2 bg-white dark:bg-gray-800 rounded border dark:border-gray-600">
                    {renderContent(choicesPreview[i])}
                  </div>
                )}
              </div>
            ))}
          </div>

          <div>
            <Input label="Tags (comma sep)" value={tagsText} onChange={(e:any) => setTagsText(e.target.value)} placeholder="e.g. algebra, functions" />
          </div>

          {availableTags.length > 0 && (
            <div className="-mt-1 bg-gray-50 dark:bg-gray-900/60 p-2.5 rounded-lg border dark:border-gray-700/80 space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-[10px] font-bold uppercase tracking-wider text-gray-500 dark:text-gray-400">
                  Active Question Tags ({availableTags.length}) — Click to toggle:
                </span>
              </div>
              <div className="flex flex-wrap gap-1 max-h-24 overflow-y-auto custom-scrollbar">
                {availableTags.map((t) => {
                  const active = tagsText.split(",").map(s => s.trim().toLowerCase()).includes(t.toLowerCase());
                  return (
                    <button
                      key={t}
                      type="button"
                      onClick={() => {
                        const current = tagsText.split(",").map(s => s.trim()).filter(Boolean);
                        if (active) {
                          setTagsText(current.filter(x => x.toLowerCase() !== t.toLowerCase()).join(", "));
                        } else {
                          setTagsText([...current, t].join(", "));
                        }
                      }}
                      className={`px-2 py-0.5 rounded-full text-[11px] font-mono transition-all ${
                        active
                          ? "bg-indigo-600 text-white font-bold shadow-xs"
                          : "bg-white dark:bg-gray-800 hover:bg-indigo-50 dark:hover:bg-indigo-950/40 text-gray-700 dark:text-gray-300 border dark:border-gray-700"
                      }`}
                    >
                      {active ? "✓ " : "+ "}{t} ({tagCountMap.get(t)})
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="grid grid-cols-2 gap-4">
            <Input type="number" label="Order" value={order} onChange={(e:any) => setOrder(e.target.value)} placeholder="1" />
            <Input label="Group ID (para encadenar)" value={groupId} onChange={(e:any) => setGroupId(e.target.value)} placeholder="ej. ejercicio_derivadas_01" />
          </div>

          {/* SOLUTION & WALKTHROUGH SECTION */}
          <div className="space-y-3 bg-indigo-50/60 dark:bg-indigo-950/20 p-3.5 rounded-xl border border-indigo-100 dark:border-indigo-900/50">
             <div className="flex items-center justify-between">
               <span className="text-xs font-bold text-indigo-900 dark:text-indigo-300 uppercase">
                 💡 Solution & Walkthrough
               </span>
               {solutionText.trim() ? (
                 <span className="text-[10px] bg-purple-100 dark:bg-purple-900/50 text-purple-700 dark:text-purple-300 px-2 py-0.5 rounded-full font-bold">
                   👑 GM Solution Active
                 </span>
               ) : currentAiSolution.trim() ? (
                 <span className="text-[10px] bg-indigo-100 dark:bg-indigo-900/50 text-indigo-700 dark:text-indigo-300 px-2 py-0.5 rounded-full font-bold">
                   ⚡ AI Solution Stored
                 </span>
               ) : (
                 <span className="text-[10px] bg-gray-100 dark:bg-gray-800 text-gray-500 px-2 py-0.5 rounded-full font-bold">
                   ⚪ No Solution Yet
                 </span>
               )}
             </div>

             <Input 
               label="Video / Image / Link URL" 
               value={solutionUrl} 
               onChange={(e:any) => setSolutionUrl(e.target.value)} 
               placeholder="https://youtube.com/watch?v=... o URL de imagen/GeoGebra" 
             />

             {/* Manual GM Solution */}
             <div>
                <label className="text-[10px] font-bold uppercase text-gray-500 dark:text-gray-400 mb-1 block">
                  👑 Manual GM Solution (Always overrides AI)
                </label>
                <textarea
                  className="input w-full text-xs font-mono dark:bg-gray-800"
                  rows={2}
                  value={solutionText}
                  onChange={(e) => setSolutionText(e.target.value)}
                  placeholder="Manual step-by-step explanation (takes absolute priority over AI)..."
                />
             </div>

             {/* AI Solution (Editable + Generatable) */}
             <div className="pt-2 border-t border-indigo-200/60 dark:border-indigo-900/40 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <label className="text-[10px] font-bold uppercase text-indigo-800 dark:text-indigo-300">
                      🤖 AI Solution (Editable)
                    </label>
                    {(() => {
                      const curTags = tagsText.split(",").map((s) => s.trim()).filter(Boolean);
                      const locInfo = getQuestionLocation({ tags: curTags });
                      if (locInfo.isAmbiguous) {
                        const locNames = locInfo.matchedLocations.map((l) => l.name).join(", ");
                        return (
                          <span
                            className="text-[10px] bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 px-2 py-0.5 rounded-full font-bold border border-amber-300 dark:border-amber-800"
                            title={`Multiple matching locations: ${locInfo.conflicts.join("; ")}`}
                          >
                            ⚠️ Multiple locations: {locNames}
                          </span>
                        );
                      }
                      if (locInfo.locationOrder !== null) {
                        return (
                          <span className="text-[10px] bg-indigo-100 dark:bg-indigo-900/50 text-indigo-700 dark:text-indigo-300 px-2 py-0.5 rounded-full font-bold">
                            📍 Tag Unit: Loc {locInfo.locationOrder} ({locInfo.locationName})
                          </span>
                        );
                      }
                      return (
                        <span className="text-[10px] bg-gray-100 dark:bg-gray-800 text-gray-400 px-2 py-0.5 rounded-full font-bold">
                          ⚪ Unassigned Unit (Universal)
                        </span>
                      );
                    })()}
                  </div>

                  <div className="flex items-center gap-1.5">
                    <span className="text-[10px] text-gray-500 dark:text-gray-400">Curriculum Scope:</span>
                    {(() => {
                      const curTags = tagsText.split(",").map((s) => s.trim()).filter(Boolean);
                      const autoScope = resolveEffectiveSingleAiScope({
                        tags: curTags,
                        locationsOrIndex: tagToLocationsMap,
                        scopeMode: "auto",
                        manualLocationOrder: null,
                      });
                      const autoLabel =
                        autoScope.source === "ambiguous"
                          ? "Auto (Multiple — choose scope)"
                          : autoScope.locationOrder !== null
                            ? `Auto (Loc ${autoScope.locationOrder})`
                            : "Auto (Universal)";
                      const selectValue =
                        singleScopeMode === "auto"
                          ? ""
                          : manualLocOrder === null
                            ? "universal"
                            : String(manualLocOrder);

                      return (
                        <select
                          value={selectValue}
                          onChange={(e) => {
                            const val = e.target.value;
                            if (val === "") {
                              setSingleScopeMode("auto");
                              setManualLocOrder(null);
                            } else if (val === "universal") {
                              setSingleScopeMode("manual");
                              setManualLocOrder(null);
                            } else {
                              setSingleScopeMode("manual");
                              setManualLocOrder(Number(val));
                            }
                          }}
                          className="text-xs py-0.5 px-1.5 rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 dark:text-gray-200"
                        >
                          <option value="">{autoLabel}</option>
                          <option value="universal">Universal (Topics 1–16)</option>
                          {IB_MATH_AA_HL_SYLLABUS.map((t) => (
                            <option key={t.number} value={t.number}>
                              Loc {t.number}: {t.title.slice(0, 22)}... (1–{t.number})
                            </option>
                          ))}
                        </select>
                      );
                    })()}
                  </div>
                </div>

                <textarea
                  className="input w-full text-xs font-mono dark:bg-gray-800 border-indigo-200 dark:border-indigo-900"
                  rows={3}
                  value={currentAiSolution}
                  onChange={(e) => setCurrentAiSolution(e.target.value)}
                  placeholder="No AI solution generated yet. Click 'Generate AI Solution' below or type/paste one..."
                />

                <div className="flex items-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={handleGenerateSingleAi}
                    disabled={isSingleGenerating || hasAnyExistingAnswer}
                    title={
                      hasAnyExistingAnswer
                        ? "An answer already exists. Erase text or click 'Clear AI Solution' first to generate a new one."
                        : "Generate a step-by-step AI explanation using curriculum constraints"
                    }
                    className="flex-1 px-3 py-2 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg font-bold text-xs transition-all disabled:opacity-40 disabled:cursor-not-allowed flex items-center justify-center gap-1.5 shadow-sm"
                  >
                    {isSingleGenerating ? (
                      <>
                        <span className="animate-spin text-sm">⏳</span>
                        <span>Generating Private Draft...</span>
                      </>
                    ) : (
                      <>
                        <span>⚡</span>
                        <span>Generate Private AI Draft</span>
                      </>
                    )}
                  </button>

                  <button
                    type="button"
                    onClick={handleClearSingleAi}
                    disabled={!currentAiSolution.trim() || isSingleGenerating}
                    title="Clear the published AI solution to re-enable generation"
                    className="px-3 py-2 bg-gray-200 hover:bg-red-100 hover:text-red-700 dark:bg-gray-700 dark:hover:bg-red-900/40 dark:hover:text-red-300 text-gray-700 dark:text-gray-200 rounded-lg font-bold text-xs transition-all disabled:opacity-40 disabled:cursor-not-allowed shrink-0"
                  >
                    🗑️ Clear Published AI
                  </button>
                </div>

                {editingId && draftsByQuestionId.has(editingId) && (() => {
                  const activeDraft = draftsByQuestionId.get(editingId)!;
                  const editingQuestion = allQuestions.find((q) => q.id === editingId) || null;
                  const stale = isDraftStaleForQuestion(activeDraft, editingQuestion);
                  return (
                    <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-800 space-y-2 text-[11px]">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-bold text-amber-900 dark:text-amber-200">
                          Private Draft Ready{activeDraft.isDiscrepancy ? " (Needs Review — Discrepancy)" : ""}
                          {stale ? " • Question Edited" : ""}
                        </span>
                        {activeDraft.model && (
                          <span className="font-mono text-[10px] text-amber-800 dark:text-amber-300">
                            Model: {activeDraft.model}
                          </span>
                        )}
                      </div>
                      <p className="text-gray-700 dark:text-gray-300 line-clamp-3 whitespace-pre-wrap">
                        {activeDraft.text}
                      </p>
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={handlePublishActiveDraft}
                          disabled={stale || activeDraft.isDiscrepancy}
                          title={stale || activeDraft.isDiscrepancy ? "Open Explanations to review this draft" : undefined}
                          className="px-2.5 py-1 rounded bg-emerald-600 hover:bg-emerald-500 text-white font-bold disabled:opacity-40"
                        >
                          Publish Draft
                        </button>
                        {onSwitchToExplanations && (
                          <button
                            type="button"
                            onClick={onSwitchToExplanations}
                            className="px-2.5 py-1 rounded bg-indigo-600 hover:bg-indigo-500 text-white font-bold"
                          >
                            Review in Explanations
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={handleDiscardActiveDraft}
                          className="px-2.5 py-1 rounded bg-gray-200 hover:bg-red-100 text-gray-800 hover:text-red-700 dark:bg-gray-700 dark:text-gray-200 font-bold"
                        >
                          Discard Draft
                        </button>
                      </div>
                    </div>
                  );
                })()}

                {!editingId && unsavedDraftPreview && (
                  <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-800 space-y-1 text-[11px]">
                    <div className="font-bold text-amber-900 dark:text-amber-200">
                      Unsaved Preview (not published to students)
                    </div>
                    <p className="text-gray-700 dark:text-gray-300 whitespace-pre-wrap max-h-32 overflow-y-auto">
                      {unsavedDraftPreview.text}
                    </p>
                  </div>
                )}

                {hasAnyExistingAnswer && (
                  <p className="text-[10px] text-gray-500 dark:text-gray-400 italic">
                    ℹ️ Published explanation exists ({solutionText.trim() ? "GM manual" : "AI published"}). Clear it to generate a new private draft.
                  </p>
                )}
             </div>
          </div>

          <div className="flex gap-2 bg-blue-50 dark:bg-blue-900/20 p-3 rounded-xl border border-blue-100 dark:border-blue-800">
             <div className="flex-1">
                <label className="text-[10px] font-bold uppercase text-blue-800 dark:text-blue-300">Min</label>
                <input type="number" min="0" value={qMinutes} onChange={(e)=>setQMinutes(Number(e.target.value))} className="input w-full" />
             </div>
             <div className="flex-1">
                <label className="text-[10px] font-bold uppercase text-blue-800 dark:text-blue-300">Sec</label>
                <input type="number" min="0" max="59" value={qSeconds} onChange={(e)=>setQSeconds(Number(e.target.value))} className="input w-full" />
             </div>
             <div className="flex items-end pb-2 text-xs font-bold text-blue-600 dark:text-blue-400">
                Total: {(Number(qMinutes)*60) + Number(qSeconds)}s
             </div>
          </div>
          
          <div className="flex gap-2 pt-2 border-t dark:border-gray-700">
              <button disabled={isSingleGenerating} onClick={saveQuestion} className="btn-primary flex-1 bg-black text-white hover:bg-gray-800 dark:bg-white dark:text-black dark:hover:bg-gray-200 py-3 rounded-lg font-bold text-base">
                {editingId ? "Update & Save" : "Create Question"}
              </button>
              {editingId && (
                <button onClick={resetForm} className="px-4 py-2 bg-gray-200 dark:bg-gray-700 rounded font-bold hover:bg-gray-300 dark:hover:bg-gray-600 dark:text-white">
                  Cancel
                </button>
              )}
          </div>
        </div>
  
        {/* LIST SIDE */}
        <div className="space-y-3 border-l dark:border-gray-700 pl-4 h-[80vh] flex flex-col">
          {/* Tag fetch & Filter header */}
          <div className="bg-gray-100 dark:bg-gray-700/60 p-3 rounded-xl space-y-2 border border-gray-200 dark:border-gray-600">
            <div className="flex justify-between items-center">
              <h3 className="font-bold text-xs uppercase text-gray-600 dark:text-gray-300 flex items-center gap-1.5">
                <span>🏷️</span>
                <span>Question Filter & Search</span>
              </h3>
              <span className="text-[10px] text-gray-500 dark:text-gray-400 font-mono">
                {visibleQuestions.length} shown of {allQuestions.length} in DB
              </span>
            </div>

            {/* Alphabetical Tag Dropdown */}
            <div>
              <select
                className="input w-full text-xs dark:bg-gray-800 dark:border-gray-600 dark:text-white"
                value={selectedDropdownTag}
                onChange={(e) => {
                  const val = e.target.value;
                  setSelectedDropdownTag(val);
                  setDbTagSearch(val);
                }}
              >
                <option value="">-- All Questions ({allQuestions.length} in Database) --</option>
                {availableTags.map((tag) => {
                  const cnt = tagCountMap.get(normalizeTag(tag)) || 0;
                  return (
                    <option key={tag} value={tag}>
                      🏷️ {tag} ({cnt} question{cnt === 1 ? "" : "s"})
                    </option>
                  );
                })}
              </select>
            </div>

            {/* Manual Tag Input with quick clear */}
            <div className="flex gap-2">
              <input
                className="input flex-1 text-xs dark:bg-gray-800 dark:border-gray-600 dark:text-white"
                placeholder="Type tag to filter (or empty for all)..."
                value={dbTagSearch}
                onChange={(e) => {
                  const val = e.target.value;
                  setDbTagSearch(val);
                  const matched = availableTags.find((t) => t.toLowerCase() === val.trim().toLowerCase());
                  setSelectedDropdownTag(matched || "");
                }}
              />
              {dbTagSearch && (
                <button
                  type="button"
                  onClick={() => {
                    setDbTagSearch("");
                    setSelectedDropdownTag("");
                  }}
                  className="bg-gray-200 hover:bg-gray-300 dark:bg-gray-700 dark:hover:bg-gray-600 text-gray-700 dark:text-gray-200 px-3 py-1.5 rounded-lg text-xs font-bold shrink-0 transition-colors"
                >
                  Clear Tag
                </button>
              )}
            </div>

            {/* Debounced search filter */}
            <input
              className="input w-full text-xs dark:bg-gray-800 dark:border-gray-600 dark:text-white"
              placeholder={
                (selectedDropdownTag || dbTagSearch).trim()
                  ? `🔍 Search within tag '${selectedDropdownTag || dbTagSearch}'...`
                  : "🔍 Search title, prompt text, LaTeX, or solution..."
              }
              value={localFilter}
              onChange={(e) => setLocalFilter(e.target.value)}
            />

            {/* Active Filters Bar */}
            {(selectedDropdownTag || dbTagSearch || localFilter) && (
              <div className="flex items-center justify-between bg-indigo-50/80 dark:bg-indigo-950/40 px-2.5 py-1.5 rounded-lg border border-indigo-200 dark:border-indigo-900/60 text-xs">
                <div className="flex items-center gap-1.5 flex-wrap text-indigo-900 dark:text-indigo-200">
                  <span className="font-bold text-[10px] uppercase text-indigo-800 dark:text-indigo-300">Active:</span>
                  {(selectedDropdownTag || dbTagSearch) && (
                    <span className="bg-indigo-600 text-white px-2 py-0.5 rounded-full text-[10px] font-bold flex items-center gap-1">
                      <span>🏷️ {selectedDropdownTag || dbTagSearch}</span>
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedDropdownTag("");
                          setDbTagSearch("");
                        }}
                        className="hover:text-red-200 text-xs font-bold ml-0.5"
                        title="Remove tag filter"
                      >
                        ×
                      </button>
                    </span>
                  )}
                  {localFilter && (
                    <span className="bg-purple-600 text-white px-2 py-0.5 rounded-full text-[10px] font-bold flex items-center gap-1">
                      <span>🔍 &ldquo;{localFilter}&rdquo;</span>
                      <button
                        type="button"
                        onClick={() => {
                          setLocalFilter("");
                          setDebouncedFilter("");
                        }}
                        className="hover:text-red-200 text-xs font-bold ml-0.5"
                        title="Clear search text"
                      >
                        ×
                      </button>
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  onClick={loadAllQuestions}
                  className="text-[10px] font-bold text-indigo-700 dark:text-indigo-300 hover:underline shrink-0 ml-2"
                >
                  Clear All
                </button>
              </div>
            )}
          </div>

          {/* BATCH SELECTION & ACTION TOOLBAR */}
          {visibleQuestions.length > 0 && (
            <div className="bg-indigo-50/70 dark:bg-indigo-950/30 p-2.5 rounded-xl border border-indigo-200/80 dark:border-indigo-900/60 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={selectAllVisible}
                    className="text-[11px] font-bold px-2 py-1 bg-white dark:bg-gray-800 border dark:border-gray-600 rounded text-gray-700 dark:text-gray-200 hover:bg-gray-50"
                  >
                    Select All ({visibleQuestions.length})
                  </button>
                  {selectedQIds.size > 0 && (
                    <button
                      type="button"
                      onClick={deselectAll}
                      className="text-[11px] font-bold px-2 py-1 bg-gray-200 dark:bg-gray-700 rounded text-gray-700 dark:text-gray-200 hover:bg-gray-300"
                    >
                      Deselect
                    </button>
                  )}
                  <span className="text-xs font-black text-indigo-700 dark:text-indigo-300 ml-1">
                    {selectedQIds.size} selected
                  </span>
                </div>

                {/* Batch Scope Selector */}
                <div className="flex items-center gap-1">
                  <span className="text-[10px] font-bold text-gray-600 dark:text-gray-300">
                    {batchAutoDetectLoc ? "Fallback Scope:" : "Scope:"}
                  </span>
                  <select
                    value={batchLocOrder ?? ""}
                    onChange={(e) => setBatchLocOrder(e.target.value ? Number(e.target.value) : null)}
                    className="text-[11px] py-1 px-1.5 rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 dark:text-white"
                  >
                    <option value="">Universal (Topics 1–16)</option>
                    {IB_MATH_AA_HL_SYLLABUS.map((t) => (
                      <option key={t.number} value={t.number}>
                        Loc {t.number}: {t.title.slice(0, 18)}...
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Tag Auto-detection Toggle */}
              <div className="flex items-center justify-between pt-1 border-t border-indigo-200/60 dark:border-indigo-900/40">
                <label className="flex items-center gap-1.5 text-[11px] font-bold text-indigo-900 dark:text-indigo-200 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={batchAutoDetectLoc}
                    onChange={(e) => setBatchAutoDetectLoc(e.target.checked)}
                    className="rounded border-gray-300 text-indigo-600 focus:ring-indigo-500 w-3.5 h-3.5"
                  />
                  <span>Auto-detect Unit per Question from Tags (Recommended)</span>
                </label>
                <span className="text-[10px] text-gray-500 dark:text-gray-400">
                  {batchAutoDetectLoc ? "Strict syllabus bounds per tag" : "Uniform syllabus bounds"}
                </span>
              </div>

              {/* Batch Generate Button */}
              <button
                type="button"
                onClick={startBatchGeneration}
                disabled={selectedQIds.size === 0 || batchRunning}
                className="w-full bg-gradient-to-r from-indigo-600 to-purple-600 hover:from-indigo-500 hover:to-purple-500 disabled:opacity-40 disabled:cursor-not-allowed text-white font-bold py-2 px-3 rounded-lg text-xs shadow transition-all flex items-center justify-center gap-1.5"
              >
                <span>⚡</span>
                <span>Batch Generate AI Answers for Selected ({selectedQIds.size})</span>
              </button>
              <div className="text-[10px] text-gray-500 dark:text-gray-400 text-center">
                🛡️ Strictly skips questions with existing solutions • Paced at 3.5s per request
              </div>
            </div>
          )}
  
          {/* QUESTIONS SCROLLABLE LIST */}
          <div className="space-y-2 overflow-y-auto pr-2 flex-1 custom-scrollbar">
            {isLoadingQuestions && (
              <div className="py-8 text-center text-xs text-gray-500 dark:text-gray-400 font-bold animate-pulse">
                ⏳ Loading questions database...
              </div>
            )}

            {visibleQuestions.length === 0 && !isLoadingQuestions && (
              <div className="py-12 px-4 text-center text-gray-500 dark:text-gray-400 space-y-2 bg-gray-50/50 dark:bg-gray-800/30 rounded-xl border border-dashed border-gray-300 dark:border-gray-700 my-2">
                <div className="text-3xl">📭</div>
                <div className="font-bold text-sm text-gray-700 dark:text-gray-300">
                  {allQuestions.length === 0 ? "Question Pool is Empty" : "No Questions Match Filter"}
                </div>
                <p className="text-xs max-w-xs mx-auto leading-relaxed">
                  {allQuestions.length === 0
                    ? "Create your first question using the form on the left or the batch importer above."
                    : `No questions match tag '${selectedDropdownTag || dbTagSearch || "none"}' or search '${debouncedFilter}'. Click below to reset.`}
                </p>
                {(selectedDropdownTag || dbTagSearch || debouncedFilter) && (
                  <button
                    type="button"
                    onClick={loadAllQuestions}
                    className="mt-2 px-3 py-1.5 bg-black text-white dark:bg-white dark:text-black rounded-lg text-xs font-bold hover:opacity-80 transition-opacity"
                  >
                    🌐 Clear Filters & Show All ({allQuestions.length})
                  </button>
                )}
              </div>
            )}
            {visibleQuestions.map((q) => {
              const isSelected = q.id ? selectedQIds.has(q.id) : false;
              const hasGm = Boolean(q.solutionText && q.solutionText.trim());
              const hasAi = Boolean(q.aiSolution && q.aiSolution.text && q.aiSolution.text.trim());

              return (
                <div 
                  key={q.id} 
                  id={q.id ? `question-card-${q.id}` : undefined}
                  onClick={() => loadQuestionToEdit(q)} 
                  className={`p-3 border rounded-lg cursor-pointer transition-all flex items-start gap-2.5 
                          ${editingId === q.id 
                              ? 'bg-blue-50 border-blue-500 ring-2 ring-blue-500 dark:bg-blue-900/30 dark:border-blue-400' 
                              : isSelected
                              ? 'bg-indigo-50/70 border-indigo-400 dark:bg-indigo-950/40 dark:border-indigo-700'
                              : 'dark:border-gray-600 hover:bg-blue-50 dark:hover:bg-blue-900/20'}`
                  }
                >
                  {/* Selection Checkbox */}
                  <input
                    type="checkbox"
                    checked={isSelected}
                    onChange={(e) => {
                      e.stopPropagation();
                      if (q.id) toggleSelectQuestion(q.id);
                    }}
                    className="w-4 h-4 rounded border-gray-300 text-indigo-600 focus:ring-indigo-500 cursor-pointer mt-1 shrink-0"
                  />

                  <div className="overflow-hidden flex-1 min-w-0">
                    <div className="font-bold text-sm truncate dark:text-gray-100 flex items-center">
                      {!q.promptContent && <span title="Legacy Question" className="text-yellow-500 mr-2">⚠️</span>}
                      {q.title ? q.title : "Untitled Question"}
                    </div>
                    <div className="text-xs text-gray-500 dark:text-gray-400 truncate mt-1">{getQuestionDisplayText(q)}</div>
                    <div className="text-xs text-gray-400 flex flex-wrap items-center gap-1.5 mt-2">
                      {/* Interactive Tag Badges */}
                      {(q.tags || []).map((t) => (
                        <button
                          key={t}
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            loadByTag(t);
                          }}
                          className="bg-gray-100 hover:bg-indigo-100 dark:bg-gray-700 dark:hover:bg-indigo-950/60 text-gray-700 dark:text-gray-300 hover:text-indigo-700 dark:hover:text-indigo-300 px-1.5 py-0.5 rounded-full font-mono text-[10px] transition-colors border border-transparent hover:border-indigo-300 dark:hover:border-indigo-700"
                          title={`Click to filter by tag '${t}'`}
                        >
                          #{t}
                        </button>
                      ))}
                      {(!q.tags || q.tags.length === 0) && (
                        <span className="text-[10px] text-gray-400 italic">no tags</span>
                      )}
                      {(() => {
                        const locInfo = getQuestionLocation(q);
                        if (locInfo.isAmbiguous) {
                          const locNames = locInfo.matchedLocations.map((l) => l.name).join(", ");
                          return (
                            <span
                              className="bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border border-amber-300 dark:border-amber-800 px-1.5 py-0.2 rounded-full font-bold text-[10px]"
                              title={`Shared tag / multiple locations: ${locInfo.conflicts.join("; ")}`}
                            >
                              ⚠️ {locInfo.sharedTagConflicts.length > 0 ? `Shared tag: ${locNames}` : `Locations: ${locNames}`}
                            </span>
                          );
                        }
                        if (locInfo.locationOrder !== null) {
                          return (
                            <span className="bg-indigo-50 dark:bg-indigo-900/40 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800 px-1.5 py-0.2 rounded-full font-bold text-[10px]">
                              📍 Loc {locInfo.locationOrder}: {locInfo.locationName}
                            </span>
                          );
                        }
                        return (
                          <span className="bg-gray-100 dark:bg-gray-800 text-gray-400 px-1.5 py-0.2 rounded-full text-[10px]">
                            ⚪ Unassigned Loc
                          </span>
                        );
                      })()}
                      <span className="font-bold text-blue-500 dark:text-blue-400 text-[10px]">⏱ {q.timeLimit || 30}s</span>
                      {hasGm && (
                        <span className="bg-purple-100 dark:bg-purple-950/60 text-purple-700 dark:text-purple-300 border border-purple-300 dark:border-purple-800 px-1.5 py-0.2 rounded-full font-bold text-[10px]">
                          👑 GM Sol
                        </span>
                      )}
                      {!hasGm && hasAi && (
                        <span className="bg-indigo-100 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 border border-indigo-300 dark:border-indigo-800 px-1.5 py-0.2 rounded-full font-bold text-[10px]">
                          ⚡ AI Sol
                        </span>
                      )}
                      {!hasGm && !hasAi && (
                        <span className="bg-gray-100 dark:bg-gray-800 text-gray-400 px-1.5 py-0.2 rounded-full font-bold text-[10px]">
                          No Sol
                        </span>
                      )}
                    </div>
                  </div>
                  <button 
                    onClick={(e) => { e.stopPropagation(); if(q.id) deleteQuestion(q.id); }}
                    className="text-red-300 hover:text-red-600 dark:text-red-400 dark:hover:text-red-300 font-bold px-2 py-1"
                  >✕</button>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* ================================================================================== */}
      {/* 🚀 BATCH AI PROGRESS MODAL WITH QUEUE & SAFE RATE-LIMIT PACING */}
      {/* ================================================================================== */}
      {isBatchModalOpen && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-2xl shadow-2xl max-w-lg w-full p-6 space-y-5">
            {/* Header */}
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span className="text-2xl">⚡</span>
                <div>
                  <h3 className="font-bold text-base text-gray-900 dark:text-gray-100">
                    Batch AI Solution Generator
                  </h3>
                  <p className="text-xs text-gray-500 dark:text-gray-400">
                    Queue processing with safe 3.5s delay to protect API limits
                  </p>
                </div>
              </div>
              {!batchRunning && (
                <button
                  type="button"
                  onClick={() => setIsBatchModalOpen(false)}
                  className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 font-bold text-lg p-1"
                >
                  ✕
                </button>
              )}
            </div>

            {/* Progress Bar */}
            <div className="space-y-1.5">
              <div className="flex justify-between text-xs font-bold text-gray-600 dark:text-gray-300">
                <span>Progress</span>
                <span>
                  {batchStats.processed} / {batchStats.total} (
                  {batchStats.total > 0
                    ? Math.round((batchStats.processed / batchStats.total) * 100)
                    : 0}
                  %)
                </span>
              </div>
              <div className="w-full bg-gray-200 dark:bg-gray-800 rounded-full h-3 overflow-hidden">
                <div
                  className="bg-gradient-to-r from-indigo-500 via-purple-500 to-pink-500 h-full transition-all duration-300"
                  style={{
                    width: `${
                      batchStats.total > 0
                        ? Math.min(100, Math.round((batchStats.processed / batchStats.total) * 100))
                        : 0
                    }%`,
                  }}
                />
              </div>
            </div>

            {/* Live Status Description */}
            <div className="p-3 bg-gray-50 dark:bg-gray-800/60 rounded-xl border border-gray-200 dark:border-gray-700 text-xs space-y-1">
              <div className="flex items-center gap-2 font-semibold text-gray-700 dark:text-gray-300">
                {batchRunning && <span className="animate-spin">🔄</span>}
                <span className="truncate">{batchStats.currentTitle || "Initializing..."}</span>
              </div>
              <div className="text-indigo-600 dark:text-indigo-400 font-mono text-[11px]">
                {batchStats.currentStatus}
              </div>
            </div>

            {/* Stats Grid */}
            <div className="grid grid-cols-4 gap-2 text-center">
              <div className="p-2 rounded-lg bg-gray-100 dark:bg-gray-800">
                <div className="text-[10px] font-bold text-gray-500 uppercase">Selected</div>
                <div className="text-lg font-black text-gray-800 dark:text-gray-200">{batchStats.total}</div>
              </div>
              <div className="p-2 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900/60">
                <div className="text-[10px] font-bold text-emerald-600 uppercase">Generated</div>
                <div className="text-lg font-black text-emerald-600">{batchStats.generated}</div>
              </div>
              <div className="p-2 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900/60">
                <div className="text-[10px] font-bold text-amber-600 uppercase">Skipped</div>
                <div className="text-lg font-black text-amber-600">{batchStats.skipped}</div>
                {batchStats.ambiguousSkipped > 0 && (
                  <div className="text-[9px] font-bold text-amber-700 dark:text-amber-300 leading-tight mt-0.5">
                    {batchStats.ambiguousSkipped} ambiguous
                  </div>
                )}
              </div>
              <div className="p-2 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60">
                <div className="text-[10px] font-bold text-red-600 uppercase">Errors</div>
                <div className="text-lg font-black text-red-600">{batchStats.errors}</div>
              </div>
            </div>
            {(batchStats.discrepancies > 0 || batchStats.alreadyHasDraft > 0 || batchStats.fatalErrorMessage) && (
              <div className="text-[11px] space-y-1 text-gray-600 dark:text-gray-300">
                {batchStats.alreadyHasDraft > 0 && (
                  <div>{batchStats.alreadyHasDraft} skipped because a private draft already exists.</div>
                )}
                {batchStats.discrepancies > 0 && (
                  <div className="text-amber-700 dark:text-amber-300 font-bold">
                    {batchStats.discrepancies} discrepancy draft{batchStats.discrepancies === 1 ? "" : "s"} flagged for review in Explanations.
                  </div>
                )}
                {batchStats.fatalErrorMessage && (
                  <div className="text-red-700 dark:text-red-300 font-bold">
                    Stopped early: {batchStats.fatalErrorMessage}
                  </div>
                )}
              </div>
            )}

            {/* Actions */}
            <div className="flex justify-end gap-2 pt-2 border-t dark:border-gray-800">
              {batchRunning ? (
                <button
                  type="button"
                  onClick={stopBatchGeneration}
                  className="px-4 py-2 bg-red-600 hover:bg-red-500 text-white font-bold text-xs rounded-xl shadow transition-all flex items-center gap-1.5"
                >
                  <span>🛑</span>
                  <span>Stop Queue</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setIsBatchModalOpen(false)}
                  className="px-5 py-2 bg-black text-white dark:bg-white dark:text-black font-bold text-xs rounded-xl shadow hover:opacity-80 transition-all"
                >
                  Done
                </button>
              )}
            </div>
          </div>
        </div>
      )}
      </>
    );
}
