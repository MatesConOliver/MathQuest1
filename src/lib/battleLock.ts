import type {
  ActiveBattleLock,
  Character,
  InventoryItem,
  LastResolvedBattleMarker,
} from '@/types/game';
import { normalizeRunId, runIdsMatch } from './characterRun';
import { hasPendingProgression } from './progression';

/**
 * Temporary battle ownership (lease) timing constants.
 * These govern cross-tab/cross-device recovery for abandoned fights — they do NOT
 * limit the duration of an actively renewed battle.
 */
export const BATTLE_LOCK_RENEW_INTERVAL_MS = 60_000;
export const BATTLE_LOCK_TTL_MS = 180_000;

/**
 * Strictly authorized GM-sent gift item IDs that may be preserved when delivered
 * via `arrayUnion` while a battle is active. Ordinary external items are never merged.
 */
export const PRESERVABLE_GM_GIFT_ITEM_IDS = new Set<string>([
  'gift_gold_bounty',
  'gift_gm_note',
]);

/* -------------------------------------------------------------------------- */
/*  Student-facing English copy (no internal technical jargon)                */
/* -------------------------------------------------------------------------- */

export const BATTLE_LOCK_INVENTORY_BLOCKED_SHORT_MSG =
  'Your character is in battle. Finish the battle before making changes to your inventory.';
export const BATTLE_LOCK_ABANDONED_WAIT_HINT_MSG =
  'If you closed the battle tab, you may need to wait up to 3 minutes before trying again.';
export const BATTLE_LOCK_INVENTORY_BLOCKED_MSG = `${BATTLE_LOCK_INVENTORY_BLOCKED_SHORT_MSG} ${BATTLE_LOCK_ABANDONED_WAIT_HINT_MSG}`;
export const BATTLE_LOCK_START_BLOCKED_MSG = `You already have a battle in progress. Finish it before starting another one. ${BATTLE_LOCK_ABANDONED_WAIT_HINT_MSG}`;
export const BATTLE_LOCK_LOST_TITLE = 'This battle is no longer active';
export const BATTLE_LOCK_LOST_MSG =
  'This battle is no longer active. Your latest character data will be loaded.';
export const BATTLE_LOCK_VERIFY_ERROR_MSG =
  "We couldn't check your battle status. Check your connection and try again.";
export const BATTLE_LOCK_PENDING_PROGRESSION_MSG =
  'New progress is waiting on the World Map. Return to the map before starting a battle.';
export const BATTLE_LOCK_NO_HP_MSG = 'You must heal before starting a new battle!';
export const BATTLE_RESULT_CHECKING_MSG = 'Checking your battle result...';
export const BATTLE_RESULT_UNCONFIRMED_MSG =
  "We couldn't confirm your battle result. Check your connection and try again.";
export const BATTLE_RESULT_CHECK_AGAIN_LABEL = 'Check again';
export const BATTLE_ESCAPE_CONFIRMED_MSG = 'You successfully escaped!';
export const BATTLE_VICTORY_SAVED_NO_DETAILS_MSG =
  'Your victory was saved. Your character has been updated.';
export const BATTLE_LOSS_CONFIRMED_GENERIC_MSG =
  'This battle ended in defeat. Your character has been updated.';

/* -------------------------------------------------------------------------- */
/*  Identity & timestamp helpers                                              */
/* -------------------------------------------------------------------------- */

export function generateBattleId(): string {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return cryptoObj.randomUUID();
  }
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    cryptoObj.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  throw new Error('Secure random generator unavailable for battle identity.');
}

export function extractTimestampMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (value && typeof value === 'object') {
    const candidate = value as { toMillis?: unknown; seconds?: unknown; nanoseconds?: unknown };
    if (typeof candidate.toMillis === 'function') {
      const ms = candidate.toMillis();
      return typeof ms === 'number' && Number.isFinite(ms) ? ms : null;
    }
    if (typeof candidate.seconds === 'number' && Number.isFinite(candidate.seconds)) {
      const nanos =
        typeof candidate.nanoseconds === 'number' && Number.isFinite(candidate.nanoseconds)
          ? candidate.nanoseconds
          : 0;
      return candidate.seconds * 1000 + Math.floor(nanos / 1_000_000);
    }
  }
  return null;
}

