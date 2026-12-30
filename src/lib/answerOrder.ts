import type { QuestionDoc } from '@/types/game';

// Display positions point to the original question. Grading, reports, and
// published explanations all use the same untouched option indices.
export function shuffleAnswerOrder(question: QuestionDoc, random = Math.random): number[] {
  const count = question.choicesContent?.length || question.choices?.length || 0;
  const order = Array.from({ length: count }, (_, index) => index);
  for (let i = count - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  return order;
}
