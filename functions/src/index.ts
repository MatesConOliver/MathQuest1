import { https } from "firebase-functions";
import { initializeApp } from "firebase-admin/app";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { getAuth } from "firebase-admin/auth";
import * as cors from "cors";
import { Response } from "express";
import { randomUUID } from "crypto";
import {
  AccessCodeStoreAdapter,
  cleanupStaleRunSubcollections,
  createAccessCodeCore,
  createInitialCharacterIfMissingCore,
  deleteAccessCodeCore,
  deleteUserAccountCore,
  DocRefLike,
  DocSnapLike,
  isAuthorizedGMEmail,
  listAccessCodesCore,
  listAccessCodesWithCatalogCore,
  redeemAccessCodeCore,
  resetCharacterRunCore,
  setAccessCodeStatusCore,
  updateCharacterNameCore,
} from "./accessCodes";
import { selectStoriesForTrigger, selectStoryForTrigger } from "./storySelection";

// Initialize Firebase Admin SDK
initializeApp();
const db = getFirestore();
const adminAuth = getAuth();

async function deleteCollectionInBatches(collectionPath: string): Promise<number> {
  const colRef = db.collection(collectionPath);
  let deleted = 0;
  // Batch deletes in chunks of 400 (Firestore batch limit is 500).
  while (true) {
    const snap = await colRef.limit(400).get();
    if (snap.empty) break;
    const batch = db.batch();
    snap.docs.forEach((doc) => batch.delete(doc.ref));
    await batch.commit();
    deleted += snap.size;
    if (snap.size < 400) break;
  }
  return deleted;
}

async function deleteMatchingDocsInBatches(
  collectionPath: string,
  predicate: (docSnap: DocSnapLike) => boolean
): Promise<number> {
  const snap = await db.collection(collectionPath).get();
  if (snap.empty) return 0;
  const targets = snap.docs.filter((d) => predicate(d));
  let deleted = 0;
  for (let i = 0; i < targets.length; i += 400) {
    const batch = db.batch();
    const chunk = targets.slice(i, i + 400);
    chunk.forEach((doc) => batch.delete(doc.ref));
    await batch.commit();
    deleted += chunk.length;
  }
  return deleted;
}

async function deleteMatchingDocsSafelyInBatches(
  collectionPath: string,
  predicate: (docSnap: DocSnapLike) => boolean
): Promise<number> {
  const snap = await db.collection(collectionPath).get();
  if (snap.empty) return 0;
  const targets = snap.docs.filter((d) => predicate(d));
  let deleted = 0;

  for (let i = 0; i < targets.length; i += 400) {
    const chunk = targets.slice(i, i + 400);
    const batch = db.batch();
    chunk.forEach((docSnap) => {
      batch.delete(docSnap.ref, { lastUpdateTime: docSnap.updateTime });
    });
    try {
      await batch.commit();
      deleted += chunk.length;
    } catch {
      // A document in this chunk may have been replaced concurrently (precondition mismatch).
      // Re-verify each candidate individually inside a transaction so newer-run docs survive.
      for (const docSnap of chunk) {
        const didDelete = await db.runTransaction(async (tx) => {
          const fresh = await tx.get(docSnap.ref);
          if (!fresh.exists || !predicate(fresh)) return false;
          tx.delete(docSnap.ref);
          return true;
        });
        if (didDelete) deleted += 1;
      }
    }
  }

  return deleted;
}

