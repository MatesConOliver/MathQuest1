import type {
  AccessCodeDestinationType,
  AccessGrant,
  RedeemAccessCodeResponse,
} from '@/types/game';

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
 * Returns the student-facing English message for a redemption response or network failure.
 */
export function getAccessCodeStudentMessage(
  result: RedeemAccessCodeResponse | { status: 'network-error' }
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