export function parseActiveBattleLock(raw: unknown): ActiveBattleLock | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.battleId !== 'string' || obj.battleId.trim().length === 0) return null;
  if (typeof obj.encounterId !== 'string' || obj.encounterId.trim().length === 0) return null;
  return {
    battleId: obj.battleId.trim(),
    runId: obj.runId === null || obj.runId === undefined ? null : normalizeRunId(obj.runId),
    encounterId: obj.encounterId.trim(),
    acquiredAt: obj.acquiredAt ?? null,
    renewedAt: obj.renewedAt ?? null,
  };
}

export function parseLastResolvedBattle(raw: unknown): LastResolvedBattleMarker | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.battleId !== 'string' || obj.battleId.trim().length === 0) return null;
  if (obj.outcome !== 'win' && obj.outcome !== 'loss' && obj.outcome !== 'escape') return null;
  return {
    battleId: obj.battleId.trim(),
    runId: obj.runId === null || obj.runId === undefined ? null : normalizeRunId(obj.runId),
    outcome: obj.outcome,
    resolvedAt: obj.resolvedAt ?? null,
  };
}

/* -------------------------------------------------------------------------- */
/*  Lock evaluation & ownership checks                                        */
/* -------------------------------------------------------------------------- */

export type BattleLockStatus = 'none' | 'active' | 'expired';

export interface EvaluatedBattleLock {
  status: BattleLockStatus;
  lock: ActiveBattleLock | null;
  referenceMs: number | null;
  expiresAtMs: number | null;
  remainingMs: number;
}

/**
 * Evaluates whether a persisted `activeBattleLock` is absent, currently active,
 * or expired relative to `nowMs`.
 *
 * Conservative rule: if a lock exists with a pending/unmaterialized serverTimestamp
 * sentinel (i.e. `extractTimestampMs` returns null), it is treated as `'active'` so a
 * freshly acquired battle lock is never broken prematurely.
 */
export function evaluateBattleLock(
  rawLock: unknown,
  nowMs: number = Date.now(),
  ttlMs: number = BATTLE_LOCK_TTL_MS
): EvaluatedBattleLock {
  const lock = parseActiveBattleLock(rawLock);
  if (!lock) {
    return {
      status: 'none',
      lock: null,
      referenceMs: null,
      expiresAtMs: null,
      remainingMs: 0,
    };
  }

  const referenceMs = extractTimestampMs(lock.renewedAt) ?? extractTimestampMs(lock.acquiredAt);
  if (referenceMs === null) {
    return {
      status: 'active',
      lock,
      referenceMs: null,
      expiresAtMs: null,
      remainingMs: ttlMs,
    };
  }

  const expiresAtMs = referenceMs + ttlMs;
  const elapsedMs = nowMs - referenceMs;
  if (elapsedMs >= ttlMs) {
    return {
      status: 'expired',
      lock,
      referenceMs,
      expiresAtMs,
      remainingMs: 0,
    };
  }

  return {
    status: 'active',
    lock,
    referenceMs,
    expiresAtMs,
    remainingMs: Math.max(0, expiresAtMs - nowMs),
  };
}

export function isBattleLockOwnedBy(
  rawLock: unknown,
  identity: { battleId: string; runId: string | null }
): boolean {
  const lock = parseActiveBattleLock(rawLock);
  if (!lock) return false;
  const normalizedExpected = identity.runId === null ? null : normalizeRunId(identity.runId);
  return lock.battleId === identity.battleId && runIdsMatch(normalizedExpected, lock.runId);
}

/* -------------------------------------------------------------------------- */
/*  Immutable battle identity & stale-callback verification                   */
/* -------------------------------------------------------------------------- */

export interface ImmutableBattleIdentity {
  uid: string;
  battleId: string;
  runId: string | null;
  encounterId: string;
  sessionId: number;
  initialGiftInstanceIds: string[];
}

export function isBattleIdentityCurrent(
  active: ImmutableBattleIdentity | null,
  candidate:
    | Pick<ImmutableBattleIdentity, 'uid' | 'battleId' | 'runId' | 'sessionId'>
    | null
    | undefined,
  guard?: { isActiveSession: (sessionId: number) => boolean }
): boolean {
  if (!active || !candidate) return false;
  if (active.uid !== candidate.uid) return false;
  if (active.battleId !== candidate.battleId) return false;
  if (active.sessionId !== candidate.sessionId) return false;
  if (!runIdsMatch(active.runId, candidate.runId)) return false;
  if (guard && !guard.isActiveSession(candidate.sessionId)) return false;
  return true;
}

