import type { Character, GameItem, InventoryItem } from '@/types/game';
import { ACHIEVEMENT_LOG_ITEM_ID } from './pkm';

export const UNEQUIP_BEFORE_SELL_MSG = 'Unequip this item before selling it.';

export const ADMIN_PROTECTED_ITEM_IDS = new Set<string>([
  ACHIEVEMENT_LOG_ITEM_ID,
  'gift_gold_bounty',
  'gift_gm_note',
]);

export interface ItemPolicyDecision {
  allowed: boolean;
  reason?: string;
}

/**
 * Identifies the permanent Achievement Log item.
 */
export function isAchievementLogItem(
  inv?: InventoryItem | null,
  def?: GameItem | null
): boolean {
  const invId = inv?.itemId;
  const defId = def?.id;
  const defName = def?.name?.toLowerCase();
  return (
    invId === ACHIEVEMENT_LOG_ITEM_ID ||
    defId === ACHIEVEMENT_LOG_ITEM_ID ||
    defName === 'achievement log'
  );
}

/**
 * Identifies an encounter Key Item instance.
 * Intentionally does NOT treat `inShop: false` as a key item.
 */
export function isKeyItem(inv?: InventoryItem | null): boolean {
  return Boolean(inv?.customData?.isKeyItem);
}

/**
 * Identifies admin-granted gift items / GM messages / legacy gold bounty instances.
 * Protects:
 *   - achievement_log
 *   - gift_gold_bounty
 *   - gift_gm_note
 *   - any inventory instance with customData.goldAmount !== undefined (including 0)
 *
 * Intentionally does NOT treat `inShop: false` as a universal sell ban,
 * so normal commercial items remain sellable.
 */
export function isAdminProtectedItem(
  inv?: InventoryItem | null,
  def?: GameItem | null
): boolean {
  if (isAchievementLogItem(inv, def)) return true;
  if (inv?.itemId && ADMIN_PROTECTED_ITEM_IDS.has(inv.itemId)) return true;
  if (def?.id && ADMIN_PROTECTED_ITEM_IDS.has(def.id)) return true;
  if (inv?.customData && inv.customData.goldAmount !== undefined) return true;
  return false;
}

/**
 * Identifies whether an inventory item is an openable GM gold bounty pouch or GM reply scroll.
 */
export function isGmGiftConsumable(
  inv?: InventoryItem | null,
  def?: GameItem | null
): boolean {
  return (
    inv?.itemId === 'gift_gold_bounty' ||
    inv?.itemId === 'gift_gm_note' ||
    def?.id === 'gift_gold_bounty' ||
    def?.id === 'gift_gm_note' ||
    (inv?.customData !== undefined && inv.customData.goldAmount !== undefined) ||
    Boolean(def?.goldValue)
  );
}

/**
 * App-layer policy check: determines whether a game item can be purchased in a shop.
 */
export function canBuyItem(def?: GameItem | null): ItemPolicyDecision {
  if (!def) {
    return { allowed: false, reason: 'This item cannot be purchased.' };
  }
  if (isAdminProtectedItem(null, def)) {
    return {
      allowed: false,
      reason: isAchievementLogItem(null, def)
        ? 'The Achievement Log cannot be purchased.'
        : 'Admin gift items cannot be purchased.',
    };
  }
  return { allowed: true };
}

/**
 * Returns the equipment slot holding the exact inventory instance ID, or null.
 */
export function getEquippedSlotForInstance(
  instanceId?: string | null,
  equipment?: Character['equipment'] | null
): string | null {
  if (!instanceId || !equipment) return null;
  for (const [slot, eqId] of Object.entries(equipment)) {
    if (eqId === instanceId) return slot;
  }
  return null;
}

/**
 * Checks whether the exact inventory instance (by instanceId, never itemId) is equipped.
 */
export function isInstanceEquipped(
  inv?: InventoryItem | null,
  equipment?: Character['equipment'] | null
): boolean {
  return getEquippedSlotForInstance(inv?.instanceId, equipment) !== null;
}

/**
 * App-layer policy check: determines whether an inventory item can be sold.
 * When `equipment` is provided, rejects equipped instances by instanceId.
 */
export function canSellItem(
  inv?: InventoryItem | null,
  def?: GameItem | null,
  equipment?: Character['equipment'] | null
): ItemPolicyDecision {
  if (!inv) {
    return { allowed: false, reason: 'This item cannot be sold.' };
  }
  if (isAdminProtectedItem(inv, def)) {
    return {
      allowed: false,
      reason: isAchievementLogItem(inv, def)
        ? 'The Achievement Log cannot be sold.'
        : 'Admin gift items and GM notes cannot be sold.',
    };
  }
  if (isKeyItem(inv)) {
    return {
      allowed: false,
      reason: 'Key items cannot be sold.',
    };
  }
  if (isInstanceEquipped(inv, equipment)) {
    return {
      allowed: false,
      reason: UNEQUIP_BEFORE_SELL_MSG,
    };
  }
  return { allowed: true };
}

/**
 * App-layer policy check: determines whether an inventory item can be repaired.
 */
export function canRepairItem(
  inv?: InventoryItem | null,
  def?: GameItem | null
): ItemPolicyDecision {
  if (!inv) {
    return { allowed: false, reason: 'This item cannot be repaired.' };
  }
  if (isAdminProtectedItem(inv, def)) {
    return {
      allowed: false,
      reason: isAchievementLogItem(inv, def)
        ? 'The Achievement Log cannot be repaired.'
        : 'Admin gift items and GM notes cannot be repaired.',
    };
  }
  return { allowed: true };
}
