import './firebase-init';
import * as functions from 'firebase-functions';
// HttpsError is the shared error class used by BOTH generations (v1 and v2
// re-export firebase-functions/lib/common/providers/https), so this import
// does not make these functions 2nd-gen — generation is decided by the
// builder that creates each function (see the Gen 1 shims below).
import { HttpsError } from 'firebase-functions/v2/https';
import * as admin from 'firebase-admin';
import { getAddress, verifyMessage, createWalletClient, createPublicClient, http, parseAbi, defineChain } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { createHash, randomBytes } from 'crypto';
import {
  CreateWalletChallengeSchema,
  VerifyWalletSignatureSchema,
  CreateSupportConversationSchema,
  AssignSupportAgentSchema,
  SendAgentMessageSchema,
  CloseSupportConversationSchema,
  BlockSupportUserSchema,
} from '@bspc/validation';
import { buildEip4361Message } from '@bspc/web3';
import {
  getChainSettings,
  createChainPublicClient,
  getUniqueClients,
  type UniqueClient,
  readWalletSnapshot,
  formatUnitsSimple,
  loadAdminVipTiers,
  getAdminTierDailyRate,
  envNum,
  type AdminVipTier,
} from './chain';

// ── Callable compatibility shim ──────────────────────────────────────
// Cloud Functions cannot be deployed on the Firebase Spark (free) plan —
// Google returns 403 "check billing account" on function creation. The
// handlers below are therefore dispatched directly by Next.js route
// handlers (apps/*/src/app/api/[fn]/route.ts → src/dispatch.ts) instead
// of running in Cloud Functions. onCall is an identity shim so the call
// sites keep their familiar v2-style shape.

interface CallableRequest {
  data: any;
  auth?: { uid: string; token: any };
  rawRequest?: any;
}

interface OnCallOptions {
  cors?: boolean;
  enforceAppCheck?: boolean;
  secrets?: string[];
}

function onCall(
  options: OnCallOptions,
  handler: (request: CallableRequest) => any
): (request: CallableRequest) => any {
  void options;
  return handler;
}

interface OnScheduleOptions {
  schedule: string;
  timeZone?: string;
  region?: string;
  secrets?: string[];
}

function onSchedule(
  options: OnScheduleOptions,
  handler: (event?: any) => any
) {
  return functions.pubsub
    .schedule(options.schedule)
    .timeZone(options.timeZone ?? 'UTC')
    .onRun(async (): Promise<any> => handler());
}

if (process.env.FUNCTIONS_EMULATOR === 'true' || process.env.FIREBASE_EMULATOR_HUB || process.env.NODE_ENV !== 'production') {
  if (!process.env.FIREBASE_AUTH_EMULATOR_HOST) {
    process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
  }
  if (!process.env.FIRESTORE_EMULATOR_HOST) {
    process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
  }
}

if (!admin.apps.length) {
  admin.initializeApp();
}

const db = admin.firestore();

// Rate limiting state (sliding window in-memory storage)
interface RateLimitRecord {
  count: number;
  resetAt: number;
}
const rateLimitMap = new Map<string, RateLimitRecord>();

function cleanRateLimitMap() {
  const now = Date.now();
  for (const [key, record] of rateLimitMap.entries()) {
    if (record.resetAt <= now) {
      rateLimitMap.delete(key);
    }
  }
}

function checkRateLimit(key: string, limit = 5, windowMs = 60000): void {
  cleanRateLimitMap();
  const now = Date.now();
  const hashedKey = createHash('sha256').update(key).digest('hex');
  const record = rateLimitMap.get(hashedKey);

  if (!record || record.resetAt <= now) {
    rateLimitMap.set(hashedKey, { count: 1, resetAt: now + windowMs });
    return;
  }

  if (record.count >= limit) {
    throw new HttpsError('resource-exhausted', 'Rate limit exceeded. Please try again later.');
  }

  record.count += 1;
}

// Security logging helper
async function writeLoginEvent(
  eventType: string,
  success: boolean,
  walletAddress: string,
  reasonCode: string,
  rawIp = '127.0.0.1',
  rawUserAgent = 'unknown'
) {
  try {
    const ipHash = createHash('sha256').update(rawIp).digest('hex');
    const userAgentSummary = rawUserAgent.substring(0, 100);

    await db.collection('loginEvents').add({
      eventId: `log-${Date.now()}-${randomBytes(4).toString('hex')}`,
      eventType,
      success,
      walletAddress,
      reasonCode,
      ipHash,
      userAgentSummary,
      createdAt: admin.firestore.Timestamp.now(),
    });
  } catch (err) {
    console.error('Failed to write login audit event:', err);
  }
}

// ------------------------------------------------------------------
// 1. createWalletChallenge (2nd-Gen Callable Function)
// ------------------------------------------------------------------
export const createWalletChallenge = onCall(
  {
    enforceAppCheck: process.env.ENFORCE_APP_CHECK === 'true',
    cors: true,
  },
  async (request) => {
    const rawIp = request.rawRequest?.ip || '127.0.0.1';
    const rawUserAgent = request.rawRequest?.headers['user-agent'] || 'unknown';

    // Validate payload schema
    const parseResult = CreateWalletChallengeSchema.safeParse(request.data);
    if (!parseResult.success) {
      throw new HttpsError('invalid-argument', 'Invalid request payload parameters.');
    }

    const { walletAddress, chainId } = parseResult.data;

    // Network check (configurable for production)
    const allowedChainIds = (process.env.ALLOWED_WALLET_CHAIN_IDS || process.env.CHAIN_ID || process.env.NEXT_PUBLIC_CHAIN_ID || '1,11155111')
      .split(',')
      .map((v) => Number(v.trim()))
      .filter((v) => Number.isFinite(v) && v > 0);
    if (!allowedChainIds.includes(chainId)) {
      await writeLoginEvent('UNSUPPORTED_CHAIN', false, walletAddress, 'CHAIN_NOT_SUPPORTED', rawIp, rawUserAgent);
      throw new HttpsError('invalid-argument', `Unsupported network. Allowed chain IDs: ${allowedChainIds.join(', ')}`);
    }

    // Address EIP-55 Checksumming
    let checksummedAddress: string;
    try {
      checksummedAddress = getAddress(walletAddress);
    } catch {
      throw new HttpsError('invalid-argument', 'Malformed EVM wallet address.');
    }

    // Rate limiting (by normalized address + IP)
    checkRateLimit(`challenge-${checksummedAddress.toLowerCase()}-${rawIp}`, 5, 60000);

    // Generate 128-bit cryptographic nonce
    const nonce = randomBytes(16).toString('hex');
    const nonceHash = createHash('sha256').update(nonce).digest('hex');

    const domain = process.env.WALLET_AUTH_DOMAIN || 'bspc.io';
    const uri = process.env.WALLET_AUTH_URI || 'https://bspc.io';
    const challengeId = `c-${Date.now()}-${randomBytes(6).toString('hex')}`;
    const issuedAt = new Date();
    const expiresAt = new Date(issuedAt.getTime() + 300000); // 5 minute TTL

    const message = buildEip4361Message({
      domain,
      address: checksummedAddress,
      statement: 'Sign in to BSPC. This request authenticates your wallet only. It does not initiate a transaction, transfer assets, or grant token approval.',
      uri,
      chainId,
      nonce,
      issuedAt: issuedAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
      requestId: challengeId,
    });

    const ipHash = createHash('sha256').update(rawIp).digest('hex');
    const userAgentHash = createHash('sha256').update(rawUserAgent).digest('hex');

    // Store hashed challenge in Firestore
    await db.collection('walletChallenges').doc(challengeId).set({
      challengeId,
      walletAddress: checksummedAddress,
      walletAddressLowercase: checksummedAddress.toLowerCase(),
      chainId,
      nonceHash,
      message,
      domain,
      uri,
      issuedAt: admin.firestore.Timestamp.fromDate(issuedAt),
      expiresAt: admin.firestore.Timestamp.fromDate(expiresAt),
      usedAt: null,
      status: 'pending',
      requestIpHash: ipHash,
      userAgentHash,
      createdAt: admin.firestore.Timestamp.now(),
    });

    await writeLoginEvent('CHALLENGE_CREATED', true, checksummedAddress, 'CHALLENGE_ISSUED', rawIp, rawUserAgent);

    return {
      challengeId,
      message,
      expiresAt: expiresAt.toISOString(),
    };
  }
);

