import type {
  AccessCodeDestinationType,
  AccessGrant,
  Character,
  RedeemAccessCodeResponse,
  UnlockedSubArea,
} from '@/types/game';

export const ACCESS_CODE_TEMP_UNAVAILABLE_MAP_NOTICE =
  'Teacher access codes are temporarily unavailable. You can still explore your unlocked areas.';
export const ACCESS_CODE_SERVICE_UNAVAILABLE_STUDENT_MSG =
  'Teacher access codes are temporarily unavailable. Please try again later or contact your teacher.';
export const ACCESS_CODE_SERVICE_UNAVAILABLE_GM_MSG =
  'Access Code services are unavailable. Please verify that the Firebase backend has been deployed.';

/** Unambiguous alphabet omitting visually confusing characters (0, O, 1, I). */
export const ACCESS_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const ACCESS_CODE_MIN_LENGTH = 4;
export const ACCESS_CODE_MAX_LENGTH = 40;
/** Only letters, numbers, single spaces, underscores, and hyphens (safe as Firestore doc keys). */
export const ACCESS_CODE_PATTERN = /^[A-Z0-9][A-Z0-9 _-]*[A-Z0-9]$/;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;

export type AccessCodeValidationError =
  | 'empty'
  | 'control_chars'
  | 'too_short'
  | 'too_long'
  | 'invalid_format';

export type AccessCodeValidationResult =
  | { valid: true; displayCode: string; normalizedCode: string }
  | { valid: false; reason: AccessCodeValidationError };

/**
 * Single canonical normalizer used across client and server.
 * Only trims outer whitespace and uppercases characters so distinct codes
 * never silently collide into one another.
 */
export function normalizeAccessCode(raw: string): string {
  return raw.trim().toUpperCase();
}

/**
 * Validates a manual or submitted access code without ambiguous rewrites.
 */
export function validateAccessCodeInput(raw: unknown): AccessCodeValidationResult {
  if (typeof raw !== 'string') {
    return { valid: false, reason: 'empty' };
  }
  if (CONTROL_CHAR_PATTERN.test(raw)) {
    return { valid: false, reason: 'control_chars' };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { valid: false, reason: 'empty' };
  }
  if (trimmed.length < ACCESS_CODE_MIN_LENGTH) {
    return { valid: false, reason: 'too_short' };
  }
  if (trimmed.length > ACCESS_CODE_MAX_LENGTH) {
    return { valid: false, reason: 'too_long' };
  }
  const normalizedCode = normalizeAccessCode(trimmed);
  if (!ACCESS_CODE_PATTERN.test(normalizedCode)) {
    return { valid: false, reason: 'invalid_format' };
  }
  return {
    valid: true,
    displayCode: normalizedCode,
    normalizedCode,
  };
}

/**
 * Builds a short readable prefix (up to 3 alphanumeric characters) from a destination name.
 */
function buildCodePrefix(prefixSource?: string): string {
  const cleaned = (prefixSource || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  if (cleaned.length >= 3) return cleaned.slice(0, 3);
  if (cleaned.length > 0) return cleaned.padEnd(3, 'X');
  return 'ACC';
}

function getSecureRandomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  if (typeof globalThis !== 'undefined' && globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
    return bytes;
  }
  throw new Error('Secure random generator is unavailable in this environment.');
}

/**
 * Generates a readable, high-entropy access code (e.g. FIB-K7M4-Q2XP)
 * using WebCrypto exclusively (never Math.random).
 */
export function generateAccessCode(
  prefixSource?: string,
  randomBytesFn: (length: number) => Uint8Array = getSecureRandomBytes
): string {
  const prefix = buildCodePrefix(prefixSource);
  const bytes = randomBytesFn(8);
  const alphabetLen = ACCESS_CODE_ALPHABET.length;
  let partA = '';
  let partB = '';
  for (let i = 0; i < 4; i++) {
    partA += ACCESS_CODE_ALPHABET[bytes[i] % alphabetLen];
    partB += ACCESS_CODE_ALPHABET[bytes[i + 4] % alphabetLen];
  }
  return `${prefix}-${partA}-${partB}`;
}

/**
 * Returns true if the character holds a direct exceptional grant for the given location ID.
 * Strictly checks `destinationType === 'location'` so sub-area IDs can never collide.
 */
export function hasDirectLocationGrant(
  locationId: string,
  accessGrants?: AccessGrant[] | null
): boolean {
  if (!locationId || !Array.isArray(accessGrants) || accessGrants.length === 0) return false;
  return accessGrants.some(
    (g) => g.destinationType === 'location' && g.locationId === locationId
  );
}