/* -------------------------------------------------------------------------- */
/*  Bounded GM gift preservation (Option B — strictly two gift item IDs)      */
/* -------------------------------------------------------------------------- */

export function isPreservableGmGiftItem(item: unknown): item is InventoryItem {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  const candidate = item as Record<string, unknown>;
  if (typeof candidate.itemId !== 'string') return false;
  if (!PRESERVABLE_GM_GIFT_ITEM_IDS.has(candidate.itemId)) return false;
  if (typeof candidate.instanceId !== 'string' || candidate.instanceId.trim().length === 0) {
    return false;
  }
  return true;
}

export function extractGmGiftInstanceIds(inventory: unknown): string[] {
  if (!Array.isArray(inventory)) return [];
  const ids = new Set<string>();
  for (const item of inventory) {
    if (isPreservableGmGiftItem(item)) {
      ids.add(item.instanceId);
    }
  }
  return Array.from(ids);
}

/**
 * Pure, non-mutating merger that preserves ONLY newly delivered GM gift items
 * (`gift_gold_bounty`, `gift_gm_note`) present in the authoritative Firestore
 * inventory at terminal resolution time.
 *
 * - Identifies items strictly by `instanceId` (never deduplicates by `itemId`).
 * - Never resurrects gifts that already existed at battle start (`initialGiftInstanceIds`)
 *   and were legitimately removed before resolution.
 * - Never merges ordinary items, never restores consumed potions, and never
 *   restores lost weapon durability.
 * - Preserves `customData`, `obtainedAt`, and every original property verbatim.
 */
export function preserveConcurrentGmGifts(params: {
  targetInventory: InventoryItem[];
  liveInventory: unknown;
  initialGiftInstanceIds?: Iterable<string>;
}): { inventory: InventoryItem[]; preservedGifts: InventoryItem[] } {
  const { targetInventory, liveInventory, initialGiftInstanceIds } = params;
  if (!Array.isArray(liveInventory) || liveInventory.length === 0) {
    return { inventory: targetInventory, preservedGifts: [] };
  }

  const targetInstanceIds = new Set<string>();
  for (const item of targetInventory) {
    if (item && typeof item.instanceId === 'string' && item.instanceId.length > 0) {
      targetInstanceIds.add(item.instanceId);
    }
  }

  const initialGiftSet = new Set<string>(initialGiftInstanceIds || []);
  const preservedGifts: InventoryItem[] = [];

  for (const liveItem of liveInventory) {
    if (!isPreservableGmGiftItem(liveItem)) continue;
    const instanceId = liveItem.instanceId;
    if (targetInstanceIds.has(instanceId)) continue;
    if (initialGiftSet.has(instanceId)) continue;
    targetInstanceIds.add(instanceId);
    preservedGifts.push(liveItem);
  }

  if (preservedGifts.length === 0) {
    return { inventory: targetInventory, preservedGifts: [] };
  }

  return {
    inventory: [...targetInventory, ...preservedGifts],
    preservedGifts,
  };
}

/* -------------------------------------------------------------------------- */
/*  Authoritative battle status snapshot evaluator                            */
/* -------------------------------------------------------------------------- */

export type BattleStatusSnapshotResult =
  | { status: 'already_resolved'; marker: LastResolvedBattleMarker }
  | { status: 'still_owned'; activeLock: ActiveBattleLock }
  | { status: 'ownership_lost'; activeLock: ActiveBattleLock | null };

export function evaluateBattleStatusSnapshot(
  currentData: Record<string, unknown>,
  params: { battleId: string; expectedRunId: string | null }
): BattleStatusSnapshotResult {
  const normalizedRunId =
    params.expectedRunId === null ? null : normalizeRunId(params.expectedRunId);
  const lastMarker = parseLastResolvedBattle(currentData.lastResolvedBattle);
  if (
    lastMarker &&
    lastMarker.battleId === params.battleId &&
    runIdsMatch(normalizedRunId, lastMarker.runId)
  ) {
    return { status: 'already_resolved', marker: lastMarker };
  }

  const parsedLock = parseActiveBattleLock(currentData.activeBattleLock);
  if (
    parsedLock &&
    isBattleLockOwnedBy(parsedLock, { battleId: params.battleId, runId: normalizedRunId })
  ) {
    return { status: 'still_owned', activeLock: parsedLock };
  }

  return { status: 'ownership_lost', activeLock: parsedLock };
}

