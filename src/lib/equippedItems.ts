import { doc, getDoc } from 'firebase/firestore';
import { db } from '@/lib/firebase';
import type { Character, GameItem } from '@/types/game';
import { getEquippedItemDefinitionIds } from '@/lib/storyRewards';

/**
 * Loads only the item definitions currently equipped by the character (typically 0-4 docs),
 * caching loaded items in the caller-provided ref so we never re-download the full catalog.
 * Returns undefined if fetching failed (caller falls back to non-shrinking HP rules).
 */
export async function loadEquippedGameItems(
  character: Pick<Character, 'equipment' | 'inventory'> | null | undefined,
  cache: Record<string, GameItem>
): Promise<Record<string, GameItem> | undefined> {
  const neededIds = getEquippedItemDefinitionIds(character);
  if (neededIds.length === 0) {
    return cache;
  }

  const missingIds = neededIds.filter((id) => !cache[id]);
  if (missingIds.length === 0) {
    return cache;
  }

  try {
    const entries = await Promise.all(
      missingIds.map(async (itemId) => {
        const snap = await getDoc(doc(db, 'items', itemId));
        if (!snap.exists()) return null;
        return [itemId, { ...(snap.data() as GameItem), id: snap.id }] as const;
      })
    );
    for (const entry of entries) {
      if (entry) {
        cache[entry[0]] = entry[1];
      }
    }
    return cache;
  } catch (err) {
    console.warn('Could not load equipped item definitions:', err);
    return undefined;
  }
}
