'use client';

import { useCallback, useEffect, useRef, useState, Suspense } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { auth, callApi, db, updateCharacterIfRunMatches } from "@/lib/firebase";
import {
  isStaleRunError,
  LOAD_TIMEOUTS,
  normalizeRunId,
  STALE_RUN_ACTION_MSG,
} from "@/lib/characterRun";
import { onAuthStateChanged, signOut, User } from "firebase/auth";
import { arrayRemove, arrayUnion, collection, getDocs, increment, limit, orderBy, query, doc, getDoc, where, onSnapshot } from "firebase/firestore";
import Link from "next/link";
import { GameLocation, GameItem, EncounterDoc, FoeDoc, Character, SubArea, UnlockedSubArea, CharacterSkills, StoryEvent, SubAreaNodeType, AccessGrant, RedeemAccessCodeResponse } from "@/types/game";
import { useAudio } from "@/context/AudioContext";
import { MAP_LOCATIONS, MapLocationMeta } from "@/config/mapLayout";
import classNames from "classnames";
import { UnlockStatus, getUnlockStatus } from "@/lib/unlock";
import { StoryPlayer } from "@/components/StoryPlayer";
import { StoryRecoveryModal } from "@/components/StoryRecoveryModal";
import { buildMapPath } from "@/lib/mapPath";
import { GameIcon } from "@/components/GameIcon";
import { getEncounterWaveConfigs, getPrimaryFoeId, resolveEncounterDisplay } from "@/lib/encounterDisplay";
import {
  ACCESS_CODE_TEMP_UNAVAILABLE_MAP_NOTICE,
  isAccessCodeServiceUnavailableError,
  mergeAccessGrant,
  parseAccessGrantDoc,
  validateAccessCodeInput,
} from "@/lib/accessCodes";
import { normalizeFlag } from "@/lib/flagLogic";
import {
  buildPendingProgressionFlagTransactionUpdate,
  CODE_MSG_ACCEPTED,
  CODE_MSG_ALREADY_UNLOCKED,
  CODE_MSG_CONNECTION_ERROR,
  CODE_MSG_INVALID,
  CODE_MSG_STALE_RUN,
  createProgressionCodeCache,
  getProgressionCodeStudentMessage,
  MAX_PROGRESSION_ENCOUNTER_DOCS,
  PendingProgressionQueueOutcome,
  redeemProgressionCodeCore,
  UNIFIED_CODE_ARIA_LABEL,
  UNIFIED_CODE_BUTTON_LABEL,
  UNIFIED_CODE_CHECKING_LABEL,
  UNIFIED_CODE_PLACEHOLDER,
} from "@/lib/progressionCodes";
import {
  applyFinalizedProgressionToCharacter,
  applyManualProgressionFlagToCharacter,
  applyPendingFlagToCharacter,
  executeStoryRecoveryRetry,
  fetchMandatoryProgressionStory,
  getLocationsUnlockedByPendingFlag,
  getNextPendingProgressionFlag,
  isLocationPendingUnlock,
  isSameStoryOrigin,
  processNextPendingMapProgression,
  shouldInvalidateStoryOrigin,
  StoryOrigin,
  StoryRecoveryState,
} from "@/lib/progression";
import {
  applyAuthoritativeStoryPatchToCharacter,
  buildStoryCompletionTransaction,
} from "@/lib/storyRewards";
import { loadEquippedGameItems } from "@/lib/equippedItems";
import {
  advanceStoryQueue,
  createEmptyStoryQueue,
  enqueueStories,
  getLevelsGainedList,
  OPTIONAL_STORY_TIMEOUT_MS,
  StoryQueueState,
} from "@/lib/storyQueue";

// --- HELPER FUNCTIONS ---

function getMapMetaForLocation(locationId: string): MapLocationMeta | null {
  const meta = MAP_LOCATIONS.find((m) => m.locationId === locationId);
  return meta || null;
}

const SKILL_COLORS: { [key in keyof CharacterSkills]?: string } = {
  algebra: 'text-red-400',
  functions: 'text-green-400',
  geometry: 'text-blue-400',
  probabilityAndStatistics: 'text-yellow-400',
  calculus: 'text-violet-400',
};

const formatSkillName = (skill: string) => {
  const spaced = skill.replace(/([A-Z])/g, ' $1');
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
};

const isStoryLockedStatus = (status: UnlockStatus) => status.locked && status.reason === 'story';

const SKILL_ORDER: (keyof CharacterSkills)[] = ['algebra', 'functions', 'geometry', 'probabilityAndStatistics', 'calculus'];

function EncounterThumb({
  imageUrl,
  emoji,
  hasCustomEmoji,
  isShop,
  title,
}: {
  imageUrl?: string;
  emoji: string;
  hasCustomEmoji: boolean;
  isShop: boolean;
  title: string;
}) {
  const [imgFailed, setImgFailed] = useState(false);

  if (imageUrl && !imgFailed) {
    return (
      <div className="w-10 h-10 rounded-lg bg-gray-800 border border-white/10 overflow-hidden flex items-center justify-center shrink-0 shadow-inner p-0.5">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={imageUrl}
          alt={title}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          onError={() => setImgFailed(true)}
          className="w-full h-full object-contain"
        />
      </div>
    );
  }

  return (
    <div className="w-10 h-10 rounded-lg bg-gray-800 border border-white/10 flex items-center justify-center text-xl shrink-0 shadow-inner">
      {hasCustomEmoji ? (
        emoji
      ) : (
        <GameIcon
          name={isShop ? 'shop' : 'fight'}
          fallback={isShop ? '🏪' : '⚔️'}
          size="md"
        />
      )}
    </div>
  );
}

// =========================================================================
// 5-CLOUD FOG-OF-WAR EMOJI COMPONENT (Expanded 2x2 Grid + Large Center Cloud)
// =========================================================================
function FourCloudsFog({ isAnimatingOut }: { isAnimatingOut: boolean }) {
  // Expanded 2x2 grid (±30px, ±26px) with proportionally larger clouds (scale 1.75 corner, scale 1.85 center)
  // Ensures a much larger fog footprint while keeping heavy overlap and zero gaps!
  // When animating out (3.5s), they drift out slowly and gracefully (±60px, ±52px).
  const cornerClouds = [
    {
      id: 'tl',
      initTransform: 'translate(-50%, -50%) translate(-30px, -26px) scale(1.75)',
      shootTransform: 'translate(-50%, -50%) translate(-60px, -52px) scale(1.95)',
    },
    {
      id: 'tr',
      initTransform: 'translate(-50%, -50%) translate(30px, -26px) scale(1.75)',
      shootTransform: 'translate(-50%, -50%) translate(60px, -52px) scale(1.95)',
    },
    {
      id: 'bl',
      initTransform: 'translate(-50%, -50%) translate(-30px, 26px) scale(1.75)',
      shootTransform: 'translate(-50%, -50%) translate(-60px, 52px) scale(1.95)',
    },
    {
      id: 'br',
      initTransform: 'translate(-50%, -50%) translate(30px, 26px) scale(1.75)',
      shootTransform: 'translate(-50%, -50%) translate(60px, 52px) scale(1.95)',
    },
  ];

  return (
    <div className="relative w-0 h-0 overflow-visible pointer-events-none select-none z-10">
      {/* 4 Corner Big ☁️ Clouds in Expanded 2x2 Grid */}
      {cornerClouds.map((c) => (
        <span
          key={c.id}
          className={classNames(
            "absolute text-6xl sm:text-7xl md:text-8xl filter drop-shadow-[0_8px_20px_rgba(0,0,0,0.6)] transition-all duration-[3500ms] ease-out",
            {
              "opacity-100": !isAnimatingOut,
              "opacity-0": isAnimatingOut,
            }
          )}
          style={{
            transform: isAnimatingOut ? c.shootTransform : c.initTransform,
          }}
        >
          ☁️
        </span>
      ))}

      {/* Center 5th Big ☁️ Cloud (Anchors the core so there is zero open space across the wider grid) */}
      <span
        className={classNames(
          "absolute text-6xl sm:text-7xl md:text-8xl filter drop-shadow-[0_8px_22px_rgba(0,0,0,0.7)] transition-all duration-[3500ms] ease-out",
          {
            "opacity-100": !isAnimatingOut,
            "opacity-0": isAnimatingOut,
          }
        )}
        style={{
          transform: isAnimatingOut
            ? 'translate(-50%, -50%) scale(2.05)'
            : 'translate(-50%, -50%) scale(1.85)',
        }}
      >
        ☁️
      </span>
    </div>
  );
}

function MapContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { playTrack } = useAudio()!;

  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);

  const [locations, setLocations] = useState<GameLocation[]>([]);
  const [character, setCharacter] = useState<Character | null>(null);
  const [unlockedSubAreas, setUnlockedSubAreas] = useState<{ [key: string]: UnlockedSubArea }>({});
  const [accessGrants, setAccessGrants] = useState<AccessGrant[]>([]);
  const [accessGrantsUnavailable, setAccessGrantsUnavailable] = useState(false);
  const [accessGrantsRetryNonce, setAccessGrantsRetryNonce] = useState(0);
  const [isRetryingAccessGrants, setIsRetryingAccessGrants] = useState(false);
  
  const [panelSubAreas, setPanelSubAreas] = useState<SubArea[]>([]);
  const [panelEncounters, setPanelEncounters] = useState<EncounterDoc[]>([]);
  const [foesById, setFoesById] = useState<Record<string, FoeDoc>>({});
  const [panelLoading, setPanelLoading] = useState(false);

  const [mapMounted, setMapMounted] = useState(false);
  const [codeInput, setCodeInput] = useState("");
  const [codeMessage, setCodeMessage] = useState("");
  const [codeMessageSuccess, setCodeMessageSuccess] = useState(false);
  const [isRedeeming, setIsRedeeming] = useState(false);
  const [isStoryLookupPending, setIsStoryLookupPending] = useState(false);
  const [activeStory, setActiveStory] = useState<StoryEvent | null>(null);
  const [activeStoryOrigin, setActiveStoryOrigin] = useState<StoryOrigin | null>(null);
  const [storyRecovery, setStoryRecovery] = useState<StoryRecoveryState | null>(null);
  
  // State 1 (Macro) vs State 2 (Micro Area Expedition)
  const [selectedLocation, setSelectedLocation] = useState<GameLocation | null>(null);
  const [selectedSubArea, setSelectedSubArea] = useState<SubArea | null>(null);

  const [animatingOutLocationIds, setAnimatingOutLocationIds] = useState<Set<string>>(new Set());
  const processingFlagRef = useRef<string | null>(null);
  const processingOriginRef = useRef<StoryOrigin | null>(null);
  const activeCharOriginRef = useRef<StoryOrigin | null>(null);
  const activeUidRef = useRef<string | null>(null);
  const activeRunIdRef = useRef<string | null>(null);
  const storyOriginRef = useRef<StoryOrigin | null>(null);
  const progressionGenRef = useRef(0);
  const storyAbortRef = useRef<AbortController | null>(null);
  const storyRetryInFlightRef = useRef(false);
  const animatedFlagsRef = useRef<Set<string>>(new Set());
  const redeemingRef = useRef(false);
  const codeMessageTimerRef = useRef<number | null>(null);
  const progressionCodeCacheRef = useRef(createProgressionCodeCache());
  const restoredSubAreaParamRef = useRef<string | null>(null);
  const hasExplicitlyClosedLocationRef = useRef(false);
  const equippedItemsCacheRef = useRef<Record<string, GameItem>>({});
  const enteredLocationIdRef = useRef<string | null>(null);
  const [mapStoryQueue, setMapStoryQueue] = useState<StoryQueueState>(() => createEmptyStoryQueue());
  const mapStoryQueueRef = useRef(mapStoryQueue);
  mapStoryQueueRef.current = mapStoryQueue;
  const [mapStorySaveError, setMapStorySaveError] = useState("");
  
  const selectedLocationMeta = selectedLocation ? getMapMetaForLocation(selectedLocation.id) : null;

  const clearCodeMessageTimer = useCallback(() => {
    if (codeMessageTimerRef.current !== null) {
      window.clearTimeout(codeMessageTimerRef.current);
      codeMessageTimerRef.current = null;
    }
  }, []);

  const showCodeFeedback = useCallback(
    (message: string, isSuccess: boolean, autoClearMs?: number) => {
      clearCodeMessageTimer();
      setCodeMessageSuccess(isSuccess);
      setCodeMessage(message);
      if (autoClearMs && autoClearMs > 0) {
        codeMessageTimerRef.current = window.setTimeout(() => {
          setCodeMessage("");
          setCodeMessageSuccess(false);
          codeMessageTimerRef.current = null;
        }, autoClearMs);
      }
    },
    [clearCodeMessageTimer]
  );

  useEffect(() => clearCodeMessageTimer, [clearCodeMessageTimer]);

  const invalidateNarrativeState = useCallback(() => {
    progressionGenRef.current += 1;
    storyAbortRef.current?.abort();
    storyAbortRef.current = null;
    storyRetryInFlightRef.current = false;
    processingFlagRef.current = null;
    processingOriginRef.current = null;
    storyOriginRef.current = null;
    animatedFlagsRef.current.clear();
    setIsStoryLookupPending(false);
    setActiveStory(null);
    setActiveStoryOrigin(null);
    setStoryRecovery(null);
    setAnimatingOutLocationIds(new Set());
    enteredLocationIdRef.current = null;
    setMapStoryQueue(createEmptyStoryQueue());
    setMapStorySaveError("");
  }, []);

  const lastStoryForRetryRef = useRef<StoryEvent | null>(null);

  const enqueueLevelUpStoriesForMap = useCallback(
    async (oldLevel: number, newLevel: number, origin: StoryOrigin, excludeIds: string[]) => {
      const levels = getLevelsGainedList(oldLevel, newLevel);
      if (levels.length === 0) return;
      const seen = new Set(excludeIds);
      const found: Array<{ story: StoryEvent; origin: StoryOrigin; eventKey: string; source: 'level_up' }> = [];
      for (const lvl of levels) {
        try {
          const lvlStory = await callApi<StoryEvent | null>(
            'getStoryForTrigger',
            {
              trigger: 'ON_LEVEL_UP',
              triggerCondition: String(lvl),
              excludeStoryIds: Array.from(seen),
            },
            { timeoutMs: OPTIONAL_STORY_TIMEOUT_MS, rejectEmptyResponse: true }
          );
          if (
            lvlStory &&
            lvlStory.id &&
            !seen.has(lvlStory.id) &&
            isSameStoryOrigin(activeCharOriginRef.current, origin.uid, origin.runId)
          ) {
            seen.add(lvlStory.id);
            found.push({
              story: lvlStory,
              origin,
              eventKey: `level_up:${lvl}:${lvlStory.id}`,
              source: 'level_up',
            });
          }
        } catch (err) {
          console.warn(`Could not fetch ON_LEVEL_UP story for level ${lvl}:`, err);
        }
      }
      if (found.length > 0 && isSameStoryOrigin(activeCharOriginRef.current, origin.uid, origin.runId)) {
        setMapStoryQueue((prev) => enqueueStories(prev, found));
      }
    },
    []
  );

  const finalizeProgression = useCallback(
    async (
      flag: string,
      storyId?: string,
      originOverride?: StoryOrigin | null,
      storyOverride?: StoryEvent | null
    ) => {
      if (!user) return;
      const expectedOrigin =
        originOverride !== undefined ? originOverride : activeCharOriginRef.current;
      if (!expectedOrigin || expectedOrigin.uid !== user.uid) return;
      const expectedRunId = expectedOrigin.runId;

      const resolvedStory =
        storyOverride ??
        (storyId && lastStoryForRetryRef.current?.id === storyId
          ? lastStoryForRetryRef.current
          : null);

      const equippedItems =
        resolvedStory && character && normalizeRunId(character.runId) === expectedRunId
          ? await loadEquippedGameItems(character, equippedItemsCacheRef.current)
          : undefined;

      let committedResult: ReturnType<typeof buildStoryCompletionTransaction>['result'] | null = null;
      if (storyId && resolvedStory) {
        const txOutcome = await updateCharacterIfRunMatches(
          user.uid,
          expectedRunId,
          (currentData) => {
            const built = buildStoryCompletionTransaction(currentData, {
              story: resolvedStory,
              originFlag: flag,
              gameItems: equippedItems,
              buildArrayUnion: (...vals) => arrayUnion(...vals),
              buildIncrement: (val) => increment(val),
              buildArrayRemove: (...vals) => arrayRemove(...vals),
            });
            return { data: built.data, result: built.result };
          }
        );
        committedResult = txOutcome.result ?? null;
      } else {
        const updates: Record<string, unknown> = {
          pendingProgressionFlags: arrayRemove(flag),
        };
        if (storyId) {
          updates.completedStoryEvents = arrayUnion(storyId);
        }
        await updateCharacterIfRunMatches(user.uid, expectedRunId, updates);
      }

      // Ignore local state updates if the live character switched user/run while awaiting.
      if (!isSameStoryOrigin(activeCharOriginRef.current, expectedOrigin.uid, expectedRunId)) {
        return;
      }

      setCharacter((prev) => {
        if (!prev || normalizeRunId(prev.runId) !== expectedRunId) return prev;
        if (committedResult) {
          return applyAuthoritativeStoryPatchToCharacter(prev, committedResult.authoritativePatch);
        }
        return applyFinalizedProgressionToCharacter(prev, flag, storyId);
      });
      setAnimatingOutLocationIds(prev => {
        const next = new Set(prev);
        locations
          .filter(location => location.unlockRequirements?.storyFlags?.includes(flag))
          .forEach(location => next.delete(location.id));
        return next;
      });
      if (sessionStorage.getItem("pendingStoryFlag") === flag) {
        sessionStorage.removeItem("pendingStoryFlag");
      }
      lastStoryForRetryRef.current = null;
      processingFlagRef.current = null;
      processingOriginRef.current = null;
      storyOriginRef.current = null;
      animatedFlagsRef.current.delete(flag);
      setActiveStory(null);
      setActiveStoryOrigin(null);
      setStoryRecovery(null);

      if (committedResult?.granted && committedResult.plan.newLevel > committedResult.plan.oldLevel) {
        void enqueueLevelUpStoriesForMap(
          committedResult.plan.oldLevel,
          committedResult.plan.newLevel,
          expectedOrigin,
          storyId ? [storyId] : []
        );
      }
    },
    [user, character, locations, enqueueLevelUpStoriesForMap]
  );

  const handleRetryAccessGrants = useCallback(() => {
    setIsRetryingAccessGrants(true);
    setAccessGrantsRetryNonce((n) => n + 1);
  }, []);

  const getTeacherCodeShortFeedback = (
    status: RedeemAccessCodeResponse['status'] | 'service-unavailable' | 'network-error'
  ): { message: string; isSuccess: boolean } => {
    switch (status) {
      case 'redeemed':
        return { message: CODE_MSG_ACCEPTED, isSuccess: true };
      case 'already-redeemed':
        return { message: CODE_MSG_ALREADY_UNLOCKED, isSuccess: true };
      case 'stale-run':
        return { message: CODE_MSG_STALE_RUN, isSuccess: false };
      case 'service-unavailable':
      case 'network-error':
        return { message: CODE_MSG_CONNECTION_ERROR, isSuccess: false };
      default:
        return { message: CODE_MSG_INVALID, isSuccess: false };
    }
  };

  const redeemTeacherAccessCode = async (rawInput: string, requestRunId: string | null) => {
    const validated = validateAccessCodeInput(rawInput);
    if (!validated.valid) {
      showCodeFeedback(CODE_MSG_INVALID, false);
      return;
    }

    try {
      const response = await callApi<RedeemAccessCodeResponse>('redeemAccessCode', {
        code: validated.displayCode,
        expectedRunId: requestRunId,
      });

      // Ignore grant merge if a New Game started while the redemption request was in flight.
      if (response.grant && activeRunIdRef.current === requestRunId) {
        setAccessGrants((prev) => mergeAccessGrant(prev, response.grant));
      }

      const feedback = getTeacherCodeShortFeedback(response.status);
      showCodeFeedback(feedback.message, feedback.isSuccess, feedback.isSuccess ? 3500 : undefined);

      if (response.status === 'redeemed' || response.status === 'already-redeemed') {
        setCodeInput("");
      }
    } catch (error) {
      console.error("Could not validate access code.");
      const status = isAccessCodeServiceUnavailableError(error)
        ? 'service-unavailable'
        : 'network-error';
      const feedback = getTeacherCodeShortFeedback(status);
      showCodeFeedback(feedback.message, feedback.isSuccess);
    }
  };

  const handleCodeSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isRedeeming || redeemingRef.current || !user) return;

    redeemingRef.current = true;
    setIsRedeeming(true);
    clearCodeMessageTimer();
    setCodeMessage("");
    setCodeMessageSuccess(false);

    try {
      await redeemTeacherAccessCode(codeInput, activeRunIdRef.current);
    } finally {
      redeemingRef.current = false;
      setIsRedeeming(false);
    }
  };

  const handleUnifiedCodeSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isRedeeming || redeemingRef.current || !user || !character) return;

    if (codeInput.trim().length === 0) {
      showCodeFeedback(CODE_MSG_INVALID, false);
      return;
    }

    redeemingRef.current = true;
    setIsRedeeming(true);
    clearCodeMessageTimer();
    setCodeMessage("");
    setCodeMessageSuccess(false);

    const submittedInput = codeInput;
    const requestUid = user.uid;
    const requestRunId = activeRunIdRef.current;

    try {
      // 1. Check configured encounter progression flags first (normal enemies and bosses).
      const result = await redeemProgressionCodeCore({
        rawInput: submittedInput,
        uid: requestUid,
        expectedRunId: requestRunId,
        cache: progressionCodeCacheRef.current,
        locations,
        character,
        accessGrants,
        getCurrentOrigin: () => ({
          uid: activeUidRef.current,
          runId: activeRunIdRef.current,
        }),
        loadEncounters: async () => {
          const q = query(collection(db, "encounters"), limit(MAX_PROGRESSION_ENCOUNTER_DOCS));
          const snap = await getDocs(q);
          return {
            encounters: snap.docs.map((d) => d.data() as EncounterDoc),
            truncated: snap.docs.length >= MAX_PROGRESSION_ENCOUNTER_DOCS,
          };
        },
        lookupExactFlag: async (exactValue) => {
          const q = query(
            collection(db, "encounters"),
            where("winRewardStoryFlag", "==", exactValue)
          );
          const snap = await getDocs(q);
          return snap.docs.map((d) => d.data() as EncounterDoc);
        },
        persistPendingFlag: async (targetUid, expectedRunId, canonicalFlag) => {
          let skippedStatus: PendingProgressionQueueOutcome | null = null;
          const txResult = await updateCharacterIfRunMatches<PendingProgressionQueueOutcome>(
            targetUid,
            expectedRunId,
            (currentData) => {
              const decision = buildPendingProgressionFlagTransactionUpdate(
                currentData,
                canonicalFlag,
                (flag) => arrayUnion(flag)
              );
              if (decision.action === "skip") {
                skippedStatus = decision.status;
                return null;
              }
              return {
                data: decision.data!,
                result: decision.status,
              };
            }
          );
          return skippedStatus ?? txResult.result ?? "queued";
        },
      });

      if (activeUidRef.current !== requestUid) {
        return;
      }

      // 2. Only when NOT an encounter progression flag, fall through to teacher access codes.
      //    Never execute both redemption paths for a legitimate progression flag or on errors.
      if (result.status === "invalid") {
        await redeemTeacherAccessCode(submittedInput, requestRunId);
        return;
      }

      if (
        (result.status === "queued" || result.status === "granted-manual-access") &&
        result.canonicalFlag &&
        activeRunIdRef.current === requestRunId
      ) {
        const acceptedFlag = result.canonicalFlag;
        setCharacter((prev) => {
          if (!prev || normalizeRunId(prev.runId) !== requestRunId) return prev;
          return applyManualProgressionFlagToCharacter(prev, acceptedFlag);
        });
      }

      const feedback = getProgressionCodeStudentMessage(result);
      showCodeFeedback(feedback.message, feedback.isSuccess, feedback.isSuccess ? 3500 : undefined);

      if (
        result.status === "queued" ||
        result.status === "granted-manual-access" ||
        result.status === "already-unlocked" ||
        result.status === "already-pending"
      ) {
        setCodeInput("");
      }
    } finally {
      redeemingRef.current = false;
      setIsRedeeming(false);
    }
  };

  useEffect(() => {
    playTrack("/the-minstrels-return-loopable-fantasy-medieval-rpg-music-447849.mp3");
    setMapMounted(true);
  }, [playTrack]);

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (currentUser) => {
      const nextUid = currentUser?.uid ?? null;
      if (activeUidRef.current !== nextUid) {
        activeUidRef.current = nextUid;
        activeCharOriginRef.current = null;
        activeRunIdRef.current = null;
        progressionCodeCacheRef.current.invalidate();
        clearCodeMessageTimer();
        setCodeMessage("");
        setCodeMessageSuccess(false);
        setCodeInput("");
        invalidateNarrativeState();
      }
      setUser(currentUser);
      if (!currentUser) {
        setLoading(false);
        setCharacter(null);
        setLocations([]);
        setUnlockedSubAreas({});
        setAccessGrants([]);
        setAccessGrantsUnavailable(false);
        setPanelSubAreas([]);
        setPanelEncounters([]);
        setSelectedLocation(null);
        setSelectedSubArea(null);
      }
    });
    return () => unsubscribe();
  }, [clearCodeMessageTimer, invalidateNarrativeState]);

  // Real-time synchronization for Character, Locations, and Unlocked Sub-Areas
  useEffect(() => {
    if (!user) return;

    setLoading(true);

    const unsubChar = onSnapshot(doc(db, "characters", user.uid), (docSnap) => {
      if (!docSnap.exists()) {
        // Character deleted or missing: invalidate any active/pending story state.
        if (activeCharOriginRef.current !== null) {
          activeCharOriginRef.current = null;
          activeRunIdRef.current = null;
          invalidateNarrativeState();
        }
        setCharacter(null);
        setLoading(false);
        return;
      }

      const nextChar = docSnap.data() as Character;
      const nextRunId = normalizeRunId(nextChar.runId);
      if (shouldInvalidateStoryOrigin(activeCharOriginRef.current, user.uid, nextRunId)) {
        // Run or user changed (including legacy null -> B and B -> legacy null).
        invalidateNarrativeState();
      }
      activeCharOriginRef.current = { uid: user.uid, runId: nextRunId };
      activeRunIdRef.current = nextRunId;
      setCharacter(nextChar);
      setLoading(false);
    }, (err) => {
      console.error("Error subscribing to character:", err);
      setLoading(false);
    });

    const unsubLocs = onSnapshot(query(collection(db, "locations"), orderBy("order")), (snap) => {
      setLocations(snap.docs.map(d => ({ ...d.data(), id: d.id } as GameLocation)));
    }, (err) => {
      console.error("Error subscribing to locations:", err);
    });

    const unsubUnlocked = onSnapshot(collection(db, `characters/${user.uid}/unlockedSubAreas`), (snap) => {
      const unlockedData: { [key: string]: UnlockedSubArea } = {};
      snap.forEach(d => { unlockedData[d.id] = d.data() as UnlockedSubArea });
      setUnlockedSubAreas(unlockedData);
    }, (err) => {
      console.error("Error subscribing to unlocked sub-areas:", err);
    });

    return () => {
      storyAbortRef.current?.abort();
      storyAbortRef.current = null;
      unsubChar();
      unsubLocs();
      unsubUnlocked();
    };
  }, [user, invalidateNarrativeState]);

  // Isolated subscription for exceptional Access Grants with explicit retry support
  // (after a terminal Firestore listener error, Firestore stops emitting until re-subscribed).
  useEffect(() => {
    if (!user) return;
    let active = true;

    const unsubGrants = onSnapshot(collection(db, `characters/${user.uid}/accessGrants`), (snap) => {
      if (!active) return;
      const grants: AccessGrant[] = [];
      snap.forEach(d => {
        const parsed = parseAccessGrantDoc(d.id, d.data() as Record<string, unknown>);
        if (parsed) grants.push(parsed);
      });
      setAccessGrants(grants);
      setAccessGrantsUnavailable(false);
      setIsRetryingAccessGrants(false);
    }, (err) => {
      if (!active) return;
      console.error("Error subscribing to access grants:", err);
      // Keep ordinary map progression fully usable; do not erase persisted grants in Firestore.
      setAccessGrants([]);
      setAccessGrantsUnavailable(true);
      setIsRetryingAccessGrants(false);
    });

    return () => {
      active = false;
      unsubGrants();
    };
  }, [user, accessGrantsRetryNonce]);

  // If GM updates requirements of the currently viewed location making it locked, auto-return to World Map
  useEffect(() => {
    if (selectedLocation && character) {
      const liveLoc = locations.find(l => l.id === selectedLocation.id);
      if (liveLoc) {
        const status = getUnlockStatus(liveLoc, character, unlockedSubAreas, accessGrants);
        if (status.locked) {
          setSelectedLocation(null);
          setSelectedSubArea(null);
        }
      }
    }
  }, [locations, character, selectedLocation, unlockedSubAreas, accessGrants]);

  // Fetch sub-areas when an Area is selected
  useEffect(() => {
    if (!selectedLocation) {
      setPanelSubAreas([]);
      return;
    }

    const fetchSubAreas = async () => {
      setPanelLoading(true);
      try {
        const q = query(
          collection(db, "subAreas"), 
          where("locationId", "==", selectedLocation.id), 
          orderBy("order")
        );
        const snap = await getDocs(q);
        const subAreas = snap.docs.map(d => ({ ...d.data(), id: d.id } as SubArea));
        setPanelSubAreas(subAreas);
      } catch (err) {
        console.error("Error fetching sub-areas:", err);
        setPanelSubAreas([]);
      } finally {
        setPanelLoading(false);
      }
    };

    fetchSubAreas();
  }, [selectedLocation]);

  // Fetch encounters when a SubArea is selected
  useEffect(() => {
    if (!selectedSubArea) {
      setPanelEncounters([]);
      return;
    }

    const fetchEncounters = async () => {
      setPanelLoading(true);
      try {
        const q = query(
          collection(db, "encounters"), 
          where("subAreaId", "==", selectedSubArea.id), 
          orderBy("order")
        );
        const snap = await getDocs(q);
        const encounters = snap.docs.map(d => ({ ...d.data(), id: d.id } as EncounterDoc));
        setPanelEncounters(encounters);

        // Ensure primary foes for encounters are loaded for display fallback resolution
        const neededFoeIds = Array.from(
          new Set(
            encounters
              .map((enc) => getPrimaryFoeId(enc))
              .filter(Boolean)
          )
        );
        if (neededFoeIds.length > 0) {
          const loadedEntries = await Promise.all(
            neededFoeIds.map(async (fId) => {
              try {
                const fSnap = await getDoc(doc(db, "foes", fId));
                if (fSnap.exists()) {
                  return [fId, { ...fSnap.data(), id: fSnap.id } as FoeDoc] as const;
                }
              } catch {
                // Ignore individual foe lookup failure
              }
              return null;
            })
          );
          setFoesById((prev) => {
            const next = { ...prev };
            for (const entry of loadedEntries) {
              if (entry) next[entry[0]] = entry[1];
            }
            return next;
          });
        }
      } catch (err) {
        console.error("Error fetching encounters:", err);
        setPanelEncounters([]);
      } finally {
        setPanelLoading(false);
      }
    };

    fetchEncounters();
  }, [selectedSubArea]);

  useEffect(() => {
    if (selectedLocation && !selectedLocationMeta) {
      console.warn(`[Dev Warning] No map metadata found for location ID "${selectedLocation.id}".`);
    }
  }, [selectedLocation, selectedLocationMeta]);

  // Discard any residual legacy pendingStoryFlag from browser storage without granting progress.
  useEffect(() => {
    if (typeof window !== 'undefined' && sessionStorage.getItem("pendingStoryFlag")) {
      sessionStorage.removeItem("pendingStoryFlag");
    }
  }, []);

  // Handle story progression flags exclusively from persisted character.pendingProgressionFlags.
  // Mandatory progression stories NEVER silently disappear on timeout/error/invalid payload.
  useEffect(() => {
    if (!user || !character || locations.length === 0 || activeStory || storyRecovery) return;

    const pendingFlag = getNextPendingProgressionFlag(character);
    const origin: StoryOrigin = { uid: user.uid, runId: normalizeRunId(character.runId) };
    if (
      !pendingFlag ||
      (processingFlagRef.current === pendingFlag &&
        isSameStoryOrigin(processingOriginRef.current, origin.uid, origin.runId))
    ) {
      return;
    }

    const gen = ++progressionGenRef.current;
    processingFlagRef.current = pendingFlag;
    processingOriginRef.current = origin;

    const unlockedLocations = getLocationsUnlockedByPendingFlag(locations, character, pendingFlag);
    const isStale = () =>
      gen !== progressionGenRef.current ||
      !isSameStoryOrigin(activeCharOriginRef.current, origin.uid, origin.runId);

    const runProgression = async () => {
      try {
        await processNextPendingMapProgression({
          character,
          locations,
          autoRetryTransientErrors: true,
          skipUnlockAnimation: animatedFlagsRef.current.has(pendingFlag),
          onLookupStatusChange: (pending) => {
            if (!isStale()) {
              setIsStoryLookupPending(pending);
            }
          },
          onUnlockAnimation: async (newlyUnlocked) => {
            animatedFlagsRef.current.add(pendingFlag);
            await new Promise(resolve => window.setTimeout(resolve, 1000));
            if (isStale()) return;
            setAnimatingOutLocationIds(prev => new Set([...prev, ...newlyUnlocked.map(location => location.id)]));
            await new Promise(resolve => window.setTimeout(resolve, 3500));
          },
          persistStoryFlag: async (flag) => {
            if (isStale()) return;
            await updateCharacterIfRunMatches(user.uid, origin.runId, {
              storyFlags: arrayUnion(flag),
            });
            if (isStale()) return;
            setCharacter(prev => {
              if (!prev || normalizeRunId(prev.runId) !== origin.runId) return prev;
              return applyPendingFlagToCharacter(prev, flag);
            });
          },
          fetchStoryForFlag: async (flag) => {
            const controller = new AbortController();
            storyAbortRef.current?.abort();
            storyAbortRef.current = controller;
            try {
              return await fetchMandatoryProgressionStory<StoryEvent>({
                timeoutMs: LOAD_TIMEOUTS.PROGRESSION_STORY_MS,
                label: 'Progression story lookup',
                isStale,
                fetchStory: (signal) => {
                  const onOuterAbort = () => controller.abort(signal.reason);
                  if (signal.aborted) {
                    controller.abort(signal.reason);
                  } else {
                    signal.addEventListener('abort', onOuterAbort, { once: true });
                  }
                  return callApi<StoryEvent | null>(
                    'getStoryForTrigger',
                    {
                      trigger: 'ON_OBJECT_CONDITIONS',
                      triggerCondition: flag,
                    },
                    {
                      signal: controller.signal,
                      timeoutMs: LOAD_TIMEOUTS.PROGRESSION_STORY_MS,
                      rejectEmptyResponse: true,
                    }
                  ).finally(() => {
                    signal.removeEventListener('abort', onOuterAbort);
                  });
                },
              });
            } finally {
              if (storyAbortRef.current === controller) {
                storyAbortRef.current = null;
              }
            }
          },
          finalizeFlag: async (flag, storyId) => {
            if (isStale()) return;
            await finalizeProgression(flag, storyId, origin);
          },
          onStoryReady: (story) => {
            if (isStale()) return;
            storyOriginRef.current = origin;
            setActiveStoryOrigin(origin);
            setActiveStory(story as StoryEvent);
          },
          onStoryLookupError: (flag, reason, error) => {
            if (isStale()) return;
            console.error('Mandatory progression story lookup failed:', reason, error);
            setAnimatingOutLocationIds(prev => {
              const next = new Set(prev);
              unlockedLocations.forEach(location => next.delete(location.id));
              return next;
            });
            setStoryRecovery({
              kind: 'load_story_error',
              flag,
              origin,
              isRetrying: false,
              retryFailed: false,
            });
          },
          onProgressionError: (stage, flag, error, storyId) => {
            if (isStale()) return;
            if (stage === 'load_story_error') return;
            if (isStaleRunError(error)) {
              invalidateNarrativeState();
              setCodeMessageSuccess(false);
              setCodeMessage(STALE_RUN_ACTION_MSG);
              return;
            }
            console.error(`Could not complete progression stage (${stage}):`, error);
            setAnimatingOutLocationIds(prev => {
              const next = new Set(prev);
              unlockedLocations.forEach(location => next.delete(location.id));
              return next;
            });
            setStoryRecovery({
              kind: stage,
              flag,
              ...(storyId ? { storyId } : {}),
              origin,
              isRetrying: false,
              retryFailed: false,
            });
          },
        });
      } catch (error) {
        if (isStale() || isStaleRunError(error)) {
          return;
        }
        console.error("Unexpected progression error:", error);
        setAnimatingOutLocationIds(prev => {
          const next = new Set(prev);
          unlockedLocations.forEach(location => next.delete(location.id));
          return next;
        });
        const alreadyApplied = (character.storyFlags || []).includes(pendingFlag);
        setStoryRecovery({
          kind: alreadyApplied ? 'load_story_error' : 'apply_flag_error',
          flag: pendingFlag,
          origin,
          isRetrying: false,
          retryFailed: false,
        });
      }
    };

    void runProgression();
  }, [user, character, locations, activeStory, storyRecovery, finalizeProgression, invalidateNarrativeState]);

  const handleRetryStoryRecovery = useCallback(async () => {
    if (!storyRecovery || !user || !character || storyRetryInFlightRef.current) return;
    const target = storyRecovery;

    // Verify user/run identity and that the flag is still pending before retrying.
    if (!isSameStoryOrigin(activeCharOriginRef.current, target.origin.uid, target.origin.runId)) {
      invalidateNarrativeState();
      return;
    }
    const stillPending = (character.pendingProgressionFlags || []).includes(target.flag);
    if (!stillPending) {
      setStoryRecovery(null);
      processingFlagRef.current = null;
      processingOriginRef.current = null;
      return;
    }

    storyRetryInFlightRef.current = true;
    const gen = ++progressionGenRef.current;
    processingFlagRef.current = target.flag;
    processingOriginRef.current = target.origin;
    setStoryRecovery(prev => (prev ? { ...prev, isRetrying: true } : prev));

    const isStale = () =>
      gen !== progressionGenRef.current ||
      !isSameStoryOrigin(activeCharOriginRef.current, target.origin.uid, target.origin.runId);

    try {
      const result = await executeStoryRecoveryRetry({
        recovery: target,
        character,
        locations,
        isStale,
        skipUnlockAnimation:
          target.kind === 'load_story_error' || animatedFlagsRef.current.has(target.flag),
        onUnlockAnimation: async (newlyUnlocked) => {
          animatedFlagsRef.current.add(target.flag);
          await new Promise(resolve => window.setTimeout(resolve, 1000));
          if (isStale()) return;
          setAnimatingOutLocationIds(prev => new Set([...prev, ...newlyUnlocked.map(location => location.id)]));
          await new Promise(resolve => window.setTimeout(resolve, 3500));
        },
        persistStoryFlag: async (flag) => {
          if (isStale()) return;
          await updateCharacterIfRunMatches(user.uid, target.origin.runId, {
            storyFlags: arrayUnion(flag),
          });
          if (isStale()) return;
          setCharacter(prev => {
            if (!prev || normalizeRunId(prev.runId) !== target.origin.runId) return prev;
            return applyPendingFlagToCharacter(prev, flag);
          });
        },
        fetchStoryForFlag: async (flag) => {
          const controller = new AbortController();
          storyAbortRef.current?.abort();
          storyAbortRef.current = controller;
          try {
              return await fetchMandatoryProgressionStory<StoryEvent>({
                timeoutMs: LOAD_TIMEOUTS.PROGRESSION_STORY_MS,
                label: 'Progression story retry',
                isStale,
                fetchStory: (signal) => {
                  const onOuterAbort = () => controller.abort(signal.reason);
                  if (signal.aborted) {
                    controller.abort(signal.reason);
                  } else {
                    signal.addEventListener('abort', onOuterAbort, { once: true });
                  }
                  return callApi<StoryEvent | null>(
                    'getStoryForTrigger',
                    {
                      trigger: 'ON_OBJECT_CONDITIONS',
                      triggerCondition: flag,
                    },
                    {
                      signal: controller.signal,
                      timeoutMs: LOAD_TIMEOUTS.PROGRESSION_STORY_MS,
                      rejectEmptyResponse: true,
                    }
                  ).finally(() => {
                    signal.removeEventListener('abort', onOuterAbort);
                  });
                },
              });
          } finally {
            if (storyAbortRef.current === controller) {
              storyAbortRef.current = null;
            }
          }
        },
        finalizeFlag: async (flag, storyId) => {
          if (isStale()) return;
          await finalizeProgression(flag, storyId, target.origin);
        },
        onStoryReady: (story) => {
          if (isStale()) return;
          storyOriginRef.current = target.origin;
          setActiveStoryOrigin(target.origin);
          setActiveStory(story as StoryEvent);
          setStoryRecovery(null);
        },
        onProgressionError: (stage, flag, error, storyId) => {
          if (isStale()) return;
          if (isStaleRunError(error)) {
            invalidateNarrativeState();
            setCodeMessageSuccess(false);
            setCodeMessage(STALE_RUN_ACTION_MSG);
            return;
          }
          console.error(`Story recovery retry failed (${stage}):`, error);
          setStoryRecovery({
            kind: stage,
            flag,
            ...(storyId ? { storyId } : {}),
            origin: target.origin,
            isRetrying: false,
            retryFailed: true,
          });
        },
      });

      if (result.status === 'stale') {
        return;
      }
    } catch (error) {
      if (isStale()) return;
      if (isStaleRunError(error)) {
        invalidateNarrativeState();
        setCodeMessageSuccess(false);
        setCodeMessage(STALE_RUN_ACTION_MSG);
        return;
      }
      console.error("Story recovery retry failed:", error);
      setStoryRecovery({
        ...target,
        isRetrying: false,
        retryFailed: true,
      });
    } finally {
      if (gen === progressionGenRef.current) {
        storyRetryInFlightRef.current = false;
      }
    }
  }, [storyRecovery, user, character, locations, finalizeProgression, invalidateNarrativeState]);

  const handleStoryComplete = useCallback(async () => {
    const flag = processingFlagRef.current;
    const origin = storyOriginRef.current;
    const story = activeStory;
    const gen = progressionGenRef.current;
    if (!flag || !story || !origin) return;

    if (!isSameStoryOrigin(activeCharOriginRef.current, origin.uid, origin.runId)) {
      return;
    }

    try {
      lastStoryForRetryRef.current = story;
      await finalizeProgression(flag, story.id, origin, story);
    } catch (error) {
      if (gen !== progressionGenRef.current) return;
      if (isStaleRunError(error)) {
        invalidateNarrativeState();
        setCodeMessageSuccess(false);
        setCodeMessage(STALE_RUN_ACTION_MSG);
        return;
      }
      console.error("Could not save story completion:", error);
      // Keep the flag pending and allow retrying ONLY the save without replaying the story.
      setActiveStory(null);
      setActiveStoryOrigin(null);
      setStoryRecovery({
        kind: 'finalize_story_error',
        flag,
        storyId: story.id,
        origin,
        isRetrying: false,
        retryFailed: false,
      });
    }
  }, [activeStory, finalizeProgression, invalidateNarrativeState]);

  const handleInvalidStory = useCallback(() => {
    const flag = processingFlagRef.current;
    const origin = storyOriginRef.current;
    if (!flag || !origin) return;
    if (!isSameStoryOrigin(activeCharOriginRef.current, origin.uid, origin.runId)) {
      invalidateNarrativeState();
      return;
    }
    setActiveStory(null);
    setActiveStoryOrigin(null);
    setStoryRecovery({
      kind: 'load_story_error',
      flag,
      origin,
      isRetrying: false,
      retryFailed: false,
    });
  }, [invalidateNarrativeState]);

  const handleStaleStoryRun = useCallback(() => {
    invalidateNarrativeState();
    setCodeMessageSuccess(false);
    setCodeMessage(STALE_RUN_ACTION_MSG);
  }, [invalidateNarrativeState]);

  const handleLogoutFromRecovery = useCallback(async () => {
    invalidateNarrativeState();
    await signOut(auth);
    router.replace('/login');
  }, [invalidateNarrativeState, router]);

  // Restore location from URL query (e.g. returning from encounter battle or shop)
  useEffect(() => {
    if (locations.length === 0 || !character) return;
    const locIdParam = searchParams.get('locationId');

    // If user clicked "Return to World Map", ignore lingering query until URL updates
    if (hasExplicitlyClosedLocationRef.current) {
      if (!locIdParam) {
        hasExplicitlyClosedLocationRef.current = false;
      }
      return;
    }

    if (locIdParam) {
      if (selectedLocation?.id !== locIdParam) {
        const matchLoc = locations.find(l => l.id === locIdParam);
        if (matchLoc) {
          const status = getUnlockStatus(matchLoc, character, unlockedSubAreas, accessGrants);
          if (!status.locked) {
            setSelectedLocation(matchLoc);
          }
        }
      }
    }
  }, [locations, character, searchParams, unlockedSubAreas, accessGrants, selectedLocation]);

  // If subAreaId is in search params, auto-select it ONCE when panelSubAreas are loaded
  useEffect(() => {
    const subAreaIdParam = searchParams.get('subAreaId');
    if (!subAreaIdParam) return;
    if (panelSubAreas.length === 0) return;
    if (restoredSubAreaParamRef.current === subAreaIdParam) return;

    const matchSub = panelSubAreas.find(s => s.id === subAreaIdParam);
    if (matchSub) {
      setSelectedSubArea(matchSub);
      restoredSubAreaParamRef.current = subAreaIdParam;
      // Strip subAreaId from URL so user closing or switching subareas never fights URL params
      const locId = selectedLocation?.id || searchParams.get('locationId');
      if (locId) {
        router.replace(`/map?locationId=${locId}`, { scroll: false });
      }
    }
  }, [panelSubAreas, searchParams, selectedLocation, router]);

  const handleSelectSubArea = (sa: SubArea) => {
    setSelectedSubArea(sa);
  };

  const handleCloseSubArea = () => {
    setSelectedSubArea(null);
    if (selectedLocation) {
      router.replace(`/map?locationId=${selectedLocation.id}`, { scroll: false });
    }
  };

  const handleLocationClick = (loc: GameLocation, status: UnlockStatus) => {
    if (status.locked) return;
    const isFreshEntry = enteredLocationIdRef.current !== loc.id;
    hasExplicitlyClosedLocationRef.current = false;
    setSelectedLocation(loc);
    setSelectedSubArea(null);
    restoredSubAreaParamRef.current = null;
    enteredLocationIdRef.current = loc.id;
    if (typeof window !== 'undefined') {
      sessionStorage.setItem('lastActiveLocationId', loc.id);
    }
    router.replace(`/map?locationId=${loc.id}`, { scroll: false });

    // Trigger ON_ENTER_MAP strictly on genuine entry into an accessible location
    // (never on locked clicks, snapshots, sub-area switches, or battle/shop return restores).
    if (isFreshEntry && user && activeCharOriginRef.current) {
      const origin = activeCharOriginRef.current;
      const locId = loc.id;
      void callApi<StoryEvent | null>(
        'getStoryForTrigger',
        { trigger: 'ON_ENTER_MAP', triggerCondition: locId },
        { timeoutMs: OPTIONAL_STORY_TIMEOUT_MS, rejectEmptyResponse: true }
      )
        .then((story) => {
          if (
            !story ||
            !story.id ||
            !isSameStoryOrigin(activeCharOriginRef.current, origin.uid, origin.runId) ||
            enteredLocationIdRef.current !== locId
          ) {
            return;
          }
          setMapStoryQueue((prev) =>
            enqueueStories(
              prev,
              [
                {
                  story,
                  origin,
                  eventKey: `enter_map:${locId}:${story.id}:${Date.now()}`,
                  source: 'enter_map',
                },
              ],
              { dedupeBySeen: false }
            )
          );
        })
        .catch((err) => {
          console.warn(`Could not load ON_ENTER_MAP story for ${locId}:`, err);
        });
    }
  };

  const handleReturnToWorldMap = () => {
    hasExplicitlyClosedLocationRef.current = true;
    enteredLocationIdRef.current = null;
    setSelectedLocation(null);
    setSelectedSubArea(null);
    restoredSubAreaParamRef.current = null;
    if (typeof window !== 'undefined') {
      sessionStorage.removeItem('lastActiveLocationId');
    }
    router.replace('/map', { scroll: false });
  };

  const handleQueuedMapStoryComplete = useCallback(async () => {
    const activeQueued = mapStoryQueueRef.current.active;
    if (!activeQueued || !user) return;
    const { story, origin } = activeQueued;
    if (!isSameStoryOrigin(activeCharOriginRef.current, origin.uid, origin.runId)) {
      setMapStoryQueue(createEmptyStoryQueue());
      return;
    }

    setMapStorySaveError("");
    try {
      const equippedItems = await loadEquippedGameItems(character, equippedItemsCacheRef.current);
      const txOutcome = await updateCharacterIfRunMatches(
        user.uid,
        origin.runId,
        (currentData) => {
          const built = buildStoryCompletionTransaction(currentData, {
            story,
            gameItems: equippedItems,
            buildArrayUnion: (...vals) => arrayUnion(...vals),
            buildIncrement: (val) => increment(val),
          });
          return { data: built.data, result: built.result };
        }
      );

      if (
        txOutcome.applied &&
        txOutcome.result &&
        isSameStoryOrigin(activeCharOriginRef.current, origin.uid, origin.runId)
      ) {
        const { plan, authoritativePatch } = txOutcome.result;
        setCharacter((prev) =>
          prev && normalizeRunId(prev.runId) === origin.runId
            ? applyAuthoritativeStoryPatchToCharacter(prev, authoritativePatch)
            : prev
        );
        setMapStoryQueue((prev) => advanceStoryQueue(prev, origin));
        if (plan.newLevel > plan.oldLevel) {
          void enqueueLevelUpStoriesForMap(plan.oldLevel, plan.newLevel, origin, [story.id]);
        }
      } else {
        setMapStoryQueue((prev) => advanceStoryQueue(prev, origin));
      }
    } catch (error) {
      if (isStaleRunError(error)) {
        invalidateNarrativeState();
        setCodeMessageSuccess(false);
        setCodeMessage(STALE_RUN_ACTION_MSG);
        return;
      }
      console.error("Could not save map story completion:", error);
      setMapStorySaveError("Could not save story completion. Please try again.");
    }
  }, [user, character, enqueueLevelUpStoriesForMap, invalidateNarrativeState]);

  if (loading || !character) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-gray-900">
        <div className="animate-pulse flex flex-col items-center gap-2">
          <GameIcon name="map" fallback="🗺️" size="2xl" />
          <span className="text-gray-600 dark:text-gray-300 font-bold tracking-widest">LOADING MAP...</span>
        </div>
      </div>
    );
  }

  if (storyRecovery) {
    const recoveryKey = normalizeFlag(storyRecovery.flag);
    const isManualFlag = (character.manualProgressionFlags || []).some(
      (flag) => typeof flag === 'string' && normalizeFlag(flag) === recoveryKey
    );
    return (
      <StoryRecoveryModal
        kind={storyRecovery.kind}
        hasStoryId={Boolean(storyRecovery.storyId)}
        isRetrying={storyRecovery.isRetrying}
        retryFailed={storyRecovery.retryFailed}
        hasVictoryContext={!isManualFlag}
        onRetry={() => void handleRetryStoryRecovery()}
        onLogout={() => void handleLogoutFromRecovery()}
        isGM={user?.email === "oliveru1996@gmail.com"}
      />
    );
  }

  if (activeStory) {
    return (
      <StoryPlayer
        story={activeStory}
        origin={activeStoryOrigin}
        onComplete={handleStoryComplete}
        onStaleRun={handleStaleStoryRun}
        onInvalidStory={handleInvalidStory}
      />
    );
  }

  if (mapStoryQueue.active) {
    const activeQueued = mapStoryQueue.active;
    if (mapStorySaveError) {
      return (
        <main className="min-h-screen flex items-center justify-center bg-gray-950 text-white p-4">
          <div className="max-w-sm w-full rounded-2xl border border-amber-500/40 bg-gray-900 p-6 text-center space-y-4">
            <h2 className="text-lg font-bold">Could not save story reward</h2>
            <p className="text-sm text-gray-300">{mapStorySaveError}</p>
            <div className="flex flex-col gap-2">
              <button
                type="button"
                onClick={() => void handleQueuedMapStoryComplete()}
                className="w-full rounded-lg bg-amber-500 px-4 py-2.5 text-sm font-bold text-gray-950 hover:bg-amber-400"
              >
                Retry Save
              </button>
              <button
                type="button"
                onClick={() => {
                  setMapStorySaveError("");
                  setMapStoryQueue((prev) => advanceStoryQueue(prev, activeCharOriginRef.current));
                }}
                className="w-full rounded-lg border border-white/15 bg-white/5 px-4 py-2 text-sm font-semibold text-gray-200 hover:bg-white/10"
              >
                Continue to Map
              </button>
            </div>
          </div>
        </main>
      );
    }
    return (
      <StoryPlayer
        story={activeQueued.story}
        origin={activeQueued.origin}
        onComplete={() => void handleQueuedMapStoryComplete()}
        onStaleRun={() => setMapStoryQueue(createEmptyStoryQueue())}
        onInvalidStory={() => setMapStoryQueue((prev) => advanceStoryQueue(prev, activeCharOriginRef.current))}
      />
    );
  }

  const topActionClass = "inline-flex min-h-10 items-center justify-center gap-2 rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm font-bold text-gray-800 shadow-sm transition-colors hover:bg-gray-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100 dark:hover:bg-gray-700";

  // Build Cubic Bezier Curve for sorted sub-areas
  const sortedSubAreas = [...panelSubAreas].sort((a, b) => a.order - b.order);
  // In SVG d="", use raw numbers, never '%' (viewBox is 0 0 100 100).
  const bezierPath = buildMapPath(sortedSubAreas);

  const getNodeIcon = (nodeType?: SubAreaNodeType, _order?: number) => {
    switch (nodeType) {
      case 'boss': return '💀';
      case 'puzzle': return '🧩';
      case 'lore': return '📜';
      case 'encounter':
      default:
        return '⚔️';
    }
  };

  const getThreatStars = (sa: SubArea) => {
    const starCount = Math.min(5, Math.max(1, sa.order || 1));
    return '★'.repeat(starCount) + '☆'.repeat(5 - starCount);
  };

  return (
    <main className="min-h-screen bg-gray-950 text-white flex flex-col">
      <div className="flex-grow p-4 md:p-8 max-w-7xl mx-auto w-full flex flex-col">
        
        {/* =========================================================================
            STATE 1: WORLD MAP VIEW (MACRO MAP)
            ========================================================================= */}
        {!selectedLocation ? (
          <div className="space-y-6">
            <header className="flex flex-col gap-4 border-b border-gray-800 pb-4 lg:flex-row lg:items-end lg:justify-between">
              <div>
                <h1 className="text-3xl md:text-4xl font-black text-white flex items-center gap-2">
                  <GameIcon name="map" fallback="🗺️" size="lg" /> World Map
                </h1>
                <p className="text-gray-300 font-medium">Select an unlocked region to begin an expedition</p>
              </div>
              <div className="flex flex-col items-start gap-2 lg:items-end">
                <div className="flex flex-wrap items-center gap-2">
                  <form
                    onSubmit={handleUnifiedCodeSubmit}
                    className="flex min-w-0 gap-2"
                  >
                    <input
                      aria-label={UNIFIED_CODE_ARIA_LABEL}
                      autoComplete="off"
                      value={codeInput}
                      onChange={event => setCodeInput(event.target.value)}
                      placeholder={UNIFIED_CODE_PLACEHOLDER}
                      className="h-10 w-44 rounded-lg border border-gray-700 bg-gray-800 px-3 text-sm text-white placeholder:text-gray-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 sm:w-52"
                    />
                    <button type="submit" disabled={isRedeeming} className={`${topActionClass} disabled:cursor-wait disabled:opacity-60`}>
                      {isRedeeming ? UNIFIED_CODE_CHECKING_LABEL : UNIFIED_CODE_BUTTON_LABEL}
                    </button>
                  </form>
                  <Link href="/character" className={topActionClass}><GameIcon name="character" fallback="🦉" size="md" className="mr-1.5" />Character</Link>
                  <Link href="/" className={topActionClass}><GameIcon name="home" fallback="🏠" size="md" className="mr-1.5" />Home</Link>
                </div>
                {accessGrantsUnavailable && !codeMessage && (
                  <div
                    role="status"
                    aria-live="polite"
                    className="flex flex-wrap items-center gap-2 text-xs font-medium text-amber-200/90"
                  >
                    <span>{ACCESS_CODE_TEMP_UNAVAILABLE_MAP_NOTICE}</span>
                    <button
                      type="button"
                      onClick={handleRetryAccessGrants}
                      disabled={isRetryingAccessGrants}
                      className="underline font-semibold text-amber-100 hover:text-white disabled:opacity-60"
                    >
                      {isRetryingAccessGrants ? "Retrying..." : "Try again"}
                    </button>
                  </div>
                )}
                {isStoryLookupPending && !codeMessage && (
                  <p role="status" aria-live="polite" className="text-xs font-medium text-gray-300">
                    Updating your map...
                  </p>
                )}
                {codeMessage && (
                  <p
                    role="status"
                    aria-live="polite"
                    className={classNames(
                      "text-sm font-medium",
                      codeMessageSuccess ? "text-emerald-300" : "text-yellow-300"
                    )}
                  >
                    {codeMessage}
                  </p>
                )}
              </div>
            </header>

            {/* World Parchment Map */}
            <div
              className="relative w-full aspect-[16/9] rounded-2xl overflow-hidden mt-6 bg-cover bg-center shadow-2xl border-2 border-white/10 transition-all duration-500 ease-in-out"
              style={{
                backgroundImage: "url('https://firebasestorage.googleapis.com/v0/b/pokematicos.firebasestorage.app/o/The_Primordial_Equation_Backgrounds%2Fmap%20background%201.png?alt=media&token=38144b3f-4abf-475f-81f6-96030d482d38')",
              }}
            >
              {locations.map((loc) => {
                const mapMeta = getMapMetaForLocation(loc.id);
                if (!mapMeta) return null;

                const unlockStatus = getUnlockStatus(loc, character, unlockedSubAreas, accessGrants);
                const isStoryLocked = unlockStatus.locked && unlockStatus.reason === 'story';
                const isSkillLocked = unlockStatus.locked && unlockStatus.reason === 'skills';

                const isPendingUnlock = isLocationPendingUnlock(loc, character);
                // Any location whose required story flags are not met by the player is covered with fog and locked
                const shouldShowFog = isStoryLocked || isPendingUnlock;
                const isClickable = !shouldShowFog && !isSkillLocked;
                const isAnimatingOut = animatingOutLocationIds.has(loc.id);

                const skillRequirements = isSkillLocked && !shouldShowFog
                  ? SKILL_ORDER.flatMap(skill => {
                      const required = loc.unlockRequirements?.skills?.[skill] ?? 0;
                      return required > 0 ? [{ skill, required, current: character.skills?.[skill] ?? 0 }] : [];
                    })
                  : [];

                const title = isSkillLocked
                  ? `Locked. Requires: ${skillRequirements.map(r => `${formatSkillName(r.skill)} ${r.current}/${r.required}`).join(', ')}`
                  : isStoryLocked
                  ? "Keep playing to unlock"
                  : loc.name;

                const isFogged = shouldShowFog || isAnimatingOut;
                // Unlocked location pins have higher z-coordinate (z-30 hover:z-40) so nearby clouds (z-10) don't overstep them
                // Locked location pins stay at the lowest z-coordinate (z-10)
                const wrapperZIndex = isFogged ? "z-10" : "z-30 hover:z-40";

                return (
                  <div
                    key={loc.id}
                    className={classNames("absolute transition-all duration-300", wrapperZIndex)}
                    style={{ left: `${mapMeta.x * 100}%`, top: `${mapMeta.y * 100}%` }}
                  >
                    {/* Location Pin Button */}
                    <button
                      onClick={() => handleLocationClick(loc, unlockStatus)}
                      title={skillRequirements.length > 0 ? undefined : title}
                      aria-label={title}
                      disabled={!isClickable}
                      className={classNames(
                        `group relative -translate-x-1/2 -translate-y-1/2 w-12 h-12 rounded-full flex items-center justify-center transition-all duration-300 ease-out focus:outline-none`,
                        isFogged ? "z-10" : "z-30",
                        { 'opacity-90 cursor-not-allowed': !isClickable },
                        { 'opacity-90 hover:opacity-100 hover:scale-110 hover:ring-4 hover:ring-amber-400/80 cursor-pointer shadow-lg': isClickable },
                      )}
                    >
                      <div className="w-full h-full rounded-full ring-2 ring-white/60 backdrop-blur-sm bg-black/40 flex items-center justify-center transition-transform duration-300 ease-out group-hover:scale-110">
                        {isSkillLocked && !shouldShowFog ? (
                          <GameIcon name="lock" fallback="🔒" size="lg" />
                        ) : (
                          <span className="text-2xl select-none">{mapMeta?.emoji || "📍"}</span>
                        )}
                      </div>

                      {/* Region Tooltip (Visible when hovered and not hidden by fog) */}
                      {!shouldShowFog && (
                        <div className="absolute top-full mt-2 hidden group-hover:flex flex-col items-center z-40 pointer-events-none">
                          <div className="px-2.5 py-1 rounded-md bg-gray-950/90 text-white text-xs font-black shadow-xl border border-white/20 whitespace-nowrap">
                            {loc.name}
                          </div>
                        </div>
                      )}

                      {/* Skill Requirement Tooltip */}
                      {skillRequirements.length > 0 && !shouldShowFog && (
                        <div
                          role="tooltip"
                          className={classNames(
                            "pointer-events-none absolute left-1/2 z-40 hidden w-max -translate-x-1/2 flex-col gap-1.5 whitespace-nowrap rounded-lg border border-gray-600 bg-gray-900 px-3 py-2 text-left text-xs shadow-lg group-hover:flex",
                            mapMeta.y < 0.3 ? "top-full mt-2" : "bottom-full mb-2"
                          )}
                        >
                          <span className="font-bold text-gray-200">Locked - required skills</span>
                          {skillRequirements.map(({ skill, required, current }) => {
                            const met = current >= required;
                            return (
                              <span key={skill} className="flex items-center justify-between gap-4">
                                <span className={classNames("font-bold", SKILL_COLORS[skill] || 'text-gray-300')}>{formatSkillName(skill)}</span>
                                <span className={classNames("font-bold", met ? 'text-green-400' : 'text-red-400')}>
                                  {current} / {required} <span aria-hidden="true">{met ? '✓' : '✗'}</span>
                                  <span className="sr-only">{met ? ' achieved' : ' not achieved'}</span>
                                </span>
                              </span>
                            );
                          })}
                        </div>
                      )}
                    </button>

                    {/* 4-CLOUD FOG-OF-WAR LAYER (2x2 Grid Centered on the Pin) */}
                    {(shouldShowFog || isAnimatingOut) && (
                      <div className="absolute inset-0 pointer-events-none z-10">
                        <FourCloudsFog isAnimatingOut={isAnimatingOut} />
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        ) : (
          /* =========================================================================
             STATE 2: AREA EXPEDITION VIEW (MICRO EXPEDITION VIEW)
             ========================================================================= */
          <div className="space-y-5 animate-in fade-in duration-300">
            {/* Top Bar with Return Button & Region Title */}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-gray-800 pb-4">
              <div className="flex items-center gap-3">
                <button
                  onClick={handleReturnToWorldMap}
                  className="px-3.5 py-2 rounded-xl bg-gray-800 hover:bg-gray-700 text-yellow-400 hover:text-yellow-300 font-black text-sm border border-yellow-500/30 transition-all shadow-md flex items-center gap-1.5 active:scale-95"
                >
                  <span className="text-lg">‹</span> World Map
                </button>
                <div>
                  <div className="flex items-center gap-2">
                    <h1 className="text-2xl sm:text-3xl font-black text-white">{selectedLocation.name}</h1>
                    <span className="text-xs font-bold uppercase tracking-wider bg-yellow-500/20 text-yellow-400 border border-yellow-500/40 px-2.5 py-0.5 rounded-full">
                      Region #{selectedLocation.order}
                    </span>
                  </div>
                  <p className="text-xs sm:text-sm text-gray-300 mt-0.5 line-clamp-1 sm:line-clamp-none">
                    {selectedLocation.description}
                  </p>
                </div>
              </div>

              {/* Quick Nav Links */}
              <div className="flex items-center gap-2 shrink-0">
                <Link href="/character" className={topActionClass}><GameIcon name="character" fallback="🦉" size="md" className="mr-1.5" />Character</Link>
                <Link href="/" className={topActionClass}><GameIcon name="home" fallback="🏠" size="md" className="mr-1.5" />Home</Link>
              </div>
            </div>

            {/* PROGRESSIVE HYBRID RENDER */}
            {selectedLocation.imageUrl ? (
              /* --- MODE A: AERIAL BACKGROUND MAP WITH SVG BEZIER CURVE & PINS --- */
              <div className="relative w-full aspect-[16/9] rounded-2xl overflow-hidden border-2 border-white/20 shadow-2xl bg-gray-950 select-none">
                {/* Aerial Artwork Background */}
                <img
                  src={selectedLocation.imageUrl}
                  alt={selectedLocation.name}
                  className="absolute inset-0 w-full h-full object-cover pointer-events-none"
                />

                {/* Dark Vignette Overlay for Pin Clarity */}
                <div className="absolute inset-0 bg-gradient-to-t from-black/70 via-transparent to-black/30 pointer-events-none" />

                {/* SVG Bezier Path Overlay (Single color, no black under-stroke) */}
                {bezierPath && (
                  <svg viewBox="0 0 100 100" preserveAspectRatio="none" className="absolute inset-0 w-full h-full pointer-events-none z-10 overflow-visible">
                    <path
                      d={bezierPath}
                      stroke={selectedLocation.pathColor || '#fbbf24'}
                      strokeWidth="3.5"
                      vectorEffect="non-scaling-stroke"
                      strokeDasharray="5 5"
                      fill="none"
                      className="animate-pulse"
                    />
                  </svg>
                )}

                {/* Sub-Area Pins on Aerial Map */}
                {panelSubAreas.map((sa) => {
                  const unlockStatus = getUnlockStatus(sa, character, unlockedSubAreas, accessGrants);
                  const isLocked = unlockStatus.locked;
                  const isSelected = selectedSubArea?.id === sa.id;
                  const defaultIcon = getNodeIcon(sa.nodeType, sa.order);
                  const icon = isLocked ? '🔒' : (sa.customEmoji?.trim() || defaultIcon);
                  const posX = sa.x ?? 50;
                  const posY = sa.y ?? 50;
                  const customColor = sa.pinColor?.trim();

                  return (
                    <button
                      key={sa.id}
                      onClick={() => handleSelectSubArea(sa)}
                      style={{
                        left: `${posX}%`,
                        top: `${posY}%`,
                        transform: 'translate(-50%, -50%)',
                      }}
                      className={`group absolute z-20 flex flex-col items-center justify-center transition-all duration-200 outline-none ${
                        isSelected ? 'scale-125 z-30' : 'hover:scale-110'
                      }`}
                    >
                      {/* Pin Circle */}
                      <div
                        style={{
                          backgroundColor: customColor && !isLocked && !isSelected ? customColor : undefined,
                          borderColor: customColor && !isLocked && !isSelected ? 'rgba(255,255,255,0.7)' : undefined,
                        }}
                        className={`w-9 h-9 sm:w-12 sm:h-12 rounded-full flex items-center justify-center text-sm sm:text-base font-black shadow-2xl transition-all border-2 ${
                          isLocked
                            ? 'bg-gray-900/90 text-gray-400 border-gray-600 ring-2 ring-black/60 opacity-80'
                            : isSelected
                            ? 'bg-yellow-400 text-gray-950 border-white ring-4 ring-yellow-400/80 shadow-[0_0_20px_rgba(250,204,21,0.8)]'
                            : customColor
                            ? 'text-white shadow-[0_0_15px_rgba(0,0,0,0.6)] ring-2 ring-white/30'
                            : sa.nodeType === 'boss'
                            ? 'bg-red-700 text-white border-red-300 ring-2 ring-red-500/70 shadow-[0_0_15px_rgba(220,38,38,0.6)]'
                            : sa.nodeType === 'puzzle'
                            ? 'bg-purple-700 text-white border-purple-300 ring-2 ring-purple-500/70 shadow-[0_0_15px_rgba(168,85,247,0.6)]'
                            : sa.nodeType === 'lore'
                            ? 'bg-emerald-700 text-white border-emerald-300 ring-2 ring-emerald-500/70 shadow-[0_0_15px_rgba(16,185,129,0.6)]'
                            : 'bg-amber-600 text-white border-amber-200 ring-2 ring-amber-400/80 shadow-[0_0_15px_rgba(245,158,11,0.5)]'
                        }`}
                      >
                        {icon}
                      </div>

                      {/* Sub-Area Name Pill */}
                      <div className={`mt-1.5 px-2 py-0.5 rounded-md text-[10px] sm:text-xs font-bold whitespace-nowrap shadow-lg border transition-all text-center ${
                        isSelected
                          ? 'bg-yellow-400 text-gray-950 border-white'
                          : 'bg-black/80 text-white border-white/20 group-hover:border-yellow-400'
                      }`}>
                        {sa.name}
                      </div>
                    </button>
                  );
                })}

                {/* Empty State if no sub-areas */}
                {panelSubAreas.length === 0 && !panelLoading && (
                  <div className="absolute inset-0 flex flex-col items-center justify-center text-gray-400">
                    <span className="text-3xl mb-1">🌲</span>
                    <p className="font-bold text-sm">No sub-areas registered for this region yet.</p>
                  </div>
                )}

                {/* =========================================================================
                    OPTION B: IN-MAP FROSTED EXPEDITION DOSSIER DRAWER
                    (Slides up seamlessly inside the bottom of the 16:9 aerial container)
                    ========================================================================= */}
                {selectedSubArea && (
                  <div className="absolute bottom-0 inset-x-0 z-40 max-h-[58%] sm:max-h-[50%] overflow-y-auto custom-scrollbar bg-gray-950/92 backdrop-blur-md border-t-2 border-yellow-500/70 shadow-[0_-12px_32px_rgba(0,0,0,0.9)] p-4 sm:p-5 text-white animate-in slide-in-from-bottom duration-300 flex flex-col gap-3">
                    {/* Header Row: Title, Type Badge, Threat Stars, Close Button */}
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-xl sm:text-2xl">{getNodeIcon(selectedSubArea.nodeType, selectedSubArea.order)}</span>
                          <h2 className="text-lg sm:text-xl font-black text-white truncate">
                            {selectedSubArea.name}
                          </h2>
                          <span className="text-[10px] sm:text-xs font-black uppercase tracking-wider bg-yellow-400/20 text-yellow-300 border border-yellow-400/40 px-2 py-0.5 rounded-full">
                            {selectedSubArea.nodeType || 'encounter'}
                          </span>
                        </div>
                        <div className="text-xs text-yellow-400 font-mono mt-1 flex items-center gap-1.5">
                          <span className="text-gray-400">Threat Rating:</span>
                          <span className="tracking-widest font-bold">{getThreatStars(selectedSubArea)}</span>
                        </div>
                      </div>

                      {/* Close Button */}
                      <button
                        onClick={handleCloseSubArea}
                        className="w-8 h-8 rounded-full bg-gray-800 hover:bg-gray-700 text-gray-300 hover:text-white flex items-center justify-center font-bold text-sm transition-all border border-white/10 shrink-0"
                        title="Close Dossier"
                      >
                        ✕
                      </button>
                    </div>

                    <p className="text-xs sm:text-sm text-gray-300 leading-relaxed line-clamp-2 sm:line-clamp-none">
                      {selectedSubArea.description}
                    </p>

                    <hr className="border-gray-800" />

                    {/* Check Unlock Status */}
                    {(() => {
                      const unlockStatus = getUnlockStatus(selectedSubArea, character, unlockedSubAreas, accessGrants);
                      const isLocked = unlockStatus.locked;

                      if (isLocked) {
                        return (
                          <div className="p-3 sm:p-4 rounded-xl bg-red-950/40 border border-red-800/60 text-red-200 space-y-2">
                            <div className="flex items-center gap-2 font-black text-xs sm:text-sm">
                              <GameIcon name="lock" fallback="🔒" size="xs" /> Node Access Locked
                            </div>
                            {unlockStatus.reason === 'story' ? (
                              <p className="text-xs text-gray-300">
                                This sub-area is sealed by ancient wards. Continue your campaign journey and conquer earlier encounters to reveal this path.
                              </p>
                            ) : (
                              <div className="text-xs space-y-1">
                                <div className="text-gray-400">Required Skill Levels:</div>
                                <div className="flex flex-wrap gap-2 pt-1">
                                  {unlockStatus.missing.map(({ skill, required }) => (
                                    <span key={skill} className="px-2 py-0.5 rounded bg-black/50 border border-red-500/40 text-red-300 font-bold">
                                      {formatSkillName(skill)}: {character.skills?.[skill] ?? 0} / {required}
                                    </span>
                                  ))}
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      }

                      return (
                        <div className="space-y-2.5">
                          <h3 className="text-xs font-black uppercase tracking-wider text-gray-400">
                            Available Encounters & Foes
                          </h3>

                          {panelLoading ? (
                            <div className="py-4 text-center text-gray-400 italic text-xs">Scouting sub-area...</div>
                          ) : panelEncounters.length === 0 ? (
                            <div className="py-4 text-center text-gray-500 italic text-xs">No foes spotted in this sector.</div>
                          ) : (
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                              {panelEncounters.map((enc) => {
                                if (!enc.id) return null;
                                const winCount = character.encounterWins?.[enc.id] || 0;
                                const skillRewards = enc.winRewardSkills
                                  ? Object.entries(enc.winRewardSkills).filter(([, val]) => (val as number) > 0)
                                  : [];
                                const waveConfigs = getEncounterWaveConfigs(enc);
                                const primaryFoe = waveConfigs[0] ? foesById[waveConfigs[0].foeId] : undefined;
                                const resolved = resolveEncounterDisplay(enc, primaryFoe);
                                const hasCustomEmoji = Boolean(enc.emoji?.trim() || primaryFoe?.emoji?.trim());

                                return (
                                  <div
                                    key={enc.id}
                                    className="p-2.5 sm:p-3 rounded-xl bg-gray-900/90 border border-white/10 flex items-center justify-between gap-2.5 hover:border-yellow-400/50 transition-all shadow-md"
                                  >
                                    <div className="flex items-center gap-2.5 min-w-0">
                                      <EncounterThumb
                                        imageUrl={resolved.imageUrl}
                                        emoji={resolved.emoji}
                                        hasCustomEmoji={hasCustomEmoji}
                                        isShop={enc.encounterType === 'shop'}
                                        title={resolved.title}
                                      />
                                      <div className="min-w-0">
                                        <div className="flex items-center gap-1.5">
                                          <h4 className="font-bold text-white text-xs sm:text-sm truncate">{resolved.title}</h4>
                                          {waveConfigs.length > 1 && (
                                            <span className="text-[10px] font-mono tabular-nums text-amber-300 shrink-0">
                                              · {waveConfigs.length} waves
                                            </span>
                                          )}
                                          {winCount > 0 && (
                                            <span className="text-[9px] font-bold text-green-400 bg-green-950/80 px-1.5 py-0.2 rounded border border-green-800 shrink-0 inline-flex items-center gap-1">
                                              <GameIcon name="victory" fallback="🏆" size="xs" /> {winCount}
                                            </span>
                                          )}
                                        </div>

                                        {/* Rewards Badges or Store Tag */}
                                        {enc.encounterType === 'shop' ? (
                                          <div className="flex flex-wrap gap-1 mt-1 text-[9px] sm:text-[10px]">
                                            <span className="px-1.5 py-0.5 rounded bg-emerald-950/70 border border-emerald-500/40 text-emerald-300 font-bold flex items-center gap-1">
                                              <GameIcon name="shop" fallback="🏪" size="xs" /> Merchant Shop ({enc.shopItemIds?.length ?? 'All'} items)
                                            </span>
                                          </div>
                                        ) : winCount > 0 ? (
                                          <div className="flex flex-wrap gap-1 mt-1 text-[9px] sm:text-[10px]">
                                            {enc.winRewardXp ? (
                                              <span className="px-1.5 py-0.5 rounded bg-purple-950/60 border border-purple-500/30 text-purple-300 font-bold flex items-center gap-1">
                                                <GameIcon name="xp" fallback="⭐" size="xs" /> +{enc.winRewardXp} XP
                                              </span>
                                            ) : null}
                                            {enc.winRewardGold ? (
                                              <span className="px-1.5 py-0.5 rounded bg-yellow-950/60 border border-yellow-500/30 text-yellow-300 font-bold flex items-center gap-1">
                                                <GameIcon name="gold" fallback="🪙" size="xs" /> +{enc.winRewardGold} G
                                              </span>
                                            ) : null}
                                            {skillRewards.map(([skill, val]) => (
                                              <span key={skill} className="px-1.5 py-0.5 rounded bg-blue-950/60 border border-blue-500/30 text-blue-300 font-bold">
                                                +{val as number} {formatSkillName(skill)}
                                              </span>
                                            ))}
                                          </div>
                                        ) : null}
                                      </div>
                                    </div>

                                    {/* ACTION CTA BUTTON */}
                                    {enc.encounterType === 'shop' ? (
                                      <Link
                                        href={`/shop?encounterId=${enc.id}&locationId=${selectedLocation.id}`}
                                        className="px-3.5 py-2 bg-emerald-500 hover:bg-emerald-400 text-gray-950 font-black text-xs uppercase tracking-wider rounded-lg shadow-md transition-all active:scale-95 shrink-0 flex items-center gap-1.5"
                                      >
                                        <GameIcon name="shop" fallback="🏪" size="sm" />
                                        <span>VISIT STORE</span>
                                      </Link>
                                    ) : (
                                      <Link
                                        href={`/play?id=${enc.id}&locationId=${selectedLocation.id}&subAreaId=${selectedSubArea.id}`}
                                        className="px-4 py-2 bg-yellow-400 hover:bg-yellow-300 text-gray-950 font-black text-xs uppercase tracking-wider rounded-lg shadow-md transition-all active:scale-95 shrink-0 flex items-center gap-1.5"
                                      >
                                        <GameIcon name="fight" fallback="⚔️" size="sm" />
                                        <span>FIGHT</span>
                                      </Link>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      );
                    })()}
                  </div>
                )}
              </div>
            ) : (
              /* --- MODE B: FALLBACK HORIZONTAL ILLUSTRATED CARDS --- */
              <div className="space-y-4">
                <h2 className="text-lg font-bold text-gray-300 mb-2">Expedition Sub-Areas</h2>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {panelSubAreas.map((sa) => {
                    const unlockStatus = getUnlockStatus(sa, character, unlockedSubAreas, accessGrants);
                    const isLocked = unlockStatus.locked;
                    const isSelected = selectedSubArea?.id === sa.id;

                    return (
                      <button
                        key={sa.id}
                        onClick={() => handleSelectSubArea(sa)}
                        className={`text-left p-4 rounded-2xl border-2 transition-all flex items-start gap-4 ${
                          isSelected
                            ? 'bg-gray-800 border-yellow-400 shadow-[0_0_15px_rgba(250,204,21,0.25)]'
                            : 'bg-gray-900 border-gray-700 hover:border-gray-500 hover:bg-gray-850'
                        }`}
                      >
                        {/* Thumbnail / Icon */}
                        <div className="w-16 h-16 rounded-xl bg-gray-800 border border-white/10 shrink-0 flex items-center justify-center overflow-hidden">
                          {sa.imageUrl ? (
                            <img src={sa.imageUrl} alt={sa.name} className="w-full h-full object-cover" />
                          ) : (
                            <span className="text-3xl">{getNodeIcon(sa.nodeType, sa.order)}</span>
                          )}
                        </div>

                        {/* Content */}
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-xs font-mono font-bold text-yellow-400">#{sa.order}</span>
                            <h3 className="font-black text-white text-base truncate">{sa.name}</h3>
                            <span className="text-[10px] font-bold uppercase tracking-wider bg-gray-800 text-gray-300 px-2 py-0.5 rounded-full border border-gray-600">
                              {sa.nodeType || 'encounter'}
                            </span>
                          </div>
                          
                          <div className="text-xs text-yellow-500 font-mono mt-0.5">
                            Threat: {getThreatStars(sa)}
                          </div>

                          <p className="text-xs text-gray-400 mt-1 line-clamp-2">{sa.description}</p>

                          {isLocked && (
                            <div className="mt-2 text-xs text-red-400 font-semibold flex items-center gap-1">
                              <GameIcon name="lock" fallback="🔒" size="xs" />
                              {unlockStatus.reason === 'story' ? 'Requires Story Progression' : 'Skill Requirements Unmet'}
                            </div>
                          )}
                        </div>
                      </button>
                    );
                  })}
                </div>

                {/* Fallback Mode Dossier */}
                {selectedSubArea && (
                  <div className="mt-4 bg-gray-900 border-2 border-yellow-500/50 rounded-2xl p-5 shadow-2xl relative animate-in slide-in-from-bottom duration-200">
                    <button
                      onClick={handleCloseSubArea}
                      className="absolute top-4 right-4 w-8 h-8 rounded-full bg-gray-800 hover:bg-gray-700 text-gray-400 hover:text-white flex items-center justify-center font-bold text-sm"
                    >
                      ✕
                    </button>
                    <div className="flex items-center gap-2">
                      <span className="text-xl">{getNodeIcon(selectedSubArea.nodeType, selectedSubArea.order)}</span>
                      <h3 className="text-xl font-black text-white">{selectedSubArea.name}</h3>
                    </div>
                    <p className="text-xs text-gray-400 mt-1">{selectedSubArea.description}</p>
                    {(() => {
                      const fallbackUnlockStatus = getUnlockStatus(selectedSubArea, character, unlockedSubAreas, accessGrants);
                      if (fallbackUnlockStatus.locked) {
                        return (
                          <div className="mt-4 p-3 rounded-xl bg-red-950/40 border border-red-800/60 text-red-200 text-xs font-semibold flex items-center gap-2">
                            <GameIcon name="lock" fallback="🔒" size="xs" />
                            <span>
                              {fallbackUnlockStatus.reason === 'story'
                                ? 'Requires Story Progression'
                                : 'Skill Requirements Unmet'}
                            </span>
                          </div>
                        );
                      }
                      return (
                        <div className="mt-4 grid grid-cols-1 sm:grid-cols-2 gap-3">
                          {panelEncounters.map((enc) => {
                            const primaryFoeId = getPrimaryFoeId(enc);
                            const primaryFoe = primaryFoeId ? foesById[primaryFoeId] : undefined;
                            const resolved = resolveEncounterDisplay(enc, primaryFoe);
                            const hasCustomEmoji = Boolean(enc.emoji?.trim() || primaryFoe?.emoji?.trim());
                            return (
                            <div key={enc.id} className="p-3 rounded-xl bg-gray-800 border border-white/10 flex items-center justify-between">
                              <div className="flex items-center gap-2.5 min-w-0">
                                <EncounterThumb
                                  imageUrl={resolved.imageUrl}
                                  emoji={resolved.emoji}
                                  hasCustomEmoji={hasCustomEmoji}
                                  isShop={enc.encounterType === 'shop'}
                                  title={resolved.title}
                                />
                                <span className="text-sm font-bold text-white truncate">{resolved.title}</span>
                              </div>
                              {enc.encounterType === 'shop' ? (
                                <Link href={`/shop?encounterId=${enc.id}&locationId=${selectedLocation.id}`} className="px-3.5 py-2 bg-emerald-500 hover:bg-emerald-400 text-gray-950 font-bold text-xs rounded-lg flex items-center gap-1.5 transition-colors">
                                  <GameIcon name="shop" fallback="🏪" size="xs" /> VISIT STORE
                                </Link>
                              ) : (
                                <Link href={`/play?id=${enc.id}&locationId=${selectedLocation.id}&subAreaId=${selectedSubArea.id}`} className="px-4 py-2 bg-yellow-400 hover:bg-yellow-300 text-gray-950 font-bold text-xs rounded-lg flex items-center gap-1.5 transition-colors">
                                  <GameIcon name="fight" fallback="⚔️" size="xs" /> FIGHT
                                </Link>
                              )}
                            </div>
                            );
                          })}
                        </div>
                      );
                    })()}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </main>
  );
}

export default function MapPage() {
  return (
    <Suspense fallback={
      <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-gray-900">
        <div className="animate-pulse flex flex-col items-center gap-2">
          <GameIcon name="map" fallback="🗺️" size="2xl" />
          <span className="text-gray-600 dark:text-gray-300 font-bold tracking-widest">LOADING MAP...</span>
        </div>
      </div>
    }>
      <MapContent />
    </Suspense>
  );
}
