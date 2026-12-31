import { initializeApp, getApps, getApp, FirebaseApp } from 'firebase/app';
import { getAuth, connectAuthEmulator, Auth, signInAnonymously } from 'firebase/auth';
import { getFirestore, connectFirestoreEmulator, Firestore, FirestoreDataConverter, DocumentData, QueryDocumentSnapshot } from 'firebase/firestore';
import { getFunctions, connectFunctionsEmulator, Functions } from 'firebase/functions';
import { initializeAppCheck, ReCaptchaV3Provider, AppCheck } from 'firebase/app-check';

// Declare window augmentation for emulator connection guard & App Check debug token
declare global {
  interface Window {
    __FIREBASE_EMULATORS_CONNECTED__?: boolean;
    FIREBASE_APPCHECK_DEBUG_TOKEN?: boolean | string;
  }
}

export interface FirebaseClientConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  storageBucket: string;
  messagingSenderId: string;
  appId: string;
}

const REQUIRED_CLIENT_ENV_VARS = [
  'NEXT_PUBLIC_FIREBASE_API_KEY',
  'NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN',
  'NEXT_PUBLIC_FIREBASE_PROJECT_ID',
  'NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET',
  'NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID',
  'NEXT_PUBLIC_FIREBASE_APP_ID',
] as const;

/**
 * Validates required Firebase client environment variables.
 * Throws an explicit development error listing all missing keys if any are unconfigured.
 */
export function validateFirebaseConfig(): FirebaseClientConfig {
  const apiKey = process.env.NEXT_PUBLIC_FIREBASE_API_KEY;
  const authDomain = process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN;
  const projectId = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
  const storageBucket = process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET;
  const messagingSenderId = process.env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID;
  const appId = process.env.NEXT_PUBLIC_FIREBASE_APP_ID;

  const missing: string[] = [];
  if (!apiKey) missing.push('NEXT_PUBLIC_FIREBASE_API_KEY');
  if (!authDomain) missing.push('NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN');
  if (!projectId) missing.push('NEXT_PUBLIC_FIREBASE_PROJECT_ID');
  if (!storageBucket) missing.push('NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET');
  if (!messagingSenderId) missing.push('NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID');
  if (!appId) missing.push('NEXT_PUBLIC_FIREBASE_APP_ID');

  if (missing.length > 0) {
    throw new Error(
      `CRITICAL FIREBASE CONFIGURATION ERROR: Missing required environment variables: ${missing.join(', ')}. ` +
      'Please ensure all NEXT_PUBLIC_FIREBASE_* environment variables are set in your .env.local file.'
    );
  }

  return {
    apiKey: process.env.NEXT_PUBLIC_FIREBASE_API_KEY!,
    authDomain: process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN!,
    projectId: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID!,
    storageBucket: process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET!,
    messagingSenderId: process.env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID!,
    appId: process.env.NEXT_PUBLIC_FIREBASE_APP_ID!,
  };
}

export const DEFAULT_FIREBASE_CONFIG: FirebaseClientConfig = {
  apiKey: 'AIzaSyA4j2To1oFlDmFiBiluPlkWSA_0DV2mWEo',
  authDomain: 'bspc-be4f8.firebaseapp.com',
  projectId: 'bspc-be4f8',
  storageBucket: 'bspc-be4f8.firebasestorage.app',
  messagingSenderId: '133746398244',
  appId: '1:133746398244:web:03c0b077d035a470b0f4b1',
};

let cachedApp: FirebaseApp | null = null;
let cachedAuth: Auth | null = null;
let cachedFirestore: Firestore | null = null;
let cachedFunctions: Functions | null = null;

/**
 * Initializes or returns the singleton FirebaseApp instance.
 * Protects against duplicate initializations using getApps().
 */
export function getFirebaseApp(): FirebaseApp {
  if (cachedApp) return cachedApp;

  if (getApps().length > 0) {
    cachedApp = getApp();
    return cachedApp;
  }

  let config: FirebaseClientConfig;
  try {
    config = validateFirebaseConfig();
  } catch {
    config = DEFAULT_FIREBASE_CONFIG;
  }
  cachedApp = initializeApp(config);
  return cachedApp;
}

declare global {
  interface Window {
    __FIREBASE_AUTH_EMULATOR_CONNECTED__?: boolean;
    __FIREBASE_FIRESTORE_EMULATOR_CONNECTED__?: boolean;
    __FIREBASE_FUNCTIONS_EMULATOR_CONNECTED__?: boolean;
  }
}

/**
 * Returns singleton Auth instance with immediate emulator connection.
 */
export function getFirebaseAuth(): Auth {
  if (!cachedAuth) {
    const app = getFirebaseApp();
    cachedAuth = getAuth(app);
    if (typeof window !== 'undefined' && process.env.NEXT_PUBLIC_USE_FIREBASE_EMULATORS === 'true') {
      if (!window.__FIREBASE_AUTH_EMULATOR_CONNECTED__) {
        window.__FIREBASE_AUTH_EMULATOR_CONNECTED__ = true;
        try {
          connectAuthEmulator(cachedAuth, 'http://127.0.0.1:9099', { disableWarnings: true });
        } catch (err) {
          console.warn('[Firebase] Auth emulator connection warning:', err);
        }
      }
    }
  }
  return cachedAuth;
}

export { signInAnonymously };

