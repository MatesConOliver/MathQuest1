"use client";

import { Character, FoeDoc, QuestionDoc, GameItem, InventoryItem, ContentBlock, SubArea } from "@/types/game";
import { BlockMath, InlineMath } from 'react-katex';
import React, { useState, useEffect } from "react";
import { User } from "firebase/auth";
import { CombatEffect, CombatBuffs } from "../hooks/useBattle";
import { SolutionModal } from "@/components/SolutionModal";
import { ReportIssueModal } from "@/components/ReportIssueModal";
import { getSpecialFightById } from "./specialFights/registry";
import { GameIcon } from "@/components/GameIcon";
import { doc, getDoc, serverTimestamp, setDoc } from "firebase/firestore";
import { db } from "@/lib/firebase";
import {
  EXPLANATION_REQUESTS_COLLECTION,
  hasPublishedExplanation,
  isValidQuestionIdForRequest,
  submitExplanationRequest,
} from "@/lib/explanations";
import {
  getFactorPercentBonus,
  getHealPercentFraction,
  isBrokenWeaponInstance,
  itemHasCombatBuffs,
  resolveItemDurability,
} from "@/lib/gameStats";
import {
  ESCAPE_SAVE_ERROR_MSG,
  EscapeConfirmContext,
  shouldShowAnswerReview,
} from "@/lib/battleResolution";

// RENDER HELPERS
const renderLegacyMixedText = (text: string | undefined): React.ReactNode => {
  if (!text) return null;
  if (!text.includes('$')) return text;
  const parts = text.split(/(\$.*?\$)/g);
  return (
    <>
      {parts.map((part, index) => {
        if (part.startsWith('$') && part.endsWith('$')) {
          const math = part.slice(1, -1);
          try {
            return (
              <span key={index} className="inline-block mx-1">
                <InlineMath math={math} />
              </span>
            );
          } catch {
            return <span key={index} className="text-red-400 font-mono">{part}</span>;
          }
        }
        return <span key={index}>{part}</span>;
      })}
    </>
  );
};

const renderStructuredContent = (blocks: ContentBlock[] | undefined, isBlock = false) => {
  if (!blocks) return null;
  const MathComponent = isBlock ? BlockMath : InlineMath;
  return (
    <>
      {blocks.map((block, index) => {
        switch (block.type) {
          case 'text':
            return <span key={index}>{block.value}</span>;
          case 'latex':
            try {
              return (
                <span key={index} className="inline-block mx-1">
                  <MathComponent math={block.value} />
                </span>
              );
            } catch {
              return <span key={index} className="text-red-400 font-mono">{`$${block.value}$`}</span>;
            }
          case 'image':
            return (
              <img
                key={index}
                src={block.value}
                alt="Question diagram"
                className="my-2 rounded-xl max-h-56 max-w-full object-contain mx-auto bg-black/40 border border-white/20 p-1 block shadow-lg"
              />
            );
          default:
            return null;
        }
      })}
    </>
  );
};

const getChoiceImage = (question: QuestionDoc, idx: number): string | null => {
  if (question.choicesContent && question.choicesContent[idx]) {
    const imgBlock = question.choicesContent[idx].content.find((b) => b.type === 'image');
    if (imgBlock) return imgBlock.value;
  }
  if (question.choices && question.choices[idx]) {
    const raw = question.choices[idx];
    const match = raw.match(/!\[.*?\]\((.*?)\)/);
    if (match) return match[1];
  }
  return null;
};

const getChoiceTextOnly = (question: QuestionDoc, idx: number): React.ReactNode => {
  if (question.choicesContent && question.choicesContent[idx]) {
    const textBlocks = question.choicesContent[idx].content.filter((b) => b.type !== 'image');
    if (textBlocks.length > 0) return renderStructuredContent(textBlocks);
  }
  if (question.choices && question.choices[idx]) {
    const raw = question.choices[idx].replace(/!\[.*?\]\(.*?\)/g, '').trim();
    if (raw) return renderLegacyMixedText(raw);
  }
  return null;
};

const renderChoiceContent = (question: QuestionDoc, idx: number): React.ReactNode => {
  if (question.choicesContent && question.choicesContent[idx]) {
    return renderStructuredContent(question.choicesContent[idx].content);
  }
  if (question.choices && question.choices[idx]) {
    const text = question.choices[idx];
    if (question.choiceType === 'latex') {
      try {
        return <InlineMath math={text} />;
      } catch {
        return <span className="font-mono text-red-300">{text}</span>;
      }
    }
    return renderLegacyMixedText(text);
  }
  return <span className="text-gray-400 italic">Option {String.fromCharCode(65 + idx)}</span>;
};

function getEmbeddableVideoUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.hostname.includes('youtube.com')) {
      const v = parsed.searchParams.get('v');
      if (v) return `https://www.youtube-nocookie.com/embed/${v}`;
    }
    if (parsed.hostname.includes('youtu.be')) {
      const v = parsed.pathname.slice(1);
      if (v) return `https://www.youtube-nocookie.com/embed/${v}`;
    }
    if (parsed.hostname.includes('vimeo.com')) {
      const id = parsed.pathname.split('/').pop();
      if (id) return `https://player.vimeo.com/video/${id}`;
    }
    return null;
  } catch {
    return null;
  }
}

// PROP TYPES
interface BattleScreenProps {
  character: Character | null;
  foe: FoeDoc | null;
  waveIndex?: number;
  totalWaves?: number;
  nextFoeName?: string;
  currentQuestion: QuestionDoc | null;
  currentQIndex: number;
  totalQuestions: number;
  playerHp: number;
  playerMaxHp: number;
  foeHp: number;
  msg: string;
  timeLeft: number;
  totalTime: number;
  isPaused: boolean;
  isEscaping: boolean;
  isQuestionResolved?: boolean;
  isResolvingBattle?: boolean;
  resolvingOutcome?: 'win' | 'loss' | 'escape' | null;
  selectedChoice: number | null;
  gameItems: Record<string, GameItem>;
  inventory: InventoryItem[];
  showInventory: boolean;
  setShowInventory: (show: boolean) => void;
  showEscapeConfirm: boolean;
  setShowEscapeConfirm: (show: boolean) => void;
  activeEscapeConfirm?: EscapeConfirmContext | null;
  cancelEscapeConfirm?: (confirmContext?: EscapeConfirmContext | null) => void;
  showSubquestionMenu: boolean;
  abandonGroupTurnCost: number;
  handleAnswer: (choiceIndex: number) => void;
  nextQuestion: () => void;
  continueSubquestion: () => void;
  abandonGroup: () => void;
  skipQuestion: () => void;
  executeEscape: (confirmContext?: EscapeConfirmContext | null) => void;
  usePotion: (item: InventoryItem) => void;
  subArea: SubArea | null;
  locationOrder?: number | null;
  locationName?: string;
  combatEffect?: CombatEffect | null;
  user?: User | null;
  specialFightActive?: boolean;
  activeSpecialFightId?: string | null;
  isPhase2?: boolean;
  phase2SpeedPercent?: number;
  onCompleteSpecialFight?: (result: { success: boolean; message?: string }) => void;
  combatBuffs?: CombatBuffs;
}

// CIRCULAR RING TIMER COMPONENT
function CircularTimer({ timeLeft, totalTime }: { timeLeft: number; totalTime: number }) {
  const radius = 22;
  const circumference = 2 * Math.PI * radius;
  const progress = Math.max(0, Math.min(1, timeLeft / (totalTime || 30)));
  const strokeDashoffset = circumference - progress * circumference;

  const minutes = Math.floor(timeLeft / 60);
  const seconds = timeLeft % 60;
  const timeStr = `${minutes}:${seconds < 10 ? '0' : ''}${seconds}`;
  const isLowTime = timeLeft <= 10;

  // Green down to 50%, then same orange-yellow color as health bars, then pulsing red
  const timerStroke = progress > 0.5
    ? 'stroke-green-500'
    : progress > 0.2 && !isLowTime
    ? 'stroke-yellow-400'
    : 'stroke-red-500 animate-pulse';

  const timerText = progress > 0.5
    ? 'text-green-400'
    : progress > 0.2 && !isLowTime
    ? 'text-yellow-300'
    : 'text-red-400 animate-pulse';

  return (
    <div className="flex items-center gap-2.5 bg-black/80 backdrop-blur-md px-3.5 py-1.5 rounded-full border border-white/20 shadow-xl">
      <div className="relative w-12 h-12 flex items-center justify-center">
        <svg className="w-12 h-12 -rotate-90">
          <circle
            cx="24"
            cy="24"
            r={radius}
            className="stroke-gray-800"
            strokeWidth="3.5"
            fill="transparent"
          />
          <circle
            cx="24"
            cy="24"
            r={radius}
            className={`transition-all duration-1000 ease-linear ${timerStroke}`}
            strokeWidth="3.5"
            strokeDasharray={circumference}
            strokeDashoffset={strokeDashoffset}
            strokeLinecap="round"
            fill="transparent"
          />
        </svg>
        <span className={`absolute font-mono text-[10px] font-black ${timerText}`}>
          {timeStr}
        </span>
      </div>
      <GameIcon name="timer" fallback="⏳" size="md" />
    </div>
  );
}

