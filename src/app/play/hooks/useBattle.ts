
import { useEffect, useState, useMemo, useCallback, useRef } from 'react';
import { shuffleAnswerOrder } from '@/lib/answerOrder';
import { User } from 'firebase/auth';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  Character,
  EncounterDoc,
  FoeDoc,
  QuestionDoc,
  GameItem,
  InventoryItem,
  LastResolvedBattleMarker,
  StoryEvent,
} from '@/types/game';
import { callApi, getDoc, getDocServer, updateCharacterIfRunMatches, db } from '@/lib/firebase';
import { isStaleRunError, LOAD_TIMEOUTS, normalizeRunId, runIdsMatch } from '@/lib/characterRun';
import {
  arrayUnion,
  collection,
  deleteField,
  getDocs as getFirebaseDocs,
  query,
  where,
  orderBy,
  increment,
  serverTimestamp,
} from 'firebase/firestore';
import type { GrantedLootDisplayItem } from '@/lib/encounterLoot';
import {
  applyAuthoritativeStoryPatchToCharacter,
  buildStoryCompletionTransaction,
  type ClaimedPendingStoryRewardsSummary,
} from '@/lib/storyRewards';
import {
  getLevelsGainedList,
  type QueuedStoryEntry,
} from '@/lib/storyQueue';
import {
  applyPostBattleContinueWithoutFailedQueries,
  applyPostBattleFetchResult,
  applyPostBattleStoryAdvance,
  buildChainedLevelUpQueries,
  createInitialPostBattleStorySnapshot,
  fetchPostBattleStoryEntries,
  getNextPostBattleOrderBase,
  isPostBattleNavigationDisabled,
  resolvePostBattleNavigationRequest,
  type FetchPostBattleStoriesParams,
  type PostBattleStoryQuery,
  type PostBattleStorySnapshot,
} from '@/lib/postBattleStories';
import { isSameStoryOrigin, type StoryOrigin } from '@/lib/progression';
import {
  BATTLE_ESCAPE_CONFIRMED_MSG,
  BATTLE_LOCK_RENEW_INTERVAL_MS,
  BATTLE_LOCK_VERIFY_ERROR_MSG,
  BATTLE_LOSS_CONFIRMED_GENERIC_MSG,
  buildAcquireBattleLockTransaction,
  buildBattleResolutionTransaction,
  buildReleaseBattleLockTransaction,
  buildRenewBattleLockTransaction,
  evaluateBattleStatusSnapshot,
  extractGmGiftInstanceIds,
  generateBattleId,
  isBattleIdentityCurrent,
  type AcquireBattleLockOutcome,
  type BattleResolutionTxResult,
  type ImmutableBattleIdentity,
  type RenewBattleLockOutcome,
} from '@/lib/battleLock';
import { useAudio } from '@/context/AudioContext';
import { getEncounterWaveConfigs } from '@/lib/encounterDisplay';
import {
  applyCombatDurabilityWear,
  calculateDamageFromStats,
  calculateEffectiveBattleStats,
  calculateEffectiveQuestionTime,
  calculateEquipmentTimeModifiers,
  calculatePotionHealAmount,
  calculateQuestionX,
  clampHpToEffectiveMax,
  getFactorPercentBonus,
  itemHasCombatBuffs,
} from '@/lib/gameStats';
import {
  applyWinToCharacterState,
  BattleResolutionGuard,
  BattleTerminalOutcome,
  createBattleResolutionGuard,
  ESCAPE_SAVE_ERROR_MSG,
  EscapeConfirmContext,
  LossPersistencePayload,
  matchesEscapeConfirmContext,
  PendingTerminalResolution,
  retryPendingResolution,
  runTerminalEscapeResolution,
  runTerminalLossResolution,
  runTerminalWinResolution,
  syncCharacterAfterCommittedWrite,
  WinPersistencePayload,
} from '@/lib/battleResolution';
import {
  ActiveQuestionTimerState,
  applyTimeConsumableToActiveQuestion,
  createQuestionTimerState,
  pauseQuestionTimer,
  resolveClockSpeedMultiplier,
  resolvePhase2SpeedPercent,
  resolveQuestionAction,
  resumeQuestionTimer,
  syncQuestionTimer,
  validateActiveQuestionForConsumable,
} from '@/lib/combatTimer';

export interface ResolvedBattleWave {
  foe: FoeDoc;
  questionTags: string[];
}

export interface CombatEffect {
  target: 'foe' | 'player';
  amount: number;
  id: number;
  isCorrect: boolean;
}

export interface EarnedPkmReward {
  code: string;
  activityId: string;
  activityName: string;
}

export interface CombatBuffs {
  a: number;
  b: number;
  c: number;
  d: number;
  xBonus: number;
  kBonus: number;
  timeFlat: number;
  timeMult: number;
  maxHpFlat: number;
  maxHpMult: number;
}

export const initialCombatBuffs: CombatBuffs = {
  a: 0,
  b: 0,
  c: 0,
  d: 0,
  xBonus: 0,
  kBonus: 0,
  timeFlat: 0,
  timeMult: 0,
  maxHpFlat: 0,
  maxHpMult: 0,
};

interface UseBattleProps {
  user: User | null;
  character: Character | null;
  encounters: EncounterDoc[];
  gameItems: Record<string, GameItem>;
  foes: Record<string, FoeDoc>;
  setCharacter: React.Dispatch<React.SetStateAction<Character | null>>;
}

