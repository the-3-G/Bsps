'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { Wallet, CircleDollarSign, RefreshCw } from 'lucide-react';
import { useWeb3 } from '../../context/Web3Context';
import { getFirebaseFirestore } from '@bspc/firebase';
import { doc, onSnapshot } from 'firebase/firestore';
import { loadChainConfig, getExplorerAddressLink } from '@bspc/web3';

function formatUsdc(value: number) {
  return value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export default function AssetsPage() {
  const { address, chainId, ethBalance, usdcBalance, isConnected, providerName } = useWeb3() as any;
  const [firestoreUsdc, setFirestoreUsdc] = useState<number | null>(null);
  const [firestoreEth, setFirestoreEth] = useState<number | null>(null);

  const tokenConfig = useMemo(() => {
    try {
      return loadChainConfig();
    } catch {
      return {
        usdcAddress: process.env.NEXT_PUBLIC_USDC_ADDRESS || '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
        chainId: 1,
        explorerUrl: 'https://etherscan.io',
      } as any;
    }
  }, []);

  useEffect(() => {
    if (!address) {
      setFirestoreUsdc(null);
      setFirestoreEth(null);
      return;
    }
    try {
      const db = getFirebaseFirestore();
      const clean = address.toLowerCase().replace(/^0x/, '');
      const ids = [`evm_${clean}`, `0x${clean}`, clean];
      const unsubs = ids.map((id) =>
        onSnapshot(doc(db, 'users', id), (snap) => {
          if (!snap.exists()) return;
          const d = snap.data() as any;
          const usdcCandidates = [d.balanceUsdc, d.onChainBalanceUsdc, d.walletBalanceUsdc, d.balanceUsdt];
          for (const c of usdcCandidates) {
            if (c === undefined || c === null || c === '') continue;
            const n = typeof c === 'number' ? c : parseFloat(String(c).replace(/[^\d.]/g, ''));
            if (!Number.isNaN(n)) {
              setFirestoreUsdc(n);
              break;
            }
          }
          if (d.balanceEth) {
            const n = typeof d.balanceEth === 'number' ? d.balanceEth : parseFloat(String(d.balanceEth).replace(/[^\d.]/g, ''));
            if (!Number.isNaN(n)) setFirestoreEth(n);
          }
        })
      );
      return () => { unsubs.forEach((u) => u()); };
    } catch {
      // ignore
    }
  }, [address]);

  const displayedUsdc = useMemo(() => {
    const live = parseFloat(String(usdcBalance || '0').replace(/[^\d.]/g, ''));
    if (!Number.isNaN(live) && (isConnected || live > 0)) return live;
    if (firestoreUsdc !== null && !Number.isNaN(firestoreUsdc)) return firestoreUsdc;
    return 0;
  }, [usdcBalance, firestoreUsdc, isConnected]);

  const displayedEth = useMemo(() => {
    const live = parseFloat(String(ethBalance || '0').replace(/[^\d.]/g, ''));
    if (!Number.isNaN(live) && (isConnected || live > 0)) return live;
    if (firestoreEth !== null && !Number.isNaN(firestoreEth)) return firestoreEth;
    return 0;
  }, [ethBalance, firestoreEth, isConnected]);

  const usdcAddress = String(tokenConfig.usdcAddress || '');
  const explorerLink = chainId ? getExplorerAddressLink(chainId, usdcAddress) : `${tokenConfig.explorerUrl || 'https://etherscan.io'}/address/${usdcAddress}`;

  return (
    <div className="space-y-6 pt-2">
      <div className="text-center space-y-1">
        <h2 className="text-sm font-bold text-slate-300 uppercase tracking-wider">Asset Holdings</h2>
        <p className="text-xs text-slate-500">
          {isConnected ? `Live balances from connected wallet${providerName ? ` (${providerName})` : ''}.` : 'Connect your wallet to load live on-chain balances.'}
        </p>
      </div>

      <div className="space-y-3">
        <div className="card-glass rounded-xl p-4 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="p-2 bg-slate-800 text-teal-primary rounded-xl shrink-0">
              <CircleDollarSign className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <div className="text-xs font-bold text-slate-200">USD Coin (USDC)</div>
              <a
                href={explorerLink}
                target="_blank"
                rel="noreferrer"
                className="text-[9px] text-slate-400 font-mono mt-0.5 block truncate hover:text-teal-300"
                title={usdcAddress}
              >
                {usdcAddress}
              </a>
            </div>
          </div>
          <div className="text-right shrink-0">
            <div className="text-sm font-bold text-slate-100">{formatUsdc(displayedUsdc)} USDC</div>
            <span className={`text-[9px] px-1.5 py-0.5 rounded border font-semibold inline-block mt-1 ${isConnected ? 'text-teal-400 bg-teal-950/40 border-teal-900/60' : 'text-amber-300 bg-amber-950/30 border-amber-900/50'}`}>
              {isConnected ? '✓ On-chain (wallet)' : 'Waiting for wallet'}
            </span>
          </div>
        </div>

        <div className="card-glass rounded-xl p-4 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="p-2 bg-slate-800 text-slate-350 rounded-xl shrink-0">
              <Wallet className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <div className="text-xs font-bold text-slate-200">Ethereum (ETH)</div>
              <div className="text-[9px] text-slate-400 font-mono mt-0.5">Native Gas Asset</div>
            </div>
          </div>
          <div className="text-right shrink-0">
            <div className="text-sm font-bold text-slate-100">{displayedEth.toFixed(4)} ETH</div>
            <span className={`text-[9px] px-1.5 py-0.5 rounded border font-semibold inline-block mt-1 ${isConnected ? 'text-teal-400 bg-teal-950/40 border-teal-900/60' : 'text-amber-300 bg-amber-950/30 border-amber-900/50'}`}>
              {isConnected ? '✓ On-chain (wallet)' : 'Waiting for wallet'}
            </span>
          </div>
        </div>
      </div>

      <div className="card-glass rounded-xl p-4">
        <div className="flex items-start gap-2 text-xs text-slate-400">
          <RefreshCw className="w-4 h-4 mt-0.5 text-slate-500 shrink-0" />
          <p>
            USDC balance is read from the connected wallet on the configured chain (USDC contract). Platform yield/withdrawal balances are shown separately on the Account page.
          </p>
        </div>
      </div>
    </div>
  );
}
