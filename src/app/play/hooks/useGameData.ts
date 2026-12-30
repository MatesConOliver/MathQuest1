
import { useEffect, useState, useCallback, useRef } from 'react';
import { User } from 'firebase/auth';
import { useRouter } from 'next/navigation';
import { arrayUnion, collection, getDocs, increment } from 'firebase/firestore';
import {
  AccessGrant,
  Character,
  EncounterDoc,
  FoeDoc,
  GameItem,
  GameLocation,
  StoryEvent,
  SubArea,
  UnlockedSubArea,
} from '@/types/game';
import { getAllDocs, getDoc, callApi, updateCharacterIfRunMatches, db } from '@/lib/firebase';
import {
  ACCESS_CODE_TEMP_UNAVAILABLE_MAP_NOTICE,
  loadOptionalAccessGrants,
  parseAccessGrantDoc,
} from '@/lib/accessCodes';
import {
  isStaleRunError,
  LOAD_TIMEOUTS,
  normalizeRunId,
  withTimeout,
} from '@/lib/characterRun';
import { isEncounterReachable } from '@/lib/unlock';
import { hasPendingProgression, isSameStoryOrigin, StoryOrigin } from '@/lib/progression';
import {
  applyStoryCompletionPlanToCharacter,
  buildStoryCompletionPlan,
} from '@/lib/storyRewards';

