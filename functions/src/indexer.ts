import * as admin from 'firebase-admin';
import { z } from 'zod';
import { parseAbiItem } from 'viem';
import {
  getChainSettings,
  createChainPublicClient,
  getUniqueClients,
  envNum,
} from './chain';

const db = admin.firestore();

const BlockRangeSchema = z.object({
  startBlock: z.number().int().nonnegative(),
  endBlock: z.number().int().positive(),
});

const TRANSFER_EVENT = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)');
const CONFIRMATIONS_REQUIRED = 12;
const MAX_RANGE_PER_BATCH = 2000;
const MAX_BATCHES_CURSOR_RUN = 5;
const MAX_BATCHES_EXPLICIT_RUN = 50;
const DEFAULT_LOOKBACK_BLOCKS = 2000;
const VERIFY_WINDOW_MS = 48 * 60 * 60 * 1000;
const CURSOR_DOC = 'usdcTransferIndexer';

export interface IndexingResult {
  ok: boolean;
  mode: 'cursor' | 'explicit-range';
  chainId: number;
  tokenAddress: string;
  latestBlock: number;
  safeHead: number;
  fromBlock: number | null;
  toBlock: number | null;
  nextStartBlock: number | null;
  batchesRun: number;
  logsFound: number;
  txsWritten: number;
  inboundTxs: number;
  outboundTxs: number;
  depositsVerified: number;
  errors: number;
  lastIndexedBlock: number | null;
  clientsIndexed: number;
  ranAt: string;
}

function topicToAddress(topic: string): string {
  return `0x${topic.slice(-40).toLowerCase()}`;
}

async function withRetry<T>(fn: () => Promise<T>, attempts = 3, baseDelayMs = 1000): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (i < attempts - 1) {
        await new Promise((resolve) => setTimeout(resolve, baseDelayMs * 2 ** i));
      }
    }
  }
  throw lastErr;
}

async function readCursor(): Promise<number | null> {
  try {
    const snap = await db.collection('systemConfig').doc(CURSOR_DOC).get();
    if (!snap.exists) return null;
    const value = Number(snap.data()?.lastIndexedBlock);
    return Number.isFinite(value) && value >= 0 ? value : null;
  } catch (err) {
    console.error('[indexer] failed to read cursor', err);
    return null;
  }
}

async function writeCursor(blockNumber: number): Promise<void> {
  await db.collection('systemConfig').doc(CURSOR_DOC).set({
    lastIndexedBlock: blockNumber,
    updatedAt: admin.firestore.Timestamp.now(),
    updatedAtIso: new Date().toISOString(),
  }, { merge: true });
}

function parseTransferLog(log: {
  topics: readonly string[];
  data: string;
  args?: { from?: unknown; to?: unknown; value?: unknown };
}): { from: string; to: string; value: bigint } | null {
  if (log.args && typeof log.args.from === 'string' && typeof log.args.to === 'string' && typeof log.args.value === 'bigint') {
    return {
      from: log.args.from.toLowerCase(),
      to: log.args.to.toLowerCase(),
      value: log.args.value,
    };
  }
  if (log.topics.length < 3) return null;
  try {
    const value = BigInt(log.data);
    if (!Number.isFinite(Number(value))) return null;
    return {
      from: topicToAddress(log.topics[1]),
      to: topicToAddress(log.topics[2]),
      value,
    };
  } catch {
    return null;
  }
}

async function verifyDepositEvents(
  walletLowercase: string,
  transactionHashes: string[],
  maxBlockNumber: number
): Promise<number> {
  if (transactionHashes.length === 0) return 0;
  const snap = await db
    .collection('depositEvents')
    .where('walletAddressLowercase', '==', walletLowercase)
    .limit(100)
    .get();

  const cutoffMs = Date.now() - VERIFY_WINDOW_MS;
  const hashes = transactionHashes.slice(0, 25);
  let verified = 0;

  for (const doc of snap.docs) {
    const data = doc.data() || {};
    if (data.status !== 'detected') continue;
    const detectedAt = data.detectedAt instanceof admin.firestore.Timestamp ? data.detectedAt.toMillis() : 0;
    if (detectedAt && detectedAt < cutoffMs) continue;

    await doc.ref.set({
      status: 'verified',
      verifiedAt: admin.firestore.Timestamp.now(),
      verifiedAtIso: new Date().toISOString(),
      verifiedBlockNumber: maxBlockNumber,
      verifiedTransactionHashes: admin.firestore.FieldValue.arrayUnion(...hashes),
    }, { merge: true });
    verified += 1;
  }

  return verified;
}