/**
 * Returns true if the character holds a direct exceptional grant for a sub-area
 * that belongs to `locationId` (grants traversal into the parent region only).
 */
export function hasParentAccessViaSubAreaGrant(
  locationId: string,
  accessGrants?: AccessGrant[] | null
): boolean {
  if (!locationId || !Array.isArray(accessGrants) || accessGrants.length === 0) return false;
  return accessGrants.some(
    (g) =>
      g.destinationType === 'subArea' &&
      g.locationId === locationId &&
      typeof g.subAreaId === 'string' &&
      g.subAreaId.length > 0
  );
}

/**
 * Returns true if the character holds an exceptional grant for the exact sub-area
 * AND matching parent location ID.
 */
export function hasSubAreaGrant(
  subAreaId: string,
  locationId: string,
  accessGrants?: AccessGrant[] | null
): boolean {
  if (!subAreaId || !locationId || !Array.isArray(accessGrants) || accessGrants.length === 0) {
    return false;
  }
  return accessGrants.some(
    (g) =>
      g.destinationType === 'subArea' &&
      g.subAreaId === subAreaId &&
      g.locationId === locationId
  );
}

/**
 * Parses a raw Firestore accessGrants document snapshot safely.
 */
export function parseAccessGrantDoc(
  docId: string,
  data: Record<string, unknown> | undefined | null
): AccessGrant | null {
  if (
    !data ||
    (data.destinationType !== 'location' && data.destinationType !== 'subArea') ||
    typeof data.locationId !== 'string' ||
    !data.locationId.trim()
  ) {
    return null;
  }
  return {
    codeId: typeof data.codeId === 'string' && data.codeId.trim() ? data.codeId : docId,
    destinationType: data.destinationType,
    locationId: data.locationId,
    subAreaId:
      data.destinationType === 'subArea' && typeof data.subAreaId === 'string' && data.subAreaId.trim()
        ? data.subAreaId
        : null,
    grantedAt: data.grantedAt,
    runId: typeof data.runId === 'string' && data.runId.trim() ? data.runId.trim() : null,
  };
}

/**
 * Returns only grants belonging to the character's current server-managed runId.
 * Legacy characters without runId keep full backwards compatibility.
 */
export function filterAccessGrantsForRun(
  grants: AccessGrant[] | null | undefined,
  character?: Pick<Character, 'runId'> | null
): AccessGrant[] {
  if (!Array.isArray(grants) || grants.length === 0) return [];
  const activeRunId =
    typeof character?.runId === 'string' && character.runId.trim() ? character.runId.trim() : null;
  if (!activeRunId) return grants;
  return grants.filter((g) => g.runId === activeRunId);
}

/**
 * Returns only item-based unlockedSubAreas belonging to the character's current runId.
 * Legacy characters without runId keep full backwards compatibility.
 */
export function filterUnlockedSubAreasForRun(
  unlockedSubAreas: { [key: string]: UnlockedSubArea } | null | undefined,
  character?: Pick<Character, 'runId'> | null
): { [key: string]: UnlockedSubArea } | undefined {
  if (!unlockedSubAreas) return undefined;
  const activeRunId =
    typeof character?.runId === 'string' && character.runId.trim() ? character.runId.trim() : null;
  if (!activeRunId) return unlockedSubAreas;
  const filtered: { [key: string]: UnlockedSubArea } = {};
  for (const [key, entry] of Object.entries(unlockedSubAreas)) {
    if (entry && entry.runId === activeRunId) {
      filtered[key] = entry;
    }
  }
  return filtered;
}

/**
 * Detects whether a Cloud Function call failed because the endpoint is not yet deployed
 * or temporarily unreachable (404, 501, 503, network/CORS fetch failure).
 */
export function isAccessCodeServiceUnavailableError(error: unknown): boolean {
  if (!error) return false;
  const code = typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code : '';
  if (
    code === 'permission-denied' ||
    code === 'unimplemented' ||
    code === 'unavailable' ||
    code === 'not-found'
  ) {
    return true;
  }
  const msg = error instanceof Error ? error.message : String(error);
  const lower = msg.toLowerCase();
  return (
    lower.includes('status 404') ||
    lower.includes('status 501') ||
    lower.includes('status 502') ||
    lower.includes('status 503') ||
    lower.includes('failed to fetch') ||
    lower.includes('networkerror') ||
    lower.includes('load failed') ||
    lower.includes('cors') ||
    lower.includes('permission-denied') ||
    lower.includes('missing or insufficient permissions')
  );
}

/**
 * Loads optional accessGrants without ever failing ordinary game loading when
 * accessGrants rules are not yet deployed or temporarily unreachable.
 */
