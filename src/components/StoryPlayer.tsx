'use client';

import { useState, useMemo, useEffect, useRef } from 'react';
import { StoryEvent } from '@/types/game';
import { TypewriterText } from './TypewriterText';
import { callApi } from '@/lib/firebase';
import {
  isStaleRunApiError,
  STORY_STALE_RUN_BUTTON,
  STORY_STALE_RUN_DESC,
  STORY_STALE_RUN_TITLE,
  StoryOrigin,
} from '@/lib/progression';
import { useAudio } from '@/context/AudioContext';

interface StoryPlayerProps {
  story: StoryEvent;
  origin?: StoryOrigin | null;
  onComplete: () => void;
  onStaleRun?: () => void;
}

// --- Preloading Helpers ---
const preloadImage = (src: string) => new Promise((resolve, reject) => {
  const img = new Image();
  img.src = src;
  img.onload = resolve;
  img.onerror = reject;
});
const preloadVideo = (src: string) => new Promise((resolve, reject) => {
  const video = document.createElement('video');
  video.src = src;
  video.oncanplaythrough = resolve;
  video.onerror = reject;
});
const preloadAudio = (src: string) => new Promise((resolve, reject) => {
  const audio = new Audio();
  audio.src = src;
  audio.oncanplaythrough = resolve;
  audio.onerror = reject;
});

export function StoryPlayer({ story, origin = null, onComplete, onStaleRun }: StoryPlayerProps) {
  const storyInstanceKey = `${story.id}:${origin?.uid ?? ''}:${origin ? (origin.runId ?? '__legacy__') : '__unknown__'}`;

  const [currentSceneId, setCurrentSceneId] = useState<string | 'END'>(
    story.scenes[0]?.id || 'END'
  );
  const [opacity, setOpacity] = useState(0);
  const [transitionDuration, setTransitionDuration] = useState(500);
  const [name, setName] = useState('');
  const [nameError, setNameError] = useState('');
  const [isStaleRun, setIsStaleRun] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isPreloading, setIsPreloading] = useState(true);

  const fadeTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const instanceGenRef = useRef(0);
  const capturedOriginRef = useRef<StoryOrigin | null>(origin);

  const audio = useAudio();
  const originalMusicTrack = useRef<string | null>(null);

  // Reset instance state, timers, and captured origin whenever the story/origin identity changes.
  useEffect(() => {
    instanceGenRef.current += 1;
    capturedOriginRef.current = origin;
    if (fadeTimeoutRef.current) {
      clearTimeout(fadeTimeoutRef.current);
      fadeTimeoutRef.current = null;
    }
    setCurrentSceneId(story.scenes[0]?.id || 'END');
    setOpacity(0);
    setTransitionDuration(500);
    setName('');
    setNameError('');
    setIsStaleRun(false);
    setIsSubmitting(false);
    setIsPreloading(true);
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

  // --- Preloading Effect ---
  useEffect(() => {
    const gen = instanceGenRef.current;
    const preloadAssets = async () => {
      const urlsToPreload = story.scenes.flatMap(scene =>
        [scene.videoUrl, scene.backgroundUrl, scene.speakerSprite, scene.musicUrl].filter(Boolean) as string[]
      );
      const uniqueUrls = [...new Set(urlsToPreload)];
      const promises = uniqueUrls.map(url => {
        if (url.match(/\.(jpeg|jpg|gif|png|svg)$/i)) return preloadImage(url);
        if (url.match(/\.(mp4|webm|ogg)$/i)) return preloadVideo(url);
        if (url.match(/\.(mp3|wav|ogg)$/i)) return preloadAudio(url);
        return Promise.resolve();
      });
      await Promise.allSettled(promises);
      if (mountedRef.current && instanceGenRef.current === gen) {
        setIsPreloading(false);
      }
    };
    if (story && story.scenes?.length > 0) {
      void preloadAssets();
    } else {
      setIsPreloading(false);
    }
  }, [storyInstanceKey, story]);

  const currentScene = useMemo(() => {
    return story.scenes.find((s) => s.id === currentSceneId);
  }, [currentSceneId, story.scenes]);

  // --- Main Scene Logic & Music Control ---
  useEffect(() => {
    if (isPreloading || isStaleRun) return;
    const gen = instanceGenRef.current;

    if (!currentScene) {
      if (mountedRef.current && instanceGenRef.current === gen) {
        onComplete();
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
  }, [currentScene, onComplete, isPreloading, isStaleRun, audio?.playTrack, audio?.stopTrack]);

  // --- Transition and other handlers ---
  const transitionToScene = (nextId: string) => {
    if (isStaleRun) return;
    const gen = instanceGenRef.current;
    const shouldFadeOut = currentScene?.fadeOut ?? true;
    if (fadeTimeoutRef.current) {
      clearTimeout(fadeTimeoutRef.current);
    }

    setTransitionDuration(shouldFadeOut ? 500 : 0);
    setOpacity(0);

    fadeTimeoutRef.current = setTimeout(() => {
      fadeTimeoutRef.current = null;
      if (!mountedRef.current || instanceGenRef.current !== gen) {
        return;
      }
      if (nextId === 'END') {
        onComplete();
        return;
      }
      setCurrentSceneId(nextId);
    }, shouldFadeOut ? 500 : 10);
  };

  const handleNext = () => {
    if (isStaleRun) return;
    if (currentScene?.command === 'PROMPT_NAME' || (currentScene?.choices && currentScene.choices.length > 0)) return;
    transitionToScene(currentScene?.nextSceneId || 'END');
  };

  const handleChoice = (nextId: string) => {
    if (isStaleRun) return;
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