// STATUS PLATE COMPONENT (POKEMON-STYLE)
function StatusPlate({
  name,
  hp,
  maxHp,
  isFoe = false,
  level,
  waveLabel,
  isPhase2 = false,
  phase2SpeedPercent = 25,
  combatBuffs,
}: {
  name: string;
  hp: number;
  maxHp: number;
  isFoe?: boolean;
  level?: number;
  waveLabel?: string;
  isPhase2?: boolean;
  phase2SpeedPercent?: number;
  combatBuffs?: CombatBuffs;
}) {
  const percent = Math.max(0, Math.min(100, (hp / (maxHp || 1)) * 100));
  const hpColor = percent > 50 ? 'bg-green-500' : percent > 20 ? 'bg-yellow-500' : 'bg-red-500 animate-pulse';

  const hasBuffs = !isFoe && combatBuffs && (
    combatBuffs.d !== 0 || combatBuffs.c !== 0 || combatBuffs.b !== 0 || combatBuffs.a !== 0 ||
    combatBuffs.kBonus !== 0 || combatBuffs.xBonus !== 0 ||
    combatBuffs.maxHpFlat !== 0 || combatBuffs.maxHpMult !== 0
  );

  return (
    <div className={`p-2.5 sm:p-3 rounded-2xl bg-black/80 backdrop-blur-md border ${
      isFoe ? (isPhase2 ? 'border-red-500 shadow-[0_0_25px_rgba(239,68,68,0.5)]' : 'border-red-500/50 shadow-[0_0_20px_rgba(239,68,68,0.25)]') : 'border-blue-500/50 shadow-[0_0_20px_rgba(59,130,246,0.25)]'
    } w-52 sm:w-64 text-white shadow-xl`}>
      <div className="flex justify-between items-baseline mb-1 gap-1">
        <span className="font-black text-xs sm:text-sm truncate max-w-[150px]">{name}</span>
        {level && <span className="text-[10px] font-bold text-yellow-400 font-mono">Lv.{level}</span>}
        {isFoe && waveLabel && (
          <span className="text-[10px] font-bold text-amber-300 font-mono tabular-nums shrink-0">{waveLabel}</span>
        )}
      </div>
      
      <div className="flex items-center gap-1.5">
        <span className="text-[9px] font-black text-yellow-400 uppercase tracking-tighter">HP</span>
        <div className="flex-1 h-2.5 bg-gray-900 rounded-full border border-white/20 overflow-hidden p-0.5">
          <div
            className={`h-full rounded-full transition-all duration-500 ${hpColor}`}
            style={{ width: `${percent}%` }}
          />
        </div>
      </div>

      <div className="flex justify-between items-center text-[10px] font-mono text-gray-300 font-bold mt-0.5">
        <span>{isPhase2 && isFoe ? <span className="text-amber-400 animate-pulse">⚡ Phase 2</span> : ''}</span>
        <span>{hp} / {maxHp}</span>
      </div>

      {hasBuffs && combatBuffs && (
        <div className="mt-1.5 flex flex-wrap gap-1 pt-1 border-t border-white/10">
          {combatBuffs.d !== 0 && (
            <span className="text-[9px] px-1.5 py-0.2 rounded bg-green-950/80 border border-green-500/50 text-green-300 font-bold font-mono">
              🧪 D {combatBuffs.d > 0 ? '+' : ''}{combatBuffs.d}
            </span>
          )}
          {combatBuffs.c !== 0 && (
            <span className="text-[9px] px-1.5 py-0.2 rounded bg-blue-950/80 border border-blue-500/50 text-blue-300 font-bold font-mono">
              🧪 C {combatBuffs.c > 0 ? '+' : ''}{combatBuffs.c}
            </span>
          )}
          {combatBuffs.b !== 0 && (
            <span className="text-[9px] px-1.5 py-0.2 rounded bg-orange-950/80 border border-orange-500/50 text-orange-300 font-bold font-mono">
              🧪 B {combatBuffs.b > 0 ? '+' : ''}{combatBuffs.b}
            </span>
          )}
          {combatBuffs.a !== 0 && (
            <span className="text-[9px] px-1.5 py-0.2 rounded bg-red-950/80 border border-red-500/50 text-red-300 font-bold font-mono">
              🧪 A {combatBuffs.a > 0 ? '+' : ''}{combatBuffs.a}
            </span>
          )}
          {combatBuffs.kBonus !== 0 && (
            <span className="text-[9px] px-1.5 py-0.2 rounded bg-purple-950/80 border border-purple-500/50 text-purple-300 font-bold font-mono">
              🧪 DMG +{Math.round(combatBuffs.kBonus * 100)}%
            </span>
          )}
          {combatBuffs.xBonus !== 0 && (
            <span className="text-[9px] px-1.5 py-0.2 rounded bg-indigo-950/80 border border-indigo-500/50 text-indigo-300 font-bold font-mono">
              🧪 Difficulty x +{combatBuffs.xBonus}
            </span>
          )}
          {combatBuffs.maxHpFlat !== 0 && (
            <span className="text-[9px] px-1.5 py-0.2 rounded bg-pink-950/80 border border-pink-500/50 text-pink-300 font-bold font-mono">
              🧪 +{combatBuffs.maxHpFlat} Max HP
            </span>
          )}
          {combatBuffs.maxHpMult !== 0 && (
            <span className="text-[9px] px-1.5 py-0.2 rounded bg-pink-950/80 border border-pink-500/50 text-pink-300 font-bold font-mono">
              🧪 +{Math.round(combatBuffs.maxHpMult * 100)}% Max HP
            </span>
          )}
        </div>
      )}

      {isPhase2 && isFoe && (
        <div className="mt-1 flex items-center justify-between text-[10px] font-bold text-red-300 bg-red-950/80 px-2 py-0.5 rounded-md border border-red-500/50 shadow-[0_0_10px_rgba(239,68,68,0.3)] animate-pulse">
          <span>⚡ ENRAGED PHASE 2</span>
          <span className="font-mono text-amber-300">+{phase2SpeedPercent}% Speed</span>
        </div>
      )}
    </div>
  );
}

