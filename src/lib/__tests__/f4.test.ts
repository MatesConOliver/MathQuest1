import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ExplanationDraftDoc,
  ExplanationRequestDoc,
  GameLocation,
  QuestionDoc,
} from '@/types/game';
import {
  buildDraftFromAiResult,
  buildDraftFromManualEdit,
  buildExplanationRequestId,
  buildPublishPatch,
  computeQuestionSnapshotHash,
  ExplanationGenerationError,
  generateAiSolutionForQuestion,
  getPublishableReviewedDrafts,
  GM_EMAIL,
  groupExplanationRequests,
  hasPublishedExplanation,
  isDraftStaleForQuestion,
  parseStreamingContent,
  resolvePublishedExplanation,
  runExplanationBatch,
  submitExplanationRequest,
} from '@/lib/explanations';
import { buildLocationTagIndex } from '@/lib/gmDataIntegrity';
import { verifyGmAuthorization } from '@/lib/server/verifyGmRequest';
import { createSolvePostHandler } from '@/lib/server/solveQuestionHandler';

const ROOT = process.cwd();
const readSource = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let passed = 0;
let failed = 0;

async function test(id: string, name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS [${id}] ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL [${id}] ${name}`);
    console.error(err);
  }
}

function makeQuestion(overrides: Partial<QuestionDoc> = {}): QuestionDoc {
  return {
    id: 'q_default',
    title: 'Sample Question',
    promptContent: [{ type: 'text', value: 'Compute $2 + 2$.' }],
    choicesContent: [
      { content: [{ type: 'text', value: '4' }] },
      { content: [{ type: 'text', value: '3' }] },
      { content: [{ type: 'text', value: '5' }] },
      { content: [{ type: 'text', value: '6' }] },
    ],
    correctIndex: 0,
    tags: ['algebra'],
    timeLimit: 30,
    ...overrides,
  };
}

function makeSseResponse(events: Array<Record<string, unknown>>, headers: Record<string, string> = {}) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(': connected\n\n'));
      for (const evt of events) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(evt)}\n\n`));
      }
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      ...headers,
    },
  });
}

// Synthetic RSA keypair + self-signed cert for real RS256 verification tests
const TEST_PROJECT_ID = 'mathquest-test-project';
const TEST_KID = 'test-kid-1';
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
});
const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

function signTestJwt(payload: Record<string, unknown>, options?: { kid?: string; alg?: string; key?: crypto.KeyObject }) {
  const header = { alg: options?.alg ?? 'RS256', kid: options?.kid ?? TEST_KID, typ: 'JWT' };
  const h = Buffer.from(JSON.stringify(header)).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(`${h}.${p}`);
  signer.end();
  const sig = signer.sign(options?.key ?? privateKey).toString('base64url');
  return `${h}.${p}.${sig}`;
}