// ------------------------------------------------------------------
// 2. verifyWalletSignature (2nd-Gen Callable Function)
// ------------------------------------------------------------------
export const verifyWalletSignature = onCall(
  {
    enforceAppCheck: process.env.ENFORCE_APP_CHECK === 'true',
    cors: true,
  },
  async (request) => {
    const rawIp = request.rawRequest?.ip || '127.0.0.1';
    const rawUserAgent = request.rawRequest?.headers['user-agent'] || 'unknown';

    const parseResult = VerifyWalletSignatureSchema.safeParse(request.data);
    if (!parseResult.success) {
      throw new HttpsError('invalid-argument', 'Invalid request payload parameters.');
    }

    const { challengeId, signature } = parseResult.data;

    const challengeRef = db.collection('walletChallenges').doc(challengeId);

    // Atomic transaction: verify challenge validity and transition to verifying
    let storedData: any;
    try {
      await db.runTransaction(async (transaction) => {
        const challengeDoc = await transaction.get(challengeRef);
        if (!challengeDoc.exists) {
          throw new HttpsError('not-found', 'Challenge not found or expired.');
        }

        storedData = challengeDoc.data();

        // Check if already consumed or revoked
        if (storedData.status === 'consumed') {
          throw new HttpsError('failed-precondition', 'Challenge has already been consumed (replay prevented).');
        }

        if (storedData.status === 'revoked') {
          throw new HttpsError('failed-precondition', 'Challenge has been revoked.');
        }

        // Expiry check
        const now = Date.now();
        const expiresAtMs = storedData.expiresAt.toMillis();
        if (now > expiresAtMs) {
          transaction.update(challengeRef, { status: 'expired' });
          throw new HttpsError('deadline-exceeded', 'Challenge has expired. Please request a new challenge.');
        }

        // Idempotent state machine transition: set status to 'verifying'
        transaction.update(challengeRef, {
          status: 'verifying',
          verifyingAt: admin.firestore.Timestamp.now(),
        });
      });
    } catch (err: any) {
      if (err instanceof HttpsError) throw err;
      throw new HttpsError('internal', err?.message || 'Transaction failed.');
    }

    const { walletAddress, message, chainId, domain, uri } = storedData;
    const checksummedAddress = getAddress(walletAddress);

    // Verify network, domain, uri bounds
    const allowedChainIds = (process.env.ALLOWED_WALLET_CHAIN_IDS || process.env.CHAIN_ID || process.env.NEXT_PUBLIC_CHAIN_ID || '1,11155111')
      .split(',')
      .map((v) => Number(v.trim()))
      .filter((v) => Number.isFinite(v) && v > 0);
    if (!allowedChainIds.includes(chainId)) {
      await writeLoginEvent('UNSUPPORTED_CHAIN', false, checksummedAddress, 'CHAIN_NOT_SUPPORTED', rawIp, rawUserAgent);
      throw new HttpsError('invalid-argument', `Challenge target chain ID mismatch. Allowed: ${allowedChainIds.join(', ')}`);
    }

    const expectedDomain = process.env.WALLET_AUTH_DOMAIN || 'bspc.io';
    if (domain && domain !== expectedDomain) {
      await writeLoginEvent('INVALID_SIGNATURE', false, checksummedAddress, 'DOMAIN_MISMATCH', rawIp, rawUserAgent);
      throw new HttpsError('invalid-argument', 'Challenge domain mismatch.');
    }

    const expectedUri = process.env.WALLET_AUTH_URI || 'https://bspc.io';
    if (uri && uri !== expectedUri) {
      await writeLoginEvent('INVALID_SIGNATURE', false, checksummedAddress, 'URI_MISMATCH', rawIp, rawUserAgent);
      throw new HttpsError('invalid-argument', 'Challenge URI mismatch.');
    }

    // Signature verification via viem recoverAddress / verifyMessage
    try {
      const isValid = await verifyMessage({
        address: checksummedAddress as `0x${string}`,
        message,
        signature: signature as `0x${string}`,
      });

      if (!isValid) {
        await challengeRef.update({ status: 'failed_retryable' });
        await writeLoginEvent('INVALID_SIGNATURE', false, checksummedAddress, 'SIGNATURE_MISMATCH', rawIp, rawUserAgent);
        throw new HttpsError('unauthenticated', 'Signature validation failed. Invalid wallet signature.');
      }
    } catch (err: any) {
      if (err instanceof HttpsError) throw err;
      await challengeRef.update({ status: 'failed_retryable' });
      await writeLoginEvent('INVALID_SIGNATURE', false, checksummedAddress, 'SIGNATURE_MALFORMED', rawIp, rawUserAgent);
      throw new HttpsError('unauthenticated', 'Malformed signature.');
    }

    // Deterministic UID Namespace for Wallet Users (evm_<address-without-0x>)
    const cleanAddress = checksummedAddress.toLowerCase().replace('0x', '');
    const userUid = `evm_${cleanAddress}`;

    let firebaseCustomToken: string;

    try {
      // 1. Get or Create Auth user
      let authUser: admin.auth.UserRecord;
      try {
        authUser = await admin.auth().getUser(userUid);
      } catch (e: any) {
        if (e.code === 'auth/user-not-found') {
          authUser = await admin.auth().createUser({
            uid: userUid,
            displayName: `EVM ${checksummedAddress.substring(0, 6)}...${checksummedAddress.substring(38)}`,
          });
        } else {
          throw e;
        }
      }

      // Check if user is disabled
      if (authUser.disabled) {
        await challengeRef.update({ status: 'revoked' });
        await writeLoginEvent('LOGIN_FAILED', false, checksummedAddress, 'USER_DISABLED', rawIp, rawUserAgent);
        throw new HttpsError('permission-denied', 'User account is disabled.');
      }

      // 2. Set Custom Claim (Wallet users receive actorType: "wallet_user" and NEVER admin roles)
      const existingClaims = authUser.customClaims || {};
      const updatedClaims = {
        ...existingClaims,
        actorType: 'wallet_user',
      };
      // Ensure admin roles are never accidentally set on wallet UIDs
      delete (updatedClaims as any).role;

      await admin.auth().setCustomUserClaims(userUid, updatedClaims);

      // 3. Upsert Firestore user record
      const userRef = db.collection('users').doc(userUid);
      const userDoc = await userRef.get();

      if (!userDoc.exists) {
        await userRef.set({
          uid: userUid,
          walletAddress: checksummedAddress,
          walletAddressLowercase: checksummedAddress.toLowerCase(),
          role: 'user',
          status: 'active',
          authorizationStatus: 'unauthorized',
          collectionStatus: 'not_collected',
          balanceUsdc: '0.00 USDC',
          balanceUsdt: '0.00 USDC', // legacy mirror; platform is USDC-only
          balanceEth: '0.00',
          onChainVerifiedUsdc: '0.00',
          autoCollectEnabled: true,
          createdAt: admin.firestore.Timestamp.now(),
          lastLoginAt: admin.firestore.Timestamp.now(),
        });
      } else {
        await userRef.update({
          lastLoginAt: admin.firestore.Timestamp.now(),
        });
      }

      // 4. Mint Custom Token
      firebaseCustomToken = await admin.auth().createCustomToken(userUid, {
        actorType: 'wallet_user',
      });

      // Mark challenge as fully consumed
      await challengeRef.update({
        status: 'consumed',
        usedAt: admin.firestore.Timestamp.now(),
      });
    } catch (err: any) {
      // Failed retryable state allows atomic cleanup
      await challengeRef.update({ status: 'failed_retryable' });
      if (err instanceof HttpsError) throw err;
      throw new HttpsError('internal', `Failed during Auth session minting: ${err?.message}`);
    }

    await writeLoginEvent('LOGIN_SUCCESS', true, checksummedAddress, 'SUCCESS', rawIp, rawUserAgent);

    return {
      firebaseCustomToken,
      user: {
        uid: userUid,
        walletAddress: checksummedAddress,
        status: 'active',
      },
    };
  }
);

// ------------------------------------------------------------------
// RBAC Permission Helper for Administrative Functions
// ------------------------------------------------------------------
function verifyRole(context: any, allowedRoles: string[]): string {
  if (!context?.auth) {
    throw new HttpsError('unauthenticated', 'User must be authenticated.');
  }

  const role = context.auth.token?.role;
  if (!role || !allowedRoles.includes(role)) {
    throw new HttpsError('permission-denied', 'User does not possess administrative authorization for this action.');
  }

  return context.auth.uid;
}

