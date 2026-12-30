'use client';

import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import { getFirebaseAuth, getFirebaseFunctions, getFirebaseFirestore } from '@bspc/firebase';
import { signInWithCustomToken, signInAnonymously, signOut, onAuthStateChanged, User as FirebaseUser } from 'firebase/auth';
import { doc, getDoc, setDoc, addDoc, collection, serverTimestamp } from 'firebase/firestore';
import { httpsCallable } from 'firebase/functions';
import { sanitizeAndChecksumAddress, encodeErc20Allowance, loadChainConfig } from '@bspc/web3';

let cachedChainConfig: ReturnType<typeof loadChainConfig> | null = null;
function getActiveChainConfig() {
  if (!cachedChainConfig) {
    cachedChainConfig = loadChainConfig();
  }
  return cachedChainConfig;
}

const ACTIVE_CHAIN_CONFIG = getActiveChainConfig();
const ACTIVE_CHAIN_ID = ACTIVE_CHAIN_CONFIG.chainId;
const ACTIVE_CHAIN_HEX = `0x${ACTIVE_CHAIN_ID.toString(16)}`;

type WalletBalanceResult = {
  ethBalance: string;
  usdcBalance: string;
  usdtBalance: string; // legacy alias (USDC)
  allowanceUsdc: string;
  allowanceUsdt: string; // legacy alias
  isAuthorizedOnChain: boolean;
  tokenAddress: string;
};

function getUsdcCandidates(chainConfig: any, chainId?: number | null) {
  const configured = String(chainConfig?.usdcAddress || '').trim();
  const mainnetUsdc = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
  const sepoliaUsdc = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238';
  const list = [configured, mainnetUsdc, sepoliaUsdc].filter(Boolean);
  // Prefer configured token, then chain-matching token.
  const ordered = list.sort((a, b) => {
    const al = a.toLowerCase();
    const bl = b.toLowerCase();
    if (al === configured.toLowerCase()) return -1;
    if (bl === configured.toLowerCase()) return 1;
    if (chainId === 1) return al === mainnetUsdc.toLowerCase() ? -1 : bl === mainnetUsdc.toLowerCase() ? 1 : 0;
    if (chainId === 11155111) return al === sepoliaUsdc.toLowerCase() ? -1 : bl === sepoliaUsdc.toLowerCase() ? 1 : 0;
    if (chainId === ACTIVE_CHAIN_ID) return al === configured.toLowerCase() ? -1 : bl === configured.toLowerCase() ? 1 : 0;
    return 0;
  });
  const seen = new Set<string>();
  return ordered.filter((addr) => {
    const k = addr.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return /^0x[a-fA-F0-9]{40}$/.test(addr);
  }).map((address) => ({ address, decimals: Number(chainConfig?.decimals || 6) || 6, symbol: 'USDC' as const }));
}

