'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { db } from '@/lib/firebase';
import {
  collection,
  doc,
  getDoc,
  getDocs,
  setDoc,
  deleteDoc,
  query,
} from 'firebase/firestore';
import { EncounterDoc, GameLocation, StoryEvent, StoryTrigger, StoryScene } from '@/types/game';
import { Input } from '@/app/gm/components/Input';
import {
  buildStorySavePayload,
  cloneStoryEvent,
  deepClone,
  generateUniqueSceneId,
  validateDocumentIdBeforeSave,
  validateStoryDraft,
} from '@/lib/gmDataIntegrity';

type DraftScene = StoryScene & { _draftKey?: string };

export function StoriesPanel() {
  const [stories, setStories] = useState<StoryEvent[]>([]);
  const [locations, setLocations] = useState<GameLocation[]>([]);
  const [battleEncounters, setBattleEncounters] = useState<EncounterDoc[]>([]);
  const [encounterFilter, setEncounterFilter] = useState('');
  const [msg, setMsg] = useState('');
  const [editingId, setEditingId] = useState('');
  const [editingOriginalStory, setEditingOriginalStory] = useState<(StoryEvent & Record<string, unknown>) | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [searchTerm, setSearchTerm] = useState('');
  const draftKeyCounterRef = useRef(0);

  // --- Form States ---
  const [id, setId] = useState('');
  const [title, setTitle] = useState('');
  const [triggerType, setTriggerType] = useState<StoryTrigger>('ON_LOGIN');
  const [triggerCondition, setTriggerCondition] = useState(''); // e.g., encounterId, locationId, level, or progression flag
  const [oneTime, setOneTime] = useState(true);

  // Scenes Management (deep-cloned draft)
  const [scenes, setScenes] = useState<DraftScene[]>([]);

  // Rewards (legacy unlockMapId/unlockEncounterId are preserved untouched in buildStorySavePayload)
  const [rewardXp, setRewardXp] = useState(0);
  const [rewardGold, setRewardGold] = useState(0);
  const [storyFlag, setStoryFlag] = useState('');

  const nextDraftKey = () => {
    draftKeyCounterRef.current += 1;
    return `draft_scene_${draftKeyCounterRef.current}`;
  };

  useEffect(() => {
    loadStories();
    loadTriggerReferences();
  }, []);

  async function loadStories() {
    try {
      const q = query(collection(db, 'stories'));
      const snap = await getDocs(q);
      setStories(
        snap.docs.map(
          (d) => ({ ...d.data(), id: d.id } as StoryEvent)
        )
      );
    } catch (e: any) {
      setMsg('❌ Error loading stories: ' + e.message);
    }
  }

  async function loadTriggerReferences() {
    try {
      const [locSnap, encSnap] = await Promise.all([
        getDocs(collection(db, 'locations')),
        getDocs(collection(db, 'encounters')),
      ]);
      const loadedLocs = locSnap.docs
        .map((d) => ({ ...(d.data() as GameLocation), id: d.id }))
        .sort((a, b) => (a.order ?? 999) - (b.order ?? 999) || (a.name || a.id).localeCompare(b.name || b.id));
      const loadedBattles = encSnap.docs
        .map((d) => ({ ...(d.data() as EncounterDoc), id: d.id }))
        .filter((enc) => enc.encounterType !== 'shop')
        .sort((a, b) => (a.title || a.id).localeCompare(b.title || b.id));
      setLocations(loadedLocs);
      setBattleEncounters(loadedBattles);
    } catch (e) {
      console.warn('Could not load trigger reference lists:', e);
    }
  }

  function resetForm() {
    setEditingId('');
    setEditingOriginalStory(null);
    setId('');
    setTitle('');
    setTriggerType('ON_LOGIN');
    setTriggerCondition('');
    setEncounterFilter('');
    setOneTime(true);
    setScenes([]);
    setRewardXp(0);
    setRewardGold(0);
    setStoryFlag('');
    setMsg('');
  }

  function loadStoryToEdit(s: StoryEvent) {
    const cloned = cloneStoryEvent(s);
    setEditingOriginalStory(cloneStoryEvent(s) as StoryEvent & Record<string, unknown>);
    setEditingId(cloned.id);
    setId(cloned.id);
    setTitle(cloned.title);
    setTriggerType(cloned.triggerType);
    setTriggerCondition(cloned.triggerCondition || '');
    setEncounterFilter('');
    setOneTime(cloned.oneTime !== false);
    setScenes(
      (Array.isArray(cloned.scenes) ? cloned.scenes : []).map((scene) => ({
        ...scene,
        _draftKey: nextDraftKey(),
      }))
    );
    setRewardXp(typeof cloned.rewards?.xp === 'number' && Number.isFinite(cloned.rewards.xp) ? cloned.rewards.xp : 0);
    setRewardGold(typeof cloned.rewards?.gold === 'number' && Number.isFinite(cloned.rewards.gold) ? cloned.rewards.gold : 0);
    setStoryFlag(cloned.rewards?.storyFlag || '');
    setMsg(`✏️ Editing: ${cloned.title}`);
  }

  const validation = useMemo(
    () => validateStoryDraft(scenes, editingOriginalStory),
    [scenes, editingOriginalStory]
  );

  const validSceneIdOptions = useMemo(() => {
    const seen = new Set<string>();
    const opts: string[] = [];
    for (const sc of scenes) {
      const sid = (sc.id ?? '').trim();
      if (sid && !seen.has(sid)) {
        seen.add(sid);
        opts.push(sid);
      }
    }
    return opts;
  }, [scenes]);

  // --- Scene Helpers (immutable updates, collision-free IDs) ---
  function addScene() {
    const newSceneId = generateUniqueSceneId(scenes);
    const newScene: DraftScene = {
      _draftKey: nextDraftKey(),
      id: newSceneId,
      text: 'New dialogue...',
      speakerName: 'Narrator',
      nextSceneId: 'END',
      fadeIn: true,
      fadeOut: true,
      loopVideo: true,
    };

    setScenes((prev) => {
      const next = prev.map((sc) => ({ ...sc }));
      if (next.length > 0) {
        const last = next[next.length - 1];
        const hasChoices = Array.isArray(last.choices) && last.choices.length > 0;
        if (!hasChoices && (!last.nextSceneId || last.nextSceneId === 'END')) {
          next[next.length - 1] = { ...last, nextSceneId: newSceneId };
        }
      }
      next.push(newScene);
      return next;
    });
  }

  function updateScene(index: number, field: keyof StoryScene, value: any) {
    setScenes((prev) => {
      const copy = [...prev];
      const updated = { ...copy[index], [field]: value };
      if (field === 'choices' && Array.isArray(value) && value.length === 0) {
        delete updated.choices;
      }
      copy[index] = updated;
      return copy;
    });
  }

  function addChoice(sceneIndex: number) {
    setScenes((prev) => {
      const copy = [...prev];
      const scene = copy[sceneIndex];
      if (!scene || scene.command === 'PROMPT_NAME') return prev;
      const existingChoices = Array.isArray(scene.choices) ? scene.choices : [];
      copy[sceneIndex] = {
        ...scene,
        choices: [...existingChoices, { text: 'Continue', nextSceneId: 'END' }],
      };
      return copy;
    });
  }

  function updateChoice(
    sceneIndex: number,
    choiceIndex: number,
    field: 'text' | 'nextSceneId',
    value: string
  ) {
    setScenes((prev) => {
      const copy = [...prev];
      const scene = copy[sceneIndex];
      if (!scene || !Array.isArray(scene.choices)) return prev;
      const choicesCopy = scene.choices.map((c, idx) =>
        idx === choiceIndex ? { ...c, [field]: value } : c
      );
      copy[sceneIndex] = { ...scene, choices: choicesCopy };
      return copy;
    });
  }

  function removeChoice(sceneIndex: number, choiceIndex: number) {
    setScenes((prev) => {
      const copy = [...prev];
      const scene = copy[sceneIndex];
      if (!scene || !Array.isArray(scene.choices)) return prev;
      const nextChoices = scene.choices.filter((_, idx) => idx !== choiceIndex);
      const updated: DraftScene = { ...scene };
      if (nextChoices.length > 0) {
        updated.choices = nextChoices;
      } else {
        delete updated.choices;
      }
      copy[sceneIndex] = updated;
      return copy;
    });
  }

  function deleteScene(index: number) {
    setScenes((prev) => prev.filter((_, idx) => idx !== index));
  }

  async function saveStory() {
    if (isSaving) return;
    const trimmedId = id.trim();
    if (!trimmedId || !title.trim()) {
      setMsg('❌ ID and Title are required.');
      return;
    }
    if (validation.hasBlockingErrors) {
      setMsg(`❌ Fix before saving: ${validation.newErrors[0].message}`);
      return;
    }

    if (triggerType === 'ON_LEVEL_UP') {
      const trimmedLevel = triggerCondition.trim();
      const parsedLevel = Number(trimmedLevel);
      if (!trimmedLevel || !Number.isInteger(parsedLevel) || parsedLevel < 2) {
        setMsg('❌ Target level must be a whole number of 2 or higher.');
        return;
      }
    }

    setIsSaving(true);
    setMsg('Saving...');

    const isEditingSameId = Boolean(editingId && trimmedId === editingId);
    const normalizedCondition =
      triggerType === 'ON_LOGIN' || triggerType === 'ON_FIRST_MAP_ENTER'
        ? ''
        : triggerCondition.trim();

    try {
      const idCheck = await validateDocumentIdBeforeSave({
        rawId: trimmedId,
        isEditingSameId,
        knownIds: stories.map((s) => s.id),
        checkRemoteExists: async (candidateId) => {
          const snap = await getDoc(doc(db, 'stories', candidateId));
          return snap.exists();
        },
      });

      if (!idCheck.ok) {
        setMsg(`❌ ${idCheck.message}`);
        return;
      }

      const cleanData = buildStorySavePayload({
        originalStory: editingOriginalStory,
        draft: {
          id: idCheck.id,
          title,
          triggerType,
          triggerCondition: normalizedCondition,
          oneTime,
          scenes,
          rewardXp,
          rewardGold,
          // Omit legacy metadata-only fields so existing historical values remain intact.
          storyFlag,
        },
      });

      await setDoc(doc(db, 'stories', idCheck.id), cleanData);
      setMsg('✅ Story Saved!');
      if (!editingId) {
        resetForm();
      } else {
        setEditingOriginalStory(deepClone(cleanData) as StoryEvent & Record<string, unknown>);
      }
      loadStories();
    } catch (e: any) {
      setMsg('❌ Error: ' + e.message);
    } finally {
      setIsSaving(false);
    }
  }

  async function deleteStory(sId: string) {
    if (!confirm('Delete this story?')) return;
    await deleteDoc(doc(db, 'stories', sId));
    loadStories();
  }

  return (
    <div className='grid grid-cols-1 md:grid-cols-2 gap-6 p-6 bg-white dark:bg-gray-800 rounded-xl border dark:border-gray-700'>
      {/* LEFT: FORM */}
      <div className='space-y-6'>
        <div className='flex justify-between items-center'>
          <h2 className='text-xl font-bold'>
            {editingId ? '✏️ Edit Story' : '📖 New Story'}
          </h2>
          <button
            type='button'
            onClick={resetForm}
            className='text-xs underline text-gray-500'
          >
            {editingId ? 'Cancel' : 'Reset'}
          </button>
        </div>

        {msg && (
          <div
            className={`p-2 rounded text-center text-sm font-bold ${
              msg.startsWith('❌')
                ? 'bg-red-100 text-red-800 dark:bg-red-950/60 dark:text-red-200'
                : 'bg-blue-100 text-blue-800 dark:bg-blue-950/50 dark:text-blue-200'
            }`}
          >
            {msg}
          </div>
        )}

        {validation.newErrors.length > 0 && (
          <div className='p-2.5 bg-red-50 dark:bg-red-950/40 border border-red-300 dark:border-red-800 text-red-800 dark:text-red-200 rounded-lg text-xs space-y-1'>
            <div className='font-bold'>Fix before saving:</div>
            <ul className='list-disc list-inside space-y-0.5'>
              {validation.newErrors.map((err) => (
                <li key={err.key}>{err.message}</li>
              ))}
            </ul>
          </div>
        )}

        {validation.legacyWarnings.length > 0 && (
          <div className='p-2.5 bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-800 text-amber-800 dark:text-amber-200 rounded-lg text-xs space-y-1'>
            <div className='font-bold'>Existing story warnings (preserved for review):</div>
            <ul className='list-disc list-inside space-y-0.5'>
              {validation.legacyWarnings.map((warn) => (
                <li key={warn.key}>{warn.message}</li>
              ))}
            </ul>
          </div>
        )}

        <div className='grid grid-cols-2 gap-4'>
          <Input
            label='Story ID (Unique)'
            value={id}
            onChange={(e: any) => setId(e.target.value)}
            disabled={!!editingId}
          />
          <Input
            label='Title (Internal)'
            value={title}
            onChange={(e: any) => setTitle(e.target.value)}
          />
        </div>

        <div className='p-4 bg-gray-50 dark:bg-gray-700/50 rounded-xl space-y-3 border dark:border-gray-600'>
          <h3 className='text-xs font-bold uppercase text-gray-600 dark:text-gray-300'>
            Trigger Logic
          </h3>
          <div className='grid grid-cols-1 sm:grid-cols-2 gap-4'>
            <div>
              <label className='text-xs font-bold text-gray-500 uppercase'>
                Trigger Type
              </label>
              <select
                className='w-full p-2 rounded border text-sm dark:bg-gray-800 dark:border-gray-600'
                value={triggerType}
                onChange={(e: any) => {
                  const nextType = e.target.value as StoryTrigger;
                  setTriggerType(nextType);
                  setEncounterFilter('');
                  if (nextType === 'ON_LOGIN' || nextType === 'ON_FIRST_MAP_ENTER') {
                    setTriggerCondition('');
                  }
                }}
              >
                <option value='ON_LOGIN'>ON_LOGIN (Start of game)</option>
                <option value='ON_FIRST_MAP_ENTER'>ON_FIRST_MAP_ENTER (First map entry)</option>
                <option value='ON_ENTER_MAP'>ON_ENTER_MAP (Specific Location)</option>
                <option value='ON_VICTORY'>ON_VICTORY (After Win)</option>
                <option value='ON_DEFEAT'>ON_DEFEAT (After Defeat)</option>
                <option value='ON_LEVEL_UP'>ON_LEVEL_UP (Target Level)</option>
                <option value='ON_OBJECT_CONDITIONS'>ON_OBJECT_CONDITIONS (Progression Flag)</option>
              </select>
            </div>

            <div>
              {(triggerType === 'ON_LOGIN' || triggerType === 'ON_FIRST_MAP_ENTER') && (
                <div className='h-full flex flex-col justify-end'>
                  <p className='text-xs text-gray-500 dark:text-gray-300 bg-white dark:bg-gray-800 border dark:border-gray-600 rounded p-2'>
                    No Condition ID needed for this trigger.
                  </p>
                </div>
              )}

              {triggerType === 'ON_ENTER_MAP' && (() => {
                const missingLoc =
                  Boolean(triggerCondition.trim()) &&
                  !locations.some((loc) => loc.id === triggerCondition.trim());
                return (
                  <div className='space-y-1'>
                    <label className='text-xs font-bold text-gray-500 uppercase'>
                      Location
                    </label>
                    <select
                      className={`w-full p-2 rounded border text-sm dark:bg-gray-800 ${
                        missingLoc ? 'border-amber-400' : 'dark:border-gray-600'
                      }`}
                      value={triggerCondition}
                      onChange={(e) => setTriggerCondition(e.target.value)}
                    >
                      <option value=''>Select a location...</option>
                      {locations.map((loc) => (
                        <option key={loc.id} value={loc.id}>
                          {loc.name || loc.id} ({loc.id})
                        </option>
                      ))}
                      {missingLoc && (
                        <option value={triggerCondition}>
                          {triggerCondition} (missing location)
                        </option>
                      )}
                    </select>
                    {missingLoc && (
                      <p className='text-[11px] text-amber-700 dark:text-amber-300'>
                        Saved location ID &ldquo;{triggerCondition}&rdquo; was not found. It is preserved until you change it.
                      </p>
                    )}
                  </div>
                );
              })()}

              {(triggerType === 'ON_VICTORY' || triggerType === 'ON_DEFEAT') && (() => {
                const trimmedCond = triggerCondition.trim();
                const filterLower = encounterFilter.trim().toLowerCase();
                const filteredEncounters = filterLower
                  ? battleEncounters.filter(
                      (enc) =>
                        (enc.title || '').toLowerCase().includes(filterLower) ||
                        (enc.id || '').toLowerCase().includes(filterLower)
                    )
                  : battleEncounters;
                const missingEnc =
                  Boolean(trimmedCond) && !battleEncounters.some((enc) => enc.id === trimmedCond);
                return (
                  <div className='space-y-1'>
                    <label className='text-xs font-bold text-gray-500 uppercase'>
                      Battle Encounter
                    </label>
                    <input
                      type='text'
                      className='w-full px-2 py-1 rounded border text-xs dark:bg-gray-800 dark:border-gray-600'
                      placeholder='Filter encounters by name or ID...'
                      value={encounterFilter}
                      onChange={(e) => setEncounterFilter(e.target.value)}
                    />
                    <select
                      className={`w-full p-2 rounded border text-sm dark:bg-gray-800 ${
                        missingEnc ? 'border-amber-400' : 'dark:border-gray-600'
                      }`}
                      value={triggerCondition}
                      onChange={(e) => setTriggerCondition(e.target.value)}
                    >
                      <option value=''>Select a battle encounter...</option>
                      {filteredEncounters.map((enc) => (
                        <option key={enc.id} value={enc.id}>
                          {enc.title || enc.id} ({enc.id})
                        </option>
                      ))}
                      {missingEnc && (
                        <option value={triggerCondition}>
                          {triggerCondition} (missing encounter)
                        </option>
                      )}
                    </select>
                    {missingEnc && (
                      <p className='text-[11px] text-amber-700 dark:text-amber-300'>
                        Saved encounter ID &ldquo;{triggerCondition}&rdquo; was not found. It is preserved until you change it.
                      </p>
                    )}
                  </div>
                );
              })()}

              {triggerType === 'ON_LEVEL_UP' && (
                <div className='space-y-1'>
                  <Input
                    label='Target Level (e.g. 5, 10)'
                    type='number'
                    min={2}
                    step={1}
                    value={triggerCondition}
                    onChange={(e: any) => setTriggerCondition(e.target.value)}
                  />
                  <p className='text-[11px] text-gray-500 dark:text-gray-400'>
                    Triggers when reaching this level via combat XP, story XP, or Rare Candy.
                  </p>
                </div>
              )}

              {triggerType === 'ON_OBJECT_CONDITIONS' && (
                <Input
                  label="Progression Flag / Condition (e.g. 'library_exit')"
                  value={triggerCondition}
                  onChange={(e: any) => setTriggerCondition(e.target.value)}
                />
              )}
            </div>
          </div>

          {triggerType === 'ON_DEFEAT' && (
            <p className='text-[11px] text-indigo-700 dark:text-indigo-300 bg-indigo-50 dark:bg-indigo-950/40 border border-indigo-200 dark:border-indigo-800 rounded p-2'>
              Defeat gives no ordinary battle rewards, but this story&apos;s own completion rewards still apply once per game.
            </p>
          )}

          <div className='space-y-1'>
            <label className='flex items-center gap-2 text-sm cursor-pointer'>
              <input
                type='checkbox'
                checked={oneTime}
                onChange={(e) => setOneTime(e.target.checked)}
              />
              <span>Play Only Once? (Recommended)</span>
            </label>
            <p className='text-[11px] text-gray-500 dark:text-gray-400 pl-6'>
              Rewards are granted only once per game, even if this story can be replayed.
            </p>
          </div>
        </div>

        {/* SCENES EDITOR */}
        <div className='space-y-2'>
          <div className='flex justify-between items-end'>
            <h3 className='font-bold text-lg'>🎬 Scenes ({scenes.length})</h3>
            <button
              onClick={addScene}
              className='text-xs bg-black text-white px-2 py-1 rounded hover:bg-gray-800'
            >
              + Add Scene
            </button>
          </div>

          <div className='space-y-4 max-h-[500px] overflow-y-auto pr-2 border-t pt-4 dark:border-gray-700'>
            {scenes.map((scene, idx) => {
              const sceneIdTrimmed = (scene.id ?? '').trim();
              const isDupId = Boolean(sceneIdTrimmed && validation.duplicateSceneIds.has(sceneIdTrimmed));
              const hasChoices = Array.isArray(scene.choices) && scene.choices.length > 0;
              const isPromptName = scene.command === 'PROMPT_NAME';

              return (
              <div
                key={scene._draftKey || `scene_idx_${idx}`}
                className={`p-3 border rounded-xl bg-gray-50 dark:bg-gray-900/30 space-y-2 relative ${
                  isDupId ? 'border-red-400 dark:border-red-700' : 'dark:border-gray-600'
                }`}
              >
                <div className='absolute top-2 right-2'>
                  <button
                    type='button'
                    onClick={() => deleteScene(idx)}
                    className='text-red-400 hover:text-red-600 font-bold text-xs'
                  >
                    ✕
                  </button>
                </div>
                
                <div>
                  <Input
                    label='Scene ID'
                    value={scene.id}
                    onChange={(e: any) =>
                      updateScene(idx, 'id', e.target.value)
                    }
                  />
                  {isDupId && (
                    <p className='text-[11px] font-bold text-red-600 dark:text-red-400 mt-1'>
                      Duplicate Scene ID — each scene must have a unique ID.
                    </p>
                  )}
                </div>

                <label className='flex items-center gap-2 text-sm cursor-pointer'>
                    <input
                      type='checkbox'
                      checked={isPromptName}
                      onChange={(e) =>
                        updateScene(idx, 'command', e.target.checked ? 'PROMPT_NAME' : undefined)
                      }
                    />
                    <span>Is this a Name-Prompt scene?</span>
                  </label>
                  {isPromptName && hasChoices && (
                    <p className='text-[11px] font-bold text-amber-700 dark:text-amber-300'>
                      Name-Prompt scenes cannot use branching choices. Remove choices or uncheck this option.
                    </p>
                  )}

                <div className='grid grid-cols-3 gap-2'>
                  <Input
                    label='Speaker'
                    value={scene.speakerName}
                    onChange={(e: any) =>
                      updateScene(idx, 'speakerName', e.target.value)
                    }
                  />
                  <div className='col-span-2'>
                    <Input
                      label='Sprite URL (Optional)'
                      value={scene.speakerSprite}
                      onChange={(e: any) =>
                        updateScene(idx, 'speakerSprite', e.target.value)
                      }
                    />
                  </div>
                </div>

                <div>
                  <label className='text-xs font-bold text-gray-500 uppercase'>
                    Dialogue Text
                  </label>
                  <textarea
                    className='w-full p-2 border rounded text-sm h-20 dark:bg-gray-800 dark:border-gray-600'
                    value={scene.text}
                    onChange={(e) => updateScene(idx, 'text', e.target.value)}
                  />
                </div>

                <div className='grid grid-cols-2 gap-2'>
                  <Input
                    label='Background URL'
                    value={scene.backgroundUrl}
                    onChange={(e: any) =>
                      updateScene(idx, 'backgroundUrl', e.target.value)
                    }
                  />
                  <Input
                    label='Music URL'
                    value={scene.musicUrl}
                    onChange={(e: any) =>
                      updateScene(idx, 'musicUrl', e.target.value)
                    }
                  />
                </div>

                <div className='pt-2'>
                  <Input
                    label='Video URL'
                    value={scene.videoUrl}
                    onChange={(e: any) =>
                      updateScene(idx, 'videoUrl', e.target.value)
                    }
                  />
                </div>

                <div className='flex gap-4 pt-2'>
                  <label className='flex items-center gap-2 text-sm cursor-pointer'>
                    <input
                      type='checkbox'
                      checked={scene.fadeIn ?? true}
                      onChange={(e) =>
                        updateScene(idx, 'fadeIn', e.target.checked)
                      }
                    />
                    <span>Fade In</span>
                  </label>
                  <label className='flex items-center gap-2 text-sm cursor-pointer'>
                    <input
                      type='checkbox'
                      checked={scene.fadeOut ?? true}
                      onChange={(e) =>
                        updateScene(idx, 'fadeOut', e.target.checked)
                      }
                    />
                    <span>Fade Out</span>
                  </label>
                  {scene.videoUrl && (
                    <label className='flex items-center gap-2 text-sm cursor-pointer'>
                      <input
                        type='checkbox'
                        checked={scene.loopVideo ?? true}
                        onChange={(e) =>
                          updateScene(idx, 'loopVideo', e.target.checked)
                        }
                      />
                      <span>Loop Video</span>
                    </label>
                  )}
                </div>

                <div className='pt-2 border-t dark:border-gray-700 space-y-2'>
                  <Input
                    label="Next Scene ID (Leave empty for 'Next in List')"
                    value={scene.nextSceneId ?? ''}
                    onChange={(e: any) =>
                      updateScene(idx, 'nextSceneId', e.target.value)
                    }
                  />

                  <div className='pt-2 border-t border-dashed dark:border-gray-700 space-y-2'>
                    <div className='flex items-center justify-between'>
                      <span className='text-xs font-bold uppercase text-gray-600 dark:text-gray-300'>
                        Choices (Optional)
                      </span>
                      <button
                        type='button'
                        onClick={() => addChoice(idx)}
                        disabled={isPromptName}
                        title={isPromptName ? 'Disable Name-Prompt to add choices' : 'Add a branching choice'}
                        className='text-[11px] font-bold px-2 py-1 rounded bg-indigo-600 text-white hover:bg-indigo-500 disabled:opacity-40 disabled:cursor-not-allowed'
                      >
                        + Add Choice
                      </button>
                    </div>

                    {hasChoices ? (
                      <div className='space-y-2'>
                        {(scene.choices || []).map((choice, cIdx) => {
                          const targetVal = choice.nextSceneId ?? 'END';
                          const targetMissing =
                            Boolean(targetVal) &&
                            targetVal !== 'END' &&
                            !validSceneIdOptions.includes(targetVal);

                          return (
                            <div
                              key={cIdx}
                              className='grid grid-cols-12 gap-1.5 items-center bg-white dark:bg-gray-800 p-2 rounded-lg border dark:border-gray-700'
                            >
                              <input
                                type='text'
                                className='col-span-6 p-1.5 text-xs border rounded dark:bg-gray-900 dark:border-gray-600'
                                placeholder='Choice text...'
                                value={choice.text}
                                onChange={(e) =>
                                  updateChoice(idx, cIdx, 'text', e.target.value)
                                }
                              />
                              <select
                                className={`col-span-5 p-1.5 text-xs border rounded dark:bg-gray-900 ${
                                  targetMissing
                                    ? 'border-amber-400 text-amber-800 dark:text-amber-300'
                                    : 'dark:border-gray-600'
                                }`}
                                value={targetVal}
                                onChange={(e) =>
                                  updateChoice(idx, cIdx, 'nextSceneId', e.target.value)
                                }
                              >
                                <option value='END'>END (Finish Story)</option>
                                {validSceneIdOptions.map((optId) => (
                                  <option key={optId} value={optId}>
                                    {optId}
                                  </option>
                                ))}
                                {targetMissing && (
                                  <option value={targetVal}>
                                    {targetVal} (missing)
                                  </option>
                                )}
                              </select>
                              <button
                                type='button'
                                onClick={() => removeChoice(idx, cIdx)}
                                className='col-span-1 text-red-400 hover:text-red-600 font-bold text-xs text-center'
                                title='Remove choice'
                              >
                                ✕
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <p className='text-[11px] text-gray-400 italic'>
                        No choices — player advances with Next →.
                      </p>
                    )}
                  </div>
                </div>
              </div>
              );
            })}
            {scenes.length === 0 && (
              <p className='text-gray-400 text-sm text-center'>No scenes yet.</p>
            )}
          </div>
        </div>

        {/* REWARDS */}
        <div className='p-4 bg-yellow-50 dark:bg-yellow-900/10 rounded-xl border border-yellow-100 dark:border-yellow-800 space-y-2'>
          <h3 className='text-xs font-bold uppercase text-yellow-600'>
            Completion Rewards
          </h3>
          <div className='grid grid-cols-1 sm:grid-cols-3 gap-2'>
            <Input
              label='XP'
              type='number'
              value={rewardXp}
              onChange={(e: any) => setRewardXp(Number(e.target.value))}
            />
            <Input
              label='Gold'
              type='number'
              value={rewardGold}
              onChange={(e: any) => setRewardGold(Number(e.target.value))}
            />
            <Input
              label='Story Flag'
              value={storyFlag}
              onChange={(e: any) => setStoryFlag(e.target.value)}
            />
          </div>
          <p className='text-[11px] text-amber-700 dark:text-amber-300 leading-snug'>
            XP, Gold, and Story Flag are granted once per game on story completion (deferred until a matching victory if reached via manual code). Use Story Flag to unlock map locations or sub-areas through their unlock requirements.
          </p>
        </div>

        <button
          type='button'
          onClick={saveStory}
          disabled={isSaving || validation.hasBlockingErrors}
          className='w-full py-3 bg-black text-white dark:bg-white dark:text-black rounded-xl font-bold text-lg hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed'
        >
          {isSaving ? 'Saving...' : '💾 Save Story Event'}
        </button>
      </div>

      {/* RIGHT: LIST */}
      <div className='border-l pl-6 dark:border-gray-700 space-y-4'>
        <h3 className='font-bold text-gray-400 uppercase text-xs'>
          Existing Stories
        </h3>
        <input
          className='w-full p-2 border rounded text-sm mb-4 dark:bg-gray-800 dark:border-gray-600'
          placeholder='Search stories...'
          value={searchTerm}
          onChange={(e) => setSearchTerm(e.target.value)}
        />

        <div className='space-y-2 h-[600px] overflow-y-auto'>
          {stories
            .filter((s) =>
              s.title.toLowerCase().includes(searchTerm.toLowerCase())
            )
            .map((s) => (
              <div
                key={s.id}
                onClick={() => loadStoryToEdit(s)}
                className={`p-3 border rounded-lg cursor-pointer hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors ${                  editingId === s.id
                    ? 'border-black ring-1 ring-black dark:border-white'
                    : 'dark:border-gray-600'
                }`}>
                <div className='flex justify-between items-start'>
                  <div>
                    <div className='font-bold text-sm'>{s.title}</div>
                    <div className='text-xs text-gray-500 font-mono mt-1'>
                      {s.id}
                    </div>
                  </div>
                  <span
                    className={`text-[10px] font-bold px-2 py-1 rounded uppercase ${                      s.oneTime
                        ? 'bg-purple-100 text-purple-600'
                        : 'bg-green-100 text-green-600'
                    }`}>
                    {s.triggerType}
                  </span>
                </div>
                <div className='mt-2 text-xs text-gray-400'>
                  {s.scenes?.length || 0} Scenes • Rewards:{' '}
                  {(() => {
                    const parts: string[] = [];
                    if (s.rewards?.xp) parts.push(`${s.rewards.xp} XP`);
                    if (s.rewards?.gold) parts.push(`${s.rewards.gold}g`);
                    if (s.rewards?.unlockMapId) parts.push(`Map:${s.rewards.unlockMapId}`);
                    if (s.rewards?.unlockEncounterId) parts.push(`Enc:${s.rewards.unlockEncounterId}`);
                    if (s.rewards?.storyFlag) parts.push(`Flag:${s.rewards.storyFlag}`);
                    return parts.length > 0 ? parts.join(', ') : 'None';
                  })()}
                </div>
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    deleteStory(s.id);
                  }}
                  className='mt-2 text-red-400 hover:text-red-600 text-xs font-bold underline'
                >
                  Delete
                </button>
              </div>
            ))}
        </div>
      </div>
    </div>
  );
}
