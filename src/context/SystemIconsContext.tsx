'use client';

import React, { createContext, useContext, useEffect, useState, useMemo, useCallback, useRef } from 'react';
import { auth, db } from '@/lib/firebase';
import { doc, onSnapshot, setDoc, deleteField } from 'firebase/firestore';
import { onAuthStateChanged } from 'firebase/auth';
import {
  createSystemIconsManager,
  normalizeIconUrlValue,
  SYSTEM_ICONS_CACHE_KEY,
  type IconStorageAdapter,
  type SystemIconsManager,
  type SystemIconsManagerState,
} from '@/lib/systemIcons';

export interface SystemIconDef {
  key: string;
  name: string;
  category: 'navigation' | 'combat' | 'economy' | 'status' | 'meta';
  defaultEmoji: string;
  description: string;
}

export const SYSTEM_ICON_DEFINITIONS: SystemIconDef[] = [
  {
    key: 'map',
    name: 'World Map',
    category: 'navigation',
    defaultEmoji: '🗺️',
    description: 'Header titles, map navigation buttons, and "Return to Map" links',
  },
  {
    key: 'character',
    name: 'Character Profile',
    category: 'navigation',
    defaultEmoji: '🦉',
    description: 'Top bar character navigation links and character sheet buttons',
  },
  {
    key: 'home',
    name: 'Home / Menu',
    category: 'navigation',
    defaultEmoji: '🏠',
    description: 'Home navigation button and main entrance links',
  },
  {
    key: 'shop',
    name: 'Store / Merchant',
    category: 'economy',
    defaultEmoji: '🏪',
    description: 'Outpost store headers, merchant visit buttons, and shopping links',
  },
  {
    key: 'gold',
    name: 'Gold / Currency',
    category: 'economy',
    defaultEmoji: '🪙',
    description: 'Coin purses, item pricing, reward displays, and treasury counters',
  },
  {
    key: 'bounty',
    name: 'Question Report / Bounty',
    category: 'economy',
    defaultEmoji: '🎁',
    description: 'Question reporting actions and bounty reward indicators',
  },
  {
    key: 'fight',
    name: 'Fight / Battle',
    category: 'combat',
    defaultEmoji: '⚔️',
    description: 'Battle encounter cards, fight CTA buttons, and attack commands',
  },
  {
    key: 'bareFight',
    name: 'Bare Fighting (Unarmed)',
    category: 'combat',
    defaultEmoji: '👊',
    description: 'Attack strike animation effect over foe when fighting with bare hands (no weapon equipped in main hand)',
  },
  {
    key: 'escape',
    name: 'Escape / Retreat',
    category: 'combat',
    defaultEmoji: '🏃',
    description: 'Battle retreat buttons, flee prompts, and escape confirmation modals',
  },
  {
    key: 'inventory',
    name: 'Bag / Objects',
    category: 'combat',
    defaultEmoji: '🎒',
    description: 'Battle objects button, inventory bag triggers, and item slots',
  },
  {
    key: 'foeAttack',
    name: 'Foe Attack Damage',
    category: 'combat',
    defaultEmoji: '⚔️',
    description: 'Enemy attack damage stat shown in foe stats (battle intro)',
  },
  {
    key: 'equippedGear',
    name: 'Equipped Gear',
    category: 'combat',
    defaultEmoji: '🎒',
    description: 'Character sheet Equipped Gear section heading',
  },
  {
    key: 'equippedMainHand',
    name: 'Equipped Main Hand',
    category: 'combat',
    defaultEmoji: '⚔️',
    description: 'Empty main-hand slot in the character sheet Equipped Gear section',
  },
  {
    key: 'equippedOffHand',
    name: 'Equipped Off Hand',
    category: 'combat',
    defaultEmoji: '🛡️',
    description: 'Empty off-hand slot in the character sheet Equipped Gear section',
  },
  {
    key: 'equippedArmor',
    name: 'Equipped Armor',
    category: 'combat',
    defaultEmoji: '🥋',
    description: 'Empty armor slot in the character sheet Equipped Gear section',
  },
  {
    key: 'equippedHead',
    name: 'Equipped Head',
    category: 'combat',
    defaultEmoji: '👑',
    description: 'Empty head slot in the character sheet Equipped Gear section',
  },
  {
    key: 'potion',
    name: 'Potion / Consumable',
    category: 'combat',
    defaultEmoji: '🧪',
    description: 'Healing potions, elixir triggers, and consumable slots',
  },
  {
    key: 'hp',
    name: 'Health (HP)',
    category: 'status',
    defaultEmoji: '❤️',
    description: 'Health bars, player/foe vitality indicators, and level-up HP bonuses',
  },
  {
    key: 'xp',
    name: 'Experience (XP)',
    category: 'status',
    defaultEmoji: '⭐',
    description: 'XP bars, victory experience tallies, and progression badges',
  },
  {
    key: 'victory',
    name: 'Victory / Triumph',
    category: 'status',
    defaultEmoji: '🏆',
    description: 'Battle triumph screen banner, victory medals, and quest clears',
  },
  {
    key: 'defeat',
    name: 'Defeat / Fallen',
    category: 'status',
    defaultEmoji: '💀',
    description: 'Battle defeat screen banner, combatant fallen notice, and revival prompts',
  },
  {
    key: 'lock',
    name: 'Locked Content',
    category: 'meta',
    defaultEmoji: '🔒',
    description: 'Locked sub-area pins, sealed regions, and prerequisite gate indicators',
  },
  {
    key: 'hint',
    name: 'Explanation / Hint',
    category: 'meta',
    defaultEmoji: '💡',
    description: 'Ask for explanation buttons and question solution modals',
  },
  {
    key: 'timer',
    name: 'Timer / Turn',
    category: 'meta',
    defaultEmoji: '⏳',
    description: 'Turn timers, speed challenges, and countdown clocks',
  },
];