// ------------------------------------------------------------------
// Administrative Functions Stub Exports
// ------------------------------------------------------------------
export const listUsers = onCall({}, async (request) => {
  verifyRole(request, ['super_admin', 'operations_admin', 'support', 'auditor', 'read_only']);
  return { users: [] };
});

export const getUserDetail = onCall({}, async (request) => {
  verifyRole(request, ['super_admin', 'operations_admin', 'support', 'auditor', 'read_only']);
  return { user: null };
});

export const updateUserStatus = onCall({}, async (request) => {
  verifyRole(request, ['super_admin', 'operations_admin']);
  return { success: true };
});

export const reviewWithdrawal = onCall({}, async (request) => {
  verifyRole(request, ['super_admin', 'finance_reviewer']);
  return { success: true };
});

export const reviewApplicationRequest = onCall({}, async (request) => {
  verifyRole(request, ['super_admin', 'operations_admin']);
  return { success: true };
});

export const createLedgerAdjustment = onCall({}, async (request) => {
  verifyRole(request, ['super_admin', 'operations_admin']);
  return { success: true };
});

export const assignAdminRole = onCall({}, async (request) => {
  verifyRole(request, ['super_admin']);
  return { success: true };
});

export const revokeAdminSessions = onCall({}, async (request) => {
  verifyRole(request, ['super_admin']);
  return { success: true };
});

export const exportReport = onCall({}, async (request) => {
  verifyRole(request, ['super_admin', 'operations_admin', 'finance_reviewer', 'auditor']);
  return { reportUrl: 'https://storage.googleapis.com/mock-report.csv' };
});

export const getTeamReport = onCall({}, async (request) => {
  verifyRole(request, ['super_admin', 'operations_admin', 'auditor', 'read_only']);
  return { report: {} };
});

import { indexBlockchainEventsHandler } from './indexer';

export const indexBlockchainEvents = onCall({}, async (request) => {
  verifyRole(request, ['super_admin', 'operations_admin']);
  return indexBlockchainEventsHandler(request.data);
});

async function writeMonitoringStatus(fields: Record<string, unknown>): Promise<void> {
  try {
    await db.collection('systemConfig').doc('monitoringStatus').set({
      ...fields,
      updatedAt: admin.firestore.Timestamp.now(),
      updatedAtIso: new Date().toISOString(),
    }, { merge: true });
  } catch (err) {
    console.error('[writeMonitoringStatus] failed', err);
  }
}

// ------------------------------------------------------------------
// Automatic On-Chain Deposit Reader (every 5 minutes)
// - Reads USDC balanceOf + allowance + native ETH balance for every
//   registered client wallet directly from the configured RPC
// - Writes canonical on-chain deposit fields to all user doc variants
// - Logs positive deposit deltas to depositEvents (idempotent per 5-min slot)
// ------------------------------------------------------------------

function getFiveMinuteSlot(date = new Date()): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  const h = String(date.getUTCHours()).padStart(2, '0');
  const min = String(Math.floor(date.getUTCMinutes() / 5) * 5).padStart(2, '0');
  return `${y}-${m}-${d}-${h}${min}`;
}

export async function syncOnChainDepositsHandler(walletLowercase?: string) {
  const now = new Date();
  const slotKey = getFiveMinuteSlot(now);
  const settings = getChainSettings();
  const publicClient = createChainPublicClient(settings);
  const clients = await getUniqueClients(walletLowercase);

  let scanned = 0;
  let synced = 0;
  let depositsDetected = 0;
  let interestSettledOnDeposit = 0;
  let errors = 0;
  const results: any[] = [];

  for (const client of clients) {
    scanned += 1;
    try {
      const snap = await readWalletSnapshot(publicClient, settings, client.walletAddress as `0x${string}`);
      const prevDeposit = parseUsdcAmount(client.data.onChainDepositUsdc);
      const delta = Number((snap.usdcBalance - prevDeposit).toFixed(8));

      const update: Record<string, any> = {
        chainId: settings.chainId,
        tokenAddress: settings.usdcAddress,
        balanceUsdc: `${snap.usdcBalance.toFixed(2)} ${snap.symbol}`,
        balanceUsdt: `${snap.usdcBalance.toFixed(2)} ${snap.symbol}`, // legacy mirror
        onChainBalanceUsdc: `${snap.usdcBalance.toFixed(2)} ${snap.symbol}`,
        onChainBalanceUsdcRaw: snap.usdcBalanceRaw.toString(),
        onChainDepositUsdc: snap.usdcBalance,
        lastDepositDeltaUsdc: delta,
        onChainAllowanceUsdc: `${snap.allowance.toFixed(2)} ${snap.symbol}`,
        onChainAllowanceUsdcRaw: snap.allowanceRaw.toString(),
        isAuthorizedOnChain: snap.allowanceRaw > BigInt(0),
        balanceEth: `${snap.ethBalance.toFixed(4)} ETH`,
        onChainBalanceEth: `${snap.ethBalance.toFixed(4)} ETH`,
        lastOnChainSyncAt: admin.firestore.Timestamp.now(),
        lastOnChainSyncSlot: slotKey,
        lastOnChainSyncBlock: snap.blockNumber !== null ? Number(snap.blockNumber) : null,
        updatedAt: admin.firestore.Timestamp.now(),
      };

      // Keep existing manual admin balance override intact, but always maintain the
      // canonical on-chain deposit field used by the interest engine.
      if (client.data.walletBalanceSource !== 'manual' || client.data.walletBalanceUsdc === undefined) {
        update.walletBalanceUsdc = snap.usdcBalance;
        update.walletBalanceSource = 'onchain';
      }

      if (delta > 0) {
        // Pro-rated instant settlement: credit everything the OLD balance has
        // earned so far BEFORE the new deposit is written, so the deposit
        // starts earning from this exact moment. This intentionally runs
        // outside a try/catch — if it fails, the whole client is skipped
        // (outer catch) and retried on the next sync, because writing the
        // deposit without settling would over-credit the elapsed window at
        // the new principal.
        const settleTiers = await loadAdminVipTiers();
        const settleResult = await settleUsdcInterestForUser(client.primary.ref, {
          source: 'deposit_settlement',
          adminTiers: settleTiers,
        });
        await mirrorInterestStateAcrossClientDocs(client);
        interestSettledOnDeposit += 1;
        console.log('[syncOnChainDeposits] deposit interest settled', {
          wallet: client.walletAddress,
          reason: settleResult.reason,
          interestUsdc: settleResult.interestUsdc,
        });
      }

      for (const doc of client.docs) {
        await doc.ref.set(update, { merge: true });
      }

      if (delta > 0) {
        depositsDetected += 1;
        const eventRef = db.collection('depositEvents').doc(`${client.lowercase}_${slotKey}`);
        await eventRef.set({
          id: `${client.lowercase}_${slotKey}`,
          userUid: client.primary.id,
          walletAddress: client.walletAddress,
          walletAddressLowercase: client.lowercase,
          chainId: settings.chainId,
          tokenAddress: settings.usdcAddress,
          depositDeltaUsdc: delta,
          onChainDepositUsdc: snap.usdcBalance,
          allowanceUsdc: snap.allowance,
          blockNumber: snap.blockNumber !== null ? Number(snap.blockNumber) : null,
          slotKey,
          status: 'detected',
          detectedAt: admin.firestore.Timestamp.now(),
        }, { merge: true });
      }

      synced += 1;
      results.push({ walletAddress: client.walletAddress, usdcBalance: snap.usdcBalance, allowance: snap.allowance, delta });
    } catch (err: any) {
      errors += 1;
      console.error('[syncOnChainDeposits] wallet error', client.walletAddress, err);
      results.push({ walletAddress: client.walletAddress, status: 'failed', error: String(err?.message || err) });
    }
  }

  return { ok: errors === 0, chainId: settings.chainId, slotKey, scanned, synced, depositsDetected, interestSettledOnDeposit, errors, ranAt: now.toISOString(), results };
}

