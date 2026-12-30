import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Character, FlagLogic, QuestionDoc, SubArea } from '@/types/game';
import { shuffleAnswerOrder } from '../answerOrder';
import { evaluateFlagLogic, formatFlagLogic, parseFlagExpression } from '../flagLogic';
import { readSubAreaLogic, serializeSubAreaLogic } from '../subAreaFlags';
import { getUnlockStatus } from '../unlock';

test('all 24 layouts can occur, with original grading and image indices intact', () => {
  const q = {
    correctIndex: 0,
    choicesContent: ['image', 'latex', 'text', 'text'].map((type, i) => ({
      content: [{ type, value: 'answer-' + i }],
    })),
  } as QuestionDoc;
  const snapshot = JSON.stringify(q);
  const layouts = new Set<string>();
  for (let a = 0; a < 4; a++) for (let b = 0; b < 3; b++) for (let c = 0; c < 2; c++) {
    const draws = [a / 4, b / 3, c / 2];
    const order = shuffleAnswerOrder(q, () => draws.shift()!);
    layouts.add(order.join());
    assert.deepEqual([...order].sort(), [0, 1, 2, 3]);
    const pick = order.find(i => q.choicesContent![i].content[0].value === 'answer-0');
    assert.equal(pick, q.correctIndex);
    assert.equal(q.choicesContent![pick!].content[0].type, 'image');
  }
  assert.equal(layouts.size, 24);
  assert.equal(JSON.stringify(q), snapshot);
});

test('legacy choices and empty structured arrays use the same index mapping', () => {
  const q = { choices: ['first', 'second', 'third'], correctIndex: 1 } as QuestionDoc;
  assert.deepEqual(shuffleAnswerOrder(q, () => 0), [1, 2, 0]);
  assert.deepEqual(shuffleAnswerOrder({ ...q, choicesContent: [] }, () => 0.99), [0, 1, 2]);
  assert.deepEqual(q.choices, ['first', 'second', 'third']);
});

test('formulas preserve literal rewards, case, and boolean precedence through a GM save', () => {
  const expr = '((n-1)_glyph OR S_n-glyph) AND (forest OR candy) AND $-glyph';
  const parsed = parseFlagExpression(expr);
  const saved = serializeSubAreaLogic(parsed, expr);
  assert.equal(saved.flagExpression, expr);
  assert.deepEqual(saved.storyFlags, ['(n-1)_glyph', 'S_n-glyph', 'forest', 'candy', '$-glyph']);
  for (const logic of [saved.flagLogic, expr]) {
    assert.equal(evaluateFlagLogic(logic, ['(N-1)_GLYPH', 'CANDY', '$-glyph']), true);
    assert.equal(evaluateFlagLogic(logic, ['S_n-glyph', 'forest', '$-glyph']), true);
    assert.equal(evaluateFlagLogic(logic, ['N-1_GLYPH', 'forest', '$-glyph']), false);
    assert.equal(evaluateFlagLogic(logic, ['(n-1)_glyph', '$-glyph']), false);
  }
  const mixed = parseFlagExpression('a OR b AND c AND d');
  assert.equal(evaluateFlagLogic(mixed, ['a']), true);
  assert.equal(evaluateFlagLogic(mixed, ['b', 'c']), false);
  assert.equal(evaluateFlagLogic('a_1-glyph, r-glyph', ['a_1-glyph']), false);
});

test('visual groups survive save, including legacy operator names and an empty group', () => {
  const flagLogic: FlagLogic = { rootOperator: 'OR', groups: [
    { operator: 'AND', flags: ['x', 'y'] },
    { operator: 'OR', flags: ['r-glyph', 'a_n-glyph'] },
    { operator: 'OR', flags: [] },
  ] };
  const editor = readSubAreaLogic({ id: 'other', unlockRequirements: { flagLogic } } as SubArea);
  const saved = serializeSubAreaLogic(editor, formatFlagLogic(editor));
  assert.equal(saved.flagLogic.groups.length, 2);
  assert.equal(saved.flagExpression, '(x AND y) OR (r-glyph OR a_n-glyph)');
  for (const logic of [flagLogic, saved.flagLogic, saved.flagExpression]) {
    assert.equal(evaluateFlagLogic(logic, ['x']), false);
    assert.equal(evaluateFlagLogic(logic, ['x', 'y']), true);
    assert.equal(evaluateFlagLogic(logic, ['A_N-GLYPH']), true);
  }
  assert.deepEqual(serializeSubAreaLogic(editor, '').storyFlags, []);
});

test('malformed input cannot silently remove requirements or save the previous formula', () => {
  for (const expr of ['x OR', '(x AND y', 'x y', 'a || || b', 'a AND ()']) {
    assert.throws(() => serializeSubAreaLogic(parseFlagExpression('x'), expr));
    assert.equal(evaluateFlagLogic(expr, ['x', 'y', 'a']), false);
  }
});

const player = (...storyFlags: string[]) => ({ storyFlags, skills: { algebra: 5 } } as Character);
for (const [id, old, reward] of [
  ['geometric_clearing', 'N-1_GLYPH', '(n-1)_glyph'],
  ['series_lakelet', 'R_GLYPH', 'r-glyph'],
  ['Pascal_tree', 'SN_GLYPH', 'S_n-glyph'],
]) {
  test(id + ' accepts the actual reward before and after GM save, only for this sub-area', () => {
    const area = { id, locationId: 'forest', unlockRequirements: { storyFlags: [old] } } as SubArea;
    const editor = readSubAreaLogic(area);
    const saved = serializeSubAreaLogic(editor, formatFlagLogic(editor));
    assert.deepEqual(saved.storyFlags, [reward]);
    const owned = player(reward);
    for (const item of [area, { ...area, unlockRequirements: saved }]) {
      assert.equal(getUnlockStatus(item, owned).locked, false);
      assert.equal(getUnlockStatus(item, player(old)).locked, false);
      assert.equal(getUnlockStatus(item, player()).locked, true);
    }
    assert.equal(getUnlockStatus({ ...area, id: 'other' }, owned).locked, true);
    assert.equal(getUnlockStatus({ ...area, unlockRequirements: { ...saved, skills: { algebra: 10 } } }, owned).locked, true);
    assert.deepEqual(owned.storyFlags, [reward]);
    assert.deepEqual(area.unlockRequirements?.storyFlags, [old]);
  });
}

test('manual bypass stays location-only and requires the complete formula', () => {
  const location = { id: 'loc', unlockRequirements: {
    flagExpression: '(n-1)_glyph AND library_exit', skills: { algebra: 10 },
  } } as Parameters<typeof getUnlockStatus>[0];
  const character = player('(n-1)_glyph', 'library_exit');
  assert.equal(getUnlockStatus(location, character).locked, true);
  character.manualProgressionFlags = ['(n-1)_glyph'];
  assert.equal(getUnlockStatus(location, character).locked, false);
  assert.equal(getUnlockStatus({ ...location, locationId: 'parent' } as SubArea, character).locked, true);
  assert.equal(getUnlockStatus(location, { ...character, storyFlags: ['(n-1)_glyph'] }).locked, true);
});
