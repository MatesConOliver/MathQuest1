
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
import Link from 'next/link';
import { StoryPlayer } from '@/components/StoryPlayer';
import { LoadingScreen } from '@/components/LoadingScreen';
import { resolvePhase2SpeedPercent } from '@/lib/combatTimer';
import { CHECKING_STORY_MSG } from '@/lib/postBattleStories';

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
    activeStoryOrigin,
    msg: gameDataMsg,
    setMsg,
    isLoading: isGameDataLoading,
    loadError,
    retryLoad,
    getFoe,
    getSubArea,
    getLocation,
    completeStory,
    setActiveStory,
  } = useGameData(user);

  const battle = useBattle({
    user,
    character,
    encounters,
    gameItems,
    foes,
    setCharacter,
  });

  if (!isAuthLoading && !isGameDataLoading && loadError && !character) {
    return (
      <main className="min-h-screen bg-gray-950 text-gray-100 flex items-center justify-center px-4">
        <div className="max-w-md w-full rounded-2xl border border-amber-500/30 bg-gray-900/95 p-6 text-center shadow-2xl space-y-4">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full border border-amber-500/30 bg-amber-500/10 text-2xl">
            ⚠️
          </div>
          <h1 className="text-xl font-bold text-white">We couldn&apos;t load your adventure</h1>
          <p className="text-sm text-gray-300">
            Please check your internet connection and try again. Your saved progress has not been changed.
          </p>
          <div className="flex flex-col sm:flex-row gap-2 justify-center pt-2">
            <button
              type="button"
              onClick={retryLoad}
              className="rounded-lg bg-amber-500 px-4 py-2.5 text-sm font-semibold text-gray-950 transition-colors hover:bg-amber-400"
            >
              Try again
            </button>
            <Link
              href="/map"
              className="rounded-lg border border-white/15 bg-white/5 px-4 py-2.5 text-sm font-semibold text-gray-200 transition-colors hover:bg-white/10"
            >
              Return to World Map
            </Link>
          </div>
        </div>
      </main>
    );
  }

  if (isAuthLoading || isGameDataLoading || !character) {
    return <LoadingScreen />;
  }

  if (battle.isPostBattleStoryFetchError) {
    return (
      <main className="min-h-screen flex items-center justify-center bg-gray-950 text-white p-4">
        <div className="max-w-sm w-full rounded-2xl border border-amber-500/40 bg-gray-900 p-6 text-center space-y-4">
          <h2 className="text-lg font-bold">Could not check story</h2>
          <p className="text-sm text-gray-300">{battle.postBattleStoryFetchErrorMsg}</p>
          <div className="flex flex-col gap-2">
            <button
              type="button"
              onClick={battle.handleRetryPostBattleStoryFetch}
              className="w-full rounded-lg bg-amber-500 px-4 py-2.5 text-sm font-bold text-gray-950 hover:bg-amber-400"
            >
              Retry Story Check
            </button>
            <button
              type="button"
              onClick={battle.handleContinueWithoutPostBattleStory}
              className="w-full rounded-lg border border-white/15 bg-white/5 px-4 py-2 text-sm font-semibold text-gray-200 hover:bg-white/10"
            >
              Continue to Map
            </button>
          </div>
        </div>
      </main>
    );
  }

  if (battle.activePostBattleStory) {
    if (battle.postBattleStorySaveError) {
      return (
        <main className="min-h-screen flex items-center justify-center bg-gray-950 text-white p-4">
          <div className="max-w-sm w-full rounded-2xl border border-amber-500/40 bg-gray-900 p-6 text-center space-y-4">
            <h2 className="text-lg font-bold">Could not save story reward</h2>
            <p className="text-sm text-gray-300">{battle.postBattleStorySaveError}</p>
            <div className="flex flex-col gap-2">
              <button
                type="button"
                onClick={() => void battle.handleCompletePostBattleStory()}
                className="w-full rounded-lg bg-amber-500 px-4 py-2.5 text-sm font-bold text-gray-950 hover:bg-amber-400"
              >
                Retry Save
              </button>
              <button
                type="button"
                onClick={battle.handleSkipErroredPostBattleStory}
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
        story={battle.activePostBattleStory.story}
        origin={battle.activePostBattleStory.origin}
        onComplete={() => void battle.handleCompletePostBattleStory()}
        onStaleRun={battle.handleReturnToMap}
        onInvalidStory={battle.handleSkipErroredPostBattleStory}
      />
    );
  }

  if (activeStory && battle.mode === 'lobby') {
    return (
      <StoryPlayer
        story={activeStory}
        origin={activeStoryOrigin}
        onComplete={completeStory}
        onStaleRun={() => {
          setActiveStory(null);
          retryLoad();
        }}
      />
    );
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
          answerOrder={battle.answerOrder}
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
          lootItems={battle.lootItems}
          claimedManualStoryRewards={battle.claimedManualStoryRewards}
          onFightAgain={battle.handleFightAgain}
          onReturnToMap={battle.handleReturnToMap}
          xpReward={battle.xpReward}
          goldReward={battle.goldReward}
          skillGains={battle.skillGains}
          earnedPkmReward={battle.earnedPkmReward}
          levelUpPkmRewards={battle.levelUpPkmRewards}
          fightAgainDisabled={battle.fightAgainBlocked || battle.isPostBattleNavigationLocked}
          fightAgainDisabledReason={
            battle.fightAgainBlocked ? undefined : ''
          }
          returnDisabled={battle.isPostBattleNavigationLocked}
          confirmedWithoutDetails={battle.victoryWithoutDetails}
          pendingNotice={battle.isCheckingPostBattleStory ? CHECKING_STORY_MSG : undefined}
        />
      );
    case 'lose':
      return (
        <DefeatScreen
          msg={battle.msg}
          onTryAgain={battle.handleFightAgain}
          onReturnToMap={battle.handleReturnToMap}
          returnDisabled={battle.isPostBattleNavigationLocked}
          tryAgainDisabled={battle.isPostBattleNavigationLocked}
          tryAgainDisabledReason=""
          pendingNotice={battle.isCheckingPostBattleStory ? CHECKING_STORY_MSG : undefined}
        />
      );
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
    case 'stale_run':
      return (
        <SaveRecoveryScreen
          variant="stale_run"
          outcome={battle.pendingSaveOutcome || battle.postWriteSyncOutcome || 'win'}
          isRetrying={false}
          retryFailed={false}
          onRetry={battle.handleReturnToMap}
          onReturnToMap={battle.handleReturnToMap}
        />
      );
    case 'ownership_lost':
      return (
        <SaveRecoveryScreen
          variant="ownership_lost"
          outcome={battle.pendingSaveOutcome || battle.postWriteSyncOutcome || 'win'}
          isRetrying={false}
          retryFailed={false}
          onRetry={battle.handleReturnToMap}
          onReturnToMap={battle.handleReturnToMap}
        />
      );
    case 'checking_result':
      return (
        <SaveRecoveryScreen
          variant="checking_result"
          outcome={battle.postWriteSyncOutcome || battle.pendingSaveOutcome || 'escape'}
          isRetrying={battle.isCheckingBattleResult}
          retryFailed={battle.battleResultCheckFailed}
          onRetry={battle.handleCheckBattleResult}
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
