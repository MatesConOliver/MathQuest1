import assert from 'node:assert/strict';
import { test } from 'node:test';
import { altarFrameScale, retreatCost } from '../twinAltars';
import { studentExplanation, reportChoice, reportPrompt } from '../questionDisplay';
import type { QuestionDoc } from '@/types/game';

test('movement and projectile speed match at 30, 60 and 120 Hz', () => {
  for (const hz of [30, 60, 120]) {
    const distance = 3.8 * altarFrameScale(1000 / hz) * hz;
    assert.ok(Math.abs(distance - 228) < 0.001);
  }
  assert.equal(altarFrameScale(2000), 3);
  assert.equal(altarFrameScale(-10), 0);
});

test('retreat preserves the existing HP penalty and minimum', () => {
  assert.equal(retreatCost(20), 10);
  assert.equal(retreatCost(99), 29);
  assert.equal(retreatCost(100), 30);
});

test('student terminology keeps equations, Markdown and option references intact', () => {
  const input = "**Vieta’s Formulas** give $-b/a$. Apply Viète's formulas to option A.";
  const output = studentExplanation(input);
  assert.equal(output, '**The formulas for the sum and product of roots** give $-b/a$. Apply the formulas for the sum and product of roots to option A.');
  assert.equal(studentExplanation(output), output);
  assert.equal(studentExplanation('Option C, $x=73$'), 'Option C, $x=73$');
});

test('reports distinguish skips and timeouts and show the actual structured prompt', () => {
  assert.equal(reportChoice(0), 'Option A');
  assert.equal(reportChoice(-1), 'Time expired');
  assert.equal(reportChoice(-2), 'Turn skipped');
  const q = { title: 'Question', promptText: 'old', promptContent: [
    { type: 'text', value: 'Solve' }, { type: 'latex', value: 'x=2' }, { type: 'image', value: 'private-url' },
  ] } as QuestionDoc;
  assert.equal(reportPrompt(q), 'Question · Solve x=2 [diagram]');
  assert.equal(reportPrompt({ ...q, promptContent: [] }), 'Question · old');
});