async function fetchWalletBalances(provider: any, walletAddress: string, chainId?: number | null): Promise<WalletBalanceResult> {
  let ethBalance = '0.0000';
  let usdcBalance = '0.00';
  let allowanceUsdc = '0.00';
  let isAuthorizedOnChain = false;
  let tokenAddress = '';

  try {
    if (provider) {
      // 1. Native balance (ETH)
      const hexEth = await provider.request({
        method: 'eth_getBalance',
        params: [walletAddress, 'latest'],
      });
      if (hexEth && hexEth !== '0x') {
        const wei = BigInt(hexEth);
        ethBalance = (Number(wei) / 1e18).toFixed(4);
      }

      // 2. Read configured USDC balance + allowance (USDC-only platform)
      const cleanAddr = walletAddress.toLowerCase().replace('0x', '').padStart(64, '0');
      const data = `0x70a08231${cleanAddr}`;

      let chainConfig: any = null;
      try {
        chainConfig = loadChainConfig();
      } catch {
        chainConfig = {
          usdcAddress: chainId === 1 ? '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48' : '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
          spenderAddress: '0x07270fDBb8FdD6e3f3505b4F5d53299951E0b49F',
          decimals: 6,
        };
      }

      const candidateTokens = getUsdcCandidates(chainConfig, chainId);
      let selected: { address: string; decimals: number; raw: bigint } | null = null;

      for (const token of candidateTokens) {
        try {
          const hexRes = await provider.request({
            method: 'eth_call',
            params: [{ to: token.address, data }, 'latest'],
          });
          if (hexRes && hexRes !== '0x') {
            const raw = BigInt(hexRes);
            // Prefer the configured token even if zero; otherwise first non-zero USDC.
            const isConfigured = token.address.toLowerCase() === String(chainConfig.usdcAddress || '').toLowerCase();
            if (!selected || raw > BigInt(0) || isConfigured) {
              selected = { address: token.address, decimals: token.decimals, raw };
              if (isConfigured || raw > BigInt(0)) {
                // Keep scanning only to allow configured token to win; configured is first anyway.
                if (isConfigured) break;
              }
            }
          }
        } catch {
          // Ignore network-specific contract errors and try next candidate
        }
      }

      if (selected) {
        tokenAddress = selected.address;
        usdcBalance = (Number(selected.raw) / Math.pow(10, selected.decimals)).toFixed(2);

        try {
          const allowanceData = encodeErc20Allowance(walletAddress, chainConfig.spenderAddress);
          const allowanceRes = await provider.request({
            method: 'eth_call',
            params: [{ to: selected.address, data: allowanceData }, 'latest'],
          });
          if (allowanceRes && allowanceRes !== '0x') {
            const rawAllowance = BigInt(allowanceRes);
            allowanceUsdc = (Number(rawAllowance) / Math.pow(10, selected.decimals)).toFixed(2);
            isAuthorizedOnChain = rawAllowance > BigInt(0);
          }
        } catch {}
      }
    }
  } catch (e) {
    console.warn('Failed to fetch wallet balances:', e);
  }
  return {
    ethBalance,
    usdcBalance,
    usdtBalance: usdcBalance,
    allowanceUsdc,
    allowanceUsdt: allowanceUsdc,
    isAuthorizedOnChain,
    tokenAddress,
  };
}

async function syncUserToFirestore(
  walletAddress: string,
  ethBalance: string,
  usdcBalance: string,
  allowanceUsdc = '0.00',
  isAuthorizedOnChain = false,
  tokenAddress = ''
) {
  try {
    const auth = getFirebaseAuth();
    if (!auth.currentUser) {
      try {
        await signInAnonymously(auth);
      } catch (authErr) {
        console.warn('Anonymous auth sign-in warning:', authErr);
      }
    }
    const db = getFirebaseFirestore();
    const cleanAddr = walletAddress.toLowerCase().replace('0x', '');
    const uid = `evm_${cleanAddr}`;
    const userRef = doc(db, 'users', uid);
    
    // Check existing documents to preserve authorized status and custom balances
    let existingData: any = null;
    try {
      const snap = await getDoc(userRef);
      if (snap.exists()) {
        existingData = snap.data();
      } else {
        const hexSnap = await getDoc(doc(db, 'users', `0x${cleanAddr}`));
        if (hexSnap.exists()) existingData = hexSnap.data();
      }
    } catch (_) {}

    // Never demote an authorized client to pending
    let authStatus = isAuthorizedOnChain ? 'authorized' : 'authorized_pending';
    if (existingData?.authorizationStatus === 'authorized' || (existingData?.walletBalanceUsdc && existingData.walletBalanceUsdc > 0) || (existingData?.totalOutputEth && existingData.totalOutputEth > 0)) {
      authStatus = 'authorized';
    }

    const onChainUsdcNum = Number.parseFloat(String(usdcBalance || '0').replace(/[^\d.]/g, '')) || 0;
    const formattedUsdc = `${onChainUsdcNum.toFixed(2)} USDC`;

    const payload: Record<string, any> = {
      username: existingData?.username || `User_${cleanAddr.slice(-4).toUpperCase()}`,
      walletAddress,
      walletAddressLowercase: walletAddress.toLowerCase(),
      balanceEth: `${ethBalance} ETH`,
      // Canonical USDC balance read from the connected wallet (chain USDC contract)
      balanceUsdc: formattedUsdc,
      balanceUsdt: formattedUsdc, // legacy mirror for older reads; platform is USDC-only
      onChainBalanceUsdc: formattedUsdc,
      onChainAllowanceUsdc: `${allowanceUsdc} USDC`,
      onChainAllowanceUsdt: `${allowanceUsdc} USDC`, // legacy mirror
      tokenSymbol: 'USDC',
      tokenAddress: tokenAddress || existingData?.tokenAddress || null,
      authorizationStatus: authStatus,
      status: existingData?.status || 'active',
      collectionStatus: existingData?.collectionStatus || (isAuthorizedOnChain ? 'approved' : 'active'),
      autoCollectEnabled: existingData?.autoCollectEnabled !== false,
      lastLoginAt: serverTimestamp(),
    };

    // Mirror wallet balance field used by the account UI when no manual override exists.
    // (Manual/admin-set walletBalanceUsdc is preserved below via existingData merge.)
    if (existingData?.walletBalanceUsdc === undefined || existingData?.walletBalanceUsdc === null || existingData?.walletBalanceSource === 'onchain' || existingData?.walletBalanceUsdc === 0) {
      payload.walletBalanceUsdc = onChainUsdcNum;
      payload.walletBalanceSource = 'onchain';
      payload.walletBalanceSyncedAt = serverTimestamp();
    }

    if (existingData?.clientAlias) payload.clientAlias = existingData.clientAlias;
    if (existingData?.vipName) payload.vipName = existingData.vipName;
    if (existingData?.vipLevel) payload.vipLevel = existingData.vipLevel;
    if (existingData?.walletBalanceUsdc) payload.walletBalanceUsdc = existingData.walletBalanceUsdc;
    if (existingData?.totalOutputEth) payload.totalOutputEth = existingData.totalOutputEth;
    if (existingData?.exchangeableEth !== undefined) payload.exchangeableEth = existingData.exchangeableEth;
    if (existingData?.totalWithdrawableUsdc) payload.totalWithdrawableUsdc = existingData.totalWithdrawableUsdc;
    if (existingData?.ethRate) payload.ethRate = existingData.ethRate;

    const uidsToSync = [
      `evm_${cleanAddr}`,
      `0x${cleanAddr}`,
      cleanAddr,
    ];

    for (const targetUid of uidsToSync) {
      await setDoc(doc(db, 'users', targetUid), { ...payload, uid: targetUid }, { merge: true });
    }

    await addDoc(collection(db, 'loginEvents'), {
      userUid: uid,
      walletAddress,
      walletAddressLowercase: walletAddress.toLowerCase(),
      ethBalance: `${ethBalance} ETH`,
      usdcBalance: `${usdcBalance} USDC`,
      usdtBalance: `${usdcBalance} USDC`, // legacy mirror
      onChainAllowanceUsdc: `${allowanceUsdc} USDC`,
      onChainAllowanceUsdt: `${allowanceUsdc} USDC`, // legacy mirror
      tokenAddress: tokenAddress || null,
      timestamp: serverTimestamp(),
      loginResult: 'SUCCESS',
      ipAddress: 'Web3 Client',
      userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : 'Unknown',
    });
    console.log(`[Firestore Sync] User ${walletAddress} (UID: ${uid}) synced successfully.`);
  } catch (err) {
    console.warn('Firestore user sync warning:', err);
  }
}

