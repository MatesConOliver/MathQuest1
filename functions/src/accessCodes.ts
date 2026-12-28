export type AccessCodeDestinationType = 'location' | 'subArea';

export const GM_EMAILS = ['oliveru1996@gmail.com'];

export const ACCESS_CODE_MIN_LENGTH = 4;
export const ACCESS_CODE_MAX_LENGTH = 40;
export const ACCESS_CODE_PATTERN = /^[A-Z0-9][A-Z0-9 _-]*[A-Z0-9]$/;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;

export function isAuthorizedGMEmail(email?: string | null): boolean {
  if (!email || typeof email !== 'string') return false;
  return GM_EMAILS.includes(email.trim().toLowerCase());
}

export function normalizeAccessCode(raw: string): string {
  return raw.trim().toUpperCase();
}

export type AccessCodeValidationResult =
  | { valid: true; displayCode: string; normalizedCode: string }
  | { valid: false; reason: 'empty' | 'control_chars' | 'too_short' | 'too_long' | 'invalid_format' };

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
  return { valid: true, displayCode: normalizedCode, normalizedCode };
}

/**
 * Minimal Firestore-like store abstraction so all server-side access-code
 * transactions can be exercised identically in unit/integration tests and
 * inside Firebase Admin Cloud Functions.
 */
export interface DocSnapLike {
  exists: boolean;
  id: string;
  data(): Record<string, unknown> | undefined;
}

export interface DocRefLike {
  id: string;
  path: string;
}

export interface TransactionLike {
  get(ref: DocRefLike): Promise<DocSnapLike>;
  set(ref: DocRefLike, data: Record<string, unknown>): void;
  update(ref: DocRefLike, data: Record<string, unknown>): void;
  delete(ref: DocRefLike): void;
}

export interface AccessCodeStoreAdapter {
  doc(path: string): DocRefLike;
  createDocRef(collectionPath: string): DocRefLike;
  getDoc(ref: DocRefLike): Promise<DocSnapLike>;
  listCollection(collectionPath: string): Promise<DocSnapLike[]>;
  deleteCollectionDocs(collectionPath: string): Promise<number>;
  runTransaction<T>(fn: (tx: TransactionLike) => Promise<T>): Promise<T>;
  serverTimestamp(): unknown;
  increment(value: number): unknown;
}

export interface CreateAccessCodeCoreParams {
  store: AccessCodeStoreAdapter;
  actorUid: string;
  rawCode: unknown;
  destinationType: unknown;
  locationId: unknown;
  subAreaId?: unknown;
  active?: unknown;
}

export type CreateAccessCodeCoreResult =
  | {
      ok: true;
      code: {
        id: string;
        code: string;
        normalizedCode: string;
        destinationType: AccessCodeDestinationType;
        locationId: string;
        subAreaId: string | null;
        active: boolean;
        redemptionCount: number;
        destinationName: string;
        locationName: string;
        missingDestination: boolean;
      };
    }
  | {
      ok: false;
      httpStatus: number;
      errorCode:
        | 'invalid_code'
        | 'invalid_destination_type'
        | 'missing_location'
        | 'missing_sub_area'
        | 'sub_area_mismatch'
        | 'duplicate_code';
      message: string;
    };