// Exported so the GitHub Actions cron runner (scripts/run-scheduled-task.mjs)
// can invoke the exact same job body as Cloud Scheduler would on Blaze.
export async function jobSyncOnChainDeposits(): Promise<void> {
  const result = await syncOnChainDepositsHandler();
  console.log('[syncOnChainDepositsEvery5Minutes] result', { ...result, results: result.results.length });
  await writeMonitoringStatus({
    lastDepositSyncAt: admin.firestore.Timestamp.now(),
    lastDepositSyncAtIso: result.ranAt,
    depositSyncSlot: result.slotKey,
    depositSyncScanned: result.scanned,
    depositSyncSynced: result.synced,
    depositSyncDepositsDetected: result.depositsDetected,
    depositSyncInterestSettled: result.interestSettledOnDeposit,
    depositSyncErrors: result.errors,
    depositSyncOk: result.ok,
  });
}

export const syncOnChainDepositsEvery5Minutes = onSchedule({
  schedule: 'every 5 minutes',
  timeZone: 'UTC',
  region: 'us-central1',
}, jobSyncOnChainDeposits);

export const triggerOnChainDepositSync = onCall({ cors: true }, async (request) => {
  verifyRole(request, ['super_admin', 'operations_admin', 'finance_reviewer']);
  return syncOnChainDepositsHandler();
});

// ------------------------------------------------------------------
// USDC Interest Accrual (every 4 hours = 6 times/day)
// - Refreshes on-chain USDC deposits first
// - Uses the admin-editable VIP interest table (config/vipTiers) when present
// - Accrues interest into interestBalanceUsdc (withdrawable USDC interest)
// - Idempotent per 4-hour UTC slot (deterministic record ID)
// ------------------------------------------------------------------

function getFlexibleDailyRateUsdc(balanceUsdc: number): number {
  if (balanceUsdc >= 5000000) return 0.027;
  if (balanceUsdc >= 3000000) return 0.0198;
  if (balanceUsdc >= 1000000) return 0.017;
  if (balanceUsdc >= 500000) return 0.015;
  if (balanceUsdc >= 300000) return 0.013;
  if (balanceUsdc >= 100000) return 0.011;
  if (balanceUsdc >= 10000) return 0.009;
  if (balanceUsdc >= 1) return 0.007;
  return 0;
}

function parseUsdcAmount(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const n = Number.parseFloat(value.replace(/[^0-9.\-]/g, ''));
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

function getFourHourSlot(date = new Date()) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  const hour = date.getUTCHours();
  const slotIndex = Math.floor(hour / 4); // 0..5
  const slotKey = `${y}-${m}-${d}-S${slotIndex}`;
  const slotStartUtc = new Date(Date.UTC(y, date.getUTCMonth(), date.getUTCDate(), slotIndex * 4, 0, 0, 0));
  const nextSlotStartUtc = new Date(slotStartUtc.getTime() + 4 * 60 * 60 * 1000);
  return { slotKey, slotIndex, slotStartUtc, nextSlotStartUtc, dayKey: `${y}-${m}-${d}` };
}

// ------------------------------------------------------------------
// Pro-rated instant interest settlement
//
// Interest accrues continuously: principal × dailyRate × elapsed / 1 day.
// `users.lastInterestAccrualAt` is the settlement anchor: each settlement
// credits everything elapsed since the previous anchor and moves the anchor
// forward in the SAME Firestore transaction, so concurrent settlements are
// safe — Firestore aborts/retries a transaction whose user doc changed, and
// the retry sees the fresh anchor (elapsed ≈ 0) instead of double-crediting.
//
// Settlement triggers:
//   - deposit detected by the 5-minute sync        source: deposit_settlement
//   - scheduled 4-hour pass (safety net)           source: scheduled_4h_accrual
//   - dapp callable when the app sees a deposit    source: client_settlement
//
// The 4-hour slot key is kept as a cosmetic label for the UI/audit trail;
// credit amounts no longer depend on slot boundaries.
// ------------------------------------------------------------------

const MAX_SETTLE_ELAPSED_MS = 7 * 24 * 60 * 60 * 1000; // never back-fill more than 7 days

interface SettleResult {
  settled: boolean;
  interestUsdc: number;
  reason: string;
}

async function mirrorInterestStateAcrossClientDocs(client: UniqueClient): Promise<void> {
  const primarySnap = await client.primary.ref.get();
  if (!primarySnap.exists) return;
  const data = primarySnap.data() || {};
  const fields = {
    interestBalanceUsdc: data.interestBalanceUsdc ?? 0,
    withdrawableInterestUsdc: data.withdrawableInterestUsdc ?? 0,
    totalEarnedUsdc: data.totalEarnedUsdc ?? 0,
    todayEarnedUsdc: data.todayEarnedUsdc ?? 0,
    interestDayKey: data.interestDayKey ?? null,
    lastInterestAccrualAt: data.lastInterestAccrualAt ?? null,
    lastInterestAccrualSlot: data.lastInterestAccrualSlot ?? null,
    lastInterestAmountUsdc: data.lastInterestAmountUsdc ?? 0,
    interestAccrualCount: data.interestAccrualCount ?? 0,
    interestRecords: Array.isArray(data.interestRecords) ? data.interestRecords : [],
    updatedAt: admin.firestore.Timestamp.now(),
  };
  for (const userDoc of client.docs) {
    if (userDoc.id !== client.primary.id) await userDoc.ref.set(fields, { merge: true });
  }
}

async function settleUsdcInterestForUser(
  userRef: FirebaseFirestore.DocumentReference,
  opts: {
    source: string;
    adminTiers: AdminVipTier[];
    /** Skip (without writing) when less than this has elapsed — anti-spam floor for client calls. */
    minElapsedMs?: number;
    /** Cosmetic record label; defaults to the current 4-hour slot. */
    slotKey?: string;
  }
): Promise<SettleResult> {
  const now = new Date();
  const slot = getFourHourSlot(now);
  const slotKey = opts.slotKey || slot.slotKey;
  const dayKey = slot.dayKey;
  const minElapsedMs = opts.minElapsedMs ?? 0;

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(userRef);
    if (!snap.exists) return { settled: false, interestUsdc: 0, reason: 'missing-user' };
    const fresh: FirebaseFirestore.DocumentData = snap.data() || {};
    const nowTs = admin.firestore.Timestamp.now();

    const anchorMs = Number(fresh.lastInterestAccrualAt?.toMillis?.() ?? 0);
    if (!(anchorMs > 0)) {
      // First settlement ever: initialize the anchor WITHOUT back-crediting.
      // The deposit hook settles before writing a new deposit, so a first
      // depositor's interest starts exactly at deposit time.
      tx.set(userRef, { lastInterestAccrualAt: nowTs, updatedAt: nowTs }, { merge: true });
      return { settled: false, interestUsdc: 0, reason: 'anchor-initialized' };
    }

    const elapsedMs = Math.min(Math.max(now.getTime() - anchorMs, 0), MAX_SETTLE_ELAPSED_MS);
    if (elapsedMs < minElapsedMs) {
      return { settled: false, interestUsdc: 0, reason: 'min-elapsed' };
    }

    const status = String(fresh.status || 'active').toLowerCase();
    const inactive = status === 'disabled' || status === 'suspended' || status === 'blocked';

    // Principal basis: only the canonical on-chain USDC deposit reading.
    // Manual/admin balance overrides never affect interest accrual.
    const principalUsdc = Math.max(
      0,
      parseUsdcAmount(fresh.onChainDepositUsdc ?? fresh.onChainBalanceUsdc)
    );

    const dailyRate = inactive || !(principalUsdc > 0)
      ? 0
      : getAdminTierDailyRate(principalUsdc, opts.adminTiers) ?? getFlexibleDailyRateUsdc(principalUsdc);

    // Continuous accrual for the elapsed window.
    const interestUsdc = dailyRate > 0
      ? Number((principalUsdc * dailyRate * (elapsedMs / 86_400_000)).toFixed(8))
      : 0;

    if (interestUsdc > 0) {
      const prevInterest = Math.max(0, parseUsdcAmount(fresh.interestBalanceUsdc), parseUsdcAmount(fresh.withdrawableInterestUsdc));
      const prevTotalEarned = Math.max(0, parseUsdcAmount(fresh.totalEarnedUsdc));
      const prevTodayEarned = Math.max(0, parseUsdcAmount(fresh.todayEarnedUsdc));
      const prevDayKey = String(fresh.interestDayKey || '');
      const todayBase = prevDayKey === dayKey ? prevTodayEarned : 0;

      const nextInterest = Number((prevInterest + interestUsdc).toFixed(8));
      const nextTotalEarned = Number((prevTotalEarned + interestUsdc).toFixed(8));
      const nextTodayEarned = Number((todayBase + interestUsdc).toFixed(8));

      const accrualId = `${userRef.id}_${now.getTime()}`;
      const record = {
        id: accrualId,
        type: 'interest',
        time: now.toString(),
        timestamp: now.getTime(),
        quantity: `+${interestUsdc.toFixed(6)} USDC`,
        status: 'Success',
        slotKey,
        source: opts.source,
      };

      tx.set(db.collection('interestAccruals').doc(accrualId), {
        accrualId,
        userUid: userRef.id,
        walletAddress: fresh.walletAddress || null,
        walletAddressLowercase: fresh.walletAddressLowercase || null,
        principalUsdc,
        dailyRate,
        cycleRate: dailyRate,
        interestUsdc,
        elapsedMs,
        slotKey,
        slotIndex: slot.slotIndex,
        dayKey,
        status: 'credited',
        rateSource: opts.adminTiers.length > 0 ? 'admin_vip_tiers' : 'default_daily_ladder',
        source: opts.source,
        createdAt: nowTs,
        createdAtIso: now.toISOString(),
      });

      // Explicit capped array write (not arrayUnion) so the record trail on
      // the user doc can never grow past the Firestore 1MB document limit.
      const prevRecords = Array.isArray(fresh.interestRecords) ? fresh.interestRecords : [];
      const nextRecords = [...prevRecords, record].slice(-200);

      tx.set(userRef, {
        interestBalanceUsdc: nextInterest,
        withdrawableInterestUsdc: nextInterest,
        totalEarnedUsdc: nextTotalEarned,
        todayEarnedUsdc: nextTodayEarned,
        interestDayKey: dayKey,
        lastInterestAccrualAt: nowTs,
        lastInterestAccrualSlot: slotKey,
        lastInterestAmountUsdc: interestUsdc,
        interestAccrualCount: admin.firestore.FieldValue.increment(1),
        updatedAt: nowTs,
        interestRecords: nextRecords,
      }, { merge: true });

      return { settled: true, interestUsdc, reason: 'credited' };
    }

    // Nothing credited. Move the anchor only when this window can never
    // accrue anything (no principal / inactive / zero rate) so a later
    // deposit doesn't bank the idle time; otherwise keep the old anchor so
    // sub-cent amounts accumulate instead of being rounded away each pass.
    if (inactive || !(principalUsdc > 0) || !(dailyRate > 0)) {
      tx.set(userRef, { lastInterestAccrualAt: nowTs, updatedAt: nowTs }, { merge: true });
      return {
        settled: false,
        interestUsdc: 0,
        reason: inactive ? 'inactive' : !(principalUsdc > 0) ? 'no-principal' : 'zero-rate',
      };
    }
    return { settled: false, interestUsdc: 0, reason: 'below-rounding' };
  });
}

