import type { QuestionDoc } from '@/types/game';

// Display only. The GM's original text and the report evidence stay intact.
export function studentExplanation(text: string): string {
  const replacement = (match: string, index: number) => {
    const start = text.slice(0, index).replace(/[ *]+$/, '');
    return (!start || /[.!?\n]$/.test(start) ? 'The' : 'the') + ' formulas for the sum and product of roots';
  };
  return text.replace(/\bvi[eèé]t(?:a|e)(?:['’]s)?\s+formulas?\b/gi, replacement)
    .replace(/\bvi[eèé]t(?:a|e)(?:['’]s)?\b/gi, replacement);
}

export function reportChoice(index: number): string {
  if (index === -1) return 'Time expired';
  if (index === -2) return 'Turn skipped';
  return 'Option ' + String.fromCharCode(65 + index);
}

export function reportPrompt(question: QuestionDoc): string {
  const title = question.title || 'Untitled Question';
  const prompt = question.promptContent?.map(block => block.type === 'image' ? '[diagram]' : block.value)
    .join(' ').trim() || question.promptText || question.promptLatex || (question.promptImageUrl ? '[diagram]' : '');
  return prompt ? title + ' · ' + prompt.slice(0, 80) : title;
}