export async function createAccessCodeCore(
  params: CreateAccessCodeCoreParams
): Promise<CreateAccessCodeCoreResult> {
  const { store, actorUid } = params;
  const validated = validateAccessCodeInput(params.rawCode);
  if (!validated.valid) {
    return {
      ok: false,
      httpStatus: 400,
      errorCode: 'invalid_code',
      message: 'Please enter a valid access code (4-40 letters, numbers, hyphens, underscores, or spaces).',
    };
  }

  if (params.destinationType !== 'location' && params.destinationType !== 'subArea') {
    return {
      ok: false,
      httpStatus: 400,
      errorCode: 'invalid_destination_type',
      message: 'Destination type must be location or subArea.',
    };
  }
  const destinationType: AccessCodeDestinationType = params.destinationType;

  const locationId = typeof params.locationId === 'string' ? params.locationId.trim() : '';
  if (!locationId) {
    return {
      ok: false,
      httpStatus: 400,
      errorCode: 'missing_location',
      message: 'Please select a valid location.',
    };
  }

  const subAreaId =
    destinationType === 'subArea'
      ? typeof params.subAreaId === 'string'
        ? params.subAreaId.trim()
        : ''
      : null;

  if (destinationType === 'subArea' && !subAreaId) {
    return {
      ok: false,
      httpStatus: 400,
      errorCode: 'missing_sub_area',
      message: 'Please select a valid sub-area.',
    };
  }

  const active = params.active !== false;
  const codeRef = store.createDocRef('accessCodes');
  const keyRef = store.doc(`accessCodeKeys/${validated.normalizedCode}`);
  const locRef = store.doc(`locations/${locationId}`);
  const subRef =
    destinationType === 'subArea' && subAreaId
      ? store.doc(`subAreas/${subAreaId}`)
      : null;

  return store.runTransaction(async (tx) => {
    const existingKey = await tx.get(keyRef);
    if (existingKey.exists) {
      return {
        ok: false,
        httpStatus: 409,
        errorCode: 'duplicate_code',
        message: 'An access code with this value already exists.',
      } as const;
    }

    const locSnap = await tx.get(locRef);
    if (!locSnap.exists) {
      return {
        ok: false,
        httpStatus: 400,
        errorCode: 'missing_location',
        message: 'The selected location does not exist.',
      } as const;
    }
    const locData = locSnap.data() || {};
    const locationName =
      typeof locData.name === 'string' && locData.name.trim() ? locData.name.trim() : locationId;

    let destinationName = locationName;
    if (subRef && subAreaId) {
      const subSnap = await tx.get(subRef);
      if (!subSnap.exists) {
        return {
          ok: false,
          httpStatus: 400,
          errorCode: 'missing_sub_area',
          message: 'The selected sub-area does not exist.',
        } as const;
      }
      const subData = subSnap.data() || {};
      if (subData.locationId !== locationId) {
        return {
          ok: false,
          httpStatus: 400,
          errorCode: 'sub_area_mismatch',
          message: 'The selected sub-area does not belong to the chosen location.',
        } as const;
      }
      destinationName =
        typeof subData.name === 'string' && subData.name.trim() ? subData.name.trim() : subAreaId;
    }

    const now = store.serverTimestamp();
    tx.set(keyRef, {
      codeId: codeRef.id,
      createdAt: now,
    });
    tx.set(codeRef, {
      code: validated.displayCode,
      normalizedCode: validated.normalizedCode,
      destinationType,
      locationId,
      subAreaId,
      active,
      redemptionCount: 0,
      createdAt: now,
      updatedAt: now,
      createdByUid: actorUid,
    });

    return {
      ok: true,
      code: {
        id: codeRef.id,
        code: validated.displayCode,
        normalizedCode: validated.normalizedCode,
        destinationType,
        locationId,
        subAreaId,
        active,
        redemptionCount: 0,
        destinationName,
        locationName,
        missingDestination: false,
      },
    } as const;
  });
}

export async function setAccessCodeStatusCore(params: {
  store: AccessCodeStoreAdapter;
  codeId: unknown;
  active: unknown;
}): Promise<{ ok: true; active: boolean } | { ok: false; httpStatus: number; message: string }> {
  const codeId = typeof params.codeId === 'string' ? params.codeId.trim() : '';
  if (!codeId || typeof params.active !== 'boolean') {
    return { ok: false, httpStatus: 400, message: 'Invalid codeId or active status.' };
  }
  const codeRef = params.store.doc(`accessCodes/${codeId}`);
  const active = params.active;

  return params.store.runTransaction(async (tx) => {
    const snap = await tx.get(codeRef);
    if (!snap.exists) {
      return { ok: false, httpStatus: 404, message: 'Access code not found.' } as const;
    }
    tx.update(codeRef, {
      active,
      updatedAt: params.store.serverTimestamp(),
    });
    return { ok: true, active } as const;
  });
}