/* -------------------------------------------------------------------------- */
/*  External inventory operation guard                                        */
/* -------------------------------------------------------------------------- */

export interface BattleLockCheckContext {
  nowMs?: number;
  ttlMs?: number;
  buildDeleteField?: () => unknown;
}

export type ExternalInventoryLockCheck =
  | {
      allowed: true;
      expiredCleared: boolean;
      cleanupFields: Record<string, unknown>;
    }
  | {
      allowed: false;
      reason: 'battle_in_progress';
      message: string;
      remainingMs: number;
      expiresAtMs: number | null;
      lock: ActiveBattleLock;
    };

/**
 * Checks whether an external inventory mutation (shop, equip, potion, Rare Candy,
 * Achievement Log, Pokemáticos ID save) may proceed against the authoritative
 * character snapshot read inside a transaction.
 *
 * If an abandoned lock has expired, returns `cleanupFields` containing
 * `{ activeBattleLock: deleteField() }` so the expired lock is invalidated atomically
 * in the same transaction as the external mutation.
 */
export function checkBattleLockForExternalOp(
  currentData: Record<string, unknown>,
  context?: BattleLockCheckContext
): ExternalInventoryLockCheck {
  const nowMs = context?.nowMs ?? Date.now();
  const ttlMs = context?.ttlMs ?? BATTLE_LOCK_TTL_MS;
  const evaluation = evaluateBattleLock(currentData.activeBattleLock, nowMs, ttlMs);

  if (evaluation.status === 'active' && evaluation.lock) {
    return {
      allowed: false,
      reason: 'battle_in_progress',
      message: BATTLE_LOCK_INVENTORY_BLOCKED_MSG,
      remainingMs: evaluation.remainingMs,
      expiresAtMs: evaluation.expiresAtMs,
      lock: evaluation.lock,
    };
  }

  if (evaluation.status === 'expired') {
    const cleanupFields: Record<string, unknown> = {};
    if (context?.buildDeleteField) {
      cleanupFields.activeBattleLock = context.buildDeleteField();
    }
    return {
      allowed: true,
      expiredCleared: true,
      cleanupFields,
    };
  }

  return {
    allowed: true,
    expiredCleared: false,
    cleanupFields: {},
  };
}

/* -------------------------------------------------------------------------- */
/*  Transactional battle lock lifecycle builders                              */
/* -------------------------------------------------------------------------- */

export type AcquireBattleLockOutcome =
  | {
      ok: true;
      data: Record<string, unknown>;
      result: {
        battleId: string;
        runId: string | null;
        encounterId: string;
        characterSnapshot: Character;
        replacedExpiredLock: boolean;
      };
    }
  | {
      ok: false;
      reason: 'battle_already_active' | 'pending_progression' | 'no_hp';
      message: string;
      activeLock?: ActiveBattleLock;
      remainingMs?: number;
      expiresAtMs?: number | null;
    };