export async function loadOptionalAccessGrants(
  loader: () => Promise<AccessGrant[]>,
  character?: Pick<Character, 'runId'> | null
): Promise<{ grants: AccessGrant[]; unavailable: boolean }> {
  try {
    const rawGrants = await loader();
    return {
      grants: filterAccessGrantsForRun(rawGrants, character),
      unavailable: false,
    };
  } catch {
    return {
      grants: [],
      unavailable: true,
    };
  }
}

/**
 * Returns the student-facing English message for a redemption response or network failure.
 */
export function getAccessCodeStudentMessage(
  result: RedeemAccessCodeResponse | { status: 'network-error' | 'service-unavailable' }
): { message: string; isSuccess: boolean } {
  switch (result.status) {
    case 'redeemed': {
      const dest = result.destinationName || 'this destination';
      if (result.destinationType === 'subArea') {
        return {
          message: `Access granted! You can now visit ${dest}.`,
          isSuccess: true,
        };
      }
      return {
        message: `Access granted! You can now explore ${dest}.`,
        isSuccess: true,
      };
    }
    case 'already-redeemed':
      return {
        message: 'You have already used this code. Your access is still available.',
        isSuccess: true,
      };
    case 'destination-unavailable':
      return {
        message: 'This destination is currently unavailable. Please contact your teacher.',
        isSuccess: false,
      };
    case 'service-unavailable':
      return {
        message: ACCESS_CODE_SERVICE_UNAVAILABLE_STUDENT_MSG,
        isSuccess: false,
      };
    case 'stale-run':
      return {
        message: 'Your character was just reset. Please enter the code again.',
        isSuccess: false,
      };
    case 'network-error':
    case 'missing-character':
      return {
        message: "We couldn't check your code. Please check your connection and try again.",
        isSuccess: false,
      };
    case 'invalid':
    default:
      return {
        message: 'This code is invalid or no longer active. Please check it with your teacher.',
        isSuccess: false,
      };
  }
}

/**
 * Returns a student-friendly error message for the GM creation form validation.
 */
export function getAccessCodeValidationMessage(reason: AccessCodeValidationError): string {
  switch (reason) {
    case 'empty':
      return 'Please enter an access code or generate one.';
    case 'control_chars':
      return 'Access codes cannot contain control characters.';
    case 'too_short':
      return `Access code must be at least ${ACCESS_CODE_MIN_LENGTH} characters long.`;
    case 'too_long':
      return `Access code must be at most ${ACCESS_CODE_MAX_LENGTH} characters long.`;
    case 'invalid_format':
      return 'Use letters, numbers, hyphens, underscores, or spaces (must start and end with a letter or number).';
  }
}

/**
 * Builds the dynamic preview sentence explaining the effect of an access code in the GM panel.
 */
export function describeAccessCodeEffect(params: {
  destinationType: AccessCodeDestinationType;
  locationName: string;
  subAreaName?: string;
}): string {
  if (params.destinationType === 'subArea') {
    const subName = params.subAreaName || 'the selected sub-area';
    return `Grants direct access to ${subName} and its parent region. Other restricted areas remain locked.`;
  }
  const locName = params.locationName || 'the selected region';
  return `Grants access to ${locName} without completing previous regions or meeting its skill requirements. Progress inside the region remains unchanged.`;
}

/**
 * Merges a newly confirmed AccessGrant into local state without duplicates.
 */
export function mergeAccessGrant(prev: AccessGrant[], incoming?: AccessGrant): AccessGrant[] {
  if (!incoming || !incoming.codeId) return prev;
  if (prev.some((g) => g.codeId === incoming.codeId)) return prev;
  return [...prev, incoming];
}

/**
 * Formats an AccessCode timestamp (Firestore Timestamp, serialized object, number, or Date) safely.
 */
export function formatAccessCodeDate(raw: unknown): string {
  if (!raw) return '—';
  let ms: number | null = null;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    ms = raw;
  } else if (typeof raw === 'string') {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) ms = parsed;
  } else if (raw instanceof Date) {
    ms = raw.getTime();
  } else if (typeof raw === 'object') {
    const obj = raw as { toMillis?: () => number; seconds?: number; _seconds?: number };
    if (typeof obj.toMillis === 'function') {
      ms = obj.toMillis();
    } else if (typeof obj.seconds === 'number') {
      ms = obj.seconds * 1000;
    } else if (typeof obj._seconds === 'number') {
      ms = obj._seconds * 1000;
    }
  }
  if (ms === null || !Number.isFinite(ms)) return '—';
  return new Date(ms).toLocaleDateString('en-GB', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}