export async function deleteAccessCodeCore(params: {
  store: AccessCodeStoreAdapter;
  codeId: unknown;
}): Promise<{ ok: true } | { ok: false; httpStatus: number; message: string }> {
  const codeId = typeof params.codeId === 'string' ? params.codeId.trim() : '';
  if (!codeId) {
    return { ok: false, httpStatus: 400, message: 'Invalid codeId.' };
  }
  const codeRef = params.store.doc(`accessCodes/${codeId}`);

  return params.store.runTransaction(async (tx) => {
    const snap = await tx.get(codeRef);
    if (!snap.exists) {
      return { ok: false, httpStatus: 404, message: 'Access code not found.' } as const;
    }
    const normalizedCode = snap.data()?.normalizedCode;
    if (typeof normalizedCode === 'string' && normalizedCode.trim()) {
      const keyRef = params.store.doc(`accessCodeKeys/${normalizedCode}`);
      const keySnap = await tx.get(keyRef);
      if (keySnap.exists && keySnap.data()?.codeId === codeId) {
        tx.delete(keyRef);
      }
    }
    tx.delete(codeRef);
    return { ok: true } as const;
  });
}

export async function listAccessCodesCore(store: AccessCodeStoreAdapter) {
  const [codeDocs, locDocs, subDocs] = await Promise.all([
    store.listCollection('accessCodes'),
    store.listCollection('locations'),
    store.listCollection('subAreas'),
  ]);

  const locMap = new Map<string, Record<string, unknown>>();
  for (const d of locDocs) {
    locMap.set(d.id, d.data() || {});
  }
  const subMap = new Map<string, Record<string, unknown>>();
  for (const d of subDocs) {
    subMap.set(d.id, d.data() || {});
  }

  return codeDocs.map((d) => {
    const data = d.data() || {};
    const destinationType = data.destinationType === 'subArea' ? 'subArea' : 'location';
    const locationId = typeof data.locationId === 'string' ? data.locationId : '';
    const subAreaId = typeof data.subAreaId === 'string' ? data.subAreaId : null;
    const loc = locMap.get(locationId);
    const sub = subAreaId ? subMap.get(subAreaId) : undefined;
    const missingDestination =
      destinationType === 'subArea'
        ? !loc || !sub || sub.locationId !== locationId
        : !loc;

    const locationName =
      loc && typeof loc.name === 'string' && loc.name.trim()
        ? loc.name.trim()
        : locationId || 'Unknown location';

    const destinationName =
      destinationType === 'subArea'
        ? sub && typeof sub.name === 'string' && sub.name.trim()
          ? sub.name.trim()
          : subAreaId || 'Unknown sub-area'
        : locationName;

    return {
      id: d.id,
      code: typeof data.code === 'string' ? data.code : '',
      normalizedCode: typeof data.normalizedCode === 'string' ? data.normalizedCode : '',
      destinationType,
      locationId,
      subAreaId,
      active: data.active === true,
      redemptionCount:
        typeof data.redemptionCount === 'number' && Number.isFinite(data.redemptionCount)
          ? data.redemptionCount
          : 0,
      createdAt: data.createdAt ?? null,
      updatedAt: data.updatedAt ?? null,
      createdByUid: typeof data.createdByUid === 'string' ? data.createdByUid : undefined,
      locationName,
      destinationName,
      missingDestination,
    };
  });
}

export interface RedeemAccessCodeCoreResult {
  status:
    | 'redeemed'
    | 'already-redeemed'
    | 'invalid'
    | 'destination-unavailable'
    | 'missing-character';
  grant?: {
    codeId: string;
    destinationType: AccessCodeDestinationType;
    locationId: string;
    subAreaId: string | null;
    grantedAt?: unknown;
  };
  destinationType?: AccessCodeDestinationType;
  destinationName?: string;
  locationName?: string;
}

/**
 * Atomically redeems an explicit GM-created Access Code inside a single transaction:
 * - O(1) lookup via accessCodeKeys/{normalizedCode} -> accessCodes/{codeId}.
 * - Never reads encounters, stories, or full catalog collections.
 * - Never writes storyFlags, pendingProgressionFlags, XP, gold, skills, items, or wins.
 * - Fully idempotent under concurrent retries for the same character.
 */
