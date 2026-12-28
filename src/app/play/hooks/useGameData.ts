
import { useEffect, useState, useCallback } from 'react';
import { User } from 'firebase/auth';
import { useRouter } from 'next/navigation';
import { collection, getDocs } from 'firebase/firestore';
import { AccessGrant, Character, EncounterDoc, FoeDoc, GameItem, GameLocation, StoryEvent, SubArea, UnlockedSubArea } from '@/types/game';
import { getAllDocs, getDoc, callApi, updateDoc, db } from '@/lib/firebase';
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
  const router = useRouter();

  useEffect(() => {
    if (!user) return;

    const fetchGameData = async () => {
      setIsLoading(true);
      try {
        const [charData, encs, items, foeData, subAreaData, locationData, unlockedSnap, grantsSnap] = await Promise.all([
          getDoc<Character>('characters', user.uid),
          getAllDocs<EncounterDoc>('encounters'),
          getAllDocs<GameItem>('items'),
          getAllDocs<FoeDoc>('foes'),
          getAllDocs<SubArea>('subAreas'),
          getAllDocs<GameLocation>('locations'),
          getDocs(collection(db, `characters/${user.uid}/unlockedSubAreas`)),
          getDocs(collection(db, `characters/${user.uid}/accessGrants`)),
        ]);

        if (charData) {
          setCharacter(charData);
        } else {
          router.push('/character/new');
          return;
        }

        const itemsMap = items.reduce(
          (acc, item) => ({ ...acc, [item.id]: item }),
          {}
        );
        setGameItems(itemsMap);

        const foesMap = foeData.reduce<Record<string, FoeDoc>>((acc, foe) => {
            if (foe.id) {
                acc[foe.id] = foe;
            }
            return acc;
        }, {});
        setFoes(foesMap);

        const subAreasMap = subAreaData.reduce<Record<string, SubArea>>((acc, sa) => {
            if (sa.id) {
                acc[sa.id] = sa;
            }
            return acc;
        }, {});
        setSubAreas(subAreasMap);

        const locationsMap = locationData.reduce<Record<string, GameLocation>>((acc, loc) => {
            if (loc.id) {
                acc[loc.id] = loc;
            }
            return acc;
        }, {});

        setLocations(locationsMap);

        const unlockedSubAreas: { [key: string]: UnlockedSubArea } = {};
        unlockedSnap.forEach(doc => { unlockedSubAreas[doc.id] = doc.data() as UnlockedSubArea });

        const accessGrants: AccessGrant[] = [];
        grantsSnap.forEach(docSnap => {
          const data = docSnap.data();
          if (data && (data.destinationType === 'location' || data.destinationType === 'subArea') && typeof data.locationId === 'string') {
            accessGrants.push({
              codeId: typeof data.codeId === 'string' ? data.codeId : docSnap.id,
              destinationType: data.destinationType,
              locationId: data.locationId,
              subAreaId: data.destinationType === 'subArea' && typeof data.subAreaId === 'string' ? data.subAreaId : null,
              grantedAt: data.grantedAt,
            });
          }
        });

        // Only expose encounters whose location AND sub-area are actually unlocked
        // (ordinarily or via GM-issued AccessGrant), matching the map rules exactly.
        const reachableEncounters = encs.filter((enc) =>
          isEncounterReachable({
            encounter: enc,
            location: locationsMap[enc.locationId],
            subArea: subAreasMap[enc.subAreaId],
            character: charData,
            unlockedSubAreas,
            accessGrants,
          })
        );
        setEncounters(reachableEncounters);

        const storyEvent = await callApi<StoryEvent | null>('getStoryForTrigger', { trigger: 'LOGIN' });

        if (storyEvent && storyEvent.scenes && storyEvent.scenes.length > 0) {
            setActiveStory(storyEvent);
        }

      } catch (error) {
        console.error('Error fetching game data or story:', error);
        setMsg('Failed to load game data. Please refresh.');
      } finally {
        setIsLoading(false);
      }
    };

    fetchGameData();
  }, [user, router]);

  const getFoe = useCallback((id: string) => foes[id], [foes]);
  const getSubArea = useCallback((id: string) => subAreas[id], [subAreas]);
  const getLocation = useCallback((id: string) => locations[id], [locations]);

  const completeStory = async () => {
    if (!user || !activeStory) return;
    try {
        await updateDoc('characters', user.uid, {
            completedStoryEvents: [...(character?.completedStoryEvents || []), activeStory.id]
        });
        setActiveStory(null);
    } catch (error) {
        console.error("Failed to update completed stories: ", error);
        setActiveStory(null); // still hide story on error to not block user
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
    getFoe,
    getSubArea,
    getLocation,
    completeStory,
    setActiveStory,
  };
}
