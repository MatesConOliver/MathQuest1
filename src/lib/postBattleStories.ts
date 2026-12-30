import type { StoryEvent } from '@/types/game';
import {
  advanceStoryQueue,
  createEmptyStoryQueue,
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

export interface PostBattleStoryQuery {
  key: string;
  trigger: 'ON_VICTORY' | 'ON_DEFEAT' | 'ON_LEVEL_UP';
  triggerCondition: string;
  source: 'victory' | 'defeat' | 'level_up';
  order: number;
  level?: number;
  /** Optional prefix differentiating chained post-story level checks from initial battle checks. */
  eventKeyPrefix?: string;
}

export type StoryQueryResultStatus = 'found' | 'null' | 'error';

export interface StoryQueryResult {
  query: PostBattleStoryQuery;
  status: StoryQueryResultStatus;
  storyId?: string;
}

export interface PostBattleStorySnapshot {
  status: PostBattleStoryStatus;
  queue: StoryQueueState;
  pendingNavigation: PendingPostBattleNavigation;
  errorMessage: string;
  origin: StoryOrigin | null;
  seenStoryIds: string[];
  failedQueries: PostBattleStoryQuery[];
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
    failedQueries: [],
    lastFetchParams: null,
  };
}

export interface FetchPostBattleStoriesOutcome {
  entries: QueuedStoryEntry[];
  seenStoryIds: string[];
  hadNetworkError: boolean;
  failedQueries: PostBattleStoryQuery[];
  queryResults: StoryQueryResult[];
}

/**
 * Internal metadata map via WeakMap isn't needed across pure snapshots —
 * we attach `narrativeOrder` via an intersected helper type so `storyQueue.ts`
 * remains untouched and fully backward compatible.
 */
type OrderedStoryEntry = QueuedStoryEntry & { narrativeOrder?: number };

function getEntryOrder(entry: QueuedStoryEntry): number {
  const explicit = (entry as OrderedStoryEntry).narrativeOrder;
  if (typeof explicit === 'number' && Number.isFinite(explicit)) {
    return explicit;
  }
  if (entry.source === 'victory' || entry.source === 'defeat') return 0;
  return 1000;
}

function withOrder(entry: QueuedStoryEntry, order: number): QueuedStoryEntry {
  return { ...entry, narrativeOrder: order } as OrderedStoryEntry;
}

function getMinFailedOrder(failedQueries: PostBattleStoryQuery[]): number {
  if (!failedQueries || failedQueries.length === 0) return Number.POSITIVE_INFINITY;
  let min = Number.POSITIVE_INFINITY;
  for (const q of failedQueries) {
    if (q.order < min) min = q.order;
  }
  return min;
}

export function getNextPostBattleOrderBase(snapshot: PostBattleStorySnapshot): number {
  let max = 0;
  const allEntries: QueuedStoryEntry[] = [
    ...(snapshot.queue.active ? [snapshot.queue.active] : []),
    ...snapshot.queue.pending,
  ];
  for (const entry of allEntries) {
    const order = getEntryOrder(entry);
    if (Number.isFinite(order) && order < 1000 && order > max) {
      max = order;
    }
  }
  for (const fq of snapshot.failedQueries) {
    if (fq.order > max) max = fq.order;
  }
  return max + 100;
}

export function buildPostBattleStoryQueries(
  params: FetchPostBattleStoriesParams
): PostBattleStoryQuery[] {
  const dedupeId = params.battleId || `${params.outcome}:${params.encounterId || 'unknown'}`;
  const queries: PostBattleStoryQuery[] = [];
  const outcomeTrigger = params.outcome === 'win' ? 'ON_VICTORY' : 'ON_DEFEAT';

  if (params.encounterId) {
    queries.push({
      key: `${params.outcome}:${dedupeId}:${outcomeTrigger}`,
      trigger: outcomeTrigger,
      triggerCondition: params.encounterId,
      source: params.outcome === 'win' ? 'victory' : 'defeat',
      order: 0,
    });
  }

  if (params.outcome === 'win') {
    const gainedLevels = getLevelsGainedList(params.oldLevel, params.newLevel);
    gainedLevels.forEach((lvl, idx) => {
      queries.push({
        key: `level_up:${dedupeId}:${lvl}`,
        trigger: 'ON_LEVEL_UP',
        triggerCondition: String(lvl),
        source: 'level_up',
        level: lvl,
        order: idx + 1,
      });
    });
  }

  return queries;
}