export function useGameData(user: User | null) {
  const [character, setCharacter] = useState<Character | null>(null);
  const [encounters, setEncounters] = useState<EncounterDoc[]>([]);
  const [gameItems, setGameItems] = useState<Record<string, GameItem>>({});
  const [foes, setFoes] = useState<Record<string, FoeDoc>>({});
  const [subAreas, setSubAreas] = useState<Record<string, SubArea>>({});
  const [locations, setLocations] = useState<Record<string, GameLocation>>({});
  const [activeStory, setActiveStory] = useState<StoryEvent | null>(null);
  const [activeStoryOrigin, setActiveStoryOrigin] = useState<StoryOrigin | null>(null);
  const [msg, setMsg] = useState('');
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [accessGrantsUnavailable, setAccessGrantsUnavailable] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const router = useRouter();

  const generationRef = useRef(0);
  const storySessionGenRef = useRef(0);
  const activeUidRef = useRef<string | null>(null);
  const activeRunIdRef = useRef<string | null>(null);
  const activeStoryOriginRef = useRef<StoryOrigin | null>(null);

  useEffect(() => {
    activeRunIdRef.current = normalizeRunId(character?.runId);
  }, [character?.runId]);

  const retryLoad = useCallback(() => {
    setReloadNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    if (!user) {
      generationRef.current += 1;
      storySessionGenRef.current += 1;
      activeUidRef.current = null;
      activeRunIdRef.current = null;
      activeStoryOriginRef.current = null;
      setCharacter(null);
      setActiveStory(null);
      setActiveStoryOrigin(null);
      return;
    }

    const gen = ++generationRef.current;
    activeUidRef.current = user.uid;
    let cancelled = false;
    let cancelEssential: (() => void) | null = null;
    let cancelGrants: (() => void) | null = null;
    const storyAbortController = new AbortController();

    const isStillCurrent = () =>
      !cancelled && generationRef.current === gen && activeUidRef.current === user.uid;

    const fetchGameData = async () => {
      setIsLoading(true);
      setLoadError(false);
      setAccessGrantsUnavailable(false);
      storySessionGenRef.current += 1;
      setActiveStory(null);
      setActiveStoryOrigin(null);
      activeStoryOriginRef.current = null;
      setMsg('');

      try {
        // Core game data MUST succeed together within the centralized timeout;
        // optional accessGrants is isolated below so missing/legacy rules,
        // transient errors, or hanging requests never block ordinary play.
        const essentialHandle = withTimeout(
          () =>
            Promise.all([
              getDoc<Character>('characters', user.uid),
              getAllDocs<EncounterDoc>('encounters'),
              getAllDocs<GameItem>('items'),
              getAllDocs<FoeDoc>('foes'),
              getAllDocs<SubArea>('subAreas'),
              getAllDocs<GameLocation>('locations'),
              getDocs(collection(db, `characters/${user.uid}/unlockedSubAreas`)),
            ]),
          LOAD_TIMEOUTS.ESSENTIAL_MS,
          'Game data load'
        );
        cancelEssential = essentialHandle.cancel;

        const [charData, encs, items, foeData, subAreaData, locationData, unlockedSnap] =
          await essentialHandle.promise;
        cancelEssential = null;

        if (!isStillCurrent()) return;

        // Only redirect to /login when a SUCCESSFUL non-timed-out read confirms doc does not exist.
        if (!charData) {
          setCharacter(null);
          activeRunIdRef.current = null;
          router.replace('/login');
          return;
        }

        // Enforce mandatory progression stories before allowing direct /play battles.
        if (hasPendingProgression(charData)) {
          setCharacter(null);
          setEncounters([]);
          router.replace('/map');
          return;
        }

        const loadedRunId = normalizeRunId(charData.runId);
        activeRunIdRef.current = loadedRunId;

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

        // Isolated optional load of exceptional Access Grants with a bounded timeout.
        const grantsResult = await loadOptionalAccessGrants(async () => {
          const grantsHandle = withTimeout(
            async () => {
              const grantsSnap = await getDocs(collection(db, `characters/${user.uid}/accessGrants`));
              const parsed: AccessGrant[] = [];
              for (const docSnap of grantsSnap.docs) {
                const grant = parseAccessGrantDoc(docSnap.id, docSnap.data() as Record<string, unknown>);
                if (grant) parsed.push(grant);
              }
              return parsed;
            },
            LOAD_TIMEOUTS.ACCESS_GRANTS_MS,
            'Access grants load'
          );
          cancelGrants = grantsHandle.cancel;
          try {
            return await grantsHandle.promise;
          } finally {
            cancelGrants = null;
          }
        }, charData);

        if (!isStillCurrent() || activeRunIdRef.current !== loadedRunId) return;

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

        // Exit loading immediately once essential data (and bounded optional grants) are ready.
        setIsLoading(false);

        // Non-blocking story trigger lookup with abort + timeout (never blocks isLoading
        // and never applies if the user, generation, or runId changed while in flight).
        void callApi<StoryEvent | null>(
          'getStoryForTrigger',
          { trigger: 'LOGIN' },
          { signal: storyAbortController.signal, timeoutMs: LOAD_TIMEOUTS.STORY_MS, rejectEmptyResponse: true }
        )
          .then((storyEvent) => {
            if (!isStillCurrent() || activeRunIdRef.current !== loadedRunId) return;
            if (storyEvent && storyEvent.scenes && storyEvent.scenes.length > 0) {
              const origin: StoryOrigin = { uid: user.uid, runId: loadedRunId };
              storySessionGenRef.current += 1;
              activeStoryOriginRef.current = origin;
              setActiveStoryOrigin(origin);
              setActiveStory(storyEvent);
            }
          })
          .catch((storyError) => {
            if (!isStillCurrent() || storyAbortController.signal.aborted) return;
            console.error('Error fetching login story trigger:', storyError);
          });
      } catch (error) {
        if (!isStillCurrent()) return;
        console.error('Error fetching game data:', error);
        setLoadError(true);
        setMsg("We couldn't load your adventure. Please check your internet connection and try again.");
      } finally {
        if (isStillCurrent()) {
          setIsLoading(false);
        }
      }
    };

    void fetchGameData();
    return () => {
      cancelled = true;
      cancelEssential?.();
      cancelGrants?.();
      storyAbortController.abort();
    };
  }, [user, router, reloadNonce]);

  const getFoe = useCallback((id: string) => foes[id], [foes]);
  const getSubArea = useCallback((id: string) => subAreas[id], [subAreas]);
  const getLocation = useCallback((id: string) => locations[id], [locations]);

  const completeStory = async () => {
    if (!user || !activeStory) return;
    const storyId = activeStory.id;
    const origin = activeStoryOriginRef.current;
    const sessionGen = storySessionGenRef.current;

    if (!origin || !isSameStoryOrigin(origin, user.uid, activeRunIdRef.current)) {
      if (storySessionGenRef.current === sessionGen) {
        setActiveStory(null);
        setActiveStoryOrigin(null);
        activeStoryOriginRef.current = null;
      }
      return;
    }

    try {
      const plan =
        character && normalizeRunId(character.runId) === origin.runId
          ? buildStoryCompletionPlan({
              character,
              story: activeStory,
              gameItems,
              buildArrayUnion: (...vals) => arrayUnion(...vals),
              buildIncrement: (val) => increment(val),
            })
          : null;
      await updateCharacterIfRunMatches(
        user.uid,
        origin.runId,
        plan ? plan.firestoreUpdates : { completedStoryEvents: arrayUnion(storyId) }
      );
      if (
        storySessionGenRef.current === sessionGen &&
        isSameStoryOrigin(origin, activeUidRef.current, activeRunIdRef.current)
      ) {
        setCharacter((prev) => {
          if (!prev || normalizeRunId(prev.runId) !== origin.runId) return prev;
          if (plan) {
            return applyStoryCompletionPlanToCharacter(prev, storyId, plan);
          }
          const prevEvents = prev.completedStoryEvents || [];
          if (prevEvents.includes(storyId)) return prev;
          return { ...prev, completedStoryEvents: [...prevEvents, storyId] };
        });
      }
    } catch (error) {
      if (!isStaleRunError(error)) {
        console.error("Failed to update completed stories: ", error);
      }
    } finally {
      if (storySessionGenRef.current === sessionGen) {
        setActiveStory(null);
        setActiveStoryOrigin(null);
        activeStoryOriginRef.current = null;
      }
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
    activeStoryOrigin,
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
