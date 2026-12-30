export interface StoryDocCandidate {
  id: string;
  data: Record<string, unknown>;
}

export interface SelectStoryParams {
  docs: StoryDocCandidate[];
  trigger: string;
  triggerCondition?: string | null;
  triggerConditions?: string[] | null;
  completedStoryEvents?: string[] | null;
  excludeStoryIds?: string[] | null;
}

const CONDITION_SCOPED_TRIGGERS = new Set([
  'ON_ENTER_MAP',
  'ON_VICTORY',
  'ON_DEFEAT',
  'ON_LEVEL_UP',
  'ON_OBJECT_CONDITIONS',
]);

function normalizeConditionValue(value: unknown): string {
  return typeof value === 'string'
    ? value.trim()
    : typeof value === 'number' && Number.isFinite(value)
      ? String(value)
      : '';
}

function compareStoriesDeterministically(
  a: StoryDocCandidate,
  b: StoryDocCandidate,
  trigger: string
): number {
  const aOneTime = a.data.oneTime !== false;
  const bOneTime = b.data.oneTime !== false;
  // Prefer eligible one-time stories before repeatable stories so repeatables never starve them.
  if (aOneTime !== bOneTime) {
    return aOneTime ? -1 : 1;
  }

  if (trigger === 'ON_LEVEL_UP') {
    const aNum = Number(normalizeConditionValue(a.data.triggerCondition));
    const bNum = Number(normalizeConditionValue(b.data.triggerCondition));
    if (Number.isFinite(aNum) && Number.isFinite(bNum) && aNum !== bNum) {
      return aNum - bNum;
    }
  }

  return a.id.localeCompare(b.id);
}

/**
 * Pure selector for `getStoryForTrigger`.
 * - Legacy docs missing `oneTime` default conservatively to `true` (one-time).
 * - Repeatable docs (`oneTime === false`) replay across distinct trigger events
 *   unless explicitly excluded for the current event chain via `excludeStoryIds`.
 * - Condition-scoped triggers never return a story when no condition was supplied.
 * - Deterministic ordering guarantees repeatable stories never permanently starve one-time stories.
 */
export function selectStoriesForTrigger(params: SelectStoryParams): StoryDocCandidate[] {
  const {
    docs,
    trigger,
    triggerCondition,
    triggerConditions,
    completedStoryEvents,
    excludeStoryIds,
  } = params;

  const conditionList = Array.isArray(triggerConditions)
    ? triggerConditions.map(normalizeConditionValue).filter(Boolean)
    : [];
  const singleCondition = normalizeConditionValue(triggerCondition);
  const requestedConditions =
    conditionList.length > 0
      ? new Set(conditionList)
      : singleCondition
        ? new Set([singleCondition])
        : null;

  // Never accidentally match a condition-specific story when no condition is provided.
  if (CONDITION_SCOPED_TRIGGERS.has(trigger) && !requestedConditions) {
    return [];
  }

  const completedSet = new Set(
    Array.isArray(completedStoryEvents) ? completedStoryEvents.filter((id) => typeof id === 'string') : []
  );
  const excludedSet = new Set(
    Array.isArray(excludeStoryIds) ? excludeStoryIds.filter((id) => typeof id === 'string') : []
  );

  const eligible = docs.filter((doc) => {
    if (!doc || !doc.id || !doc.data) return false;
    if (doc.data.triggerType !== trigger) return false;
    if (excludedSet.has(doc.id)) return false;

    const isOneTime = doc.data.oneTime !== false;
    if (isOneTime && completedSet.has(doc.id)) {
      return false;
    }

    if (requestedConditions) {
      const docCondition = normalizeConditionValue(doc.data.triggerCondition);
      if (!docCondition || !requestedConditions.has(docCondition)) {
        return false;
      }
    }

    return true;
  });

  eligible.sort((a, b) => compareStoriesDeterministically(a, b, trigger));
  return eligible;
}

export function selectStoryForTrigger(params: SelectStoryParams): StoryDocCandidate | null {
  const matches = selectStoriesForTrigger(params);
  return matches.length > 0 ? matches[0] : null;
}
