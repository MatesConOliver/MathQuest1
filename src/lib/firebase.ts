// Import the functions you need from the SDKs you need
import { initializeApp, getApps, getApp } from "firebase/app";
import { getAuth, getIdToken } from "firebase/auth";
import {
  getFirestore,
  collection,
  getDocs,
  doc,
  getDoc as getDocFirestore,
  getDocFromServer,
  updateDoc as updateDocFirestore,
  runTransaction as runTransactionFirestore,
  DocumentData,
} from "firebase/firestore";
import { getStorage } from "firebase/storage";
import {
  TimeoutError,
  updateCharacterIfRunMatchesCore,
} from "./characterRun";

// Your web app's Firebase configuration
const firebaseConfig = {
  apiKey: process.env.NEXT_PUBLIC_FIREBASE_API_KEY || "AIzaSyDemoKeyPlaceholderForBuild",
  authDomain: process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN || "mathquest1-b6223.firebaseapp.com",
  projectId: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || "mathquest1-b6223",
  storageBucket: process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET || "mathquest1-b6223.appspot.com",
  messagingSenderId: process.env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID || "1234567890",
  appId: process.env.NEXT_PUBLIC_FIREBASE_APP_ID || "1:1234567890:web:abcdef"
};

// Initialize Firebase safely
const app = getApps().length ? getApp() : initializeApp(firebaseConfig);

export const auth = getAuth(app);
export const db = getFirestore(app);
export const storage = getStorage(app);

// API and Function calling
const getFirebaseRegion = () => 'us-central1';
const getProjectId = () => 'mathquest1-b6223'; // Make sure this matches your project ID

export interface CallApiOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  rejectEmptyResponse?: boolean;
}

/**
 * A helper function to call HTTP onRequest Cloud Functions.
 * It automatically handles authentication by sending the user's ID token.
 * @param functionName The name of the Cloud Function to call.
 * @param data Optional data to send in the request body.
 * @param options Optional abort signal and request timeout for read/query endpoints.
 * @returns The JSON response from the function.
 */
export const callApi = async <T>(
  functionName: string,
  data?: object,
  options?: CallApiOptions
): Promise<T> => {
  const user = auth.currentUser;
  if (!user) {
    throw new Error("Authentication required to call API.");
  }

  const url = `https://${getFirebaseRegion()}-${getProjectId()}.cloudfunctions.net/${functionName}`;

  const controller = new AbortController();
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;

  const onExternalAbort = () => {
    controller.abort(options?.signal?.reason);
  };

  if (options?.signal) {
    if (options.signal.aborted) {
      controller.abort(options.signal.reason);
    } else {
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  let abortReject: ((err: unknown) => void) | null = null;
  const abortPromise = new Promise<never>((_, reject) => {
    abortReject = reject;
  });

  const onInternalAbort = () => {
    if (abortReject) {
      abortReject(
        timedOut
          ? new TimeoutError(`API ${functionName}`, options?.timeoutMs ?? 0)
          : controller.signal.reason || new DOMException('The operation was aborted.', 'AbortError')
      );
    }
  };
  if (controller.signal.aborted) {
    onInternalAbort();
  } else {
    controller.signal.addEventListener('abort', onInternalAbort, { once: true });
  }

  if (typeof options?.timeoutMs === 'number' && options.timeoutMs > 0) {
    timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort(new TimeoutError(`API ${functionName}`, options.timeoutMs!));
    }, options.timeoutMs);
  }

  try {
    // Bound token retrieval under the exact same timeout/abort signal as the HTTP request.
    const token = await Promise.race([getIdToken(user), abortPromise]);

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`,
      },
      body: data ? JSON.stringify(data) : undefined,
      signal: controller.signal,
    });

    if (!response.ok) {
      const errorText = await response.text();
      const err = new Error(
        `API call to ${functionName} failed with status ${response.status}: ${errorText}`
      ) as Error & { status?: number };
      err.status = response.status;
      throw err;
    }

    // Handle functions that might return no content (e.g., on a successful deletion)
    if (response.status === 204 || response.headers.get("content-length") === "0") {
      if (options?.rejectEmptyResponse) {
        const emptyErr = new Error('Empty response received from server.') as Error & {
          code?: string;
        };
        emptyErr.code = 'empty-response';
        throw emptyErr;
      }
      return null as T;
    }

    return response.json() as Promise<T>;
  } catch (err) {
    if (timedOut) {
      throw new TimeoutError(`API ${functionName}`, options?.timeoutMs ?? 0);
    }
    throw err;
  } finally {
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
    }
    controller.signal.removeEventListener('abort', onInternalAbort);
    if (options?.signal) {
      options.signal.removeEventListener('abort', onExternalAbort);
    }
  }
};


// Generic function to get all documents from a collection
export const getAllDocs = async <T extends DocumentData>(collectionName: string): Promise<T[]> => {
  const querySnapshot = await getDocs(collection(db, collectionName));
  const documents = querySnapshot.docs.map(doc => ({ id: doc.id, ...doc.data() } as unknown as T));
  return documents;
};

// Generic function to get a single document from a collection
export const getDoc = async <T extends DocumentData>(collectionName: string, docId: string): Promise<T | null> => {
  const docRef = doc(db, collectionName, docId);
  const docSnap = await getDocFirestore(docRef);
  if (docSnap.exists()) {
    return { id: docSnap.id, ...docSnap.data() } as unknown as T;
  } else {
    console.log("No such document!");
    return null;
  }
};

// Explicit server-only read (bypasses local cache) used strictly for post-write sync recovery
export const getDocServer = async <T extends DocumentData>(collectionName: string, docId: string): Promise<T | null> => {
  const docRef = doc(db, collectionName, docId);
  const docSnap = await getDocFromServer(docRef);
  if (docSnap.exists()) {
    return { id: docSnap.id, ...docSnap.data() } as unknown as T;
  }
  return null;
};

// Custom updateDoc function
export const updateDoc = async (collectionName: string, docId: string, data: any) => {
  const docRef = doc(db, collectionName, docId);
  return await updateDocFirestore(docRef, data);
};

// Atomic run-guarded character update (verifies live runId === expectedRunId inside transaction)
export const updateCharacterIfRunMatches = async <TResult = void>(
  uid: string,
  expectedRunId: string | null,
  updates:
    | Record<string, unknown>
    | ((currentData: Record<string, unknown>) => {
        data: Record<string, unknown>;
        result?: TResult;
      } | null)
) => {
  const charRef = doc(db, "characters", uid);
  return updateCharacterIfRunMatchesCore({
    charRef,
    expectedRunId,
    runTransaction: (fn) =>
      runTransactionFirestore(db, async (tx) =>
        fn({
          get: async (ref) => {
            const snap = await tx.get(ref);
            return {
              exists: () => snap.exists(),
              data: () => snap.data() as Record<string, unknown> | undefined,
            };
          },
          update: (ref, data) => {
            tx.update(ref, data);
          },
        })
      ),
    updates,
  });
};