export function buildAcquireBattleLockTransaction(
  currentData: Record<string, unknown>,
  params: {
    battleId: string;
    encounterId: string;
    expectedRunId: string | null;
    serverTimestamp: () => unknown;
    nowMs?: number;
    ttlMs?: number;
  }
): AcquireBattleLockOutcome {
  const {
    battleId,
    encounterId,
    expectedRunId,
    serverTimestamp,
    nowMs = Date.now(),
    ttlMs = BATTLE_LOCK_TTL_MS,
  } = params;

  const normalizedRunId = expectedRunId === null ? null : normalizeRunId(expectedRunId);

  if (hasPendingProgression(currentData as unknown as Character)) {
    return {
      ok: false,
      reason: 'pending_progression',
      message: BATTLE_LOCK_PENDING_PROGRESSION_MSG,
    };
  }

  const evaluation = evaluateBattleLock(currentData.activeBattleLock, nowMs, ttlMs);
  if (evaluation.status === 'active' && evaluation.lock) {
    return {
      ok: false,
      reason: 'battle_already_active',
      message: BATTLE_LOCK_START_BLOCKED_MSG,
      activeLock: evaluation.lock,
      remainingMs: evaluation.remainingMs,
      expiresAtMs: evaluation.expiresAtMs,
    };
  }

  const liveHp =
    typeof currentData.hp === 'number' && Number.isFinite(currentData.hp) ? currentData.hp : 0;
  if (liveHp <= 0) {
    return {
      ok: false,
      reason: 'no_hp',
      message: BATTLE_LOCK_NO_HP_MSG,
    };
  }

  const timestamp = serverTimestamp();
  const lockDoc: ActiveBattleLock = {
    battleId,
    runId: normalizedRunId,
    encounterId,
    acquiredAt: timestamp,
    renewedAt: timestamp,
  };

  // Authoritative character snapshot read inside this exact acquisition transaction.
  const characterSnapshot: Character = {
    ...(currentData as unknown as Character),
    inventory: Array.isArray(currentData.inventory)
      ? (currentData.inventory as Character['inventory'])
      : [],
    equipment:
      currentData.equipment && typeof currentData.equipment === 'object'
        ? {
            mainHand: null,
            offHand: null,
            armor: null,
            head: null,
            ...(currentData.equipment as Partial<Character['equipment']>),
          }
        : { mainHand: null, offHand: null, armor: null, head: null },
    activeBattleLock: lockDoc,
  };

  return {
    ok: true,
    data: {
      activeBattleLock: lockDoc,
    },
    result: {
      battleId,
      runId: normalizedRunId,
      encounterId,
      characterSnapshot,
      replacedExpiredLock: evaluation.status === 'expired',
    },
  };
}

export type RenewBattleLockOutcome =
  | {
      ok: true;
      data: Record<string, unknown>;
      result: { renewed: true; battleId: string; runId: string | null };
    }
  | {
      ok: false;
      reason: 'already_resolved';
      marker: LastResolvedBattleMarker;
      activeLock: ActiveBattleLock | null;
    }
  | {
      ok: false;
      reason: 'ownership_lost';
      activeLock: ActiveBattleLock | null;
    };

/**
 * Renews `activeBattleLock.renewedAt` strictly if the live document still belongs to
 * `(battleId, expectedRunId)`. Never touches inventory, HP, XP, gold, or progress.
 *
 * When the lock is no longer owned, checks `lastResolvedBattle` in the same read so a
 * committed resolution whose response was lost is recovered instead of being
 * misclassified as `ownership_lost`.
 */
export function buildRenewBattleLockTransaction(
  currentData: Record<string, unknown>,
  params: {
    battleId: string;
    expectedRunId: string | null;
    serverTimestamp: () => unknown;
  }
): RenewBattleLockOutcome {
  const { battleId, expectedRunId, serverTimestamp } = params;
  const normalizedRunId = expectedRunId === null ? null : normalizeRunId(expectedRunId);

  if (!isBattleLockOwnedBy(currentData.activeBattleLock, { battleId, runId: normalizedRunId })) {
    const lastMarker = parseLastResolvedBattle(currentData.lastResolvedBattle);
    if (
      lastMarker &&
      lastMarker.battleId === battleId &&
      runIdsMatch(normalizedRunId, lastMarker.runId)
    ) {
      return {
        ok: false,
        reason: 'already_resolved',
        marker: lastMarker,
        activeLock: parseActiveBattleLock(currentData.activeBattleLock),
      };
    }
    return {
      ok: false,
      reason: 'ownership_lost',
      activeLock: parseActiveBattleLock(currentData.activeBattleLock),
    };
  }

  return {
    ok: true,
    data: {
      'activeBattleLock.renewedAt': serverTimestamp(),
    },
    result: {
      renewed: true,
      battleId,
      runId: normalizedRunId,
    },
  };
}

export type ReleaseBattleLockOutcome =
  | { ok: true; data: Record<string, unknown>; result: { released: true } }
  | { ok: false; reason: 'not_owner' };

/**
 * Conditionally releases `activeBattleLock` (e.g. on preparation failure after acquiring)
 * strictly when still owned by `(battleId, expectedRunId)`.
 */
export function buildReleaseBattleLockTransaction(
  currentData: Record<string, unknown>,
  params: {
    battleId: string;
    expectedRunId: string | null;
    buildDeleteField: () => unknown;
  }
): ReleaseBattleLockOutcome {
  const { battleId, expectedRunId, buildDeleteField } = params;
  const normalizedRunId = expectedRunId === null ? null : normalizeRunId(expectedRunId);

  if (!isBattleLockOwnedBy(currentData.activeBattleLock, { battleId, runId: normalizedRunId })) {
    return { ok: false, reason: 'not_owner' };
  }

  return {
    ok: true,
    data: {
      activeBattleLock: buildDeleteField(),
    },
    result: { released: true },
  };
}