/**
 * Ensures that the client has an active anonymous auth session.
 */
export async function ensureAnonymousAuth(auth?: Auth): Promise<Auth> {
  const a = auth || getFirebaseAuth();
  if (!a.currentUser) {
    try {
      await signInAnonymously(a);
    } catch (_) {}
  }
  return a;
}

/**
 * Returns singleton Firestore instance with immediate emulator connection.
 */
export function getFirebaseFirestore(): Firestore {
  if (!cachedFirestore) {
    const app = getFirebaseApp();
    cachedFirestore = getFirestore(app);
    if (typeof window !== 'undefined' && process.env.NEXT_PUBLIC_USE_FIREBASE_EMULATORS === 'true') {
      if (!window.__FIREBASE_FIRESTORE_EMULATOR_CONNECTED__) {
        window.__FIREBASE_FIRESTORE_EMULATOR_CONNECTED__ = true;
        try {
          connectFirestoreEmulator(cachedFirestore, '127.0.0.1', 8080);
        } catch (err) {
          console.warn('[Firebase] Firestore emulator connection warning:', err);
        }
      }
    }
  }
  return cachedFirestore;
}

/**
 * Returns singleton Functions instance with immediate emulator connection.
 */
export function getFirebaseFunctions(): Functions {
  if (!cachedFunctions) {
    const app = getFirebaseApp();
    cachedFunctions = getFunctions(app);
    if (typeof window !== 'undefined' && process.env.NEXT_PUBLIC_USE_FIREBASE_EMULATORS === 'true') {
      if (!window.__FIREBASE_FUNCTIONS_EMULATOR_CONNECTED__) {
        window.__FIREBASE_FUNCTIONS_EMULATOR_CONNECTED__ = true;
        try {
          connectFunctionsEmulator(cachedFunctions, '127.0.0.1', 5001);
        } catch (err) {
          console.warn('[Firebase] Functions emulator connection warning:', err);
        }
      }
    }
  }
  return cachedFunctions;
}

/**
 * Legacy schema mapping helper preserved for backwards compatibility.
 */
export const firebaseConfigSchema = {
  apiKey: process.env.NEXT_PUBLIC_FIREBASE_API_KEY,
  authDomain: process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN,
  projectId: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID,
  storageBucket: process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: process.env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID,
  appId: process.env.NEXT_PUBLIC_FIREBASE_APP_ID,
};

/**
 * App Check initialization helper for staging and production.
 */
let cachedAppCheck: AppCheck | null = null;

export function initAppCheck(): AppCheck | null {
  if (typeof window === 'undefined') return null;
  if (cachedAppCheck) return cachedAppCheck;

  const siteKey = process.env.NEXT_PUBLIC_FIREBASE_APPCHECK_SITE_KEY;
  if (!siteKey) {
    return null;
  }

  try {
    const app = getFirebaseApp();
    const isDebug = process.env.NEXT_PUBLIC_USE_FIREBASE_EMULATORS === 'true' || process.env.NODE_ENV !== 'production';
    if (isDebug && typeof window !== 'undefined') {
      window.FIREBASE_APPCHECK_DEBUG_TOKEN = true;
    }

    cachedAppCheck = initializeAppCheck(app, {
      provider: new ReCaptchaV3Provider(siteKey),
      isTokenAutoRefreshEnabled: true,
    });
    return cachedAppCheck;
  } catch (err) {
    console.warn('[Firebase] App Check initialization warning:', err);
    return null;
  }
}

/**
 * Shared Firestore data converter helper.
 */
export function getFirestoreConverter<T extends object>(): FirestoreDataConverter<T> {
  return {
    toFirestore(modelObject: T): DocumentData {
      return modelObject as DocumentData;
    },
    fromFirestore(snapshot: QueryDocumentSnapshot): T {
      const data = snapshot.data();
      return {
        id: snapshot.id,
        ...data,
      } as unknown as T;
    },
  };
}

/**
 * Drop-in replacement for firebase's httpsCallable().
 *
 * Cloud Functions cannot run on the Firebase Spark plan, so callables are
 * served by Next.js route handlers (POST /api/<name> → functions/src/dispatch.ts).
 * Attaches the current user's Firebase ID token when present and rejects
 * with a Firebase-style error carrying `.code` (e.g. 'permission-denied'),
 * matching the behaviour of the old httpsCallable() calls.
 */
export async function callBspcFunction<T = unknown, R = unknown>(
  fnName: string,
  data?: T
): Promise<R> {
  const auth = getFirebaseAuth();
  let token: string | null = null;
  if (auth.currentUser) {
    try {
      token = await auth.currentUser.getIdToken();
    } catch {
      token = null;
    }
  }

  const res = await fetch(`/api/${fnName}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ data: data ?? {} }),
  });

  let body: any = null;
  try {
    body = await res.json();
  } catch {
    /* non-JSON response — handled below */
  }

  if (body && typeof body === 'object' && body.error) {
    const err: any = new Error(body.error.message || `Callable "${fnName}" failed`);
    err.code = body.error.code;
    err.httpStatus = res.status;
    throw err;
  }
  if (!res.ok) {
    const err: any = new Error(`Callable "${fnName}" failed (HTTP ${res.status})`);
    err.code = `functions/${res.status}`;
    err.httpStatus = res.status;
    throw err;
  }
  return (body ? body.data : undefined) as R;
}