export function buildChainedLevelUpQueries(
  gainedLevels: number[],
  sourceStoryId: string,
  baseOrder: number
): PostBattleStoryQuery[] {
  return gainedLevels.map((lvl, idx) => ({
    key: `level_up_chain:${sourceStoryId}:${lvl}`,
    trigger: 'ON_LEVEL_UP',
    triggerCondition: String(lvl),
    source: 'level_up',
    level: lvl,
    order: baseOrder + idx,
    eventKeyPrefix: `level_up_chain:${sourceStoryId}:${lvl}`,
  }));
}

/**
 * Merges new entries into a story queue preserving narrative order and
 * deduplicating by `eventKey`. When `keepActive` is false (e.g. paused at
 * `fetch_error` or `ready`), a newly retried earlier story (lower order) is
 * placed ahead of later already-fetched stories.
 */
function mergeQueueEntriesByOrder(
  state: StoryQueueState,
  entries: QueuedStoryEntry[],
  options?: { keepActive?: boolean }
): StoryQueueState {
  if (!entries || entries.length === 0) return state;

  const keepActive = options?.keepActive === true && state.active !== null;
  const seenKeys = new Set<string>(state.seenEventKeys);

  if (keepActive && state.active) {
    const existingPendingKeys = new Set<string>([
      state.active.eventKey,
      ...state.pending.map((e) => e.eventKey),
    ]);
    const additions: QueuedStoryEntry[] = [];
    for (const entry of entries) {
      if (!entry.story?.id || !entry.eventKey) continue;
      if (existingPendingKeys.has(entry.eventKey) || seenKeys.has(entry.eventKey)) continue;
      existingPendingKeys.add(entry.eventKey);
      additions.push(entry);
    }
    if (additions.length === 0) return state;
    const sortedPending = [...state.pending, ...additions].sort(
      (a, b) => getEntryOrder(a) - getEntryOrder(b)
    );
    return {
      ...state,
      pending: sortedPending,
    };
  }

  const pool: QueuedStoryEntry[] = [
    ...(state.active ? [state.active] : []),
    ...state.pending,
  ];
  const poolKeys = new Set<string>(pool.map((e) => e.eventKey));
  // If we paused before displaying `state.active`, allow reordering it without losing it.
  const activeKeyBefore = state.active?.eventKey ?? null;

  for (const entry of entries) {
    if (!entry.story?.id || !entry.eventKey) continue;
    if (poolKeys.has(entry.eventKey)) continue;
    if (seenKeys.has(entry.eventKey) && entry.eventKey !== activeKeyBefore) continue;
    poolKeys.add(entry.eventKey);
    pool.push(entry);
  }

  if (pool.length === 0) return state;
  pool.sort((a, b) => getEntryOrder(a) - getEntryOrder(b));
  const [first, ...rest] = pool;
  const nextSeen = state.seenEventKeys.includes(first.eventKey)
    ? state.seenEventKeys
    : [...state.seenEventKeys, first.eventKey];

  return {
    active: first,
    pending: rest,
    seenEventKeys: nextSeen,
  };
}

/**
 * Returns true while navigation has already been requested or a story is actively
 * playing/saving so duplicate clicks are ignored without blocking initial requests.
 */
export function isPostBattleNavigationDisabled(snapshot: PostBattleStorySnapshot): boolean {
  return (
    snapshot.pendingNavigation !== null ||
    snapshot.status === 'playing' ||
    snapshot.status === 'save_error'
  );
}

/**
 * Distinguishes legitimate gameplay blocks (`fightAgainBlocked` for mandatory
 * progression) and already-in-flight navigation from pending/ready story checks.
 */
export function isPostBattleFightAgainDisabled(
  snapshot: PostBattleStorySnapshot,
  fightAgainBlocked: boolean
): boolean {
  return Boolean(fightAgainBlocked) || isPostBattleNavigationDisabled(snapshot);
}