function extractCreatedAtMs(value: unknown): number | null {
  if (!value) return null;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof (value as { toMillis?: unknown }).toMillis === "function") {
    const ms = (value as { toMillis: () => number }).toMillis();
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

async function deleteSubmissionsByOwner(
  uid: string,
  options?: { createdBeforeMs?: number }
): Promise<number> {
  const colRef = db.collection("submissions");
  const createdBeforeMs = options?.createdBeforeMs;

  if (typeof createdBeforeMs === "number") {
    const snap = await colRef.where("ownerUid", "==", uid).get();
    if (snap.empty) return 0;
    const targets = snap.docs.filter((d) => {
      const ms = extractCreatedAtMs(d.data()?.createdAt);
      // Preserve reports created at/after reset start or without a verifiable timestamp.
      return ms !== null && ms < createdBeforeMs;
    });
    let deleted = 0;
    for (let i = 0; i < targets.length; i += 400) {
      const chunk = targets.slice(i, i + 400);
      const batch = db.batch();
      chunk.forEach((docSnap) => {
        batch.delete(docSnap.ref, { lastUpdateTime: docSnap.updateTime });
      });
      await batch.commit();
      deleted += chunk.length;
    }
    return deleted;
  }

  let deleted = 0;
  while (true) {
    const snap = await colRef.where("ownerUid", "==", uid).limit(400).get();
    if (snap.empty) break;
    const batch = db.batch();
    snap.docs.forEach((doc) => batch.delete(doc.ref));
    await batch.commit();
    deleted += snap.size;
    if (snap.size < 400) break;
  }
  return deleted;
}

const firestoreAccessCodeStore: AccessCodeStoreAdapter = {
  doc: (path: string) => db.doc(path),
  createDocRef: (collectionPath: string) => db.collection(collectionPath).doc(),
  getDoc: (ref: DocRefLike) => db.doc(ref.path).get(),
  listCollection: async (collectionPath: string) => {
    const snap = await db.collection(collectionPath).get();
    return snap.docs;
  },
  deleteCollectionDocs: deleteCollectionInBatches,
  deleteMatchingDocs: deleteMatchingDocsInBatches,
  deleteMatchingDocsSafely: deleteMatchingDocsSafelyInBatches,
  deleteDoc: async (ref: DocRefLike) => {
    await db.doc(ref.path).delete();
  },
  runTransaction: (fn) =>
    db.runTransaction(async (tx) =>
      fn({
        get: (ref) => tx.get(db.doc(ref.path)),
        set: (ref, data) => tx.set(db.doc(ref.path), data),
        update: (ref, data) => tx.update(db.doc(ref.path), data),
        delete: (ref) => tx.delete(db.doc(ref.path)),
      })
    ),
  serverTimestamp: () => FieldValue.serverTimestamp(),
  increment: (value: number) => FieldValue.increment(value),
};

// CORS handler
const allowedOrigins = [
  'https://dungeonsandpapers.vercel.app',
  'http://localhost:3000',
  'https://mathquest1.web.app',
  'https://mathquest1.firebaseapp.com',
  'https://math-quest1-8pmprtdfs-mates-con-olivers-projects.vercel.app',
  'https://9000-firebase-mathquest1-1768313495270.cluster-fbfjltn375c6wqxlhoehbz44sk.cloudworkstations.dev',
];
const isWorkspacePreviewOrigin = (origin: string) =>
  /^https:\/\/(?:[a-z0-9-]+\.)*(?:app\.github\.dev|cloudworkstations\.dev)$/i.test(origin);

const corsHandler = cors({
  origin: (origin, callback) => {
    if (!origin || allowedOrigins.includes(origin) || isWorkspacePreviewOrigin(origin)) {
      callback(null, true);
    } else {
      callback(new Error("Not allowed by CORS"));
    }
  },
});

// Helper to create a new character object
const createNewCharacter = (name: string, uid: string, runId?: string) => {
  return {
    ownerUid: uid,
    name: name,
    className: "Apprentice",
    level: 1,
    xp: 0,
    gold: 0,
    maxHp: 15,
    hp: 15,
    stats: { a: 0, b: 0, c: 0, d: 0 },
    skills: {
      algebra: 0,
      functions: 0,
      geometry: 0,
      probabilityAndStatistics: 0,
      calculus: 0,
    },
    unspentPoints: 0,
    inventory: [],
    equipment: { mainHand: null, offHand: null, armor: null, head: null },
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
    completedStoryEvents: [],
    storyFlags: [],
    pendingProgressionFlags: [],
    unlockedContinents: ["bSL1XkrzgqQxqtCLNumD"],
    encounterWins: {},
    ...(runId ? { runId } : {}),
    imageUrl: "https://firebasestorage.googleapis.com/v0/b/pokematicos.firebasestorage.app/o/The_Primordial_Equation_Owl_Sprites%2Fowl%20back.png?alt=media&token=bae93c5e-92ed-4958-9274-fb67a3f5f8c9"
  };
};

// Authentication middleware
const authenticate = async (req: https.Request, res: Response, next: Function) => {
  if (!req.headers.authorization || !req.headers.authorization.startsWith('Bearer ')) {
    res.status(403).send('Unauthorized');
    return;
  }
  const idToken = req.headers.authorization.split('Bearer ')[1];
  try {
    const decodedIdToken = await adminAuth.verifyIdToken(idToken);
    (req as any).user = decodedIdToken;
    next();
  } catch (error) {
    console.error("Error while verifying ID token:", error);
    res.status(403).send('Unauthorized');
  }
};

const requireGM = (req: https.Request, res: Response, next: Function) => {
  authenticate(req, res, () => {
    const email = (req as any).user?.email as string | undefined;
    if (!isAuthorizedGMEmail(email)) {
      res.status(403).send({ error: 'Forbidden' });
      return;
    }
    next();
  });
};

// Gets a story for a given trigger, if available
export const getStoryForTrigger = https.onRequest((req, res) => {
  corsHandler(req, res, () => {
    if (req.method === 'OPTIONS') {
      res.status(204).send('');
      return;
    }
    authenticate(req, res, async () => {
      const uid = (req as any).user.uid;
      const { trigger, triggerCondition, triggerConditions, excludeStoryIds, includeAllMatches } = req.body || {};

      if (!trigger || typeof trigger !== 'string') {
        res.status(400).send({ error: "Trigger not specified." });
        return;
      }

      try {
        const charDocRef = db.collection("characters").doc(uid);
        const charSnap = await charDocRef.get();

        if (!charSnap.exists) {
          res.status(404).send({ error: "Character not found." });
          return;
        }

        const character = charSnap.data();
        const completedStories = Array.isArray(character?.completedStoryEvents)
          ? character.completedStoryEvents
          : [];

        // Single-field filter avoids requiring a new composite index while supporting
        // both oneTime: true (or legacy missing oneTime) and repeatable oneTime: false docs.
        const storiesSnap = await db.collection("stories")
          .where("triggerType", "==", trigger)
          .get();

        if (storiesSnap.empty) {
          res.status(200).json(includeAllMatches === true ? { stories: [] } : null);
          return;
        }

        const candidates = storiesSnap.docs.map((storyDoc) => ({
          id: storyDoc.id,
          data: (storyDoc.data() || {}) as Record<string, unknown>,
        }));

        if (includeAllMatches === true) {
          const matches = selectStoriesForTrigger({
            docs: candidates,
            trigger,
            triggerCondition,
            triggerConditions,
            completedStoryEvents: completedStories,
            excludeStoryIds,
          });
          res.status(200).json({
            stories: matches.map((m) => ({ id: m.id, ...m.data })),
          });
          return;
        }

        const storyToDo = selectStoryForTrigger({
          docs: candidates,
          trigger,
          triggerCondition,
          triggerConditions,
          completedStoryEvents: completedStories,
          excludeStoryIds,
        });

        res.status(200).json(storyToDo ? { id: storyToDo.id, ...storyToDo.data } : null);
      } catch (error) {
        console.error(`Error in getStoryForTrigger for trigger ${trigger}:`, error);
        res.status(500).send({ error: "An error occurred while fetching the story." });
      }
    });
  });
});

/**
 * Redeems an explicit GM-issued Access Code (never story flags, names, or IDs).
 * Returns an AccessGrant stored in characters/{uid}/accessGrants/{codeId}.
 */
export const redeemAccessCode = https.onRequest((req, res) => {
  corsHandler(req, res, () => {
    if (req.method === 'OPTIONS') {
      res.status(204).send('');
      return;
    }
    if (req.method !== 'POST') {
      res.status(405).send({ error: 'Method not allowed.' });
      return;
    }

    authenticate(req, res, async () => {
      const uid = (req as any).user.uid as string;
      try {
        const result = await redeemAccessCodeCore({
          store: firestoreAccessCodeStore,
          uid,
          rawCode: req.body?.code,
          ...(req.body && Object.prototype.hasOwnProperty.call(req.body, 'expectedRunId')
            ? { expectedRunId: req.body.expectedRunId }
            : {}),
        });
        if (result.status === 'missing-character') {
          res.status(404).send({ error: 'Character not found.' });
          return;
        }
        res.status(200).send(result);
      } catch (error) {
        console.error('Error redeeming access code.');
        res.status(500).send({ error: 'Could not redeem code.' });
      }
    });
  });
});

/**
 * Legacy endpoint adapted strictly to the new GM Access Codes system.
 * It NEVER scans encounters or grants storyFlags/pendingProgressionFlags anymore.
 */
export const redeemEncounterCode = https.onRequest((req, res) => {
  corsHandler(req, res, () => {
    if (req.method === 'OPTIONS') {
      res.status(204).send('');
      return;
    }
    if (req.method !== 'POST') {
      res.status(405).send({ error: 'Method not allowed.' });
      return;
    }

    authenticate(req, res, async () => {
      const uid = (req as any).user.uid as string;
      try {
        const result = await redeemAccessCodeCore({
          store: firestoreAccessCodeStore,
          uid,
          rawCode: req.body?.code,
          ...(req.body && Object.prototype.hasOwnProperty.call(req.body, 'expectedRunId')
            ? { expectedRunId: req.body.expectedRunId }
            : {}),
        });
        if (result.status === 'missing-character') {
          res.status(404).send({ error: 'Character not found.' });
          return;
        }
        res.status(200).send(result);
      } catch (error) {
        console.error('Error in legacy redeemEncounterCode handler.');
        res.status(500).send({ error: 'Could not redeem code.' });
      }
    });
  });
});

export const createAccessCode = https.onRequest((req, res) => {
  corsHandler(req, res, () => {
    if (req.method === 'OPTIONS') {
      res.status(204).send('');
      return;
    }
    if (req.method !== 'POST') {
      res.status(405).send({ error: 'Method not allowed.' });
      return;
    }

    requireGM(req, res, async () => {
      const actorUid = (req as any).user.uid as string;
      try {
        const result = await createAccessCodeCore({
          store: firestoreAccessCodeStore,
          actorUid,
          rawCode: req.body?.code,
          destinationType: req.body?.destinationType,
          locationId: req.body?.locationId,
          subAreaId: req.body?.subAreaId,
          active: req.body?.active,
        });
        if (!result.ok) {
          res.status(result.httpStatus).send({
            error: result.message,
            errorCode: result.errorCode,
          });
          return;
        }
        res.status(201).send(result.code);
      } catch (error) {
        console.error('Error creating access code.');
        res.status(500).send({ error: 'Could not create access code.' });
      }
    });
  });
});

export const listAccessCodes = https.onRequest((req, res) => {
  corsHandler(req, res, () => {
    if (req.method === 'OPTIONS') {
      res.status(204).send('');
      return;
    }
    if (req.method !== 'POST') {
      res.status(405).send({ error: 'Method not allowed.' });
      return;
    }

    requireGM(req, res, async () => {
      try {
        if (req.body?.includeCatalog === true) {
          const catalogPayload = await listAccessCodesWithCatalogCore(firestoreAccessCodeStore);
          res.status(200).send(catalogPayload);
          return;
        }
        const codes = await listAccessCodesCore(firestoreAccessCodeStore);
        res.status(200).send({ codes });
      } catch (error) {
        console.error('Error listing access codes.');
        res.status(500).send({ error: 'Could not load access codes.' });
      }
    });
  });
});

export const setAccessCodeStatus = https.onRequest((req, res) => {
  corsHandler(req, res, () => {
    if (req.method === 'OPTIONS') {
      res.status(204).send('');
      return;
    }
    if (req.method !== 'POST') {
      res.status(405).send({ error: 'Method not allowed.' });
      return;
    }

    requireGM(req, res, async () => {
      try {
        const result = await setAccessCodeStatusCore({
          store: firestoreAccessCodeStore,
          codeId: req.body?.codeId,
          active: req.body?.active,
        });
        if (!result.ok) {
          res.status(result.httpStatus).send({ error: result.message });
          return;
        }
        res.status(200).send(result);
      } catch (error) {
        console.error('Error updating access code status.');
        res.status(500).send({ error: 'Could not update access code.' });
      }
    });
  });
});

export const deleteAccessCode = https.onRequest((req, res) => {
  corsHandler(req, res, () => {
    if (req.method === 'OPTIONS') {
      res.status(204).send('');
      return;
    }
    if (req.method !== 'POST') {
      res.status(405).send({ error: 'Method not allowed.' });
      return;
    }

    requireGM(req, res, async () => {
      try {
        const result = await deleteAccessCodeCore({
          store: firestoreAccessCodeStore,
          codeId: req.body?.codeId,
        });
        if (!result.ok) {
          res.status(result.httpStatus).send({ error: result.message });
          return;
        }
        res.status(200).send({ success: true });
      } catch (error) {
        console.error('Error deleting access code.');
        res.status(500).send({ error: 'Could not delete access code.' });
      }
    });
  });
});


// Deletes user account and data
export const deleteUserAccount = https.onRequest((req, res) => {
  corsHandler(req, res, () => {
    if (req.method === 'OPTIONS') {
      res.status(204).send('');
      return;
    }
    if (req.method !== 'POST') {
      res.set('Allow', 'POST, OPTIONS');
      res.status(405).send({ error: 'Method not allowed.' });
      return;
    }
    authenticate(req, res, async () => {
      const uid = (req as any).user.uid;
      try {
        await deleteUserAccountCore({
          store: firestoreAccessCodeStore,
          uid,
          deleteAuthUser: async (targetUid) => {
            await adminAuth.deleteUser(targetUid);
          },
          deleteUserSubmissions: deleteSubmissionsByOwner,
        });
        res.status(200).send({ success: true });
      } catch (error) {
        console.error("Error deleting user account:", error);
        res.status(500).send({ error: "An error occurred." });
      }
    });
  });
});

// Starts a new game
export const newGame = https.onRequest((req, res) => {
  corsHandler(req, res, () => {
    if (req.method === 'OPTIONS') {
      res.status(204).send('');
      return;
    }
    if (req.method !== 'POST') {
      res.set('Allow', 'POST, OPTIONS');
      res.status(405).send({ error: 'Method not allowed.' });
      return;
    }
    authenticate(req, res, async () => {
      const uid = (req as any).user.uid;
      const onlyIfMissing = req.body?.onlyIfMissing === true;
      try {
        const newRunId = randomUUID();

        if (onlyIfMissing) {
          // Idempotent initial provisioning: never overwrites or resets an existing character.
          await createInitialCharacterIfMissingCore({
            store: firestoreAccessCodeStore,
            uid,
            newRunId,
            buildNewCharacter: (runId) => createNewCharacter("Nameless", uid, runId),
          });
          const liveCharDoc = await db.collection("characters").doc(uid).get();
          res.status(200).send(liveCharDoc.data() || null);
          return;
        }

        // Capture timestamp before commit so cleanup never deletes submissions filed in a newer run.
        const resetStartedAtMs = Date.now();

        // Atomically replace character with a new server-managed runId before deleting any subcollection docs.
        const resetResult = await resetCharacterRunCore({
          store: firestoreAccessCodeStore,
          uid,
          newRunId,
          buildNewCharacter: (runId) => createNewCharacter("Nameless", uid, runId),
        });

        // Best-effort post-commit cleanup strictly scoped to the replaced runId.
        try {
          await Promise.all([
            cleanupStaleRunSubcollections(firestoreAccessCodeStore, uid, {
              previousRunId: resetResult.previousRunId,
              targetRunId: resetResult.runId,
            }),
            deleteSubmissionsByOwner(uid, { createdBeforeMs: resetStartedAtMs }),
          ]);
        } catch (cleanupErr) {
          console.error("Post-reset cleanup deferred:", cleanupErr);
        }

        const newCharDoc = await db.collection("characters").doc(uid).get();
        const finalCharacter = newCharDoc.data();

        res.status(200).send(finalCharacter);
      } catch (error) {
        console.error("Error starting new game:", error);
        res.status(500).send({ error: "An error occurred." });
      }
    });
  });
});

// Updates a character's name atomically scoped to the originating runId
export const updateCharacterName = https.onRequest((req, res) => {
  corsHandler(req, res, () => {
    if (req.method === 'OPTIONS') {
      res.status(204).send('');
      return;
    }
    authenticate(req, res, async () => {
      const uid = (req as any).user.uid as string;
      const body = req.body && typeof req.body === 'object' ? req.body : {};

      try {
        const result = await updateCharacterNameCore({
          store: firestoreAccessCodeStore,
          uid,
          name: body.name,
          ...(Object.prototype.hasOwnProperty.call(body, 'expectedRunId')
            ? { expectedRunId: body.expectedRunId }
            : {}),
        });

        if (result.status === 'invalid-name') {
          res.status(400).send({ error: "Invalid name provided.", status: result.status });
          return;
        }
        if (result.status === 'missing-character') {
          res.status(404).send({ error: "Character not found.", status: result.status });
          return;
        }
        if (result.status === 'stale-run') {
          res.status(409).send({ error: "Your adventure has changed.", status: result.status });
          return;
        }

        res.status(200).send({ success: true, status: result.status });
      } catch (error) {
        console.error("Error updating character name:", error);
        res.status(500).send({ error: "An error occurred." });
      }
    });
  });
});


// Public access functions
export const getEncounter = https.onRequest((req, res) => {
    corsHandler(req, res, async () => {
        if (req.method === 'OPTIONS') {
          res.status(204).send('');
          return;
        }
        // Public implementation...
        res.status(501).send({ error: "Not implemented" });
    });
});

export const getStory = https.onRequest((req, res) => {
    corsHandler(req, res, async () => {
        if (req.method === 'OPTIONS') {
          res.status(204).send('');
          return;
        }
        // Public implementation...
        res.status(501).send({ error: "Not implemented" });
    });
});
