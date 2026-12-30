import { FlagLogic, FlagLogicGroup } from '@/types/game';

/**
 * Normalizes flag strings for comparison (trimmed and case-insensitive check).
 */
export function normalizeFlag(f: string): string {
  return typeof f === 'string' ? f.trim().toUpperCase() : '';
}

/**
 * Formats a FlagLogic structure into a human-readable expression string like:
 * "(a OR b) AND c" or "(a AND b AND c) OR d"
 */
export function formatFlagLogic(logic: FlagLogic): string {
  if (!logic.groups || logic.groups.length === 0) return '';
  const rootOperator = logic.rootOp || logic.rootOperator || 'AND';

  const groupStrings = logic.groups
    .map((grp) => {
      const flags = grp.flags.filter((f) => f && f.trim() !== '');
      if (flags.length === 0) return '';
      if (flags.length === 1) return flags[0].trim();
      const groupOp = grp.op || grp.operator || 'AND';
      return `(${flags.map((f) => f.trim()).join(` ${groupOp} `)})`;
    })
    .filter(Boolean);

  if (groupStrings.length === 0) return '';
  if (groupStrings.length === 1) return groupStrings[0];
  return groupStrings.join(` ${rootOperator} `);
}

type Op = 'AND' | 'OR';
type Expression = string | { op: Op; children: Expression[] };

// A mathematical prefix followed by a suffix, as in (n-1)_glyph, is
// part of a code. AND and OR are operators only as complete tokens.
function tokensOf(expr: string): string[] {
  return (expr.match(/\([^()\s,&|]+\)[_-][^()\s,&|]+|[^()\s,&|]+|&&|\|\||[(),&|]/g) || [])
    .map(t => t === '&&' || t === ',' ? 'AND' : t === '||' ? 'OR'
      : /^(and|or)$/i.test(t) ? t.toUpperCase() : t);
}

function isCode(t: string): boolean {
  return !!t && !['AND', 'OR', '(', ')', '&', '|'].includes(t);
}

export function expressionFlags(expr: string): string[] {
  return tokensOf(expr).filter(isCode);
}

function parseTree(expr: string): Expression {
  const tokens = tokensOf(expr);
  let i = 0;
  function factor(): Expression {
    const token = tokens[i++];
    if (isCode(token)) return token;
    if (token !== '(') throw new Error('Expected a code');
    const group = sequence('OR');
    if (tokens[i++] !== ')') throw new Error('Missing closing parenthesis');
    return group;
  }
  function sequence(op: Op): Expression {
    const next = op === 'OR' ? () => sequence('AND') : factor;
    const children = [next()];
    while (tokens[i] === op) {
      i++;
      children.push(next());
    }
    return children.length === 1 ? children[0] : { op, children };
  }
  const result = sequence('OR');
  if (i !== tokens.length) throw new Error('Expected AND or OR');
  return result;
}

// The visual editor represents a root operator and one level of groups.
// Reject deeper nesting instead of changing its meaning on save.
export function parseFlagExpression(expr: string): FlagLogic {
  if (!expr.trim()) return { rootOp: 'AND', groups: [] };
  const tree = parseTree(expr);
  const root = typeof tree === 'string' ? { op: 'AND' as const, children: [tree] } : tree;
  const groups = root.children.map((part, i): FlagLogicGroup => {
    const id = 'g_' + (i + 1);
    if (typeof part === 'string') return { id, op: 'AND', flags: [part] };
    const flags = part.children.map(child => {
      if (typeof child !== 'string') throw new Error('Too many nested groups');
      return child;
    });
    return { id, op: part.op, flags };
  });
  return { rootOp: root.op, groups };
}

export function evaluateBooleanExpression(expr: string, playerFlags: string[]): boolean {
  if (!expr.trim()) return true;
  const owned = new Set(playerFlags.map(normalizeFlag));
  function matches(node: Expression): boolean {
    if (typeof node === 'string') return owned.has(normalizeFlag(node));
    return node.op === 'OR' ? node.children.some(matches) : node.children.every(matches);
  }
  try {
    return matches(parseTree(expr));
  } catch {
    return false;
  }
}

/**
 * Main evaluation entry point: evaluates FlagLogic structure, raw string expression,
 * or legacy string[] list of flags against player character story flags.
 */
export function evaluateFlagLogic(
  logic: FlagLogic | string | string[] | undefined | null,
  playerFlags: string[] = []
): boolean {
  if (!logic) return true;

  const playerSet = new Set(playerFlags.map(normalizeFlag));

  // 1. Legacy string[] list: All flags are required (AND logic by default)
  if (Array.isArray(logic)) {
    if (logic.length === 0) return true;
    return logic.every((flag) => {
      const clean = normalizeFlag(flag);
      return !clean || playerSet.has(clean);
    });
  }

  // 2. String expression (e.g. "(a OR b) AND c")
  if (typeof logic === 'string') {
    return evaluateBooleanExpression(logic, playerFlags);
  }

  // 3. Structured FlagLogic object
  if (typeof logic === 'object' && logic.groups) {
    // If raw expression text exists, use it or evaluate groups
    if (logic.groups.length === 0) {
      return logic.expressionText ? evaluateBooleanExpression(logic.expressionText, playerFlags) : true;
    }

    const groups = logic.groups.filter(group => group.flags.some(normalizeFlag));
    if (!groups.length) return true;
    const groupResults = groups.map((group) => {
      const cleanFlags = group.flags.map(normalizeFlag).filter(Boolean);

      if ((group.op ?? group.operator) === 'OR') {
        return cleanFlags.some((f) => playerSet.has(f));
      } else {
        // AND
        return cleanFlags.every((f) => playerSet.has(f));
      }
    });

    if ((logic.rootOp ?? logic.rootOperator) === 'OR') {
      return groupResults.some(Boolean);
    } else {
      // AND
      return groupResults.every(Boolean);
    }
  }

  return true;
}
