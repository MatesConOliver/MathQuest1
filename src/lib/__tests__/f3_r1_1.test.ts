import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { Character, GameItem, StoryEvent } from '@/types/game';
import {
  applyPostBattleFetchResult,
  applyPostBattleStoryAdvance,
  CHECKING_STORY_MSG,
  createInitialPostBattleStorySnapshot,
  fetchPostBattleStoryEntries,
  resolvePostBattleNavigationRequest,
  STORY_FETCH_ERROR_MSG,
  type FetchPostBattleStoriesParams,
  type LookupStoryRequest,
  type PostBattleStorySnapshot,
} from '@/lib/postBattleStories';
import { buildStoryCompletionTransaction } from '@/lib/storyRewards';
import type { StoryOrigin } from '@/lib/progression';
import { selectStoryForTrigger } from '../../../functions/src/storySelection';

const ROOT = process.cwd();
const readSource = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const arrayUnionMock = (...vals: string[]) => ({ __op: 'arrayUnion', vals });
const incrementMock = (val: number) => ({ __op: 'increment', val });

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeStory(id: string, overrides?: Partial<StoryEvent>): StoryEvent {
  return {
    id,
    title: `Story ${id}`,
    triggerType: 'ON_VICTORY',
    oneTime: true,
    pages: [{ text: `Content for ${id}`, speaker: 'Narrator' }],
    ...overrides,
  } as StoryEvent;
}

function makeCharacter(overrides?: Partial<Character>): Character {
  return {
    name: 'Lyra',
    level: 8,
    xp: 0,
    hp: 100,
    maxHp: 100,
    gold: 10,
    unspentPoints: 0,
    skills: {
      algebra: 0,
      functions: 0,
      geometry: 0,
      probabilityAndStatistics: 0,
      calculus: 0,
    },
    equipment: {
      weapon: null,
      armor: null,
      helmet: null,
      boots: null,
      accessory: null,
    },
    inventory: [],
    completedStoryEvents: [],
    rewardedStoryIds: [],
    storyFlags: [],
    pendingProgressionFlags: [],
    manualProgressionFlags: [],
    ...overrides,
  } as Character;
}

function applyMockTx<T>(
  initialDoc: Record<string, unknown>,
  cb: (cur: Record<string, unknown>) => { data: Record<string, unknown>; result: T }
): { nextDoc: Record<string, unknown>; result: T } {
  const { data, result } = cb({ ...initialDoc });
  const nextDoc: Record<string, unknown> = { ...initialDoc };
  for (const [key, value] of Object.entries(data)) {
    if (value && typeof value === 'object' && '__op' in value) {
      const op = value as { __op: string; vals?: string[]; val?: number };
      if (op.__op === 'increment') {
        const cur = typeof nextDoc[key] === 'number' ? (nextDoc[key] as number) : 0;
        nextDoc[key] = cur + (op.val ?? 0);
      } else if (op.__op === 'arrayUnion') {
        const cur = Array.isArray(nextDoc[key]) ? [...(nextDoc[key] as string[])] : [];
        for (const v of op.vals ?? []) {
          if (!cur.includes(v)) cur.push(v);
        }
        nextDoc[key] = cur;
      }
    } else {
      nextDoc[key] = value;
    }
  }
  return { nextDoc, result };
}

/**
 * Minimal behavioral harness mirroring `useBattle.ts`'s post-battle story coordinator,
 * navigation execution, `battleId` deduplication, and `uid`/`runId` origin cancellation.
 */
