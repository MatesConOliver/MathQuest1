"use client";

import React, { useCallback, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Database,
  Download,
  FileCode,
  FileSpreadsheet,
  FileText,
  Filter,
  Loader2,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  X,
} from "lucide-react";
import { db } from "@/lib/firebase";
import { Input } from "../components/Input";
import {
  DEFAULT_ITEM_FILTERS,
  DEFAULT_QUESTION_FILTERS,
  EXPORT_CATEGORIES,
  FULL_AUDIT_QUESTION_OPTIONS,
  STUDENT_WORKSHEET_QUESTION_OPTIONS,
  type ExportBundle,
  type ExportCategory,
  type ExportFormat,
  type ItemFilters,
  type LoadedRawDatasets,
  type QuestionExportOptions,
  type QuestionFilters,
  type QuestionPreset,
} from "@/lib/export/types";
import {
  buildExportBundle,
  filterAndTransformQuestions,
} from "@/lib/export/filters";
import {
  buildExportFilename,
  formatExport,
  getMimeType,
} from "@/lib/export/formatters";
import {
  getRequiredCollectionsForCategory,
  loadCategoryDatasets,
} from "@/lib/export/reader";
import type { EquipmentSlot, ItemType } from "@/types/game";

const FORMAT_OPTIONS: Array<{
  id: ExportFormat;
  label: string;
  desc: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: "txt", label: "TXT", desc: "Readable plain text", icon: FileText },
  { id: "json", label: "JSON", desc: "Structured exact data", icon: FileCode },
  { id: "csv", label: "CSV", desc: "Spreadsheet (UTF-8 BOM)", icon: FileSpreadsheet },
];

const PREVIEW_RECORD_LIMIT = 5;

function detectPreset(options: QuestionExportOptions): QuestionPreset {
  const matches = (a: QuestionExportOptions, b: QuestionExportOptions) =>
    a.includeCorrectAnswers === b.includeCorrectAnswers &&
    a.includeGmSolutions === b.includeGmSolutions &&
    a.includeAiSolutions === b.includeAiSolutions &&
    a.includeAiVerification === b.includeAiVerification &&
    a.includeTechnicalMetadata === b.includeTechnicalMetadata &&
    a.includeCompleteGroups === b.includeCompleteGroups &&
    a.includeImageReferences === b.includeImageReferences;

  if (matches(options, FULL_AUDIT_QUESTION_OPTIONS)) return "fullAudit";
  if (matches(options, STUDENT_WORKSHEET_QUESTION_OPTIONS)) return "studentWorksheet";
  return "custom";
}

