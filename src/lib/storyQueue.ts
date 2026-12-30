import type { StoryEvent } from '@/types/game';
import type { StoryOrigin } from '@/lib/progression';
import { LOAD_TIMEOUTS } from '@/lib/characterRun';

export const OPTIONAL_STORY_TIMEOUT_MS = LOAD_TIMEOUTS.STORY_MS;

export interface QueuedStoryEntry {
  story: StoryEvent;
  origin: StoryOrigin;
  /** Unique key preventing duplicate enqueueing of the same narrative event. */
  eventKey: string;
  /** Optional progression flag linked to this story. */
  originFlag?: string;
  /** Optional source metadata (e.g. victory, defeat, level_up, enter_map, login). */
  source?: 'login' | 'first_map' | 'enter_map' | 'victory' | 'defeat' | 'level_up' | 'object_condition';
  /** If true, completing this story should also check newly gained levels. */
  checkLevelUpsAfter?: boolean;
}

export interface StoryQueueState {
  active: QueuedStoryEntry | null;
  pending: QueuedStoryEntry[];
  /** Story IDs already displayed inside the current continuous chain (prevents loops). */
  seenEventKeys: string[];
}

export function createEmptyStoryQueue(): StoryQueueState {
  return {
    active: null,
    pending: [],
    seenEventKeys: [],
  };
}

/**
 * Enqueues one or more stories without ever rendering two StoryPlayers at once.
 * Deduplicates by `eventKey` against active, pending, and already-seen keys.
 */
export function enqueueStories(
  state: StoryQueueState,
  entries: QueuedStoryEntry[],
  options?: { dedupeBySeen?: boolean }
): StoryQueueState {
  if (!entries || entries.length === 0) return state;
  const dedupeBySeen = options?.dedupeBySeen !== false;
  const activeKey = state.active?.eventKey ?? null;
  const existingKeys = new Set<string>(state.pending.map((e) => e.eventKey));
  if (activeKey) existingKeys.add(activeKey);
  if (dedupeBySeen) {
    for (const k of state.seenEventKeys) {
      existingKeys.add(k);
    }
  }

  const additions: QueuedStoryEntry[] = [];
  for (const entry of entries) {
    if (!entry.story?.id || !entry.eventKey) continue;
    if (existingKeys.has(entry.eventKey)) continue;
    existingKeys.add(entry.eventKey);
    additions.push(entry);
  }

  if (additions.length === 0) return state;

  const combined = [...state.pending, ...additions];
  if (!state.active) {
    const [first, ...rest] = combined;
    return {
      active: first,
      pending: rest,
      seenEventKeys: [...state.seenEventKeys, first.eventKey],
    };
  }

  return {
    ...state,
    pending: combined,
  };
}

/**
 * Advances the queue after the active story finishes, keeping any stories
 * belonging to the same origin and skipping stale origins.
 */
export function advanceStoryQueue(
  state: StoryQueueState,
  currentOrigin?: StoryOrigin | null
): StoryQueueState {
  const remaining = currentOrigin
    ? state.pending.filter(
        (item) =>
          item.origin.uid === currentOrigin.uid && item.origin.runId === currentOrigin.runId
      )
    : state.pending;

  if (remaining.length === 0) {
    return {
      active: null,
      pending: [],
      seenEventKeys: state.seenEventKeys,
    };
  }

  const [next, ...rest] = remaining;
  return {
    active: next,
    pending: rest,
    seenEventKeys: state.seenEventKeys.includes(next.eventKey)
      ? state.seenEventKeys
      : [...state.seenEventKeys, next.eventKey],
  };
}

/**
 * Computes all levels gained strictly between oldLevel and newLevel in ascending order.
 */
export function getLevelsGainedList(oldLevel: number, newLevel: number): number[] {
  const start = Math.floor(Number.isFinite(oldLevel) ? oldLevel : 1);
  const end = Math.floor(Number.isFinite(newLevel) ? newLevel : start);
  if (end <= start) return [];
  const levels: number[] = [];
  // Safety cap prevents absurd runaway loops on corrupted data.
  const cappedEnd = Math.min(end, start + 25);
  for (let lvl = start + 1; lvl <= cappedEnd; lvl += 1) {
    levels.push(lvl);
  }
  return levels;
}

/**
 * Checks whether a story queue still matches a live character origin.
 */
export function isStoryQueueOriginValid(
  entry: QueuedStoryEntry | null,
  uid: string | null | undefined,
  runId: string | null | undefined
): boolean {
  if (!entry || !uid) return false;
  return entry.origin.uid === uid && entry.origin.runId === (runId ?? null);
}
