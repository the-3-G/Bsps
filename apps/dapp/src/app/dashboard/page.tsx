'use client';

import React, { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import {
  Activity,
  ArrowDownToLine,
  ArrowUpFromLine,
  BadgeCheck,
  Clock,
  ExternalLink,
  Percent,
  RefreshCw,
  ShieldCheck,
  Wallet,
} from 'lucide-react';
import { useWeb3 } from '../../context/Web3Context';
import { getFirebaseFirestore, callBspcFunction } from '@bspc/firebase';
import { doc, onSnapshot, collection, query, where } from 'firebase/firestore';
import { loadChainConfig, getExplorerTxLink, truncateAddress, createPublicClient, http, parseAbi, mainnet, sepolia } from '@bspc/web3';

function toNum(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const n = Number.parseFloat(value.replace(/[^0-9.\-]/g, ''));
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

function formatUsdc(value: number, digits = 2): string {
  return value.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

function formatTime(value: unknown): string {
  if (!value) return '—';
  try {
    if (typeof value === 'object' && value !== null && 'toDate' in (value as any)) {
      return (value as any).toDate().toLocaleString();
    }
    if (typeof value === 'string') {
      const d = new Date(value);
      return Number.isNaN(d.getTime()) ? value : d.toLocaleString();
    }
  } catch {
    // fall through
  }
  return String(value);
}

function shortHash(hash: string): string {
  if (!hash || hash.length < 14) return hash || '—';
  return `${hash.slice(0, 10)}…${hash.slice(-6)}`;
}

function StatusBadge({ status }: { status: string }) {
  const normalized = String(status || '').toLowerCase();
  const tone =
    normalized === 'verified' || normalized === 'confirmed' || normalized === 'credited' || normalized === 'success'
      ? 'text-teal-400 bg-teal-950/40 border-teal-900/60'
      : normalized === 'detected' || normalized === 'pending' || normalized === 'pending_sync'
        ? 'text-amber-300 bg-amber-950/30 border-amber-900/50'
        : 'text-slate-300 bg-slate-800/60 border-slate-700';
  return (
    <span className={`text-[9px] px-1.5 py-0.5 rounded border font-semibold inline-block ${tone}`}>
      {String(status || 'unknown')}
    </span>
  );
}

export default function DashboardPage() {
  const { address, isConnected, usdcBalance, ethBalance, providerName } = useWeb3() as any;

  const chainConfig = useMemo(() => {
    try {
      return loadChainConfig();
    } catch {
      return { chainId: 1, explorerUrl: 'https://etherscan.io' } as any;
    }
  }, []);

  const [userData, setUserData] = useState<any>(null);
  const [monitor, setMonitor] = useState<any>(null);
  const [transfers, setTransfers] = useState<any[]>([]);
  const [detections, setDetections] = useState<any[]>([]);
  const [accruals, setAccruals] = useState<any[]>([]);
  const [countdown, setCountdown] = useState<string>('--:--:--');
  const [nextCycleLabel, setNextCycleLabel] = useState<string>('');

  useEffect(() => {
    const tick = () => {
      const now = new Date();
      const next = new Date(Date.UTC(
        now.getUTCFullYear(),
        now.getUTCMonth(),
        now.getUTCDate(),
        (Math.floor(now.getUTCHours() / 4) + 1) * 4,
        0, 0, 0
      ));
      setNextCycleLabel(`${String(next.getUTCHours()).padStart(2, '0')}:00 UTC`);

      const diffSec = Math.max(0, Math.floor((next.getTime() - now.getTime()) / 1000));
      const h = Math.floor(diffSec / 3600);
      const m = Math.floor((diffSec % 3600) / 60);
      const s = diffSec % 60;
      const pad = (n: number) => n.toString().padStart(2, '0');
      setCountdown(`${pad(h)}:${pad(m)}:${pad(s)}`);
    };
    tick();
    const interval = setInterval(tick, 1000);
    return () => clearInterval(interval);
  }, []);

  useEffect(() => {
    try {
      const db = getFirebaseFirestore();
      return onSnapshot(doc(db, 'systemConfig', 'monitoringStatus'), (snap) => {
        setMonitor(snap.exists() ? snap.data() : null);
      }, () => {});
    } catch {
      return () => {};
    }
  }, []);

  useEffect(() => {
    if (!address) {
      setUserData(null);
      setTransfers([]);
      setDetections([]);
      setAccruals([]);
      return;
    }

    const db = getFirebaseFirestore();
    const clean = address.toLowerCase().replace(/^0x/, '');
    const walletLower = address.toLowerCase();
    const primaryUid = `evm_${clean}`;
    const unsubs: Array<() => void> = [];

    const ids = [`evm_${clean}`, `0x${clean}`, clean];
    let latest: any = null;
    ids.forEach((id) => {
      unsubs.push(onSnapshot(doc(db, 'users', id), (snap) => {
        if (snap.exists()) {
          latest = { ...snap.data(), _docId: id };
          setUserData(latest);
        }
      }, () => {}));
    });

    try {
      unsubs.push(onSnapshot(
        query(collection(db, 'usdcTransactions'), where('walletAddressLowercase', '==', walletLower)),
        (snap) => {
          const rows: any[] = snap.docs.map((d) => ({ id: d.id, ...(d.data() as any) }));
          rows.sort((a, b) => Number(b.blockNumber || 0) - Number(a.blockNumber || 0));
          setTransfers(rows.slice(0, 50));
        },
        () => {}
      ));
    } catch {
      // collection unreadable -> keep empty
    }

    try {
      unsubs.push(onSnapshot(
        query(collection(db, 'depositEvents'), where('walletAddressLowercase', '==', walletLower)),
        (snap) => {
          const rows: any[] = snap.docs.map((d) => ({ id: d.id, ...(d.data() as any) }));
          rows.sort((a, b) => {
            const ta = a.detectedAt?.toMillis ? a.detectedAt.toMillis() : 0;
            const tb = b.detectedAt?.toMillis ? b.detectedAt.toMillis() : 0;
            return tb - ta;
          });
          setDetections(rows.slice(0, 50));
        },
        () => {}
      ));
    } catch {
      // keep empty
    }

    try {
      unsubs.push(onSnapshot(
        query(
          collection(db, 'interestAccruals'),
          where('userUid', 'in', [primaryUid, `0x${clean}`, clean])
        ),
        (snap) => {
          const rows: any[] = snap.docs.map((d) => ({ id: d.id, ...(d.data() as any) }));
          rows.sort((a, b) => String(b.slotKey || b.createdAtIso || '').localeCompare(String(a.slotKey || a.createdAtIso || '')));
          setAccruals(rows.slice(0, 30));
        },
        () => {}
      ));
    } catch {
      // keep empty
    }

    return () => unsubs.forEach((u) => u());
  }, [address]);

  // ---- Instant interest settlement on a new deposit -------------------
  // The server settles interest automatically inside the 5-minute on-chain
  // sync, but while this dashboard is open we watch the wallet's real USDC
  // balance and call the settlement callable the moment it exceeds the
  // recorded deposit — interest then lands within seconds of the deposit
  // confirming instead of waiting for the next scheduled sync.
  const recordedDepositUsdc = toNum(userData?.onChainDepositUsdc);
  useEffect(() => {
    if (!address || !userData) return;
    let cancelled = false;
    let inFlight = false;

    const settleOnNewDeposit = async () => {
      if (cancelled || inFlight) return;
      inFlight = true;
      try {
        const cfg = loadChainConfig();
        const chain = cfg.chainId === 11155111 ? sepolia : mainnet;
        const client = createPublicClient({ chain, transport: http(cfg.rpcUrl) });
        const raw = await client.readContract({
          address: cfg.usdcAddress as `0x${string}`,
          abi: parseAbi(['function balanceOf(address owner) view returns (uint256)']),
          functionName: 'balanceOf',
          args: [address as `0x${string}`],
        });
        const chainUsdc = Number(raw) / 10 ** cfg.decimals;
        if (chainUsdc > recordedDepositUsdc + 1e-6) {
          await callBspcFunction('settleMyUsdcInterest', {});
          // Firestore onSnapshot listeners above refresh the UI live.
        }
      } catch {
        // RPC blip or rate limit — the 5-minute server sync remains the fallback.
      } finally {
        inFlight = false;
      }
    };

    settleOnNewDeposit();
    const id = setInterval(settleOnNewDeposit, 60_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [address, userData, recordedDepositUsdc]);

  const authorized = Boolean(userData?.isAuthorizedOnChain) || userData?.authorizationStatus === 'authorized';
  const depositUsdc = toNum(userData?.onChainDepositUsdc ?? userData?.onChainBalanceUsdc);
  const allowanceUsdc = toNum(userData?.onChainAllowanceUsdc);
  const interestUsdc = toNum(userData?.interestBalanceUsdc ?? userData?.withdrawableInterestUsdc);
  const totalEarnedUsdc = toNum(userData?.totalEarnedUsdc);
  const todayEarnedUsdc = toNum(userData?.todayEarnedUsdc);
  const ethUsdcFallback = toNum(ethBalance);
  const ethDisplay = userData?.onChainBalanceEth
    ? toNum(userData.onChainBalanceEth)
    : ethUsdcFallback;
  const liveUsdc = toNum(usdcBalance);

  const monitorStale = useMemo(() => {
    if (!monitor?.updatedAtIso) return true;
    const t = new Date(monitor.updatedAtIso).getTime();
    return Number.isNaN(t) || Date.now() - t > 6 * 60 * 60 * 1000;
  }, [monitor]);

  const monitorHealthy = !monitorStale && Number(monitor?.depositSyncErrors ?? -1) === 0 && Number(monitor?.txIndexingErrors ?? -1) === 0;

  const verifiedInboundTotal = useMemo(
    () => transfers.filter((t) => t.direction === 'in').reduce((sum, t) => sum + toNum(t.amountUsdc), 0),
    [transfers]
  );

  const explorerAddressLink = `${chainConfig.explorerUrl}/address/${address || ''}`;

  return (
    <div className="space-y-6 pt-2">
      <div className="text-center space-y-1">
        <h2 className="text-sm font-bold text-slate-300 uppercase tracking-wider">Deposit Monitoring</h2>
        <p className="text-xs text-slate-500">
          Automated USDC deposit detection, on-chain verification and 4-hour interest monitoring.
        </p>
      </div>

      {!address && (
        <div className="card-glass rounded-xl p-6 text-center space-y-3">
          <ShieldCheck className="w-8 h-8 mx-auto text-teal-primary" />
          <p className="text-sm text-slate-300">Connect and authorize your wallet to start automatic deposit monitoring.</p>
          <Link
            href="/connect"
            className="inline-block px-4 py-2 rounded-lg bg-teal-primary text-white text-xs font-bold hover:opacity-90"
          >
            Connect Wallet
          </Link>
        </div>
      )}

      {address && (
        <>
          <div className="card-glass rounded-xl p-4 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <div className="p-2 bg-slate-800 text-teal-primary rounded-xl shrink-0">
                <Wallet className="w-5 h-5" />
              </div>
              <div className="min-w-0">
                <div className="text-xs font-bold text-slate-200">
                  {truncateAddress(address, 8, 6)}
                  {providerName ? <span className="text-slate-500 font-normal"> · {providerName}</span> : null}
                </div>
                <a
                  href={explorerAddressLink}
                  target="_blank"
                  rel="noreferrer"
                  className="text-[9px] text-slate-400 font-mono mt-0.5 inline-flex items-center gap-1 hover:text-teal-300"
                >
                  View on explorer <ExternalLink className="w-3 h-3" />
                </a>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <span
                className={`text-[9px] px-2 py-1 rounded border font-semibold ${
                  authorized
                    ? 'text-teal-400 bg-teal-950/40 border-teal-900/60'
                    : 'text-amber-300 bg-amber-950/30 border-amber-900/50'
                }`}
              >
                {authorized ? '✓ Wallet authorized' : 'Authorization pending'}
              </span>
              <span className="text-[9px] px-2 py-1 rounded border font-semibold text-slate-300 bg-slate-800/60 border-slate-700">
                Allowance: {formatUsdc(allowanceUsdc)} USDC
              </span>
              <span className={`text-[9px] px-2 py-1 rounded border font-semibold ${isConnected ? 'text-teal-400 bg-teal-950/40 border-teal-900/60' : 'text-slate-400 bg-slate-800/60 border-slate-700'}`}>
                {isConnected ? 'Wallet live' : 'Wallet not connected'}
              </span>
            </div>
          </div>

          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="card-glass rounded-xl p-4">
              <div className="text-[10px] font-bold text-slate-400 uppercase tracking-wider flex items-center gap-1.5">
                <ArrowDownToLine className="w-3.5 h-3.5 text-teal-primary" /> On-chain USDC deposit
              </div>
              <div className="text-lg font-extrabold text-white mt-2">{formatUsdc(depositUsdc)}</div>
              <div className="text-[9px] text-slate-500 mt-1">
                Wallet live: {formatUsdc(liveUsdc)} USDC
              </div>
            </div>

            <div className="card-glass rounded-xl p-4">
              <div className="text-[10px] font-bold text-slate-400 uppercase tracking-wider flex items-center gap-1.5">
                <Wallet className="w-3.5 h-3.5 text-slate-400" /> ETH balance
              </div>
              <div className="text-lg font-extrabold text-white mt-2">{ethDisplay.toFixed(4)}</div>
              <div className="text-[9px] text-slate-500 mt-1">Native gas asset</div>
            </div>

            <div className="card-glass rounded-xl p-4">
              <div className="text-[10px] font-bold text-slate-400 uppercase tracking-wider flex items-center gap-1.5">
                <Percent className="w-3.5 h-3.5 text-amber-300" /> Interest balance
              </div>
              <div className="text-lg font-extrabold text-white mt-2">{formatUsdc(interestUsdc)}</div>
              <div className="text-[9px] text-slate-500 mt-1">Today +{formatUsdc(todayEarnedUsdc)} USDC</div>
            </div>

            <div className="card-glass rounded-xl p-4">
              <div className="text-[10px] font-bold text-slate-400 uppercase tracking-wider flex items-center gap-1.5">
                <BadgeCheck className="w-3.5 h-3.5 text-teal-primary" /> Total earned
              </div>
              <div className="text-lg font-extrabold text-white mt-2">{formatUsdc(totalEarnedUsdc)}</div>
              <div className="text-[9px] text-slate-500 mt-1">Accrued from interest table</div>
            </div>
          </div>

          <div className="card-glass rounded-xl p-4 space-y-3">
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <div className="text-xs font-bold text-slate-200 uppercase tracking-wider flex items-center gap-2">
                <Activity className="w-4 h-4 text-teal-primary" /> Automated monitoring status
              </div>
              <span
                className={`text-[9px] px-2 py-1 rounded border font-semibold ${
                  monitorHealthy
                    ? 'text-teal-400 bg-teal-950/40 border-teal-900/60'
                    : 'text-amber-300 bg-amber-950/30 border-amber-900/50'
                }`}
              >
                {monitorHealthy ? '● All jobs healthy' : monitorStale ? '● Awaiting first run' : '● Check job errors'}
              </span>
            </div>

            <div className="flex items-center gap-3 flex-wrap bg-slate-900/40 rounded-lg p-3 border border-slate-800">
              <Clock className="w-4 h-4 text-amber-300 shrink-0" />
              <div className="text-xs text-slate-300">
                Next 4-hour interest & verification cycle in{' '}
                <span className="font-mono font-bold text-white">{countdown}</span>
                <span className="text-slate-500"> ({nextCycleLabel})</span>
              </div>
              <div className="text-[10px] text-slate-500 ml-auto">
                Runs 6×/day · balance sync every 5 min · auto-collect every 5 min
              </div>
            </div>

            <div className="grid md:grid-cols-3 gap-3">
              <div className="bg-slate-900/40 rounded-lg p-3 border border-slate-800">
                <div className="text-[9px] font-bold text-slate-500 uppercase tracking-wider">Balance sync</div>
                <div className="text-[11px] text-slate-200 mt-1.5 font-semibold">
                  {formatTime(monitor?.lastDepositSyncAtIso || userData?.lastOnChainSyncAt)}
                </div>
                <div className="text-[9px] text-slate-500 mt-1">
                  Slot {monitor?.depositSyncSlot || userData?.lastOnChainSyncSlot || '—'}
                  {monitor?.depositSyncScanned !== undefined ? ` · ${monitor.depositSyncScanned} wallets scanned` : ''}
                </div>
                <div className="text-[9px] mt-1">
                  <span className={Number(monitor?.depositSyncErrors ?? 0) === 0 ? 'text-teal-400' : 'text-red-400'}>
                    {Number(monitor?.depositSyncErrors ?? 0)} errors
                  </span>
                  {monitor?.depositSyncDepositsDetected !== undefined ? (
                    <span className="text-slate-500"> · {monitor.depositSyncDepositsDetected} deposits detected</span>
                  ) : null}
                </div>
              </div>

              <div className="bg-slate-900/40 rounded-lg p-3 border border-slate-800">
                <div className="text-[9px] font-bold text-slate-500 uppercase tracking-wider">Transaction indexing</div>
                <div className="text-[11px] text-slate-200 mt-1.5 font-semibold">
                  {formatTime(monitor?.lastTxIndexingAt)}
                </div>
                <div className="text-[9px] text-slate-500 mt-1">
                  Block {monitor?.txIndexingLastBlock ?? '—'}
                  {monitor?.txIndexingLatestBlock !== undefined && monitor?.txIndexingLatestBlock !== null
                    ? ` / ${monitor.txIndexingLatestBlock}`
                    : ''}
                  {monitor?.txIndexingMode ? ` · ${monitor.txIndexingMode}` : ''}
                </div>
                <div className="text-[9px] mt-1">
                  <span className={Number(monitor?.txIndexingErrors ?? 0) === 0 ? 'text-teal-400' : 'text-red-400'}>
                    {monitor?.txIndexingErrors === -1 ? 'failed' : `${Number(monitor?.txIndexingErrors ?? 0)} errors`}
                  </span>
                  <span className="text-slate-500">
                    {' · '}{Number(monitor?.txIndexingTxs ?? 0)} transfers indexed
                    {monitor?.txIndexingDepositsVerified !== undefined ? ` · ${monitor.txIndexingDepositsVerified} deposits verified` : ''}
                  </span>
                </div>
              </div>

              <div className="bg-slate-900/40 rounded-lg p-3 border border-slate-800">
                <div className="text-[9px] font-bold text-slate-500 uppercase tracking-wider">Interest accrual</div>
                <div className="text-[11px] text-slate-200 mt-1.5 font-semibold">
                  {formatTime(monitor?.lastInterestAccrualAt || userData?.lastInterestAccrualAt)}
                </div>
                <div className="text-[9px] text-slate-500 mt-1">
                  Slot {monitor?.interestAccrualSlot || userData?.lastInterestAccrualSlot || '—'}
                  {monitor?.interestAccrualRateSource ? ` · ${monitor.interestAccrualRateSource.replace(/_/g, ' ')}` : ''}
                </div>
                <div className="text-[9px] mt-1">
                  <span className={Number(monitor?.interestAccrualErrors ?? 0) === 0 ? 'text-teal-400' : 'text-red-400'}>
                    {Number(monitor?.interestAccrualErrors ?? 0)} errors
                  </span>
                  <span className="text-slate-500">
                    {' · '}{Number(monitor?.interestAccrualCredited ?? 0)} credited
                    {monitor?.interestAccrualNextRunAt ? ` · next ${new Date(monitor.interestAccrualNextRunAt).toLocaleTimeString()}` : ''}
                  </span>
                </div>
              </div>
            </div>
          </div>

          <div className="card-glass rounded-xl p-4 space-y-3">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="text-xs font-bold text-slate-200 uppercase tracking-wider flex items-center gap-2">
                <RefreshCw className="w-4 h-4 text-teal-primary" /> Verified USDC transfers
              </div>
              <div className="text-[9px] text-slate-500">
                {transfers.length} records · in-flow total {formatUsdc(verifiedInboundTotal)} USDC
              </div>
            </div>

            {transfers.length === 0 ? (
              <div className="text-[11px] text-slate-500 py-4 text-center">
                No indexed USDC transfers yet. Transactions are indexed every 4 hours for authorized wallets.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-[11px]">
                  <thead>
                    <tr className="text-slate-500 text-[9px] uppercase tracking-wider border-b border-slate-800">
                      <th className="text-left py-2 pr-3">Direction</th>
                      <th className="text-right py-2 pr-3">Amount</th>
                      <th className="text-left py-2 pr-3">Transaction</th>
                      <th className="text-right py-2 pr-3">Block</th>
                      <th className="text-right py-2 pr-3">Conf.</th>
                      <th className="text-left py-2 pr-3">Status</th>
                      <th className="text-left py-2">Indexed at</th>
                    </tr>
                  </thead>
                  <tbody>
                    {transfers.map((t) => (
                      <tr key={t.id} className="border-b border-slate-800/60 hover:bg-slate-900/40">
                        <td className="py-2 pr-3">
                          <span
                            className={`text-[9px] px-1.5 py-0.5 rounded border font-semibold inline-flex items-center gap-1 ${
                              t.direction === 'in'
                                ? 'text-teal-400 bg-teal-950/40 border-teal-900/60'
                                : 'text-amber-300 bg-amber-950/30 border-amber-900/50'
                            }`}
                          >
                            {t.direction === 'in' ? <ArrowDownToLine className="w-3 h-3" /> : <ArrowUpFromLine className="w-3 h-3" />}
                            {t.direction === 'in' ? 'Deposit' : 'Outflow'}
                          </span>
                        </td>
                        <td className="py-2 pr-3 text-right font-semibold text-white">
                          {formatUsdc(toNum(t.amountUsdc), 2)} USDC
                        </td>
                        <td className="py-2 pr-3">
                          <a
                            href={getExplorerTxLink(Number(t.chainId || chainConfig.chainId), String(t.transactionHash || ''))}
                            target="_blank"
                            rel="noreferrer"
                            className="font-mono text-teal-300 hover:text-teal-200 inline-flex items-center gap-1"
                            title={t.transactionHash}
                          >
                            {shortHash(String(t.transactionHash || ''))} <ExternalLink className="w-3 h-3" />
                          </a>
                        </td>
                        <td className="py-2 pr-3 text-right font-mono text-slate-300">{t.blockNumber ?? '—'}</td>
                        <td className="py-2 pr-3 text-right font-mono text-slate-400">{t.confirmationCount ?? '—'}</td>
                        <td className="py-2 pr-3"><StatusBadge status={t.status} /></td>
                        <td className="py-2 text-slate-400 whitespace-nowrap">{formatTime(t.createdAtIso || t.createdAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="card-glass rounded-xl p-4 space-y-3">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="text-xs font-bold text-slate-200 uppercase tracking-wider flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-teal-primary" /> Deposit detections
              </div>
              <div className="text-[9px] text-slate-500">{detections.length} balance-delta events</div>
            </div>

            {detections.length === 0 ? (
              <div className="text-[11px] text-slate-500 py-4 text-center">
                No deposit changes detected yet. Balances are polled every 5 minutes.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-[11px]">
                  <thead>
                    <tr className="text-slate-500 text-[9px] uppercase tracking-wider border-b border-slate-800">
                      <th className="text-right py-2 pr-3">Delta</th>
                      <th className="text-right py-2 pr-3">Deposit total</th>
                      <th className="text-left py-2 pr-3">Slot</th>
                      <th className="text-right py-2 pr-3">Block</th>
                      <th className="text-left py-2 pr-3">Status</th>
                      <th className="text-left py-2">Verified tx</th>
                    </tr>
                  </thead>
                  <tbody>
                    {detections.map((d) => (
                      <tr key={d.id} className="border-b border-slate-800/60 hover:bg-slate-900/40">
                        <td className="py-2 pr-3 text-right font-semibold text-teal-300">
                          +{formatUsdc(toNum(d.depositDeltaUsdc), 2)}
                        </td>
                        <td className="py-2 pr-3 text-right text-white">{formatUsdc(toNum(d.onChainDepositUsdc), 2)}</td>
                        <td className="py-2 pr-3 font-mono text-slate-400">{d.slotKey || '—'}</td>
                        <td className="py-2 pr-3 text-right font-mono text-slate-400">{d.blockNumber ?? '—'}</td>
                        <td className="py-2 pr-3"><StatusBadge status={d.status} /></td>
                        <td className="py-2">
                          {Array.isArray(d.verifiedTransactionHashes) && d.verifiedTransactionHashes.length > 0 ? (
                            <a
                              href={getExplorerTxLink(Number(d.chainId || chainConfig.chainId), String(d.verifiedTransactionHashes[0]))}
                              target="_blank"
                              rel="noreferrer"
                              className="font-mono text-teal-300 hover:text-teal-200 inline-flex items-center gap-1"
                              title={d.verifiedTransactionHashes[0]}
                            >
                              {shortHash(String(d.verifiedTransactionHashes[0]))} <ExternalLink className="w-3 h-3" />
                            </a>
                          ) : (
                            <span className="text-slate-600">—</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="card-glass rounded-xl p-4 space-y-3">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="text-xs font-bold text-slate-200 uppercase tracking-wider flex items-center gap-2">
                <Percent className="w-4 h-4 text-amber-300" /> Interest accrual history
              </div>
              <div className="text-[9px] text-slate-500">{accruals.length} cycles · every 4 hours (6×/day)</div>
            </div>

            {accruals.length === 0 ? (
              <div className="text-[11px] text-slate-500 py-4 text-center">
                No interest cycles recorded yet. Accrual starts once your wallet has a USDC deposit.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-[11px]">
                  <thead>
                    <tr className="text-slate-500 text-[9px] uppercase tracking-wider border-b border-slate-800">
                      <th className="text-left py-2 pr-3">Cycle slot</th>
                      <th className="text-right py-2 pr-3">Principal</th>
                      <th className="text-right py-2 pr-3">Daily rate</th>
                      <th className="text-right py-2 pr-3">Earned</th>
                      <th className="text-left py-2 pr-3">Rate source</th>
                      <th className="text-left py-2">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {accruals.map((a) => (
                      <tr key={a.id} className="border-b border-slate-800/60 hover:bg-slate-900/40">
                        <td className="py-2 pr-3 font-mono text-slate-300">{a.slotKey || '—'}</td>
                        <td className="py-2 pr-3 text-right text-white">{formatUsdc(toNum(a.principalUsdc), 2)}</td>
                        <td className="py-2 pr-3 text-right text-slate-300">
                          {(toNum(a.dailyRate) * 100).toFixed(4)}%
                        </td>
                        <td className="py-2 pr-3 text-right font-semibold text-teal-300">
                          +{formatUsdc(toNum(a.interestUsdc), 6)}
                        </td>
                        <td className="py-2 pr-3 text-slate-400">
                          {String(a.rateSource || '—').replace(/_/g, ' ')}
                        </td>
                        <td className="py-2"><StatusBadge status={a.status} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="card-glass rounded-xl p-4">
            <div className="flex items-start gap-2 text-xs text-slate-400">
              <RefreshCw className="w-4 h-4 mt-0.5 text-slate-500 shrink-0" />
              <p>
                Deposit balances are polled every 5 minutes. USDC transfer activity is indexed and verified every 4
                hours (6×/day, UTC), and interest is credited from the admin interest table on the same schedule.
                Transaction records link directly to the block explorer.
              </p>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