function triggerLocalDownload(content: string, filename: string, format: ExportFormat) {
  const blob = new Blob([content], { type: getMimeType(format) });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    document.body.removeChild(anchor);
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

export function ExportCenterPanel() {
  const [category, setCategory] = useState<ExportCategory>("items");
  const [format, setFormat] = useState<ExportFormat>("json");

  const [itemFilters, setItemFilters] = useState<ItemFilters>({ ...DEFAULT_ITEM_FILTERS });
  const [questionFilters, setQuestionFilters] = useState<QuestionFilters>({
    ...DEFAULT_QUESTION_FILTERS,
  });
  const [questionOptions, setQuestionOptions] = useState<QuestionExportOptions>({
    ...FULL_AUDIT_QUESTION_OPTIONS,
  });
  const [genericSearch, setGenericSearch] = useState("");

  const [datasetsByCategory, setDatasetsByCategory] = useState<
    Partial<Record<ExportCategory, LoadedRawDatasets>>
  >({});
  const [loadedAtByCategory, setLoadedAtByCategory] = useState<
    Partial<Record<ExportCategory, string>>
  >({});

  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [refreshErrorByCategory, setRefreshErrorByCategory] = useState<
    Partial<Record<ExportCategory, string>>
  >({});
  const [allowStaleDownloadByCategory, setAllowStaleDownloadByCategory] = useState<
    Partial<Record<ExportCategory, boolean>>
  >({});

  const requestCounterRef = useRef(0);

  const activeCategoryMeta = useMemo(
    () => EXPORT_CATEGORIES.find((c) => c.id === category)!,
    [category]
  );

  const activeDataset = datasetsByCategory[category];
  const activeLoadedAt = loadedAtByCategory[category];
  const activeRefreshError = refreshErrorByCategory[category];
  const activeAllowStale = allowStaleDownloadByCategory[category] === true;
  const isDownloadBlockedByStaleRefresh = Boolean(
    activeDataset && activeRefreshError && !activeAllowStale
  );
  const activePreset = useMemo(() => detectPreset(questionOptions), [questionOptions]);

  const loadDataForCategory = useCallback(
    async (targetCategory: ExportCategory) => {
      const requestId = ++requestCounterRef.current;
      const hadPreviousSnapshot = Boolean(datasetsByCategory[targetCategory]);
      setIsLoading(true);
      setErrorMessage(null);
      setStatusMessage(null);

      try {
        const data = await loadCategoryDatasets(db, targetCategory);
        if (requestId !== requestCounterRef.current) return;

        setDatasetsByCategory((prev) => ({ ...prev, [targetCategory]: data }));
        setLoadedAtByCategory((prev) => ({
          ...prev,
          [targetCategory]: new Date().toLocaleString(),
        }));
        setRefreshErrorByCategory((prev) => {
          const next = { ...prev };
          delete next[targetCategory];
          return next;
        });
        setAllowStaleDownloadByCategory((prev) => {
          const next = { ...prev };
          delete next[targetCategory];
          return next;
        });
        const cols = getRequiredCollectionsForCategory(targetCategory).join(", ");
        setStatusMessage(`Loaded read-only snapshot (${cols}).`);
      } catch (err) {
        if (requestId !== requestCounterRef.current) return;
        const msg = err instanceof Error ? err.message : "Unknown Firestore read error.";
        if (hadPreviousSnapshot) {
          setRefreshErrorByCategory((prev) => ({ ...prev, [targetCategory]: msg }));
          setAllowStaleDownloadByCategory((prev) => ({ ...prev, [targetCategory]: false }));
        } else {
          setErrorMessage(
            `Failed to load data for ${targetCategory}. No partial export was shown. Details: ${msg}`
          );
        }
      } finally {
        if (requestId === requestCounterRef.current) {
          setIsLoading(false);
        }
      }
    },
    [datasetsByCategory]
  );

  const handleCategoryChange = (next: ExportCategory) => {
    requestCounterRef.current++;
    setCategory(next);
    setIsLoading(false);
    setErrorMessage(null);
    setStatusMessage(null);
  };

  const handleClearFilters = () => {
    if (category === "items") {
      setItemFilters({ ...DEFAULT_ITEM_FILTERS });
    } else if (category === "questions") {
      setQuestionFilters({ ...DEFAULT_QUESTION_FILTERS });
    } else {
      setGenericSearch("");
    }
    setStatusMessage("Filters cleared.");
  };

  // R7: Compute question filtering & transformation ONCE and reuse in bundle assembly
  const questionMetaInfo = useMemo(() => {
    if (category !== "questions" || !activeDataset) return null;
    return filterAndTransformQuestions(activeDataset, questionFilters, questionOptions, activePreset);
  }, [category, activeDataset, questionFilters, questionOptions, activePreset]);

  const currentBundle: ExportBundle | null = useMemo(() => {
    if (!activeDataset) return null;
    return buildExportBundle({
      category,
      raw: activeDataset,
      itemFilters,
      questionFilters,
      questionOptions,
      questionPreset: activePreset,
      precomputedQuestionResult: questionMetaInfo ?? undefined,
      search: genericSearch,
    });
  }, [
    category,
    activeDataset,
    itemFilters,
    questionFilters,
    questionOptions,
    activePreset,
    questionMetaInfo,
    genericSearch,
  ]);

  const previewText = useMemo(() => {
    if (!currentBundle) return "";
    const previewBundle: ExportBundle = {
      ...currentBundle,
      records: currentBundle.records.slice(0, PREVIEW_RECORD_LIMIT),
    };
    return formatExport(previewBundle, format);
  }, [currentBundle, format]);

  const locationLabelMap = useMemo(() => {
    const map = new Map<string, { name: string; order?: number }>();
    if (questionMetaInfo) {
      for (const loc of questionMetaInfo.locations) {
        map.set(loc.id, { name: loc.name, order: loc.order });
      }
    }
    return map;
  }, [questionMetaInfo]);

  const computedFilename = useMemo(() => {
    const filters =
      category === "items"
        ? (itemFilters as unknown as Record<string, unknown>)
        : category === "questions"
          ? (questionFilters as unknown as Record<string, unknown>)
          : { search: genericSearch };
    return buildExportFilename(category, filters, format, {
      locationLabelMap,
      preset: category === "questions" ? activePreset : undefined,
    });
  }, [category, itemFilters, questionFilters, genericSearch, format, locationLabelMap, activePreset]);

  const handleDownload = () => {
    if (!currentBundle || isDownloadBlockedByStaleRefresh) return;
    setErrorMessage(null);
    try {
      const output = formatExport(currentBundle, format);
      triggerLocalDownload(output, computedFilename, format);
      setStatusMessage(
        `Downloaded ${computedFilename} (${currentBundle.recordCount} record${currentBundle.recordCount === 1 ? "" : "s"}).`
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to generate download file.";
      setErrorMessage(`Could not export file: ${msg}`);
    }
  };

  const toggleQuestionTag = (tag: string) => {
    setQuestionFilters((prev) => {
      const exists = prev.tags.includes(tag);
      return {
        ...prev,
        tags: exists ? prev.tags.filter((t) => t !== tag) : [...prev.tags, tag],
      };
    });
  };

  const toggleQuestionLocation = (locId: string) => {
    setQuestionFilters((prev) => {
      const exists = prev.locationIds.includes(locId);
      return {
        ...prev,
        locationIds: exists
          ? prev.locationIds.filter((id) => id !== locId)
          : [...prev.locationIds, locId],
      };
    });
  };

  return (
    <div className="p-4 sm:p-6 space-y-6">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-start justify-between gap-4 border-b border-gray-200 dark:border-gray-700 pb-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-2xl font-bold text-gray-900 dark:text-white">
              Export Center
            </h2>
            <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800">
              <ShieldCheck className="w-3.5 h-3.5" />
              Read-Only · Local Only
            </span>
          </div>
          <p className="text-sm text-gray-600 dark:text-gray-300">
            Download MathQuest content locally as TXT, JSON, or CSV for inspection and auditing.
            Student data, characters, progress, auth info, reports, and secrets are strictly excluded.
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => loadDataForCategory(category)}
            disabled={isLoading}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-lg font-semibold text-sm bg-blue-600 hover:bg-blue-700 disabled:bg-blue-400 text-white shadow-sm transition-colors"
          >
            {isLoading ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : activeDataset ? (
              <RefreshCw className="w-4 h-4" />
            ) : (
              <Database className="w-4 h-4" />
            )}
            {activeDataset ? "Refresh Data" : "Load Data"}
          </button>
        </div>
      </div>

      {/* Category & Format Selectors */}
      <div className="grid grid-cols-1 xl:grid-cols-4 gap-4">
        <div className="xl:col-span-3 space-y-2">
          <label className="block text-xs font-bold uppercase text-gray-500 dark:text-gray-400">
            1. Content Category
          </label>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            {EXPORT_CATEGORIES.map((cat) => {
              const selected = cat.id === category;
              const isLoaded = Boolean(datasetsByCategory[cat.id]);
              return (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => handleCategoryChange(cat.id)}
                  className={`text-left p-3 rounded-xl border transition-all ${
                    selected
                      ? "border-blue-600 bg-blue-50 text-blue-900 dark:bg-blue-900/30 dark:border-blue-400 dark:text-blue-100 shadow-sm"
                      : "border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-gray-800 dark:text-gray-200 hover:border-gray-300 dark:hover:border-gray-600"
                  }`}
                >
                  <div className="flex items-center justify-between gap-1">
                    <span className="font-bold text-sm">{cat.label}</span>
                    {isLoaded && (
                      <span
                        className="w-2 h-2 rounded-full bg-emerald-500 shrink-0"
                        title="Loaded"
                      />
                    )}
                  </div>
                  <p className="text-[11px] text-gray-500 dark:text-gray-400 mt-1 line-clamp-2">
                    {cat.description}
                  </p>
                </button>
              );
            })}
          </div>
        </div>

        <div className="space-y-2">
          <label className="block text-xs font-bold uppercase text-gray-500 dark:text-gray-400">
            2. Output Format
          </label>
          <div className="grid grid-cols-3 xl:grid-cols-1 gap-2">
            {FORMAT_OPTIONS.map((opt) => {
              const Icon = opt.icon;
              const selected = format === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setFormat(opt.id)}
                  className={`flex items-center gap-3 p-2.5 rounded-xl border transition-all text-left ${
                    selected
                      ? "border-black bg-black text-white dark:border-white dark:bg-white dark:text-black shadow-sm"
                      : "border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-200 hover:border-gray-300 dark:hover:border-gray-600"
                  }`}
                >
                  <Icon className="w-4 h-4 shrink-0" />
                  <div className="min-w-0">
                    <div className="font-bold text-sm leading-tight">{opt.label}</div>
                    <div
                      className={`text-[11px] leading-tight hidden xl:block ${
                        selected ? "text-gray-300 dark:text-gray-600" : "text-gray-500 dark:text-gray-400"
                      }`}
                    >
                      {opt.desc}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* Feedback banners */}
      {errorMessage && (
        <div
          role="alert"
          className="flex items-start gap-3 p-4 rounded-xl bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 text-red-800 dark:text-red-200 text-sm"
        >
          <AlertTriangle className="w-5 h-5 shrink-0 mt-0.5" />
          <div className="flex-1 min-w-0">{errorMessage}</div>
          <button
            type="button"
            onClick={() => loadDataForCategory(category)}
            className="px-3 py-1 rounded-lg text-xs font-semibold bg-red-600 hover:bg-red-700 text-white shrink-0"
          >
            Retry
          </button>
        </div>
      )}

      {activeRefreshError && activeDataset && (
        <div
          role="alert"
          className="flex flex-col sm:flex-row sm:items-center gap-3 p-4 rounded-xl bg-amber-50 dark:bg-amber-900/20 border border-amber-300 dark:border-amber-700 text-amber-900 dark:text-amber-200 text-sm"
        >
          <AlertTriangle className="w-5 h-5 shrink-0" />
          <div className="flex-1 min-w-0">
            <div className="font-bold">Refresh failed — keeping previous snapshot</div>
            <div className="text-xs mt-0.5">
              Error: {activeRefreshError}. Preserved data was loaded at{" "}
              <span className="font-semibold">{activeLoadedAt || "unknown time"}</span>.
              {activeAllowStale
                ? " You chose to allow downloading the previous snapshot."
                : " Download is paused until you refresh successfully or explicitly choose to use the previous snapshot."}
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => loadDataForCategory(category)}
              className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-amber-600 hover:bg-amber-700 text-white"
            >
              Retry Refresh
            </button>
            {!activeAllowStale && (
              <button
                type="button"
                onClick={() =>
                  setAllowStaleDownloadByCategory((prev) => ({ ...prev, [category]: true }))
                }
                className="px-3 py-1.5 rounded-lg text-xs font-semibold border border-amber-500 text-amber-900 dark:text-amber-100 hover:bg-amber-100 dark:hover:bg-amber-900/40"
              >
                Use Previous Snapshot
              </button>
            )}
          </div>
        </div>
      )}

      {statusMessage && !errorMessage && !activeRefreshError && (
        <div className="flex items-center justify-between gap-3 px-4 py-2.5 rounded-xl bg-emerald-50 dark:bg-emerald-900/20 border border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200 text-sm">
          <div className="flex items-center gap-2 min-w-0">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span className="truncate">{statusMessage}</span>
          </div>
          <button
            type="button"
            onClick={() => setStatusMessage(null)}
            className="text-emerald-700 dark:text-emerald-300 hover:opacity-75"
            aria-label="Dismiss message"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Contextual Filters */}
      <div className="rounded-2xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-4 sm:p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Filter className="w-4 h-4 text-gray-500 dark:text-gray-400" />
            <h3 className="text-sm font-bold uppercase tracking-wide text-gray-700 dark:text-gray-200">
              3. Filters & Options — {activeCategoryMeta.label}
            </h3>
          </div>
          <button
            type="button"
            onClick={handleClearFilters}
            className="inline-flex items-center gap-1.5 text-xs font-semibold px-3 py-1.5 rounded-lg border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            Clear Filters
          </button>
        </div>

        {/* Items filters */}
        {category === "items" && (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <div>
              <label className="block text-xs font-bold text-gray-500 uppercase mb-1 dark:text-gray-400">
                Item Type
              </label>
              <select
                value={itemFilters.type}
                onChange={(e) =>
                  setItemFilters((prev) => ({
                    ...prev,
                    type: e.target.value as ItemType | "all",
                  }))
                }
                className="w-full p-2 border rounded-lg text-sm bg-white border-gray-300 dark:bg-gray-700 dark:border-gray-600 dark:text-white"
              >
                <option value="all">All types</option>
                <option value="weapon">Weapon</option>
                <option value="armor">Armor</option>
                <option value="potion">Potion</option>
                <option value="misc">Misc</option>
              </select>
            </div>

            <div>
              <label className="block text-xs font-bold text-gray-500 uppercase mb-1 dark:text-gray-400">
                Equipment Slot
              </label>
              <select
                value={itemFilters.slot}
                onChange={(e) =>
                  setItemFilters((prev) => ({
                    ...prev,
                    slot: e.target.value as EquipmentSlot | "all",
                  }))
                }
                className="w-full p-2 border rounded-lg text-sm bg-white border-gray-300 dark:bg-gray-700 dark:border-gray-600 dark:text-white"
              >
                <option value="all">All slots</option>
                <option value="mainHand">Main Hand</option>
                <option value="offHand">Off Hand</option>
                <option value="armor">Armor</option>
                <option value="head">Head</option>
              </select>
            </div>

            <div>
              <label className="block text-xs font-bold text-gray-500 uppercase mb-1 dark:text-gray-400">
                Shop Availability
              </label>
              <select
                value={itemFilters.shopStatus}
                onChange={(e) =>
                  setItemFilters((prev) => ({
                    ...prev,
                    shopStatus: e.target.value as ItemFilters["shopStatus"],
                  }))
                }
                className="w-full p-2 border rounded-lg text-sm bg-white border-gray-300 dark:bg-gray-700 dark:border-gray-600 dark:text-white"
              >
                <option value="all">All items</option>
                <option value="inShop">Available in shop</option>
                <option value="notInShop">Not available in shop</option>
              </select>
            </div>

            <Input
              label="Search Name or ID"
              placeholder="e.g. sword, potion_hp..."
              value={itemFilters.search}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                setItemFilters((prev) => ({ ...prev, search: e.target.value }))
              }
            />
          </div>
        )}

        {/* Questions filters & options */}
        {category === "questions" && (
          <div className="space-y-5">
            {/* Presets */}
            <div className="flex flex-wrap items-center gap-2 pb-3 border-b border-gray-200 dark:border-gray-700">
              <span className="text-xs font-bold uppercase text-gray-500 dark:text-gray-400 mr-1">
                Quick Preset:
              </span>
              <button
                type="button"
                onClick={() => setQuestionOptions({ ...FULL_AUDIT_QUESTION_OPTIONS })}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold border transition-colors ${
                  activePreset === "fullAudit"
                    ? "bg-blue-600 border-blue-600 text-white"
                    : "border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-700"
                }`}
              >
                Full Audit (Default)
              </button>
              <button
                type="button"
                onClick={() => setQuestionOptions({ ...STUDENT_WORKSHEET_QUESTION_OPTIONS })}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold border transition-colors ${
                  activePreset === "studentWorksheet"
                    ? "bg-amber-600 border-amber-600 text-white"
                    : "border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-700"
                }`}
              >
                Student Worksheet (No Answers/Solutions)
              </button>
              {activePreset === "custom" && (
                <span className="text-xs font-semibold text-purple-600 dark:text-purple-400">
                  Custom options active
                </span>
              )}
            </div>

            {/* Content Options Checkboxes */}
            <div className="space-y-2">
              <div className="text-xs font-bold uppercase text-gray-500 dark:text-gray-400">
                Included Question Content
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2 text-xs">
                {[
                  { key: "includeCorrectAnswers", label: "Include correct answers" },
                  { key: "includeGmSolutions", label: "Include GM solutions" },
                  { key: "includeAiSolutions", label: "Include AI solutions" },
                  { key: "includeAiVerification", label: "Include AI verification details" },
                  { key: "includeTechnicalMetadata", label: "Include technical metadata" },
                  { key: "includeCompleteGroups", label: "Include complete question groups" },
                  { key: "includeImageReferences", label: "Include sanitized image refs" },
                ].map(({ key, label }) => (
                  <label
                    key={key}
                    className="flex items-center gap-2 p-2 rounded-lg bg-gray-50 dark:bg-gray-900/50 border border-gray-200 dark:border-gray-700 cursor-pointer select-none"
                  >
                    <input
                      type="checkbox"
                      checked={questionOptions[key as keyof QuestionExportOptions]}
                      onChange={(e) =>
                        setQuestionOptions((prev) => ({
                          ...prev,
                          [key]: e.target.checked,
                        }))
                      }
                      className="rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                    />
                    <span className="text-gray-700 dark:text-gray-200 font-medium">{label}</span>
                  </label>
                ))}
              </div>
            </div>

            {/* Question Filters Grid */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 pt-2 border-t border-gray-200 dark:border-gray-700">
              <Input
                label="Search Title, Text, or Doc ID"
                placeholder="e.g. quadratic, q_123..."
                value={questionFilters.search}
                onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                  setQuestionFilters((prev) => ({ ...prev, search: e.target.value }))
                }
              />

              <div className="mb-2">
                <div className="flex items-center justify-between gap-2 mb-1">
                  <label className="block text-xs font-bold text-gray-500 uppercase dark:text-gray-400">
                    {questionFilters.groupMatchMode === "partial"
                      ? "Group ID (Partial Search)"
                      : "Group ID (Exact Match)"}
                  </label>
                  <div className="inline-flex rounded border border-gray-300 dark:border-gray-600 overflow-hidden text-[10px] font-bold">
                    <button
                      type="button"
                      onClick={() =>
                        setQuestionFilters((prev) => ({ ...prev, groupMatchMode: "exact" }))
                      }
                      className={`px-1.5 py-0.5 ${
                        questionFilters.groupMatchMode !== "partial"
                          ? "bg-blue-600 text-white"
                          : "bg-white dark:bg-gray-700 text-gray-600 dark:text-gray-300"
                      }`}
                    >
                      Exact
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setQuestionFilters((prev) => ({ ...prev, groupMatchMode: "partial" }))
                      }
                      className={`px-1.5 py-0.5 ${
                        questionFilters.groupMatchMode === "partial"
                          ? "bg-blue-600 text-white"
                          : "bg-white dark:bg-gray-700 text-gray-600 dark:text-gray-300"
                      }`}
                    >
                      Partial
                    </button>
                  </div>
                </div>
                {questionFilters.groupMatchMode === "partial" ? (
                  <input
                    type="text"
                    placeholder="Contains text..."
                    value={questionFilters.groupId}
                    onChange={(e) =>
                      setQuestionFilters((prev) => ({ ...prev, groupId: e.target.value }))
                    }
                    className="w-full p-2 border rounded-lg text-sm bg-white border-gray-300 dark:bg-gray-700 dark:border-gray-600 dark:text-white"
                  />
                ) : (
                  <select
                    value={questionFilters.groupId}
                    onChange={(e) =>
                      setQuestionFilters((prev) => ({
                        ...prev,
                        groupId: e.target.value,
                        groupMatchMode: "exact",
                      }))
                    }
                    className="w-full p-2 border rounded-lg text-sm bg-white border-gray-300 dark:bg-gray-700 dark:border-gray-600 dark:text-white"
                  >
                    <option value="">All groups</option>
                    {(questionMetaInfo?.allAvailableGroupIds ?? []).map((gid) => (
                      <option key={gid} value={gid}>
                        {gid}
                      </option>
                    ))}
                  </select>
                )}
              </div>

              <div>
                <label className="block text-xs font-bold text-gray-500 uppercase mb-1 dark:text-gray-400">
                  Solution Filter
                </label>
                <select
                  value={questionFilters.solutionStatus}
                  onChange={(e) =>
                    setQuestionFilters((prev) => ({
                      ...prev,
                      solutionStatus: e.target.value as QuestionFilters["solutionStatus"],
                    }))
                  }
                  className="w-full p-2 border rounded-lg text-sm bg-white border-gray-300 dark:bg-gray-700 dark:border-gray-600 dark:text-white"
                >
                  <option value="all">Any solution status</option>
                  <option value="none">No solution (neither GM nor AI)</option>
                  <option value="gm">Has GM solution</option>
                  <option value="ai">Has AI solution</option>
                  <option value="discrepancy">Flagged AI discrepancy</option>
                </select>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <Input
                  label="Min Time (s)"
                  type="number"
                  placeholder="0"
                  value={questionFilters.minTimeLimit}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                    setQuestionFilters((prev) => ({ ...prev, minTimeLimit: e.target.value }))
                  }
                />
                <Input
                  label="Max Time (s)"
                  type="number"
                  placeholder="300"
                  value={questionFilters.maxTimeLimit}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                    setQuestionFilters((prev) => ({ ...prev, maxTimeLimit: e.target.value }))
                  }
                />
              </div>
            </div>

            {/* Boolean question filters */}
            <div className="flex flex-wrap gap-2 text-xs">
              {[
                { key: "withoutTags", label: "Without tags" },
                { key: "withoutLocations", label: "Without locations" },
                { key: "hasNoSolution", label: "No solution" },
                { key: "hasGmSolution", label: "With GM solution" },
                { key: "hasAiSolution", label: "With AI solution" },
                { key: "hasAiDiscrepancy", label: "AI discrepancy flagged" },
              ].map(({ key, label }) => (
                <label
                  key={key}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900/50 cursor-pointer select-none"
                >
                  <input
                    type="checkbox"
                    checked={questionFilters[key as keyof QuestionFilters] as boolean}
                    onChange={(e) =>
                      setQuestionFilters((prev) => ({ ...prev, [key]: e.target.checked }))
                    }
                    className="rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                  />
                  <span className="text-gray-700 dark:text-gray-200">{label}</span>
                </label>
              ))}
            </div>

            {/* Tag & Location Multi-selects (shown once loaded) */}
            {questionMetaInfo && (
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 pt-2 border-t border-gray-200 dark:border-gray-700">
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-bold uppercase text-gray-500 dark:text-gray-400">
                      Tags ({questionFilters.tags.length} selected)
                    </span>
                    <div className="inline-flex rounded-lg border border-gray-300 dark:border-gray-600 overflow-hidden text-[11px] font-bold">
                      <button
                        type="button"
                        onClick={() =>
                          setQuestionFilters((prev) => ({ ...prev, tagMatchMode: "any" }))
                        }
                        className={`px-2 py-1 ${
                          questionFilters.tagMatchMode === "any"
                            ? "bg-blue-600 text-white"
                            : "bg-white dark:bg-gray-700 text-gray-600 dark:text-gray-300"
                        }`}
                      >
                        Match ANY
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          setQuestionFilters((prev) => ({ ...prev, tagMatchMode: "all" }))
                        }
                        className={`px-2 py-1 ${
                          questionFilters.tagMatchMode === "all"
                            ? "bg-blue-600 text-white"
                            : "bg-white dark:bg-gray-700 text-gray-600 dark:text-gray-300"
                        }`}
                      >
                        Match ALL
                      </button>
                    </div>
                  </div>
                  <div className="max-h-36 overflow-y-auto flex flex-wrap gap-1.5 p-2 rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900/40">
                    {questionMetaInfo.allAvailableTags.length === 0 ? (
                      <span className="text-xs text-gray-400">No tags found.</span>
                    ) : (
                      questionMetaInfo.allAvailableTags.map((tag) => {
                        const selected = questionFilters.tags.includes(tag);
                        return (
                          <button
                            key={tag}
                            type="button"
                            onClick={() => toggleQuestionTag(tag)}
                            className={`px-2 py-1 rounded-md text-xs font-medium transition-colors border ${
                              selected
                                ? "bg-blue-600 border-blue-600 text-white"
                                : "bg-white dark:bg-gray-800 border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-700"
                            }`}
                          >
                            {tag}
                          </button>
                        );
                      })
                    )}
                  </div>
                </div>

                <div className="space-y-2">
                  <span className="block text-xs font-bold uppercase text-gray-500 dark:text-gray-400">
                    Locations ({questionFilters.locationIds.length} selected)
                  </span>
                  <div className="max-h-36 overflow-y-auto flex flex-wrap gap-1.5 p-2 rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900/40">
                    {questionMetaInfo.locations.length === 0 ? (
                      <span className="text-xs text-gray-400">No real locations found.</span>
                    ) : (
                      questionMetaInfo.locations.map((loc) => {
                        const selected = questionFilters.locationIds.includes(loc.id);
                        return (
                          <button
                            key={loc.id}
                            type="button"
                            onClick={() => toggleQuestionLocation(loc.id)}
                            className={`px-2 py-1 rounded-md text-xs font-medium transition-colors border ${
                              selected
                                ? "bg-indigo-600 border-indigo-600 text-white"
                                : "bg-white dark:bg-gray-800 border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-700"
                            }`}
                          >
                            {loc.order}. {loc.name}
                          </button>
                        );
                      })
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* Incomplete groups warning */}
            {questionMetaInfo && questionMetaInfo.incompleteGroupsDetected.length > 0 && (
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3 rounded-xl bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 text-amber-900 dark:text-amber-200 text-xs">
                <div className="flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  <div>
                    <span className="font-bold">
                      {questionMetaInfo.incompleteGroupsDetected.length} question group
                      {questionMetaInfo.incompleteGroupsDetected.length === 1 ? "" : "s"} partially matched:
                    </span>{" "}
                    {questionMetaInfo.incompleteGroupsDetected
                      .slice(0, 4)
                      .map((g) => `${g.groupId} (${g.matchedCount}/${g.totalCount})`)
                      .join(", ")}
                    {questionMetaInfo.incompleteGroupsDetected.length > 4 && "..."}
                    <div className="mt-0.5 opacity-80">
                      {questionOptions.includeCompleteGroups
                        ? "Missing sibling questions are automatically included in this export."
                        : "Export currently contains partial groups."}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    setQuestionOptions((prev) => ({
                      ...prev,
                      includeCompleteGroups: !prev.includeCompleteGroups,
                    }))
                  }
                  className="px-3 py-1.5 rounded-lg font-bold bg-amber-600 hover:bg-amber-700 text-white shrink-0"
                >
                  {questionOptions.includeCompleteGroups
                    ? "Keep Partial Only"
                    : "Include Complete Groups"}
                </button>
              </div>
            )}
          </div>
        )}

        {/* Generic search for other categories */}
        {category !== "items" && category !== "questions" && (
          <div className="max-w-md">
            <Input
              label={`Search ${activeCategoryMeta.label}`}
              placeholder="Filter by title, name, ID, or tag..."
              value={genericSearch}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                setGenericSearch(e.target.value)
              }
            />
          </div>
        )}
      </div>

      {/* Results & Export Action Bar */}
      {!activeDataset && !isLoading ? (
        <div className="rounded-2xl border-2 border-dashed border-gray-300 dark:border-gray-700 p-10 text-center space-y-3 bg-white dark:bg-gray-800/50">
          <Database className="w-10 h-10 mx-auto text-gray-400" />
          <h3 className="text-lg font-bold text-gray-800 dark:text-gray-100">
            Data not loaded yet for {activeCategoryMeta.label}
          </h3>
          <p className="text-sm text-gray-500 dark:text-gray-400 max-w-lg mx-auto">
            Reads are executed strictly on demand using one-shot read-only Firestore queries.
            Required collections:{" "}
            <span className="font-mono font-semibold text-gray-700 dark:text-gray-200">
              {getRequiredCollectionsForCategory(category).join(", ")}
            </span>
            .
          </p>
          <button
            type="button"
            onClick={() => loadDataForCategory(category)}
            className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl font-bold text-sm bg-blue-600 hover:bg-blue-700 text-white shadow-sm transition-colors"
          >
            <Database className="w-4 h-4" />
            Load {activeCategoryMeta.label}
          </button>
        </div>
      ) : isLoading ? (
        <div className="rounded-2xl border border-gray-200 dark:border-gray-700 p-10 text-center space-y-3 bg-white dark:bg-gray-800">
          <Loader2 className="w-8 h-8 mx-auto animate-spin text-blue-600" />
          <p className="text-sm font-medium text-gray-600 dark:text-gray-300">
            Reading {getRequiredCollectionsForCategory(category).join(", ")} (read-only)...
          </p>
        </div>
      ) : currentBundle ? (
        <div className="space-y-4">
          {/* Summary / Download Bar */}
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 p-4 rounded-2xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800">
            <div className="space-y-1 min-w-0">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="text-lg font-extrabold text-gray-900 dark:text-white">
                  {currentBundle.recordCount} record{currentBundle.recordCount === 1 ? "" : "s"} ready
                </span>
                {activeLoadedAt && (
                  <span className="text-xs text-gray-500 dark:text-gray-400">
                    Loaded at {activeLoadedAt}
                  </span>
                )}
              </div>
              <div className="text-xs text-gray-500 dark:text-gray-400 font-mono truncate">
                Filename: <span className="text-gray-800 dark:text-gray-200">{computedFilename}</span>
              </div>
              <div className="flex flex-wrap gap-2 pt-1 text-[11px]">
                {(questionMetaInfo?.skippedAuxiliaryLocationIds.length ??
                  currentBundle.warnings?.skippedAuxiliaryLocations ??
                  0) > 0 && (
                  <span className="px-2 py-0.5 rounded bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200">
                    Skipped{" "}
                    {questionMetaInfo?.skippedAuxiliaryLocationIds.length ??
                      currentBundle.warnings?.skippedAuxiliaryLocations ??
                      0}{" "}
                    auxiliary location doc
                    {(questionMetaInfo?.skippedAuxiliaryLocationIds.length ??
                      currentBundle.warnings?.skippedAuxiliaryLocations ??
                      0) === 1
                      ? ""
                      : "s"}
                  </span>
                )}
                {(questionMetaInfo?.conflictQuestionCount ??
                  currentBundle.warnings?.conflictQuestionCount ??
                  0) > 0 && (
                  <span className="px-2 py-0.5 rounded bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-200 font-semibold">
                    {questionMetaInfo?.conflictQuestionCount ??
                      currentBundle.warnings?.conflictQuestionCount ??
                      0}{" "}
                    location conflict
                    {(questionMetaInfo?.conflictQuestionCount ??
                      currentBundle.warnings?.conflictQuestionCount ??
                      0) === 1
                      ? ""
                      : "s"}
                  </span>
                )}
                {(questionMetaInfo?.unlocatedQuestionCount ??
                  currentBundle.warnings?.unlocatedQuestionCount ??
                  0) > 0 && (
                  <span className="px-2 py-0.5 rounded bg-purple-100 dark:bg-purple-900/40 text-purple-800 dark:text-purple-200 font-semibold">
                    {questionMetaInfo?.unlocatedQuestionCount ??
                      currentBundle.warnings?.unlocatedQuestionCount ??
                      0}{" "}
                    without location
                  </span>
                )}
                {(questionMetaInfo?.structuralDiscrepancyCount ?? 0) > 0 && (
                  <span className="px-2 py-0.5 rounded bg-red-100 dark:bg-red-900/40 text-red-800 dark:text-red-200 font-semibold">
                    {questionMetaInfo!.structuralDiscrepancyCount} mixed choice discrepanc
                    {questionMetaInfo!.structuralDiscrepancyCount === 1 ? "y" : "ies"} — review
                    {activePreset === "studentWorksheet" ? " before giving to students" : " in Full Audit"}
                  </span>
                )}
              </div>
            </div>

            <button
              type="button"
              onClick={handleDownload}
              disabled={isDownloadBlockedByStaleRefresh}
              className="inline-flex items-center justify-center gap-2 px-6 py-3 rounded-xl font-bold text-sm bg-emerald-600 hover:bg-emerald-700 disabled:bg-gray-400 disabled:cursor-not-allowed text-white shadow-sm transition-colors shrink-0"
            >
              <Download className="w-4 h-4" />
              Download {format.toUpperCase()}
            </button>
          </div>

          {/* Preview */}
          <div className="rounded-2xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-b border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900/50">
              <div className="text-xs font-bold uppercase text-gray-600 dark:text-gray-300">
                Preview (first {Math.min(PREVIEW_RECORD_LIMIT, currentBundle.recordCount)} of{" "}
                {currentBundle.recordCount} records · {format.toUpperCase()})
              </div>
              {format === "json" && (
                <span className="text-[11px] text-gray-500 dark:text-gray-400">
                  Informational export — not a restorable Firestore backup
                </span>
              )}
              {category === "items" && (
                <span className="text-[11px] text-blue-700 dark:text-blue-300 font-medium">
                  Exact numeric stats preserved (missing ≠ 0)
                </span>
              )}
              {category === "questions" && activePreset === "studentWorksheet" && (
                <span className="text-[11px] text-amber-700 dark:text-amber-300 font-semibold">
                  Answers, solutions & internal metadata stripped
                </span>
              )}
            </div>
            <pre className="p-4 text-xs font-mono text-gray-800 dark:text-gray-200 overflow-x-auto max-h-[460px] overflow-y-auto whitespace-pre leading-relaxed">
              {currentBundle.recordCount === 0
                ? "No records match the active filters."
                : previewText}
            </pre>
          </div>
        </div>
      ) : null}
    </div>
  );
}