export type BattleResolutionTxResult =
  | {
      status: 'committed';
      battleId: string;
      outcome: 'win' | 'loss' | 'escape';
      effectiveInventory?: InventoryItem[];
      preservedGifts?: InventoryItem[];
    }
  | {
      status: 'already_resolved';
      battleId: string;
      marker: LastResolvedBattleMarker;
      outcomeMatches: boolean;
    }
  | {
      status: 'ownership_lost';
      battleId: string;
      activeLock: ActiveBattleLock | null;
    };

export type BuildBattleResolutionTxOutcome =
  | {
      ok: true;
      data: Record<string, unknown>;
      result: {
        status: 'committed';
        battleId: string;
        outcome: 'win' | 'loss' | 'escape';
        effectiveInventory?: InventoryItem[];
        preservedGifts?: InventoryItem[];
      };
    }
  | {
      ok: false;
      result:
        | {
            status: 'already_resolved';
            battleId: string;
            marker: LastResolvedBattleMarker;
            outcomeMatches: boolean;
          }
        | { status: 'ownership_lost'; battleId: string; activeLock: ActiveBattleLock | null };
    };

/**
 * Atomically verifies battle ownership and idempotency before applying terminal
 * resolution updates, preserving newly delivered GM gifts (`gift_gold_bounty`,
 * `gift_gm_note`), recording `lastResolvedBattle`, and releasing `activeBattleLock`
 * in the exact same Firestore transaction.
 */
export function buildBattleResolutionTransaction(
  currentData: Record<string, unknown>,
  params: {
    battleId: string;
    expectedRunId: string | null;
    outcome: 'win' | 'loss' | 'escape';
    updates: Record<string, unknown>;
    initialGiftInstanceIds?: Iterable<string>;
    buildDeleteField: () => unknown;
    serverTimestamp: () => unknown;
  }
): BuildBattleResolutionTxOutcome {
  const {
    battleId,
    expectedRunId,
    outcome,
    updates,
    initialGiftInstanceIds,
    buildDeleteField,
    serverTimestamp,
  } = params;
  const normalizedRunId = expectedRunId === null ? null : normalizeRunId(expectedRunId);

  const lastMarker = parseLastResolvedBattle(currentData.lastResolvedBattle);
  if (lastMarker && lastMarker.battleId === battleId && runIdsMatch(normalizedRunId, lastMarker.runId)) {
    return {
      ok: false,
      result: {
        status: 'already_resolved',
        battleId,
        marker: lastMarker,
        outcomeMatches: lastMarker.outcome === outcome,
      },
    };
  }

  if (!isBattleLockOwnedBy(currentData.activeBattleLock, { battleId, runId: normalizedRunId })) {
    return {
      ok: false,
      result: {
        status: 'ownership_lost',
        battleId,
        activeLock: parseActiveBattleLock(currentData.activeBattleLock),
      },
    };
  }

  let effectiveUpdates = updates;
  let effectiveInventory: InventoryItem[] | undefined;
  let preservedGifts: InventoryItem[] | undefined;

  if (Array.isArray(updates.inventory)) {
    const merged = preserveConcurrentGmGifts({
      targetInventory: updates.inventory as InventoryItem[],
      liveInventory: currentData.inventory,
      initialGiftInstanceIds,
    });
    effectiveInventory = merged.inventory;
    preservedGifts = merged.preservedGifts;
    if (merged.preservedGifts.length > 0) {
      effectiveUpdates = {
        ...updates,
        inventory: merged.inventory,
      };
    }
  }

  const marker: LastResolvedBattleMarker = {
    battleId,
    runId: normalizedRunId,
    outcome,
    resolvedAt: serverTimestamp(),
  };

  return {
    ok: true,
    data: {
      ...effectiveUpdates,
      activeBattleLock: buildDeleteField(),
      lastResolvedBattle: marker,
    },
    result: {
      status: 'committed',
      battleId,
      outcome,
      ...(effectiveInventory !== undefined ? { effectiveInventory } : {}),
      ...(preservedGifts !== undefined ? { preservedGifts } : {}),
    },
  };
}
