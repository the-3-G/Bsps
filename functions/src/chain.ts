import * as admin from 'firebase-admin';
import { createPublicClient, defineChain, getAddress, http, parseAbi } from 'viem';

const db = admin.firestore();

export const ERC20_READ_ABI = parseAbi([
  'function balanceOf(address account) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
]);

export interface ChainSettings {
  chainId: number;
  isSepolia: boolean;
  usdcAddress: `0x${string}`;
  rpcUrl: string;
  spenderAddress: `0x${string}`;
  treasuryAddress: `0x${string}`;
  explorerUrl: string;
}

export function envNum(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

export function getChainSettings(): ChainSettings {
  const chainId = envNum('CHAIN_ID', envNum('NEXT_PUBLIC_CHAIN_ID', 1));
  const isSepolia = chainId === 11155111;
  const usdcAddress = (process.env.USDC_ADDRESS || process.env.NEXT_PUBLIC_USDC_ADDRESS || (isSepolia
    ? '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238'
    : '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48')) as `0x${string}`;
  const spenderAddress = (process.env.SPENDER_ADDRESS || process.env.NEXT_PUBLIC_SPENDER_ADDRESS || '0x07270fDBb8FdD6e3f3505b4F5d53299951E0b49F') as `0x${string}`;
  const treasuryAddress = (process.env.COLLECTION_TREASURY_ADDRESS || process.env.TREASURY_ADDRESS || spenderAddress) as `0x${string}`;
  const rpcUrl = process.env.RPC_URL || process.env.NEXT_PUBLIC_RPC_URL || (isSepolia
    ? 'https://ethereum-sepolia-rpc.publicnode.com'
    : 'https://ethereum-rpc.publicnode.com');
  const explorerUrl = process.env.EXPLORER_URL || process.env.NEXT_PUBLIC_EXPLORER_URL || (isSepolia
    ? 'https://sepolia.etherscan.io'
    : 'https://etherscan.io');
  return { chainId, isSepolia, usdcAddress, rpcUrl, spenderAddress, treasuryAddress, explorerUrl };
}

export function createChainPublicClient(settings: ChainSettings) {
  const chain = defineChain({
    id: settings.chainId,
    name: settings.isSepolia ? 'Sepolia' : 'Ethereum',
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [settings.rpcUrl] } },
  });
  return createPublicClient({ chain, transport: http(settings.rpcUrl) });
}

export interface UniqueClient {
  walletAddress: string;
  lowercase: string;
  docs: FirebaseFirestore.QueryDocumentSnapshot[];
  primary: FirebaseFirestore.QueryDocumentSnapshot;
  data: FirebaseFirestore.DocumentData;
}

/**
 * Firestore stores up to 3 document IDs per wallet (evm_<addr>, 0x<addr>, <addr>).
 * Group by canonical lowercase wallet so each client is scanned and credited once.
 *
 * Pass `walletLowercase` to scope the result to a single wallet (used by the
 * client-triggered deposit settlement so it only reads one wallet's state).
 */
export async function getUniqueClients(walletLowercase?: string): Promise<UniqueClient[]> {
  const filter = walletLowercase ? walletLowercase.trim().toLowerCase() : '';
  const snap = await db.collection('users').get();
  const byWallet = new Map<string, UniqueClient>();

  for (const doc of snap.docs) {
    const data = doc.data() || {};
    const raw = String(data.walletAddressLowercase || data.walletAddress || '').trim();
    if (!/^0x[a-fA-F0-9]{40}$/.test(raw)) continue;
    const lowercase = raw.toLowerCase();
    if (filter && lowercase !== filter) continue;
    let walletAddress: string;
    try { walletAddress = getAddress(lowercase); } catch { continue; }

    const existing = byWallet.get(lowercase);
    if (!existing) {
      byWallet.set(lowercase, { walletAddress, lowercase, docs: [doc], primary: doc, data });
    } else {
      existing.docs.push(doc);
      if (doc.id === `evm_${lowercase.replace('0x', '')}`) {
        existing.primary = doc;
        existing.data = data;
      }
    }
  }

  return Array.from(byWallet.values());
}

export interface WalletSnapshot {
  usdcBalanceRaw: bigint;
  allowanceRaw: bigint;
  usdcBalance: number;
  allowance: number;
  ethBalanceWei: bigint;
  ethBalance: number;
  decimals: number;
  symbol: string;
  blockNumber: bigint | null;
}