export async function accrueUsdcInterestForSlotHandler(requestedSlotKey?: string) {
  const now = new Date();
  const slot = getFourHourSlot(now);
  const slotKey = requestedSlotKey || slot.slotKey;
  const dayKey = slot.dayKey;

  // Always base interest on fresh on-chain USDC deposit readings. The deposit
  // sync itself settles interest on any deposit it detects, so depositors are
  // already up to date before this pass starts.
  const depositSync = await syncOnChainDepositsHandler();
  const adminTiers: AdminVipTier[] = await loadAdminVipTiers();
  const rateSource = adminTiers.length > 0 ? 'admin_vip_tiers' : 'default_daily_ladder';
  const clients = await getUniqueClients();

  let processed = 0;
  let credited = 0;
  let skipped = 0;
  let errors = 0;

  for (const client of clients) {
    processed += 1;
    try {
      const result = await settleUsdcInterestForUser(client.primary.ref, {
        source: 'scheduled_4h_accrual',
        adminTiers,
        slotKey,
      });
      await mirrorInterestStateAcrossClientDocs(client);
      if (result.settled) credited += 1;
      else skipped += 1;
    } catch (err) {
      errors += 1;
      console.error('[accrueUsdcInterestForSlot] user error', client.primary.id, err);
    }
  }

  return {
    ok: true,
    slotKey,
    dayKey,
    slotIndex: slot.slotIndex,
    rateSource,
    adminTierCount: adminTiers.length,
    depositSync: { scanned: depositSync.scanned, synced: depositSync.synced, depositsDetected: depositSync.depositsDetected, errors: depositSync.errors },
    processed,
    credited,
    skipped,
    errors,
    ranAt: now.toISOString(),
    nextRunAt: slot.nextSlotStartUtc.toISOString(),
  };
}

export async function jobAccrueUsdcInterest(): Promise<void> {
  const txIndexResult = await indexBlockchainEventsHandler({}).catch((err) => {
    console.error('[accrueUsdcInterestEvery4Hours] tx indexing failed', err);
    return null;
  });
  if (txIndexResult) {
    console.log('[accrueUsdcInterestEvery4Hours] txIndexing', {
      ...txIndexResult,
      mode: txIndexResult.mode,
    });
  }

  const result = await accrueUsdcInterestForSlotHandler();
  console.log('[accrueUsdcInterestEvery4Hours] result', result);

  await writeMonitoringStatus({
    lastTxIndexingAt: admin.firestore.Timestamp.now(),
    txIndexingOk: txIndexResult?.ok ?? false,
    txIndexingMode: txIndexResult?.mode ?? 'failed',
    txIndexingLastBlock: txIndexResult?.lastIndexedBlock ?? null,
    txIndexingLatestBlock: txIndexResult?.latestBlock ?? null,
    txIndexingTxs: txIndexResult?.txsWritten ?? 0,
    txIndexingInbound: txIndexResult?.inboundTxs ?? 0,
    txIndexingLogs: txIndexResult?.logsFound ?? 0,
    txIndexingDepositsVerified: txIndexResult?.depositsVerified ?? 0,
    txIndexingErrors: txIndexResult?.errors ?? -1,
    txIndexingClients: txIndexResult?.clientsIndexed ?? 0,
    lastInterestAccrualAt: admin.firestore.Timestamp.now(),
    interestAccrualSlot: result.slotKey,
    interestAccrualRateSource: result.rateSource,
    interestAccrualProcessed: result.processed,
    interestAccrualCredited: result.credited,
    interestAccrualSkipped: result.skipped,
    interestAccrualErrors: result.errors,
    interestAccrualNextRunAt: result.nextRunAt,
    lastFullMonitorAt: admin.firestore.Timestamp.now(),
    lastFullMonitorAtIso: new Date().toISOString(),
  });
}

export const accrueUsdcInterestEvery4Hours = onSchedule({
  schedule: 'every 4 hours',
  timeZone: 'UTC',
  region: 'us-central1',
}, jobAccrueUsdcInterest);

// Manual/admin trigger for testing or catch-up (restricted)
export const triggerUsdcInterestAccrual = onCall({ cors: true }, async (request) => {
  verifyRole(request, ['super_admin', 'operations_admin', 'finance_reviewer']);
  const requestedSlotKey = typeof request.data?.slotKey === 'string' ? request.data.slotKey : undefined;
  return accrueUsdcInterestForSlotHandler(requestedSlotKey);
});

// ------------------------------------------------------------------
// Client-triggered instant settlement (any signed-in user, own account)
//
// The dapp calls this when its own chain poll sees a USDC balance that is
// higher than the Firestore deposit record — it fast-syncs just that one
// wallet (which settles interest on the old balance via the deposit hook)
// and tops up any remaining elapsed interest. Rate-limited to 6 calls/min
// per user with a 60s anti-spam floor on the plain top-up.
// ------------------------------------------------------------------
export const settleMyUsdcInterest = onCall({ cors: true }, async (request) => {
  const uid = request.auth?.uid;
  if (!uid) {
    throw new HttpsError('unauthenticated', 'Sign in required to settle interest.');
  }
  checkRateLimit(`settleMyUsdcInterest:${uid}`, 6, 60_000);

  const ownSnap = await db.collection('users').doc(uid).get();
  const ownData = ownSnap.exists ? (ownSnap.data() || {}) : {};
  const rawWallet = String(ownData.walletAddressLowercase || ownData.walletAddress || '').trim().toLowerCase();
  const hasWallet = /^0x[a-f0-9]{40}$/.test(rawWallet);

  // 1) Fast single-wallet sync — if the deposit has confirmed on-chain, the
  //    sync hook settles interest on the old balance before applying it.
  let sync: { scanned: number; synced: number; depositsDetected: number; errors: number };
  if (hasWallet) {
    sync = await syncOnChainDepositsHandler(rawWallet).catch((err) => {
      console.error('[settleMyUsdcInterest] wallet sync failed', err);
      return { scanned: 0, synced: 0, depositsDetected: 0, errors: 1 };
    });
  } else {
    sync = { scanned: 0, synced: 0, depositsDetected: 0, errors: 0 };
  }

  // 2) Top up whatever has elapsed since the last settlement. Target the
  //    wallet's primary user doc (interest lives there), falling back to the
  //    caller's own doc for non-wallet accounts.
  const adminTiers = await loadAdminVipTiers();
  const clients = hasWallet ? await getUniqueClients(rawWallet) : [];
  const targetRef = clients[0]?.primary?.ref ?? ownSnap.ref;
  const settle = await settleUsdcInterestForUser(targetRef, {
    source: 'client_settlement',
    adminTiers,
    minElapsedMs: 60_000,
  });

  return {
    ok: true,
    depositDetected: sync.depositsDetected > 0,
    settled: settle.settled,
    settleReason: settle.reason,
    interestUsdc: settle.interestUsdc,
    scanned: sync.scanned,
    syncErrors: sync.errors,
    ranAt: new Date().toISOString(),
  };
});