export async function indexBlockchainEventsHandler(data: any = {}): Promise<IndexingResult> {
  const settings = getChainSettings();
  const publicClient = createChainPublicClient(settings);
  const now = new Date();

  const parsedRange = BlockRangeSchema.safeParse(data);
  const mode: IndexingResult['mode'] = parsedRange.success ? 'explicit-range' : 'cursor';

  const clients = await getUniqueClients();
  const walletMap = new Map<string, { userUid: string; walletAddress: string }>();
  for (const client of clients) {
    walletMap.set(client.lowercase, {
      userUid: client.primary.id,
      walletAddress: client.walletAddress,
    });
  }

  const latestBlock = Number(await withRetry(() => publicClient.getBlockNumber()));
  const safeHead = Math.max(0, latestBlock - CONFIRMATIONS_REQUIRED);

  let cursorBlock: number | null = null;
  let batchesToRun = MAX_BATCHES_CURSOR_RUN;

  if (mode === 'explicit-range') {
    batchesToRun = MAX_BATCHES_EXPLICIT_RUN;
  } else {
    cursorBlock = await readCursor();
    if (cursorBlock === null) {
      const envStart = envNum('INDEXER_START_BLOCK', -1);
      cursorBlock = envStart >= 0 ? envStart - 1 : Math.max(0, safeHead - DEFAULT_LOOKBACK_BLOCKS) - 1;
    }
  }

  const explicitStart = mode === 'explicit-range' && parsedRange.success ? parsedRange.data.startBlock : null;
  const explicitEnd = mode === 'explicit-range' && parsedRange.success
    ? Math.min(parsedRange.data.endBlock, latestBlock)
    : null;

  let fromBlock = mode === 'explicit-range' && explicitStart !== null ? explicitStart : (cursorBlock ?? 0) + 1;
  const initialFromBlock = fromBlock;
  let toBlock: number | null = null;
  let batchesRun = 0;
  let logsFound = 0;
  let txsWritten = 0;
  let inboundTxs = 0;
  let outboundTxs = 0;
  let errors = 0;

  const walletAddresses = Array.from(walletMap.keys()) as `0x${string}`[];
  const decimals = 6;

  const inboundByWallet = new Map<string, { hashes: Set<string>; maxBlock: number }>();
  const outboundByWallet = new Map<string, { hashes: Set<string>; maxBlock: number }>();

  if (walletAddresses.length === 0) {
    return {
      ok: true,
      mode,
      chainId: settings.chainId,
      tokenAddress: settings.usdcAddress,
      latestBlock,
      safeHead,
      fromBlock: null,
      toBlock: null,
      nextStartBlock: null,
      batchesRun: 0,
      logsFound: 0,
      txsWritten: 0,
      inboundTxs: 0,
      outboundTxs: 0,
      depositsVerified: 0,
      errors: 0,
      lastIndexedBlock: mode === 'cursor' ? cursorBlock : null,
      clientsIndexed: 0,
      ranAt: now.toISOString(),
    };
  }

  while (batchesRun < batchesToRun && fromBlock <= safeHead) {
    let batchEnd = Math.min(fromBlock + MAX_RANGE_PER_BATCH - 1, safeHead);
    if (mode === 'explicit-range' && explicitEnd !== null) {
      batchEnd = Math.min(batchEnd, explicitEnd);
    }
    if (batchEnd < fromBlock) break;

    try {
      const [inboundLogs, outboundLogs] = await Promise.all([
        withRetry(() => publicClient.getLogs({
          address: settings.usdcAddress,
          event: TRANSFER_EVENT,
          args: { to: walletAddresses },
          fromBlock: BigInt(fromBlock),
          toBlock: BigInt(batchEnd),
        })),
        withRetry(() => publicClient.getLogs({
          address: settings.usdcAddress,
          event: TRANSFER_EVENT,
          args: { from: walletAddresses },
          fromBlock: BigInt(fromBlock),
          toBlock: BigInt(batchEnd),
        })),
      ]);

      const seen = new Set<string>();
      const allLogs = [...inboundLogs, ...outboundLogs];

      for (const log of allLogs) {
        const dedupeProbe = `${log.transactionHash}-${log.logIndex}`;
        if (seen.has(dedupeProbe)) continue;
        seen.add(dedupeProbe);
        logsFound += 1;

        const parsedLog = parseTransferLog(log);
        if (!parsedLog) continue;

        const blockNumber = Number(log.blockNumber);
        const confirmations = Math.max(0, latestBlock - blockNumber);
        const amountBaseUnits = parsedLog.value.toString();
        const amountUsdc = Number(parsedLog.value) / 10 ** decimals;

        const sides: Array<{ direction: 'in' | 'out'; owner: { userUid: string; walletAddress: string }; counterparty: string }> = [];

        const inboundOwner = walletMap.get(parsedLog.to);
        if (inboundOwner) {
          sides.push({ direction: 'in', owner: inboundOwner, counterparty: parsedLog.from });
        }
        const outboundOwner = walletMap.get(parsedLog.from);
        if (outboundOwner && outboundOwner.userUid !== inboundOwner?.userUid) {
          sides.push({ direction: 'out', owner: outboundOwner, counterparty: parsedLog.to });
        }

        for (const side of sides) {
          const recordId = side.direction === 'in'
            ? `${settings.chainId}-${log.transactionHash}-${log.logIndex}`
            : `${settings.chainId}-${log.transactionHash}-${log.logIndex}-out`;
          const recordRef = db.collection('usdcTransactions').doc(recordId);

          try {
            const created = await db.runTransaction(async (tx) => {
              const existing = await tx.get(recordRef);
              if (existing.exists) return false;

              tx.set(recordRef, {
                recordId,
                userUid: side.owner.userUid,
                walletAddress: side.owner.walletAddress,
                walletAddressLowercase: side.owner.walletAddress.toLowerCase(),
                direction: side.direction,
                counterpartyAddress: side.counterparty,
                chainId: settings.chainId,
                tokenAddress: settings.usdcAddress,
                amountBaseUnits,
                amountUsdc: Number(amountUsdc.toFixed(6)),
                transactionHash: log.transactionHash,
                logIndex: Number(log.logIndex),
                blockNumber,
                confirmationCount: confirmations,
                status: confirmations >= CONFIRMATIONS_REQUIRED ? 'confirmed' : 'pending',
                createdAt: admin.firestore.Timestamp.now(),
                createdAtIso: now.toISOString(),
              });
              return true;
            });
            if (created) {
              txsWritten += 1;
              if (side.direction === 'in') inboundTxs += 1;
              else outboundTxs += 1;
            }

            const bucket = side.direction === 'in' ? inboundByWallet : outboundByWallet;
            const key = side.owner.walletAddress.toLowerCase();
            const entry = bucket.get(key) || { hashes: new Set<string>(), maxBlock: 0 };
            entry.hashes.add(log.transactionHash);
            entry.maxBlock = Math.max(entry.maxBlock, blockNumber);
            bucket.set(key, entry);
          } catch (err) {
            errors += 1;
            console.error('[indexer] failed to write transfer record', recordId, err);
          }
        }
      }

      batchesRun += 1;
      toBlock = batchEnd;
      fromBlock = batchEnd + 1;

      if (mode === 'explicit-range' && explicitEnd !== null && batchEnd >= explicitEnd) break;
    } catch (err) {
      errors += 1;
      console.error('[indexer] getLogs failed for range', fromBlock, batchEnd, err);
      break;
    }
  }

  let depositsVerified = 0;
  for (const [wallet, entry] of inboundByWallet) {
    try {
      depositsVerified += await verifyDepositEvents(wallet, Array.from(entry.hashes), entry.maxBlock);
    } catch (err) {
      errors += 1;
      console.error('[indexer] deposit verification failed', wallet, err);
    }
  }

  let lastIndexedBlock: number | null = null;
  if (mode === 'cursor' && toBlock !== null) {
    try {
      await writeCursor(toBlock);
      lastIndexedBlock = toBlock;
    } catch (err) {
      errors += 1;
      console.error('[indexer] failed to persist cursor', err);
    }
  } else if (mode === 'cursor') {
    lastIndexedBlock = cursorBlock;
  }

  const fullyCaughtUp = toBlock !== null && toBlock >= safeHead;
  const nextStartBlock = mode === 'explicit-range'
    ? (toBlock !== null && toBlock < (explicitEnd ?? toBlock) ? toBlock + 1 : null)
    : (fullyCaughtUp ? null : (toBlock !== null ? toBlock + 1 : initialFromBlock));

  return {
    ok: errors === 0,
    mode,
    chainId: settings.chainId,
    tokenAddress: settings.usdcAddress,
    latestBlock,
    safeHead,
    fromBlock: initialFromBlock,
    toBlock,
    nextStartBlock,
    batchesRun,
    logsFound,
    txsWritten,
    inboundTxs,
    outboundTxs,
    depositsVerified,
    errors,
    lastIndexedBlock,
    clientsIndexed: walletMap.size,
    ranAt: now.toISOString(),
  };
}
