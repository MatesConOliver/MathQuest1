'use client';

import { useState, useMemo, useEffect, useRef } from 'react';
import { StoryEvent } from '@/types/game';
import { TypewriterText } from './TypewriterText';
import { callApi } from '@/lib/firebase';
import {
  collectStoryPreloadAssets,
  isStaleRunApiError,
  preloadStoryAssetsWithTimeout,
  STORY_PRELOAD_TIMEOUT_MS,
  STORY_RECOVERY_RETRY_LABEL,
  STORY_RECOVERY_TITLE,
  STORY_STALE_RUN_BUTTON,
  STORY_STALE_RUN_DESC,
  STORY_STALE_RUN_TITLE,
  StoryOrigin,
  StoryPreloadAsset,
  validateStoryEvent,
} from '@/lib/progression';
import { useAudio } from '@/context/AudioContext';

interface StoryPlayerProps {
  story: StoryEvent;
  origin?: StoryOrigin | null;
  onComplete: () => void;
  onStaleRun?: () => void;
  onInvalidStory?: () => void;
}

// --- Preloading Helpers with AbortSignal & listener cleanup ---
const loadMediaElementAsset = (asset: StoryPreloadAsset, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason || new Error('aborted'));
      return;
    }

    let settled = false;
    const finish = (err?: unknown) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      cleanup();
      if (err !== undefined) reject(err);
      else resolve();
    };

    let cleanup = () => {};
    const onAbort = () => finish(signal.reason || new Error('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });

    if (asset.kind === 'image') {
      const img = new Image();
      cleanup = () => {
        img.onload = null;
        img.onerror = null;
      };
      img.onload = () => finish();
      img.onerror = (e) => finish(e);
      img.src = asset.url;
      return;
    }

    if (asset.kind === 'video') {
      const video = document.createElement('video');
      video.preload = 'auto';
      cleanup = () => {
        video.oncanplaythrough = null;
        video.onerror = null;
        video.removeAttribute('src');
        video.load();
      };
      video.oncanplaythrough = () => finish();
      video.onerror = (e) => finish(e);
      video.src = asset.url;
      return;
    }

    if (asset.kind === 'audio') {
      const audioEl = new Audio();
      audioEl.preload = 'auto';
      cleanup = () => {
        audioEl.oncanplaythrough = null;
        audioEl.onerror = null;
        audioEl.removeAttribute('src');
        audioEl.load();
      };
      audioEl.oncanplaythrough = () => finish();
      audioEl.onerror = (e) => finish(e);
      audioEl.src = asset.url;
      return;
    }

    finish();
  });

