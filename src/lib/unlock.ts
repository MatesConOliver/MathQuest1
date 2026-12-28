import {
  AccessGrant,
  Character,
  CharacterSkills,
  EncounterDoc,
  GameLocation,
  SubArea,
  UnlockedSubArea,
} from "@/types/game";
import { evaluateFlagLogic } from "@/lib/flagLogic";
import {
  hasDirectLocationGrant,
  hasParentAccessViaSubAreaGrant,
  hasSubAreaGrant,
} from "@/lib/accessCodes";

export type UnlockStatus =
    | { locked: false }
    | { locked: true; reason: 'story'; }
    | { locked: true; reason: 'skills'; missing: { skill: keyof CharacterSkills, required: number }[] };

export function getUnlockStatus(
  item: GameLocation | SubArea,
  character: Character,
  unlockedSubAreas?: { [key: string]: UnlockedSubArea },
  accessGrants?: AccessGrant[]
): UnlockStatus {
  // 0. Check exceptional GM-issued Access Grants (strictly separated by destination type & parent location)
  if ('locationId' in item) {
    if (hasSubAreaGrant(item.id, item.locationId, accessGrants)) {
      return { locked: false };
    }
  } else {
    if (
      hasDirectLocationGrant(item.id, accessGrants) ||
      hasParentAccessViaSubAreaGrant(item.id, accessGrants)
    ) {
      return { locked: false };
    }
  }

  const reqs = item.unlockRequirements;

  // 1. Check Story Flags / Boolean Flag Logic (Authoritative: flagLogic, flagExpression, or storyFlags)
  const targetLogic = reqs?.flagLogic || reqs?.flagExpression || reqs?.storyFlags;
  if (targetLogic) {
    const playerFlags = (character.storyFlags || []).map(f => typeof f === 'string' ? f.trim() : f);
    const passesFlags = evaluateFlagLogic(targetLogic, playerFlags);
    if (!passesFlags) {
      return { locked: true, reason: 'story' };
    }
  }

  // Handle specific sub-area direct unlocks (e.g. via an item, only if story flags are satisfied)
  if ('locationId' in item && unlockedSubAreas?.[item.id]) {
    return { locked: false };
  }

  if (!reqs) return { locked: false }; // No requirements

  // 2. If story flags are met, check skills
  if (reqs.skills) {
    const missingSkills: { skill: keyof CharacterSkills, required: number }[] = [];
    const skillOrder: (keyof CharacterSkills)[] = ['algebra', 'functions', 'geometry', 'probabilityAndStatistics', 'calculus'];
    for (const skill of skillOrder) {
      const requiredLevel = reqs.skills[skill];
      if (requiredLevel && requiredLevel > 0 && (character.skills?.[skill] ?? 0) < requiredLevel) {
        missingSkills.push({ skill, required: requiredLevel });
      }
    }
    if (missingSkills.length > 0) {
      return { locked: true, reason: 'skills', missing: missingSkills };
    }
  }

  return { locked: false };
}

/**
 * Single authoritative reachability check shared across Map, Play, and Shop.
 * Requires the destination sub-area to belong to the encounter's location, and
 * both the location and sub-area to be unlocked (ordinarily or via AccessGrant).
 */
export function isEncounterReachable(params: {
  encounter: Pick<EncounterDoc, 'locationId' | 'subAreaId'>;
  location: GameLocation | undefined | null;
  subArea: SubArea | undefined | null;
  character: Character | null | undefined;
  unlockedSubAreas?: { [key: string]: UnlockedSubArea };
  accessGrants?: AccessGrant[];
}): boolean {
  const { encounter, location, subArea, character, unlockedSubAreas, accessGrants } = params;
  if (!character || !location || !subArea) return false;
  if (subArea.locationId !== location.id) return false;
  if (encounter.locationId && encounter.locationId !== location.id) return false;
  if (getUnlockStatus(location, character, unlockedSubAreas, accessGrants).locked) return false;
  if (getUnlockStatus(subArea, character, unlockedSubAreas, accessGrants).locked) return false;
  return true;
}
