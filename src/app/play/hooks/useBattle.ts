
import { useEffect, useState, useMemo, useCallback, useRef } from 'react';
import { User } from 'firebase/auth';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  Character,
  EncounterDoc,
  FoeDoc,
  QuestionDoc,
  GameItem,
  InventoryItem,
  PkmAchievementEntry,
} from '@/types/game';
import { getDoc, updateDoc, db } from '@/lib/firebase';
import { arrayUnion, collection, getDocs as getFirebaseDocs, query, where, orderBy, increment } from 'firebase/firestore';
import { useAudio } from '@/context/AudioContext';
import { generatePkmRewardCode, ensureAchievementLogItem, getMissingLevelMilestoneAchievements } from '@/lib/pkm';
import { getEncounterWaveConfigs, resolveEncounterDisplay } from '@/lib/encounterDisplay';
import {
  applyCombatDurabilityWear,
  calculateDamageFromStats,
  calculateEffectiveBattleStats,
  calculateEffectiveQuestionTime,
  calculateEquipmentTimeModifiers,
  calculatePotionHealAmount,
  calculateQuestionX,
  clampHpToEffectiveMax,
  createInventoryItemInstance,
  getFactorPercentBonus,
  itemHasCombatBuffs,
} from '@/lib/gameStats';
import {
  mergePkmAchievements,
  resolveExperienceProgression,
} from '@/lib/levelProgression';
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

  const [mode, setMode] = useState('lobby');
  const [currentEncounter, setCurrentEncounter] = useState<EncounterDoc | null>(null);
  const [waves, setWaves] = useState<ResolvedBattleWave[]>([]);
  const [currentWaveIndex, setCurrentWaveIndex] = useState(0);
  const [foe, setFoe] = useState<FoeDoc | null>(null);
  // Full pool of questions matching the encounter & wave tags (fetched once at battle start).
  // Its length is used as the total "turn budget" for the encounter.
  const [questions, setQuestions] = useState<QuestionDoc[]>([]);
  // Question currently displayed to the player.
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
  const [selectedChoice, setSelectedChoice] = useState<number | null>(null);
  const [levelUpData, setLevelUpData] = useState<{
    oldLvl: number;
    newLvl: number;
    hpGain: number;
    pointsGain: number;
  } | null>(null);
  const [lootDrops, setLootDrops] = useState<string[]>([]);
  const [skillGains, setSkillGains] = useState<{[key: string]: number} | null>(null);
  const [xpReward, setXpReward] = useState(0);
  const [goldReward, setGoldReward] = useState(0);
  const [earnedPkmReward, setEarnedPkmReward] = useState<EarnedPkmReward | null>(null);
  const [levelUpPkmRewards, setLevelUpPkmRewards] = useState<EarnedPkmReward[]>([]);

  const [isLoading, setIsLoading] = useState(false); // Battle-specific loading
  const [showInventory, setShowInventory] = useState(false);
  const [showEscapeConfirm, setShowEscapeConfirm] = useState(false);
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

  // Cleanup any pending special fight overlay timer on unmount.
  useEffect(() => {
    return () => {
      if (specialFightTimeoutRef.current) {
        clearTimeout(specialFightTimeoutRef.current);
        specialFightTimeoutRef.current = null;
      }
    };
  }, []);

  const clearPendingSpecialFightTimer = useCallback(() => {
    if (specialFightTimeoutRef.current) {
      clearTimeout(specialFightTimeoutRef.current);
      specialFightTimeoutRef.current = null;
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
      const phase2Active = options?.isPhase2 !== undefined ? options.isPhase2 : isPhase2;

      const timeMods = calculateEquipmentTimeModifiers(character?.equipment, invToUse, gameItems);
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

      setCurrentQuestion(question);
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
  const handleWin = useCallback(async () => {
    if (!user || !character || !currentEncounter || !currentEncounter.id) return;
    const encounterId = currentEncounter.id;

    const xpGain = currentEncounter.winRewardXp || 0;
    const goldGain = currentEncounter.winRewardGold || 0;
    const skillsGained = currentEncounter.winRewardSkills || {};
    setXpReward(xpGain);
    setGoldReward(goldGain);
    setSkillGains(skillsGained);

    // Consolidate inventory with updated durabilities from this battle (minus consumed potions)
    const finalInventory = (battleInventory.length > 0 ? battleInventory : character.inventory).filter(
      (i) => !consumedPotionInstanceIds.includes(i.instanceId)
    );

    const progression = resolveExperienceProgression({
      level: character.level,
      xp: character.xp || 0,
      xpGain,
      baseMaxHp: character.maxHp,
      currentHp: playerHp,
      unspentPoints: character.unspentPoints,
      equipment: character.equipment,
      inventory: finalInventory,
      gameItems,
    });
    const { oldLevel: oldLvl, newLevel: newLvl, newXp, hpGain, pointsGain, newHp: resolvedNewHp } = progression;

    if (currentEncounter.winRewardItems) {
        setLootDrops(currentEncounter.winRewardItems.map(id => gameItems[id]?.name || 'Unknown Item'));
    }

    // Check for Pokemáticos (PKM) Reward Code generation (encounter + level milestones)
    let newlyEarnedPkmReward: EarnedPkmReward | null = null;
    let encounterAchievementEntry: PkmAchievementEntry | null = null;
    const pkmActivityId = currentEncounter.pkmActivityId?.trim();
    if (character.pkmStudentId && pkmActivityId) {
      const pkmCode = generatePkmRewardCode(character.pkmStudentId, pkmActivityId);
      const resolvedTitle = resolveEncounterDisplay(currentEncounter, waves[0]?.foe || foe).title;
      newlyEarnedPkmReward = {
        code: pkmCode,
        activityId: pkmActivityId,
        activityName: resolvedTitle || pkmActivityId,
      };
      encounterAchievementEntry = {
        activityId: newlyEarnedPkmReward.activityId,
        activityName: newlyEarnedPkmReward.activityName,
        code: newlyEarnedPkmReward.code,
        earnedAt: Date.now(),
      };
      setEarnedPkmReward(newlyEarnedPkmReward);
    } else {
      setEarnedPkmReward(null);
    }

    const missingLevelMilestones = character.pkmStudentId
      ? getMissingLevelMilestoneAchievements(newLvl, character.pkmStudentId, character.pkmAchievements || {})
      : {};
    const newlyEarnedLevelPkmRewards: EarnedPkmReward[] = Object.values(missingLevelMilestones).map(entry => ({
      code: entry.code,
      activityId: entry.activityId,
      activityName: entry.activityName,
    }));
    setLevelUpPkmRewards(newlyEarnedLevelPkmRewards);

    try {
        const rewardInstances = (currentEncounter.winRewardItems || []).map((itemId) =>
          createInventoryItemInstance(itemId, gameItems[itemId])
        );
        const baseInventory = [...finalInventory, ...rewardInstances];

        // Ensure the player has the Achievement Log item in their backpack if any PKM code was earned
        const updatedInventory = (newlyEarnedPkmReward || newlyEarnedLevelPkmRewards.length > 0)
          ? ensureAchievementLogItem(baseInventory)
          : baseInventory;

        const updates: Record<string, unknown> = {
            hp: resolvedNewHp,
            xp: newXp,
            level: newLvl,
            gold: increment(goldGain),
            maxHp: increment(hpGain),
            unspentPoints: increment(pointsGain),
            inventory: updatedInventory,
            [`encounterWins.${encounterId}`]: increment(1)
        };

        if (encounterAchievementEntry) {
          updates[`pkmAchievements.${encounterAchievementEntry.activityId}`] = encounterAchievementEntry;
        }

        for (const [actId, entry] of Object.entries(missingLevelMilestones)) {
          updates[`pkmAchievements.${actId}`] = entry;
        }

        if (currentEncounter.winRewardStoryFlag) {
          updates.pendingProgressionFlags = arrayUnion(currentEncounter.winRewardStoryFlag);
        }

        for (const [skill, amount] of Object.entries(skillsGained)) {
            if (amount && amount > 0) {
                updates[`skills.${skill}`] = increment(amount);
            }
        }
        
        await updateDoc('characters', user.uid, updates);

        setCharacter(prev => {
            if (!prev) return null;
            const newWins = { ...(prev.encounterWins || {}) };
            newWins[encounterId] = (newWins[encounterId] || 0) + 1;
            const mergedAchievements = mergePkmAchievements(
              prev.pkmAchievements,
              encounterAchievementEntry,
              missingLevelMilestones
            );
            return {
                ...prev,
                hp: resolvedNewHp,
                xp: newXp,
                level: newLvl,
                gold: prev.gold + goldGain,
                maxHp: prev.maxHp + hpGain,
                unspentPoints: (prev.unspentPoints || 0) + pointsGain,
                skills: {
                    algebra: (prev.skills?.algebra || 0) + (skillsGained.algebra || 0),
                    functions: (prev.skills?.functions || 0) + (skillsGained.functions || 0),
                    geometry: (prev.skills?.geometry || 0) + (skillsGained.geometry || 0),
                    probabilityAndStatistics: (prev.skills?.probabilityAndStatistics || 0) + (skillsGained.probabilityAndStatistics || 0),
                    calculus: (prev.skills?.calculus || 0) + (skillsGained.calculus || 0),
                },
                inventory: updatedInventory,
                encounterWins: newWins,
                storyFlags: prev.storyFlags,
                pendingProgressionFlags: currentEncounter.winRewardStoryFlag
                  ? [...new Set([...(prev.pendingProgressionFlags || []), currentEncounter.winRewardStoryFlag])]
                  : prev.pendingProgressionFlags,
                ...(mergedAchievements !== undefined ? { pkmAchievements: mergedAchievements } : {}),
            };
        });

        if (newLvl > oldLvl) {
            setLevelUpData({ oldLvl, newLvl, hpGain, pointsGain });
        }

        clearPendingSpecialFightTimer();
        resetBattleConsumedState();
        setIsBattleOver(true);
        setMode('win');

    } catch (error) {
        console.error('Error updating character on win:', error);
        setMsg('Could not save victory progress.');
        setMode('lobby');
    }
  }, [user, character, currentEncounter, waves, foe, gameItems, playerHp, consumedPotionInstanceIds, battleInventory, setCharacter, clearPendingSpecialFightTimer, resetBattleConsumedState]);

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

  useEffect(() => {
    if (targetLocationId && typeof window !== 'undefined') {
      sessionStorage.setItem('lastActiveLocationId', targetLocationId);
    }
  }, [targetLocationId]);

  const handleReturnToMap = useCallback(() => {
    if (currentEncounter?.winRewardStoryFlag) {
      sessionStorage.setItem("pendingStoryFlag", currentEncounter.winRewardStoryFlag);
    }
    const dest = buildReturnMapUrl();
    router.push(dest);
  }, [currentEncounter, buildReturnMapUrl, router]);

  const handleLoss = useCallback(async (reason: string) => {
    if (!user || !character) return;
    
    const goldLoss = Math.floor((character.gold || 0) * 0.20);
    const finalReason = `${reason} You lost ${goldLoss} gold.`;

    // Consolidate inventory with updated durabilities from this battle (minus consumed potions)
    const finalInventory = (battleInventory.length > 0 ? battleInventory : character.inventory).filter(
      (i) => !consumedPotionInstanceIds.includes(i.instanceId)
    );

    try {
        await updateDoc('characters', user.uid, {
            hp: battleStats.maxHp, // Restore to full health
            gold: increment(-goldLoss),
            inventory: finalInventory
        });
        
        setCharacter(p => p ? ({ ...p, hp: battleStats.maxHp, gold: p.gold - goldLoss, inventory: finalInventory }) : null);

        clearPendingSpecialFightTimer();
        resetBattleConsumedState();
        router.push('/play', { scroll: false });
        setMsg(finalReason);
        setIsBattleOver(true);
        setMode('lose');
    } catch (e) {
        console.error('Error updating character on loss: ', e);
        setMsg('Error saving character state.');
        setMode('lobby');
    }
  }, [user, character, battleStats, consumedPotionInstanceIds, battleInventory, router, setCharacter, clearPendingSpecialFightTimer, resetBattleConsumedState]);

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
      try {
        const siblings = await fetchGroupQuestions(picked.groupId, picked.id);
        setQuestionQueue(siblings);
      } catch (e) {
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
  }, [currentWaveIndex, waves, questions, currentQuestion, fetchGroupQuestions, questionMatchesTags]);

  const advanceQuestion = useCallback(async (abandonCurrentGroup: boolean) => {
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
    if (!drawn) {
      handleLoss('No more questions available!');
      return;
    }
    beginQuestion(drawn);
    setIsPaused(false);
  }, [foeHp, currentWaveIndex, waves, playerHp, currentQIndex, questions.length, questionQueue, drawRandomQuestion, handleWin, handleLoss, beginQuestion]);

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
      if (isPaused || !currentQuestion) return;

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
      setTimeLeft((prev) => (prev === resolution.displaySeconds ? prev : resolution.displaySeconds));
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
      isPaused,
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
      if (!character || character.hp <= 0) {
        setMsg('You must heal before starting a new battle!');
        return;
      }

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

          const startingInventory = character?.inventory || [];
          battleInventoryRef.current = startingInventory;
          setBattleInventory(startingInventory);
          clearPendingSpecialFightTimer();
          resetBattleConsumedState();

          const startingEffectiveMaxHp = calculateEffectiveBattleStats(
            character,
            startingInventory,
            gameItems
          ).maxHp;

          setWaves(resolvedWaves);
          setCurrentWaveIndex(0);
          setFoe(resolvedWaves[0].foe);
          setQuestions(questionData);
          setCurrentEncounter(enc);
          setFoeHp(resolvedWaves[0].foe.maxHp);
          if (character) {
            setPlayerHp(clampHpToEffectiveMax(character.hp, startingEffectiveMaxHp));
          }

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
            isPhase2: false,
          });
          setLevelUpData(null);
          setLootDrops([]);
          setSkillGains(null);
          setEarnedPkmReward(null);
          setMode('intro');
        } catch (error) {
          console.error('Error setting up battle:', error);
          setMsg('An error occurred preparing for battle.');
          setMode('lobby');
        } finally {
          setIsLoading(false);
        }
      };

      setupBattle(encounter);
    },
    [
      character,
      gameItems,
      fetchGroupQuestions,
      foes,
      questionMatchesTags,
      beginQuestion,
      clearPendingSpecialFightTimer,
      resetBattleConsumedState,
    ]
  );

  const handleSpecialFightComplete = useCallback(
    async (result: { success: boolean; message?: string }) => {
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
    
    if (mode === 'win' || mode === 'lose' || mode === 'battle' || mode === 'intro') {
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

    if (timerStateRef.current.timedOut && !timerStateRef.current.answered) {
      setTimeLeft(0);
      handleAnswerRef.current(-1, timerStateRef.current.instanceId);
      return;
    }

    const checkTime = () => {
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

  const handleFightAgain = () => {
    if (currentEncounter) {
      handleStartEncounter(currentEncounter);
    }
  };

  const executeEscape = async () => {
    setShowEscapeConfirm(false);
    setIsPaused(true);

    if (!user || !character) {
      setMsg('Could not save escape.');
      setIsPaused(false);
      return;
    }

    const finalInventory = (battleInventory.length > 0 ? battleInventory : character.inventory).filter(
      (i) => !consumedPotionInstanceIds.includes(i.instanceId)
    );

    try {
      await updateDoc('characters', user.uid, {
        hp: playerHp,
        inventory: finalInventory
      });

      setCharacter((prev) =>
        prev ? { ...prev, hp: playerHp, inventory: finalInventory } : null
      );
      clearPendingSpecialFightTimer();
      resetBattleConsumedState();
      setMsg('You successfully escaped!');
      setIsEscaping(true);
      setIsBattleOver(true);

      setTimeout(() => {
        const dest = buildReturnMapUrl();
        router.push(dest);
      }, 2000);
    } catch (error) {
      console.error('Error saving escape:', error);
      setMsg('Could not save escape. Please try again.');
      setIsPaused(false);
    }
  };

  const usePotion = (item: InventoryItem) => {
    if (
      !user ||
      !character ||
      mode !== 'battle' ||
      isBattleOver ||
      specialFightActive ||
      !currentQuestion ||
      !gameItems[item.itemId] ||
      isPaused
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
    selectedChoice,
    gameItems,
    availableInventory,
    showInventory,
    setShowInventory,
    showEscapeConfirm,
    setShowEscapeConfirm,
    levelUpData,
    lootDrops,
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
  };
}
