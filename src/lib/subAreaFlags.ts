import type { FlagLogic, SubArea } from '@/types/game';
import { formatFlagLogic, normalizeFlag, parseFlagExpression } from './flagLogic';

// Only these three saved requirements differ from the actual reward codes.
// Do not treat punctuation as interchangeable anywhere else.
const legacyCodes = new Map([
  ['geometric_clearing', { previous: 'N-1_GLYPH', reward: '(n-1)_glyph' }],
  ['series_lakelet', { previous: 'R_GLYPH', reward: 'r-glyph' }],
  ['Pascal_tree', { previous: 'SN_GLYPH', reward: 'S_n-glyph' }],
]);

// Local to a single access check. Never add aliases to a character document.
export function flagsForSubAreaCheck(id: string, owned: string[]): string[] {
  const pair = legacyCodes.get(id);
  if (!pair) return owned;
  const codes = owned.map(normalizeFlag);
  if (codes.includes(normalizeFlag(pair.reward))) return [...owned, pair.previous];
  if (codes.includes(pair.previous)) return [...owned, pair.reward];
  return owned;
}

export function readSubAreaLogic(area: SubArea): FlagLogic {
  const requirements = area.unlockRequirements;
  const logic = requirements?.flagLogic;
  const expr = logic?.expressionText || requirements?.flagExpression;
  const flags = requirements?.storyFlags || [];
  const source: FlagLogic = logic?.groups?.length ? logic : expr?.trim()
    ? parseFlagExpression(expr) : { groups: flags.length ? [{ flags }] : [] };
  const pair = legacyCodes.get(area.id);
  return {
    rootOp: source.rootOp ?? source.rootOperator ?? 'AND',
    groups: source.groups.map((group, i) => ({
      id: group.id || 'g_' + (i + 1),
      op: group.op ?? group.operator ?? 'AND',
      flags: group.flags.map(f => pair && normalizeFlag(f) === pair.previous ? pair.reward : f.trim()),
    })),
  };
}

// Keep the structured editor, the readable expression and the legacy list in sync.
export function serializeSubAreaLogic(editor: FlagLogic, input: string) {
  const source = input === formatFlagLogic(editor) ? editor : parseFlagExpression(input);
  const codes = new Map<string, string>();
  const groups = source.groups.filter(group => group.flags.length > 0);
  for (const group of groups) {
    for (const code of group.flags) {
      const key = normalizeFlag(code);
      if (key && !codes.has(key)) codes.set(key, code.trim());
    }
  }
  const flagLogic = { rootOp: source.rootOp ?? 'AND', groups };
  const flagExpression = formatFlagLogic(flagLogic);
  return { flagLogic, flagExpression, storyFlags: Array.from(codes.values()) };
}