function createPostBattleHarness(
  origin: StoryOrigin,
  lookupStory: (req: LookupStoryRequest) => Promise<StoryEvent | null | undefined>
) {
  let snapshot: PostBattleStorySnapshot = createInitialPostBattleStorySnapshot();
  let fetchGen = 0;
  let liveOrigin: StoryOrigin | null = origin;
  const triggeredBattleIds = new Set<string>();
  const executedActions: Array<'navigate_map' | 'fight_again'> = [];
  const playedStoryIds: string[] = [];

  const startFetch = async (params: FetchPostBattleStoriesParams, opts?: { isRetry?: boolean }) => {
    const dedupeId = params.battleId || `${params.outcome}:${params.encounterId || 'unknown'}`;
    if (!opts?.isRetry && triggeredBattleIds.has(dedupeId)) {
      return;
    }
    triggeredBattleIds.add(dedupeId);
    const myGen = ++fetchGen;

    snapshot = {
      ...snapshot,
      status: 'fetching',
      origin: params.origin,
      errorMessage: '',
      lastFetchParams: params,
    };

    const outcome = await fetchPostBattleStoryEntries(
      params,
      lookupStory,
      () =>
        myGen === fetchGen &&
        liveOrigin !== null &&
        liveOrigin.uid === params.origin.uid &&
        liveOrigin.runId === params.origin.runId,
      snapshot.seenStoryIds
    );

    if (
      myGen !== fetchGen ||
      !liveOrigin ||
      liveOrigin.uid !== params.origin.uid ||
      liveOrigin.runId !== params.origin.runId
    ) {
      return;
    }

    const decision = applyPostBattleFetchResult(snapshot, outcome);
    snapshot = decision.snapshot;
    if (decision.action !== 'none') {
      executedActions.push(decision.action);
    }
  };

  const requestNav = (intent: 'map' | 'fight_again') => {
    const decision = resolvePostBattleNavigationRequest(snapshot, intent);
    snapshot = decision.snapshot;
    if (decision.action !== 'none') {
      executedActions.push(decision.action);
    }
  };

  const completeActiveStory = (
    charDoc: Record<string, unknown>,
    gameItems: Record<string, GameItem> = {}
  ): Record<string, unknown> => {
    const active = snapshot.queue.active;
    assert.ok(active, 'expected an active story to complete');
    playedStoryIds.push(active.story.id);
    const { nextDoc } = applyMockTx(charDoc, (cur) => {
      const built = buildStoryCompletionTransaction(cur, {
        story: active.story,
        gameItems,
        buildArrayUnion: arrayUnionMock,
        buildIncrement: incrementMock,
      });
      return { data: built.data, result: built.result };
    });
    const decision = applyPostBattleStoryAdvance(snapshot, active.origin);
    snapshot = decision.snapshot;
    if (decision.action !== 'none') {
      executedActions.push(decision.action);
    }
    return nextDoc;
  };

  const retryFetch = () => {
    assert.ok(snapshot.lastFetchParams, 'expected lastFetchParams for retry');
    return startFetch(snapshot.lastFetchParams, { isRetry: true });
  };

  const continueWithoutStory = () => {
    fetchGen += 1;
    snapshot = createInitialPostBattleStorySnapshot();
    executedActions.push('navigate_map');
  };

  const switchOrigin = (next: StoryOrigin | null) => {
    liveOrigin = next;
    if (
      snapshot.origin &&
      (!next || next.uid !== snapshot.origin.uid || next.runId !== snapshot.origin.runId)
    ) {
      fetchGen += 1;
      snapshot = createInitialPostBattleStorySnapshot();
    }
  };

  return {
    getSnapshot: () => snapshot,
    getExecutedActions: () => executedActions,
    getPlayedStoryIds: () => playedStoryIds,
    isCheckingNoticeVisible: () =>
      snapshot.status === 'fetching' && snapshot.pendingNavigation !== null,
    startFetch,
    requestNav,
    completeActiveStory,
    retryFetch,
    continueWithoutStory,
    switchOrigin,
  };
}

