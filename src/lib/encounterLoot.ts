import type {
  EncounterDoc,
  EncounterItemReward,
  GameItem,
  InventoryItem,
} from '@/types/game';
import { createInventoryItemInstance } from './gameStats';

export interface GrantedLootDisplayItem {
  itemId: string;
  name: string;
  imageUrl?: string;
  isKeyItem: boolean;
}

export interface EncounterLootResolution {
  grantedInstances: InventoryItem[];
  grantedDisplayItems: GrantedLootDisplayItem[];
  lootDrops: string[];
  newlyClaimedKeyItemIds: string[];
  skippedMissingItemIds: string[];
  usedLegacy: boolean;
}

export interface EncounterItemRewardValidationResult {
  valid: boolean;
  errors: string[];
}

export interface ConvertLegacyItemsResult {
  converted: EncounterItemReward[];
  missingItemIds: string[];
  duplicateItemIds: string[];
}

/**
 * Returns true strictly when the encounter has the new `itemRewards` field
 * configured (including an explicit empty array `[]`, which disables legacy fallback).
 */
export function hasConfiguredItemRewards(
  encounter: Pick<EncounterDoc, 'itemRewards'> | null | undefined
): boolean {
  return Boolean(encounter && Array.isArray(encounter.itemRewards));
}

/**
 * Normalizes a single EncounterItemReward entry for saving.
 * Key items are forced to oncePerGame=true with probability=100.
 * Random drops preserve numeric probability with oncePerGame=false.
 */
export function normalizeEncounterItemReward(
  entry: EncounterItemReward
): EncounterItemReward {
  const itemId = typeof entry.itemId === 'string' ? entry.itemId.trim() : '';
  if (entry.rewardType === 'key') {
    return {
      itemId,
      rewardType: 'key',
      probability: 100,
      oncePerGame: true,
    };
  }
  const parsedProb = Number(entry.probability);
  return {
    itemId,
    rewardType: 'drop',
    probability: Number.isFinite(parsedProb) ? parsedProb : 0,
    oncePerGame: false,
  };
}

/**
 * Validates the new `itemRewards` list in the GM editor:
 * - Rejects empty or missing item references (no new broken refs).
 * - Rejects duplicate item IDs inside `itemRewards`.
 * - For random drops, requires finite probability in [0, 100] (decimals allowed).
 */