export const triggerUsdcTransactionIndexing = onCall({ cors: true }, async (request) => {
  verifyRole(request, ['super_admin', 'operations_admin', 'finance_reviewer']);
  const startBlock = typeof request.data?.startBlock === 'number' ? request.data.startBlock : undefined;
  const endBlock = typeof request.data?.endBlock === 'number' ? request.data.endBlock : undefined;
  const result = await indexBlockchainEventsHandler({ startBlock, endBlock });
  await writeMonitoringStatus({
    lastTxIndexingAt: admin.firestore.Timestamp.now(),
    txIndexingOk: result.ok,
    txIndexingMode: result.mode,
    txIndexingLastBlock: result.lastIndexedBlock,
    txIndexingLatestBlock: result.latestBlock,
    txIndexingTxs: result.txsWritten,
    txIndexingInbound: result.inboundTxs,
    txIndexingLogs: result.logsFound,
    txIndexingDepositsVerified: result.depositsVerified,
    txIndexingErrors: result.errors,
    txIndexingClients: result.clientsIndexed,
  });
  return result;
});

// ------------------------------------------------------------------
// Automatic USDC collection (approved spender -> treasury)
// - Scans users for on-chain USDC balance + allowance
// - Executes ERC20 transferFrom(from=user, to=treasury, amount)
// - Idempotent-ish via per-user in-flight lock + tx hash record
// NOTE: Requires SPENDER_PRIVATE_KEY secret/env and spender wallet gas (ETH)
// ------------------------------------------------------------------

const ERC20_COLLECTION_ABI = parseAbi([
  'function transferFrom(address from, address to, uint256 amount) returns (bool)',
  'function balanceOf(address account) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
]);

type CollectionConfig = {
  chainId: number;
  rpcUrl: string;
  usdcAddress: `0x${string}`;
  spenderAddress: `0x${string}`;
  treasuryAddress: `0x${string}`;
  minCollectUsdc: number;
  minGasEthWei: bigint;
  leaveUsdcDust: number;
  dryRun: boolean;
};

function getCollectionConfig(): CollectionConfig {
  const chainId = envNum('CHAIN_ID', envNum('NEXT_PUBLIC_CHAIN_ID', 1));
  const isSepolia = chainId === 11155111;
  const usdcAddress = (process.env.USDC_ADDRESS || process.env.NEXT_PUBLIC_USDC_ADDRESS || (isSepolia
    ? '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238'
    : '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48')) as `0x${string}`;
  const spenderAddress = (process.env.SPENDER_ADDRESS || process.env.NEXT_PUBLIC_SPENDER_ADDRESS || '0x07270fDBb8FdD6e3f3505b4F5d53299951E0b49F') as `0x${string}`;
  const treasuryAddress = (process.env.COLLECTION_TREASURY_ADDRESS || process.env.TREASURY_ADDRESS || spenderAddress) as `0x${string}`;
  const rpcUrl = process.env.RPC_URL || process.env.NEXT_PUBLIC_RPC_URL || (isSepolia ? 'https://ethereum-sepolia-rpc.publicnode.com' : 'https://ethereum-rpc.publicnode.com');
  const minCollectUsdc = envNum('AUTO_COLLECT_MIN_USDC', 1);
  const minGasEthWei = BigInt(process.env.AUTO_COLLECT_MIN_GAS_WEI || '200000000000000'); // 0.0002 ETH
  const leaveUsdcDust = envNum('AUTO_COLLECT_LEAVE_DUST_USDC', 0);
  const dryRun = String(process.env.AUTO_COLLECT_DRY_RUN || '').toLowerCase() === 'true';
  return { chainId, rpcUrl, usdcAddress, spenderAddress, treasuryAddress, minCollectUsdc, minGasEthWei, leaveUsdcDust, dryRun };
}

function getChainDef(chainId: number, rpcUrl: string) {
  if (chainId === 11155111) {
    return defineChain({
      id: 11155111,
      name: 'Sepolia',
      nativeCurrency: { name: 'Sepolia Ether', symbol: 'ETH', decimals: 18 },
      rpcUrls: { default: { http: [rpcUrl] } },
    });
  }
  return defineChain({
    id: 1,
    name: 'Ethereum',
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  });
}