/**
 * Queries ON_VICTORY / ON_DEFEAT and ascending ON_LEVEL_UP stories safely against
 * BOTH the current deployed `getStoryForTrigger` (which ignores `excludeStoryIds`)
 * and the updated repeatable-aware version.
 *
 * - Distinguishes `found`, valid JSON `null`, and `error`.
 * - Preserves all successful stories AND returns failed queries so retries only
 *   re-run the queries that actually failed.
 * - Deduplicates returned stories client-side by `story.id` so an older backend
 *   ignoring `excludeStoryIds` can never loop or enqueue duplicates.
 * - Resolves immediately on HTTP 200 JSON `null` with zero artificial waits.
 */
export async function fetchPostBattleStoryEntries(
  params: FetchPostBattleStoriesParams,
  lookupStory: (request: LookupStoryRequest) => Promise<StoryEvent | null | undefined>,
  isCurrent: () => boolean = () => true,
  existingSeenStoryIds: string[] = [],
  onlyQueries?: PostBattleStoryQuery[]
): Promise<FetchPostBattleStoriesOutcome> {
  const dedupeId = params.battleId || `${params.outcome}:${params.encounterId || 'unknown'}`;
  const queries =
    onlyQueries && onlyQueries.length > 0 ? onlyQueries : buildPostBattleStoryQueries(params);
  const entries: QueuedStoryEntry[] = [];
  const failedQueries: PostBattleStoryQuery[] = [];
  const queryResults: StoryQueryResult[] = [];
  const seenIds = new Set<string>(existingSeenStoryIds);

  for (const q of queries) {
    if (!isCurrent()) {
      return {
        entries: [],
        seenStoryIds: Array.from(seenIds),
        hadNetworkError: false,
        failedQueries: [],
        queryResults: [],
      };
    }

    const request: LookupStoryRequest =
      q.trigger === 'ON_LEVEL_UP'
        ? {
            trigger: q.trigger,
            triggerCondition: q.triggerCondition,
            excludeStoryIds: Array.from(seenIds),
          }
        : {
            trigger: q.trigger,
            triggerCondition: q.triggerCondition,
          };

    try {
      const story = await lookupStory(request);
      if (!isCurrent()) {
        return {
          entries: [],
          seenStoryIds: Array.from(seenIds),
          hadNetworkError: false,
          failedQueries: [],
          queryResults: [],
        };
      }

      if (story && typeof story.id === 'string' && story.id.trim()) {
        const storyId = story.id.trim();
        queryResults.push({ query: q, status: 'found', storyId });
        if (!seenIds.has(storyId)) {
          seenIds.add(storyId);
          const eventKey = q.eventKeyPrefix
            ? `${q.eventKeyPrefix}:${storyId}`
            : q.source === 'level_up'
              ? `level_up:${dedupeId}:${q.triggerCondition}:${storyId}`
              : `${params.outcome}:${dedupeId}:${storyId}`;
          entries.push(
            withOrder(
              {
                story,
                origin: params.origin,
                eventKey,
                source: q.source,
              },
              q.order
            )
          );
        }
      } else {
        queryResults.push({ query: q, status: 'null' });
      }
    } catch {
      if (!isCurrent()) {
        return {
          entries: [],
          seenStoryIds: Array.from(seenIds),
          hadNetworkError: false,
          failedQueries: [],
          queryResults: [],
        };
      }
      failedQueries.push(q);
      queryResults.push({ query: q, status: 'error' });
    }
  }

  return {
    entries,
    seenStoryIds: Array.from(seenIds),
    hadNetworkError: failedQueries.length > 0,
    failedQueries,
    queryResults,
  };
}

export interface NavigationDecision {
  snapshot: PostBattleStorySnapshot;
  action: 'none' | 'navigate_map' | 'fight_again';
}

/**
 * Handles a player clicking Return to Map or Fight Again / Try Again.
 * Preserves requested navigation while a story lookup is still in flight or
 * paused at an earlier failed check so the player never loses stories and never
 * has to click twice.
 */
