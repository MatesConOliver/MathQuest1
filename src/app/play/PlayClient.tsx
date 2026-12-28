
'use client';

import { useAuth } from './hooks/useAuth';
import { useGameData } from './hooks/useGameData';
import { useBattle } from './hooks/useBattle';

import { Lobby } from './components/Lobby';
import { BattleIntro } from './components/BattleIntro';
import { BattleScreen } from './components/BattleScreen';
import { VictoryScreen } from './components/VictoryScreen';
import { DefeatScreen } from './components/DefeatScreen';
import { SaveRecoveryScreen } from './components/SaveRecoveryScreen';
import { StoryPlayer } from '@/components/StoryPlayer';
import { LoadingScreen } from '@/components/LoadingScreen';
import { resolvePhase2SpeedPercent } from '@/lib/combatTimer';

export default function PlayClient() {
  const { user, isLoading: isAuthLoading } = useAuth();
  const {
    character,
    setCharacter,
    encounters,
    gameItems,
    foes,
    subAreas,
    activeStory,
    msg: gameDataMsg,
    setMsg,
    isLoading: isGameDataLoading,
    getFoe,
    getSubArea,
    getLocation,
    completeStory,
  } = useGameData(user);

  const battle = useBattle({
    user,
    character,
    encounters,
    gameItems,
    foes,
    setCharacter,
  });

  if (isAuthLoading || isGameDataLoading || !character) {
    return <LoadingScreen />;
  }

  if (activeStory) {
    return <StoryPlayer story={activeStory} onComplete={completeStory} />;
  }
  
  const currentSubArea = battle.currentEncounter ? getSubArea(battle.currentEncounter.subAreaId) : null;
  const currentLocation = battle.currentEncounter
    ? (currentSubArea ? getLocation(currentSubArea.locationId) : getLocation(battle.currentEncounter.locationId))
    : null;

  switch (battle.mode) {
    case 'intro':
      return (
        <BattleIntro
          encounter={battle.currentEncounter}
          foe={battle.foe}
          waveFoes={battle.waves.map((w) => w.foe)}
          questionCount={battle.questions.length}
          onStartBattle={battle.handleStartBattle}
          character={character}
        />
      );
    case 'battle':
      return (
        <BattleScreen
          character={character}
          foe={battle.foe}
          waveIndex={battle.currentWaveIndex}
          totalWaves={battle.waves.length}
          nextFoeName={battle.waves[battle.currentWaveIndex + 1]?.foe?.name}
          currentQuestion={battle.currentQuestion}
          currentQIndex={battle.currentQIndex}
          totalQuestions={battle.questions.length}
          playerHp={battle.playerHp}
          playerMaxHp={battle.playerMaxHp}
          foeHp={battle.foeHp}
          msg={battle.msg}
          timeLeft={battle.timeLeft}
          totalTime={battle.totalTime}
          isPaused={battle.isPaused}
          isEscaping={battle.isEscaping}
          isQuestionResolved={battle.isQuestionResolved}
          isResolvingBattle={battle.isResolvingBattle}
          resolvingOutcome={battle.resolvingOutcome}
          selectedChoice={battle.selectedChoice}
          gameItems={battle.gameItems}
          inventory={battle.availableInventory}
          showInventory={battle.showInventory}
          setShowInventory={battle.setShowInventory}
          showEscapeConfirm={battle.showEscapeConfirm}
          setShowEscapeConfirm={battle.setShowEscapeConfirm}
          activeEscapeConfirm={battle.activeEscapeConfirm}
          cancelEscapeConfirm={battle.cancelEscapeConfirm}
          showSubquestionMenu={battle.showSubquestionMenu}
          abandonGroupTurnCost={battle.abandonGroupTurnCost}
          handleAnswer={battle.handleAnswer}
          nextQuestion={battle.nextQuestion}
          continueSubquestion={battle.continueSubquestion}
          abandonGroup={battle.abandonGroup}
          skipQuestion={battle.skipQuestion}
          executeEscape={battle.executeEscape}
          usePotion={battle.usePotion}
          subArea={currentSubArea}
          locationOrder={currentLocation?.order ?? null}
          locationName={currentLocation?.name}
          combatEffect={battle.combatEffect}
          user={user}
          specialFightActive={battle.specialFightActive}
          activeSpecialFightId={battle.activeSpecialFightId}
          isPhase2={battle.isPhase2}
          phase2SpeedPercent={resolvePhase2SpeedPercent(battle.currentEncounter?.phase2TimeSpeedPercent)}
          onCompleteSpecialFight={battle.handleSpecialFightComplete}
          combatBuffs={battle.combatBuffs}
        />
      );
    case 'win':
      return (
        <VictoryScreen
          character={character}
          levelUpData={battle.levelUpData}
          lootDrops={battle.lootDrops}
          onFightAgain={battle.handleFightAgain}
          onReturnToMap={battle.handleReturnToMap}
          xpReward={battle.xpReward}
          goldReward={battle.goldReward}
          skillGains={battle.skillGains}
          earnedPkmReward={battle.earnedPkmReward}
          levelUpPkmRewards={battle.levelUpPkmRewards}
        />
      );
    case 'lose':
      return <DefeatScreen msg={battle.msg} onTryAgain={battle.handleFightAgain} onReturnToMap={battle.handleReturnToMap} />;
    case 'save_error':
      return (
        <SaveRecoveryScreen
          outcome={battle.pendingSaveOutcome || 'win'}
          isRetrying={battle.isRetryingSave}
          retryFailed={battle.saveRetryFailed}
          onRetry={battle.handleRetryPendingSave}
        />
      );
    case 'sync_error':
      return (
        <SaveRecoveryScreen
          variant="sync_error"
          outcome={battle.postWriteSyncOutcome || 'win'}
          isRetrying={battle.isSyncingCharacter}
          retryFailed={battle.syncCharacterFailed}
          onRetry={battle.handleRetryCharacterSync}
        />
      );
    default:
      return (
        <Lobby
          encounters={encounters}
          onStartEncounter={battle.handleStartEncounter}
          msg={gameDataMsg || battle.msg}
          encounterWinCounts={character.encounterWins || {}}
          getFoe={getFoe}
        />
      );
  }
}
