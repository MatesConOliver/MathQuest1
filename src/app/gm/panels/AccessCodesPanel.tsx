'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { callApi } from '@/lib/firebase';
import { isTimeoutError, LOAD_TIMEOUTS } from '@/lib/characterRun';
import { isValidLocationDoc } from '@/lib/export/sanitize';
import {
  ACCESS_CODE_SERVICE_UNAVAILABLE_GM_MSG,
  describeAccessCodeEffect,
  formatAccessCodeDate,
  generateAccessCode,
  getAccessCodeValidationMessage,
  isAccessCodeServiceUnavailableError,
  validateAccessCodeInput,
} from '@/lib/accessCodes';
import type {
  AccessCodeDestinationType,
  AccessCodeDoc,
  GameLocation,
  SubArea,
} from '@/types/game';

type StatusFilter = 'all' | 'active' | 'inactive' | 'missing';
type TypeFilter = 'all' | AccessCodeDestinationType;

export function AccessCodesPanel() {
  const [locations, setLocations] = useState<GameLocation[]>([]);
  const [subAreas, setSubAreas] = useState<SubArea[]>([]);
  const [codes, setCodes] = useState<AccessCodeDoc[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');

  // Create form state
  const [destinationType, setDestinationType] = useState<AccessCodeDestinationType>('location');
  const [locationId, setLocationId] = useState('');
  const [subAreaId, setSubAreaId] = useState('');
  const [codeInput, setCodeInput] = useState('');
  const [activeOnCreate, setActiveOnCreate] = useState(true);
  const [isCreating, setIsCreating] = useState(false);
  const [actionMessage, setActionMessage] = useState('');
  const [actionError, setActionError] = useState('');

  // Catalog filter state
  const [searchQuery, setSearchQuery] = useState('');
  const [locationFilter, setLocationFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [typeFilter, setTypeFilter] = useState<TypeFilter>('all');

  // Per-row action state
  const [busyCodeId, setBusyCodeId] = useState<string | null>(null);
  const [copiedCodeId, setCopiedCodeId] = useState<string | null>(null);
  const [manualCopyCode, setManualCopyCode] = useState<string | null>(null);
  const [confirmDeleteCode, setConfirmDeleteCode] = useState<AccessCodeDoc | null>(null);

  const loadAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  const loadData = useCallback(async () => {
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;

    setLoading(true);
    setLoadError('');
    try {
      const listResp = await callApi<{
        codes: AccessCodeDoc[];
        locations?: Array<Record<string, unknown> & { id: string }>;
        subAreas?: SubArea[];
      }>(
        'listAccessCodes',
        { includeCatalog: true },
        { signal: controller.signal, timeoutMs: LOAD_TIMEOUTS.GM_PANEL_MS }
      );

      if (controller.signal.aborted || !mountedRef.current || loadAbortRef.current !== controller) {
        return;
      }

      const rawLocations = Array.isArray(listResp?.locations) ? listResp.locations : [];
      const rawSubAreas = Array.isArray(listResp?.subAreas) ? listResp.subAreas : [];

      const validLocations = rawLocations
        .filter((doc) => isValidLocationDoc(doc.id, doc))
        .map((doc) => doc as unknown as GameLocation)
        .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));

      const sortedSubAreas = [...rawSubAreas].sort((a, b) => {
        if (a.locationId !== b.locationId) return a.locationId.localeCompare(b.locationId);
        return (a.order ?? 0) - (b.order ?? 0);
      });

      setLocations(validLocations);
      setSubAreas(sortedSubAreas);
      setCodes(Array.isArray(listResp?.codes) ? listResp.codes : []);
      setLocationId((prev) =>
        prev && validLocations.some((l) => l.id === prev) ? prev : validLocations[0]?.id || ''
      );
    } catch (error) {
      if (!mountedRef.current || loadAbortRef.current !== controller) return;
      if (controller.signal.aborted && !isTimeoutError(error)) return;
      console.error('Failed to load access codes panel.');
      setLoadError(
        isTimeoutError(error)
          ? 'Loading access codes timed out. Please try again.'
          : isAccessCodeServiceUnavailableError(error)
          ? ACCESS_CODE_SERVICE_UNAVAILABLE_GM_MSG
          : 'Could not load access codes. Please try again.'
      );
    } finally {
      if (mountedRef.current && loadAbortRef.current === controller) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void loadData();
    return () => {
      mountedRef.current = false;
      loadAbortRef.current?.abort();
    };
  }, [loadData]);

  const filteredSubAreasForForm = useMemo(
    () => subAreas.filter((sa) => sa.locationId === locationId),
    [subAreas, locationId]
  );

  // Keep subAreaId strictly inside the chosen location
  useEffect(() => {
    if (destinationType !== 'subArea') {
      setSubAreaId('');
      return;
    }
    if (!filteredSubAreasForForm.some((sa) => sa.id === subAreaId)) {
      setSubAreaId(filteredSubAreasForForm[0]?.id || '');
    }
  }, [destinationType, filteredSubAreasForForm, subAreaId]);

  const selectedLocation = useMemo(
    () => locations.find((l) => l.id === locationId) || null,
    [locations, locationId]
  );

  const selectedSubArea = useMemo(
    () => filteredSubAreasForForm.find((sa) => sa.id === subAreaId) || null,
    [filteredSubAreasForForm, subAreaId]
  );

  const effectPreview = useMemo(
    () =>
      describeAccessCodeEffect({
        destinationType,
        locationName: selectedLocation?.name || '',
        subAreaName: selectedSubArea?.name,
      }),
    [destinationType, selectedLocation, selectedSubArea]
  );

  const handleGenerateCode = () => {
    setActionError('');
    const prefixSource =
      destinationType === 'subArea' ? selectedSubArea?.name || selectedLocation?.name : selectedLocation?.name;
    setCodeInput(generateAccessCode(prefixSource));
  };

  const handleCreateCode = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isCreating) return;
    setActionMessage('');
    setActionError('');

    const validated = validateAccessCodeInput(codeInput);
    if (!validated.valid) {
      setActionError(getAccessCodeValidationMessage(validated.reason));
      return;
    }
    if (!locationId) {
      setActionError('Please select a location.');
      return;
    }
    if (destinationType === 'subArea' && !subAreaId) {
      setActionError('Please select a sub-area belonging to the chosen location.');
      return;
    }

    setIsCreating(true);
    try {
      const created = await callApi<AccessCodeDoc>('createAccessCode', {
        code: validated.displayCode,
        destinationType,
        locationId,
        subAreaId: destinationType === 'subArea' ? subAreaId : null,
        active: activeOnCreate,
      });
      setCodes((prev) => [created, ...prev]);
      setCodeInput('');
      setActionMessage(`Access code ${created.code} created.`);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : '';
      if (message.includes('409') || message.toLowerCase().includes('already exists')) {
        setActionError('That access code already exists. Please choose or generate a different code.');
      } else {
        setActionError('Could not create the access code. Please check the fields and try again.');
      }
    } finally {
      setIsCreating(false);
    }
  };

  const handleToggleStatus = async (entry: AccessCodeDoc) => {
    if (busyCodeId) return;
    setActionMessage('');
    setActionError('');
    setBusyCodeId(entry.id);
    const nextActive = !entry.active;
    try {
      await callApi<{ ok: boolean; active: boolean }>('setAccessCodeStatus', {
        codeId: entry.id,
        active: nextActive,
      });
      setCodes((prev) =>
        prev.map((c) =>
          c.id === entry.id ? { ...c, active: nextActive, updatedAt: Date.now() } : c
        )
      );
      setActionMessage(
        nextActive
          ? `Code ${entry.code} activated.`
          : `Code ${entry.code} deactivated. Players who already redeemed it keep their access.`
      );
    } catch {
      setActionError('Could not update access code status. Please try again.');
    } finally {
      setBusyCodeId(null);
    }
  };

  const handleConfirmDelete = async () => {
    if (!confirmDeleteCode || busyCodeId) return;
    const target = confirmDeleteCode;
    setActionMessage('');
    setActionError('');
    setBusyCodeId(target.id);
    try {
      await callApi<{ success: boolean }>('deleteAccessCode', {
        codeId: target.id,
      });
      setCodes((prev) => prev.filter((c) => c.id !== target.id));
      setConfirmDeleteCode(null);
      setActionMessage(
        `Code ${target.code} deleted. Players who already redeemed it keep their access.`
      );
    } catch {
      setActionError('Could not delete the access code. Please try again.');
    } finally {
      setBusyCodeId(null);
    }
  };

  const handleCopyCode = async (entry: AccessCodeDoc) => {
    setManualCopyCode(null);
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(entry.code);
        setCopiedCodeId(entry.id);
        setTimeout(() => setCopiedCodeId((prev) => (prev === entry.id ? null : prev)), 2500);
        return;
      }
      setManualCopyCode(entry.code);
    } catch {
      setManualCopyCode(entry.code);
    }
  };

  const filteredCodes = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return codes.filter((entry) => {
      if (locationFilter !== 'all' && entry.locationId !== locationFilter) return false;
      if (typeFilter !== 'all' && entry.destinationType !== typeFilter) return false;
      if (statusFilter === 'active' && (!entry.active || entry.missingDestination)) return false;
      if (statusFilter === 'inactive' && entry.active) return false;
      if (statusFilter === 'missing' && !entry.missingDestination) return false;
      if (q) {
        const hay = `${entry.code} ${entry.destinationName || ''} ${entry.locationName || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [codes, searchQuery, locationFilter, statusFilter, typeFilter]);

  return (
    <div className="p-4 sm:p-6 space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h2 className="text-2xl font-bold text-gray-900 dark:text-white">Access Codes</h2>
          <p className="text-sm text-gray-600 dark:text-gray-300">
            Create teacher access codes that grant direct entry to a specific region or sub-area without modifying student progress or rewards.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadData()}
          disabled={loading}
          className="px-4 py-2 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 text-sm font-semibold hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-60 transition-colors self-start sm:self-auto"
        >
          {loading ? 'Refreshing...' : 'Refresh'}
        </button>
      </div>

      {loadError && (
        <div role="alert" className="rounded-xl border border-red-300 dark:border-red-700 bg-red-50 dark:bg-red-900/30 p-4 text-sm text-red-800 dark:text-red-200 font-medium">
          {loadError}
        </div>
      )}

      {actionMessage && (
        <div role="status" className="rounded-xl border border-emerald-300 dark:border-emerald-700 bg-emerald-50 dark:bg-emerald-900/30 p-3 text-sm text-emerald-800 dark:text-emerald-200 font-semibold">
          {actionMessage}
        </div>
      )}

      {actionError && (
        <div role="alert" className="rounded-xl border border-red-300 dark:border-red-700 bg-red-50 dark:bg-red-900/30 p-3 text-sm text-red-800 dark:text-red-200 font-semibold">
          {actionError}
        </div>
      )}

      {/* Manual clipboard fallback */}
      {manualCopyCode && (
        <div className="rounded-xl border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/30 p-4 flex flex-col sm:flex-row sm:items-center gap-3">
          <div className="text-sm text-amber-900 dark:text-amber-200 font-medium">
            Clipboard access is unavailable. Copy this code manually:
          </div>
          <input
            type="text"
            readOnly
            value={manualCopyCode}
            onFocus={(e) => e.target.select()}
            className="font-mono text-sm px-3 py-1.5 rounded-lg border border-amber-400 bg-white dark:bg-gray-900 text-gray-900 dark:text-white flex-1 max-w-xs"
          />
          <button
            type="button"
            onClick={() => setManualCopyCode(null)}
            className="text-xs font-bold px-3 py-1.5 rounded-lg bg-amber-200 dark:bg-amber-800 text-amber-950 dark:text-amber-100 self-start sm:self-auto"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Delete confirmation dialog (inline modal, no window.confirm) */}
      {confirmDeleteCode && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div role="dialog" aria-modal="true" className="w-full max-w-md rounded-2xl bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 p-6 shadow-2xl space-y-4">
            <h3 className="text-lg font-bold text-gray-900 dark:text-white">
              Delete this access code?
            </h3>
            <p className="font-mono text-sm px-3 py-2 rounded-lg bg-gray-100 dark:bg-gray-900 text-gray-900 dark:text-gray-100">
              {confirmDeleteCode.code}
            </p>
            <p className="text-sm text-gray-600 dark:text-gray-300">
              Players who already redeemed it will keep their access. New players will no longer be able to use it.
            </p>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setConfirmDeleteCode(null)}
                disabled={busyCodeId === confirmDeleteCode.id}
                className="px-4 py-2 rounded-lg border border-gray-300 dark:border-gray-600 text-sm font-semibold hover:bg-gray-100 dark:hover:bg-gray-700"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmDelete()}
                disabled={busyCodeId === confirmDeleteCode.id}
                className="px-4 py-2 rounded-lg bg-red-600 hover:bg-red-700 text-white text-sm font-bold disabled:opacity-60"
              >
                {busyCodeId === confirmDeleteCode.id ? 'Deleting...' : 'Delete'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Creation Form */}
      <section className="rounded-2xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 p-5 space-y-4 shadow-sm">
        <h3 className="text-lg font-bold text-gray-900 dark:text-white">Create Access Code</h3>
        <form onSubmit={handleCreateCode} className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            <label className="space-y-1.5 text-sm font-semibold text-gray-700 dark:text-gray-200">
              <span>Destination type</span>
              <select
                value={destinationType}
                onChange={(e) => setDestinationType(e.target.value as AccessCodeDestinationType)}
                className="w-full rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-3 py-2 text-sm text-gray-900 dark:text-white"
              >
                <option value="location">Location (Region)</option>
                <option value="subArea">Sub-area</option>
              </select>
            </label>

            <label className="space-y-1.5 text-sm font-semibold text-gray-700 dark:text-gray-200">
              <span>Location</span>
              <select
                value={locationId}
                onChange={(e) => setLocationId(e.target.value)}
                className="w-full rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-3 py-2 text-sm text-gray-900 dark:text-white"
              >
                {locations.length === 0 && <option value="">No locations available</option>}
                {locations.map((loc) => (
                  <option key={loc.id} value={loc.id}>
                    {loc.order}. {loc.name}
                  </option>
                ))}
              </select>
            </label>

            {destinationType === 'subArea' && (
              <label className="space-y-1.5 text-sm font-semibold text-gray-700 dark:text-gray-200">
                <span>Sub-area</span>
                <select
                  value={subAreaId}
                  onChange={(e) => setSubAreaId(e.target.value)}
                  className="w-full rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-3 py-2 text-sm text-gray-900 dark:text-white"
                >
                  {filteredSubAreasForForm.length === 0 && (
                    <option value="">No sub-areas in this location</option>
                  )}
                  {filteredSubAreasForForm.map((sa) => (
                    <option key={sa.id} value={sa.id}>
                      #{sa.order} {sa.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-[1fr_auto] gap-3 items-end">
            <label className="space-y-1.5 text-sm font-semibold text-gray-700 dark:text-gray-200">
              <span>Access code</span>
              <input
                type="text"
                autoComplete="off"
                value={codeInput}
                onChange={(e) => setCodeInput(e.target.value)}
                placeholder="e.g. FIB-K7M4-Q2XP"
                className="w-full rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-3 py-2 text-sm font-mono uppercase text-gray-900 dark:text-white"
              />
            </label>
            <button
              type="button"
              onClick={handleGenerateCode}
              className="px-4 py-2 rounded-lg border border-indigo-400 dark:border-indigo-500 bg-indigo-50 dark:bg-indigo-900/30 text-indigo-700 dark:text-indigo-200 text-sm font-bold hover:bg-indigo-100 dark:hover:bg-indigo-900/50 transition-colors"
            >
              Generate code
            </button>
          </div>

          <div className="rounded-xl bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800 p-3 text-sm text-blue-900 dark:text-blue-200">
            {effectPreview}
          </div>

          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1">
            <label className="inline-flex items-center gap-2 text-sm font-semibold text-gray-700 dark:text-gray-200 cursor-pointer">
              <input
                type="checkbox"
                checked={activeOnCreate}
                onChange={(e) => setActiveOnCreate(e.target.checked)}
                className="w-4 h-4 rounded border-gray-300"
              />
              <span>Active</span>
            </label>

            <button
              type="submit"
              disabled={isCreating || loading || locations.length === 0}
              className="px-5 py-2.5 rounded-lg bg-black text-white dark:bg-white dark:text-black text-sm font-bold hover:opacity-90 disabled:opacity-50 transition-opacity"
            >
              {isCreating ? 'Creating...' : 'Create access code'}
            </button>
          </div>
        </form>
      </section>

      {/* Catalog Management */}
      <section className="rounded-2xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 p-5 space-y-4 shadow-sm">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <h3 className="text-lg font-bold text-gray-900 dark:text-white">
            Configured Codes ({filteredCodes.length})
          </h3>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search code or destination..."
              className="rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-3 py-1.5 text-sm text-gray-900 dark:text-white"
            />
            <select
              aria-label="Filter by location"
              value={locationFilter}
              onChange={(e) => setLocationFilter(e.target.value)}
              className="rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-3 py-1.5 text-sm text-gray-900 dark:text-white"
            >
              <option value="all">All locations</option>
              {locations.map((loc) => (
                <option key={loc.id} value={loc.id}>
                  {loc.name}
                </option>
              ))}
            </select>
            <select
              aria-label="Filter by status"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as StatusFilter)}
              className="rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-3 py-1.5 text-sm text-gray-900 dark:text-white"
            >
              <option value="all">All statuses</option>
              <option value="active">Active</option>
              <option value="inactive">Inactive</option>
              <option value="missing">Missing destination</option>
            </select>
            <select
              aria-label="Filter by destination type"
              value={typeFilter}
              onChange={(e) => setTypeFilter(e.target.value as TypeFilter)}
              className="rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-3 py-1.5 text-sm text-gray-900 dark:text-white"
            >
              <option value="all">All types</option>
              <option value="location">Location</option>
              <option value="subArea">Sub-area</option>
            </select>
          </div>
        </div>

        {loading ? (
          <div className="py-12 text-center text-sm text-gray-500 dark:text-gray-400">
            Loading access codes...
          </div>
        ) : filteredCodes.length === 0 ? (
          <div className="py-12 text-center text-sm text-gray-500 dark:text-gray-400 border border-dashed border-gray-300 dark:border-gray-700 rounded-xl">
            {codes.length === 0
              ? 'No access codes created yet. Use the form above to create your first code.'
              : 'No access codes match the current filters.'}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-sm">
              <thead>
                <tr className="border-b border-gray-200 dark:border-gray-700 text-xs uppercase tracking-wider text-gray-500 dark:text-gray-400">
                  <th className="py-2.5 pr-4">Access code</th>
                  <th className="py-2.5 pr-4">Destination</th>
                  <th className="py-2.5 pr-4">Destination type</th>
                  <th className="py-2.5 pr-4">Status</th>
                  <th className="py-2.5 pr-4">Redemptions</th>
                  <th className="py-2.5 pr-4">Created date</th>
                  <th className="py-2.5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-200 dark:divide-gray-800">
                {filteredCodes.map((entry) => {
                  const isBusy = busyCodeId === entry.id;
                  const statusLabel = entry.missingDestination
                    ? 'Missing destination'
                    : entry.active
                    ? 'Active'
                    : 'Inactive';
                  const statusClass = entry.missingDestination
                    ? 'bg-amber-100 text-amber-900 border-amber-300 dark:bg-amber-900/40 dark:text-amber-200 dark:border-amber-700'
                    : entry.active
                    ? 'bg-emerald-100 text-emerald-900 border-emerald-300 dark:bg-emerald-900/40 dark:text-emerald-200 dark:border-emerald-700'
                    : 'bg-gray-100 text-gray-700 border-gray-300 dark:bg-gray-800 dark:text-gray-300 dark:border-gray-600';

                  return (
                    <tr key={entry.id} className="hover:bg-gray-50 dark:hover:bg-gray-800/50">
                      <td className="py-3 pr-4 font-mono font-bold text-gray-900 dark:text-white whitespace-nowrap">
                        {entry.code}
                      </td>
                      <td className="py-3 pr-4">
                        <div className="font-semibold text-gray-900 dark:text-gray-100">
                          {entry.destinationName || entry.locationName || entry.locationId}
                        </div>
                        {entry.destinationType === 'subArea' && entry.locationName && (
                          <div className="text-xs text-gray-500 dark:text-gray-400">
                            in {entry.locationName}
                          </div>
                        )}
                      </td>
                      <td className="py-3 pr-4 whitespace-nowrap text-gray-700 dark:text-gray-300">
                        {entry.destinationType === 'subArea' ? 'Sub-area' : 'Location'}
                      </td>
                      <td className="py-3 pr-4 whitespace-nowrap">
                        <span className={`inline-flex px-2 py-0.5 rounded-md border text-xs font-bold ${statusClass}`}>
                          {statusLabel}
                        </span>
                      </td>
                      <td className="py-3 pr-4 font-mono tabular-nums text-gray-900 dark:text-gray-100">
                        {entry.redemptionCount ?? 0}
                      </td>
                      <td className="py-3 pr-4 whitespace-nowrap text-gray-600 dark:text-gray-400">
                        {formatAccessCodeDate(entry.createdAt)}
                      </td>
                      <td className="py-3 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => void handleCopyCode(entry)}
                            className="px-2.5 py-1 rounded-md border border-gray-300 dark:border-gray-600 text-xs font-semibold hover:bg-gray-100 dark:hover:bg-gray-700"
                          >
                            {copiedCodeId === entry.id ? 'Copied' : 'Copy code'}
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleToggleStatus(entry)}
                            className="px-2.5 py-1 rounded-md border border-gray-300 dark:border-gray-600 text-xs font-semibold hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-50"
                          >
                            {entry.active ? 'Deactivate' : 'Activate'}
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => setConfirmDeleteCode(entry)}
                            className="px-2.5 py-1 rounded-md border border-red-300 dark:border-red-700 text-red-700 dark:text-red-300 text-xs font-semibold hover:bg-red-50 dark:hover:bg-red-900/30 disabled:opacity-50"
                          >
                            Delete
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