export function resolvePostBattleNavigationRequest(
  snapshot: PostBattleStorySnapshot,
  intent: 'map' | 'fight_again'
): NavigationDecision {
  // Ignore duplicate clicks while navigation is already pending or playing.
  if (isPostBattleNavigationDisabled(snapshot)) {
    return {
      snapshot,
      action: 'none',
    };
  }

  if (snapshot.status === 'fetching') {
    return {
      snapshot: { ...snapshot, pendingNavigation: intent },
      action: 'none',
    };
  }

  if (snapshot.status === 'fetch_error') {
    return {
      snapshot: {
        ...snapshot,
        pendingNavigation: intent,
        errorMessage: snapshot.errorMessage || STORY_FETCH_ERROR_MSG,
      },
      action: 'none',
    };
  }

  if (snapshot.status === 'ready') {
    const active = snapshot.queue.active;
    if (active) {
      if (getMinFailedOrder(snapshot.failedQueries) < getEntryOrder(active)) {
        return {
          snapshot: {
            ...snapshot,
            status: 'fetch_error',
            pendingNavigation: intent,
            errorMessage: STORY_FETCH_ERROR_MSG,
          },
          action: 'none',
        };
      }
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

    if (snapshot.failedQueries.length > 0) {
      return {
        snapshot: {
          ...snapshot,
          status: 'fetch_error',
          pendingNavigation: intent,
          errorMessage: STORY_FETCH_ERROR_MSG,
        },
        action: 'none',
      };
    }
  }

  return {
    snapshot: { ...snapshot, pendingNavigation: null },
    action: intent === 'map' ? 'navigate_map' : 'fight_again',
  };
}

/**
 * Resolves the state transition once `fetchPostBattleStoryEntries` completes.
 * Preserves BOTH succeeded stories and failed queries (never silently dropping
 * a partial failure). Respects narrative order: if a failed query precedes the
 * earliest queued story, pauses at `fetch_error` when navigation is requested
 * so Retry can insert the missing story in its proper position.
 */
export function applyPostBattleFetchResult(
  snapshot: PostBattleStorySnapshot,
  outcome: FetchPostBattleStoriesOutcome,
  options?: { retriedQueryKeys?: string[] }
): NavigationDecision {
  const mergedSeen = Array.from(new Set([...snapshot.seenStoryIds, ...outcome.seenStoryIds]));

  const retriedKeys = new Set<string>(
    options?.retriedQueryKeys ?? outcome.queryResults.map((r) => r.query.key)
  );
  const keptFailed = snapshot.failedQueries.filter((q) => !retriedKeys.has(q.key));
  const failedMap = new Map<string, PostBattleStoryQuery>();
  for (const q of [...keptFailed, ...outcome.failedQueries]) {
    failedMap.set(q.key, q);
  }
  const nextFailedQueries = Array.from(failedMap.values()).sort((a, b) => a.order - b.order);

  const nextQueue = mergeQueueEntriesByOrder(snapshot.queue, outcome.entries, {
    keepActive: snapshot.status === 'playing',
  });

  if (nextQueue.active) {
    const minFailedOrder = getMinFailedOrder(nextFailedQueries);
    const activeOrder = getEntryOrder(nextQueue.active);
    const blockedByEarlierFailure = minFailedOrder < activeOrder;

    if (blockedByEarlierFailure) {
      if (snapshot.pendingNavigation !== null) {
        return {
          snapshot: {
            ...snapshot,
            status: 'fetch_error',
            queue: nextQueue,
            seenStoryIds: mergedSeen,
            failedQueries: nextFailedQueries,
            errorMessage: STORY_FETCH_ERROR_MSG,
          },
          action: 'none',
        };
      }
      return {
        snapshot: {
          ...snapshot,
          status: 'ready',
          queue: nextQueue,
          seenStoryIds: mergedSeen,
          failedQueries: nextFailedQueries,
          errorMessage: STORY_FETCH_ERROR_MSG,
        },
        action: 'none',
      };
    }

    const shouldAutoPlay = snapshot.pendingNavigation !== null;
    return {
      snapshot: {
        ...snapshot,
        status: shouldAutoPlay ? 'playing' : 'ready',
        queue: nextQueue,
        seenStoryIds: mergedSeen,
        failedQueries: nextFailedQueries,
        errorMessage: '',
      },
      action: 'none',
    };
  }

  if (nextFailedQueries.length > 0) {
    return {
      snapshot: {
        ...snapshot,
        status: 'fetch_error',
        queue: nextQueue,
        seenStoryIds: mergedSeen,
        failedQueries: nextFailedQueries,
        errorMessage: STORY_FETCH_ERROR_MSG,
      },
      action: 'none',
    };
  }

  // No stories and no failed queries: proceed immediately with any saved navigation.
  const pending = snapshot.pendingNavigation;
  return {
    snapshot: {
      ...snapshot,
      status: 'idle',
      queue: nextQueue,
      pendingNavigation: null,
      seenStoryIds: mergedSeen,
      failedQueries: [],
      errorMessage: '',
    },
    action: pending === 'map' ? 'navigate_map' : pending === 'fight_again' ? 'fight_again' : 'none',
  };
}

/**
 * Advances after a story finishes (or is skipped after an unrecoverable save error).
 * Merges any chained level-up stories and failed chained queries in order.
 * Only executes the preserved navigation once both the queue AND `failedQueries`
 * are clear (or stops at `fetch_error` if a failed query precedes the next item).
 */
export function applyPostBattleStoryAdvance(
  snapshot: PostBattleStorySnapshot,
  currentOrigin?: StoryOrigin | null,
  extraEntries: QueuedStoryEntry[] = [],
  extraSeenStoryIds: string[] = [],
  extraFailedQueries: PostBattleStoryQuery[] = []
): NavigationDecision {
  const advanced = advanceStoryQueue(snapshot.queue, currentOrigin);
  const nextQueue = mergeQueueEntriesByOrder(advanced, extraEntries, { keepActive: false });
  const mergedSeen = Array.from(new Set([...snapshot.seenStoryIds, ...extraSeenStoryIds]));

  const failedMap = new Map<string, PostBattleStoryQuery>();
  for (const q of [...snapshot.failedQueries, ...extraFailedQueries]) {
    failedMap.set(q.key, q);
  }
  const nextFailedQueries = Array.from(failedMap.values()).sort((a, b) => a.order - b.order);

  if (nextQueue.active) {
    if (getMinFailedOrder(nextFailedQueries) < getEntryOrder(nextQueue.active)) {
      return {
        snapshot: {
          ...snapshot,
          status: 'fetch_error',
          queue: nextQueue,
          seenStoryIds: mergedSeen,
          failedQueries: nextFailedQueries,
          errorMessage: STORY_FETCH_ERROR_MSG,
        },
        action: 'none',
      };
    }

    return {
      snapshot: {
        ...snapshot,
        status: 'playing',
        queue: nextQueue,
        seenStoryIds: mergedSeen,
        failedQueries: nextFailedQueries,
        errorMessage: '',
      },
      action: 'none',
    };
  }

  if (nextFailedQueries.length > 0) {
    return {
      snapshot: {
        ...snapshot,
        status: 'fetch_error',
        queue: nextQueue,
        seenStoryIds: mergedSeen,
        failedQueries: nextFailedQueries,
        errorMessage: STORY_FETCH_ERROR_MSG,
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
      failedQueries: [],
      errorMessage: '',
    },
    action: pending === 'fight_again' ? 'fight_again' : 'navigate_map',
  };
}

/**
 * Handles voluntary "Continue to Map" from `fetch_error`: drops ONLY the failed
 * queries while preserving and playing any stories that were fetched successfully.
 */
export function applyPostBattleContinueWithoutFailedQueries(
  snapshot: PostBattleStorySnapshot
): NavigationDecision {
  if (snapshot.queue.active) {
    return {
      snapshot: {
        ...snapshot,
        status: 'playing',
        pendingNavigation: 'map',
        failedQueries: [],
        errorMessage: '',
      },
      action: 'none',
    };
  }

  return {
    snapshot: createInitialPostBattleStorySnapshot(),
    action: 'navigate_map',
  };
}