async function runAll() {
  const testLocations: GameLocation[] = [
    {
      id: 'loc_1',
      name: 'Algebra Meadows',
      description: 'Unit 1',
      order: 1,
      assignedTags: ['algebra'],
    },
    {
      id: 'loc_2',
      name: 'Functions Peak',
      description: 'Unit 2',
      order: 2,
      assignedTags: ['functions'],
    },
    {
      id: 'loc_3',
      name: 'Shared Valley',
      description: 'Unit 3',
      order: 3,
      assignedTags: ['shared_tag'],
    },
    {
      id: 'loc_4',
      name: 'Conflict Ridge',
      description: 'Unit 4',
      order: 4,
      assignedTags: ['shared_tag'],
    },
  ];
  const locIndex = buildLocationTagIndex(testLocations);

  // ========================================================================
  // GROUP A — STUDENT EXPERIENCE (Cases 1–11)
  // ========================================================================

  await test('F4-01', 'Manual solutionText overrides published aiSolution.text while preserving solutionUrl', () => {
    const q = makeQuestion({
      solutionText: '  Teacher step-by-step  ',
      aiSolution: { text: 'AI step-by-step', generatedAt: 1000, model: 'gemini-test' },
      solutionUrl: 'https://example.com/walkthrough',
    });
    const resolved = resolvePublishedExplanation(q);
    assert.equal(resolved.hasExplanation, true);
    assert.equal(resolved.source, 'gm');
    assert.equal(resolved.text, 'Teacher step-by-step');
    assert.equal(resolved.solutionUrl, 'https://example.com/walkthrough');
  });

  await test('F4-02', 'Published aiSolution.text is returned immediately and strips legacy verification block', () => {
    const q = makeQuestion({
      aiSolution: {
        text: 'Add $2 + 2 = 4$.\n\n### Verification\nCORRECT_OPTION: A\nIS_DISCREPANCY: FALSE\nDISCREPANCY_NOTE: None',
        generatedAt: 1234,
      },
    });
    const resolved = resolvePublishedExplanation(q);
    assert.equal(resolved.hasExplanation, true);
    assert.equal(resolved.source, 'ai');
    assert.equal(resolved.text, 'Add $2 + 2 = 4$.');
    assert.equal(resolved.text.includes('Verification'), false);
  });

  await test('F4-03', 'solutionUrl alone counts as published resource and coexists with text', () => {
    const urlOnly = makeQuestion({ solutionUrl: 'https://youtu.be/abc123' });
    const r1 = resolvePublishedExplanation(urlOnly);
    assert.equal(r1.hasExplanation, true);
    assert.equal(r1.source, 'url_only');
    assert.equal(r1.text, '');
    assert.equal(r1.solutionUrl, 'https://youtu.be/abc123');

    const textAndUrl = makeQuestion({
      aiSolution: { text: 'Check the graph.' },
      solutionUrl: 'https://example.com/plot.png',
    });
    const r2 = resolvePublishedExplanation(textAndUrl);
    assert.equal(r2.source, 'ai');
    assert.equal(r2.text, 'Check the graph.');
    assert.equal(r2.solutionUrl, 'https://example.com/plot.png');
  });

  await test('F4-04', 'Question with no published explanation resolves to empty/false', () => {
    const q = makeQuestion({ solutionText: '   ', solutionUrl: '  ', aiSolution: { text: '' } });
    assert.equal(hasPublishedExplanation(q), false);
    const r = resolvePublishedExplanation(q);
    assert.deepEqual(r, { hasExplanation: false, source: null, text: '', solutionUrl: null });
  });

  await test('F4-05', 'Valid student explanation request writes deterministic uid__questionId document', async () => {
    const store = new Map<string, ExplanationRequestDoc>();
    const result = await submitExplanationRequest({
      uid: 'stu_1',
      questionId: 'q_alg_1',
      checkExists: async (id) => store.has(id),
      createDoc: async (id, payload) => {
        store.set(id, payload);
      },
      serverTimestamp: () => 'SERVER_TS',
    });
    assert.deepEqual(result, { status: 'created', requestId: 'stu_1__q_alg_1' });
    assert.deepEqual(store.get('stu_1__q_alg_1'), {
      questionId: 'q_alg_1',
      ownerUid: 'stu_1',
      requestedAt: 'SERVER_TS',
    });
  });

  await test('F4-06', 'Repeated request by same student returns already_requested without duplicate writes', async () => {
    const store = new Map<string, ExplanationRequestDoc>();
    let createCalls = 0;
    const deps = {
      uid: 'stu_1',
      questionId: 'q_alg_1',
      checkExists: async (id: string) => store.has(id),
      createDoc: async (id: string, payload: ExplanationRequestDoc) => {
        createCalls += 1;
        store.set(id, payload);
      },
      serverTimestamp: () => 100,
    };
    const first = await submitExplanationRequest(deps);
    const second = await submitExplanationRequest(deps);
    assert.equal(first.status, 'created');
    assert.equal(second.status, 'already_requested');
    assert.equal(createCalls, 1);

    // Also test permission-denied race where doc already exists
    const race = await submitExplanationRequest({
      uid: 'stu_1',
      questionId: 'q_alg_1',
      checkExists: async () => store.size > 10, // false on initial check, true after race? check counter:
      createDoc: async () => {
        const err = new Error('denied') as Error & { code: string };
        err.code = 'permission-denied';
        throw err;
      },
      serverTimestamp: () => 101,
    });
    assert.equal(race.status, 'error');

    let checks = 0;
    const raceRecovered = await submitExplanationRequest({
      uid: 'stu_1',
      questionId: 'q_alg_1',
      checkExists: async () => {
        checks += 1;
        return checks >= 2;
      },
      createDoc: async () => {
        const err = new Error('denied') as Error & { code: string };
        err.code = 'already-exists';
        throw err;
      },
      serverTimestamp: () => 101,
    });
    assert.equal(raceRecovered.status, 'already_requested');
  });

  await test('F4-07', 'Two different students create separate deterministic requests for same question', async () => {
    const store = new Map<string, ExplanationRequestDoc>();
    for (const uid of ['stu_a', 'stu_b']) {
      const res = await submitExplanationRequest({
        uid,
        questionId: 'q_shared',
        checkExists: async (id) => store.has(id),
        createDoc: async (id, payload) => {
          store.set(id, payload);
        },
        serverTimestamp: () => 50,
      });
      assert.equal(res.status, 'created');
    }
    assert.equal(store.size, 2);
    assert.ok(store.has('stu_a__q_shared'));
    assert.ok(store.has('stu_b__q_shared'));
  });

  await test('F4-08', 'Write error returns honest error state without false success', async () => {
    const res = await submitExplanationRequest({
      uid: 'stu_err',
      questionId: 'q_fail',
      checkExists: async () => false,
      createDoc: async () => {
        throw new Error('network offline');
      },
      serverTimestamp: () => 1,
    });
    assert.equal(res.status, 'error');
    if (res.status === 'error') {
      assert.equal(res.message, 'Could not send request. Try again.');
    }
  });

  await test('F4-09', 'Combat UI contains zero live Gemini calls or client API key overrides', () => {
    const battleSrc = readSource('src/app/play/components/BattleScreen.tsx');
    const modalSrc = readSource('src/components/SolutionModal.tsx');
    assert.equal(battleSrc.includes('/api/questions/solve'), false);
    assert.equal(battleSrc.includes('gemini_api_key_override'), false);
    assert.equal(battleSrc.includes('Ask for Explanation'), false);
    assert.ok(battleSrc.includes('View Explanation'));
    assert.ok(battleSrc.includes('Request Explanation'));
    assert.ok(battleSrc.includes('Explanation Requested ✓'));
    assert.ok(battleSrc.includes('Already Requested ✓'));
    assert.ok(battleSrc.includes('Could not send request. Try again.'));
    assert.equal(modalSrc.includes('/api/questions/solve'), false);
    assert.equal(modalSrc.includes('gemini_api_key_override'), false);
  });

  await test('F4-10', 'Combat UI never writes solution fields into questions collection', () => {
    const battleSrc = readSource('src/app/play/components/BattleScreen.tsx');
    const modalSrc = readSource('src/components/SolutionModal.tsx');
    assert.equal(battleSrc.includes('aiSolution'), false);
    assert.equal(modalSrc.includes('updateDoc('), false);
    assert.equal(modalSrc.includes('question.aiSolution ='), false);
  });

  await test('F4-11', 'Independent ReportIssueModal remains wired in both BattleScreen and SolutionModal', () => {
    const battleSrc = readSource('src/app/play/components/BattleScreen.tsx');
    const modalSrc = readSource('src/components/SolutionModal.tsx');
    assert.ok(battleSrc.includes('<ReportIssueModal'));
    assert.ok(battleSrc.includes('Report Issue'));
    assert.ok(modalSrc.includes('<ReportIssueModal'));
  });

  // ========================================================================
  // GROUP B — GM QUEUE (Cases 12–17)
  // ========================================================================

  await test('F4-12', 'Groups requests by questionId and deduplicates same student UID', () => {
    const q1 = makeQuestion({ id: 'q1', title: 'Q1' });
    const qMap = new Map([['q1', q1]]);
    const requests = [
      { id: 'u1__q1', questionId: 'q1', ownerUid: 'u1', requestedAt: 1000 },
      { id: 'u1__q1_dup', questionId: 'q1', ownerUid: 'u1', requestedAt: 2000 },
      { id: 'u2__q1', questionId: 'q1', ownerUid: 'u2', requestedAt: 500 },
    ];
    const grouped = groupExplanationRequests({
      requests,
      questionsById: qMap,
      draftsByQuestionId: new Map(),
      locationsOrIndex: locIndex,
    });
    assert.equal(grouped.items.length, 1);
    assert.equal(grouped.items[0].requestCount, 2);
    assert.equal(grouped.items[0].firstRequestedAtMs, 500);
  });

  await test('F4-13', 'Sorts queue by distinct request count DESC then oldest firstRequestedAtMs ASC', () => {
    const qMap = new Map([
      ['q_new_1', makeQuestion({ id: 'q_new_1' })],
      ['q_old_1', makeQuestion({ id: 'q_old_1' })],
      ['q_top_2', makeQuestion({ id: 'q_top_2' })],
    ]);
    const grouped = groupExplanationRequests({
      requests: [
        { questionId: 'q_new_1', ownerUid: 'u1', requestedAt: 9000 },
        { questionId: 'q_old_1', ownerUid: 'u1', requestedAt: 1000 },
        { questionId: 'q_top_2', ownerUid: 'u1', requestedAt: 5000 },
        { questionId: 'q_top_2', ownerUid: 'u2', requestedAt: 6000 },
      ],
      questionsById: qMap,
      draftsByQuestionId: new Map(),
      locationsOrIndex: locIndex,
    });
    assert.deepEqual(
      grouped.items.map((i) => i.questionId),
      ['q_top_2', 'q_old_1', 'q_new_1']
    );
  });

  await test('F4-14', 'Excludes questions that already have a published explanation and reports publishedCount', () => {
    const qMap = new Map([
      ['q_pub_gm', makeQuestion({ id: 'q_pub_gm', solutionText: 'Done' })],
      ['q_pub_ai', makeQuestion({ id: 'q_pub_ai', aiSolution: { text: 'AI Done' } })],
      ['q_pub_url', makeQuestion({ id: 'q_pub_url', solutionUrl: 'https://example.com' })],
      ['q_open', makeQuestion({ id: 'q_open' })],
    ]);
    const grouped = groupExplanationRequests({
      requests: [
        { questionId: 'q_pub_gm', ownerUid: 'u1', requestedAt: 1 },
        { questionId: 'q_pub_ai', ownerUid: 'u1', requestedAt: 2 },
        { questionId: 'q_pub_url', ownerUid: 'u1', requestedAt: 3 },
        { questionId: 'q_open', ownerUid: 'u1', requestedAt: 4 },
      ],
      questionsById: qMap,
      draftsByQuestionId: new Map(),
      locationsOrIndex: locIndex,
    });
    assert.equal(grouped.publishedCount, 3);
    assert.deepEqual(grouped.items.map((i) => i.questionId), ['q_open']);
  });

  await test('F4-15', 'Handles deleted/missing questions safely without throwing or queuing for Gemini', () => {
    const qMap = new Map([['q_alive', makeQuestion({ id: 'q_alive' })]]);
    const grouped = groupExplanationRequests({
      requests: [
        { questionId: 'q_deleted', ownerUid: 'u1', requestedAt: 10 },
        { questionId: 'q_alive', ownerUid: 'u1', requestedAt: 20 },
      ],
      questionsById: qMap,
      draftsByQuestionId: new Map(),
      locationsOrIndex: locIndex,
    });
    assert.equal(grouped.missingQuestionCount, 1);
    assert.deepEqual(grouped.missingQuestionIds, ['q_deleted']);
    assert.deepEqual(grouped.items.map((i) => i.questionId), ['q_alive']);
  });

  await test('F4-16', 'Includes 0-request private drafts in queue and detects stale question edits', () => {
    const originalQ = makeQuestion({ id: 'q_draft_only', title: 'Original' });
    const draft = buildDraftFromAiResult(
      originalQ,
      {
        text: 'Private draft explanation.',
        verifiedIndex: 0,
        isDiscrepancy: false,
        discrepancyNote: '',
        model: 'gemini-flash-latest',
        locationOrder: 1,
      },
      5000,
      5000
    );
    const editedQ = makeQuestion({
      id: 'q_draft_only',
      promptContent: [{ type: 'text', value: 'Compute $3 + 3$.' }],
    });
    assert.equal(isDraftStaleForQuestion(draft, originalQ), false);
    assert.equal(isDraftStaleForQuestion(draft, editedQ), true);
    assert.equal(computeQuestionSnapshotHash(originalQ) !== computeQuestionSnapshotHash(editedQ), true);

    const grouped = groupExplanationRequests({
      requests: [],
      questionsById: new Map([['q_draft_only', editedQ]]),
      draftsByQuestionId: new Map([['q_draft_only', draft]]),
      locationsOrIndex: locIndex,
    });
    assert.equal(grouped.items.length, 1);
    assert.equal(grouped.items[0].requestCount, 0);
    assert.equal(grouped.items[0].status, 'draft_ready');
    assert.equal(grouped.items[0].isDraftStale, true);
  });

  await test('F4-17', 'Private draft doc IDs and manual draft persistence work cleanly', () => {
    const q = makeQuestion({ id: 'q_persist' });
    const manual = buildDraftFromManualEdit({
      question: q,
      text: '  Written by teacher  ',
      existingDraft: null,
      updatedAtValue: 999,
    });
    assert.equal(manual.questionId, 'q_persist');
    assert.equal(manual.text, 'Written by teacher');
    assert.equal(manual.origin, 'manual');
    assert.equal(manual.reviewed, false);
    assert.equal(manual.model, null);
    assert.equal(buildExplanationRequestId('uid_x', 'q_persist'), 'uid_x__q_persist');
  });

  // ========================================================================
  // GROUP C — GENERATION & PUBLISHING (Cases 18–30)
  // ========================================================================

  await test('F4-18', 'Individual AI generation builds private draft without reviewed=true', () => {
    const q = makeQuestion({ id: 'q_ind' });
    const draft = buildDraftFromAiResult(
      q,
      {
        text: 'Step 1: $2+2=4$',
        verifiedIndex: 0,
        isDiscrepancy: false,
        discrepancyNote: '',
        model: 'gemini-3.8-flash',
        locationOrder: 1,
      },
      10000,
      10000
    );
    assert.equal(draft.origin, 'ai');
    assert.equal(draft.reviewed, false);
    assert.equal(draft.model, 'gemini-3.8-flash');
    assert.equal(q.aiSolution, undefined);
  });

  await test('F4-19', 'Batch runner processes sequentially, saves drafts only, and skips published/drafted questions', async () => {
    const saved: string[] = [];
    const generatedFor: string[] = [];
    const targets = [
      makeQuestion({ id: 'q_pub', solutionText: 'Already published' }),
      makeQuestion({ id: 'q_has_draft' }),
      makeQuestion({ id: 'q_new_1', tags: ['algebra'] }),
      makeQuestion({ id: 'q_new_2', tags: ['functions'] }),
    ];
    const stats = await runExplanationBatch({
      targets,
      existingDraftQuestionIds: new Set(['q_has_draft']),
      locationsOrIndex: locIndex,
      autoDetect: true,
      fallbackLocationOrder: null,
      signal: new AbortController().signal,
      paceMs: 0,
      retryDelayMs: 0,
      generate: async (q, locOrder) => {
        generatedFor.push(`${q.id}:${locOrder}`);
        return {
          text: `Sol for ${q.id}`,
          verifiedIndex: 0,
          isDiscrepancy: q.id === 'q_new_2',
          discrepancyNote: q.id === 'q_new_2' ? 'Option mismatch' : '',
          model: 'gemini-flash-latest',
          locationOrder: locOrder,
        };
      },
      saveDraft: async (q) => {
        saved.push(q.id!);
      },
    });
    assert.deepEqual(generatedFor, ['q_new_1:1', 'q_new_2:2']);
    assert.deepEqual(saved, ['q_new_1', 'q_new_2']);
    assert.equal(stats.alreadyPublished, 1);
    assert.equal(stats.alreadyHasDraft, 1);
    assert.equal(stats.generated, 2);
    assert.equal(stats.discrepancies, 1);
    assert.equal(stats.stoppedReason, 'completed');
  });

  await test('F4-20', 'Batch cancellation preserves already completed drafts and stops immediately', async () => {
    const controller = new AbortController();
    const saved: string[] = [];
    const stats = await runExplanationBatch({
      targets: [
        makeQuestion({ id: 'q1', tags: ['algebra'] }),
        makeQuestion({ id: 'q2', tags: ['algebra'] }),
        makeQuestion({ id: 'q3', tags: ['algebra'] }),
      ],
      existingDraftQuestionIds: new Set(),
      locationsOrIndex: locIndex,
      autoDetect: true,
      fallbackLocationOrder: null,
      signal: controller.signal,
      paceMs: 0,
      retryDelayMs: 0,
      generate: async (q) => {
        if (q.id === 'q2') {
          controller.abort();
          throw new Error('aborted');
        }
        return {
          text: `Sol ${q.id}`,
          verifiedIndex: 0,
          isDiscrepancy: false,
          discrepancyNote: '',
          model: 'gemini-test',
          locationOrder: 1,
        };
      },
      saveDraft: async (q) => {
        saved.push(q.id!);
      },
    });
    assert.deepEqual(saved, ['q1']);
    assert.equal(stats.stoppedReason, 'cancelled');
    assert.equal(stats.generated, 1);
  });

  await test('F4-21', 'Partial transient failure records failed ID while continuing; fatal 403/quota stops batch', async () => {
    const saved: string[] = [];
    const partial = await runExplanationBatch({
      targets: [
        makeQuestion({ id: 'q_bad', tags: ['algebra'] }),
        makeQuestion({ id: 'q_ok', tags: ['algebra'] }),
      ],
      existingDraftQuestionIds: new Set(),
      locationsOrIndex: locIndex,
      autoDetect: true,
      fallbackLocationOrder: null,
      signal: new AbortController().signal,
      paceMs: 0,
      retryDelayMs: 0,
      maxAttempts: 1,
      generate: async (q) => {
        if (q.id === 'q_bad') throw new Error('temporary hiccup');
        return {
          text: 'Ok',
          verifiedIndex: 0,
          isDiscrepancy: false,
          discrepancyNote: '',
          model: 'gemini-test',
          locationOrder: 1,
        };
      },
      saveDraft: async (q) => {
        saved.push(q.id!);
      },
    });
    assert.equal(partial.errors, 1);
    assert.deepEqual(partial.failedQuestionIds, ['q_bad']);
    assert.deepEqual(saved, ['q_ok']);

    let callsAfterFatal = 0;
    const fatal = await runExplanationBatch({
      targets: [
        makeQuestion({ id: 'q_fatal', tags: ['algebra'] }),
        makeQuestion({ id: 'q_never', tags: ['algebra'] }),
      ],
      existingDraftQuestionIds: new Set(),
      locationsOrIndex: locIndex,
      autoDetect: true,
      fallbackLocationOrder: null,
      signal: new AbortController().signal,
      paceMs: 0,
      retryDelayMs: 0,
      generate: async () => {
        callsAfterFatal += 1;
        throw new ExplanationGenerationError('Quota exhausted', {
          status: 402,
          isFatalBatchError: true,
        });
      },
      saveDraft: async () => {},
    });
    assert.equal(callsAfterFatal, 1);
    assert.equal(fatal.stoppedReason, 'fatal_error');
  });

  await test('F4-22', 'Incomplete SSE stream without done event is strictly rejected', async () => {
    await assert.rejects(
      () =>
        generateAiSolutionForQuestion({
          question: makeQuestion({ id: 'q_trunc' }),
          locationOrder: 1,
          getIdToken: async () => 'fake-token',
          fetchImpl: async () =>
            makeSseResponse([{ type: 'chunk', text: 'Partial derivation without finish...' }]),
        }),
      /before completion/i
    );
  });

  await test('F4-23', 'Preserves exact server-returned model name and stores null when unknown', async () => {
    const withModel = await generateAiSolutionForQuestion({
      question: makeQuestion({ id: 'q_m1' }),
      locationOrder: 1,
      getIdToken: async () => 'fake-token',
      fetchImpl: async () =>
        makeSseResponse([
          { type: 'chunk', text: 'Answer is $4$.' },
          { type: 'done', model: 'gemini-3.1-flash-lite', locationOrder: 1 },
        ]),
    });
    assert.equal(withModel.model, 'gemini-3.1-flash-lite');

    const withoutModel = await generateAiSolutionForQuestion({
      question: makeQuestion({ id: 'q_m2' }),
      locationOrder: 1,
      getIdToken: async () => 'fake-token',
      fetchImpl: async () =>
        makeSseResponse([
          { type: 'chunk', text: 'Answer is $4$.' },
          { type: 'done', locationOrder: 1 },
        ]),
    });
    assert.equal(withoutModel.model, null);
  });

  await test('F4-24', 'Ambiguous multi-location questions are skipped when auto-detect has no fallback', async () => {
    const stats = await runExplanationBatch({
      targets: [makeQuestion({ id: 'q_ambig', tags: ['shared_tag'] })],
      existingDraftQuestionIds: new Set(),
      locationsOrIndex: locIndex,
      autoDetect: true,
      fallbackLocationOrder: null,
      signal: new AbortController().signal,
      paceMs: 0,
      retryDelayMs: 0,
      generate: async () => {
        throw new Error('Should not be called for ambiguous tag');
      },
      saveDraft: async () => {},
    });
    assert.equal(stats.ambiguousSkipped, 1);
    assert.equal(stats.skipped, 1);
    assert.equal(stats.generated, 0);
  });

  await test('F4-25', 'Discrepancy parsing flags mismatch without altering question correctIndex', () => {
    const q = makeQuestion({ id: 'q_disc', correctIndex: 0 });
    const parsed = parseStreamingContent(
      'Step 1: Actually B is right.\n\n### Verification\nCORRECT_OPTION: B\nIS_DISCREPANCY: TRUE\nDISCREPANCY_NOTE: Sign error in key'
    );
    assert.equal(parsed.isDiscrepancy, true);
    assert.equal(parsed.verifiedIndex, 1);
    assert.equal(parsed.discrepancyNote, 'Sign error in key');
    const draft = buildDraftFromAiResult(
      q,
      {
        text: parsed.displayText,
        verifiedIndex: parsed.verifiedIndex ?? 0,
        isDiscrepancy: parsed.isDiscrepancy,
        discrepancyNote: parsed.discrepancyNote,
        model: 'gemini-test',
        locationOrder: 1,
      },
      100,
      100
    );
    assert.equal(q.correctIndex, 0);
    assert.equal(draft.isDiscrepancy, true);
    assert.equal(draft.verifiedCorrectIndex, 1);
  });

  await test('F4-26', 'Explicit publish patch omits private discrepancyNote and preserves unrelated question fields', () => {
    const q = makeQuestion({ id: 'q_pub', correctIndex: 0, solutionUrl: 'https://example.com' });
    const aiDraft = buildDraftFromAiResult(
      q,
      {
        text: 'Published explanation body.',
        verifiedIndex: 0,
        isDiscrepancy: true,
        discrepancyNote: 'Private teacher note',
        model: 'gemini-flash-latest',
        locationOrder: 2,
      },
      777,
      777
    );
    const res = buildPublishPatch(q, aiDraft, 'SERVER_TS');
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.deepEqual(Object.keys(res.patch).sort(), ['aiSolution', 'updatedAt']);
      const aiSol = res.patch.aiSolution as Record<string, unknown>;
      assert.equal(aiSol.text, 'Published explanation body.');
      assert.equal(aiSol.isDiscrepancy, false);
      assert.equal('discrepancyNote' in aiSol, false);
      assert.equal(aiSol.model, 'gemini-flash-latest');
      assert.equal(aiSol.generatedAt, 777);
      assert.equal(aiSol.locationOrder, 2);
    }
  });

  await test('F4-27', 'Bulk Publish Reviewed strictly excludes unreviewed, discrepancies, empty, and existing manual solutions', () => {
    const qMap = new Map([
      ['q_ok', makeQuestion({ id: 'q_ok' })],
      ['q_unrev', makeQuestion({ id: 'q_unrev' })],
      ['q_disc', makeQuestion({ id: 'q_disc' })],
      ['q_manual', makeQuestion({ id: 'q_manual', solutionText: 'Existing manual' })],
      ['q_empty', makeQuestion({ id: 'q_empty' })],
    ]);
    const drafts: ExplanationDraftDoc[] = [
      { ...buildDraftFromManualEdit({ question: qMap.get('q_ok')!, text: 'Ready', existingDraft: null, updatedAtValue: 1 }), reviewed: true },
      { ...buildDraftFromManualEdit({ question: qMap.get('q_unrev')!, text: 'Unreviewed', existingDraft: null, updatedAtValue: 1 }), reviewed: false },
      { ...buildDraftFromAiResult(qMap.get('q_disc')!, { text: 'Disc', verifiedIndex: 1, isDiscrepancy: true, discrepancyNote: 'Err', model: 'm', locationOrder: 1 }, 1, 1), reviewed: true },
      { ...buildDraftFromManualEdit({ question: qMap.get('q_manual')!, text: 'Would overwrite', existingDraft: null, updatedAtValue: 1 }), reviewed: true },
      { ...buildDraftFromManualEdit({ question: qMap.get('q_empty')!, text: '   ', existingDraft: null, updatedAtValue: 1 }), reviewed: true },
    ];
    const publishable = getPublishableReviewedDrafts(drafts, qMap);
    assert.deepEqual(publishable.map((d) => d.questionId), ['q_ok']);
  });

  await test('F4-28', 'Both panels commit publication and private draft removal together', () => {
    const helper = readSource('src/lib/explanationPublishing.ts');
    assert.match(helper, /runTransaction[\s\S]*tx\.update\(questionRef[\s\S]*tx\.delete\(draftRef/);
    const exp = readSource('src/app/gm/panels/ExplanationsPanel.tsx');
    assert.ok(exp.includes('await publishExplanation(db, effectiveDraft, activeItem.draft)'));
    assert.ok(exp.includes('await publishExplanation(db, draft, draft, true)'));
    assert.ok(readSource('src/app/gm/panels/QuestionsPanel.tsx').includes('await publishExplanation(db, draft, draft)'));
  });

  await test('F4-29', 'buildPublishPatch refuses to overwrite existing manual solutionText', () => {
    const q = makeQuestion({ id: 'q_keep_manual', solutionText: 'Original teacher explanation' });
    const draft = buildDraftFromManualEdit({
      question: q,
      text: 'Replacement text',
      existingDraft: null,
      updatedAtValue: 1,
    });
    const res = buildPublishPatch(q, draft, 2);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.reason, 'manual_solution_exists');
    }
  });

  await test('F4-30', 'Editing a reviewed draft or regenerating resets reviewed=false', () => {
    const q = makeQuestion({ id: 'q_reedit' });
    const reviewedDraft: ExplanationDraftDoc = {
      ...buildDraftFromAiResult(
        q,
        { text: 'v1', verifiedIndex: 0, isDiscrepancy: false, discrepancyNote: '', model: 'm1', locationOrder: 1 },
        10,
        10
      ),
      reviewed: true,
    };
    const edited = buildDraftFromManualEdit({
      question: q,
      text: 'v2 edited',
      existingDraft: reviewedDraft,
      updatedAtValue: 20,
    });
    assert.equal(edited.reviewed, false);
    assert.equal(edited.origin, 'ai');
    assert.equal(edited.model, 'm1');

    const regenerated = buildDraftFromAiResult(
      q,
      { text: 'v3 regen', verifiedIndex: 0, isDiscrepancy: false, discrepancyNote: '', model: 'm2', locationOrder: 1 },
      30,
      30
    );
    assert.equal(regenerated.reviewed, false);
    assert.equal(regenerated.model, 'm2');
  });

  // ========================================================================
  // GROUP D — SECURITY & EXPORT ALLOWLIST (Cases 31–36)
  // ========================================================================

  const nowSec = 1_700_000_000;
  const authOpts = {
    projectId: TEST_PROJECT_ID,
    nowSec,
    getCerts: async () => ({ [TEST_KID]: publicKeyPem }),
  };

  await test('F4-31', 'POST /api/questions/solve rejects unauthenticated requests with 401 before calling Gemini', async () => {
    let aiCalled = false;
    const handler = createSolvePostHandler({
      authorize: (h) => verifyGmAuthorization(h, authOpts),
      getServerApiKey: () => 'server-only-key',
      createAiClient: () => {
        aiCalled = true;
        throw new Error('Should not be reached');
      },
    });
    const res = await handler(
      new Request('http://localhost/api/questions/solve', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ questionData: makeQuestion() }),
      })
    );
    assert.equal(res.status, 401);
    assert.equal(aiCalled, false);
  });

  await test('F4-32', 'POST /api/questions/solve rejects authenticated non-GM student with 403', async () => {
    const studentToken = signTestJwt({
      aud: TEST_PROJECT_ID,
      iss: `https://securetoken.google.com/${TEST_PROJECT_ID}`,
      sub: 'student_uid_1',
      exp: nowSec + 3600,
      iat: nowSec - 10,
      auth_time: nowSec - 10,
      email: 'student@example.com',
      email_verified: true,
    });
    const handler = createSolvePostHandler({
      authorize: (h) => verifyGmAuthorization(h, authOpts),
      getServerApiKey: () => 'server-only-key',
    });
    const res = await handler(
      new Request('http://localhost/api/questions/solve', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${studentToken}`,
        },
        body: JSON.stringify({ questionData: makeQuestion() }),
      })
    );
    assert.equal(res.status, 403);
  });

  await test('F4-33', 'POST /api/questions/solve accepts verified GM token and emits actual model in done SSE event', async () => {
    const gmToken = signTestJwt({
      aud: TEST_PROJECT_ID,
      iss: `https://securetoken.google.com/${TEST_PROJECT_ID}`,
      sub: 'gm_uid_1',
      exp: nowSec + 3600,
      iat: nowSec - 10,
      auth_time: nowSec - 10,
      email: GM_EMAIL,
      email_verified: true,
    });
    let receivedServerKey = '';
    const handler = createSolvePostHandler({
      authorize: (h) => verifyGmAuthorization(h, authOpts),
      getServerApiKey: () => 'SERVER_ENV_KEY_ONLY',
      createAiClient: (apiKey) => {
        receivedServerKey = apiKey;
        return {
          models: {
            generateContentStream: async () =>
              (async function* () {
                yield { text: 'Derivation: $2+2=4$.\n\n### Verification\nCORRECT_OPTION: A\nIS_DISCREPANCY: FALSE\nDISCREPANCY_NOTE: None' };
              })(),
          },
        };
      },
    });
    const res = await handler(
      new Request('http://localhost/api/questions/solve', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${gmToken}`,
          'x-gemini-api-key': 'ATTACKER_CLIENT_KEY',
        },
        body: JSON.stringify({
          questionId: 'q_gm_ok',
          questionData: makeQuestion({ id: 'q_gm_ok' }),
          forceRefresh: true,
          geminiApiKey: 'ATTACKER_BODY_KEY',
        }),
      })
    );
    assert.equal(res.status, 200);
    assert.equal(receivedServerKey, 'SERVER_ENV_KEY_ONLY');

    const result = await generateAiSolutionForQuestion({
      question: makeQuestion({ id: 'q_gm_ok' }),
      locationOrder: null,
      getIdToken: async () => gmToken,
      fetchImpl: async () => res,
    });
    assert.equal(result.model, 'gemini-3.8-flash');
    assert.equal(result.text, 'Derivation: $2+2=4$.');
  });

  await test('F4-34', 'Rejects expired, wrong-audience, forged, and unverified-email tokens', async () => {
    const expectStatus = (result: Awaited<ReturnType<typeof verifyGmAuthorization>>, expected: number) => {
      assert.equal(result.ok, false);
      if (!result.ok) assert.equal(result.status, expected);
    };

    const expired = signTestJwt({
      aud: TEST_PROJECT_ID,
      iss: `https://securetoken.google.com/${TEST_PROJECT_ID}`,
      sub: 'gm_uid_1',
      exp: nowSec - 120,
      iat: nowSec - 300,
      email: GM_EMAIL,
      email_verified: true,
    });
    expectStatus(await verifyGmAuthorization(`Bearer ${expired}`, authOpts), 401);

    const wrongAud = signTestJwt({
      aud: 'other-project',
      iss: `https://securetoken.google.com/${TEST_PROJECT_ID}`,
      sub: 'gm_uid_1',
      exp: nowSec + 3600,
      iat: nowSec - 10,
      email: GM_EMAIL,
      email_verified: true,
    });
    expectStatus(await verifyGmAuthorization(`Bearer ${wrongAud}`, authOpts), 401);

    const unverifiedGm = signTestJwt({
      aud: TEST_PROJECT_ID,
      iss: `https://securetoken.google.com/${TEST_PROJECT_ID}`,
      sub: 'gm_uid_1',
      exp: nowSec + 3600,
      iat: nowSec - 10,
      email: GM_EMAIL,
      auth_time: nowSec - 20,
      email_verified: false,
    });
    expectStatus(await verifyGmAuthorization(`Bearer ${unverifiedGm}`, authOpts), 403);

    const wrongKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    const forged = signTestJwt(
      {
        aud: TEST_PROJECT_ID,
        iss: `https://securetoken.google.com/${TEST_PROJECT_ID}`,
        sub: 'gm_uid_1',
        exp: nowSec + 3600,
        iat: nowSec - 10,
        email: GM_EMAIL,
        email_verified: true,
      },
      { key: wrongKey }
    );
    expectStatus(await verifyGmAuthorization(`Bearer ${forged}`, authOpts), 401);
  });

  await test('F4-35', 'Client code never forwards Gemini API keys and server reads only server env vars', () => {
    const expClientSrc = readSource('src/lib/explanations.ts');
    const qPanelSrc = readSource('src/app/gm/panels/QuestionsPanel.tsx');
    const expPanelSrc = readSource('src/app/gm/panels/ExplanationsPanel.tsx');
    const serverSrc = readSource('src/lib/server/solveQuestionHandler.ts');

    for (const src of [expClientSrc, qPanelSrc, expPanelSrc]) {
      assert.equal(src.includes('x-gemini-api-key'), false);
      assert.equal(src.includes('gemini_api_key_override'), false);
      assert.equal(src.includes('geminiApiKey'), false);
    }
    assert.equal(serverSrc.includes('x-gemini-api-key'), false);
    assert.equal(serverSrc.includes('body.geminiApiKey'), false);
    assert.ok(serverSrc.includes('process.env.CUSTOM_GEMINI_API_KEY || process.env.GEMINI_API_KEY'));
  });

  await test('F4-36', 'Export Center allowlist excludes explanationRequests/explanationDrafts and firestore.rules secures both', () => {
    const exportReaderSrc = readSource('src/lib/export/reader.ts');
    assert.equal(exportReaderSrc.includes('explanationRequests'), false);
    assert.equal(exportReaderSrc.includes('explanationDrafts'), false);

    const rulesSrc = readSource('firestore.rules');
    assert.ok(rulesSrc.includes('match /explanationRequests/{requestId}'));
    assert.ok(rulesSrc.includes("hasOnly(['questionId', 'ownerUid', 'requestedAt'])"));
    assert.ok(rulesSrc.includes('request.resource.data.ownerUid == request.auth.uid'));
    assert.ok(rulesSrc.includes('request.resource.data.requestedAt == request.time'));
    assert.ok(rulesSrc.includes('match /explanationDrafts/{questionId}'));
    assert.ok(rulesSrc.includes('allow read, write: if isGM();'));
  });

  await test('F4-37', 'A reviewed draft becomes ineligible after edits or another publication', () => {
    const q = makeQuestion({ id: 'later' });
    const draft = { ...buildDraftFromManualEdit({question:q,text:'A',existingDraft:null,updatedAtValue:1}), reviewed:true };
    for (const live of [{...q,correctIndex:1},{...q,solutionUrl:'https://example.com'},{...q,aiSolution:{text:'New'}}]) {
      assert.deepEqual(getPublishableReviewedDrafts([draft],new Map([['later',live]])),[]);
    }
  });

  await test('F4-38', 'Contradictory option forces review even with a false discrepancy flag', async () => {
    const result = await generateAiSolutionForQuestion({
      question:makeQuestion({correctIndex:0}), locationOrder:null, getIdToken:async ()=>'fake',
      fetchImpl:async ()=>makeSseResponse([{type:'chunk',text:'Proof\n### Verification\nCORRECT_OPTION: B\nIS_DISCREPANCY: FALSE'},{type:'done'}]),
    });
    assert.equal(result.isDiscrepancy,true);
    assert.equal(result.text,'Proof');
  });

  await test('F4-39', 'Truncated Gemini output never emits successful completion', async () => {
    const solve = createSolvePostHandler({
      authorize:async ()=>({ok:true,token:{uid:'gm',email:GM_EMAIL,emailVerified:true}}),
      getServerApiKey:()=> 'mock',
      createAiClient:()=>({models:{generateContentStream:async ()=>(async function*(){
        yield {text:'partial',candidates:[{finishReason:'MAX_TOKENS'}]};
      })()}}),
    });
    const response=await solve(new Request('http://localhost/api/questions/solve',{method:'POST',body:JSON.stringify({questionData:makeQuestion({})})}));
    const body=await response.text();
    assert.match(body, /"type":"error"/);
    assert.doesNotMatch(body, /"type":"done"/);
  });

  console.log(`\nF4 suite summary: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

void runAll();
