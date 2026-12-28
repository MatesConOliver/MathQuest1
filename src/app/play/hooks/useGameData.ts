
import { useEffect, useState, useCallback } from 'react';
import { User } from 'firebase/auth';
import { useRouter } from 'next/navigation';
import { collection, getDocs } from 'firebase/firestore';
import { Character, EncounterDoc, FoeDoc, GameItem, GameLocation, StoryEvent, SubArea, UnlockedSubArea } from '@/types/game';
import { getAllDocs, getDoc, callApi, updateDoc, db } from '@/lib/firebase';
import {
  ACCESS_CODE_TEMP_UNAVAILABLE_MAP_NOTICE,
  loadOptionalAccessGrants,
  parseAccessGrantDoc,
} from '@/lib/accessCodes';
import { isEncounterReachable } from '@/lib/unlock';

export function useGameData(user: User | null) {
  const [character, setCharacter] = useState<Character | null>(null);
  const [encounters, setEncounters] = useState<EncounterDoc[]>([]);
  const [gameItems, setGameItems] = useState<Record<string, GameItem>>({});
  const [foes, setFoes] = useState<Record<string, FoeDoc>>({});
  const [subAreas, setSubAreas] = useState<Record<string, SubArea>>({});
  const [locations, setLocations] = useState<Record<string, GameLocation>>({});
  const [activeStory, setActiveStory] = useState<StoryEvent | null>(null);
  const [msg, setMsg] = useState('');
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [accessGrantsUnavailable, setAccessGrantsUnavailable] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const router = useRouter();

  const retryLoad = useCallback(() => {
    setReloadNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    if (!user) return;
    let cancelled = false;

    const fetchGameData = async () => {
      setIsLoading(true);
      setLoadError(false);
      setAccessGrantsUnavailable(false);
      setMsg('');

      try {
        // Core game data MUST succeed together; optional accessGrants is isolated below
        // so missing/legacy rules or transient errors never block ordinary play.
        const [charData, encs, items, foeData, subAreaData, locationData, unlockedSnap] = await Promise.all([
          getDoc<Character>('characters', user.uid),
          getAllDocs<EncounterDoc>('encounters'),
          getAllDocs<GameItem>('items'),
          getAllDocs<FoeDoc>('foes'),
          getAllDocs<SubArea>('subAreas'),
          getAllDocs<GameLocation>('locations'),
          getDocs(collection(db, `characters/${user.uid}/unlockedSubAreas`)),
        ]);

        if (cancelled) return;

        // Only redirect to character creation when a SUCCESSFUL read confirms doc does not exist.
        if (!charData) {
          setCharacter(null);
          router.push('/character/new');
          return;
        }

        const itemsMap = items.reduce<Record<string, GameItem>>(
          (acc, item) => ({ ...acc, [item.id]: item }),
          {}
        );

        const foesMap = foeData.reduce<Record<string, FoeDoc>>((acc, foe) => {
          if (foe.id) acc[foe.id] = foe;
          return acc;
        }, {});

        const subAreasMap = subAreaData.reduce<Record<string, SubArea>>((acc, sa) => {
          if (sa.id) acc[sa.id] = sa;
          return acc;
        }, {});

        const locationsMap = locationData.reduce<Record<string, GameLocation>>((acc, loc) => {
          if (loc.id) acc[loc.id] = loc;
          return acc;
        }, {});

        const unlockedSubAreas: { [key: string]: UnlockedSubArea } = {};
        unlockedSnap.forEach((docSnap) => {
          unlockedSubAreas[docSnap.id] = docSnap.data() as UnlockedSubArea;
        });

        // Isolated optional load of exceptional Access Grants.
        const grantsResult = await loadOptionalAccessGrants(async () => {
          const grantsSnap = await getDocs(collection(db, `characters/${user.uid}/accessGrants`));
          const parsed = [];
          for (const docSnap of grantsSnap.docs) {
            const grant = parseAccessGrantDoc(docSnap.id, docSnap.data() as Record<string, unknown>);
            if (grant) parsed.push(grant);
          }
          return parsed;
        }, charData);

        if (cancelled) return;

        setCharacter(charData);
        setGameItems(itemsMap);
        setFoes(foesMap);
        setSubAreas(subAreasMap);
        setLocations(locationsMap);
        setAccessGrantsUnavailable(grantsResult.unavailable);
        if (grantsResult.unavailable) {
          setMsg(ACCESS_CODE_TEMP_UNAVAILABLE_MAP_NOTICE);
        }

        // Only expose encounters whose location AND sub-area are actually unlocked
        // (ordinarily or via verified GM-issued AccessGrant), matching map rules exactly.
        const reachableEncounters = encs.filter((enc) =>
          isEncounterReachable({
            encounter: enc,
            location: locationsMap[enc.locationId],
            subArea: subAreasMap[enc.subAreaId],
            character: charData,
            unlockedSubAreas,
            accessGrants: grantsResult.grants,
          })
        );
        setEncounters(reachableEncounters);

        // Non-blocking story trigger lookup (must never break an already-loaded game).
        try {
          const storyEvent = await callApi<StoryEvent | null>('getStoryForTrigger', { trigger: 'LOGIN' });
          if (!cancelled && storyEvent && storyEvent.scenes && storyEvent.scenes.length > 0) {
            setActiveStory(storyEvent);
          }
        } catch (storyError) {
          console.error('Error fetching login story trigger:', storyError);
        }
      } catch (error) {
        if (cancelled) return;
        console.error('Error fetching game data:', error);
        setLoadError(true);
        setMsg("We couldn't load your adventure. Please check your internet connection and try again.");
      } finally {
        if (!cancelled) {
          setIsLoading(false);
        }
      }
    };

    void fetchGameData();
    return () => {
      cancelled = true;
    };
  }, [user, router, reloadNonce]);

  const getFoe = useCallback((id: string) => foes[id], [foes]);
  const getSubArea = useCallback((id: string) => subAreas[id], [subAreas]);
  const getLocation = useCallback((id: string) => locations[id], [locations]);

  const completeStory = async () => {
    if (!user || !activeStory) return;
    try {
      await updateDoc('characters', user.uid, {
        completedStoryEvents: [...(character?.completedStoryEvents || []), activeStory.id],
      });
      setActiveStory(null);
    } catch (error) {
      console.error("Failed to update completed stories: ", error);
      setActiveStory(null);
    }
  };

  return {
    character,
    setCharacter,
    encounters,
    gameItems,
    foes,
    subAreas,
    locations,
    activeStory,
    msg,
    setMsg,
    isLoading,
    loadError,
    accessGrantsUnavailable,
    retryLoad,
    getFoe,
    getSubArea,
    getLocation,
    completeStory,
    setActiveStory,
  };
}