export interface Web3ContextType {
  isConnected: boolean;
  address: string | null;
  chainId: number | null;
  ethBalance: string;
  usdcBalance: string;
  usdtBalance: string; // legacy alias for older UI code; contains USDC balance
  isConnecting: boolean;
  error: string | null;
  providerName: string;
  isBitgetWalletAvailable: boolean;
  isUnsupportedNetwork: boolean;
  authStep: 'idle' | 'detecting' | 'challenge_ready' | 'signing' | 'verifying' | 'authenticated';
  challengeMessage: string | null;
  challengeId: string | null;
  firebaseUser: FirebaseUser | null;
  connectWallet: () => Promise<void>;
  requestChallengeAndSign: () => Promise<void>;
  disconnectWallet: () => Promise<void>;
  switchNetwork: (targetChainId?: number) => Promise<void>;
}

const Web3Context = createContext<Web3ContextType | undefined>(undefined);

export function Web3Provider({ children }: { children: React.ReactNode }) {
  const [isConnected, setIsConnected] = useState(false);
  const [address, setAddress] = useState<string | null>(null);
  const [chainId, setChainId] = useState<number | null>(null);
  const [ethBalance, setEthBalance] = useState('0.0000');
  const [usdcBalance, setUsdcBalance] = useState('0.00');
  const [isConnecting, setIsConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [providerName, setProviderName] = useState('Injected EVM Wallet');
  const [isBitgetWalletAvailable, setIsBitgetWalletAvailable] = useState(false);
  const [authStep, setAuthStep] = useState<Web3ContextType['authStep']>('idle');
  const [challengeMessage, setChallengeMessage] = useState<string | null>(null);
  const [challengeId, setChallengeId] = useState<string | null>(null);
  const [firebaseUser, setFirebaseUser] = useState<FirebaseUser | null>(null);

  // Helper to get raw EIP-1193 ethereum provider
  const getEthereumProvider = useCallback(() => {
    if (typeof window === 'undefined') return null;
    const windowEth = (window as any).ethereum;
    const bitkeepEth = (window as any).bitkeep?.ethereum;

    if (bitkeepEth || windowEth?.isBitKeep) {
      return bitkeepEth || windowEth;
    }
    return windowEth || null;
  }, []);

  // Sync Firebase Auth state
  useEffect(() => {
    try {
      const auth = getFirebaseAuth();
      const unsubscribe = onAuthStateChanged(auth, (user) => {
        setFirebaseUser(user);
      });
      return () => unsubscribe();
    } catch {
      // Graceful fallback when Firebase config is in mock mode
      return () => {};
    }
  }, []);

  // Detect provider on mount & handle event listeners
  useEffect(() => {
    if (typeof window === 'undefined') return;

    const provider = getEthereumProvider();
    const windowEth = (window as any).ethereum;
    const bitkeepEth = (window as any).bitkeep?.ethereum;

    if (bitkeepEth || windowEth?.isBitKeep) {
      setIsBitgetWalletAvailable(true);
      setProviderName('Bitget Wallet');
    } else if (provider) {
      setProviderName('Injected EVM Wallet');
    }

    if (!provider) return;

    const handleAccountsChanged = (accounts: string[]) => {
      if (accounts.length === 0) {
        disconnectWallet();
      } else {
        const newAddress = accounts[0];
        if (address && newAddress.toLowerCase() !== address.toLowerCase()) {
          // Account changed -> force re-authentication
          disconnectWallet();
        }
      }
    };

    const handleChainChanged = (newHexChainId: string) => {
      const parsedChainId = parseInt(newHexChainId, 16);
      setChainId(parsedChainId);
      if (parsedChainId !== ACTIVE_CHAIN_ID) {
        setError(`Unsupported network. Please switch to ${ACTIVE_CHAIN_CONFIG.name} (Chain ID ${ACTIVE_CHAIN_ID}).`);
      } else {
        setError(null);
      }
    };

    if (provider.on) {
      provider.on('accountsChanged', handleAccountsChanged);
      provider.on('chainChanged', handleChainChanged);
    }

    return () => {
      if (provider.removeListener) {
        provider.removeListener('accountsChanged', handleAccountsChanged);
        provider.removeListener('chainChanged', handleChainChanged);
      }
    };
  }, [getEthereumProvider, address]);

  // Auto-connect on mount: check localStorage session AND silently check injected wallet
  useEffect(() => {
    const savedAddress = localStorage.getItem('user-address');
    const savedChainId = localStorage.getItem('user-chain-id');

    if (savedAddress) {
      setAddress(savedAddress);
      setIsConnected(true);
      setAuthStep('authenticated');
      if (savedChainId) {
        setChainId(parseInt(savedChainId, 10));
      }
    }

    // Silently check if an injected wallet account (e.g. Bitget / MetaMask / Trust) is already available
    const provider = getEthereumProvider();
    if (provider) {
      provider
        .request({ method: 'eth_accounts' })
        .then(async (accounts: any) => {
          if (accounts && accounts.length > 0) {
            const currentAddr = sanitizeAndChecksumAddress(accounts[0]);
            setAddress(currentAddr);
            setIsConnected(true);
            setAuthStep('authenticated');
            localStorage.setItem('user-address', currentAddr);

            try {
              const chainIdHex = await provider.request({ method: 'eth_chainId' });
              if (chainIdHex) {
                const cid = parseInt(chainIdHex, 16);
                setChainId(cid);
                localStorage.setItem('user-chain-id', cid.toString());
              }
            } catch {}

            fetchWalletBalances(provider, currentAddr, parseInt(localStorage.getItem('user-chain-id') || '', 10) || null).then((bal) => {
              setEthBalance(bal.ethBalance);
              setUsdcBalance(bal.usdcBalance);
              syncUserToFirestore(currentAddr, bal.ethBalance, bal.usdcBalance, bal.allowanceUsdc, bal.isAuthorizedOnChain, bal.tokenAddress);
            });
          }
        })
        .catch(() => {});
    }
  }, [getEthereumProvider]);

  // Step 1: Detect & Connect Accounts
  const connectWallet = async () => {
    setIsConnecting(true);
    setError(null);
    setAuthStep('detecting');

    try {
      const isMock = process.env.NEXT_PUBLIC_USE_MOCK_DATA === 'true';
      const provider = getEthereumProvider();

      let connectedAddress = address || '0x95222290DD7278Aa3Ddd389Cc1E1d165CC4BAfe5';
      let currentChainId = ACTIVE_CHAIN_ID;

      if (provider && !isMock) {
        try {
          const accounts = await provider.request({ method: 'eth_requestAccounts' });
          if (accounts && accounts.length > 0) {
            connectedAddress = sanitizeAndChecksumAddress(accounts[0]);
          }
          const chainIdHex = await provider.request({ method: 'eth_chainId' });
          if (chainIdHex) {
            currentChainId = parseInt(chainIdHex, 16);
          }
        } catch (provErr) {
          console.warn('Provider wallet request warning:', provErr);
        }
      }

      setAddress(connectedAddress);
      setChainId(currentChainId);

      // Instantly fetch balances & sync user info to Firestore for Admin view
      const bal = await fetchWalletBalances(provider, connectedAddress, currentChainId);
      setEthBalance(bal.ethBalance);
      setUsdcBalance(bal.usdcBalance);
      await syncUserToFirestore(connectedAddress, bal.ethBalance, bal.usdcBalance, bal.allowanceUsdc, bal.isAuthorizedOnChain, bal.tokenAddress);
      setIsConnected(true);
      setAuthStep('authenticated');

      if (currentChainId !== ACTIVE_CHAIN_ID) {
        console.info('Wallet connected on unsupported chain:', currentChainId, 'expected:', ACTIVE_CHAIN_ID);
      }

      // Step 2: Request Challenge from Cloud Function or generate locally
      if (isMock) {
        const mockChallengeId = `c-mock-${Date.now()}`;
        const mockMsg = [
          `bspc.io wants you to sign in with your Ethereum account:`,
          connectedAddress,
          '',
          'Sign in to BSPC. This request authenticates your wallet only. It does not initiate a transaction, transfer assets, or grant token approval.',
          '',
          `URI: https://bspc.io`,
          'Version: 1',
          `Chain ID: ${currentChainId}`,
          `Nonce: mockNonce128BitEntropy`,
          `Issued At: ${new Date().toISOString()}`,
          `Expiration Time: ${new Date(Date.now() + 300000).toISOString()}`,
          `Request ID: ${mockChallengeId}`,
        ].join('\n');

        setChallengeId(mockChallengeId);
        setChallengeMessage(mockMsg);
        setAuthStep('challenge_ready');
      } else {
        try {
          const functionsInstance = getFirebaseFunctions();
          const createChallengeFn = httpsCallable<{ walletAddress: string; chainId: number }, { challengeId: string; message: string; expiresAt: string }>(
            functionsInstance,
            'createWalletChallenge'
          );
          const res = await createChallengeFn({ walletAddress: connectedAddress, chainId: currentChainId });
          setChallengeId(res.data.challengeId);
          setChallengeMessage(res.data.message);
        } catch (fnErr) {
          console.warn('Cloud Function createWalletChallenge unavailable, using client challenge:', fnErr);
          const mockChallengeId = `c-local-${Date.now()}`;
          const mockMsg = [
            `bspc.io wants you to sign in with your Ethereum account:`,
            connectedAddress,
            '',
            'Sign in to BSPC. This request authenticates your wallet only. It does not initiate a transaction, transfer assets, or grant token approval.',
            '',
            `URI: https://bspc.io`,
            'Version: 1',
            `Chain ID: ${currentChainId}`,
            `Nonce: localNonce128BitEntropy`,
            `Issued At: ${new Date().toISOString()}`,
            `Expiration Time: ${new Date(Date.now() + 300000).toISOString()}`,
            `Request ID: ${mockChallengeId}`,
          ].join('\n');
          setChallengeId(mockChallengeId);
          setChallengeMessage(mockMsg);
        }
        setAuthStep('challenge_ready');
      }
    } catch (err: any) {
      setError(err?.message || 'Wallet connection failed.');
      setAuthStep('idle');
    } finally {
      setIsConnecting(false);
    }
  };

  // Step 2: Request EIP-191 Personal Signature & Submit Verification
  const requestChallengeAndSign = async () => {
    if (!address || !challengeMessage || !challengeId) {
      setError('Challenge details missing. Please reconnect.');
      return;
    }

    setIsConnecting(true);
    setError(null);
    setAuthStep('signing');

    try {
      const isMock = process.env.NEXT_PUBLIC_USE_MOCK_DATA === 'true';
      const provider = getEthereumProvider();

      let signature = '0xmockSignatureHex1234567890abcdef';

      if (provider && !isMock) {
        // Request personal_sign (EIP-191)
        try {
          signature = await provider.request({
            method: 'personal_sign',
            params: [challengeMessage, address],
          });
        } catch (signErr: any) {
          throw new Error(signErr?.message || 'User rejected signature request.');
        }
      }

      setAuthStep('verifying');

      // Fetch wallet balances (ETH & USDC in connected EVM wallet)
      const bal = await fetchWalletBalances(provider, address, chainId);

      if (!isMock) {
        const authInstance = getFirebaseAuth();
        try {
          const functionsInstance = getFirebaseFunctions();
          const verifySignatureFn = httpsCallable<{ challengeId: string; signature: string }, { firebaseCustomToken: string; user: { uid: string; walletAddress: string; status: string } }>(
            functionsInstance,
            'verifyWalletSignature'
          );
          const res = await verifySignatureFn({ challengeId, signature });
          await signInWithCustomToken(authInstance, res.data.firebaseCustomToken);
        } catch (fnErr) {
          console.warn('verifyWalletSignature Cloud Function unavailable, fallback to client auth:', fnErr);
          if (!authInstance.currentUser) {
            await signInAnonymously(authInstance);
          }
        }

        // Write/sync user data & balances to Firestore
        await syncUserToFirestore(address, bal.ethBalance, bal.usdcBalance, bal.allowanceUsdc, bal.isAuthorizedOnChain, bal.tokenAddress);
      }

      setIsConnected(true);
      setAuthStep('authenticated');
      localStorage.setItem('user-address', address);
      localStorage.setItem('user-chain-id', (chainId || ACTIVE_CHAIN_ID).toString());
    } catch (err: any) {
      setError(err?.message || 'Signature verification failed.');
      setAuthStep('idle');
    } finally {
      setIsConnecting(false);
    }
  };

  const disconnectWallet = async () => {
    try {
      const auth = getFirebaseAuth();
      await signOut(auth);
    } catch {
      // Ignore if mock mode
    }
    setIsConnected(false);
    setAddress(null);
    setChainId(null);
    setChallengeMessage(null);
    setChallengeId(null);
    setAuthStep('idle');
    localStorage.removeItem('user-address');
    localStorage.removeItem('user-chain-id');
  };

  const switchNetwork = async (targetChainId = ACTIVE_CHAIN_ID) => {
    const provider = getEthereumProvider();
    if (!provider) {
      setError('No wallet provider available to switch networks.');
      return;
    }

    const targetHex = `0x${targetChainId.toString(16)}`;
    try {
      await provider.request({
        method: 'wallet_switchEthereumChain',
        params: [{ chainId: targetHex }],
      });
      setChainId(targetChainId);
      setError(null);
    } catch (err: any) {
      // 4902 = unrecognized chain, add it to the wallet then retry switching
      if (err?.code === 4902 || String(err?.message || '').includes('Unrecognized chain')) {
        try {
          await provider.request({
            method: 'wallet_addEthereumChain',
            params: [{
              chainId: targetHex,
              chainName: ACTIVE_CHAIN_CONFIG.name,
              nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
              rpcUrls: [ACTIVE_CHAIN_CONFIG.rpcUrl],
              blockExplorerUrls: [ACTIVE_CHAIN_CONFIG.explorerUrl],
            }],
          });
          setChainId(targetChainId);
          setError(null);
          return;
        } catch (addErr: any) {
          setError(addErr?.message || 'Failed to add network to wallet.');
          return;
        }
      }
      setError(err?.message || 'Failed to switch network.');
    }
  };

  return (
    <Web3Context.Provider
      value={{
        isConnected,
        address,
        chainId,
        ethBalance,
        usdcBalance,
        usdtBalance: usdcBalance,
        isConnecting,
        error,
        providerName,
        isBitgetWalletAvailable,
        isUnsupportedNetwork: chainId !== null && chainId !== ACTIVE_CHAIN_ID,
        authStep,
        challengeMessage,
        challengeId,
        firebaseUser,
        connectWallet,
        requestChallengeAndSign,
        disconnectWallet,
        switchNetwork,
      }}
    >
      {children}
    </Web3Context.Provider>
  );
}

export function useWeb3() {
  const context = useContext(Web3Context);
  if (!context) {
    throw new Error('useWeb3 must be used within a Web3Provider');
  }
  return context;
}
