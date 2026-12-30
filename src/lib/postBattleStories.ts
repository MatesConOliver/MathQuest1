import type { StoryEvent } from '@/types/game';
import {
  advanceStoryQueue,
  createEmptyStoryQueue,
  enqueueStories,
  getLevelsGainedList,
  type QueuedStoryEntry,
  type StoryQueueState,
} from '@/lib/storyQueue';
import type { StoryOrigin } from '@/lib/progression';

export type PendingPostBattleNavigation = 'map' | 'fight_again' | null;

export type PostBattleStoryStatus =
  | 'idle'
  | 'fetching'
  | 'ready'
  | 'playing'
  | 'fetch_error'
  | 'save_error';

export const CHECKING_STORY_MSG = 'Checking story...';
export const STORY_FETCH_ERROR_MSG =
  'Could not check for the upcoming story. Check your connection and try again, or continue to the map.';

export interface FetchPostBattleStoriesParams {
  outcome: 'win' | 'loss';
  battleId?: string;
  encounterId?: string;
  oldLevel: number;
  newLevel: number;
  origin: StoryOrigin;
}

export interface LookupStoryRequest {
  trigger: 'ON_VICTORY' | 'ON_DEFEAT' | 'ON_LEVEL_UP';
  triggerCondition: string;
  excludeStoryIds?: string[];
}

export interface PostBattleStorySnapshot {
  status: PostBattleStoryStatus;
  queue: StoryQueueState;
  pendingNavigation: PendingPostBattleNavigation;
  errorMessage: string;
  origin: StoryOrigin | null;
  seenStoryIds: string[];
  lastFetchParams: FetchPostBattleStoriesParams | null;
}

export function createInitialPostBattleStorySnapshot(): PostBattleStorySnapshot {
  return {
    status: 'idle',
    queue: createEmptyStoryQueue(),
    pendingNavigation: null,
    errorMessage: '',
    origin: null,
    seenStoryIds: [],
    lastFetchParams: null,
  };
}

export interface FetchPostBattleStoriesOutcome {
  entries: QueuedStoryEntry[];
  seenStoryIds: string[];
  hadNetworkError: boolean;
}

/**
 * Queries ON_VICTORY / ON_DEFEAT and ascending ON_LEVEL_UP stories safely against
 * BOTH the current deployed `getStoryForTrigger` (which ignores `excludeStoryIds`)
 * and the updated repeatable-aware version.
 *
 * - Runs at most 1 lookup for the battle outcome + 1 per gained level (bounded).
 * - Deduplicates returned stories client-side by `story.id` so an older backend
 *   ignoring `excludeStoryIds` can never loop or enqueue duplicates.
 * - Resolves immediately on HTTP 200 JSON `null` with zero artificial waits.
 */
export async function fetchPostBattleStoryEntries(
  params: FetchPostBattleStoriesParams,
  lookupStory: (request: LookupStoryRequest) => Promise<StoryEvent | null | undefined>,
  isCurrent: () => boolean = () => true,
  existingSeenStoryIds: string[] = []
): Promise<FetchPostBattleStoriesOutcome> {
  const dedupeId = params.battleId || `${params.outcome}:${params.encounterId || 'unknown'}`;
  const entries: QueuedStoryEntry[] = [];
  const seenIds = new Set<string>(existingSeenStoryIds);
  let hadNetworkError = false;

  const outcomeTrigger = params.outcome === 'win' ? 'ON_VICTORY' : 'ON_DEFEAT';
  if (params.encounterId) {
    try {
      const outcomeStory = await lookupStory({
        trigger: outcomeTrigger,
        triggerCondition: params.encounterId,
      });
      if (!isCurrent()) {
        return { entries: [], seenStoryIds: Array.from(seenIds), hadNetworkError: false };
      }
      if (outcomeStory && typeof outcomeStory.id === 'string' && outcomeStory.id.trim()) {
        const storyId = outcomeStory.id.trim();
        if (!seenIds.has(storyId)) {
          seenIds.add(storyId);
          entries.push({
            story: outcomeStory,
            origin: params.origin,
            eventKey: `${params.outcome}:${dedupeId}:${storyId}`,
            source: params.outcome === 'win' ? 'victory' : 'defeat',
          });
        }
      }
    } catch {
      if (!isCurrent()) {
        return { entries: [], seenStoryIds: Array.from(seenIds), hadNetworkError: false };
      }
      hadNetworkError = true;
    }
  }

  if (params.outcome === 'win') {
    const gainedLevels = getLevelsGainedList(params.oldLevel, params.newLevel);
    for (const lvl of gainedLevels) {
      if (!isCurrent()) {
        return { entries: [], seenStoryIds: Array.from(seenIds), hadNetworkError: false };
      }
      try {
        const lvlStory = await lookupStory({
          trigger: 'ON_LEVEL_UP',
          triggerCondition: String(lvl),
          excludeStoryIds: Array.from(seenIds),
        });
        if (!isCurrent()) {
          return { entries: [], seenStoryIds: Array.from(seenIds), hadNetworkError: false };
        }
        if (lvlStory && typeof lvlStory.id === 'string' && lvlStory.id.trim()) {
          const storyId = lvlStory.id.trim();
          if (!seenIds.has(storyId)) {
            seenIds.add(storyId);
            entries.push({
              story: lvlStory,
              origin: params.origin,
              eventKey: `level_up:${dedupeId}:${lvl}:${storyId}`,
              source: 'level_up',
            });
          }
        }
      } catch {
        if (!isCurrent()) {
          return { entries: [], seenStoryIds: Array.from(seenIds), hadNetworkError: false };
        }
        hadNetworkError = true;
      }
    }
  }

  return {
    entries,
    seenStoryIds: Array.from(seenIds),
    hadNetworkError,
  };
}