// MAIN BATTLE SCREEN COMPONENT
export function BattleScreen(props: BattleScreenProps) {
  const {
    character, foe, waveIndex = 0, totalWaves = 1, nextFoeName, currentQuestion, currentQIndex, totalQuestions, playerHp, playerMaxHp, foeHp, msg, timeLeft, totalTime,
    isPaused, isEscaping, isQuestionResolved, isResolvingBattle = false, resolvingOutcome = null, selectedChoice, gameItems, inventory, showInventory, setShowInventory, showEscapeConfirm,
    setShowEscapeConfirm, activeEscapeConfirm = null, cancelEscapeConfirm, showSubquestionMenu, abandonGroupTurnCost, handleAnswer, nextQuestion, continueSubquestion, abandonGroup,
    skipQuestion, executeEscape, usePotion, subArea, locationOrder, locationName, combatEffect, user,
    specialFightActive, activeSpecialFightId, isPhase2, phase2SpeedPercent, onCompleteSpecialFight,
    combatBuffs
  } = props;

  const effectiveQuestionResolved = isQuestionResolved ?? selectedChoice !== null;
  const isEscapeInProgress = isEscaping || resolvingOutcome === 'escape';
  const isActionBlocked = isResolvingBattle || isEscapeInProgress;
  const showReview = shouldShowAnswerReview({
    isQuestionResolved: effectiveQuestionResolved,
    isEscaping,
    resolvingOutcome,
  });
  const showEscapeErrorBanner = !isEscapeInProgress && !showReview && msg === ESCAPE_SAVE_ERROR_MSG;

  const [showAnswers, setShowAnswers] = useState(false);
  const [showSolutionModal, setShowSolutionModal] = useState(false);
  const [showDirectReportModal, setShowDirectReportModal] = useState(false);
  const [explanationRequestStates, setExplanationRequestStates] = useState<
    Record<string, 'sending' | 'sent' | 'already' | 'error'>
  >({});
  const [sentNoticeQuestionId, setSentNoticeQuestionId] = useState<string | null>(null);
  const explanationReqInFlightRef = React.useRef<Set<string>>(new Set());
  const currentQ = currentQuestion;

  // Special fight transition states:
  // 'idle': standard battle
  // 'tremble': QA menu disappears, foe trembles violently
  // 'wipe': black wipe curtain sweeps in from right to left
  // 'reveal': special fight mounted underneath, black curtain fades out
  // 'active': special fight fully active
  const [specialFightStage, setSpecialFightStage] = useState<'idle' | 'tremble' | 'wipe' | 'reveal' | 'active'>('idle');
  const prevSpecialFightActiveRef = React.useRef(false);

  useEffect(() => {
    if (specialFightActive && !prevSpecialFightActiveRef.current) {
      setSpecialFightStage('tremble');
      const timer1 = setTimeout(() => {
        setSpecialFightStage('wipe');
      }, 850);
      const timer2 = setTimeout(() => {
        setSpecialFightStage('reveal');
      }, 1600);
      const timer3 = setTimeout(() => {
        setSpecialFightStage('active');
      }, 2250);
      return () => {
        clearTimeout(timer1);
        clearTimeout(timer2);
        clearTimeout(timer3);
      };
    } else if (!specialFightActive) {
      setSpecialFightStage('idle');
    }
    prevSpecialFightActiveRef.current = !!specialFightActive;
  }, [specialFightActive]);

  const isFoeTrembling = specialFightStage === 'tremble' || specialFightStage === 'wipe';
  const isMenuHidden = specialFightStage !== 'idle';

  useEffect(() => {
    setShowAnswers(false);
    setShowSolutionModal(false);
    setShowDirectReportModal(false);
    setSentNoticeQuestionId(null);
  }, [currentQIndex]);

  const handleRequestExplanation = async (questionId: string | undefined) => {
    if (!user || !isValidQuestionIdForRequest(questionId)) {
      if (questionId) {
        setExplanationRequestStates((prev) => ({ ...prev, [questionId]: 'error' }));
      }
      return;
    }
    const cleanId = questionId.trim();
    const existingState = explanationRequestStates[cleanId];
    if (
      existingState === 'sending' ||
      existingState === 'sent' ||
      existingState === 'already' ||
      explanationReqInFlightRef.current.has(cleanId)
    ) {
      return;
    }

    explanationReqInFlightRef.current.add(cleanId);
    setExplanationRequestStates((prev) => ({ ...prev, [cleanId]: 'sending' }));

    try {
      const outcome = await submitExplanationRequest({
        uid: user.uid,
        questionId: cleanId,
        checkExists: async (requestId) => {
          const snap = await getDoc(doc(db, EXPLANATION_REQUESTS_COLLECTION, requestId));
          return snap.exists();
        },
        createDoc: async (requestId, payload) => {
          await setDoc(doc(db, EXPLANATION_REQUESTS_COLLECTION, requestId), payload);
        },
        serverTimestamp: () => serverTimestamp(),
      });

      if (outcome.status === 'created') {
        setExplanationRequestStates((prev) => ({ ...prev, [cleanId]: 'sent' }));
        setSentNoticeQuestionId(cleanId);
      } else if (outcome.status === 'already_requested') {
        setExplanationRequestStates((prev) => ({ ...prev, [cleanId]: 'already' }));
        setSentNoticeQuestionId(null);
      } else {
        setExplanationRequestStates((prev) => ({ ...prev, [cleanId]: 'error' }));
        setSentNoticeQuestionId(null);
      }
    } finally {
      explanationReqInFlightRef.current.delete(cleanId);
    }
  };

  if (!currentQ) {
    return (
      <div className="w-full h-screen flex items-center justify-center font-bold text-gray-400 animate-pulse bg-gray-950">
        Preparing Encounter...
      </div>
    );
  }

  // Equipped main hand weapon for attack animation
  const mainHandEquippedId = character?.equipment?.mainHand;
  const mainHandInstance = mainHandEquippedId ? inventory.find(i => i.instanceId === mainHandEquippedId) : null;
  const mainHandWeapon = mainHandInstance ? gameItems[mainHandInstance.itemId] : null;
  const isMainHandBroken = isBrokenWeaponInstance(mainHandInstance, mainHandWeapon);

  // Background styling with dynamic fallback
  const bgStyle: React.CSSProperties = subArea?.imageUrl
    ? { backgroundImage: `url(${subArea.imageUrl})`, backgroundSize: 'cover', backgroundPosition: 'center' }
    : {
        background: 'radial-gradient(ellipse at 50% 35%, #1e1b4b 0%, #0f172a 55%, #020617 100%)',
      };

  return (
    <main style={bgStyle} className="h-screen w-screen bg-cover bg-center font-sans text-white relative flex flex-col justify-between overflow-hidden select-none">
      
      {/* 1. TOP HUD (Pokemon Style Status Plates + Center Ring Timer) */}
      <header className="relative z-20 shrink-0 p-3 sm:p-4 flex items-start justify-between gap-2 pr-14">
        {/* Player Status Plate */}
        <StatusPlate
          name={character?.name || "Player"}
          hp={playerHp}
          maxHp={playerMaxHp}
          level={character?.level || 1}
          combatBuffs={combatBuffs}
        />

        {/* Center: Turn Indicator & Circular Ring Timer */}
        <div className="flex flex-col sm:flex-row items-center gap-2">
          <div className="bg-black/80 backdrop-blur-md px-3 py-1.5 rounded-full border border-white/20 shadow-xl text-center">
            <span className="text-[10px] uppercase font-bold text-gray-400 tracking-wider">Turn </span>
            <span className="text-sm font-black text-white">{currentQIndex + 1}</span>
            <span className="text-xs text-gray-400 font-bold"> / {totalQuestions}</span>
          </div>
          <CircularTimer timeLeft={timeLeft} totalTime={totalTime} />
        </div>

        {/* Enemy Status Plate */}
        <StatusPlate
          name={foe?.name || "Enemy"}
          hp={foeHp}
          maxHp={foe?.maxHp || 50}
          isFoe
          waveLabel={totalWaves > 1 ? `Wave ${waveIndex + 1}/${totalWaves}` : undefined}
          isPhase2={isPhase2}
          phase2SpeedPercent={phase2SpeedPercent}
        />
      </header>

      {/* 2. BATTLE STAGE (GROUND PEDESTALS & SPRITES - DYNAMICALLY OCCUPIES THE ARENA) */}
      <div className="flex-1 relative w-full pointer-events-none z-10 min-h-0 overflow-hidden">
        
        {/* Foe Unit & Shadow (Upper Right Stage) */}
        {(foe?.imageUrl || foe?.emoji) && (
          <div className="absolute top-[8%] sm:top-[10%] right-[8%] sm:right-[14%] flex flex-col items-center">
            {/* Foe Sprite with Hit & Lunge Reactions & Special Fight Tremble */}
            <div className={`relative transition-transform duration-300 ${
              isFoeTrembling
                ? 'animate-boss-tremble z-30'
                : combatEffect?.target === 'foe'
                ? 'animate-sprite-hit'
                : combatEffect?.target === 'player'
                ? 'animate-foe-lunge'
                : ''
            }`}>
              {foe?.imageUrl ? (
                <img
                  src={foe.imageUrl}
                  alt={foe?.name || "Foe"}
                  className="w-[min(19rem,32vw)] h-[min(19rem,28vh)] object-contain object-bottom drop-shadow-[0_12px_24px_rgba(0,0,0,0.8)]"
                />
              ) : (
                <div className="w-[min(14rem,28vw)] h-[min(14rem,22vh)] flex items-center justify-center text-[min(8rem,18vw)] drop-shadow-[0_12px_24px_rgba(0,0,0,0.8)] select-none">
                  {foe?.emoji || "👾"}
                </div>
              )}
              {/* Ominous magical auras when trembling */}
              {isFoeTrembling && (
                <>
                  <div className="absolute -inset-6 rounded-full bg-red-600/35 blur-2xl animate-ping pointer-events-none" />
                  <div className="absolute -inset-10 rounded-full bg-purple-600/30 blur-3xl animate-pulse pointer-events-none" />
                </>
              )}
              {/* Floating Damage Text over Foe */}
              {combatEffect?.target === 'foe' && (
                <div
                  key={combatEffect.id}
                  className="animate-damage-float absolute -top-8 left-1/2 -translate-x-1/2 font-extrabold text-base sm:text-lg text-yellow-300 bg-black/80 px-3 py-1 rounded-full border border-yellow-400/40 shadow-[0_4px_16px_rgba(234,179,8,0.45)] whitespace-nowrap z-30 font-mono flex items-center gap-1.5"
                >
                  <span className="text-sm">⚔️</span>
                  <span>-{combatEffect.amount} HP</span>
                </div>
              )}
            </div>

            {/* Dark Magical Shadow Pedestal Beneath Foe */}
            <div className="w-40 sm:w-56 h-6 sm:h-7 -mt-2 bg-black/60 rounded-[100%] blur-[2px] shadow-[0_0_20px_rgba(239,68,68,0.45)] border border-red-500/30" />
          </div>
        )}

        {/* Weapon Strike Slash Effect over Foe */}
        {combatEffect?.target === 'foe' && (
          <div className="animate-weapon-slash absolute top-[16%] sm:top-[18%] right-[16%] sm:right-[20%] pointer-events-none z-30 flex items-center justify-center">
            {mainHandWeapon?.imageUrl && !isMainHandBroken ? (
              <img
                src={mainHandWeapon.imageUrl}
                alt={mainHandWeapon.name}
                className="w-20 h-20 sm:w-24 sm:h-24 drop-shadow-[0_0_20px_rgba(255,255,255,1)] object-contain"
              />
            ) : (
              <GameIcon name="bareFight" fallback="👊" size={72} className="drop-shadow-[0_0_25px_rgba(255,255,255,1)]" />
            )}
          </div>
        )}

        {/* Player Owl Unit & Shadow (Lower Left Stage - resting right on ground above footer) */}
        <div className="absolute bottom-[4%] sm:bottom-[6%] left-[6%] sm:left-[12%] flex flex-col items-center">
          {/* Player Sprite with Hit & Lunge Reactions */}
          <div className={`relative transition-transform duration-300 ${
            combatEffect?.target === 'player' ? 'animate-sprite-hit' : combatEffect?.target === 'foe' ? 'animate-player-lunge' : ''
          }`}>
            <img
              src={character?.imageUrl || "https://firebasestorage.googleapis.com/v0/b/pokematicos.firebasestorage.app/o/The_Primordial_Equation_Owl_Sprites%2Fowl%20back.png?alt=media&token=bae93c5e-92ed-4958-9274-fb67a3f5f8c9"}
              alt="Character"
              className="w-[min(19rem,32vw)] h-[min(19rem,28vh)] object-contain object-bottom drop-shadow-[0_12px_24px_rgba(0,0,0,0.8)]"
            />
            {/* Floating Damage Text over Player */}
            {combatEffect?.target === 'player' && (
              <div
                key={combatEffect.id}
                className="animate-damage-float absolute -top-8 left-1/2 -translate-x-1/2 font-extrabold text-base sm:text-lg text-red-400 bg-black/80 px-3 py-1 rounded-full border border-red-500/40 shadow-[0_4px_16px_rgba(239,68,68,0.45)] whitespace-nowrap z-30 font-mono flex items-center gap-1.5"
              >
                <span className="text-sm">💥</span>
                <span>-{combatEffect.amount} HP</span>
              </div>
            )}
          </div>

          {/* Dark Magical Shadow Pedestal Beneath Player */}
          <div className="w-40 sm:w-56 h-6 sm:h-7 -mt-2 bg-black/60 rounded-[100%] blur-[2px] shadow-[0_0_20px_rgba(59,130,246,0.45)] border border-blue-500/30" />
        </div>
      </div>

      {/* 3. BOTTOM GRIMOIRE CONSOLE (PROBLEM PANEL + ACTION / CHOICES CONSOLE) */}
      <footer className={`relative z-20 shrink-0 p-2.5 sm:p-3.5 bg-gradient-to-t from-black via-black/95 to-black/80 backdrop-blur-xl border-t-2 border-white/20 shadow-2xl transition-all duration-500 ease-in-out ${
        isMenuHidden ? 'opacity-0 translate-y-28 pointer-events-none' : 'opacity-100 translate-y-0'
      }`}>
        <div className="max-w-7xl mx-auto grid grid-cols-1 md:grid-cols-12 gap-2.5 sm:gap-3 items-stretch">
          
          {/* LEFT: THE MATH PROBLEM CARD (Fixed 5 columns on desktop, constant bounds) */}
          <div className="md:col-span-5 bg-gray-900/85 rounded-2xl p-3.5 sm:p-4 border border-white/15 shadow-inner flex flex-col justify-center min-h-[140px] sm:min-h-[160px] max-h-[38vh] sm:max-h-[44vh] overflow-hidden">
            <div className="overflow-y-auto pr-2 space-y-2.5 custom-scrollbar max-h-full">
              {/* The Actual Question Content */}
              <div className="leading-relaxed text-sm sm:text-base font-serif text-gray-100">
                {currentQ.promptContent ? (
                  renderStructuredContent(currentQ.promptContent, true)
                ) : currentQ.promptType === 'latex' ? (
                  <div className="overflow-x-auto py-1">
                    <BlockMath math={currentQ.promptLatex || ''} />
                  </div>
                ) : currentQ.promptType === 'image' && currentQ.promptImageUrl ? (
                  <img
                    src={currentQ.promptImageUrl}
                    alt="Question"
                    className="max-h-40 sm:max-h-48 rounded-xl border border-white/20 mx-auto bg-black/40 p-1 block shadow-md"
                  />
                ) : (
                  <div>{renderLegacyMixedText(currentQ.promptText)}</div>
                )}
              </div>
            </div>
          </div>

          {/* RIGHT: COMMAND & CHOICE CONSOLE (Fixed 7 columns on desktop, stable container) */}
          <div className="md:col-span-7 flex flex-col justify-center min-h-[140px] sm:min-h-[160px] max-h-[38vh] sm:max-h-[44vh]">
            <div className="bg-gray-900/90 rounded-2xl p-2.5 sm:p-3 border border-white/20 shadow-xl flex flex-col h-full min-h-[140px] sm:min-h-[160px] max-h-[38vh] sm:max-h-[44vh] overflow-hidden">
              {showEscapeErrorBanner && (
                <div
                  role="alert"
                  className="shrink-0 mb-2 px-3 py-1.5 rounded-xl bg-red-950/90 border border-red-500/60 text-red-200 text-xs font-bold text-center"
                >
                  {msg}
                </div>
              )}

              {/* ESCAPE SAVING / TRANSITION PANEL (NEVER REVEALS ANSWERS OR EXPLANATIONS) */}
              {isEscapeInProgress && !showReview && (
                <div
                  role="status"
                  className="flex flex-col items-center justify-center h-full gap-3 text-center px-4"
                >
                  <span
                    aria-hidden="true"
                    className="inline-block w-8 h-8 border-4 border-yellow-400 border-t-transparent rounded-full animate-spin"
                  />
                  <p className="text-sm sm:text-base font-black text-white tracking-wide">
                    {isEscaping && msg ? msg : 'Saving your progress...'}
                  </p>
                </div>
              )}
              
              {/* MODE 1: POKEMON COMMAND MENU (FIGHT / BAG / SKIP / RUN) */}
              {!showAnswers && !isPaused && !isEscapeInProgress && !showReview && (
                <div className="flex flex-col h-full justify-between gap-2">
                  <div className="grid grid-cols-2 gap-2 sm:gap-2.5 flex-1 items-stretch">
                    {/* 1. FIGHT / ANSWER (Primary yellow button) */}
                    <button
                      onClick={() => {
                        if (!isActionBlocked) setShowAnswers(true);
                      }}
                      disabled={isActionBlocked}
                      className="bg-yellow-400 hover:bg-yellow-300 disabled:opacity-50 disabled:cursor-not-allowed text-gray-950 font-black py-2.5 sm:py-3 px-3 rounded-xl shadow-lg border-2 border-yellow-200 transition-transform hover:scale-[1.01] active:scale-95 flex flex-col items-center justify-center gap-0.5"
                    >
                      <GameIcon name="fight" fallback="⚔️" size="xl" />
                      <span className="text-xs sm:text-sm tracking-wider uppercase font-black">Answer</span>
                    </button>

                    {/* 2. BACKPACK */}
                    <button
                      onClick={() => {
                        if (!isActionBlocked) setShowInventory(true);
                      }}
                      disabled={isActionBlocked}
                      className="bg-slate-800 hover:bg-slate-700 disabled:opacity-50 disabled:cursor-not-allowed text-white font-bold py-2.5 sm:py-3 px-3 rounded-xl shadow-md border border-slate-600 transition-transform hover:scale-[1.01] active:scale-95 flex flex-col items-center justify-center gap-0.5"
                    >
                      <GameIcon name="inventory" fallback="🎒" size="xl" />
                      <span className="text-xs sm:text-sm tracking-wider uppercase font-bold">Backpack</span>
                    </button>

                    {/* 3. SKIP TURN */}
                    <button
                      onClick={skipQuestion}
                      disabled={isActionBlocked}
                      className="bg-gray-800 hover:bg-gray-700 disabled:opacity-50 disabled:cursor-not-allowed text-gray-300 hover:text-white font-bold py-2 px-3 rounded-xl shadow border border-gray-700 transition-transform hover:scale-[1.01] active:scale-95 flex items-center justify-center gap-1.5 text-xs"
                    >
                      <span>⏭</span> Skip Turn
                    </button>

                    {/* 4. FLEE / RUN */}
                    <button
                      onClick={() => {
                        if (!isActionBlocked) setShowEscapeConfirm(true);
                      }}
                      disabled={isActionBlocked}
                      className="bg-red-950/80 hover:bg-red-900 disabled:opacity-50 disabled:cursor-not-allowed text-red-200 font-bold py-2 px-3 rounded-xl shadow border border-red-800/60 transition-transform hover:scale-[1.01] active:scale-95 flex items-center justify-center gap-1.5 text-xs"
                    >
                      <GameIcon name="escape" fallback="🏃" size="sm" className="mr-1" /> Retreat
                    </button>
                  </div>
                </div>
              )}

              {/* MODE 2: MULTIPLE CHOICE OPTIONS (A, B, C, D) - CRISP, FRAMED IMAGES & READABLE MATH */}
              {showAnswers && !isPaused && !isEscapeInProgress && !showReview && (
                <div className="flex flex-col h-full overflow-hidden">
                  <div className="shrink-0 flex justify-start items-center mb-1.5 pb-1 border-b border-gray-800">
                    <button
                      onClick={() => setShowAnswers(false)}
                      className="bg-gray-800 hover:bg-gray-700 text-gray-300 hover:text-white text-xs font-bold py-1 px-3 rounded-lg border border-gray-700 transition-colors flex items-center gap-1 active:scale-95"
                    >
                      <span>⏎</span> Back to Menu
                    </button>
                  </div>

                  <div className="flex-1 min-h-0 overflow-y-auto pr-1 custom-scrollbar">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      {(currentQ.choicesContent || currentQ.choices || []).map((_: any, idx: number) => {
                        const optionLetter = String.fromCharCode(65 + idx); // A, B, C, D
                        const choiceImgUrl = getChoiceImage(currentQ, idx);
                        const choiceText = getChoiceTextOnly(currentQ, idx);

                        if (choiceImgUrl) {
                          return (
                            <button
                              key={idx}
                              onClick={() => handleAnswer(idx)}
                              disabled={isActionBlocked}
                              className="relative flex flex-col items-center justify-center p-2 rounded-xl bg-gray-800/90 border border-white/20 hover:border-yellow-400 hover:ring-2 hover:ring-yellow-400/40 disabled:opacity-50 disabled:cursor-not-allowed shadow-md transition-all active:scale-95 group overflow-hidden min-h-[110px] max-h-[135px]"
                            >
                              <span className="absolute top-2 left-2 w-6 h-6 rounded-md bg-black/90 text-yellow-300 font-black text-xs flex items-center justify-center border border-white/20 z-10 shadow">
                                {optionLetter}
                              </span>
                              <div className="w-full flex-1 flex items-center justify-center p-1 bg-white rounded-lg overflow-hidden shadow-inner my-auto">
                                <img
                                  src={choiceImgUrl}
                                  alt={`Option ${optionLetter}`}
                                  className="max-h-20 sm:max-h-24 max-w-full object-contain pointer-events-none"
                                />
                              </div>
                              {choiceText && (
                                <div className="text-[11px] font-semibold text-gray-200 mt-1 truncate max-w-full">
                                  {choiceText}
                                </div>
                              )}
                            </button>
                          );
                        }

                        return (
                          <button
                            key={idx}
                            onClick={() => handleAnswer(idx)}
                            disabled={isActionBlocked}
                            className="bg-gray-800/95 hover:bg-yellow-400 disabled:opacity-50 disabled:cursor-not-allowed text-white hover:text-gray-950 font-bold p-3 rounded-xl border border-white/20 hover:border-yellow-200 shadow-md transition-all hover:scale-[1.01] active:scale-95 text-xs sm:text-sm flex items-center gap-3 text-left justify-start group min-h-[56px]"
                          >
                            <span className="w-7 h-7 rounded-lg bg-black/80 text-yellow-400 group-hover:bg-black group-hover:text-yellow-300 font-black text-xs flex items-center justify-center shrink-0 border border-white/20">
                              {optionLetter}
                            </span>
                            <div className="flex-1 font-semibold overflow-x-auto py-0.5 break-words leading-snug">
                              {renderChoiceContent(currentQ, idx)}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>
              )}

              {/* MODE 3: POST-ANSWER REVIEW CONSOLE (ONLY WHEN QUESTION IS GENUINELY RESOLVED) */}
              {showReview && (
                <div className="flex flex-col h-full overflow-hidden">
                  {/* Outcome Header with View Explanation / Request Explanation Button */}
                  <div className="shrink-0 flex flex-wrap justify-end items-center gap-2 pb-2 border-b border-gray-800">
                    {hasPublishedExplanation(currentQ) ? (
                      <button
                        onClick={() => setShowSolutionModal(true)}
                        className="px-3.5 py-1.5 bg-gradient-to-r from-indigo-600 via-purple-600 to-indigo-700 hover:from-indigo-500 hover:to-purple-500 text-white font-black text-xs rounded-xl shadow-lg transition-transform hover:scale-105 active:scale-95 flex items-center gap-1.5 border border-indigo-400/40"
                      >
                        <GameIcon name="hint" fallback="💡" size="xs" />
                        <span>View Explanation</span>
                      </button>
                    ) : (
                      <>
                        {(() => {
                          const qId = currentQ.id?.trim() || '';
                          const canRequest = Boolean(user && isValidQuestionIdForRequest(qId));
                          const reqState = qId ? explanationRequestStates[qId] : undefined;
                          const isLocked =
                            !canRequest ||
                            reqState === 'sending' ||
                            reqState === 'sent' ||
                            reqState === 'already';

                          const label =
                            reqState === 'sending'
                              ? 'Sending...'
                              : reqState === 'sent'
                                ? 'Explanation Requested ✓'
                                : reqState === 'already'
                                  ? 'Already Requested ✓'
                                  : reqState === 'error'
                                    ? 'Could not send request. Try again.'
                                    : 'Request Explanation';

                          return (
                            <div className="flex items-center gap-2 flex-wrap justify-end">
                              {sentNoticeQuestionId === qId && reqState === 'sent' && (
                                <span className="text-[11px] text-emerald-300 font-semibold">
                                  Your teacher has received your request.
                                </span>
                              )}
                              <button
                                type="button"
                                onClick={() => handleRequestExplanation(qId)}
                                disabled={isLocked}
                                className={`px-3.5 py-1.5 text-white font-black text-xs rounded-xl shadow-lg transition-transform flex items-center gap-1.5 border ${
                                  reqState === 'sent' || reqState === 'already'
                                    ? 'bg-emerald-800/80 border-emerald-500/50 text-emerald-100 cursor-default'
                                    : reqState === 'error'
                                      ? 'bg-red-800 hover:bg-red-700 border-red-500/50 active:scale-95'
                                      : 'bg-gradient-to-r from-indigo-600 via-purple-600 to-indigo-700 hover:from-indigo-500 hover:to-purple-500 border-indigo-400/40 hover:scale-105 active:scale-95 disabled:opacity-60 disabled:cursor-not-allowed'
                                }`}
                              >
                                <GameIcon name="hint" fallback="💡" size="xs" />
                                <span>{label}</span>
                              </button>
                            </div>
                          );
                        })()}
                        <button
                          type="button"
                          onClick={() => setShowDirectReportModal(true)}
                          className="px-3 py-1.5 bg-amber-950/80 hover:bg-amber-900 text-amber-200 border border-amber-600/50 font-bold text-xs rounded-xl shadow transition-colors flex items-center gap-1.5"
                          title="Report issue with question or answer"
                        >
                          <GameIcon name="bounty" fallback="🎁" size="xs" />
                          <span>Report Issue</span>
                        </button>
                      </>
                    )}
                  </div>

                  {/* Choices in Review State: Scrollable middle area */}
                  <div className="flex-1 min-h-0 overflow-y-auto pr-1 custom-scrollbar my-2">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      {(currentQ.choicesContent || currentQ.choices || []).map((_: any, idx: number) => {
                        const optionLetter = String.fromCharCode(65 + idx);
                        const isCorrectOption = idx === currentQ.correctIndex;
                        const isSelectedOption = idx === selectedChoice;
                        const choiceImgUrl = getChoiceImage(currentQ, idx);
                        const choiceText = getChoiceTextOnly(currentQ, idx);

                        if (choiceImgUrl) {
                          return (
                            <div
                              key={idx}
                              className={`relative flex flex-col items-center justify-center p-2 rounded-xl transition-all overflow-hidden min-h-[110px] max-h-[135px] ${
                                isCorrectOption
                                  ? 'bg-emerald-950/80 border-2 border-emerald-400 ring-2 ring-emerald-400/40 shadow-[0_0_15px_rgba(52,211,153,0.35)]'
                                  : isSelectedOption
                                  ? 'bg-red-950/80 border-2 border-red-500 ring-2 ring-red-500/40 shadow-[0_0_15px_rgba(239,68,68,0.35)]'
                                  : 'bg-black/50 border border-gray-800 opacity-60'
                              }`}
                            >
                              <span className="absolute top-2 left-2 w-6 h-6 rounded-md bg-black text-white font-black text-xs flex items-center justify-center shrink-0 z-10 shadow">
                                {optionLetter}
                              </span>
                              {isCorrectOption && (
                                <span className="absolute top-2 right-2 px-2 py-0.5 rounded bg-emerald-500 text-black text-[10px] font-black uppercase shadow z-10">
                                  ✓ Correct
                                </span>
                              )}
                              {isSelectedOption && !isCorrectOption && (
                                <span className="absolute top-2 right-2 px-2 py-0.5 rounded bg-red-500 text-white text-[10px] font-black uppercase shadow z-10">
                                  ✗ Your Pick
                                </span>
                              )}
                              <div className="w-full flex-1 flex items-center justify-center p-1 bg-white rounded-lg overflow-hidden shadow-inner my-auto">
                                <img
                                  src={choiceImgUrl}
                                  alt={`Option ${optionLetter}`}
                                  className="max-h-20 sm:max-h-24 max-w-full object-contain pointer-events-none"
                                />
                              </div>
                              {choiceText && (
                                <div className="text-[11px] font-semibold text-gray-200 mt-1 truncate max-w-full">
                                  {choiceText}
                                </div>
                              )}
                            </div>
                          );
                        }

                        return (
                          <div
                            key={idx}
                            className={`p-2.5 rounded-xl flex items-center gap-2.5 text-xs sm:text-sm min-h-[50px] transition-all ${
                              isCorrectOption
                                ? 'bg-emerald-950/90 border-2 border-emerald-400 text-emerald-100 shadow-[0_0_15px_rgba(52,211,153,0.35)]'
                                : isSelectedOption
                                ? 'bg-red-950/90 border-2 border-red-500 text-red-100 shadow-[0_0_15px_rgba(239,68,68,0.35)]'
                                : 'bg-black/40 border border-gray-800 text-gray-400 opacity-60'
                            }`}
                          >
                            <span className="w-6 h-6 rounded-md bg-black text-white font-black text-xs flex items-center justify-center shrink-0">
                              {optionLetter}
                            </span>
                            <div className="flex-1 overflow-x-auto py-0.5 break-words font-medium leading-snug">
                              {renderChoiceContent(currentQ, idx)}
                            </div>
                            {isCorrectOption && (
                              <span className="text-[10px] font-black uppercase text-emerald-400 bg-emerald-900/60 px-2 py-0.5 rounded border border-emerald-500/40 shrink-0">
                                ✓ Correct
                              </span>
                            )}
                            {isSelectedOption && !isCorrectOption && (
                              <span className="text-[10px] font-black uppercase text-red-400 bg-red-900/60 px-2 py-0.5 rounded border border-red-500/40 shrink-0">
                                ✗ Your Pick
                              </span>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  {/* Bottom Action Button: Pinned to bottom, NEVER overlaps choices */}
                  <div className="shrink-0 pt-2 border-t border-gray-800">
                    {showSubquestionMenu ? (
                      <div className="flex gap-2 w-full">
                        <button
                          onClick={continueSubquestion}
                          className="flex-1 bg-yellow-400 hover:bg-yellow-300 text-black font-black py-2.5 px-3 rounded-xl text-xs transition-all active:scale-95 shadow"
                        >
                          Continue to Next Part ➡️
                        </button>
                        <button
                          onClick={abandonGroup}
                          className="bg-red-900 hover:bg-red-800 text-white font-bold py-2.5 px-3 rounded-xl text-xs transition-all active:scale-95 shadow"
                        >
                          Abandon Exercise (-{abandonGroupTurnCost} Turns)
                        </button>
                      </div>
                    ) : foeHp <= 0 ? (
                      waveIndex < totalWaves - 1 ? (
                        <button
                          onClick={nextQuestion}
                          disabled={isResolvingBattle}
                          className="w-full bg-gradient-to-r from-indigo-500 via-purple-500 to-indigo-600 hover:from-indigo-400 hover:to-purple-400 disabled:opacity-60 disabled:cursor-not-allowed text-white font-black py-3 px-4 rounded-xl shadow-xl text-sm sm:text-base tracking-wider uppercase transition-all hover:scale-[1.01] active:scale-95 flex items-center justify-center gap-2"
                        >
                          <span>
                            Next Wave ({waveIndex + 2}/{totalWaves}): {nextFoeName || "Next Foe"}
                          </span>
                          <span className="text-lg">➡️</span>
                        </button>
                      ) : (
                        <button
                          onClick={nextQuestion}
                          disabled={isActionBlocked}
                          className="w-full bg-gradient-to-r from-yellow-400 via-amber-400 to-yellow-500 hover:from-yellow-300 hover:to-amber-300 disabled:opacity-60 disabled:cursor-not-allowed text-black font-black py-3 px-4 rounded-xl shadow-xl text-sm sm:text-base tracking-wider uppercase transition-all hover:scale-[1.01] active:scale-95 flex items-center justify-center gap-2"
                        >
                          <GameIcon name="victory" fallback="🏆" size="sm" />
                          <span>{isResolvingBattle ? 'Saving your progress...' : 'Claim Victory!'}</span>
                          <span className="text-xl">{isResolvingBattle ? '⏳' : '🎉'}</span>
                        </button>
                      )
                    ) : playerHp <= 0 ? (
                      <button
                        onClick={nextQuestion}
                        disabled={isActionBlocked}
                        className="w-full bg-red-700 hover:bg-red-600 disabled:opacity-60 disabled:cursor-not-allowed text-white font-black py-3 px-4 rounded-xl shadow-xl text-sm sm:text-base tracking-wider uppercase transition-all hover:scale-[1.01] active:scale-95 flex items-center justify-center gap-2"
                      >
                        <GameIcon name="defeat" fallback="💀" size="sm" />
                        <span>{isResolvingBattle ? 'Saving your progress...' : 'You Have Fallen... Continue'}</span>
                        <span className="text-xl">{isResolvingBattle ? '⏳' : '➡️'}</span>
                      </button>
                    ) : (
                      <button
                        onClick={nextQuestion}
                        disabled={isActionBlocked}
                        className="w-full bg-yellow-400 hover:bg-yellow-300 disabled:opacity-60 disabled:cursor-not-allowed text-black font-black py-3 px-4 rounded-xl shadow-xl text-sm sm:text-base tracking-wider uppercase transition-all hover:scale-[1.01] active:scale-95 flex items-center justify-center gap-2"
                      >
                        <span>{isResolvingBattle ? 'Saving your progress...' : 'Next Question'}</span>
                        <span className="text-xl">{isResolvingBattle ? '⏳' : '➡️'}</span>
                      </button>
                    )}
                  </div>
                </div>
              )}

            </div>
          </div>
        </div>
      </footer>

      {/* 4. MODALS (OBJECTS, ESCAPE, SOLUTION) */}
      {showInventory && !isActionBlocked && (
        <ObjectsModal
          character={character}
          inventory={inventory}
          gameItems={gameItems}
          playerHp={playerHp}
          playerMaxHp={playerMaxHp}
          onUse={usePotion}
          onClose={() => setShowInventory(false)}
        />
      )}

      {showEscapeConfirm && !isActionBlocked && (
        <EscapeConfirm
          key={activeEscapeConfirm?.confirmId ?? 'escape'}
          isSaving={isResolvingBattle}
          onConfirm={() => executeEscape(activeEscapeConfirm ?? null)}
          onCancel={() => {
            if (isActionBlocked) return;
            if (cancelEscapeConfirm) {
              cancelEscapeConfirm(activeEscapeConfirm ?? null);
            } else {
              setShowEscapeConfirm(false);
            }
          }}
        />
      )}

      {showSolutionModal && (
        <SolutionModal
          question={currentQ}
          selectedChoice={selectedChoice}
          user={user || null}
          character={character}
          subArea={subArea}
          onClose={() => setShowSolutionModal(false)}
        />
      )}

      {showDirectReportModal && (
        <ReportIssueModal
          user={user || null}
          character={character}
          question={currentQ}
          selectedChoice={selectedChoice}
          subArea={subArea}
          onClose={() => setShowDirectReportModal(false)}
        />
      )}

      {/* SPECIAL FIGHT PHASE SHIFT OVERLAY & RIGHT-TO-LEFT BLACK WIPE */}
      {specialFightActive && activeSpecialFightId && (() => {
        const def = getSpecialFightById(activeSpecialFightId);
        if (!def) return null;
        const FightComponent = def.component;
        const showFightComponent = specialFightStage === 'reveal' || specialFightStage === 'active';

        return (
          <>
            {showFightComponent && (
              <div className="fixed inset-0 z-40 bg-black/95 backdrop-blur-xl flex flex-col p-2 sm:p-4 animate-in fade-in duration-300">
                <div className="flex-1 max-w-6xl w-full mx-auto rounded-3xl overflow-hidden border-2 border-indigo-500/50 shadow-[0_0_50px_rgba(99,102,241,0.4)] relative">
                  <FightComponent
                    foe={foe}
                    character={character}
                    onComplete={(res) => {
                      if (onCompleteSpecialFight) onCompleteSpecialFight(res);
                    }}
                    isTestMode={false}
                  />
                </div>
              </div>
            )}

            {/* BLACK SCREEN WIPE TRANSITION (Right to Left) */}
            {(specialFightStage === 'wipe' || specialFightStage === 'reveal') && (
              <div
                className={`fixed inset-0 z-50 pointer-events-auto bg-black overflow-hidden ${
                  specialFightStage === 'wipe' ? 'animate-black-wipe-in' : 'animate-black-fade-out'
                }`}
              >
                {/* Soft gradient leading shadow on the left edge as it sweeps from right to left */}
                <div className="absolute top-0 bottom-0 -left-40 w-40 bg-gradient-to-r from-transparent to-black pointer-events-none" />
              </div>
            )}
          </>
        );
      })()}
    </main>
  );
}

// Durability Bar for Battle Screen (follows Health Bar color palette & logic)
function BattleDurabilityBar({ current, max }: { current: number; max: number }) {
  const safeMax = max > 0 ? max : 1;
  const pct = Math.max(0, Math.min(100, (current / safeMax) * 100));
  const isBroken = current <= 0;

  // Exact health bar palette: >50% green, 20-50% orange/yellow, <=20% red/pulsing, 0% dark red
  let colorClass = "bg-green-500";
  if (pct <= 50) colorClass = "bg-yellow-500";
  if (pct <= 20) colorClass = "bg-red-500 animate-pulse";
  if (isBroken) colorClass = "bg-red-700";

  return (
    <div className="w-full space-y-0.5">
      <div className="flex justify-between items-center text-[9px] font-bold">
        <span className="text-gray-400 uppercase tracking-tighter">Durability</span>
        <span className={isBroken ? "text-red-400 font-black animate-pulse" : "text-gray-300 font-mono"}>
          {current}/{max} {isBroken ? "• BROKEN" : ""}
        </span>
      </div>
      <div className="w-full h-1.5 bg-gray-950 rounded-full overflow-hidden border border-white/10">
        <div 
          className={`h-full ${colorClass} transition-all duration-300`} 
          style={{ width: `${pct}%` }} 
        />
      </div>
    </div>
  );
}

// OBJECTS MODAL: EQUIPPED GEAR (LEFT) + CONSUMABLES & OTHER ITEMS (RIGHT)
function ObjectsModal({
  character,
  inventory,
  gameItems,
  playerHp,
  playerMaxHp,
  onUse,
  onClose,
}: {
  character: Character | null;
  inventory: InventoryItem[];
  gameItems: Record<string, GameItem>;
  playerHp: number;
  playerMaxHp: number;
  onUse: (item: InventoryItem) => void;
  onClose: () => void;
}) {
  const equipSlots: Array<{ key: 'mainHand' | 'offHand' | 'armor' | 'head'; label: string; icon: string; iconName: string }> = [
    { key: 'mainHand', label: 'Main Hand', icon: '⚔️', iconName: 'equippedMainHand' },
    { key: 'offHand', label: 'Off Hand', icon: '🛡️', iconName: 'equippedOffHand' },
    { key: 'armor', label: 'Armor', icon: '🥋', iconName: 'equippedArmor' },
    { key: 'head', label: 'Head', icon: '👑', iconName: 'equippedHead' },
  ];

  // Helper: detect consumable potions / food
  const isConsumable = (def?: GameItem) => {
    if (!def) return false;
    return def.type === 'potion' || !!def.stats?.heal || def.name.toLowerCase().includes('potion');
  };

  // Consumables in backpack (not equipped)
  const consumableInstances = inventory.filter((item) => {
    const isEquipped = Object.values(character?.equipment || {}).includes(item.instanceId);
    if (isEquipped) return false;
    const def = gameItems[item.itemId];
    return isConsumable(def);
  });

  const groupedConsumables = consumableInstances.reduce(
    (acc: Record<string, { item: InventoryItem; quantity: number }>, currentItem) => {
      if (!acc[currentItem.itemId]) {
        acc[currentItem.itemId] = { item: currentItem, quantity: 0 };
      }
      acc[currentItem.itemId].quantity++;
      return acc;
    },
    {}
  );
  const displayConsumables = Object.values(groupedConsumables);

  // Other items (passives, charms, collectibles in backpack)
  const otherItems = inventory.filter((item) => {
    const isEquipped = Object.values(character?.equipment || {}).includes(item.instanceId);
    if (isEquipped) return false;
    const def = gameItems[item.itemId];
    return def && !isConsumable(def);
  });

  return (
    <div className="fixed inset-0 bg-black/85 backdrop-blur-md flex items-center justify-center z-50 p-3 sm:p-5 animate-in fade-in duration-150">
      <div className="bg-gray-900 border-2 border-white/20 rounded-2xl w-full max-w-4xl max-h-[90vh] flex flex-col shadow-2xl text-white overflow-hidden">
        {/* Header */}
        <div className="px-5 py-3.5 border-b border-gray-800 flex justify-between items-center bg-gray-800/40">
          <div>
            <h2 className="text-xl sm:text-2xl font-black flex items-center gap-2">
              <GameIcon name="inventory" fallback="🎒" size="md" />
              <span>Gear & Items</span>
            </h2>
          </div>
          <button
            onClick={onClose}
            className="w-8 h-8 rounded-full bg-gray-800 hover:bg-gray-700 text-gray-400 hover:text-white flex items-center justify-center font-bold transition-colors"
          >
            ✕
          </button>
        </div>

        {/* 2-Column Content */}
        <div className="p-4 sm:p-5 overflow-y-auto custom-scrollbar flex-1 grid grid-cols-1 md:grid-cols-2 gap-5 min-h-0">
          
          {/* LEFT COLUMN: EQUIPPED GEAR (LOCKED DURING BATTLE) */}
          <div className="space-y-3">
            <div className="flex justify-between items-center pb-1.5 border-b border-gray-800">
              <h3 className="text-sm font-black uppercase tracking-wider text-yellow-400 flex items-center gap-1.5">
                <GameIcon name="equippedGear" fallback="🎒" size="xs" />
                <span>Equipped Gear</span>
              </h3>
              <span className="text-[10px] font-bold bg-yellow-500/20 text-yellow-300 border border-yellow-500/30 px-2 py-0.5 rounded-full inline-flex items-center gap-1">
                <GameIcon name="lock" fallback="🔒" size="xs" />
                <span>Locked during battle</span>
              </span>
            </div>

            <div className="space-y-2.5">
              {equipSlots.map((slot) => {
                const equippedId = character?.equipment?.[slot.key];
                const instance = equippedId ? inventory.find((i) => i.instanceId === equippedId) : null;
                const def = instance ? gameItems[instance.itemId] : null;
                const isWeapon = slot.key === "mainHand" || slot.key === "offHand";
                const isBroken = isWeapon && instance ? isBrokenWeaponInstance(instance, def) : false;
                const s = def?.stats || {};

                if (!def || !instance) {
                  return (
                    <div
                      key={slot.key}
                      className="p-3 rounded-xl bg-gray-800/30 border border-dashed border-gray-700/70 flex items-center gap-3 text-gray-500"
                    >
                      <GameIcon name={slot.iconName} fallback={slot.icon} size="xl" className="opacity-50" />
                      <div>
                        <div className="text-[10px] font-black uppercase tracking-wider text-gray-400">
                          {slot.label}
                        </div>
                        <div className="text-xs italic text-gray-500">Empty Slot</div>
                      </div>
                    </div>
                  );
                }

                return (
                  <div
                    key={slot.key}
                    className={`p-3 rounded-xl transition-all ${
                      isBroken
                        ? 'bg-red-950/40 border-2 border-red-600/70 shadow-[0_0_12px_rgba(220,38,38,0.25)]'
                        : 'bg-gray-800/80 border border-white/15'
                    }`}
                  >
                    <div className="flex items-start gap-3">
                      {/* Image / Thumbnail */}
                      <div className="w-11 h-11 rounded-lg bg-gray-900 border border-white/20 shrink-0 flex items-center justify-center overflow-hidden shadow-inner">
                        {def.imageUrl ? (
                          <img src={def.imageUrl} alt={def.name} className="w-full h-full object-cover" />
                        ) : (
                          <GameIcon name={slot.iconName} fallback={slot.icon} size="xl" className="opacity-50" />
                        )}
                      </div>

                      {/* Info & Stats */}
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="text-[9px] font-black bg-gray-700/80 text-gray-300 px-1.5 py-0.5 rounded uppercase">
                            {slot.label}
                          </span>
                          <span className={`text-xs font-bold truncate ${isBroken ? 'text-red-400 font-black' : 'text-white'}`}>
                            {def.name}
                          </span>
                        </div>

                        {/* Durability bar with health bar palette (only for weapons with valid durability) */}
                        {(() => {
                          if (!isWeapon) return null;
                          const dur = resolveItemDurability(instance, def);
                          if (!dur.hasDurability || dur.maxDurability === null || dur.currentDurability === null) {
                            return null;
                          }
                          return (
                            <div className="mt-1.5 max-w-[200px]">
                              <BattleDurabilityBar current={dur.currentDurability} max={dur.maxDurability} />
                            </div>
                          );
                        })()}

                        {/* Stats Badges */}
                        <div className="flex flex-wrap gap-1 mt-2 text-[10px]">
                          {s.a ? <span className="px-1.5 py-0.5 rounded bg-red-950/60 border border-red-500/40 text-red-300 font-bold">A +{s.a}</span> : null}
                          {s.b ? <span className="px-1.5 py-0.5 rounded bg-orange-950/60 border border-orange-500/40 text-orange-300 font-bold">B +{s.b}</span> : null}
                          {s.c ? <span className="px-1.5 py-0.5 rounded bg-blue-950/60 border border-blue-500/40 text-blue-300 font-bold">C +{s.c}</span> : null}
                          {s.d ? <span className="px-1.5 py-0.5 rounded bg-green-950/60 border border-green-500/40 text-green-300 font-bold">Focus (D) +{s.d}</span> : null}
                          {s.xBonus ? <span className="px-1.5 py-0.5 rounded bg-indigo-950/60 border border-indigo-500/40 text-indigo-300 font-bold">Difficulty (x) +{s.xBonus}</span> : null}
                          {s.damage?.mult ? (
                            <span className="px-1.5 py-0.5 rounded bg-purple-950/60 border border-purple-500/40 text-purple-300 font-bold">
                              💥 Damage (k) +{Math.round((s.damage.mult > 1 ? s.damage.mult - 1 : s.damage.mult) * 100)}%
                            </span>
                          ) : null}
                          {s.maxHp?.flat ? (
                            <span className="px-1.5 py-0.5 rounded bg-pink-950/60 border border-pink-500/40 text-pink-300 font-bold inline-flex items-center gap-1">
                              <GameIcon name="hp" fallback="❤️" size="xs" /> +{s.maxHp.flat} Max HP
                            </span>
                          ) : null}
                          {getFactorPercentBonus(s.maxHp?.mult) !== 0 ? (
                            <span className="px-1.5 py-0.5 rounded bg-pink-950/60 border border-pink-500/40 text-pink-300 font-bold inline-flex items-center gap-1">
                              <GameIcon name="hp" fallback="❤️" size="xs" /> {getFactorPercentBonus(s.maxHp?.mult) >= 0 ? '+' : ''}{Math.round(getFactorPercentBonus(s.maxHp?.mult) * 100)}% Max HP
                            </span>
                          ) : null}
                          {s.time?.flat ? (
                            <span className="px-1.5 py-0.5 rounded bg-yellow-950/60 border border-yellow-500/40 text-yellow-300 font-bold inline-flex items-center gap-1">
                              <GameIcon name="timer" fallback="⏳" size="xs" /> +{s.time.flat}s Question Time
                            </span>
                          ) : null}
                          {getFactorPercentBonus(s.time?.mult) !== 0 ? (
                            <span className="px-1.5 py-0.5 rounded bg-yellow-950/60 border border-yellow-500/40 text-yellow-300 font-bold inline-flex items-center gap-1">
                              <GameIcon name="timer" fallback="⏳" size="xs" /> {getFactorPercentBonus(s.time?.mult) >= 0 ? '+' : ''}{Math.round(getFactorPercentBonus(s.time?.mult) * 100)}% Question Time
                            </span>
                          ) : null}
                        </div>

                        {isBroken && (
                          <div className="text-[10px] text-red-400 font-bold uppercase mt-1 animate-pulse">
                            ⚠️ Item broken • stats deactivated
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* RIGHT COLUMN: CONSUMABLES & OTHER OBJECTS */}
          <div className="space-y-3">
            <div className="flex justify-between items-center pb-1.5 border-b border-gray-800">
              <h3 className="text-sm font-black uppercase tracking-wider text-green-400 flex items-center gap-1.5">
                <GameIcon name="potion" fallback="🧪" size="xs" />
                <span>Consumables & Bag Items</span>
              </h3>
              <span className="text-[10px] text-gray-400 font-bold font-mono">
                HP: {playerHp}/{playerMaxHp}
              </span>
            </div>

            {/* Consumables List */}
            <div className="space-y-2.5">
              {displayConsumables.length > 0 ? (
                displayConsumables.map(({ item, quantity }) => {
                  const gameItem = gameItems[item.itemId];
                  const s = gameItem?.stats || {};
                  const healFlat = s.heal?.flat || 0;
                  const healPct = getHealPercentFraction(s.heal?.mult);
                  const maxHpPct = getFactorPercentBonus(s.maxHp?.mult);
                  const timePct = getFactorPercentBonus(s.time?.mult);
                  const hasBuffs = itemHasCombatBuffs(gameItem);
                  const isHpFull = playerHp >= playerMaxHp;
                  const canDrink = !isHpFull || hasBuffs;

                  const healParts: string[] = [];
                  if (healFlat > 0) healParts.push(`+${healFlat} HP`);
                  if (healPct > 0) healParts.push(`+${Math.round(healPct * 100)}% Max HP Healing`);
                  const healLabel =
                    healParts.length > 0
                      ? healParts.join(', ')
                      : hasBuffs
                      ? 'Temporary Combat Buff'
                      : 'Restores HP';

                  return (
                    <div
                      key={item.instanceId}
                      className="bg-gray-800/80 rounded-xl p-3 flex justify-between items-center border border-white/10 hover:border-white/20 transition-all gap-3"
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <div className="w-10 h-10 rounded-lg bg-gray-900 border border-white/10 shrink-0 flex items-center justify-center overflow-hidden">
                          {gameItem?.imageUrl ? (
                            <img src={gameItem.imageUrl} alt={gameItem.name} className="w-full h-full object-cover" />
                          ) : (
                            <GameIcon name="potion" fallback="🧪" size="md" />
                          )}
                        </div>
                        <div className="min-w-0">
                          <h4 className="font-bold text-xs sm:text-sm text-white truncate">
                            {gameItem?.name || 'Item'}{' '}
                            <span className="text-yellow-400 font-mono text-xs">(x{quantity})</span>
                          </h4>
                          <p className="text-[11px] text-green-300 font-semibold mt-0.5">
                            {healLabel}
                          </p>

                          {/* Potion Stat Buff Badges */}
                          {hasBuffs && (
                            <div className="flex flex-wrap gap-1 mt-1 text-[9px]">
                              {s.d ? <span className="px-1.5 py-0.5 rounded bg-green-950/70 border border-green-500/50 text-green-300 font-bold font-mono">+{s.d} Focus (D) during battle</span> : null}
                              {s.c ? <span className="px-1.5 py-0.5 rounded bg-blue-950/70 border border-blue-500/50 text-blue-300 font-bold font-mono">C {s.c > 0 ? '+' : ''}{s.c} during battle</span> : null}
                              {s.b ? <span className="px-1.5 py-0.5 rounded bg-orange-950/70 border border-orange-500/50 text-orange-300 font-bold font-mono">B {s.b > 0 ? '+' : ''}{s.b} during battle</span> : null}
                              {s.a ? <span className="px-1.5 py-0.5 rounded bg-red-950/70 border border-red-500/50 text-red-300 font-bold font-mono">A {s.a > 0 ? '+' : ''}{s.a} during battle</span> : null}
                              {s.xBonus ? <span className="px-1.5 py-0.5 rounded bg-indigo-950/70 border border-indigo-500/50 text-indigo-300 font-bold font-mono">Difficulty (x) +{s.xBonus}</span> : null}
                              {s.damage?.mult ? <span className="px-1.5 py-0.5 rounded bg-purple-950/70 border border-purple-500/50 text-purple-300 font-bold font-mono">Damage (k) +{Math.round(s.damage.mult * 100)}%</span> : null}
                              {s.maxHp?.flat ? <span className="px-1.5 py-0.5 rounded bg-pink-950/70 border border-pink-500/50 text-pink-300 font-bold font-mono">+{s.maxHp.flat} Max HP</span> : null}
                              {maxHpPct !== 0 ? <span className="px-1.5 py-0.5 rounded bg-pink-950/70 border border-pink-500/50 text-pink-300 font-bold font-mono">{maxHpPct >= 0 ? '+' : ''}{Math.round(maxHpPct * 100)}% Max HP</span> : null}
                              {s.time?.flat ? <span className="px-1.5 py-0.5 rounded bg-yellow-950/70 border border-yellow-500/50 text-yellow-300 font-bold font-mono">+{s.time.flat}s Question Time (this Q)</span> : null}
                              {timePct !== 0 ? <span className="px-1.5 py-0.5 rounded bg-yellow-950/70 border border-yellow-500/50 text-yellow-300 font-bold font-mono">{timePct >= 0 ? '+' : ''}{Math.round(timePct * 100)}% Question Time (this Q)</span> : null}
                            </div>
                          )}

                          {gameItem?.description && (
                            <p className="text-[10px] text-gray-400 truncate max-w-xs mt-0.5">{gameItem.description}</p>
                          )}
                        </div>
                      </div>

                      <button
                        onClick={() => onUse(item)}
                        disabled={!canDrink}
                        className={`font-bold py-1.5 px-4 rounded-xl text-xs transition-all active:scale-95 shrink-0 ${
                          !canDrink
                            ? 'bg-gray-700 text-gray-400 cursor-not-allowed opacity-60'
                            : 'bg-emerald-600 hover:bg-emerald-500 text-white shadow-lg'
                        }`}
                      >
                        {!canDrink ? 'Full HP' : 'Drink'}
                      </button>
                    </div>
                  );
                })
              ) : (
                <div className="p-6 text-center text-gray-400 text-xs italic bg-gray-800/30 rounded-xl border border-gray-700/60">
                  No usable potions in your backpack.
                </div>
              )}
            </div>

            {/* Other Bag Items (Passives, Relics, Unused Gear) */}
            {otherItems.length > 0 && (
              <div className="pt-3 border-t border-gray-800 space-y-2">
                <div className="text-xs font-bold text-gray-400 uppercase tracking-wider flex items-center gap-1.5">
                  <GameIcon name="inventory" fallback="🎒" size="xs" /> Other Bag Items
                </div>
                <div className="space-y-1.5 max-h-36 overflow-y-auto custom-scrollbar pr-1">
                  {otherItems.map((item) => {
                    const gameItem = gameItems[item.itemId];
                    if (!gameItem) return null;
                    return (
                      <div
                        key={item.instanceId}
                        className="p-2 rounded-lg bg-gray-800/50 border border-gray-700/50 flex items-center justify-between text-xs"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          {gameItem.imageUrl ? (
                            <img src={gameItem.imageUrl} alt={gameItem.name} className="w-6 h-6 rounded object-cover shrink-0" />
                          ) : (
                            <GameIcon name="inventory" fallback="📦" size="sm" />
                          )}
                          <span className="font-semibold text-gray-300 truncate">{gameItem.name}</span>
                        </div>
                        <span className="text-[10px] text-gray-500 uppercase font-mono shrink-0">
                          {gameItem.type}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-gray-800 bg-gray-800/40 flex justify-end">
          <button
            onClick={onClose}
            className="w-full sm:w-auto bg-gray-700 hover:bg-gray-600 text-white font-bold py-2 px-6 rounded-xl text-xs transition-all active:scale-95 shadow"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

// ESCAPE CONFIRM MODAL
function EscapeConfirm({
  isSaving = false,
  onConfirm,
  onCancel,
}: {
  isSaving?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="fixed inset-0 bg-black/85 backdrop-blur-md flex items-center justify-center z-50 p-4 animate-in fade-in duration-150">
      <div className="bg-gray-900 border-2 border-red-500/50 rounded-2xl p-6 w-full max-w-sm text-center text-white shadow-2xl space-y-4">
        <div className="flex justify-center">
          <GameIcon name="escape" fallback="🏃" size="2xl" />
        </div>
        <h2 className="text-2xl font-black">Flee Battle?</h2>
        <div className="flex justify-around gap-3 pt-2">
          <button
            onClick={onConfirm}
            disabled={isSaving}
            className="w-full bg-red-600 hover:bg-red-700 disabled:opacity-60 disabled:cursor-not-allowed text-white font-bold py-2.5 px-4 rounded-xl transition-all active:scale-95"
          >
            {isSaving ? 'Saving your progress...' : 'Yes, Escape'}
          </button>
          <button
            onClick={onCancel}
            disabled={isSaving}
            className="w-full bg-gray-700 hover:bg-gray-600 disabled:opacity-60 disabled:cursor-not-allowed text-white font-bold py-2.5 px-4 rounded-xl transition-all active:scale-95"
          >
            Keep Fighting
          </button>
        </div>
      </div>
    </div>
  );
}