export async function redeemAccessCodeCore(params: {
  store: AccessCodeStoreAdapter;
  uid: string;
  rawCode: unknown;
}): Promise<RedeemAccessCodeCoreResult> {
  const { store, uid } = params;
  const validated = validateAccessCodeInput(params.rawCode);
  if (!validated.valid) {
    return { status: 'invalid' };
  }

  const keyRef = store.doc(`accessCodeKeys/${validated.normalizedCode}`);
  const characterRef = store.doc(`characters/${uid}`);

  return store.runTransaction(async (tx) => {
    const keySnap = await tx.get(keyRef);
    if (!keySnap.exists) {
      return { status: 'invalid' } as const;
    }

    const codeId = keySnap.data()?.codeId;
    if (typeof codeId !== 'string' || !codeId.trim()) {
      return { status: 'invalid' } as const;
    }

    const codeRef = store.doc(`accessCodes/${codeId}`);
    const codeSnap = await tx.get(codeRef);
    if (!codeSnap.exists) {
      return { status: 'invalid' } as const;
    }

    const codeData = codeSnap.data() || {};
    const charSnap = await tx.get(characterRef);
    if (!charSnap.exists) {
      return { status: 'missing-character' } as const;
    }

    const grantRef = store.doc(`characters/${uid}/accessGrants/${codeId}`);
    const grantSnap = await tx.get(grantRef);

    const destinationType: AccessCodeDestinationType =
      codeData.destinationType === 'subArea' ? 'subArea' : 'location';
    const locationId = typeof codeData.locationId === 'string' ? codeData.locationId : '';
    const subAreaId =
      destinationType === 'subArea' && typeof codeData.subAreaId === 'string'
        ? codeData.subAreaId
        : null;

    // Idempotent recovery: if already redeemed by this character, return existing grant
    // even if the code was later deactivated, without incrementing redemptionCount.
    if (grantSnap.exists) {
      const existing = grantSnap.data() || {};
      const existingDestType: AccessCodeDestinationType =
        existing.destinationType === 'subArea' ? 'subArea' : 'location';
      const existingLocId = typeof existing.locationId === 'string' ? existing.locationId : locationId;
      const existingSubId =
        existingDestType === 'subArea' && typeof existing.subAreaId === 'string'
          ? existing.subAreaId
          : null;

      return {
        status: 'already-redeemed',
        grant: {
          codeId,
          destinationType: existingDestType,
          locationId: existingLocId,
          subAreaId: existingSubId,
          grantedAt: existing.grantedAt ?? null,
        },
        destinationType: existingDestType,
      } as const;
    }

    if (codeData.active !== true) {
      return { status: 'invalid' } as const;
    }

    if (!locationId || (destinationType === 'subArea' && !subAreaId)) {
      return { status: 'destination-unavailable' } as const;
    }

    const locSnap = await tx.get(store.doc(`locations/${locationId}`));
    if (!locSnap.exists) {
      return { status: 'destination-unavailable' } as const;
    }
    const locData = locSnap.data() || {};
    const locationName =
      typeof locData.name === 'string' && locData.name.trim() ? locData.name.trim() : locationId;

    let destinationName = locationName;
    if (destinationType === 'subArea' && subAreaId) {
      const subSnap = await tx.get(store.doc(`subAreas/${subAreaId}`));
      if (!subSnap.exists || subSnap.data()?.locationId !== locationId) {
        return { status: 'destination-unavailable' } as const;
      }
      const subData = subSnap.data() || {};
      destinationName =
        typeof subData.name === 'string' && subData.name.trim() ? subData.name.trim() : subAreaId;
    }

    const now = store.serverTimestamp();
    const grantRecord = {
      codeId,
      destinationType,
      locationId,
      subAreaId,
      grantedAt: now,
    };

    tx.set(grantRef, grantRecord);
    tx.update(codeRef, {
      redemptionCount: store.increment(1),
      updatedAt: now,
    });

    return {
      status: 'redeemed',
      grant: grantRecord,
      destinationType,
      destinationName,
      locationName,
    } as const;
  });
}

/**
 * Cleans up character subcollections (`accessGrants` and `unlockedSubAreas`)
 * so `newGame` and `deleteUserAccount` leave zero orphan records.
 */
export async function cleanupCharacterAccessSubcollections(
  store: AccessCodeStoreAdapter,
  uid: string
): Promise<{ deletedGrants: number; deletedUnlockedSubAreas: number }> {
  const [deletedGrants, deletedUnlockedSubAreas] = await Promise.all([
    store.deleteCollectionDocs(`characters/${uid}/accessGrants`),
    store.deleteCollectionDocs(`characters/${uid}/unlockedSubAreas`),
  ]);
  return { deletedGrants, deletedUnlockedSubAreas };
}