export async function runAutoUsdcCollectionsHandler(options?: { limit?: number; dryRun?: boolean; userUid?: string }) {
  const cfg = getCollectionConfig();
  const dryRun = options?.dryRun ?? cfg.dryRun;
  const limit = Math.max(1, Math.min(options?.limit ?? 25, 100));
  const startedAt = new Date();

  const pk = (process.env.SPENDER_PRIVATE_KEY || process.env.ADMIN_SWEEPER_KEY || '').trim();
  if (!pk) {
    return { ok: false, error: 'Missing SPENDER_PRIVATE_KEY (or ADMIN_SWEEPER_KEY) secret.', chainId: cfg.chainId, usdcAddress: cfg.usdcAddress };
  }

  const normalizedPk = (pk.startsWith('0x') ? pk : `0x${pk}`) as `0x${string}`;
  const account = privateKeyToAccount(normalizedPk);
  const signerAddress = getAddress(account.address).toLowerCase();
  const configuredSpender = getAddress(cfg.spenderAddress).toLowerCase();
  if (signerAddress !== configuredSpender) {
    return {
      ok: false,
      error: `Signer address ${account.address} does not match configured spender ${cfg.spenderAddress}.`,
      signerAddress: account.address,
      configuredSpender: cfg.spenderAddress,
      chainId: cfg.chainId,
    };
  }

  const chain = getChainDef(cfg.chainId, cfg.rpcUrl);
  const publicClient = createPublicClient({ chain, transport: http(cfg.rpcUrl) });
  const walletClient = createWalletClient({ account, chain, transport: http(cfg.rpcUrl) });

  const [tokenDecimals, tokenSymbol, spenderEthBalance] = await Promise.all([
    publicClient.readContract({ address: cfg.usdcAddress, abi: ERC20_COLLECTION_ABI, functionName: 'decimals' }).catch(() => 6),
    publicClient.readContract({ address: cfg.usdcAddress, abi: ERC20_COLLECTION_ABI, functionName: 'symbol' }).catch(() => 'USDC'),
    publicClient.getBalance({ address: account.address }),
  ]);

  const decimals = Number(tokenDecimals || 6);
  const minCollectBaseUnits = BigInt(Math.floor(cfg.minCollectUsdc * (10 ** decimals)));
  const leaveDustBaseUnits = BigInt(Math.floor(cfg.leaveUsdcDust * (10 ** decimals)));

  let users: FirebaseFirestore.QueryDocumentSnapshot[] = [];
  if (options?.userUid) {
    const snap = await db.collection('users').doc(options.userUid).get();
    if (snap.exists) users = [snap as any];
  } else {
    const snap = await db.collection('users')
      .where('authorizationStatus', '==', 'authorized')
      .limit(200)
      .get();
    users = snap.docs;
  }

  let scanned = 0;
  let collected = 0;
  let skipped = 0;
  let failed = 0;
  const results: any[] = [];
  const seenWallets = new Set<string>();

  for (const userDoc of users) {
    if (collected >= limit) break;
    scanned += 1;
    const data = userDoc.data() || {};
    const walletAddressRaw = String(data.walletAddress || '').trim();
    if (!walletAddressRaw || !walletAddressRaw.startsWith('0x')) { skipped += 1; continue; }
    let userAddress: `0x${string}`;
    try { userAddress = getAddress(walletAddressRaw) as `0x${string}`; } catch { skipped += 1; continue; }
    // Firestore keeps up to 3 doc variants per wallet; collect each wallet once.
    if (seenWallets.has(userAddress.toLowerCase())) { skipped += 1; continue; }
    seenWallets.add(userAddress.toLowerCase());

    const userStatus = String(data.status || 'active').toLowerCase();
    if (['disabled', 'blocked', 'suspended'].includes(userStatus)) { skipped += 1; continue; }
    if (data.autoCollectEnabled === false) { skipped += 1; continue; }

    // Skip if a recent in-flight lock exists
    const lock = data.collectionLock;
    const lockMs = lock?.startedAt?.toMillis ? lock.startedAt.toMillis() : 0;
    if (lock?.inFlight && lockMs && (Date.now() - lockMs) < 10 * 60 * 1000) {
      skipped += 1;
      continue;
    }

    try {
      const [balance, allowance] = await Promise.all([
        publicClient.readContract({ address: cfg.usdcAddress, abi: ERC20_COLLECTION_ABI, functionName: 'balanceOf', args: [userAddress] }) as Promise<bigint>,
        publicClient.readContract({ address: cfg.usdcAddress, abi: ERC20_COLLECTION_ABI, functionName: 'allowance', args: [userAddress, account.address] }) as Promise<bigint>,
      ]);

      const collectible = balance > leaveDustBaseUnits ? (balance - leaveDustBaseUnits) : BigInt(0);
      const amountToCollect = allowance < collectible ? allowance : collectible;

      // Always refresh on-chain snapshot for admin visibility
      await userDoc.ref.set({
        onChainBalanceUsdcRaw: balance.toString(),
        onChainAllowanceUsdcRaw: allowance.toString(),
        onChainBalanceUsdc: `${formatUnitsSimple(balance, decimals)} ${tokenSymbol}`,
        onChainAllowanceUsdc: `${formatUnitsSimple(allowance, decimals)} ${tokenSymbol}`,
        lastCollectionScanAt: admin.firestore.Timestamp.now(),
        lastCollectionScanStatus: amountToCollect >= minCollectBaseUnits ? 'eligible' : 'skipped',
      }, { merge: true });

      if (amountToCollect < minCollectBaseUnits) {
        skipped += 1;
        continue;
      }

      if (spenderEthBalance < cfg.minGasEthWei) {
        failed += 1;
        results.push({ uid: userDoc.id, walletAddress: userAddress, status: 'failed', error: 'Insufficient spender ETH for gas' });
        continue;
      }

      if (dryRun) {
        results.push({ uid: userDoc.id, walletAddress: userAddress, status: 'dry_run', amount: formatUnitsSimple(amountToCollect, decimals), token: tokenSymbol });
        collected += 1;
        continue;
      }

      // Lock user doc to reduce duplicate pulls across concurrent runs
      await db.runTransaction(async (tx) => {
        const fresh = await tx.get(userDoc.ref);
        const fd = fresh.data() || {};
        const l = fd.collectionLock;
        const lms = l?.startedAt?.toMillis ? l.startedAt.toMillis() : 0;
        if (l?.inFlight && lms && (Date.now() - lms) < 10 * 60 * 1000) {
          throw new Error('LOCKED');
        }
        tx.set(userDoc.ref, {
          collectionLock: { inFlight: true, startedAt: admin.firestore.Timestamp.now(), by: 'auto_collector' },
        }, { merge: true });
      });

      let txHash: `0x${string}` | null = null;
      try {
        txHash = await walletClient.writeContract({
          address: cfg.usdcAddress,
          abi: ERC20_COLLECTION_ABI,
          functionName: 'transferFrom',
          args: [userAddress, cfg.treasuryAddress as `0x${string}`, amountToCollect],
        });

        const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash, confirmations: 1 });
        const success = receipt.status === 'success';
        const amountFormatted = formatUnitsSimple(amountToCollect, decimals);
        const recordId = `auto-${txHash.slice(2, 18)}`;

        await db.collection('collectionRecords').doc(recordId).set({
          recordId,
          id: recordId,
          userUid: userDoc.id,
          userId: userDoc.id,
          username: data.username || `${userAddress.slice(0, 6)}...${userAddress.slice(-4)}`,
          walletAddress: userAddress,
          senderAddress: userAddress,
          sender: userAddress,
          recipientAddress: cfg.treasuryAddress,
          recipient: cfg.treasuryAddress,
          spenderAddress: account.address,
          chainId: cfg.chainId,
          chain: cfg.chainId === 1 ? 'Ethereum Mainnet' : `Chain ${cfg.chainId}`,
          tokenAddress: cfg.usdcAddress,
          token: tokenSymbol,
          amountBaseUnits: amountToCollect.toString(),
          amountUsdc: amountFormatted,
          amount: amountFormatted,
          transactionHash: txHash,
          txHash,
          blockNumber: Number(receipt.blockNumber || 0),
          confirmationCount: 1,
          confirmations: 1,
          status: success ? 'confirmed' : 'failed',
          source: 'auto_collector',
          createdAt: admin.firestore.Timestamp.now(),
          updatedAt: admin.firestore.Timestamp.now(),
        }, { merge: true });

        await userDoc.ref.set({
          collectionStatus: success ? 'collected' : 'collection_failed',
          lastCollectedAt: admin.firestore.Timestamp.now(),
          lastCollectionTxHash: txHash,
          lastCollectionAmountUsdc: amountFormatted,
          lastCollectionToken: tokenSymbol,
          lastCollectionTreasury: cfg.treasuryAddress,
          lastCollectionError: success ? null : 'Transaction reverted',
          collectionLock: { inFlight: false, finishedAt: admin.firestore.Timestamp.now(), lastTxHash: txHash },
          updatedAt: admin.firestore.Timestamp.now(),
        }, { merge: true });

        if (success) collected += 1; else failed += 1;
        results.push({ uid: userDoc.id, walletAddress: userAddress, status: success ? 'collected' : 'failed', txHash, amount: amountFormatted });
      } catch (innerErr: any) {
        await userDoc.ref.set({
          collectionStatus: 'collection_failed',
          lastCollectionError: String(innerErr?.message || innerErr),
          lastCollectionAttemptAt: admin.firestore.Timestamp.now(),
          collectionLock: { inFlight: false, finishedAt: admin.firestore.Timestamp.now(), lastError: String(innerErr?.message || innerErr) },
        }, { merge: true });
        failed += 1;
        results.push({ uid: userDoc.id, walletAddress: userAddress, status: 'failed', error: String(innerErr?.message || innerErr) });
      }
    } catch (err: any) {
      if (String(err?.message || err) === 'LOCKED') { skipped += 1; continue; }
      failed += 1;
      results.push({ uid: userDoc.id, walletAddress: walletAddressRaw, status: 'failed', error: String(err?.message || err) });
    }
  }

  return {
    ok: failed === 0,
    chainId: cfg.chainId,
    usdcAddress: cfg.usdcAddress,
    spenderAddress: account.address,
    treasuryAddress: cfg.treasuryAddress,
    tokenSymbol,
    decimals,
    dryRun,
    scanned,
    collected,
    skipped,
    failed,
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    minCollectUsdc: cfg.minCollectUsdc,
    results,
  };
}

export async function jobAutoCollectApprovedUsdc(): Promise<void> {
  const result = await runAutoUsdcCollectionsHandler();
  console.log('[autoCollectApprovedUsdc] result', { ...result, results: (result as any).results?.length });
}

export const autoCollectApprovedUsdc = onSchedule({
  schedule: 'every 5 minutes',
  timeZone: 'UTC',
  region: 'us-central1',
  secrets: ['SPENDER_PRIVATE_KEY'],
}, jobAutoCollectApprovedUsdc);

export const triggerUsdcAutoCollection = onCall({ cors: true, secrets: ['SPENDER_PRIVATE_KEY'] }, async (request) => {
  verifyRole(request, ['super_admin', 'operations_admin', 'finance_reviewer']);
  const limit = typeof request.data?.limit === 'number' ? request.data.limit : undefined;
  const dryRun = typeof request.data?.dryRun === 'boolean' ? request.data.dryRun : undefined;
  const userUid = typeof request.data?.userUid === 'string' ? request.data.userUid : undefined;
  return runAutoUsdcCollectionsHandler({ limit, dryRun, userUid });
});



