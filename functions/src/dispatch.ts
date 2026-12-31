// Server-side dispatcher that replaces Cloud Functions callables.
//
// Google refuses to create Cloud Functions on the Firebase Spark (free)
// plan (403 "check billing account"), so every callable handler exported
// by ./index.ts is instead exposed through a Next.js route handler:
//
//   apps/admin/src/app/api/[fn]/route.ts
//   apps/dapp/src/app/api/[fn]/route.ts
//
// Both forward POST /api/<fn> here. The wire format mirrors the Firebase
// callable protocol closely enough for a drop-in client wrapper:
//   request : { data?: any }            + Authorization: Bearer <idToken>
//   success : { data: any }             (HTTP 200)
//   error   : { error: { code, message } }  (HTTP 4xx/5xx)
import * as admin from 'firebase-admin';
import { HttpsError } from 'firebase-functions/v2/https';
import './firebase-init';
import {
  createWalletChallenge,
  verifyWalletSignature,
  listUsers,
  getUserDetail,
  updateUserStatus,
  reviewWithdrawal,
  reviewApplicationRequest,
  createLedgerAdjustment,
  assignAdminRole,
  revokeAdminSessions,
  exportReport,
  getTeamReport,
  indexBlockchainEvents,
  triggerOnChainDepositSync,
  triggerUsdcInterestAccrual,
  triggerUsdcTransactionIndexing,
  triggerUsdcAutoCollection,
  settleMyUsdcInterest,
  createSupportConversation,
  assignSupportAgent,
  sendAgentMessage,
  closeSupportConversation,
  blockSupportUser,
  devSetAdminClaims,
} from './index';

interface CallableRequest {
  data: any;
  auth?: { uid: string; token: any };
  rawRequest?: any;
}

// Explicit allowlist — the schedule exports and job* functions are NOT
// dispatchable over HTTP; only the 23 callables are.
const CALLABLES: Record<string, (request: CallableRequest) => any> = {
  createWalletChallenge,
  verifyWalletSignature,
  listUsers,
  getUserDetail,
  updateUserStatus,
  reviewWithdrawal,
  reviewApplicationRequest,
  createLedgerAdjustment,
  assignAdminRole,
  revokeAdminSessions,
  exportReport,
  getTeamReport,
  indexBlockchainEvents,
  triggerOnChainDepositSync,
  triggerUsdcInterestAccrual,
  triggerUsdcTransactionIndexing,
  triggerUsdcAutoCollection,
  settleMyUsdcInterest,
  createSupportConversation,
  assignSupportAgent,
  sendAgentMessage,
  closeSupportConversation,
  blockSupportUser,
  devSetAdminClaims,
};

const HTTP_STATUS_BY_CODE: Record<string, number> = {
  'ok': 200,
  'cancelled': 499,
  'unknown': 500,
  'invalid-argument': 400,
  'deadline-exceeded': 504,
  'not-found': 404,
  'already-exists': 409,
  'permission-denied': 403,
  'resource-exhausted': 429,
  'failed-precondition': 400,
  'aborted': 409,
  'out-of-range': 400,
  'unimplemented': 501,
  'internal': 500,
  'unavailable': 503,
  'data-loss': 500,
  'unauthenticated': 401,
};

export interface DispatchResult {
  status: number;
  body: { data?: any; error?: { code: string; message: string } };
}

// Re-export every handler/job so the built bundle (lib/index.js) remains a
// complete module — the GitHub Actions cron runner loads job* from it, and
// esbuild would otherwise tree-shake exports dispatch.ts doesn't import.
export * from './index';

/**
 * Verify the caller's Firebase ID token (optional) and run one callable
 * handler, converting HttpsError into the JSON error contract above.
 */
export async function dispatchCallable(
  fnName: string,
  requestData: any,
  idToken?: string | null
): Promise<DispatchResult> {
  const handler = CALLABLES[fnName];
  if (!handler) {
    return {
      status: 404,
      body: { error: { code: 'not-found', message: `Unknown function "${fnName}".` } },
    };
  }

  let auth: { uid: string; token: any } | undefined;
  if (idToken) {
    try {
      const decoded = await admin.auth().verifyIdToken(idToken);
      auth = { uid: decoded.uid, token: decoded };
    } catch (err) {
      console.warn(`[dispatch] ${fnName}: invalid ID token`, err);
      return {
        status: 401,
        body: { error: { code: 'unauthenticated', message: 'Invalid authentication token.' } },
      };
    }
  }

  try {
    const result = await handler({ data: requestData ?? {}, auth });
    return { status: 200, body: { data: result === undefined ? null : result } };
  } catch (err: any) {
    // HttpsError carries a canonical code (e.g. 'permission-denied') that
    // the client wrapper surfaces on the thrown error, matching the old
    // httpsCallable behaviour.
    if (err instanceof HttpsError || (err && typeof err.code === 'string' && err.message)) {
      const code: string = err.code;
      return {
        status: HTTP_STATUS_BY_CODE[code] ?? 500,
        body: { error: { code, message: String(err.message || code) } },
      };
    }
    console.error(`[dispatch] ${fnName} failed`, err);
    return {
      status: 500,
      body: { error: { code: 'internal', message: String(err?.message || 'Internal error.') } },
    };
  }
}

export { CALLABLES };