export function StoryPlayer({
  story,
  origin = null,
  onComplete,
  onStaleRun,
  onInvalidStory,
}: StoryPlayerProps) {
  const storyInstanceKey = `${story.id}:${origin?.uid ?? ''}:${origin ? (origin.runId ?? '__legacy__') : '__unknown__'}`;
  const storyValidation = useMemo(() => validateStoryEvent(story), [story]);
  const initialSceneId = storyValidation.valid ? story.scenes[0].id : '';

  const [currentSceneId, setCurrentSceneId] = useState<string>(initialSceneId);
  const [opacity, setOpacity] = useState(0);
  const [transitionDuration, setTransitionDuration] = useState(500);
  const [name, setName] = useState('');
  const [nameError, setNameError] = useState('');
  const [isStaleRun, setIsStaleRun] = useState(false);
  const [invalidStoryError, setInvalidStoryError] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isPreloading, setIsPreloading] = useState(true);
  const [essentialMediaFailed, setEssentialMediaFailed] = useState(false);

  const fadeTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const instanceGenRef = useRef(0);
  const capturedOriginRef = useRef<StoryOrigin | null>(origin);
  const legitimateEndRef = useRef(false);
  const invalidNotifiedRef = useRef(false);

  const audio = useAudio();
  const originalMusicTrack = useRef<string | null>(null);

  // Reset instance state, timers, and captured origin whenever the story/origin identity changes.
  useEffect(() => {
    instanceGenRef.current += 1;
    capturedOriginRef.current = origin;
    legitimateEndRef.current = false;
    invalidNotifiedRef.current = false;
    if (fadeTimeoutRef.current) {
      clearTimeout(fadeTimeoutRef.current);
      fadeTimeoutRef.current = null;
    }
    setCurrentSceneId(storyValidation.valid ? story.scenes[0].id : '');
    setOpacity(0);
    setTransitionDuration(500);
    setName('');
    setNameError('');
    setIsStaleRun(false);
    setInvalidStoryError(!storyValidation.valid);
    setIsSubmitting(false);
    setIsPreloading(storyValidation.valid);
    setEssentialMediaFailed(false);
  }, [storyInstanceKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // Track mount lifetime and clear pending transition timers on unmount.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      instanceGenRef.current += 1;
      if (fadeTimeoutRef.current) {
        clearTimeout(fadeTimeoutRef.current);
        fadeTimeoutRef.current = null;
      }
    };
  }, []);

  // --- Store and manage music ---
  useEffect(() => {
    if (audio) {
      originalMusicTrack.current = audio.currentTrack;
    }

    return () => {
      if (audio && originalMusicTrack.current) {
        audio.playTrack(originalMusicTrack.current);
      } else if (audio) {
        audio.stopTrack();
      }
    };
  }, [audio?.playTrack, audio?.stopTrack]);

  // --- Preloading Effect with bounded timeout and stale cancellation ---
  useEffect(() => {
    if (!storyValidation.valid) {
      setIsPreloading(false);
      setInvalidStoryError(true);
      return;
    }
    const gen = instanceGenRef.current;
    const abortController = new AbortController();
    const assets = collectStoryPreloadAssets(story.scenes);

    const runPreload = async () => {
      const summary = await preloadStoryAssetsWithTimeout({
        assets,
        loadAsset: loadMediaElementAsset,
        timeoutMs: STORY_PRELOAD_TIMEOUT_MS,
        signal: abortController.signal,
        isStale: () => !mountedRef.current || instanceGenRef.current !== gen,
      });
      if (!mountedRef.current || instanceGenRef.current !== gen || summary.stale) {
        return;
      }
      if (summary.failedEssentialUrls.length > 0) {
        setEssentialMediaFailed(true);
      }
      setIsPreloading(false);
    };

    void runPreload();
    return () => {
      abortController.abort();
    };
  }, [storyInstanceKey, story, storyValidation.valid]);

  const currentScene = useMemo(() => {
    if (!currentSceneId) return undefined;
    return story.scenes.find((s) => s.id === currentSceneId);
  }, [currentSceneId, story.scenes]);

  // --- Main Scene Logic & Music Control ---
  useEffect(() => {
    if (isPreloading || isStaleRun || invalidStoryError || essentialMediaFailed) return;
    const gen = instanceGenRef.current;

    if (!currentScene) {
      // Never auto-complete on missing/invalid scene references.
      if (!legitimateEndRef.current && mountedRef.current && instanceGenRef.current === gen) {
        setInvalidStoryError(true);
        if (!invalidNotifiedRef.current) {
          invalidNotifiedRef.current = true;
          onInvalidStory?.();
        }
      }
      return;
    }

    if (audio) {
      if (currentScene.musicUrl) {
        audio.playTrack(currentScene.musicUrl);
      } else {
        audio.stopTrack();
      }
    }

    setTransitionDuration(currentScene.fadeIn ?? true ? 500 : 0);
    const timer = setTimeout(() => {
      if (mountedRef.current && instanceGenRef.current === gen) {
        setOpacity(1);
      }
    }, 50);
    return () => clearTimeout(timer);
  }, [
    currentScene,
    isPreloading,
    isStaleRun,
    invalidStoryError,
    essentialMediaFailed,
    onInvalidStory,
    audio?.playTrack,
    audio?.stopTrack,
  ]);

  // Notify parent once if validation failed before playing any scene.
  useEffect(() => {
    if (invalidStoryError && !invalidNotifiedRef.current && onInvalidStory) {
      invalidNotifiedRef.current = true;
      onInvalidStory();
    }
  }, [invalidStoryError, onInvalidStory]);

  // --- Transition and other handlers ---
  const transitionToScene = (nextId: string) => {
    if (isStaleRun || invalidStoryError || essentialMediaFailed) return;
    const gen = instanceGenRef.current;
    const shouldFadeOut = currentScene?.fadeOut ?? true;
    if (fadeTimeoutRef.current) {
      clearTimeout(fadeTimeoutRef.current);
    }

    const trimmedNextId = nextId.trim();
    if (trimmedNextId !== 'END' && !story.scenes.some((s) => s.id === trimmedNextId)) {
      setInvalidStoryError(true);
      if (!invalidNotifiedRef.current) {
        invalidNotifiedRef.current = true;
        onInvalidStory?.();
      }
      return;
    }

    setTransitionDuration(shouldFadeOut ? 500 : 0);
    setOpacity(0);

    fadeTimeoutRef.current = setTimeout(() => {
      fadeTimeoutRef.current = null;
      if (!mountedRef.current || instanceGenRef.current !== gen) {
        return;
      }
      if (trimmedNextId === 'END') {
        legitimateEndRef.current = true;
        onComplete();
        return;
      }
      setCurrentSceneId(trimmedNextId);
    }, shouldFadeOut ? 500 : 10);
  };

  const handleNext = () => {
    if (isStaleRun || invalidStoryError || essentialMediaFailed) return;
    if (currentScene?.command === 'PROMPT_NAME' || (currentScene?.choices && currentScene.choices.length > 0)) return;
    transitionToScene(currentScene?.nextSceneId || 'END');
  };

  const handleChoice = (nextId: string) => {
    if (isStaleRun || invalidStoryError || essentialMediaFailed) return;
    transitionToScene(nextId);
  };

  const handleNameSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || isSubmitting || isStaleRun) return;

    const gen = instanceGenRef.current;
    const expectedOrigin = capturedOriginRef.current;
    if (!expectedOrigin) {
      setIsStaleRun(true);
      setNameError('');
      return;
    }

    setIsSubmitting(true);
    setNameError('');
    try {
      await callApi('updateCharacterName', {
        name: trimmed,
        expectedRunId: expectedOrigin.runId,
      });
      if (!mountedRef.current || instanceGenRef.current !== gen) {
        return;
      }
      transitionToScene(currentScene?.nextSceneId || 'END');
    } catch (error) {
      if (!mountedRef.current || instanceGenRef.current !== gen) {
        return;
      }
      if (isStaleRunApiError(error)) {
        if (fadeTimeoutRef.current) {
          clearTimeout(fadeTimeoutRef.current);
          fadeTimeoutRef.current = null;
        }
        setIsStaleRun(true);
        setNameError('');
        return;
      }
      console.error("Error updating name:", error);
      setNameError("There was an error saving your name. Please check your connection and try again.");
    } finally {
      if (mountedRef.current && instanceGenRef.current === gen) {
        setIsSubmitting(false);
      }
    }
  };

  const handleVideoEnd = () => {
    if (currentScene?.videoUrl && !(currentScene.loopVideo ?? true)) {
      handleNext();
    }
  };

  if (isStaleRun) {
    return (
      <div
        role="dialog"
        aria-modal="true"
        className="fixed inset-0 z-50 flex items-center justify-center bg-gray-950/90 p-4 backdrop-blur-sm"
      >
        <div className="w-full max-w-md space-y-4 rounded-2xl border border-amber-400/40 bg-white p-6 text-center shadow-2xl dark:border-amber-500/30 dark:bg-gray-900">
          <div
            aria-hidden="true"
            className="mx-auto flex h-12 w-12 items-center justify-center rounded-full border border-amber-400/40 bg-amber-100 text-2xl dark:border-amber-500/30 dark:bg-amber-500/10"
          >
            ⚠️
          </div>
          <h1 className="text-xl font-bold text-gray-900 dark:text-white">
            {STORY_STALE_RUN_TITLE}
          </h1>
          <p className="text-sm leading-relaxed text-gray-700 dark:text-gray-300">
            {STORY_STALE_RUN_DESC}
          </p>
          <button
            type="button"
            onClick={() => onStaleRun?.()}
            className="min-h-11 w-full rounded-xl bg-amber-500 px-4 py-2.5 text-sm font-bold text-gray-950 transition-colors hover:bg-amber-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500"
          >
            {STORY_STALE_RUN_BUTTON}
          </button>
        </div>
      </div>
    );
  }

  if (invalidStoryError || essentialMediaFailed) {
    return (
      <div
        role="dialog"
        aria-modal="true"
        className="fixed inset-0 z-50 flex items-center justify-center bg-gray-950/90 p-4 backdrop-blur-sm"
      >
        <div className="w-full max-w-md space-y-4 rounded-2xl border border-amber-400/40 bg-white p-6 text-center shadow-2xl dark:border-amber-500/30 dark:bg-gray-900">
          <div
            aria-hidden="true"
            className="mx-auto flex h-12 w-12 items-center justify-center rounded-full border border-amber-400/40 bg-amber-100 text-2xl dark:border-amber-500/30 dark:bg-amber-500/10"
          >
            📜
          </div>
          <h1 className="text-xl font-bold text-gray-900 dark:text-white">
            {STORY_RECOVERY_TITLE}
          </h1>
          <p role="alert" className="text-sm leading-relaxed text-gray-700 dark:text-gray-300">
            {essentialMediaFailed
              ? "We couldn't load the video needed for this scene. Please check your connection and try again."
              : "This story couldn't be displayed properly right now. Your progress is safe — please try again later."}
          </p>
          {onInvalidStory && (
            <button
              type="button"
              onClick={() => onInvalidStory()}
              className="min-h-11 w-full rounded-xl bg-amber-500 px-4 py-2.5 text-sm font-bold text-gray-950 transition-colors hover:bg-amber-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500"
            >
              {STORY_RECOVERY_RETRY_LABEL}
            </button>
          )}
        </div>
      </div>
    );
  }

  if (isPreloading) {
    return (
      <div className="fixed inset-0 bg-black z-50 flex items-center justify-center text-white">
        <p>Loading Story...</p>
      </div>
    );
  }

  if (!currentScene) return null;

  const isClickableOverlay = !currentScene.text && !currentScene.choices && currentScene.command !== 'PROMPT_NAME';

  return (
    <div
      className={'fixed inset-0 z-50 flex flex-col justify-end'}
      style={{ transition: `opacity ${transitionDuration}ms ease-in-out`, opacity: opacity }}
      onClick={isClickableOverlay ? handleNext : undefined}
    >
      <div className={`absolute inset-0 ${!currentScene.videoUrl ? 'bg-black' : ''}`}>
        {currentScene.videoUrl ? (
          <video
            key={currentScene.id}
            src={currentScene.videoUrl}
            autoPlay
            muted
            loop={currentScene.loopVideo ?? true}
            onEnded={handleVideoEnd}
            className='w-full h-full object-cover'
          />
        ) : (
          <>
            {currentScene.backgroundUrl && <img src={currentScene.backgroundUrl} className='w-full h-full object-cover' alt='Background' />}
            {currentScene.speakerSprite && (
              <div className='absolute bottom-0 left-1/2 -translate-x-1/2 h-2/3'>
                <img src={currentScene.speakerSprite} className='h-full w-auto object-contain' alt={currentScene.speakerName} />
              </div>
            )}
          </>
        )}
      </div>

      {currentScene.text && (
        <div className='relative m-4 p-6 bg-white/90 dark:bg-black/80 backdrop-blur-md rounded-xl border-2 border-gray-300 dark:border-gray-700 shadow-lg'>
          {currentScene.speakerName && currentScene.speakerName.toLowerCase() !== 'narrator' && (
            <div className='absolute -top-4 left-8 bg-blue-500 text-white font-bold px-4 py-1 rounded-full text-lg'>
              {currentScene.speakerName}
            </div>
          )}

          <TypewriterText text={currentScene.text} speed={30} className='text-xl text-gray-900 dark:text-gray-100 mb-4 min-h-[60px]' />

          {currentScene.command === 'PROMPT_NAME' ? (
            <form onSubmit={handleNameSubmit} className="space-y-2">
              <div className="flex items-center space-x-2">
                <input
                  type="text"
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value);
                    if (nameError) setNameError('');
                  }}
                  className="flex-grow p-2 rounded-lg border border-gray-400 dark:bg-gray-700 dark:text-white"
                  placeholder="Enter your name..."
                  required
                  minLength={2}
                  maxLength={50}
                />
                <button type="submit" disabled={isSubmitting} className="bg-green-600 hover:bg-green-700 text-white font-bold py-2 px-4 rounded-lg transition disabled:opacity-50">
                  {isSubmitting ? 'Saving...' : 'Confirm'}
                </button>
              </div>
              {nameError && (
                <p role="alert" className="text-sm font-medium text-red-700 dark:text-red-300">
                  {nameError}
                </p>
              )}
            </form>
          ) : (
            <div className='flex justify-end space-x-4'>
              {currentScene.choices ? (
                currentScene.choices.map((choice, idx) => (
                  <button
                    key={idx}
                    onClick={() => handleChoice(choice.nextSceneId)}
                    className='bg-blue-600 hover:bg-blue-700 text-white font-bold py-2 px-4 rounded-lg transition'
                  >
                    {choice.text}
                  </button>
                ))
              ) : (
                <button
                  onClick={handleNext}
                  className='bg-green-600 hover:bg-green-700 text-white font-bold py-2 px-4 rounded-lg transition'
                >
                  Next →
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