async function runTests() {
  const origin: StoryOrigin = { uid: 'u1', runId: 'run-1' };
  const tests: Array<{ name: string; fn: () => Promise<void> | void }> = [];
  const test = (name: string, fn: () => Promise<void> | void) => tests.push({ name, fn });

  // 1. Victory + immediate Return
  test('1. Victory + immediate Return preserves ON_VICTORY and navigates after completion', async () => {
    const victoryDeferred = createDeferred<StoryEvent | null>();
    const harness = createPostBattleHarness(origin, () => victoryDeferred.promise);

    const pending = harness.startFetch({
      outcome: 'win',
      battleId: 'b-win-1',
      encounterId: 'enc_library',
      oldLevel: 8,
      newLevel: 8,
      origin,
    });

    harness.requestNav('map');
    assert.equal(harness.getSnapshot().status, 'fetching');
    assert.equal(harness.getSnapshot().pendingNavigation, 'map');
    assert.equal(harness.isCheckingNoticeVisible(), true);
    assert.deepEqual(harness.getExecutedActions(), []);

    victoryDeferred.resolve(
      makeStory('story_enc_win', { triggerType: 'ON_VICTORY', rewards: { gold: 25 } })
    );
    await pending;

    assert.equal(harness.getSnapshot().status, 'playing');
    assert.equal(harness.getSnapshot().queue.active?.story.id, 'story_enc_win');
    assert.deepEqual(harness.getExecutedActions(), []);

    const nextDoc = harness.completeActiveStory(makeCharacter({ gold: 10 }) as unknown as Record<string, unknown>);
    assert.equal(nextDoc.gold, 35);
    assert.deepEqual(harness.getPlayedStoryIds(), ['story_enc_win']);
    assert.deepEqual(harness.getExecutedActions(), ['navigate_map']);
  });

  // 2. Defeat + immediate Return
  test('2. Defeat + immediate Return preserves ON_DEFEAT and grants narrative reward once', async () => {
    const defeatDeferred = createDeferred<StoryEvent | null>();
    const harness = createPostBattleHarness(origin, () => defeatDeferred.promise);

    const pending = harness.startFetch({
      outcome: 'loss',
      battleId: 'b-loss-1',
      encounterId: 'enc_crypt',
      oldLevel: 8,
      newLevel: 8,
      origin,
    });

    harness.requestNav('map');
    assert.equal(harness.isCheckingNoticeVisible(), true);
    assert.deepEqual(harness.getExecutedActions(), []);

    defeatDeferred.resolve(
      makeStory('story_enc_loss', { triggerType: 'ON_DEFEAT', rewards: { gold: 15 } })
    );
    await pending;

    assert.equal(harness.getSnapshot().status, 'playing');
    assert.equal(harness.getSnapshot().queue.active?.story.id, 'story_enc_loss');

    const afterFirst = harness.completeActiveStory(
      makeCharacter({ gold: 5 }) as unknown as Record<string, unknown>
    );
    assert.equal(afterFirst.gold, 20);
    assert.deepEqual(harness.getExecutedActions(), ['navigate_map']);
  });

  // 3. Fight Again while lookup pending
  test('3. Fight Again while lookup pending defers restart until lookup resolves', async () => {
    const d1 = createDeferred<StoryEvent | null>();
    const harness = createPostBattleHarness(origin, () => d1.promise);

    const p1 = harness.startFetch({
      outcome: 'win',
      battleId: 'b-fa-1',
      encounterId: 'enc_slime',
      oldLevel: 8,
      newLevel: 8,
      origin,
    });

    harness.requestNav('fight_again');
    assert.equal(harness.getSnapshot().pendingNavigation, 'fight_again');
    assert.deepEqual(harness.getExecutedActions(), []);

    d1.resolve(null);
    await p1;
    assert.equal(harness.getSnapshot().status, 'idle');
    assert.deepEqual(harness.getExecutedActions(), ['fight_again']);

    // And if a story IS found, it plays first and then restarts Fight Again
    const d2 = createDeferred<StoryEvent | null>();
    const harness2 = createPostBattleHarness(origin, () => d2.promise);
    const p2 = harness2.startFetch({
      outcome: 'win',
      battleId: 'b-fa-2',
      encounterId: 'enc_boss',
      oldLevel: 8,
      newLevel: 8,
      origin,
    });
    harness2.requestNav('fight_again');
    d2.resolve(makeStory('story_boss_win', { triggerType: 'ON_VICTORY' }));
    await p2;
    assert.equal(harness2.getSnapshot().status, 'playing');
    assert.deepEqual(harness2.getExecutedActions(), []);

    harness2.completeActiveStory(makeCharacter() as unknown as Record<string, unknown>);
    assert.deepEqual(harness2.getExecutedActions(), ['fight_again']);
  });

  // 4. Narrative lookup delayed 3 seconds (simulated timer)
  test('4. Narrative lookup delayed 3 seconds shows Checking story... then proceeds without artificial wait', async () => {
    const scheduled: Array<{ delay: number; fire: () => void }> = [];
    const lookup = () =>
      new Promise<StoryEvent | null>((resolve) => {
        scheduled.push({
          delay: 3000,
          fire: () => resolve(makeStory('delayed_story', { triggerType: 'ON_VICTORY' })),
        });
      });

    const harness = createPostBattleHarness(origin, lookup);
    const pending = harness.startFetch({
      outcome: 'win',
      battleId: 'b-delay-1',
      encounterId: 'enc_tower',
      oldLevel: 8,
      newLevel: 8,
      origin,
    });

    harness.requestNav('map');
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].delay, 3000);
    assert.equal(harness.isCheckingNoticeVisible(), true);
    assert.equal(CHECKING_STORY_MSG, 'Checking story...');
    assert.deepEqual(harness.getExecutedActions(), []);

    // Simulate 3s elapsed
    scheduled[0].fire();
    await pending;

    assert.equal(harness.isCheckingNoticeVisible(), false);
    assert.equal(harness.getSnapshot().status, 'playing');
    assert.equal(harness.getSnapshot().queue.active?.story.id, 'delayed_story');
  });

  // 5. Lookup returning null resolves immediately
  test('5. Lookup returning HTTP 200 null navigates immediately with zero extra wait', async () => {
    const harness = createPostBattleHarness(origin, async () => null);
    const pending = harness.startFetch({
      outcome: 'win',
      battleId: 'b-null-1',
      encounterId: 'enc_quiet',
      oldLevel: 8,
      newLevel: 8,
      origin,
    });
    harness.requestNav('map');
    await pending;

    assert.equal(harness.getSnapshot().status, 'idle');
    assert.equal(harness.getSnapshot().pendingNavigation, null);
    assert.deepEqual(harness.getExecutedActions(), ['navigate_map']);
  });

  // 6. Story found after clicking Return auto-plays without a second click
  test('6. Story found after clicking Return auto-plays immediately without second click', async () => {
    const d = createDeferred<StoryEvent | null>();
    const harness = createPostBattleHarness(origin, () => d.promise);
    const pending = harness.startFetch({
      outcome: 'win',
      battleId: 'b-auto-1',
      encounterId: 'enc_hall',
      oldLevel: 8,
      newLevel: 8,
      origin,
    });
    harness.requestNav('map');
    assert.equal(harness.getSnapshot().status, 'fetching');

    d.resolve(makeStory('auto_story'));
    await pending;

    // status transitions directly to 'playing', NOT 'ready' (no second click needed)
    assert.equal(harness.getSnapshot().status, 'playing');
    assert.equal(harness.getSnapshot().queue.active?.story.id, 'auto_story');

    harness.completeActiveStory(makeCharacter() as unknown as Record<string, unknown>);
    assert.deepEqual(harness.getExecutedActions(), ['navigate_map']);
  });

  // 7. Simultaneous victory + level up
  test('7. Simultaneous ON_VICTORY + ON_LEVEL_UP plays in order and preserves all rewards', async () => {
    const requests: LookupStoryRequest[] = [];
    const harness = createPostBattleHarness(origin, async (req) => {
      requests.push(req);
      if (req.trigger === 'ON_VICTORY') {
        return makeStory('v_story', { triggerType: 'ON_VICTORY', rewards: { gold: 40 } });
      }
      if (req.trigger === 'ON_LEVEL_UP' && req.triggerCondition === '9') {
        return makeStory('lvl9_story', {
          triggerType: 'ON_LEVEL_UP',
          triggerCondition: '9',
          rewards: { gold: 60 },
        });
      }
      return null;
    });

    const pending = harness.startFetch({
      outcome: 'win',
      battleId: 'b-combo-1',
      encounterId: 'enc_combo',
      oldLevel: 8,
      newLevel: 9,
      origin,
    });
    harness.requestNav('map');
    await pending;

    assert.equal(requests.length, 2);
    assert.equal(requests[0].trigger, 'ON_VICTORY');
    assert.equal(requests[1].trigger, 'ON_LEVEL_UP');
    assert.equal(requests[1].triggerCondition, '9');

    let doc = makeCharacter({ level: 9, gold: 0 }) as unknown as Record<string, unknown>;
    doc = harness.completeActiveStory(doc);
    assert.equal(doc.gold, 40);
    assert.deepEqual(harness.getExecutedActions(), []);

    doc = harness.completeActiveStory(doc);
    assert.equal(doc.gold, 100);
    assert.deepEqual(harness.getPlayedStoryIds(), ['v_story', 'lvl9_story']);
    assert.deepEqual(harness.getExecutedActions(), ['navigate_map']);
  });

  // 8. Multiple consecutive stories (victory + levels 9, 10, 11)
  test('8. Multiple consecutive stories play in ascending order and navigate once at the end', async () => {
    const harness = createPostBattleHarness(origin, async (req) => {
      if (req.trigger === 'ON_VICTORY') return makeStory('s_vic');
      if (req.trigger === 'ON_LEVEL_UP') {
        return makeStory(`s_lvl_${req.triggerCondition}`, {
          triggerType: 'ON_LEVEL_UP',
          triggerCondition: req.triggerCondition,
        });
      }
      return null;
    });

    const pending = harness.startFetch({
      outcome: 'win',
      battleId: 'b-multi-1',
      encounterId: 'enc_multi',
      oldLevel: 8,
      newLevel: 11,
      origin,
    });
    harness.requestNav('map');
    await pending;

    let doc = makeCharacter({ level: 11 }) as unknown as Record<string, unknown>;
    for (let i = 0; i < 4; i++) {
      assert.equal(harness.getExecutedActions().length, 0);
      doc = harness.completeActiveStory(doc);
    }

    assert.deepEqual(harness.getPlayedStoryIds(), ['s_vic', 's_lvl_9', 's_lvl_10', 's_lvl_11']);
    assert.deepEqual(harness.getExecutedActions(), ['navigate_map']);
  });

  // 9. Network failure during lookup (Retry AND Continue)
  test('9. Network failure enters fetch_error, supports Retry success and Continue to Map', async () => {
    let shouldFail = true;
    const harness = createPostBattleHarness(origin, async () => {
      if (shouldFail) throw new Error('network down');
      return makeStory('recovered_after_retry');
    });

    const p1 = harness.startFetch({
      outcome: 'win',
      battleId: 'b-net-1',
      encounterId: 'enc_net',
      oldLevel: 8,
      newLevel: 8,
      origin,
    });
    harness.requestNav('map');
    await p1;

    assert.equal(harness.getSnapshot().status, 'fetch_error');
    assert.equal(harness.getSnapshot().errorMessage, STORY_FETCH_ERROR_MSG);
    assert.deepEqual(harness.getExecutedActions(), []);

    // Retry succeeds -> auto-plays because pendingNavigation is preserved
    shouldFail = false;
    await harness.retryFetch();
    assert.equal(harness.getSnapshot().status, 'playing');
    assert.equal(harness.getSnapshot().queue.active?.story.id, 'recovered_after_retry');
    harness.completeActiveStory(makeCharacter() as unknown as Record<string, unknown>);
    assert.deepEqual(harness.getExecutedActions(), ['navigate_map']);

    // Continue without story clears cleanly and navigates
    shouldFail = true;
    const harness2 = createPostBattleHarness(origin, async () => {
      throw new Error('offline');
    });
    await harness2.startFetch({
      outcome: 'win',
      battleId: 'b-net-2',
      encounterId: 'enc_net2',
      oldLevel: 8,
      newLevel: 8,
      origin,
    });
    harness2.requestNav('map');
    assert.equal(harness2.getSnapshot().status, 'fetch_error');
    harness2.continueWithoutStory();
    assert.equal(harness2.getSnapshot().status, 'idle');
    assert.deepEqual(harness2.getExecutedActions(), ['navigate_map']);
  });

  // 10. Recovery of confirmed battle outcome (deduped by battleId)
  test('10. Recovered confirmed battle outcome triggers lookup once per battleId', async () => {
    let calls = 0;
    const harness = createPostBattleHarness(origin, async () => {
      calls += 1;
      return makeStory('recovered_win_story');
    });

    const params: FetchPostBattleStoriesParams = {
      outcome: 'win',
      battleId: 'b-recovered-1',
      encounterId: 'enc_rec',
      oldLevel: 8,
      newLevel: 8,
      origin,
    };

    await harness.startFetch(params);
    await harness.startFetch(params); // duplicate recovery trigger

    assert.equal(calls, 1);
    assert.equal(harness.getSnapshot().queue.active?.story.id, 'recovered_win_story');

    const useBattleSrc = readSource('src/app/play/hooks/useBattle.ts');
    assert.match(useBattleSrc, /recoveredOutcomeRef\.current\s*=\s*\{[\s\S]*outcome:\s*'win'/);
    assert.match(useBattleSrc, /recoveredOutcomeRef\.current\s*=\s*\{[\s\S]*outcome:\s*'loss'/);
    assert.match(useBattleSrc, /fetchPostBattleStories\(recovered\)/);
  });

  // 11. New Game / origin change during pending lookup
  test('11. Origin change (New Game / runId switch) discards stale pending lookup with zero navigation', async () => {
    const d = createDeferred<StoryEvent | null>();
    const harness = createPostBattleHarness({ uid: 'u1', runId: 'run-1' }, () => d.promise);

    const pending = harness.startFetch({
      outcome: 'win',
      battleId: 'b-stale-1',
      encounterId: 'enc_old',
      oldLevel: 8,
      newLevel: 8,
      origin: { uid: 'u1', runId: 'run-1' },
    });
    harness.requestNav('map');

    harness.switchOrigin({ uid: 'u1', runId: 'run-2' });
    d.resolve(makeStory('stale_story_from_old_run'));
    await pending;

    assert.equal(harness.getSnapshot().status, 'idle');
    assert.equal(harness.getSnapshot().queue.active, null);
    assert.deepEqual(harness.getExecutedActions(), []);
    assert.deepEqual(harness.getPlayedStoryIds(), []);
  });

  // 12. Old function ignoring excludeStoryIds
  test('12. Old deployed getStoryForTrigger ignoring excludeStoryIds stays bounded with zero loops', async () => {
    let calls = 0;
    const oldBackend = async (req: LookupStoryRequest): Promise<StoryEvent | null> => {
      calls += 1;
      // Deliberately ignores req.excludeStoryIds
      if (req.trigger === 'ON_LEVEL_UP') {
        return makeStory('legacy_one_time_lvl', {
          triggerType: 'ON_LEVEL_UP',
          oneTime: true,
        });
      }
      return makeStory('legacy_victory', { triggerType: 'ON_VICTORY', oneTime: true });
    };

    const outcome = await fetchPostBattleStoryEntries(
      {
        outcome: 'win',
        battleId: 'b-old-1',
        encounterId: 'enc_legacy',
        oldLevel: 8,
        newLevel: 12,
        origin,
      },
      oldBackend
    );

    // 1 victory + 4 levels (9, 10, 11, 12) = strictly 5 bounded calls
    assert.equal(calls, 5);
    // Deduplicated to 1 victory + 1 level-up story
    assert.deepEqual(
      outcome.entries.map((e) => e.story.id),
      ['legacy_victory', 'legacy_one_time_lvl']
    );

    // Verify other screens also keep bounded client-side `seen` sets
    for (const file of ['src/app/page.tsx', 'src/app/map/page.tsx', 'src/app/character/page.tsx']) {
      const src = readSource(file);
      assert.match(src, /for\s*\(\s*const\s+lvl\s+of\s+(gainedLevels|levels)\s*\)/);
      assert.match(src, /!\s*(seenChainStoryIdsRef\.current|seen)\.has\(/);
    }
  });

  // 13. Old function returning the same story repeatedly
  test('13. Old function returning identical story repeatedly plays once and grants reward once', async () => {
    const harness = createPostBattleHarness(origin, async () =>
      makeStory('repeat_bug_story', { triggerType: 'ON_VICTORY', rewards: { gold: 30 } })
    );

    const pending = harness.startFetch({
      outcome: 'win',
      battleId: 'b-same-1',
      encounterId: 'enc_dup',
      oldLevel: 8,
      newLevel: 10,
      origin,
    });
    harness.requestNav('map');
    await pending;

    assert.equal(harness.getSnapshot().queue.active?.story.id, 'repeat_bug_story');
    assert.equal(harness.getSnapshot().queue.pending.length, 0);

    const doc = harness.completeActiveStory(
      makeCharacter({ gold: 0 }) as unknown as Record<string, unknown>
    );
    assert.equal(doc.gold, 30);
    assert.deepEqual(harness.getPlayedStoryIds(), ['repeat_bug_story']);
    assert.deepEqual(harness.getExecutedActions(), ['navigate_map']);
  });

  // 14. New function with repeatable stories
  test('14. New backend repeatable story (oneTime: false) replays across battles and grants rewards once per run', () => {
    const docs = [
      {
        id: 'rep_victory',
        data: {
          title: 'Victory Cheer',
          triggerType: 'ON_VICTORY',
          triggerCondition: 'enc_arena',
          oneTime: false,
          rewards: { gold: 20 },
          pages: [{ text: 'You won again!' }],
        },
      },
    ];

    // First battle: eligible
    const pick1 = selectStoryForTrigger({
      docs,
      trigger: 'ON_VICTORY',
      triggerCondition: 'enc_arena',
      completedStoryEvents: [],
    });
    assert.equal(pick1?.id, 'rep_victory');

    // Complete first time: grants +20 gold
    const after1 = applyMockTx(makeCharacter({ gold: 10 }) as unknown as Record<string, unknown>, (cur) => {
      const built = buildStoryCompletionTransaction(cur, {
        story: { id: pick1!.id, ...(pick1!.data as object) } as StoryEvent,
        gameItems: {},
        buildArrayUnion: arrayUnionMock,
        buildIncrement: incrementMock,
      });
      return { data: built.data, result: built.result };
    });
    assert.equal(after1.nextDoc.gold, 30);

    // Second battle: still eligible because oneTime === false
    const pick2 = selectStoryForTrigger({
      docs,
      trigger: 'ON_VICTORY',
      triggerCondition: 'enc_arena',
      completedStoryEvents: after1.nextDoc.completedStoryEvents as string[],
    });
    assert.equal(pick2?.id, 'rep_victory');

    // Completing again in the same run does NOT duplicate rewardGold
    const after2 = applyMockTx(after1.nextDoc, (cur) => {
      const built = buildStoryCompletionTransaction(cur, {
        story: { id: pick2!.id, ...(pick2!.data as object) } as StoryEvent,
        gameItems: {},
        buildArrayUnion: arrayUnionMock,
        buildIncrement: incrementMock,
      });
      return { data: built.data, result: built.result };
    });
    assert.equal(after2.nextDoc.gold, 30);

    // Excluded within the same event chain -> returns null
    const pickExcluded = selectStoryForTrigger({
      docs,
      trigger: 'ON_VICTORY',
      triggerCondition: 'enc_arena',
      completedStoryEvents: ['rep_victory'],
      excludeStoryIds: ['rep_victory'],
    });
    assert.equal(pickExcluded, null);
  });

  // 15. Static wiring check on useBattle.ts (no stray call, fight_again uses ref)
  test('15. useBattle.ts has clean getStoryForTrigger call and wires fight_again + Checking story notice', () => {
    const useBattleSrc = readSource('src/app/play/hooks/useBattle.ts');
    assert.doesNotMatch(useBattleSrc, /req\.trigger \? req : \{\}/);
    assert.match(useBattleSrc, /handleStartEncounterRef\.current\(enc\)/);
    assert.match(useBattleSrc, /isCheckingPostBattleStory:/);
  });

  let passed = 0;
  for (const t of tests) {
    await t.fn();
    passed += 1;
    console.log(`PASS: ${t.name}`);
  }
  console.log(`\n${passed}/${tests.length} F3-R1.1 tests passed.`);
}

void runTests().catch((err) => {
  console.error('F3-R1.1 test failure:', err);
  process.exit(1);
});
