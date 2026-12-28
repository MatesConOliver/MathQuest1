import type { Character, GameLocation } from '@/types/game';
import { getUnlockStatus } from './unlock';

const isStoryLocked = (character: Character, location: GameLocation): boolean => {
  const status = getUnlockStatus(location, character);
  return status.locked && status.reason === 'story';
};

/**
 * Returns the next legitimately persisted progression flag awaiting map processing.
 * Strictly ignores `sessionStorage.pendingStoryFlag` so navigation or stale browser
 * storage can never grant victory progression on its own.
 */
export function getNextPendingProgressionFlag(character: Character | null | undefined): string | null {
  const first = character?.pendingProgressionFlags?.[0];
  return typeof first === 'string' && first.trim().length > 0 ? first : null;
}

/**
 * Returns locations that transition from story-locked to story-unlocked when `pendingFlag`
 * is applied. Skill requirements remain enforced separately by `getUnlockStatus`.
 */
export function getLocationsUnlockedByPendingFlag(
  locations: GameLocation[],
  character: Character,
  pendingFlag: string
): GameLocation[] {
  const currentFlags = character.storyFlags || [];
  const beforeCharacter: Character = {
    ...character,
    storyFlags: currentFlags.filter((flag) => flag !== pendingFlag),
  };
  const afterCharacter: Character = {
    ...character,
    storyFlags: [...new Set([...currentFlags, pendingFlag])],
  };

  return locations.filter(
    (location) =>
      location.unlockRequirements?.storyFlags?.includes(pendingFlag) &&
      isStoryLocked(beforeCharacter, location) &&
      !isStoryLocked(afterCharacter, location)
  );
}

/**
 * Checks whether a location should stay hidden behind fog while the first persisted
 * pending progression flag is still awaiting map animation/finalization.
 */
export function isLocationPendingUnlock(
  location: GameLocation,
  character: Character
): boolean {
  const pendingFlag = getNextPendingProgressionFlag(character);
  if (!pendingFlag) return false;
  if (!location.unlockRequirements?.storyFlags?.includes(pendingFlag)) return false;
  if (isStoryLocked(character, location)) return false;

  const withoutPending: Character = {
    ...character,
    storyFlags: (character.storyFlags || []).filter((flag) => flag !== pendingFlag),
  };
  return isStoryLocked(withoutPending, location);
}

/**
 * Applies a persisted pending progression flag into `storyFlags` locally without
 * removing other queued flags or existing story progress.
 */
export function applyPendingFlagToCharacter(
  prev: Character | null,
  pendingFlag: string
): Character | null {
  if (!prev) return null;
  return {
    ...prev,
    storyFlags: [...new Set([...(prev.storyFlags || []), pendingFlag])],
  };
}

/**
 * Removes only the processed `flag` from `pendingProgressionFlags` and optionally
 * records `storyId` in `completedStoryEvents`. Preserves all other flags and events.
 */
export function applyFinalizedProgressionToCharacter(
  prev: Character | null,
  flag: string,
  storyId?: string
): Character | null {
  if (!prev) return null;
  return {
    ...prev,
    pendingProgressionFlags: (prev.pendingProgressionFlags || []).filter(
      (pendingFlag) => pendingFlag !== flag
    ),
    ...(storyId
      ? {
          completedStoryEvents: [...new Set([...(prev.completedStoryEvents || []), storyId])],
        }
      : {}),
  };
}

/**
 * Executes the map-side progression step for the next persisted pending flag using
 * injectable persistence/story trigger callbacks so integration tests can verify
 * the exact production pipeline end to end.
 */
export async function processNextPendingMapProgression(params: {
  character: Character;
  locations: GameLocation[];
  persistStoryFlag: (flag: string) => Promise<void>;
  fetchStoryForFlag: (flag: string) => Promise<{ id: string; scenes?: unknown[] } | null>;
  finalizeFlag: (flag: string, storyId?: string) => Promise<void>;
  onUnlockAnimation?: (unlockedLocations: GameLocation[]) => Promise<void>;
  onStoryReady?: (story: { id: string; scenes?: unknown[] }, flag: string) => void;
}): Promise<{
  processed: boolean;
  flag: string | null;
  unlockedLocationIds: string[];
  storyTriggered: boolean;
}> {
  const pendingFlag = getNextPendingProgressionFlag(params.character);
  if (!pendingFlag) {
    return {
      processed: false,
      flag: null,
      unlockedLocationIds: [],
      storyTriggered: false,
    };
  }

  const unlockedLocations = getLocationsUnlockedByPendingFlag(
    params.locations,
    params.character,
    pendingFlag
  );

  if (unlockedLocations.length > 0 && params.onUnlockAnimation) {
    await params.onUnlockAnimation(unlockedLocations);
  }

  await params.persistStoryFlag(pendingFlag);

  const story = await params.fetchStoryForFlag(pendingFlag);
  if (story?.scenes?.length) {
    params.onStoryReady?.(story, pendingFlag);
    return {
      processed: true,
      flag: pendingFlag,
      unlockedLocationIds: unlockedLocations.map((l) => l.id),
      storyTriggered: true,
    };
  }

  await params.finalizeFlag(pendingFlag);
  return {
    processed: true,
    flag: pendingFlag,
    unlockedLocationIds: unlockedLocations.map((l) => l.id),
    storyTriggered: false,
  };
}