const DEFAULT_EMOJI_MAP: Record<string, string> = SYSTEM_ICON_DEFINITIONS.reduce(
  (acc, def) => ({ ...acc, [def.key]: def.defaultEmoji }),
  {}
);

interface SystemIconsContextType {
  icons: Record<string, string>;
  isLoading: boolean;
  hasPermissionNotice: boolean;
  getIconUrl: (key: string) => string | undefined;
  getDefaultEmoji: (key: string) => string;
  updateIcon: (key: string, url: string) => Promise<{ success: boolean; permissionNotice?: boolean }>;
  resetIcon: (key: string) => Promise<{ success: boolean; permissionNotice?: boolean }>;
  setMultipleIcons: (mapping: Record<string, string>) => Promise<void>;
}

// Keep exact cache key name exported from shared module
export const LOCAL_STORAGE_KEY = SYSTEM_ICONS_CACHE_KEY;

function getBrowserStorageAdapter(): IconStorageAdapter | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

const SystemIconsContext = createContext<SystemIconsContextType | null>(null);

export function SystemIconsProvider({ children }: { children: React.ReactNode }) {
  const managerRef = useRef<SystemIconsManager | null>(null);
  const [managerState, setManagerState] = useState<SystemIconsManagerState>({
    icons: {},
    isLoading: true,
    hasPermissionNotice: false,
  });

  useEffect(() => {
    const primaryDocRef = doc(db, 'system_settings', 'icons');
    const legacyDocRef = doc(db, 'locations', 'system_icons');

    const manager = createSystemIconsManager({
      subscribePrimary: (onNext, onError) =>
        onSnapshot(
          primaryDocRef,
          (docSnap) => onNext({ exists: docSnap.exists(), data: docSnap.exists() ? docSnap.data() : undefined }),
          (err) => onError(err)
        ),
      subscribeLegacy: (onNext, onError) =>
        onSnapshot(
          legacyDocRef,
          (docSnap) => onNext({ exists: docSnap.exists(), data: docSnap.exists() ? docSnap.data() : undefined }),
          (err) => onError(err)
        ),
      subscribeCharacter: (uid, onNext, onError) =>
        onSnapshot(
          doc(db, 'characters', uid),
          (charSnap) => onNext({ exists: charSnap.exists(), data: charSnap.exists() ? charSnap.data() : undefined }),
          (err) => onError(err)
        ),
      subscribeAuth: (onChange) =>
        onAuthStateChanged(auth, (u) => {
          onChange(u ? { uid: u.uid } : null);
        }),
      getCurrentUser: () => (auth.currentUser ? { uid: auth.currentUser.uid } : null),
      writePrimarySet: async (mapping) => {
        await setDoc(doc(db, 'system_settings', 'icons'), mapping, { merge: true });
      },
      writeLegacySet: async (mapping) => {
        await setDoc(doc(db, 'locations', 'system_icons'), mapping, { merge: true });
      },
      writeCharacterSet: async (uid, mapping) => {
        await setDoc(doc(db, 'characters', uid), { customSystemIcons: mapping }, { merge: true });
      },
      writePrimaryDelete: async (key) => {
        await setDoc(doc(db, 'system_settings', 'icons'), { [key]: deleteField() }, { merge: true });
      },
      writeLegacyDelete: async (key) => {
        await setDoc(doc(db, 'locations', 'system_icons'), { [key]: deleteField() }, { merge: true });
      },
      writeCharacterDelete: async (uid, key) => {
        await setDoc(doc(db, 'characters', uid), { customSystemIcons: { [key]: deleteField() } }, { merge: true });
      },
      storage: getBrowserStorageAdapter(),
      onStateChange: (nextState) => {
        setManagerState(nextState);
      },
    });

    managerRef.current = manager;
    manager.start();

    return () => {
      manager.stop();
      if (managerRef.current === manager) {
        managerRef.current = null;
      }
    };
  }, []);

  const { icons, isLoading, hasPermissionNotice } = managerState;

  const getIconUrl = useCallback(
    (key: string) => {
      const url = normalizeIconUrlValue(icons[key]);
      return url ?? undefined;
    },
    [icons]
  );

  const getDefaultEmoji = useCallback((key: string) => {
    return DEFAULT_EMOJI_MAP[key] || '✨';
  }, []);

  const updateIcon = useCallback(
    async (key: string, url: string): Promise<{ success: boolean; permissionNotice?: boolean }> => {
      const manager = managerRef.current;
      if (!manager) return { success: false, permissionNotice: true };
      const res = await manager.updateIcon(key, url);
      return { success: res.success, permissionNotice: res.permissionNotice };
    },
    []
  );

  const resetIcon = useCallback(
    async (key: string): Promise<{ success: boolean; permissionNotice?: boolean }> => {
      const manager = managerRef.current;
      if (!manager) return { success: false, permissionNotice: true };
      const res = await manager.resetIcon(key);
      return { success: res.success, permissionNotice: res.permissionNotice };
    },
    []
  );

  const setMultipleIcons = useCallback(async (mapping: Record<string, string>) => {
    const manager = managerRef.current;
    if (!manager) return;
    await manager.setMultipleIcons(mapping);
  }, []);

  const contextValue = useMemo(
    () => ({
      icons,
      isLoading,
      hasPermissionNotice,
      getIconUrl,
      getDefaultEmoji,
      updateIcon,
      resetIcon,
      setMultipleIcons,
    }),
    [icons, isLoading, hasPermissionNotice, getIconUrl, getDefaultEmoji, updateIcon, resetIcon, setMultipleIcons]
  );

  return <SystemIconsContext.Provider value={contextValue}>{children}</SystemIconsContext.Provider>;
}

export function useSystemIcons(): SystemIconsContextType {
  const context = useContext(SystemIconsContext);
  if (!context) {
    return {
      icons: {},
      isLoading: false,
      hasPermissionNotice: false,
      getIconUrl: () => undefined,
      getDefaultEmoji: (k: string) => DEFAULT_EMOJI_MAP[k] || '✨',
      updateIcon: async () => ({ success: true, permissionNotice: false }),
      resetIcon: async () => ({ success: true, permissionNotice: false }),
      setMultipleIcons: async () => {},
    };
  }
  return context;
}