export interface NavigationDecision {
  snapshot: PostBattleStorySnapshot;
  action: 'none' | 'navigate_map' | 'fight_again';
}

/**
 * Handles a player clicking Return to Map or Fight Again / Try Again.
 * Preserves requested navigation while a story lookup is still in flight so the
 * player never loses stories and never has to click twice.
 */
export function resolvePostBattleNavigationRequest(
  snapshot: PostBattleStorySnapshot,
  intent: 'map' | 'fight_again'
): NavigationDecision {
  if (snapshot.status === 'fetching') {
    return {
      snapshot: { ...snapshot, pendingNavigation: intent },
      action: 'none',
    };
  }

  if (snapshot.status === 'ready' && snapshot.queue.active) {
    return {
      snapshot: {
        ...snapshot,
        status: 'playing',
        pendingNavigation: intent,
        errorMessage: '',
      },
      action: 'none',
    };
  }

  if (snapshot.status === 'playing' || snapshot.status === 'save_error') {
    return {
      snapshot: { ...snapshot, pendingNavigation: intent },
      action: 'none',
    };
  }

  if (snapshot.status === 'fetch_error') {
    return {
      snapshot: { ...snapshot, pendingNavigation: intent },
      action: 'none',
    };
  }

  return {
    snapshot: { ...snapshot, pendingNavigation: null },
    action: intent === 'map' ? 'navigate_map' : 'fight_again',
  };
}

/**
 * Resolves the state transition once `fetchPostBattleStoryEntries` completes.
 * Automatically executes any preserved navigation when no stories exist, or
 * auto-starts StoryPlayer when stories exist and the player already clicked Return.
 */
export function applyPostBattleFetchResult(
  snapshot: PostBattleStorySnapshot,
  outcome: FetchPostBattleStoriesOutcome
): NavigationDecision {
  const mergedSeen = Array.from(new Set([...snapshot.seenStoryIds, ...outcome.seenStoryIds]));

  if (outcome.entries.length > 0) {
    const nextQueue = enqueueStories(snapshot.queue, outcome.entries);
    const shouldAutoPlay = snapshot.pendingNavigation !== null;
    return {
      snapshot: {
        ...snapshot,
        status: shouldAutoPlay ? 'playing' : 'ready',
        queue: nextQueue,
        seenStoryIds: mergedSeen,
        errorMessage: '',
      },
      action: 'none',
    };
  }

  if (outcome.hadNetworkError) {
    return {
      snapshot: {
        ...snapshot,
        status: 'fetch_error',
        seenStoryIds: mergedSeen,
        errorMessage: STORY_FETCH_ERROR_MSG,
      },
      action: 'none',
    };
  }

  // No stories (HTTP 200 JSON null): proceed immediately with any saved navigation.
  const pending = snapshot.pendingNavigation;
  return {
    snapshot: {
      ...snapshot,
      status: 'idle',
      pendingNavigation: null,
      seenStoryIds: mergedSeen,
      errorMessage: '',
    },
    action: pending === 'map' ? 'navigate_map' : pending === 'fight_again' ? 'fight_again' : 'none',
  };
}

/**
 * Advances after a story finishes (or is skipped after an unrecoverable error),
 * automatically executing the preserved navigation once the queue becomes empty.
 */
export function applyPostBattleStoryAdvance(
  snapshot: PostBattleStorySnapshot,
  currentOrigin?: StoryOrigin | null,
  extraEntries: QueuedStoryEntry[] = [],
  extraSeenStoryIds: string[] = []
): NavigationDecision {
  let nextQueue = advanceStoryQueue(snapshot.queue, currentOrigin);
  if (extraEntries.length > 0) {
    nextQueue = enqueueStories(nextQueue, extraEntries);
  }
  const mergedSeen = Array.from(new Set([...snapshot.seenStoryIds, ...extraSeenStoryIds]));

  if (nextQueue.active) {
    return {
      snapshot: {
        ...snapshot,
        status: 'playing',
        queue: nextQueue,
        seenStoryIds: mergedSeen,
        errorMessage: '',
      },
      action: 'none',
    };
  }

  const pending = snapshot.pendingNavigation;
  return {
    snapshot: {
      ...snapshot,
      status: 'idle',
      queue: nextQueue,
      pendingNavigation: null,
      seenStoryIds: mergedSeen,
      errorMessage: '',
    },
    action: pending === 'fight_again' ? 'fight_again' : 'navigate_map',
  };
}
