'use client';

import Link from 'next/link';
import {
  STORY_APPLY_FLAG_FAILED_MSG,
  STORY_FINALIZE_NO_STORY_FAILED_MSG,
  STORY_RECOVERY_DESC,
  STORY_RECOVERY_DESC_GENERIC,
  STORY_RECOVERY_LOADING_LABEL,
  STORY_RECOVERY_RETRY_FAILED_MSG,
  STORY_RECOVERY_RETRY_LABEL,
  STORY_RECOVERY_SAVING_LABEL,
  STORY_RECOVERY_TITLE,
  STORY_SAVE_FAILED_MSG,
  type StoryRecoveryKind,
} from '@/lib/progression';

export interface StoryRecoveryModalProps {
  kind: StoryRecoveryKind;
  hasStoryId?: boolean;
  isRetrying: boolean;
  retryFailed: boolean;
  hasVictoryContext?: boolean;
  onRetry: () => void;
  onLogout?: () => void;
  isGM?: boolean;
}

/**
 * Full-screen mandatory recovery overlay shown when a required progression step
 * fails (applying the unlock flag, loading/validating the story, or saving completion).
 *
 * Intentionally provides NO skip, close, or continue-without-story control so
 * mandatory story events cannot be bypassed, while still allowing logout (and
 * GM panel access for the owner).
 */
export function StoryRecoveryModal({
  kind,
  hasStoryId = false,
  isRetrying,
  retryFailed,
  hasVictoryContext = true,
  onRetry,
  onLogout,
  isGM = false,
}: StoryRecoveryModalProps) {
  const description =
    kind === 'apply_flag_error'
      ? STORY_APPLY_FLAG_FAILED_MSG
      : kind === 'finalize_story_error'
      ? hasStoryId
        ? STORY_SAVE_FAILED_MSG
        : STORY_FINALIZE_NO_STORY_FAILED_MSG
      : retryFailed
      ? STORY_RECOVERY_RETRY_FAILED_MSG
      : hasVictoryContext
      ? STORY_RECOVERY_DESC
      : STORY_RECOVERY_DESC_GENERIC;

  const buttonLabel = isRetrying
    ? kind === 'finalize_story_error' || kind === 'apply_flag_error'
      ? STORY_RECOVERY_SAVING_LABEL
      : STORY_RECOVERY_LOADING_LABEL
    : STORY_RECOVERY_RETRY_LABEL;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="story-recovery-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-gray-950/90 p-4 backdrop-blur-sm"
    >
      <div className="w-full max-w-md space-y-4 rounded-2xl border border-amber-400/40 bg-white p-6 text-center shadow-2xl dark:border-amber-500/30 dark:bg-gray-900">
        <div
          aria-hidden="true"
          className="mx-auto flex h-12 w-12 items-center justify-center rounded-full border border-amber-400/40 bg-amber-100 text-2xl dark:border-amber-500/30 dark:bg-amber-500/10"
        >
          📜
        </div>

        <h1
          id="story-recovery-title"
          className="text-xl font-bold text-gray-900 dark:text-white"
        >
          {STORY_RECOVERY_TITLE}
        </h1>

        <p
          role={retryFailed ? 'alert' : undefined}
          className="text-sm leading-relaxed text-gray-700 dark:text-gray-300"
        >
          {description}
        </p>

        <div className="flex flex-col gap-3 pt-2">
          <button
            type="button"
            onClick={onRetry}
            disabled={isRetrying}
            aria-busy={isRetrying}
            className="min-h-11 w-full rounded-xl bg-amber-500 px-4 py-2.5 text-sm font-bold text-gray-950 transition-colors hover:bg-amber-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500 focus-visible:ring-offset-2 disabled:cursor-wait disabled:opacity-60 dark:focus-visible:ring-offset-gray-900"
          >
            {buttonLabel}
          </button>

          {(onLogout || isGM) && (
            <div className="flex flex-wrap items-center justify-center gap-4 pt-1 text-xs">
              {onLogout && (
                <button
                  type="button"
                  onClick={onLogout}
                  className="font-semibold text-gray-600 underline hover:text-gray-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 dark:text-gray-400 dark:hover:text-gray-200"
                >
                  Logout
                </button>
              )}
              {isGM && (
                <Link
                  href="/gm"
                  className="font-semibold text-gray-600 underline hover:text-gray-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 dark:text-gray-400 dark:hover:text-gray-200"
                >
                  Open GM Panel
                </Link>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