export function validateEncounterItemRewards(
  rewards: EncounterItemReward[],
  gameItemsById: Record<string, GameItem | undefined>
): EncounterItemRewardValidationResult {
  const errors: string[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < rewards.length; i++) {
    const entry = rewards[i];
    const rowLabel = `Item reward #${i + 1}`;
    const itemId = typeof entry.itemId === 'string' ? entry.itemId.trim() : '';

    if (!itemId) {
      errors.push(`${rowLabel}: Please select an item.`);
      continue;
    }

    if (seen.has(itemId)) {
      const name = gameItemsById[itemId]?.name || itemId;
      errors.push(`${rowLabel}: "${name}" is already in the reward list.`);
    } else {
      seen.add(itemId);
    }

    if (!gameItemsById[itemId]) {
      errors.push(`${rowLabel}: Item "${itemId}" does not exist.`);
    }

    if (entry.rewardType === 'drop') {
      const prob = entry.probability;
      if (
        prob === undefined ||
        prob === null ||
        typeof prob !== 'number' ||
        !Number.isFinite(prob) ||
        prob < 0 ||
        prob > 100
      ) {
        const name = gameItemsById[itemId]?.name || itemId;
        errors.push(`${rowLabel} ("${name}"): Drop chance must be a number between 0 and 100.`);
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

/**
 * Explicit GM conversion helper from legacy `winRewardItems` to `itemRewards`.
 * - Valid unique items convert to repeatable 100% random drops so the GM can adjust
 *   any item to Key Item or lower its chance before saving.
 * - Missing or duplicate legacy IDs are reported separately and never added as broken refs.
 */
export function convertLegacyWinRewardItems(
  legacyIds: string[] | undefined,
  gameItemsById: Record<string, GameItem | undefined>
): ConvertLegacyItemsResult {
  const converted: EncounterItemReward[] = [];
  const missingItemIds: string[] = [];
  const duplicateItemIds: string[] = [];
  const seen = new Set<string>();

  for (const rawId of legacyIds || []) {
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    if (!id) continue;
    if (!gameItemsById[id]) {
      if (!missingItemIds.includes(id)) missingItemIds.push(id);
      continue;
    }
    if (seen.has(id)) {
      if (!duplicateItemIds.includes(id)) duplicateItemIds.push(id);
      continue;
    }
    seen.add(id);
    converted.push({
      itemId: id,
      rewardType: 'drop',
      probability: 100,
      oncePerGame: false,
    });
  }

  return { converted, missingItemIds, duplicateItemIds };
}

/**
 * Resolves encounter item rewards ONCE per battle victory.
 * MUST be called outside retriable Firestore transactions so Retry Save reuses
 * the frozen result and never rerolls RNG.
 *
 * Rules:
 * - If `Array.isArray(encounter.itemRewards)` (including `[]`), ONLY `itemRewards`
 *   is evaluated — legacy `winRewardItems` is completely ignored.
 * - If `encounter.itemRewards` is undefined, falls back to legacy `winRewardItems` (100% each).
 * - Missing item references are skipped safely without breaking valid rewards.
 * - Key items are granted at most once per run (`claimedKeyItems`), independent of
 *   current inventory presence, and marked with `customData.isKeyItem = true` (unsellable).
 * - Random drops roll independently per entry using `rng() * 100 < probability`:
 *   0 never drops, 100 always drops, decimals supported.
 */
export function resolveEncounterLoot(params: {
  encounter: Pick<EncounterDoc, 'itemRewards' | 'winRewardItems'>;
  gameItems: Record<string, GameItem | undefined>;
  claimedKeyItems?: string[] | null;
  rng?: () => number;
  nowMs?: number;
}): EncounterLootResolution {
  const {
    encounter,
    gameItems,
    claimedKeyItems,
    rng = Math.random,
    nowMs,
  } = params;

  const grantedInstances: InventoryItem[] = [];
  const grantedDisplayItems: GrantedLootDisplayItem[] = [];
  const newlyClaimedKeyItemIds: string[] = [];
  const skippedMissingItemIds: string[] = [];

  const claimedSet = new Set<string>(
    Array.isArray(claimedKeyItems) ? claimedKeyItems.filter((id) => typeof id === 'string') : []
  );

  if (hasConfiguredItemRewards(encounter)) {
    const seenKeyIds = new Set<string>();
    for (const rawEntry of encounter.itemRewards || []) {
      if (!rawEntry || typeof rawEntry.itemId !== 'string') continue;
      const itemId = rawEntry.itemId.trim();
      if (!itemId) continue;

      const itemDef = gameItems[itemId];
      if (!itemDef) {
        if (!skippedMissingItemIds.includes(itemId)) {
          skippedMissingItemIds.push(itemId);
        }
        continue;
      }

      if (rawEntry.rewardType === 'key') {
        if (claimedSet.has(itemId) || seenKeyIds.has(itemId)) {
          continue;
        }
        seenKeyIds.add(itemId);
        claimedSet.add(itemId);
        newlyClaimedKeyItemIds.push(itemId);

        const instance = createInventoryItemInstance(itemId, itemDef, {
          obtainedAt: nowMs,
          customData: { isKeyItem: true },
        });
        grantedInstances.push(instance);
        grantedDisplayItems.push({
          itemId,
          name: itemDef.name,
          ...(itemDef.imageUrl ? { imageUrl: itemDef.imageUrl } : {}),
          isKeyItem: true,
        });
      } else {
        const prob = Number(rawEntry.probability);
        if (!Number.isFinite(prob) || prob <= 0) {
          continue;
        }
        const won = prob >= 100 ? true : rng() * 100 < prob;
        if (!won) {
          continue;
        }

        const instance = createInventoryItemInstance(itemId, itemDef, {
          obtainedAt: nowMs,
        });
        grantedInstances.push(instance);
        grantedDisplayItems.push({
          itemId,
          name: itemDef.name,
          ...(itemDef.imageUrl ? { imageUrl: itemDef.imageUrl } : {}),
          isKeyItem: false,
        });
      }
    }

    return {
      grantedInstances,
      grantedDisplayItems,
      lootDrops: grantedDisplayItems.map((item) => item.name),
      newlyClaimedKeyItemIds,
      skippedMissingItemIds,
      usedLegacy: false,
    };
  }

  // Legacy fallback strictly when `encounter.itemRewards` is undefined.
  for (const rawId of encounter.winRewardItems || []) {
    const itemId = typeof rawId === 'string' ? rawId.trim() : '';
    if (!itemId) continue;
    const itemDef = gameItems[itemId];
    if (!itemDef) {
      if (!skippedMissingItemIds.includes(itemId)) {
        skippedMissingItemIds.push(itemId);
      }
      continue;
    }

    const instance = createInventoryItemInstance(itemId, itemDef, {
      obtainedAt: nowMs,
    });
    grantedInstances.push(instance);
    grantedDisplayItems.push({
      itemId,
      name: itemDef.name,
      ...(itemDef.imageUrl ? { imageUrl: itemDef.imageUrl } : {}),
      isKeyItem: false,
    });
  }

  return {
    grantedInstances,
    grantedDisplayItems,
    lootDrops: grantedDisplayItems.map((item) => item.name),
    newlyClaimedKeyItemIds: [],
    skippedMissingItemIds,
    usedLegacy: true,
  };
}
