import * as admin from 'firebase-admin';

// Firebase Admin initialization MUST happen before any module-scope
// `admin.firestore()` call (chain.ts, indexer.ts). Imports are evaluated
// in declaration order, so index.ts imports this module first, guaranteeing
// the default app exists before those modules run.
//
// Credential resolution order:
//   1. FIREBASE_ADMIN_SA_KEY — service-account JSON as a string (Vercel env)
//   2. GOOGLE_APPLICATION_CREDENTIALS — path to a service-account JSON
//      (GitHub Actions cron runner, local tooling)
//   3. Application Default Credentials fallback (emulators / gcloud auth)
if (!admin.apps.length) {
  const saJson = process.env.FIREBASE_ADMIN_SA_KEY;
  if (saJson) {
    admin.initializeApp({
      credential: admin.credential.cert(JSON.parse(saJson)),
    });
  } else {
    admin.initializeApp();
  }
}

export {};