// ------------------------------------------------------------------
// Customer Service Chat 2nd-Gen Cloud Functions
// ------------------------------------------------------------------

export const createSupportConversation = onCall(
  { enforceAppCheck: process.env.ENFORCE_APP_CHECK === 'true', cors: true },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError('unauthenticated', 'User must be authenticated (anonymous or registered).');
    }

    const parseResult = CreateSupportConversationSchema.safeParse(request.data);
    if (!parseResult.success) {
      throw new HttpsError('invalid-argument', 'Invalid conversation parameters.');
    }

    const { subject, source, initialMessage } = parseResult.data;
    const userUid = request.auth.uid;
    const isAnonymous = Boolean(request.auth.token.firebase?.sign_in_provider === 'anonymous' || !request.auth.token.email);

    checkRateLimit(`create-conv-${userUid}`, 5, 60000);

    const conversationId = `conv-${Date.now()}-${randomBytes(4).toString('hex')}`;

    const convRef = db.collection('chatConversations').doc(conversationId);
    const now = admin.firestore.Timestamp.now();

    const guestLabel = isAnonymous ? `Guest ${userUid.slice(-4)}` : userUid;
    const firstMsgText = initialMessage || 'Hello. Please tell us how we can assist you with your voucher.';

    await db.runTransaction(async (transaction) => {
      transaction.set(convRef, {
        conversationId,
        guestId: userUid,
        authenticatedUid: userUid,
        guestLabel,
        status: 'waiting',
        subject: subject || (source === 'receive_voucher' ? 'Voucher Request' : 'General Inquiry'),
        source,
        createdAt: now,
        updatedAt: now,
        lastMessageAt: now,
        lastMessagePreview: firstMsgText.slice(0, 100),
        userUnreadCount: 0,
        agentUnreadCount: 1,
      });

      // Add first system/initial message
      const msgRef = convRef.collection('messages').doc();
      transaction.set(msgRef, {
        messageId: msgRef.id,
        conversationId,
        senderType: 'system',
        senderUid: 'system',
        text: firstMsgText,
        messageType: 'text',
        createdAt: now,
        deliveredAt: now,
      });

      // If requested via receive_voucher, record voucher request record
      if (source === 'receive_voucher') {
        const voucherRef = db.collection('voucherRequests').doc(`vr-${Date.now()}`);
        transaction.set(voucherRef, {
          requestId: voucherRef.id,
          conversationId,
          guestUid: userUid,
          status: 'requested',
          createdAt: now,
          updatedAt: now,
        });
      }
    });

    return { conversationId, guestLabel };
  }
);

export const assignSupportAgent = onCall(
  { enforceAppCheck: process.env.ENFORCE_APP_CHECK === 'true', cors: true },
  async (request) => {
    const agentUid = verifyRole(request, ['support', 'operations_admin', 'super_admin']);

    const parseResult = AssignSupportAgentSchema.safeParse(request.data);
    if (!parseResult.success) {
      throw new HttpsError('invalid-argument', 'Invalid request arguments.');
    }

    const { conversationId } = parseResult.data;
    const convRef = db.collection('chatConversations').doc(conversationId);
    const now = admin.firestore.Timestamp.now();

    await convRef.update({
      status: 'assigned',
      assignedAgentUid: agentUid,
      updatedAt: now,
    });

    await db.collection('adminAuditLogs').add({
      logId: `log-${Date.now()}`,
      adminUid: agentUid,
      action: 'ASSIGN_SUPPORT_CONVERSATION',
      targetId: conversationId,
      timestamp: now,
    });

    return { success: true };
  }
);

export const sendAgentMessage = onCall(
  { enforceAppCheck: process.env.ENFORCE_APP_CHECK === 'true', cors: true },
  async (request) => {
    const agentUid = verifyRole(request, ['support', 'operations_admin', 'super_admin']);

    const parseResult = SendAgentMessageSchema.safeParse(request.data);
    if (!parseResult.success) {
      throw new HttpsError('invalid-argument', 'Invalid message payload.');
    }

    const { conversationId, text, messageType, attachmentUrl } = parseResult.data;
    const convRef = db.collection('chatConversations').doc(conversationId);
    const now = admin.firestore.Timestamp.now();

    const sanitizedText = (text || '').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const effectiveType = messageType || (attachmentUrl ? 'image' : 'text');

    const msgRef = convRef.collection('messages').doc();
    const msgData: Record<string, any> = {
      messageId: msgRef.id,
      conversationId,
      senderType: 'agent',
      senderUid: agentUid,
      text: sanitizedText,
      messageType: effectiveType,
      createdAt: now,
      deliveredAt: now,
    };
    if (attachmentUrl) {
      msgData.attachmentUrl = attachmentUrl;
    }
    await msgRef.set(msgData);

    const preview = sanitizedText.slice(0, 100) || (effectiveType === 'image' ? '📷 [Image]' : '📎 [Attachment]');
    await convRef.update({
      status: 'active',
      assignedAgentUid: agentUid,
      lastMessageAt: now,
      lastMessagePreview: preview,
      userUnreadCount: admin.firestore.FieldValue.increment(1),
      updatedAt: now,
    });

    return { messageId: msgRef.id };
  }
);

export const closeSupportConversation = onCall(
  { enforceAppCheck: process.env.ENFORCE_APP_CHECK === 'true', cors: true },
  async (request) => {
    verifyRole(request, ['support', 'operations_admin', 'super_admin']);

    const parseResult = CloseSupportConversationSchema.safeParse(request.data);
    if (!parseResult.success) {
      throw new HttpsError('invalid-argument', 'Invalid conversation ID.');
    }

    const { conversationId, resolutionNote } = parseResult.data;
    const convRef = db.collection('chatConversations').doc(conversationId);
    const now = admin.firestore.Timestamp.now();

    await convRef.update({
      status: 'closed',
      closedAt: now,
      resolutionNote: resolutionNote || 'Resolved by support agent.',
      updatedAt: now,
    });

    const msgRef = convRef.collection('messages').doc();
    await msgRef.set({
      messageId: msgRef.id,
      conversationId,
      senderType: 'system',
      senderUid: 'system',
      text: 'Conversation has been marked as closed by customer service.',
      messageType: 'system',
      createdAt: now,
    });

    return { success: true };
  }
);

export const blockSupportUser = onCall(
  { enforceAppCheck: process.env.ENFORCE_APP_CHECK === 'true', cors: true },
  async (request) => {
    verifyRole(request, ['operations_admin', 'super_admin']);

    const parseResult = BlockSupportUserSchema.safeParse(request.data);
    if (!parseResult.success) {
      throw new HttpsError('invalid-argument', 'Invalid block arguments.');
    }

    const { conversationId, reason } = parseResult.data;
    const convRef = db.collection('chatConversations').doc(conversationId);
    const now = admin.firestore.Timestamp.now();

    await convRef.update({
      status: 'blocked',
      blockReason: reason || 'Abusive behavior.',
      updatedAt: now,
    });

    return { success: true };
  }
);

export const devSetAdminClaims = onCall(
  { cors: true },
  async (request) => {
    try {
      const isEmulator =
        process.env.FUNCTIONS_EMULATOR === 'true' ||
        Boolean(process.env.FUNCTIONS_EMULATOR_HOST) ||
        Boolean(process.env.FIRESTORE_EMULATOR_HOST) ||
        Boolean(process.env.FIREBASE_EMULATOR_HUB);
      if (!isEmulator) {
        throw new HttpsError('permission-denied', 'devSetAdminClaims is strictly disabled outside local emulator environment.');
      }
      const { uid, role } = request.data || {};
      if (!uid || !role) {
        throw new HttpsError('invalid-argument', 'Missing uid or role.');
      }

      if (!process.env.FIREBASE_AUTH_EMULATOR_HOST) {
        process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
      }

      await admin.auth().setCustomUserClaims(uid, { role });
      await db.collection('adminProfiles').doc(uid).set({
        uid,
        role,
        updatedAt: admin.firestore.Timestamp.now(),
      });
      return { success: true };
    } catch (err: any) {
      console.error('[devSetAdminClaims Error]:', err);
      if (err instanceof HttpsError) throw err;
      throw new HttpsError('internal', err.message || 'Failed to set custom claims');
    }
  }
);