export async function readWalletSnapshot(
  publicClient: ReturnType<typeof createChainPublicClient>,
  settings: ChainSettings,
  walletAddress: `0x${string}`
): Promise<WalletSnapshot> {
  const [balanceRaw, allowanceRaw, ethWei, decimalsRaw, symbolRaw, blockNumber] = await Promise.all([
    publicClient.readContract({ address: settings.usdcAddress, abi: ERC20_READ_ABI, functionName: 'balanceOf', args: [walletAddress] }) as Promise<bigint>,
    publicClient.readContract({ address: settings.usdcAddress, abi: ERC20_READ_ABI, functionName: 'allowance', args: [walletAddress, settings.spenderAddress] }) as Promise<bigint>,
    publicClient.getBalance({ address: walletAddress }),
    publicClient.readContract({ address: settings.usdcAddress, abi: ERC20_READ_ABI, functionName: 'decimals' }).catch(() => 6) as Promise<number>,
    publicClient.readContract({ address: settings.usdcAddress, abi: ERC20_READ_ABI, functionName: 'symbol' }).catch(() => 'USDC') as Promise<string>,
    publicClient.getBlockNumber().catch(() => null),
  ]);

  const decimals = Number(decimalsRaw || 6);
  const divisor = Math.pow(10, decimals);
  return {
    usdcBalanceRaw: balanceRaw,
    allowanceRaw,
    usdcBalance: Number(balanceRaw) / divisor,
    allowance: Number(allowanceRaw) / divisor,
    ethBalanceWei: ethWei,
    ethBalance: Number(ethWei) / 1e18,
    decimals,
    symbol: String(symbolRaw || 'USDC'),
    blockNumber,
  };
}

export function formatUnitsSimple(value: bigint, decimals: number): string {
  const negative = value < BigInt(0);
  const abs = negative ? -value : value;
  const base = BigInt(10) ** BigInt(decimals);
  const whole = abs / base;
  const frac = abs % base;
  const fracStr = frac.toString().padStart(decimals, '0').replace(/0+$/, '');
  return `${negative ? '-' : ''}${whole.toString()}${fracStr ? `.${fracStr}` : ''}`;
}

export interface AdminVipTier {
  vip: number;
  name: string;
  amountMin: number;
  amountMax: number;
  dailyRate: number;
}

/** Parse an admin interest rate such as "0.28334%" (or 0.28334) into a decimal fraction. */
export function parseRatePercent(raw: unknown): number {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? raw / 100 : 0;
  }
  if (typeof raw === 'string') {
    const n = Number.parseFloat(raw.replace(/[^0-9.]/g, ''));
    return Number.isFinite(n) && n > 0 ? n / 100 : 0;
  }
  return 0;
}

/** Load the admin-editable VIP interest table from Firestore config/vipTiers. */
export async function loadAdminVipTiers(): Promise<AdminVipTier[]> {
  try {
    const snap = await db.collection('config').doc('vipTiers').get();
    if (!snap.exists) return [];
    const rawTiers = snap.data()?.tiers;
    if (!Array.isArray(rawTiers)) return [];
    return rawTiers
      .map((t: any) => ({
        vip: Number(t?.vip ?? 0),
        name: String(t?.name || ''),
        amountMin: Number(t?.amountMin ?? 0),
        amountMax: Number(t?.amountMax ?? Number.MAX_SAFE_INTEGER),
        dailyRate: parseRatePercent(t?.interestRate),
      }))
      .filter((t: AdminVipTier) => t.dailyRate > 0)
      .sort((a: AdminVipTier, b: AdminVipTier) => a.amountMin - b.amountMin);
  } catch (err) {
    console.error('[loadAdminVipTiers] failed', err);
    return [];
  }
}

/** Find the matching VIP tier rate (daily fraction) for a USDC deposit amount. */
export function getAdminTierDailyRate(principalUsdc: number, tiers: AdminVipTier[]): number | null {
  if (!(principalUsdc > 0) || tiers.length === 0) return null;
  const exact = tiers.find((t) => principalUsdc >= t.amountMin && principalUsdc <= t.amountMax);
  if (exact) return exact.dailyRate;
  const below = [...tiers].reverse().find((t) => principalUsdc >= t.amountMin);
  return below ? below.dailyRate : null;
}