export function useBattle({ user, character, encounters, gameItems, foes, setCharacter }: UseBattleProps) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const audio = useAudio();
  const playSfx = useCallback((s: string) => audio?.playSfx(s), [audio]);

  const [mode, setMode] = useState<'lobby' | 'intro' | 'battle' | 'win' | 'lose' | 'save_error' | 'sync_error' | 'stale_run' | 'ownership_lost' | 'checking_result'>('lobby');
  const [currentEncounter, setCurrentEncounter] = useState<EncounterDoc | null>(null);
  const [waves, setWaves] = useState<ResolvedBattleWave[]>([]);
  const [currentWaveIndex, setCurrentWaveIndex] = useState(0);
  const [foe, setFoe] = useState<FoeDoc | null>(null);
  // Full pool of questions matching the encounter & wave tags (fetched once at battle start).
  // Its length is used as the total "turn budget" for the encounter.
  const [questions, setQuestions] = useState<QuestionDoc[]>([]);
  // Question currently displayed to the player.
  const [answerOrder, setAnswerOrder] = useState<number[]>([]);
  const [currentQuestion, setCurrentQuestion] = useState<QuestionDoc | null>(null);
  // Pending chained sub-questions (same groupId) waiting to be asked in order.
  const [questionQueue, setQuestionQueue] = useState<QuestionDoc[]>([]);
  // IDs of questions already shown this battle (across all waves) so they don't repeat.
  const [usedQuestionIds, setUsedQuestionIds] = useState<string[]>([]);
  const usedQuestionIdsRef = useRef<string[]>([]);
  // Turn counter (not an array index anymore since questions are drawn dynamically).
  const [currentQIndex, setCurrentQIndex] = useState(0);
  const [showSubquestionMenu, setShowSubquestionMenu] = useState(false);
  const [playerHp, setPlayerHp] = useState(100);
  const [foeHp, setFoeHp] = useState(50);
  const [msg, setMsg] = useState('');
  const [isBattleOver, setIsBattleOver] = useState(false);

  const [timeLeft, setTimeLeft] = useState(30);
  const [totalTime, setTotalTime] = useState(30);
  const [currentQuestionKey, setCurrentQuestionKey] = useState(0);
  const questionKeySeqRef = useRef(0);
  const timerStateRef = useRef<ActiveQuestionTimerState>(createQuestionTimerState(0, 30, 1));
  const specialFightTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const escapeRedirectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const resolutionGuardRef = useRef<BattleResolutionGuard>(createBattleResolutionGuard());
  const escapeConfirmRef = useRef<EscapeConfirmContext | null>(null);
  const escapeConfirmSeqRef = useRef(0);
  const pendingResolutionRef = useRef<PendingTerminalResolution | null>(null);
  const postWriteSyncInFlightRef = useRef(false);
  const activeBattleIdentityRef = useRef<ImmutableBattleIdentity | null>(null);
  const [activeBattleIdentity, setActiveBattleIdentity] = useState<ImmutableBattleIdentity | null>(null);
  const battleGenerationRef = useRef(0);
  const terminalResolutionInFlightRef = useRef(false);
  const uncertainBattleRef = useRef<{
    identity: ImmutableBattleIdentity;
    kind: BattleTerminalOutcome;
    winPayload?: WinPersistencePayload;
    lossReason?: string;
    escapeSessionId?: number;
    timerStateSnapshot?: ActiveQuestionTimerState;
  } | null>(null);
  const battleStartInFlightRef = useRef(false);
  const lockRenewTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const lockRenewInFlightRef = useRef(false);
  const pendingTimeoutPrefixRef = useRef<string | null>(null);
  const consumedPotionIdsRef = useRef<Set<string>>(new Set());
  const battleInventoryRef = useRef<InventoryItem[]>([]);
  const handleAnswerRef = useRef<
    (
      choiceIndex: number,
      expectedInstanceId?: number,
      options?: { playerHpOverride?: number; prefixMessage?: string }
    ) => void
  >(() => {});

  const questionMatchesTags = useCallback((q: QuestionDoc, tags: string[]) => {
    if (!tags || tags.length === 0) return true;
    return Array.isArray(q.tags) && q.tags.some((t) => tags.includes(t));
  }, []);

  const fetchGroupQuestions = useCallback(async (groupId: string, excludeId?: string) => {
    const groupQuery = query(
      collection(db, 'questions'),
      where('groupId', '==', groupId),
      orderBy('order', 'asc')
    );
    const snap = await getFirebaseDocs(groupQuery);
    return snap.docs
      .map((d) => ({ ...d.data(), id: d.id } as QuestionDoc))
      .filter((q) => q.id !== excludeId);
  }, []);
  const [isPaused, setIsPaused] = useState(false);
  const [isEscaping, setIsEscaping] = useState(false);
  const [isQuestionResolved, setIsQuestionResolved] = useState(false);
  const [isResolvingBattle, setIsResolvingBattle] = useState(false);
  const [resolvingOutcome, setResolvingOutcome] = useState<BattleTerminalOutcome | null>(null);
  const [pendingSaveOutcome, setPendingSaveOutcome] = useState<'win' | 'loss' | null>(null);
  const [isRetryingSave, setIsRetryingSave] = useState(false);
  const [saveRetryFailed, setSaveRetryFailed] = useState(false);
  const [postWriteSyncOutcome, setPostWriteSyncOutcome] = useState<'win' | 'loss' | 'escape' | null>(null);
  const [isSyncingCharacter, setIsSyncingCharacter] = useState(false);
  const [syncCharacterFailed, setSyncCharacterFailed] = useState(false);
  const [postWriteLossReason, setPostWriteLossReason] = useState('');
  const [postWriteEscapeSessionId, setPostWriteEscapeSessionId] = useState<number | null>(null);
  const [postWriteExpectedRunId, setPostWriteExpectedRunId] = useState<string | null>(null);
  const [selectedChoice, setSelectedChoice] = useState<number | null>(null);
  const [levelUpData, setLevelUpData] = useState<{
    oldLvl: number;
    newLvl: number;
    hpGain: number;
    pointsGain: number;
  } | null>(null);
  const [lootDrops, setLootDrops] = useState<string[]>([]);
  const [lootItems, setLootItems] = useState<GrantedLootDisplayItem[]>([]);
  const [claimedManualStoryRewards, setClaimedManualStoryRewards] =
    useState<ClaimedPendingStoryRewardsSummary | null>(null);
  const [skillGains, setSkillGains] = useState<{[key: string]: number} | null>(null);
  const [xpReward, setXpReward] = useState(0);
  const [goldReward, setGoldReward] = useState(0);
  const [earnedPkmReward, setEarnedPkmReward] = useState<EarnedPkmReward | null>(null);
  const [levelUpPkmRewards, setLevelUpPkmRewards] = useState<EarnedPkmReward[]>([]);
  const [fightAgainBlocked, setFightAgainBlocked] = useState(false);
  const [victoryWithoutDetails, setVictoryWithoutDetails] = useState(false);
  const [isCheckingBattleResult, setIsCheckingBattleResult] = useState(false);
  const [battleResultCheckFailed, setBattleResultCheckFailed] = useState(false);
  const [postBattleStory, setPostBattleStory] = useState<PostBattleStorySnapshot>(() =>
    createInitialPostBattleStorySnapshot()
  );
  const postBattleStoryRef = useRef(postBattleStory);
  postBattleStoryRef.current = postBattleStory;
  const triggeredOutcomeBattleIdsRef = useRef<Set<string>>(new Set());
  const postBattleFetchGenRef = useRef(0);
  const recoveredOutcomeRef = useRef<FetchPostBattleStoriesParams | null>(null);
  const handleStartEncounterRef = useRef<(encounter: EncounterDoc) => void>(() => {});

  const updatePostBattleStory = useCallback((next: PostBattleStorySnapshot) => {
    postBattleStoryRef.current = next;
    setPostBattleStory(next);
  }, []);

  // Cancel any in-flight or queued post-battle stories immediately if user or runId changes.
  useEffect(() => {
    const activeOrigin = postBattleStoryRef.current.origin;
    if (!activeOrigin) return;
    const liveUid = user?.uid ?? null;
    const liveRunId = normalizeRunId(character?.runId);
    if (!liveUid || activeOrigin.uid !== liveUid || activeOrigin.runId !== liveRunId) {
      postBattleFetchGenRef.current += 1;
      recoveredOutcomeRef.current = null;
      updatePostBattleStory(createInitialPostBattleStorySnapshot());
    }
  }, [user?.uid, character?.runId, updatePostBattleStory]);

  const [isLoading, setIsLoading] = useState(false); // Battle-specific loading
  const [showInventory, setShowInventory] = useState(false);
  const [showEscapeConfirm, setShowEscapeConfirm] = useState(false);
  const [activeEscapeConfirm, setActiveEscapeConfirm] = useState<EscapeConfirmContext | null>(null);
  // Instance IDs of potions consumed during the current battle; not persisted until the battle ends.
  const [consumedPotionInstanceIds, setConsumedPotionInstanceIds] = useState<string[]>([]);
  // Local battle inventory that tracks durability degradation in real time
  const [battleInventory, setBattleInventory] = useState<InventoryItem[]>([]);
  // Floating combat text and sprite damage animation state
  const [combatEffect, setCombatEffect] = useState<CombatEffect | null>(null);

  // Special Fight & Phase 2 state
  const [specialFightActive, setSpecialFightActive] = useState(false);
  const [specialFightTriggered, setSpecialFightTriggered] = useState(false);
  const [activeSpecialFightId, setActiveSpecialFightId] = useState<string | null>(null);
  const [isPhase2, setIsPhase2] = useState(false);

  // Temporary cumulative potion combat buffs active for the current battle
  const [combatBuffs, setCombatBuffs] = useState<CombatBuffs>(initialCombatBuffs);

  useEffect(() => {
    battleInventoryRef.current = battleInventory;
  }, [battleInventory]);

  // Only sync battleInventory from persisted character outside active battle so mid-battle wear is never overwritten.
  useEffect(() => {
    if (character?.inventory && (mode === 'lobby' || mode === 'win' || mode === 'lose')) {
      battleInventoryRef.current = character.inventory;
      setBattleInventory(character.inventory);
    }
  }, [character?.inventory, mode]);

  // Cleanup any pending timers on unmount.
  useEffect(() => {
    return () => {
      if (specialFightTimeoutRef.current) {
        clearTimeout(specialFightTimeoutRef.current);
        specialFightTimeoutRef.current = null;
      }
      if (escapeRedirectTimerRef.current) {
        clearTimeout(escapeRedirectTimerRef.current);
        escapeRedirectTimerRef.current = null;
      }
      if (lockRenewTimerRef.current) {
        clearInterval(lockRenewTimerRef.current);
        lockRenewTimerRef.current = null;
      }
    };
  }, []);

  const stopLockRenewal = useCallback(() => {
    if (lockRenewTimerRef.current) {
      clearInterval(lockRenewTimerRef.current);
      lockRenewTimerRef.current = null;
    }
  }, []);

  const clearBattleOwnership = useCallback(
    (expectedBattleId?: string) => {
      if (
        expectedBattleId !== undefined &&
        activeBattleIdentityRef.current !== null &&
        activeBattleIdentityRef.current.battleId !== expectedBattleId
      ) {
        return;
      }
      stopLockRenewal();
      activeBattleIdentityRef.current = null;
      setActiveBattleIdentity(null);
    },
    [stopLockRenewal]
  );

  const unownedPersistForbidden = useCallback(async () => {
    throw new Error('Battle ownership is required to persist battle resolution.');
  }, []);

  const clearPendingSpecialFightTimer = useCallback(() => {
    if (specialFightTimeoutRef.current) {
      clearTimeout(specialFightTimeoutRef.current);
      specialFightTimeoutRef.current = null;
    }
    if (escapeRedirectTimerRef.current) {
      clearTimeout(escapeRedirectTimerRef.current);
      escapeRedirectTimerRef.current = null;
    }
  }, []);

  const resetBattleConsumedState = useCallback(() => {
    consumedPotionIdsRef.current = new Set();
    setConsumedPotionInstanceIds([]);
    setCombatBuffs(initialCombatBuffs);
  }, []);

  const beginQuestion = useCallback(
    (
      question: QuestionDoc,
      options?: {
        encounter?: EncounterDoc | null;
        inventory?: InventoryItem[];
        equipment?: Character['equipment'];
        isPhase2?: boolean;
      }
    ) => {
      const enc = options?.encounter !== undefined ? options.encounter : currentEncounter;
      const invToUse =
        options?.inventory && options.inventory.length > 0
          ? options.inventory
          : battleInventoryRef.current.length > 0
          ? battleInventoryRef.current
          : character?.inventory || [];
      const equipToUse =
        options?.equipment !== undefined ? options.equipment : character?.equipment;
      const phase2Active = options?.isPhase2 !== undefined ? options.isPhase2 : isPhase2;

      const timeMods = calculateEquipmentTimeModifiers(equipToUse, invToUse, gameItems);
      const effectiveTime = calculateEffectiveQuestionTime(
        question.timeLimit,
        enc?.timeMultiplier,
        timeMods
      );
      const speedMultiplier = resolveClockSpeedMultiplier(
        phase2Active,
        enc?.phase2TimeSpeedPercent
      );

      questionKeySeqRef.current += 1;
      const nextKey = questionKeySeqRef.current;
      timerStateRef.current = createQuestionTimerState(nextKey, effectiveTime, speedMultiplier);

      escapeConfirmRef.current = null;
      setActiveEscapeConfirm(null);
      pendingTimeoutPrefixRef.current = null;
      setShowEscapeConfirm(false);
      setIsQuestionResolved(false);
      setCurrentQuestion(question);
      setAnswerOrder(shuffleAnswerOrder(question));
      setTotalTime(effectiveTime);
      setTimeLeft(effectiveTime);
      setCurrentQuestionKey(nextKey);
    },
    [currentEncounter, character?.equipment, character?.inventory, gameItems, isPhase2]
  );

  const battleStats = useMemo(() => {
    const inventoryToUse = battleInventory.length > 0 ? battleInventory : character?.inventory || [];
    return calculateEffectiveBattleStats(character, inventoryToUse, gameItems, {
      a: combatBuffs.a,
      b: combatBuffs.b,
      c: combatBuffs.c,
      d: combatBuffs.d,
      xBonus: combatBuffs.xBonus,
      kBonus: combatBuffs.kBonus,
      maxHpFlat: combatBuffs.maxHpFlat,
      maxHpPctBonus: combatBuffs.maxHpMult,
    });
  }, [character, gameItems, battleInventory, combatBuffs]);

  // Inventory as it should appear during the current battle: potions already used
  // in this fight are hidden, without touching the persisted character/Firestore.
  const availableInventory = useMemo(() => {
    if (!character) return [];
    const sourceInventory = battleInventory.length > 0 ? battleInventory : character.inventory;
    return sourceInventory.filter(
      (i) => !consumedPotionInstanceIds.includes(i.instanceId)
    );
  }, [character, battleInventory, consumedPotionInstanceIds]);

  const calculatePlayerDamage = useCallback(
    (questionTimeMinutes: number) => {
      const { a, b, c, d, k, xBonus } = battleStats;
      const baseX = Math.max(1, Number.isFinite(questionTimeMinutes) ? questionTimeMinutes : 1);
      const x = baseX + xBonus;
      return calculateDamageFromStats({ a, b, c, d, k, x });
    },
    [battleStats]
  );
  const clearEscapeConfirm = useCallback(() => {
    escapeConfirmRef.current = null;
    setActiveEscapeConfirm(null);
    setShowEscapeConfirm(false);
  }, []);

  const cancelEscapeConfirm = useCallback(
    (confirmContext?: EscapeConfirmContext | null) => {
      if (
        confirmContext !== undefined &&
        !matchesEscapeConfirmContext(escapeConfirmRef.current, confirmContext)
      ) {
        return;
      }
      clearEscapeConfirm();
    },
    [clearEscapeConfirm]
  );

  const handleSetShowEscapeConfirm = useCallback(
    (show: boolean) => {
      if (!show) {
        clearEscapeConfirm();
        return;
      }
      if (
        mode !== 'battle' ||
        isBattleOver ||
        isPaused ||
        isEscaping ||
        isResolvingBattle ||
        isQuestionResolved ||
        playerHp <= 0 ||
        resolutionGuardRef.current.isLocked() ||
        timerStateRef.current.answered
      ) {
        return;
      }
      escapeConfirmSeqRef.current += 1;
      const nextConfirm: EscapeConfirmContext = {
        sessionId: resolutionGuardRef.current.getState().battleSessionId,
        questionInstanceId: timerStateRef.current.instanceId,
        confirmId: escapeConfirmSeqRef.current,
        battleId: activeBattleIdentity?.battleId,
      };
      escapeConfirmRef.current = nextConfirm;
      setActiveEscapeConfirm(nextConfirm);
      setShowEscapeConfirm(true);
    },
    [
      clearEscapeConfirm,
      mode,
      isBattleOver,
      isPaused,
      isEscaping,
      isResolvingBattle,
      isQuestionResolved,
      playerHp,
      activeBattleIdentity,
    ]
  );

  const executePostBattleNavigation = useCallback(
    (action: 'none' | 'navigate_map' | 'fight_again') => {
      if (action === 'navigate_map') {
        const locId =
          searchParams.get('locationId') ||
          currentEncounter?.locationId ||
          (typeof window !== 'undefined' ? sessionStorage.getItem('lastActiveLocationId') : null);
        const subId = searchParams.get('subAreaId') || currentEncounter?.subAreaId || null;
        const dest = locId ? `/map?locationId=${locId}${subId ? `&subAreaId=${subId}` : ''}` : '/map';
        router.push(dest);
      } else if (action === 'fight_again' && currentEncounter) {
        const enc = currentEncounter;
        postBattleFetchGenRef.current += 1;
        updatePostBattleStory(createInitialPostBattleStorySnapshot());
        handleStartEncounterRef.current(enc);
      }
    },
    [searchParams, currentEncounter, router, updatePostBattleStory]
  );

  const fetchPostBattleStories = useCallback(
    async (
      params: FetchPostBattleStoriesParams,
      options?: { isRetry?: boolean; onlyQueries?: PostBattleStoryQuery[] }
    ) => {
      const dedupeId = params.battleId || `${params.outcome}:${params.encounterId || 'unknown'}`;
      if (!options?.isRetry && triggeredOutcomeBattleIdsRef.current.has(dedupeId)) {
        return;
      }
      triggeredOutcomeBattleIdsRef.current.add(dedupeId);
      const fetchGen = ++postBattleFetchGenRef.current;

      const currentSnap = postBattleStoryRef.current;
      const onlyQueries =
        options?.onlyQueries && options.onlyQueries.length > 0 ? options.onlyQueries : undefined;
      updatePostBattleStory({
        ...currentSnap,
        status: 'fetching',
        origin: params.origin,
        errorMessage: '',
        lastFetchParams: params,
      });

      const outcome = await fetchPostBattleStoryEntries(
        params,
        (req) =>
          callApi<StoryEvent | null>(
            'getStoryForTrigger',
            {
              trigger: req.trigger,
              triggerCondition: req.triggerCondition,
              ...(req.excludeStoryIds ? { excludeStoryIds: req.excludeStoryIds } : {}),
            },
            { timeoutMs: LOAD_TIMEOUTS.STORY_MS, rejectEmptyResponse: true }
          ),
        () => fetchGen === postBattleFetchGenRef.current,
        currentSnap.seenStoryIds,
        onlyQueries
      );

      if (fetchGen !== postBattleFetchGenRef.current) return;

      const decision = applyPostBattleFetchResult(postBattleStoryRef.current, outcome, {
        retriedQueryKeys: onlyQueries ? onlyQueries.map((q) => q.key) : undefined,
      });
      updatePostBattleStory(decision.snapshot);
      if (decision.action !== 'none') {
        executePostBattleNavigation(decision.action);
      }
    },
    [updatePostBattleStory, executePostBattleNavigation]
  );

  const finalizeCommittedWin = useCallback(
    (
      payload: WinPersistencePayload,
      encounterId: string,
      storyFlag?: string,
      expectedIdentity?: ImmutableBattleIdentity
    ) => {
      if (
        expectedIdentity &&
        !isBattleIdentityCurrent(
          activeBattleIdentityRef.current,
          expectedIdentity,
          resolutionGuardRef.current
        )
      ) {
        return;
      }
      setVictoryWithoutDetails(false);
      setXpReward(payload.xpGain);
      setGoldReward(payload.goldGain);
      setSkillGains(payload.skillsGained);
      setLootDrops(payload.lootDrops);
      setLootItems(payload.lootItems || []);
      setClaimedManualStoryRewards(payload.claimedManualStoryRewards || null);
      setEarnedPkmReward(payload.newlyEarnedPkmReward);
      setLevelUpPkmRewards(payload.newlyEarnedLevelPkmRewards);
      setFightAgainBlocked(Boolean(payload.blocksFightAgain));
      setCharacter((prev) => applyWinToCharacterState(prev, encounterId, storyFlag, payload));
      battleInventoryRef.current = payload.updatedInventory;
      setBattleInventory(payload.updatedInventory);
      if (payload.newLevel > payload.oldLevel) {
        setLevelUpData({
          oldLvl: payload.oldLevel,
          newLvl: payload.newLevel,
          hpGain: payload.hpGain,
          pointsGain: payload.pointsGain,
        });
      }
      pendingResolutionRef.current = null;
      uncertainBattleRef.current = null;
      setPendingSaveOutcome(null);
      setSaveRetryFailed(false);
      setIsRetryingSave(false);
      setIsCheckingBattleResult(false);
      setBattleResultCheckFailed(false);
      clearBattleOwnership(expectedIdentity?.battleId);
      clearPendingSpecialFightTimer();
      resetBattleConsumedState();
      setIsResolvingBattle(false);
      setResolvingOutcome(null);
      setIsBattleOver(true);
      setMode('win');

      if (user) {
        const origin: StoryOrigin = {
          uid: user.uid,
          runId: expectedIdentity?.runId ?? normalizeRunId(character?.runId),
        };
        void fetchPostBattleStories({
          outcome: 'win',
          battleId: expectedIdentity?.battleId,
          encounterId,
          oldLevel: payload.oldLevel,
          newLevel: payload.newLevel,
          origin,
        });
      }
    },
    [user, character?.runId, setCharacter, clearBattleOwnership, clearPendingSpecialFightTimer, resetBattleConsumedState, fetchPostBattleStories]
  );

  const targetLocationId = useMemo(() => {
    const fromQuery = searchParams.get('locationId');
    if (fromQuery) return fromQuery;
    if (currentEncounter?.locationId) return currentEncounter.locationId;
    return null;
  }, [searchParams, currentEncounter]);

  const targetSubAreaId = useMemo(() => {
    const fromQuery = searchParams.get('subAreaId');
    if (fromQuery) return fromQuery;
    if (currentEncounter?.subAreaId) return currentEncounter.subAreaId;
    return null;
  }, [searchParams, currentEncounter]);

  const buildReturnMapUrl = useCallback(() => {
    const locId = targetLocationId || (typeof window !== 'undefined' ? sessionStorage.getItem('lastActiveLocationId') : null);
    if (!locId) return '/map';
    const subId = targetSubAreaId;
    return `/map?locationId=${locId}${subId ? `&subAreaId=${subId}` : ''}`;
  }, [targetLocationId, targetSubAreaId]);

  const completePostWriteTransition = useCallback(
    (
      outcome: 'win' | 'loss' | 'escape',
      options?: {
        lossReason?: string;
        escapeSessionId?: number | null;
        immediateEscapeRedirect?: boolean;
      }
    ) => {
      pendingResolutionRef.current = null;
      uncertainBattleRef.current = null;
      setPendingSaveOutcome(null);
      setSaveRetryFailed(false);
      setIsRetryingSave(false);
      setIsCheckingBattleResult(false);
      setBattleResultCheckFailed(false);
      setPostWriteSyncOutcome(null);
      setIsSyncingCharacter(false);
      setSyncCharacterFailed(false);
      setPostWriteLossReason('');
      setPostWriteEscapeSessionId(null);
      setPostWriteExpectedRunId(null);
      clearPendingSpecialFightTimer();
      resetBattleConsumedState();
      setIsResolvingBattle(false);
      setResolvingOutcome(null);
      setIsBattleOver(true);

      if (outcome === 'win') {
        setMode('win');
        if (recoveredOutcomeRef.current && recoveredOutcomeRef.current.outcome === 'win') {
          const recovered = recoveredOutcomeRef.current;
          recoveredOutcomeRef.current = null;
          void fetchPostBattleStories(recovered);
        }
      } else if (outcome === 'loss') {
        router.push('/play', { scroll: false });
        setMsg(options?.lossReason ?? '');
        setMode('lose');
        if (recoveredOutcomeRef.current && recoveredOutcomeRef.current.outcome === 'loss') {
          const recovered = recoveredOutcomeRef.current;
          recoveredOutcomeRef.current = null;
          void fetchPostBattleStories(recovered);
        }
      } else if (options?.immediateEscapeRedirect) {
        const dest = buildReturnMapUrl();
        router.push(dest);
      } else {
        const sessionId =
          options?.escapeSessionId ?? resolutionGuardRef.current.getState().battleSessionId;
        setMsg(BATTLE_ESCAPE_CONFIRMED_MSG);
        setIsEscaping(true);
        escapeRedirectTimerRef.current = setTimeout(() => {
          escapeRedirectTimerRef.current = null;
          if (!resolutionGuardRef.current.isActiveSession(sessionId)) return;
          const dest = buildReturnMapUrl();
          router.push(dest);
        }, 2000);
      }
    },
    [clearPendingSpecialFightTimer, resetBattleConsumedState, router, buildReturnMapUrl, fetchPostBattleStories]
  );

  const enterStaleRunMode = useCallback(
    (expectedBattleId?: string) => {
      if (
        expectedBattleId !== undefined &&
        activeBattleIdentityRef.current !== null &&
        activeBattleIdentityRef.current.battleId !== expectedBattleId
      ) {
        return;
      }
      battleGenerationRef.current += 1;
      resolutionGuardRef.current.invalidate();
      pendingResolutionRef.current = null;
      uncertainBattleRef.current = null;
      setPendingSaveOutcome(null);
      setSaveRetryFailed(false);
      setIsRetryingSave(false);
      setIsCheckingBattleResult(false);
      setBattleResultCheckFailed(false);
      setPostWriteSyncOutcome(null);
      setIsSyncingCharacter(false);
      setSyncCharacterFailed(false);
      setPostWriteExpectedRunId(null);
      clearBattleOwnership(expectedBattleId);
      clearPendingSpecialFightTimer();
      resetBattleConsumedState();
      setIsResolvingBattle(false);
      setResolvingOutcome(null);
      setIsBattleOver(true);
      clearEscapeConfirm();
      setShowInventory(false);
      setFightAgainBlocked(false);
      setMode('stale_run');
    },
    [clearBattleOwnership, clearPendingSpecialFightTimer, resetBattleConsumedState, clearEscapeConfirm]
  );

  const enterOwnershipLostMode = useCallback(
    (expectedBattleId?: string) => {
      if (
        expectedBattleId !== undefined &&
        activeBattleIdentityRef.current !== null &&
        activeBattleIdentityRef.current.battleId !== expectedBattleId
      ) {
        return;
      }
      battleGenerationRef.current += 1;
      resolutionGuardRef.current.invalidate();
      pendingResolutionRef.current = null;
      uncertainBattleRef.current = null;
      setPendingSaveOutcome(null);
      setSaveRetryFailed(false);
      setIsRetryingSave(false);
      setIsCheckingBattleResult(false);
      setBattleResultCheckFailed(false);
      setPostWriteSyncOutcome(null);
      setIsSyncingCharacter(false);
      setSyncCharacterFailed(false);
      setPostWriteExpectedRunId(null);
      clearBattleOwnership(expectedBattleId);
      clearPendingSpecialFightTimer();
      resetBattleConsumedState();
      setIsResolvingBattle(false);
      setResolvingOutcome(null);
      setIsBattleOver(true);
      clearEscapeConfirm();
      setShowInventory(false);
      setFightAgainBlocked(false);
      setMode('ownership_lost');

      if (user) {
        const reloadGen = battleGenerationRef.current;
        void getDocServer<Character>('characters', user.uid)
          .then((fresh) => {
            if (fresh && battleGenerationRef.current === reloadGen) {
              setCharacter(fresh);
            }
          })
          .catch((err) => {
            console.error('Error reloading character after battle ownership loss:', err);
          });
      }
    },
    [user, setCharacter, clearBattleOwnership, clearPendingSpecialFightTimer, resetBattleConsumedState, clearEscapeConfirm]
  );

  const persistBattleResolutionAtomically = useCallback(
    async (params: {
      battleId: string;
      expectedRunId: string | null;
      outcome: BattleTerminalOutcome;
      updates: Record<string, unknown>;
      initialGiftInstanceIds?: string[];
    }): Promise<BattleResolutionTxResult> => {
      if (!user) {
        throw new Error('User session unavailable.');
      }
      const outcomeBox: { current: BattleResolutionTxResult | null } = { current: null };
      const res = await updateCharacterIfRunMatches<BattleResolutionTxResult>(
        user.uid,
        params.expectedRunId,
        (currentData) => {
          const step = buildBattleResolutionTransaction(currentData, {
            battleId: params.battleId,
            expectedRunId: params.expectedRunId,
            outcome: params.outcome,
            updates: params.updates,
            initialGiftInstanceIds: params.initialGiftInstanceIds,
            buildDeleteField: () => deleteField(),
            serverTimestamp: () => serverTimestamp(),
          });
          outcomeBox.current = step.result;
          return step.ok ? { data: step.data, result: step.result } : null;
        }
      );
      if (res.result) {
        return res.result;
      }
      if (outcomeBox.current) {
        return outcomeBox.current;
      }
      return {
        status: 'ownership_lost',
        battleId: params.battleId,
        activeLock: null,
      };
    },
    [user]
  );

  const releaseBattleLockIfOwned = useCallback(
    async (identity: { battleId: string; runId: string | null }) => {
      if (!user) return;
      try {
        await updateCharacterIfRunMatches(user.uid, identity.runId, (currentData) => {
          const step = buildReleaseBattleLockTransaction(currentData, {
            battleId: identity.battleId,
            expectedRunId: identity.runId,
            buildDeleteField: () => deleteField(),
          });
          return step.ok ? { data: step.data, result: step.result } : null;
        });
      } catch (releaseErr) {
        console.error('Error releasing battle lock after setup failure:', releaseErr);
      }
    },
    [user]
  );

  const recoverAuthoritativeResolutionRef = useRef<
    (
      identity: ImmutableBattleIdentity,
      marker: LastResolvedBattleMarker,
      options?: {
        winPayload?: WinPersistencePayload;
        lossReason?: string;
        escapeSessionId?: number;
      }
    ) => Promise<void>
  >(async () => {});

  const renewActiveBattleLock = useCallback(async () => {
    const owned = activeBattleIdentity;
    if (
      !user ||
      !owned ||
      !isBattleIdentityCurrent(activeBattleIdentityRef.current, owned, resolutionGuardRef.current) ||
      lockRenewInFlightRef.current ||
      terminalResolutionInFlightRef.current
    ) {
      return;
    }
    lockRenewInFlightRef.current = true;
    try {
      const outcomeBox: { current: RenewBattleLockOutcome | null } = { current: null };
      const res = await updateCharacterIfRunMatches(user.uid, owned.runId, (currentData) => {
        const step = buildRenewBattleLockTransaction(currentData, {
          battleId: owned.battleId,
          expectedRunId: owned.runId,
          serverTimestamp: () => serverTimestamp(),
        });
        outcomeBox.current = step;
        return step.ok ? { data: step.data, result: step.result } : null;
      });
      if (!isBattleIdentityCurrent(activeBattleIdentityRef.current, owned, resolutionGuardRef.current)) {
        return;
      }
      if (terminalResolutionInFlightRef.current) {
        return;
      }
      if (!res.applied && outcomeBox.current && !outcomeBox.current.ok) {
        if (outcomeBox.current.reason === 'already_resolved') {
          const marker = outcomeBox.current.marker;
          const pending = pendingResolutionRef.current;
          const matchingWinPayload =
            marker.outcome === 'win' &&
            pending &&
            pending.outcome === 'win' &&
            pending.battleId === marker.battleId &&
            runIdsMatch(pending.expectedRunId, marker.runId)
              ? pending.payload
              : undefined;
          const matchingLossReason =
            marker.outcome === 'loss' &&
            pending &&
            pending.outcome === 'loss' &&
            pending.battleId === marker.battleId &&
            runIdsMatch(pending.expectedRunId, marker.runId)
              ? pending.payload.finalReason
              : undefined;
          void recoverAuthoritativeResolutionRef.current(owned, marker, {
            winPayload: matchingWinPayload,
            lossReason: matchingLossReason,
            escapeSessionId: owned.sessionId,
          });
          return;
        }
        const guardStatus = resolutionGuardRef.current.getState().status;
        if (guardStatus !== 'resolved') {
          enterOwnershipLostMode(owned.battleId);
        }
      }
    } catch (renewErr) {
      if (!isBattleIdentityCurrent(activeBattleIdentityRef.current, owned, resolutionGuardRef.current)) {
        return;
      }
      if (isStaleRunError(renewErr)) {
        enterStaleRunMode(owned.battleId);
        return;
      }
      // Transient renewal failure: keep the active battle and any pending result intact.
      console.error('Battle lock renewal failed transiently:', renewErr);
    } finally {
      lockRenewInFlightRef.current = false;
    }
  }, [user, activeBattleIdentity, enterOwnershipLostMode, enterStaleRunMode]);

  useEffect(() => {
    const shouldRenew =
      (mode === 'intro' || mode === 'battle' || mode === 'save_error') &&
      activeBattleIdentityRef.current !== null;
    if (!shouldRenew) {
      stopLockRenewal();
      return;
    }

    if (lockRenewTimerRef.current === null) {
      lockRenewTimerRef.current = setInterval(() => {
        void renewActiveBattleLock();
      }, BATTLE_LOCK_RENEW_INTERVAL_MS);
    }

    const handleVisibility = () => {
      if (typeof document !== 'undefined' && !document.hidden) {
        void renewActiveBattleLock();
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibility);
    }

    return () => {
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibility);
      }
      stopLockRenewal();
    };
  }, [mode, renewActiveBattleLock, stopLockRenewal]);

  const recoverCharacterAfterCommittedWrite = useCallback(
    async (
      outcome: 'win' | 'loss' | 'escape',
      options?: {
        winPayload?: WinPersistencePayload;
        lossReason?: string;
        escapeSessionId?: number;
        expectedRunId?: string | null;
      }
    ) => {
      const expectedRunId =
        options?.expectedRunId !== undefined
          ? options.expectedRunId
          : normalizeRunId(character?.runId);

      pendingResolutionRef.current = null;
      uncertainBattleRef.current = null;
      setPendingSaveOutcome(null);
      setSaveRetryFailed(false);
      setIsRetryingSave(false);
      setIsCheckingBattleResult(false);
      setBattleResultCheckFailed(false);
      clearPendingSpecialFightTimer();
      resetBattleConsumedState();
      setIsResolvingBattle(false);
      setResolvingOutcome(null);
      setIsBattleOver(true);
      clearEscapeConfirm();
      setShowInventory(false);

      if (outcome === 'win') {
        if (options?.winPayload) {
          const payload = options.winPayload;
          setVictoryWithoutDetails(false);
          setXpReward(payload.xpGain);
          setGoldReward(payload.goldGain);
          setSkillGains(payload.skillsGained);
          setLootDrops(payload.lootDrops);
          setLootItems(payload.lootItems || []);
          setClaimedManualStoryRewards(payload.claimedManualStoryRewards || null);
          setEarnedPkmReward(payload.newlyEarnedPkmReward);
          setLevelUpPkmRewards(payload.newlyEarnedLevelPkmRewards);
          setFightAgainBlocked(Boolean(payload.blocksFightAgain));
          if (payload.newLevel > payload.oldLevel) {
            setLevelUpData({
              oldLvl: payload.oldLevel,
              newLvl: payload.newLevel,
              hpGain: payload.hpGain,
              pointsGain: payload.pointsGain,
            });
          }
        } else {
          // Confirmed victory without matching payload: never invent reward numbers.
          setVictoryWithoutDetails(true);
          setXpReward(0);
          setGoldReward(0);
          setSkillGains(null);
          setLootDrops([]);
          setLootItems([]);
          setClaimedManualStoryRewards(null);
          setLevelUpData(null);
          setEarnedPkmReward(null);
          setLevelUpPkmRewards([]);
        }
      } else {
        setVictoryWithoutDetails(false);
        setXpReward(0);
        setGoldReward(0);
        setSkillGains(null);
        setLootDrops([]);
        setLootItems([]);
        setClaimedManualStoryRewards(null);
        setLevelUpData(null);
        setEarnedPkmReward(null);
        setLevelUpPkmRewards([]);
        setFightAgainBlocked(false);
      }

      if (user) {
        const syncResult = await syncCharacterAfterCommittedWrite({
          fetchCharacterFromServer: () => getDocServer<Character>('characters', user.uid),
          applyCharacter: (fresh) => setCharacter(fresh),
          inFlightRef: postWriteSyncInFlightRef,
          expectedRunId,
        });
        if (syncResult.synced) {
          completePostWriteTransition(outcome, {
            lossReason: options?.lossReason,
            escapeSessionId: options?.escapeSessionId,
          });
          return;
        }
        if (syncResult.reason === 'stale_run') {
          enterStaleRunMode();
          return;
        }
        if (syncResult.reason === 'already_syncing') {
          return;
        }
      }

      setPostWriteSyncOutcome(outcome);
      setPostWriteLossReason(options?.lossReason ?? '');
      setPostWriteEscapeSessionId(options?.escapeSessionId ?? null);
      setPostWriteExpectedRunId(expectedRunId);
      setSyncCharacterFailed(false);
      setIsSyncingCharacter(false);
      setMode('sync_error');
    },
    [
      user,
      character?.runId,
      setCharacter,
      clearPendingSpecialFightTimer,
      resetBattleConsumedState,
      clearEscapeConfirm,
      completePostWriteTransition,
      enterStaleRunMode,
    ]
  );

  const recoverAuthoritativeResolution = useCallback(
    async (
      identity: ImmutableBattleIdentity,
      marker: LastResolvedBattleMarker,
      options?: {
        winPayload?: WinPersistencePayload;
        lossReason?: string;
        escapeSessionId?: number;
      }
    ) => {
      if (
        activeBattleIdentityRef.current !== null &&
        activeBattleIdentityRef.current.battleId !== identity.battleId
      ) {
        return;
      }
      resolutionGuardRef.current.invalidate(identity.sessionId);
      clearBattleOwnership(identity.battleId);

      if (marker.outcome === 'win') {
        recoveredOutcomeRef.current = {
          outcome: 'win',
          battleId: marker.battleId,
          encounterId: identity.encounterId || currentEncounter?.id,
          oldLevel: options?.winPayload?.oldLevel ?? character?.level ?? 1,
          newLevel: options?.winPayload?.newLevel ?? character?.level ?? 1,
          origin: { uid: identity.uid, runId: identity.runId },
        };
        await recoverCharacterAfterCommittedWrite('win', {
          winPayload: options?.winPayload,
          expectedRunId: identity.runId,
        });
      } else if (marker.outcome === 'loss') {
        recoveredOutcomeRef.current = {
          outcome: 'loss',
          battleId: marker.battleId,
          encounterId: identity.encounterId || currentEncounter?.id,
          oldLevel: character?.level ?? 1,
          newLevel: character?.level ?? 1,
          origin: { uid: identity.uid, runId: identity.runId },
        };
        await recoverCharacterAfterCommittedWrite('loss', {
          lossReason: options?.lossReason ?? BATTLE_LOSS_CONFIRMED_GENERIC_MSG,
          expectedRunId: identity.runId,
        });
      } else {
        await recoverCharacterAfterCommittedWrite('escape', {
          escapeSessionId: options?.escapeSessionId ?? identity.sessionId,
          expectedRunId: identity.runId,
        });
      }
    },
    [clearBattleOwnership, recoverCharacterAfterCommittedWrite, currentEncounter?.id, character?.level]
  );

  useEffect(() => {
    recoverAuthoritativeResolutionRef.current = recoverAuthoritativeResolution;
  }, [recoverAuthoritativeResolution]);

  const verifyUncertainBattleResult = useCallback(
    async (
      target?: {
        identity: ImmutableBattleIdentity;
        kind: BattleTerminalOutcome;
        winPayload?: WinPersistencePayload;
        lossReason?: string;
        escapeSessionId?: number;
        timerStateSnapshot?: ActiveQuestionTimerState;
      }
    ) => {
      const uncertain = target || uncertainBattleRef.current;
      if (!user || !uncertain) return;
      const { identity } = uncertain;

      if (
        activeBattleIdentityRef.current !== null &&
        activeBattleIdentityRef.current.battleId !== identity.battleId
      ) {
        return;
      }

      uncertainBattleRef.current = uncertain;
      setPostWriteSyncOutcome(uncertain.kind);
      setIsCheckingBattleResult(true);
      setBattleResultCheckFailed(false);
      setMode('checking_result');

      try {
        const fresh = await getDocServer<Character>('characters', user.uid);
        if (
          activeBattleIdentityRef.current !== null &&
          activeBattleIdentityRef.current.battleId !== identity.battleId
        ) {
          return;
        }
        if (!fresh) {
          setIsCheckingBattleResult(false);
          setBattleResultCheckFailed(true);
          return;
        }
        const actualRunId = normalizeRunId(fresh.runId);
        if (!runIdsMatch(identity.runId, actualRunId)) {
          enterStaleRunMode(identity.battleId);
          return;
        }

        const status = evaluateBattleStatusSnapshot(fresh as unknown as Record<string, unknown>, {
          battleId: identity.battleId,
          expectedRunId: identity.runId,
        });

        if (status.status === 'already_resolved') {
          await recoverAuthoritativeResolution(identity, status.marker, {
            winPayload:
              status.marker.outcome === 'win' && uncertain.kind === 'win'
                ? uncertain.winPayload
                : undefined,
            lossReason:
              status.marker.outcome === 'loss' && uncertain.kind === 'loss'
                ? uncertain.lossReason
                : undefined,
            escapeSessionId: uncertain.escapeSessionId ?? identity.sessionId,
          });
          return;
        }

        if (status.status === 'still_owned') {
          uncertainBattleRef.current = null;
          setIsCheckingBattleResult(false);
          setBattleResultCheckFailed(false);
          if (uncertain.kind === 'escape') {
            // Confirmed NOT committed: resume battle cleanly without resetting timer.
            if (uncertain.timerStateSnapshot) {
              timerStateRef.current = uncertain.timerStateSnapshot;
              const synced = syncQuestionTimer(uncertain.timerStateSnapshot, Date.now());
              timerStateRef.current = synced.state;
              setTimeLeft((prev) =>
                prev === synced.displaySeconds ? prev : synced.displaySeconds
              );
              if (
                (synced.state.timedOut || synced.state.remainingGameMs <= 0) &&
                !synced.state.answered
              ) {
                pendingTimeoutPrefixRef.current = ESCAPE_SAVE_ERROR_MSG;
              }
            }
            setIsResolvingBattle(false);
            setResolvingOutcome(null);
            setMsg(ESCAPE_SAVE_ERROR_MSG);
            setIsPaused(false);
            setMode('battle');
          } else {
            setMode('save_error');
          }
          return;
        }

        enterOwnershipLostMode(identity.battleId);
      } catch (verifyErr) {
        console.error('Error verifying uncertain battle result:', verifyErr);
        if (
          activeBattleIdentityRef.current !== null &&
          activeBattleIdentityRef.current.battleId !== identity.battleId
        ) {
          return;
        }
        setIsCheckingBattleResult(false);
        setBattleResultCheckFailed(true);
      }
    },
    [user, enterStaleRunMode, recoverAuthoritativeResolution, enterOwnershipLostMode]
  );

  const handleCheckBattleResult = useCallback(() => {
    void verifyUncertainBattleResult();
  }, [verifyUncertainBattleResult]);

  const handleRetryCharacterSync = useCallback(async () => {
    if (!user || !postWriteSyncOutcome || postWriteSyncInFlightRef.current) return;
    setIsSyncingCharacter(true);
    setSyncCharacterFailed(false);

    const syncResult = await syncCharacterAfterCommittedWrite({
      fetchCharacterFromServer: () => getDocServer<Character>('characters', user.uid),
      applyCharacter: (fresh) => setCharacter(fresh),
      inFlightRef: postWriteSyncInFlightRef,
      expectedRunId: postWriteExpectedRunId,
    });

    if (syncResult.synced) {
      completePostWriteTransition(postWriteSyncOutcome, {
        lossReason: postWriteLossReason,
        escapeSessionId: postWriteEscapeSessionId,
        immediateEscapeRedirect: true,
      });
      return;
    }

    if (syncResult.reason === 'stale_run') {
      enterStaleRunMode();
      return;
    }

    if (syncResult.reason !== 'already_syncing') {
      setIsSyncingCharacter(false);
      setSyncCharacterFailed(true);
    }
  }, [
    user,
    postWriteSyncOutcome,
    postWriteLossReason,
    postWriteEscapeSessionId,
    postWriteExpectedRunId,
    setCharacter,
    completePostWriteTransition,
    enterStaleRunMode,
  ]);

  const handleWin = useCallback(async () => {
    const owned = activeBattleIdentity;
    if (!user || !character || !currentEncounter || !currentEncounter.id) return;
    if (!isBattleIdentityCurrent(activeBattleIdentityRef.current, owned, resolutionGuardRef.current)) return;
    if (resolutionGuardRef.current.isLocked() || !owned) return;

    const encounterId = currentEncounter.id;
    const encounterWithId = { ...currentEncounter, id: encounterId };
    const sourceInventory =
      battleInventoryRef.current.length > 0 ? battleInventoryRef.current : battleInventory;
    const resolutionCharacter = { ...character, runId: owned.runId ?? undefined };

    terminalResolutionInFlightRef.current = true;
    try {
      await runTerminalWinResolution({
        guard: resolutionGuardRef.current,
        character: resolutionCharacter,
        encounter: encounterWithId,
        primaryFoe: waves[0]?.foe || foe,
        gameItems,
        battleInventory: sourceInventory,
        consumedPotionInstanceIds:
          consumedPotionIdsRef.current.size > 0
            ? Array.from(consumedPotionIdsRef.current)
            : consumedPotionInstanceIds,
        playerHp,
        battleId: owned.battleId,
        initialGiftInstanceIds: owned.initialGiftInstanceIds,
        requireOwnership: true,
        buildIncrement: (v) => increment(v),
        buildArrayUnion: (v) => arrayUnion(v),
        buildArrayUnionMany: (...vals) => arrayUnion(...vals),
        buildDeleteField: () => deleteField(),
        preservePendingOnFailure: true,
        persist: unownedPersistForbidden,
        persistWithLock: persistBattleResolutionAtomically,
        onBeforePersist: (payload) => {
          if (!isBattleIdentityCurrent(activeBattleIdentityRef.current, owned, resolutionGuardRef.current)) {
            return;
          }
          setIsResolvingBattle(true);
          setResolvingOutcome('win');
          setXpReward(payload.xpGain);
          setGoldReward(payload.goldGain);
          setSkillGains(payload.skillsGained);
          setLootDrops(payload.lootDrops);
          setLootItems(payload.lootItems || []);
          setClaimedManualStoryRewards(payload.claimedManualStoryRewards || null);
          setEarnedPkmReward(payload.newlyEarnedPkmReward);
          setLevelUpPkmRewards(payload.newlyEarnedLevelPkmRewards);
        },
        onCommitted: (payload) => {
          finalizeCommittedWin(payload, encounterId, payload.queuedStoryFlag, owned);
        },
        onAlreadyResolved: (payload, _sessionId, meta) => {
          if (!resolutionGuardRef.current.isActiveSession(owned.sessionId)) return;
          const confirmedOutcome = meta?.confirmedOutcome ?? 'win';
          void recoverAuthoritativeResolution(
            owned,
            {
              battleId: owned.battleId,
              runId: owned.runId,
              outcome: confirmedOutcome,
              resolvedAt: null,
            },
            {
              winPayload: confirmedOutcome === 'win' ? payload : undefined,
              escapeSessionId: owned.sessionId,
            }
          );
        },
        onOwnershipLost: () => {
          enterOwnershipLostMode(owned.battleId);
        },
        onSaveFailed: (error, pending) => {
          if (!isBattleIdentityCurrent(activeBattleIdentityRef.current, owned, resolutionGuardRef.current)) {
            return;
          }
          console.error('Error updating character on win:', error);
          pendingResolutionRef.current = pending;
          setPendingSaveOutcome('win');
          setSaveRetryFailed(false);
          setIsRetryingSave(false);
          setIsResolvingBattle(false);
          setResolvingOutcome(null);
          clearEscapeConfirm();
          setShowInventory(false);
          setMode('save_error');
        },
        onStaleRun: () => {
          enterStaleRunMode(owned.battleId);
        },
        onLocalError: (error, payload) => {
          if (!resolutionGuardRef.current.isActiveSession(owned.sessionId)) return;
          console.error('Post-write local error on win:', error);
          clearBattleOwnership(owned.battleId);
          void recoverCharacterAfterCommittedWrite('win', {
            winPayload: payload,
            expectedRunId: owned.runId,
          });
        },
      });
    } finally {
      terminalResolutionInFlightRef.current = false;
    }
  }, [
    user,
    character,
    currentEncounter,
    activeBattleIdentity,
    waves,
    foe,
    gameItems,
    playerHp,
    consumedPotionInstanceIds,
    battleInventory,
    unownedPersistForbidden,
    persistBattleResolutionAtomically,
    finalizeCommittedWin,
    clearBattleOwnership,
    clearEscapeConfirm,
    enterStaleRunMode,
    enterOwnershipLostMode,
    recoverAuthoritativeResolution,
    recoverCharacterAfterCommittedWrite,
  ]);

  useEffect(() => {
    if (targetLocationId && typeof window !== 'undefined') {
      sessionStorage.setItem('lastActiveLocationId', targetLocationId);
    }
  }, [targetLocationId]);

  const handleReturnToMap = useCallback(() => {
    if (isPostBattleNavigationDisabled(postBattleStoryRef.current)) return;
    const decision = resolvePostBattleNavigationRequest(postBattleStoryRef.current, 'map');
    updatePostBattleStory(decision.snapshot);
    if (decision.action === 'navigate_map') {
      router.push(buildReturnMapUrl());
    }
  }, [updatePostBattleStory, buildReturnMapUrl, router]);

  const handleRetryPostBattleStoryFetch = useCallback(() => {
    const snap = postBattleStoryRef.current;
    const lastParams = snap.lastFetchParams;
    if (!lastParams) {
      const decision = applyPostBattleContinueWithoutFailedQueries(snap);
      updatePostBattleStory(decision.snapshot);
      if (decision.action !== 'none') {
        executePostBattleNavigation(decision.action);
      }
      return;
    }
    void fetchPostBattleStories(lastParams, {
      isRetry: true,
      onlyQueries: snap.failedQueries.length > 0 ? snap.failedQueries : undefined,
    });
  }, [fetchPostBattleStories, updatePostBattleStory, executePostBattleNavigation]);

  const handleContinueWithoutPostBattleStory = useCallback(() => {
    postBattleFetchGenRef.current += 1;
    const decision = applyPostBattleContinueWithoutFailedQueries(postBattleStoryRef.current);
    updatePostBattleStory(decision.snapshot);
    if (decision.action !== 'none') {
      executePostBattleNavigation(decision.action);
    }
  }, [updatePostBattleStory, executePostBattleNavigation]);

  const handleCompletePostBattleStory = useCallback(async () => {
    const currentSnap = postBattleStoryRef.current;
    const activeQueued = currentSnap.queue.active;
    if (!activeQueued || !user) return;
    const { story, origin } = activeQueued;
    if (
      currentSnap.origin &&
      !isSameStoryOrigin(currentSnap.origin, origin.uid, origin.runId)
    ) {
      updatePostBattleStory(createInitialPostBattleStorySnapshot());
      router.push(buildReturnMapUrl());
      return;
    }

    updatePostBattleStory({ ...currentSnap, status: 'playing', errorMessage: '' });
    try {
      const txOutcome = await updateCharacterIfRunMatches(
        user.uid,
        origin.runId,
        (currentData) => {
          const built = buildStoryCompletionTransaction(currentData, {
            story,
            gameItems,
            buildArrayUnion: (...vals) => arrayUnion(...vals),
            buildIncrement: (val) => increment(val),
          });
          return { data: built.data, result: built.result };
        }
      );

      let extraEntries: QueuedStoryEntry[] = [];
      let extraSeenIds: string[] = [story.id];
      let extraFailedQueries: PostBattleStoryQuery[] = [];
      if (txOutcome.applied && txOutcome.result) {
        const { plan, authoritativePatch } = txOutcome.result;
        setCharacter((prev) =>
          prev && normalizeRunId(prev.runId) === origin.runId
            ? applyAuthoritativeStoryPatchToCharacter(prev, authoritativePatch)
            : prev
        );

        const gainedLevels = getLevelsGainedList(plan.oldLevel, plan.newLevel);
        if (gainedLevels.length > 0) {
          const chainedQueries = buildChainedLevelUpQueries(
            gainedLevels,
            story.id,
            getNextPostBattleOrderBase(postBattleStoryRef.current)
          );
          const chainedOutcome = await fetchPostBattleStoryEntries(
            {
              outcome: 'win',
              encounterId: currentEncounter?.id,
              oldLevel: plan.oldLevel,
              newLevel: plan.newLevel,
              origin,
            },
            (req) =>
              callApi<StoryEvent | null>(
                'getStoryForTrigger',
                {
                  trigger: req.trigger,
                  triggerCondition: req.triggerCondition,
                  ...(req.excludeStoryIds ? { excludeStoryIds: req.excludeStoryIds } : {}),
                },
                { timeoutMs: LOAD_TIMEOUTS.STORY_MS, rejectEmptyResponse: true }
              ),
            () =>
              isSameStoryOrigin(
                postBattleStoryRef.current.origin,
                origin.uid,
                origin.runId
              ),
            [...postBattleStoryRef.current.seenStoryIds, story.id],
            chainedQueries
          );
          extraEntries = chainedOutcome.entries;
          extraSeenIds = chainedOutcome.seenStoryIds;
          extraFailedQueries = chainedOutcome.failedQueries;
        }
      }

      const decision = applyPostBattleStoryAdvance(
        postBattleStoryRef.current,
        origin,
        extraEntries,
        extraSeenIds,
        extraFailedQueries
      );
      updatePostBattleStory(decision.snapshot);
      if (decision.action !== 'none') {
        executePostBattleNavigation(decision.action);
      }
    } catch (err) {
      if (isStaleRunError(err)) {
        updatePostBattleStory(createInitialPostBattleStorySnapshot());
        router.push(buildReturnMapUrl());
        return;
      }
      console.error('Could not save post-battle story completion:', err);
      updatePostBattleStory({
        ...postBattleStoryRef.current,
        status: 'save_error',
        errorMessage: 'Could not save story reward. Please try again.',
      });
    }
  }, [user, gameItems, currentEncounter?.id, setCharacter, updatePostBattleStory, executePostBattleNavigation, buildReturnMapUrl, router]);

  const handleSkipErroredPostBattleStory = useCallback(() => {
    const decision = applyPostBattleStoryAdvance(
      postBattleStoryRef.current,
      postBattleStoryRef.current.origin
    );
    updatePostBattleStory(decision.snapshot);
    if (decision.action !== 'none') {
      executePostBattleNavigation(decision.action);
    }
  }, [updatePostBattleStory, executePostBattleNavigation]);

  const finalizeCommittedLoss = useCallback(
    (payload: LossPersistencePayload, expectedIdentity?: ImmutableBattleIdentity) => {
      if (
        expectedIdentity &&
        !isBattleIdentityCurrent(
          activeBattleIdentityRef.current,
          expectedIdentity,
          resolutionGuardRef.current
        )
      ) {
        return;
      }
      setCharacter((p) =>
        p
          ? {
              ...p,
              hp: payload.restoredHp,
              gold: p.gold - payload.goldLoss,
              inventory: payload.finalInventory,
            }
          : null
      );
      battleInventoryRef.current = payload.finalInventory;
      setBattleInventory(payload.finalInventory);
      pendingResolutionRef.current = null;
      uncertainBattleRef.current = null;
      setPendingSaveOutcome(null);
      setSaveRetryFailed(false);
      setIsRetryingSave(false);
      setIsCheckingBattleResult(false);
      setBattleResultCheckFailed(false);
      clearBattleOwnership(expectedIdentity?.battleId);
      clearPendingSpecialFightTimer();
      resetBattleConsumedState();
      setIsResolvingBattle(false);
      setResolvingOutcome(null);
      router.push('/play', { scroll: false });
      setMsg(payload.finalReason);
      setFightAgainBlocked(false);
      setIsBattleOver(true);
      setMode('lose');

      const lostEncounterId = expectedIdentity?.encounterId || currentEncounter?.id;
      if (user && lostEncounterId) {
        const origin: StoryOrigin = {
          uid: user.uid,
          runId: expectedIdentity?.runId ?? normalizeRunId(character?.runId),
        };
        void fetchPostBattleStories({
          outcome: 'loss',
          battleId: expectedIdentity?.battleId,
          encounterId: lostEncounterId,
          oldLevel: character?.level || 1,
          newLevel: character?.level || 1,
          origin,
        });
      }
    },
    [user, character?.runId, character?.level, currentEncounter?.id, setCharacter, clearBattleOwnership, clearPendingSpecialFightTimer, resetBattleConsumedState, router, fetchPostBattleStories]
  );

  const handleLoss = useCallback(
    async (reason: string) => {
      const owned = activeBattleIdentity;
      if (!user || !character) return;
      if (!isBattleIdentityCurrent(activeBattleIdentityRef.current, owned, resolutionGuardRef.current)) return;
      if (resolutionGuardRef.current.isLocked() || !owned) return;

      const sourceInventory =
        battleInventoryRef.current.length > 0 ? battleInventoryRef.current : battleInventory;
      const resolutionCharacter = { ...character, runId: owned.runId ?? undefined };

      terminalResolutionInFlightRef.current = true;
      try {
        await runTerminalLossResolution({
          guard: resolutionGuardRef.current,
          character: resolutionCharacter,
          battleInventory: sourceInventory,
          consumedPotionInstanceIds:
            consumedPotionIdsRef.current.size > 0
              ? Array.from(consumedPotionIdsRef.current)
              : consumedPotionInstanceIds,
          restoredHp: battleStats.maxHp,
          reason,
          battleId: owned.battleId,
          initialGiftInstanceIds: owned.initialGiftInstanceIds,
          requireOwnership: true,
          buildIncrement: (v) => increment(v),
          preservePendingOnFailure: true,
          persist: unownedPersistForbidden,
          persistWithLock: persistBattleResolutionAtomically,
          onBeforePersist: () => {
            if (!isBattleIdentityCurrent(activeBattleIdentityRef.current, owned, resolutionGuardRef.current)) {
              return;
            }
            setIsResolvingBattle(true);
            setResolvingOutcome('loss');
          },
          onCommitted: (payload) => {
            finalizeCommittedLoss(payload, owned);
          },
          onAlreadyResolved: (payload, _sessionId, meta) => {
            if (!resolutionGuardRef.current.isActiveSession(owned.sessionId)) return;
            const confirmedOutcome = meta?.confirmedOutcome ?? 'loss';
            void recoverAuthoritativeResolution(
              owned,
              {
                battleId: owned.battleId,
                runId: owned.runId,
                outcome: confirmedOutcome,
                resolvedAt: null,
              },
              {
                lossReason: confirmedOutcome === 'loss' ? payload.finalReason : undefined,
                escapeSessionId: owned.sessionId,
              }
            );
          },
          onOwnershipLost: () => {
            enterOwnershipLostMode(owned.battleId);
          },
          onSaveFailed: (error, pending) => {
            if (!isBattleIdentityCurrent(activeBattleIdentityRef.current, owned, resolutionGuardRef.current)) {
              return;
            }
            console.error('Error updating character on loss: ', error);
            pendingResolutionRef.current = pending;
            setPendingSaveOutcome('loss');
            setSaveRetryFailed(false);
            setIsRetryingSave(false);
            setIsResolvingBattle(false);
            setResolvingOutcome(null);
            clearEscapeConfirm();
            setShowInventory(false);
            setMode('save_error');
          },
          onStaleRun: () => {
            enterStaleRunMode(owned.battleId);
          },
          onLocalError: (error, payload) => {
            if (!resolutionGuardRef.current.isActiveSession(owned.sessionId)) return;
            console.error('Post-write local error on loss:', error);
            clearBattleOwnership(owned.battleId);
            void recoverCharacterAfterCommittedWrite('loss', {
              lossReason: payload.finalReason,
              expectedRunId: owned.runId,
            });
          },
        });
      } finally {
        terminalResolutionInFlightRef.current = false;
      }
    },
    [
      user,
      character,
      activeBattleIdentity,
      battleStats,
      consumedPotionInstanceIds,
      battleInventory,
      unownedPersistForbidden,
      persistBattleResolutionAtomically,
      finalizeCommittedLoss,
      clearBattleOwnership,
      clearEscapeConfirm,
      enterStaleRunMode,
      enterOwnershipLostMode,
      recoverAuthoritativeResolution,
      recoverCharacterAfterCommittedWrite,
    ]
  );

  const handleRetryPendingSave = useCallback(async () => {
    const pending = pendingResolutionRef.current;
    if (!user || !pending || pending.persisted) return;
    if (!pending.battleId) {
      enterOwnershipLostMode();
      return;
    }
    if (activeBattleIdentity && activeBattleIdentity.battleId !== pending.battleId) {
      return;
    }

    const identity: ImmutableBattleIdentity = {
      uid: user.uid,
      battleId: pending.battleId,
      runId: pending.expectedRunId,
      encounterId: pending.outcome === 'win' ? pending.encounterId : activeBattleIdentityRef.current?.encounterId || '',
      sessionId: pending.sessionId,
      initialGiftInstanceIds: pending.initialGiftInstanceIds || [],
    };

    if (!isBattleIdentityCurrent(activeBattleIdentityRef.current, identity, resolutionGuardRef.current)) {
      return;
    }

    terminalResolutionInFlightRef.current = true;
    try {
      await retryPendingResolution({
        pending,
        guard: resolutionGuardRef.current,
        requireOwnership: true,
        persist: unownedPersistForbidden,
        persistWithLock: persistBattleResolutionAtomically,
        onBeforePersist: () => {
          setIsRetryingSave(true);
          setSaveRetryFailed(false);
          setIsResolvingBattle(true);
          setResolvingOutcome(pending.outcome);
        },
        onCommitted: (committedPending) => {
          if (committedPending.outcome === 'win') {
            finalizeCommittedWin(
              committedPending.payload,
              committedPending.encounterId,
              committedPending.storyFlag,
              identity
            );
          } else {
            finalizeCommittedLoss(committedPending.payload, identity);
          }
        },
        onAlreadyResolved: (resolvedPending, meta) => {
          if (!resolutionGuardRef.current.isActiveSession(resolvedPending.sessionId)) return;
          const confirmedOutcome = meta?.confirmedOutcome ?? resolvedPending.outcome;
          void recoverAuthoritativeResolution(
            identity,
            {
              battleId: identity.battleId,
              runId: identity.runId,
              outcome: confirmedOutcome,
              resolvedAt: null,
            },
            {
              winPayload:
                confirmedOutcome === 'win' && resolvedPending.outcome === 'win'
                  ? resolvedPending.payload
                  : undefined,
              lossReason:
                confirmedOutcome === 'loss' && resolvedPending.outcome === 'loss'
                  ? resolvedPending.payload.finalReason
                  : undefined,
              escapeSessionId: resolvedPending.sessionId,
            }
          );
        },
        onOwnershipLost: () => {
          enterOwnershipLostMode(identity.battleId);
        },
        onError: (error) => {
          if (!isBattleIdentityCurrent(activeBattleIdentityRef.current, identity, resolutionGuardRef.current)) {
            return;
          }
          console.error('Retry save failed:', error);
          setIsRetryingSave(false);
          setSaveRetryFailed(true);
          setIsResolvingBattle(false);
          setResolvingOutcome(null);
        },
        onStaleRun: () => {
          enterStaleRunMode(identity.battleId);
        },
        onLocalError: (error, committedPending) => {
          if (!resolutionGuardRef.current.isActiveSession(committedPending.sessionId)) return;
          console.error('Post-write local error during retry:', error);
          clearBattleOwnership(identity.battleId);
          if (committedPending.outcome === 'win') {
            void recoverCharacterAfterCommittedWrite('win', {
              winPayload: committedPending.payload,
              expectedRunId: committedPending.expectedRunId,
            });
          } else {
            void recoverCharacterAfterCommittedWrite('loss', {
              lossReason: committedPending.payload.finalReason,
              expectedRunId: committedPending.expectedRunId,
            });
          }
        },
      });
    } finally {
      terminalResolutionInFlightRef.current = false;
    }
  }, [
    user,
    activeBattleIdentity,
    unownedPersistForbidden,
    persistBattleResolutionAtomically,
    finalizeCommittedWin,
    finalizeCommittedLoss,
    clearBattleOwnership,
    enterStaleRunMode,
    enterOwnershipLostMode,
    recoverAuthoritativeResolution,
    recoverCharacterAfterCommittedWrite,
  ]);

  // Draws a new random question from the eligible starter pool for the target wave.
  // If it belongs to a group, fetches and queues up the rest of that group's parts in order.
  const drawRandomQuestion = useCallback(async (overrideWaveIndex?: number): Promise<QuestionDoc | null> => {
    const targetWaveIdx = overrideWaveIndex ?? currentWaveIndex;
    const activeTags = waves[targetWaveIdx]?.questionTags || [];
    const currentUsed = usedQuestionIdsRef.current;

    let pool = questions.filter(
      (q) =>
        questionMatchesTags(q, activeTags) &&
        (!q.groupId || (q.order ?? 1) <= 1) &&
        (!q.id || !currentUsed.includes(q.id))
    );

    if (pool.length === 0 && questions.length > 0) {
      // Extended battle fallback: recycle questions for this wave's tags (except the current one)
      const waveStarters = questions.filter(
        (q) => questionMatchesTags(q, activeTags) && (!q.groupId || (q.order ?? 1) <= 1)
      );
      const recycled = waveStarters.length > 0
        ? waveStarters
        : questions.filter((q) => (!q.groupId || (q.order ?? 1) <= 1));
      const filtered = currentQuestion?.id ? recycled.filter((q) => q.id !== currentQuestion.id) : recycled;
      pool = filtered.length > 0 ? filtered : recycled;
    }

    if (pool.length === 0) return null;
    const picked = pool[Math.floor(Math.random() * pool.length)];

    if (picked.groupId) {
      const capturedIdentity = activeBattleIdentity;
      try {
        const siblings = await fetchGroupQuestions(picked.groupId, picked.id);
        if (!isBattleIdentityCurrent(activeBattleIdentityRef.current, capturedIdentity, resolutionGuardRef.current)) {
          return null;
        }
        setQuestionQueue(siblings);
      } catch (e) {
        if (!isBattleIdentityCurrent(activeBattleIdentityRef.current, capturedIdentity, resolutionGuardRef.current)) {
          return null;
        }
        console.error('Error fetching group questions:', e);
        setQuestionQueue([]);
      }
    } else {
      setQuestionQueue([]);
    }

    if (picked.id) {
      const nextUsed = currentUsed.includes(picked.id) ? currentUsed : [...currentUsed, picked.id];
      usedQuestionIdsRef.current = nextUsed;
      setUsedQuestionIds(nextUsed);
    }
    return picked;
  }, [currentWaveIndex, waves, questions, currentQuestion, fetchGroupQuestions, questionMatchesTags, activeBattleIdentity]);

  const advanceQuestion = useCallback(async (abandonCurrentGroup: boolean) => {
    const owned = activeBattleIdentity;
    if (!isBattleIdentityCurrent(activeBattleIdentityRef.current, owned, resolutionGuardRef.current)) return;
    if (resolutionGuardRef.current.isLocked()) return;
    if (foeHp <= 0) {
      // Check if there is another wave remaining in this encounter
      if (currentWaveIndex < waves.length - 1) {
        if (currentQIndex >= questions.length - 1) {
          handleLoss('You ran out of turns before defeating all waves!');
          return;
        }
        const nextWaveIdx = currentWaveIndex + 1;
        const nextWave = waves[nextWaveIdx];
        setCurrentWaveIndex(nextWaveIdx);
        setFoe(nextWave.foe);
        setFoeHp(nextWave.foe.maxHp);
        setSelectedChoice(null);
        setCombatEffect(null);
        setShowSubquestionMenu(false);
        setQuestionQueue([]);
        setCurrentQIndex((prev) => prev + 1);

        const drawn = await drawRandomQuestion(nextWaveIdx);
        if (!isBattleIdentityCurrent(activeBattleIdentityRef.current, owned, resolutionGuardRef.current)) {
          return;
        }
        if (!drawn) {
          handleLoss('No more questions available for the next wave!');
          return;
        }
        beginQuestion(drawn);
        setMsg(`Wave ${currentWaveIndex + 1} cleared! Wave ${nextWaveIdx + 1}: ${nextWave.foe.name} appears!`);
        setIsPaused(false);
        return;
      }

      handleWin();
      return;
    }
    if (playerHp <= 0) {
      handleLoss('You were defeated in battle!');
      return;
    }
    const skippedTurns = abandonCurrentGroup ? questionQueue.length : 0;
    if (currentQIndex + skippedTurns >= questions.length - 1) {
      handleLoss('You ran out of turns!');
      return;
    }

    setSelectedChoice(null);
    setCombatEffect(null);
    setShowSubquestionMenu(false);
    setMsg('');
    setCurrentQIndex((prev) => prev + skippedTurns + 1);

    if (abandonCurrentGroup) {
      setQuestionQueue([]);
    } else if (questionQueue.length > 0) {
      const [next, ...rest] = questionQueue;
      setQuestionQueue(rest);
      beginQuestion(next);
      setIsPaused(false);
      return;
    }

    const drawn = await drawRandomQuestion();
    if (!isBattleIdentityCurrent(activeBattleIdentityRef.current, owned, resolutionGuardRef.current)) {
      return;
    }
    if (!drawn) {
      handleLoss('No more questions available!');
      return;
    }
    beginQuestion(drawn);
    setIsPaused(false);
  }, [activeBattleIdentity, foeHp, currentWaveIndex, waves, playerHp, currentQIndex, questions.length, questionQueue, drawRandomQuestion, handleWin, handleLoss, beginQuestion]);

  const nextQuestion = useCallback(() => advanceQuestion(false), [advanceQuestion]);

  // Player fails a sub-question but chooses to keep going through the group's queue.
  const continueSubquestion = useCallback(() => {
    nextQuestion();
  }, [nextQuestion]);

  // Player fails a sub-question and gives up on the rest of the group.
  const abandonGroup = useCallback(() => {
    advanceQuestion(true);
  }, [advanceQuestion]);

  const handleAnswer = useCallback(
    async (
      choiceIndex: number,
      expectedInstanceId?: number,
      options?: { playerHpOverride?: number; prefixMessage?: string }
    ) => {
      const owned = activeBattleIdentity;
      if (!isBattleIdentityCurrent(activeBattleIdentityRef.current, owned, resolutionGuardRef.current)) return;
      if (isPaused || isEscaping || !currentQuestion || resolutionGuardRef.current.isLocked()) return;

      const resolution = resolveQuestionAction(timerStateRef.current, choiceIndex, Date.now(), {
        expectedInstanceId,
        isPaused,
      });

      if (!resolution.accepted || resolution.effectiveChoiceIndex === null) {
        if (resolution.reason === 'not_expired') {
          timerStateRef.current = resolution.state;
          setTimeLeft((prev) => (prev === resolution.displaySeconds ? prev : resolution.displaySeconds));
        }
        return;
      }

      // Mark resolved synchronously before any side effects (damage, durability, SFX, transitions).
      timerStateRef.current = resolution.state;
      escapeConfirmRef.current = null;
      pendingTimeoutPrefixRef.current = null;
      setShowEscapeConfirm(false);
      setTimeLeft((prev) => (prev === resolution.displaySeconds ? prev : resolution.displaySeconds));
      setIsQuestionResolved(true);
      setIsPaused(true);

      const effectiveChoiceIndex = resolution.effectiveChoiceIndex;
      setSelectedChoice(effectiveChoiceIndex);

      const correct = effectiveChoiceIndex === currentQuestion.correctIndex;

      // Apply combat wear using shared legacy-aware durability resolution (matched by instanceId).
      const sourceInventory =
        battleInventoryRef.current.length > 0
          ? battleInventoryRef.current
          : character?.inventory || [];
      const nextInventory = applyCombatDurabilityWear(sourceInventory, character?.equipment, gameItems, {
        correct,
      });
      battleInventoryRef.current = nextInventory;
      setBattleInventory(nextInventory);

      if (correct) {
        // Damage variable `x` strictly uses ORIGINAL question.timeLimit + xBonus
        // (independent of equipment time bonuses and encounter timeMultiplier).
        const x = calculateQuestionX(currentQuestion.timeLimit, battleStats.xBonus);
        const foeDamage = calculateDamageFromStats({
          a: battleStats.a,
          b: battleStats.b,
          c: battleStats.c,
          d: battleStats.d,
          k: battleStats.k,
          x,
        });
        const calculatedFoeHp = foeHp - foeDamage;
        const maxHp = foe?.maxHp || 50;
        const halfHp = maxHp * 0.5;

        // Check for special fight trigger: first time final wave foe is below 50% HP (or 0% from 1-hit KO)
        const isFinalWave = currentWaveIndex >= waves.length - 1;
        const shouldTriggerSpecial =
          Boolean(currentEncounter?.specialFightId) &&
          isFinalWave &&
          !specialFightTriggered &&
          (calculatedFoeHp <= halfHp || calculatedFoeHp <= 0);

        if (shouldTriggerSpecial) {
          // Keep foe alive at min 1 HP so handleWin doesn't execute before the special fight
          const clampedHp = Math.max(1, calculatedFoeHp);
          setFoeHp(clampedHp);
          setSpecialFightTriggered(true);
          setActiveSpecialFightId(currentEncounter!.specialFightId!);
          setMsg(`Correct! You dealt ${foeDamage} damage... BUT A SPECIAL TRIAL IS TRIGGERED!`);
          
          setCombatEffect({
            target: 'foe',
            amount: foeDamage,
            id: Date.now(),
            isCorrect: true,
          });
          playSfx('attack');
          setTimeout(() => playSfx('hit'), 140);

          // Allow the attack animation to play, then open special fight
          clearPendingSpecialFightTimer();
          specialFightTimeoutRef.current = setTimeout(() => {
            specialFightTimeoutRef.current = null;
            if (!isBattleIdentityCurrent(activeBattleIdentityRef.current, owned, resolutionGuardRef.current)) {
              return;
            }
            setIsPaused(true);
            setSpecialFightActive(true);
          }, 700);
        } else {
          const newFoeHp = Math.max(0, calculatedFoeHp);
          const hasMoreWaves = currentWaveIndex < waves.length - 1;
          setMsg(
            newFoeHp <= 0 && hasMoreWaves
              ? `Correct! You dealt ${foeDamage} damage and defeated ${foe?.name || 'this foe'}! Another foe awaits!`
              : `Correct! You dealt ${foeDamage} damage.`
          );
          setFoeHp(newFoeHp);
          setCombatEffect({
            target: 'foe',
            amount: foeDamage,
            id: Date.now(),
            isCorrect: true,
          });
          playSfx('attack');
          setTimeout(() => playSfx('hit'), 140);
        }
      } else {
        const playerDamage = foe?.attackDamage || 5;
        const effectivePlayerHp =
          options?.playerHpOverride !== undefined ? options.playerHpOverride : playerHp;
        const newPlayerHp = Math.max(0, effectivePlayerHp - playerDamage);
        const failText = effectiveChoiceIndex === -2
          ? `Turn skipped! The enemy dealt ${playerDamage} damage.`
          : effectiveChoiceIndex === -1
          ? `Time's up! The enemy dealt ${playerDamage} damage.`
          : `Incorrect! The enemy dealt ${playerDamage} damage.`;
        setMsg(options?.prefixMessage ? `${options.prefixMessage} ${failText}` : failText);
        setPlayerHp(newPlayerHp);
        setCombatEffect({
          target: 'player',
          amount: playerDamage,
          id: Date.now(),
          isCorrect: false,
        });
        playSfx('hit');

        // Only offer the "keep going / bail out" choice mid-way through a chained exercise if player survived.
        if (currentQuestion.groupId && questionQueue.length > 0 && newPlayerHp > 0 && foeHp > 0) {
          setShowSubquestionMenu(true);
        }
      }
    },
    [
      activeBattleIdentity,
      isPaused,
      isEscaping,
      currentQuestion,
      character?.equipment,
      character?.inventory,
      gameItems,
      foeHp,
      playerHp,
      battleStats,
      foe,
      questionQueue,
      playSfx,
      currentEncounter,
      specialFightTriggered,
      currentWaveIndex,
      waves.length,
      clearPendingSpecialFightTimer,
    ]
  );

  useEffect(() => {
    handleAnswerRef.current = (
      choiceIndex: number,
      expectedInstanceId?: number,
      options?: { playerHpOverride?: number; prefixMessage?: string }
    ) => {
      void handleAnswer(choiceIndex, expectedInstanceId, options);
    };
  }, [handleAnswer]);

  const handleStartEncounter = useCallback(
    (encounter: EncounterDoc) => {
      if (
        mode === 'sync_error' ||
        mode === 'save_error' ||
        mode === 'stale_run' ||
        mode === 'ownership_lost' ||
        mode === 'checking_result' ||
        battleStartInFlightRef.current
      ) {
        return;
      }
      if (!user || !character) {
        return;
      }
      if (character.hp <= 0) {
        setMsg('You must heal before starting a new battle!');
        return;
      }

      const startGen = ++battleGenerationRef.current;
      battleStartInFlightRef.current = true;
      setIsBattleOver(false);

      const setupBattle = async (enc: EncounterDoc) => {
        setIsLoading(true);
        setMsg('');
        try {
          const waveConfigs = getEncounterWaveConfigs(enc);
          if (waveConfigs.length === 0) {
            setMsg('Encounter has no foe assigned.');
            setMode('lobby');
            return;
          }

          const encounterTags =
            enc.questionTags && enc.questionTags.length > 0
              ? enc.questionTags
              : enc.questionTag
              ? [enc.questionTag]
              : [];

          // Load every wave's foe in order
          const loadedFoes = await Promise.all(
            waveConfigs.map(async (w) => {
              const cached = foes[w.foeId];
              if (cached) return { ...cached, id: cached.id || w.foeId };
              const fetched = await getDoc<FoeDoc>('foes', w.foeId);
              return fetched ? { ...fetched, id: fetched.id || w.foeId } : null;
            })
          );

          const missingIndex = loadedFoes.findIndex((f) => !f);
          if (missingIndex !== -1) {
            setMsg(`Foe with ID '${waveConfigs[missingIndex].foeId}' not found.`);
            setMode('lobby');
            return;
          }

          const resolvedWaves: ResolvedBattleWave[] = waveConfigs.map((w, idx) => ({
            foe: loadedFoes[idx] as FoeDoc,
            questionTags:
              w.questionTags && w.questionTags.length > 0
                ? w.questionTags
                : encounterTags,
          }));

          // Fetch unique union of all question tags across the encounter & all waves
          const allTagsSet = new Set<string>();
          encounterTags.forEach((t) => allTagsSet.add(t));
          resolvedWaves.forEach((rw) => rw.questionTags.forEach((t) => allTagsSet.add(t)));
          const allTags = Array.from(allTagsSet);

          let questionData: QuestionDoc[] = [];
          if (allTags.length > 0) {
            const seenIds = new Set<string>();
            for (let i = 0; i < allTags.length; i += 30) {
              const chunk = allTags.slice(i, i + 30);
              const questionsQuery = query(
                collection(db, 'questions'),
                where('tags', 'array-contains-any', chunk)
              );
              const questionSnap = await getFirebaseDocs(questionsQuery);
              questionSnap.docs.forEach((d) => {
                if (!seenIds.has(d.id)) {
                  seenIds.add(d.id);
                  questionData.push({ ...d.data(), id: d.id } as QuestionDoc);
                }
              });
            }
          }

          if (enc.shuffleQuestions) {
            for (let i = questionData.length - 1; i > 0; i--) {
              const j = Math.floor(Math.random() * (i + 1));
              [questionData[i], questionData[j]] = [
                questionData[j],
                questionData[i],
              ];
            }
          }

          const wave1Tags = resolvedWaves[0].questionTags;
          const starterPool = questionData.filter(
            (q) =>
              questionMatchesTags(q, wave1Tags) &&
              (!q.groupId || (q.order ?? 1) <= 1)
          );
          const starter =
            starterPool.length > 0
              ? starterPool[Math.floor(Math.random() * starterPool.length)]
              : null;

          if (questionData.length === 0 || !starter) {
            const errorMsg =
              questionData.length === 0
                ? `No questions found for tags: ${allTags.join(', ')}.`
                : 'No valid starting questions found for Wave 1 (check tags/groupId/order setup).';
            setMsg(errorMsg);
            setMode('lobby');
            return;
          }

          let starterQueue: QuestionDoc[] = [];
          if (starter.groupId) {
            try {
              starterQueue = await fetchGroupQuestions(starter.groupId, starter.id);
            } catch (e) {
              console.error('Error fetching group questions:', e);
            }
          }

          const encounterId = enc.id || '';
          if (!encounterId) {
            setMsg('Encounter is missing an identifier.');
            setMode('lobby');
            return;
          }

          const battleId = generateBattleId();
          const expectedRunId = normalizeRunId(character.runId);
          const acquireBox: { current: AcquireBattleLockOutcome | null } = { current: null };

          let acquireRes;
          try {
            acquireRes = await updateCharacterIfRunMatches<
              Extract<AcquireBattleLockOutcome, { ok: true }>['result']
            >(user.uid, expectedRunId, (currentData) => {
              const step = buildAcquireBattleLockTransaction(currentData, {
                battleId,
                encounterId,
                expectedRunId,
                serverTimestamp: () => serverTimestamp(),
                nowMs: Date.now(),
              });
              acquireBox.current = step;
              return step.ok ? { data: step.data, result: step.result } : null;
            });
          } catch (lockErr) {
            if (isStaleRunError(lockErr)) {
              enterStaleRunMode();
              return;
            }
            console.error('Error acquiring battle lock:', lockErr);
            setMsg(BATTLE_LOCK_VERIFY_ERROR_MSG);
            setMode('lobby');
            return;
          }

          if (battleGenerationRef.current !== startGen) {
            if (acquireRes.applied && acquireRes.result) {
              await releaseBattleLockIfOwned({
                battleId: acquireRes.result.battleId,
                runId: acquireRes.result.runId,
              });
            }
            return;
          }

          if (!acquireRes.applied || !acquireRes.result) {
            const rejected =
              acquireBox.current && !acquireBox.current.ok ? acquireBox.current : null;
            setMsg(rejected?.message || BATTLE_LOCK_VERIFY_ERROR_MSG);
            setMode('lobby');
            return;
          }

          const acquired = acquireRes.result;

          // Start a fresh resolution session for this new battle/retry so prior
          // completed or late-resolving operations cannot collide with it.
          const newSessionId = resolutionGuardRef.current.startNewBattle();
          const authoritativeChar = acquired.characterSnapshot;
          const startingInventory = authoritativeChar.inventory || [];
          const newIdentity: ImmutableBattleIdentity = {
            uid: user.uid,
            battleId: acquired.battleId,
            runId: acquired.runId,
            encounterId: acquired.encounterId,
            sessionId: newSessionId,
            initialGiftInstanceIds: extractGmGiftInstanceIds(startingInventory),
          };
          activeBattleIdentityRef.current = newIdentity;
          setActiveBattleIdentity(newIdentity);

          let enteredIntro = false;
          try {
            // Strictly use the authoritative character snapshot read inside the lock transaction.
            setCharacter(authoritativeChar);
            battleInventoryRef.current = startingInventory;
            setBattleInventory(startingInventory);
            clearPendingSpecialFightTimer();
            resetBattleConsumedState();
            pendingResolutionRef.current = null;
            uncertainBattleRef.current = null;
            escapeConfirmRef.current = null;
            setActiveEscapeConfirm(null);
            pendingTimeoutPrefixRef.current = null;
            setShowEscapeConfirm(false);
            setPendingSaveOutcome(null);
            setIsRetryingSave(false);
            setSaveRetryFailed(false);
            setIsCheckingBattleResult(false);
            setBattleResultCheckFailed(false);
            setPostWriteSyncOutcome(null);
            setIsSyncingCharacter(false);
            setSyncCharacterFailed(false);
            setPostWriteLossReason('');
            setPostWriteEscapeSessionId(null);
            setVictoryWithoutDetails(false);
            setIsQuestionResolved(false);
            setIsResolvingBattle(false);
            setResolvingOutcome(null);
            setIsEscaping(false);
            setFightAgainBlocked(false);

            const startingEffectiveMaxHp = calculateEffectiveBattleStats(
              authoritativeChar,
              startingInventory,
              gameItems
            ).maxHp;

            setWaves(resolvedWaves);
            setCurrentWaveIndex(0);
            setFoe(resolvedWaves[0].foe);
            setQuestions(questionData);
            setCurrentEncounter(enc);
            setFoeHp(resolvedWaves[0].foe.maxHp);
            setPlayerHp(clampHpToEffectiveMax(authoritativeChar.hp, startingEffectiveMaxHp));

            setCurrentQIndex(0);
            setQuestionQueue(starterQueue);
            const initialUsed = starter.id ? [starter.id] : [];
            usedQuestionIdsRef.current = initialUsed;
            setUsedQuestionIds(initialUsed);
            setShowSubquestionMenu(false);
            setIsPaused(false);
            setSelectedChoice(null);
            setCombatEffect(null);
            setSpecialFightActive(false);
            setSpecialFightTriggered(false);
            setActiveSpecialFightId(null);
            setIsPhase2(false);
            beginQuestion(starter, {
              encounter: enc,
              inventory: startingInventory,
              equipment: authoritativeChar.equipment,
              isPhase2: false,
            });
            setLevelUpData(null);
            setLootDrops([]);
            setSkillGains(null);
            setEarnedPkmReward(null);
            setLevelUpPkmRewards([]);
            setMode('intro');
            enteredIntro = true;
          } catch (postAcquireError) {
            if (!enteredIntro) {
              if (activeBattleIdentityRef.current?.battleId === newIdentity.battleId) {
                activeBattleIdentityRef.current = null;
                setActiveBattleIdentity(null);
              }
              await releaseBattleLockIfOwned({
                battleId: acquired.battleId,
                runId: acquired.runId,
              });
            }
            throw postAcquireError;
          }
        } catch (error) {
          if (battleGenerationRef.current !== startGen) {
            return;
          }
          console.error('Error setting up battle:', error);
          setMsg('An error occurred preparing for battle.');
          setMode('lobby');
        } finally {
          if (battleGenerationRef.current === startGen) {
            battleStartInFlightRef.current = false;
            setIsLoading(false);
          }
        }
      };

      void setupBattle(encounter);
    },
    [
      mode,
      user,
      character,
      setCharacter,
      gameItems,
      fetchGroupQuestions,
      foes,
      questionMatchesTags,
      beginQuestion,
      clearPendingSpecialFightTimer,
      resetBattleConsumedState,
      enterStaleRunMode,
      releaseBattleLockIfOwned,
    ]
  );

  useEffect(() => {
    handleStartEncounterRef.current = handleStartEncounter;
  }, [handleStartEncounter]);

  const handleSpecialFightComplete = useCallback(
    async (result: { success: boolean; message?: string }) => {
      const owned = activeBattleIdentity;
      if (!isBattleIdentityCurrent(activeBattleIdentityRef.current, owned, resolutionGuardRef.current)) return;
      if (resolutionGuardRef.current.isLocked()) return;

      setSpecialFightActive(false);

      const answeredQuestionId = currentQuestion?.id;
      if (answeredQuestionId) {
        const nextUsed = usedQuestionIdsRef.current.includes(answeredQuestionId)
          ? usedQuestionIdsRef.current
          : [...usedQuestionIdsRef.current, answeredQuestionId];
        usedQuestionIdsRef.current = nextUsed;
        setUsedQuestionIds(nextUsed);
      }

      const nextPhase2 = result.success ? true : isPhase2;
      if (result.success) {
        // Foe recovers full HP and enters Phase 2!
        if (foe) {
          setFoeHp(foe.maxHp);
        }
        setIsPhase2(true);
        const speedBonus = resolvePhase2SpeedPercent(currentEncounter?.phase2TimeSpeedPercent);
        setMsg(`⚡ PHASE 2 AWAKENED! ${foe?.name || 'The foe'} fully restored HP! Question timer is now ${speedBonus}% faster!`);
        playSfx('attack');
      } else {
        // Penalty on fail: lose 30% of max HP
        const penalty = Math.max(10, Math.floor((battleStats.maxHp || 100) * 0.3));
        const newPlayerHp = Math.max(0, playerHp - penalty);
        setPlayerHp(newPlayerHp);
        setMsg(`The special trial overwhelmed you for -${penalty} HP!`);
        if (newPlayerHp <= 0) {
          handleLoss('You were defeated by the special trial!');
          return;
        }
      }

      // CRITICAL: Advance past the question answered right before the special battle so it is NEVER asked again!
      setSelectedChoice(null);
      setCombatEffect(null);
      setShowSubquestionMenu(false);
      setCurrentQIndex((prev) => prev + 1);

      if (questionQueue.length > 0) {
        const [next, ...rest] = questionQueue;
        setQuestionQueue(rest);
        beginQuestion(next, { isPhase2: nextPhase2 });
        setIsPaused(false);
      } else {
        // Draw a fresh question from pool, excluding the answered question
        const drawn = await drawRandomQuestion();
        if (!isBattleIdentityCurrent(activeBattleIdentityRef.current, owned, resolutionGuardRef.current)) {
          return;
        }
        if (drawn && drawn.id !== answeredQuestionId) {
          beginQuestion(drawn, { isPhase2: nextPhase2 });
          setIsPaused(false);
        } else {
          // Fallback: Pick any starter question for this wave whose id is not answeredQuestionId
          const activeTags = waves[currentWaveIndex]?.questionTags || [];
          const waveFallback = questions.filter(
            (q) =>
              questionMatchesTags(q, activeTags) &&
              (!q.groupId || (q.order ?? 1) <= 1) &&
              q.id !== answeredQuestionId
          );
          const fallbackPool =
            waveFallback.length > 0
              ? waveFallback
              : questions.filter(
                  (q) => (!q.groupId || (q.order ?? 1) <= 1) && q.id !== answeredQuestionId
                );
          if (fallbackPool.length > 0) {
            const picked = fallbackPool[Math.floor(Math.random() * fallbackPool.length)];
            if (picked.id) {
              const nextUsed = usedQuestionIdsRef.current.includes(picked.id)
                ? usedQuestionIdsRef.current
                : [...usedQuestionIdsRef.current, picked.id];
              usedQuestionIdsRef.current = nextUsed;
              setUsedQuestionIds(nextUsed);
            }
            beginQuestion(picked, { isPhase2: nextPhase2 });
            setIsPaused(false);
          } else {
            setIsPaused(false);
          }
        }
      }
    },
    [
      activeBattleIdentity,
      foe,
      currentEncounter,
      battleStats.maxHp,
      playSfx,
      playerHp,
      currentQuestion,
      questionQueue,
      drawRandomQuestion,
      questions,
      waves,
      currentWaveIndex,
      questionMatchesTags,
      handleLoss,
      isPhase2,
      beginQuestion,
    ]
  );

  useEffect(() => {
    const encounterId = searchParams.get('id');
    
    if (
      mode === 'win' ||
      mode === 'lose' ||
      mode === 'battle' ||
      mode === 'intro' ||
      mode === 'save_error' ||
      mode === 'sync_error' ||
      mode === 'stale_run' ||
      mode === 'ownership_lost' ||
      mode === 'checking_result' ||
      battleStartInFlightRef.current ||
      pendingResolutionRef.current !== null
    ) {
      return;
    }

    if (encounterId && encounters.length > 0 && character) {
      const selectedEncounter = encounters.find((e) => e.id === encounterId);
      if (selectedEncounter) {
        handleStartEncounter(selectedEncounter);
      } else {
        setMsg("The battle you were looking for doesn't exist!");
      }
    }
  }, [searchParams, encounters, character, handleStartEncounter, mode]);

  useEffect(() => {
    if (mode !== 'battle' || isPaused || currentQuestionKey === 0 || specialFightActive) {
      return;
    }

    const speedMultiplier = resolveClockSpeedMultiplier(
      isPhase2,
      currentEncounter?.phase2TimeSpeedPercent
    );
    const tickIntervalMs = Math.max(100, Math.round(500 / speedMultiplier));

    // Resume from wall clock without resetting elapsed time or restarting on unrelated renders.
    timerStateRef.current = resumeQuestionTimer(
      timerStateRef.current,
      Date.now(),
      speedMultiplier
    );

    const boundIdentity = activeBattleIdentityRef.current;

    if (timerStateRef.current.timedOut && !timerStateRef.current.answered) {
      if (!isBattleIdentityCurrent(activeBattleIdentityRef.current, boundIdentity, resolutionGuardRef.current)) {
        return;
      }
      const prefixMessage = pendingTimeoutPrefixRef.current || undefined;
      pendingTimeoutPrefixRef.current = null;
      setTimeLeft(0);
      handleAnswerRef.current(
        -1,
        timerStateRef.current.instanceId,
        prefixMessage ? { prefixMessage } : undefined
      );
      return;
    }

    const checkTime = () => {
      if (!isBattleIdentityCurrent(activeBattleIdentityRef.current, boundIdentity, resolutionGuardRef.current)) {
        return false;
      }
      const result = syncQuestionTimer(timerStateRef.current, Date.now());
      timerStateRef.current = result.state;
      setTimeLeft((prev) => (prev === result.displaySeconds ? prev : result.displaySeconds));

      if (result.justTimedOut) {
        // Resolve synchronously bound to this exact question instance (no setTimeout race window).
        handleAnswerRef.current(-1, result.state.instanceId);
        return false;
      }
      return !result.state.timedOut && !result.state.answered;
    };

    const interval = setInterval(() => {
      if (!checkTime()) {
        clearInterval(interval);
      }
    }, tickIntervalMs);

    const handleVisibilityChange = () => {
      if (typeof document !== 'undefined' && !document.hidden) {
        if (!checkTime()) {
          clearInterval(interval);
        }
      }
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }

    return () => {
      clearInterval(interval);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
      const paused = pauseQuestionTimer(timerStateRef.current, Date.now());
      timerStateRef.current = paused.state;
      setTimeLeft((prev) => (prev === paused.displaySeconds ? prev : paused.displaySeconds));
    };
  }, [
    mode,
    isPaused,
    currentQuestionKey,
    isPhase2,
    currentEncounter?.phase2TimeSpeedPercent,
    specialFightActive,
  ]);

  const handleStartBattle = () => setMode('battle');

  const skipQuestion = () => handleAnswer(-2);

  const hasPendingOutcomeStory = Boolean(
    postBattleStory.status === 'fetching' ||
    postBattleStory.status === 'ready' ||
    postBattleStory.status === 'playing' ||
    postBattleStory.status === 'save_error' ||
    postBattleStory.queue.active ||
    postBattleStory.failedQueries.length > 0
  );

  const isPostBattleNavigationLocked = isPostBattleNavigationDisabled(postBattleStory);

  const handleFightAgain = () => {
    if (
      mode === 'sync_error' ||
      mode === 'save_error' ||
      mode === 'stale_run' ||
      mode === 'ownership_lost' ||
      mode === 'checking_result' ||
      fightAgainBlocked ||
      battleStartInFlightRef.current ||
      isPostBattleNavigationDisabled(postBattleStoryRef.current)
    ) {
      return;
    }
    const decision = resolvePostBattleNavigationRequest(postBattleStoryRef.current, 'fight_again');
    updatePostBattleStory(decision.snapshot);
    if (decision.action !== 'fight_again') {
      return;
    }
    executePostBattleNavigation('fight_again');
  };

  const executeEscape = async (confirmContext?: EscapeConfirmContext | null) => {
    const owned = activeBattleIdentity;
    if (!isBattleIdentityCurrent(activeBattleIdentityRef.current, owned, resolutionGuardRef.current)) return;
    if (resolutionGuardRef.current.isLocked() || isEscaping || !owned) return;

    const boundConfirmContext = confirmContext !== undefined ? confirmContext : null;

    if (!user || !character) {
      if (matchesEscapeConfirmContext(escapeConfirmRef.current, boundConfirmContext)) {
        clearEscapeConfirm();
        setMsg(ESCAPE_SAVE_ERROR_MSG);
      }
      return;
    }

    const nowMs = Date.now();
    const sourceInventory =
      battleInventoryRef.current.length > 0 ? battleInventoryRef.current : battleInventory;
    const resolutionCharacter = { ...character, runId: owned.runId ?? undefined };
    const timerBeforeEscape = timerStateRef.current;
    let pausedTimerForRecovery = timerBeforeEscape;

    terminalResolutionInFlightRef.current = true;
    let result;
    try {
      result = await runTerminalEscapeResolution({
        guard: resolutionGuardRef.current,
        character: resolutionCharacter,
        battleInventory: sourceInventory,
        consumedPotionInstanceIds:
          consumedPotionIdsRef.current.size > 0
            ? Array.from(consumedPotionIdsRef.current)
            : consumedPotionInstanceIds,
        playerHp,
        battleId: owned.battleId,
        initialGiftInstanceIds: owned.initialGiftInstanceIds,
        requireOwnership: true,
        validation: {
          guard: resolutionGuardRef.current,
          confirmContext: boundConfirmContext,
          activeConfirmContext: escapeConfirmRef.current,
          timerState: timerStateRef.current,
          nowMs,
          playerHp,
          mode,
          isBattleOver,
          expectedBattleId: owned.battleId,
        },
        persist: unownedPersistForbidden,
        persistWithLock: persistBattleResolutionAtomically,
        onBeforePersist: (_payload, validation) => {
          const paused = pauseQuestionTimer(
            validation ? validation.timerState : timerStateRef.current,
            nowMs
          );
          pausedTimerForRecovery = paused.state;
          timerStateRef.current = paused.state;
          setTimeLeft((prev) => (prev === paused.displaySeconds ? prev : paused.displaySeconds));
          clearEscapeConfirm();
          setShowInventory(false);
          setIsPaused(true);
          setIsResolvingBattle(true);
          setResolvingOutcome('escape');
          setMsg('');
        },
        onCommitted: (payload, sessionId) => {
          if (!isBattleIdentityCurrent(activeBattleIdentityRef.current, owned, resolutionGuardRef.current)) {
            return;
          }
          setCharacter((prev) =>
            prev
              ? { ...prev, hp: payload.playerHp, inventory: payload.finalInventory }
              : null
          );
          battleInventoryRef.current = payload.finalInventory;
          setBattleInventory(payload.finalInventory);
          clearBattleOwnership(owned.battleId);
          clearPendingSpecialFightTimer();
          resetBattleConsumedState();
          setIsResolvingBattle(false);
          setResolvingOutcome(null);
          setMsg(BATTLE_ESCAPE_CONFIRMED_MSG);
          setFightAgainBlocked(false);
          setIsEscaping(true);
          setIsBattleOver(true);

          escapeRedirectTimerRef.current = setTimeout(() => {
            escapeRedirectTimerRef.current = null;
            if (!resolutionGuardRef.current.isActiveSession(sessionId)) return;
            const dest = buildReturnMapUrl();
            router.push(dest);
          }, 2000);
        },
        onAlreadyResolved: (_payload, sessionId, meta) => {
          if (!resolutionGuardRef.current.isActiveSession(owned.sessionId)) return;
          const confirmedOutcome = meta?.confirmedOutcome ?? 'escape';
          void recoverAuthoritativeResolution(
            owned,
            {
              battleId: owned.battleId,
              runId: owned.runId,
              outcome: confirmedOutcome,
              resolvedAt: null,
            },
            {
              escapeSessionId: sessionId,
            }
          );
        },
        onOwnershipLost: () => {
          enterOwnershipLostMode(owned.battleId);
        },
        onError: (error) => {
          if (!isBattleIdentityCurrent(activeBattleIdentityRef.current, owned, resolutionGuardRef.current)) {
            return;
          }
          console.error('Error saving escape:', error);
          setIsResolvingBattle(false);
          setResolvingOutcome(null);
          // Do not resume battle until Firestore confirms whether escape committed.
          void verifyUncertainBattleResult({
            identity: owned,
            kind: 'escape',
            escapeSessionId: owned.sessionId,
            timerStateSnapshot: pausedTimerForRecovery,
          });
        },
        onStaleRun: () => {
          enterStaleRunMode(owned.battleId);
        },
        onLocalError: (error, _payload, sessionId) => {
          if (!resolutionGuardRef.current.isActiveSession(owned.sessionId)) return;
          console.error('Post-write local error during escape:', error);
          clearBattleOwnership(owned.battleId);
          void recoverCharacterAfterCommittedWrite('escape', {
            escapeSessionId: sessionId,
            expectedRunId: owned.runId,
          });
        },
      });
    } finally {
      terminalResolutionInFlightRef.current = false;
    }

    const isStaleRejection =
      result.reason === 'stale_confirmation' ||
      result.reason === 'stale_session' ||
      result.reason === 'stale_question';

    if (
      !result.executed &&
      result.validation?.shouldTriggerTimeout &&
      !isStaleRejection &&
      isBattleIdentityCurrent(activeBattleIdentityRef.current, owned, resolutionGuardRef.current) &&
      matchesEscapeConfirmContext(escapeConfirmRef.current, boundConfirmContext)
    ) {
      clearEscapeConfirm();
      timerStateRef.current = result.validation.timerState;
      setTimeLeft(0);
      handleAnswerRef.current(-1, result.validation.timerState.instanceId);
    } else if (
      !result.executed &&
      result.reason &&
      result.reason !== 'already_pending' &&
      result.reason !== 'already_resolved' &&
      !isStaleRejection &&
      isBattleIdentityCurrent(activeBattleIdentityRef.current, owned, resolutionGuardRef.current)
    ) {
      clearEscapeConfirm();
    }
  };

  const usePotion = (item: InventoryItem) => {
    const owned = activeBattleIdentity;
    if (
      !user ||
      !character ||
      !isBattleIdentityCurrent(activeBattleIdentityRef.current, owned, resolutionGuardRef.current) ||
      mode !== 'battle' ||
      isBattleOver ||
      resolutionGuardRef.current.isLocked() ||
      specialFightActive ||
      !currentQuestion ||
      !gameItems[item.itemId] ||
      isPaused ||
      isEscaping
    ) {
      return;
    }

    // Verify instance exists in active inventory and has not already been consumed.
    const activeInventory =
      battleInventoryRef.current.length > 0 ? battleInventoryRef.current : character.inventory || [];
    if (!activeInventory.some((inv) => inv.instanceId === item.instanceId)) return;
    if (consumedPotionIdsRef.current.has(item.instanceId)) return;

    // Atomically sync the active question timer BEFORE consuming any potion/consumable.
    const nowMs = Date.now();
    const timerCheck = validateActiveQuestionForConsumable(timerStateRef.current, nowMs);
    timerStateRef.current = timerCheck.state;
    setTimeLeft((prev) => (prev === timerCheck.displaySeconds ? prev : timerCheck.displaySeconds));

    if (!timerCheck.allowed) {
      if (timerCheck.expired) {
        handleAnswerRef.current(-1, timerCheck.state.instanceId);
      }
      return;
    }

    const potion = gameItems[item.itemId];
    const s = potion.stats || {};
    const hasBuffs = itemHasCombatBuffs(potion);

    // If potion ONLY heals (no buffs) and HP is already full, block it.
    // If it has ANY combat buff (e.g. Green Potion + Focus or time consumable), allow drinking at full HP!
    if (!hasBuffs && playerHp >= battleStats.maxHp) {
      setMsg('HP is already full.');
      setTimeout(() => setMsg(''), 2000);
      return;
    }

    // Validate & compute time consumable against the same timestamp before marking consumed.
    let addedTimeSeconds = 0;
    let timeExhaustedClock = false;
    let nextTimerState = timerCheck.state;
    let nextDisplaySeconds = timerCheck.displaySeconds;
    if (s.time?.flat || s.time?.mult) {
      const timeResult = applyTimeConsumableToActiveQuestion(
        timerCheck.state,
        { flatSeconds: s.time?.flat, multFactor: s.time?.mult },
        nowMs
      );
      if (!timeResult.applied) {
        timerStateRef.current = timeResult.state;
        setTimeLeft((prev) => (prev === timeResult.displaySeconds ? prev : timeResult.displaySeconds));
        if (timeResult.expired) {
          handleAnswerRef.current(-1, timeResult.state.instanceId);
        }
        return;
      }
      nextTimerState = timeResult.state;
      addedTimeSeconds = timeResult.addedSeconds;
      nextDisplaySeconds = timeResult.displaySeconds;
      timeExhaustedClock = timeResult.expired;
    }

    // Mark consumed synchronously before updating React state.
    consumedPotionIdsRef.current.add(item.instanceId);

    const healAmount = calculatePotionHealAmount(potion, battleStats.maxHp);
    const maxHpPctBonus = getFactorPercentBonus(s.maxHp?.mult);
    const nextMaxHp =
      s.maxHp?.flat || maxHpPctBonus
        ? calculateEffectiveBattleStats(character, battleInventoryRef.current, gameItems, {
            a: combatBuffs.a + (s.a || 0),
            b: combatBuffs.b + (s.b || 0),
            c: combatBuffs.c + (s.c || 0),
            d: combatBuffs.d + (s.d || 0),
            xBonus: combatBuffs.xBonus + (s.xBonus || 0),
            kBonus: combatBuffs.kBonus + (s.damage?.mult || 0),
            maxHpFlat: combatBuffs.maxHpFlat + (s.maxHp?.flat || 0),
            maxHpPctBonus: combatBuffs.maxHpMult + maxHpPctBonus,
          }).maxHp
        : battleStats.maxHp;

    const newHp = Math.min(nextMaxHp, playerHp + healAmount);

    // Temporary, combat-only state: nothing is written to Firestore or to the
    // persisted character until the battle is consolidated (win/loss).
    setPlayerHp(newHp);

    // Cumulative combat stat buffs (Focus D stacks without limit).
    // Time consumables intentionally apply ONLY to the active question, never combatBuffs.
    const hasPersistentBattleStats = Boolean(
      s.a || s.b || s.c || s.d || s.xBonus || s.damage?.mult || s.maxHp?.flat || maxHpPctBonus
    );
    if (hasPersistentBattleStats) {
      setCombatBuffs((prev) => ({
        a: prev.a + (s.a || 0),
        b: prev.b + (s.b || 0),
        c: prev.c + (s.c || 0),
        d: prev.d + (s.d || 0),
        xBonus: prev.xBonus + (s.xBonus || 0),
        kBonus: prev.kBonus + (s.damage?.mult || 0),
        timeFlat: prev.timeFlat,
        timeMult: prev.timeMult,
        maxHpFlat: prev.maxHpFlat + (s.maxHp?.flat || 0),
        maxHpMult: prev.maxHpMult + maxHpPctBonus,
      }));
    }

    if (s.time?.flat || s.time?.mult) {
      timerStateRef.current = nextTimerState;
      setTimeLeft(nextDisplaySeconds);
    }

    setConsumedPotionInstanceIds((prev) =>
      prev.includes(item.instanceId) ? prev : [...prev, item.instanceId]
    );
    setShowInventory(false);

    // Construct clear summary message of applied buffs and heal
    const buffList: string[] = [];
    if (healAmount > 0) buffList.push(`+${healAmount} HP`);
    if (s.d) buffList.push(`Focus (D) ${s.d > 0 ? '+' : ''}${s.d}`);
    if (s.c) buffList.push(`C ${s.c > 0 ? '+' : ''}${s.c}`);
    if (s.b) buffList.push(`B ${s.b > 0 ? '+' : ''}${s.b}`);
    if (s.a) buffList.push(`A ${s.a > 0 ? '+' : ''}${s.a}`);
    if (s.xBonus) buffList.push(`Difficulty (x) +${s.xBonus}`);
    if (s.damage?.mult) buffList.push(`Damage (k) +${Math.round(s.damage.mult * 100)}%`);
    if (s.maxHp?.flat) buffList.push(`+${s.maxHp.flat} Max HP`);
    if (maxHpPctBonus) buffList.push(`+${Math.round(maxHpPctBonus * 100)}% Max HP`);
    if (addedTimeSeconds !== 0) {
      buffList.push(`${addedTimeSeconds > 0 ? '+' : ''}${addedTimeSeconds}s Question Time`);
    }

    const summary = buffList.length > 0 ? buffList.join(', ') : 'Restored health';
    const drinkMessage = `🧪 Drank ${potion.name}! (${summary})`;

    // If a valid consumable reduced remaining clock time to 0, resolve timeout immediately
    // using the freshly computed playerHp so neither heal, consumption, wear, nor attack is lost.
    if (timeExhaustedClock) {
      void handleAnswer(-1, nextTimerState.instanceId, {
        playerHpOverride: newHp,
        prefixMessage: drinkMessage,
      });
      return;
    }

    setMsg(drinkMessage);
    setTimeout(() => setMsg(''), 3000);
  };

  return {
    mode,
    isLoading,
    msg,
    character,
    currentEncounter,
    waves,
    currentWaveIndex,
    foe,
    questions,
    currentQuestion,
    answerOrder,
    questionQueue,
    abandonGroupTurnCost: questionQueue.length,
    showSubquestionMenu,
    currentQIndex,
    playerHp,
    playerMaxHp: battleStats.maxHp,
    foeHp,
    timeLeft,
    totalTime,
    isPaused,
    isEscaping,
    isQuestionResolved,
    isResolvingBattle,
    resolvingOutcome,
    pendingSaveOutcome,
    isRetryingSave,
    saveRetryFailed,
    handleRetryPendingSave,
    postWriteSyncOutcome,
    isSyncingCharacter,
    syncCharacterFailed,
    handleRetryCharacterSync,
    selectedChoice,
    gameItems,
    availableInventory,
    showInventory,
    setShowInventory,
    showEscapeConfirm,
    activeEscapeConfirm,
    cancelEscapeConfirm,
    setShowEscapeConfirm: handleSetShowEscapeConfirm,
    levelUpData,
    lootDrops,
    lootItems,
    claimedManualStoryRewards,
    xpReward,
    goldReward,
    skillGains,
    handleStartEncounter,
    handleStartBattle,
    handleAnswer,
    nextQuestion,
    continueSubquestion,
    abandonGroup,
    skipQuestion,
    executeEscape,
    usePotion,
    handleFightAgain,
    handleReturnToMap,
    combatEffect,
    battleInventory,
    specialFightActive,
    activeSpecialFightId,
    isPhase2,
    handleSpecialFightComplete,
    combatBuffs,
    earnedPkmReward,
    levelUpPkmRewards,
    fightAgainBlocked,
    hasPendingOutcomeStory,
    isPostBattleNavigationLocked,
    isCheckingPostBattleStory:
      postBattleStory.status === 'fetching' && postBattleStory.pendingNavigation !== null,
    isPostBattleStoryFetchError:
      postBattleStory.status === 'fetch_error' && postBattleStory.pendingNavigation !== null,
    postBattleStoryFetchErrorMsg: postBattleStory.errorMessage,
    activePostBattleStory:
      postBattleStory.status === 'playing' || postBattleStory.status === 'save_error'
        ? postBattleStory.queue.active
        : null,
    postBattleStorySaveError:
      postBattleStory.status === 'save_error' ? postBattleStory.errorMessage : '',
    handleCompletePostBattleStory,
    handleSkipErroredPostBattleStory,
    handleRetryPostBattleStoryFetch,
    handleContinueWithoutPostBattleStory,
    victoryWithoutDetails,
    isCheckingBattleResult,
    battleResultCheckFailed,
    handleCheckBattleResult,
  };
}
