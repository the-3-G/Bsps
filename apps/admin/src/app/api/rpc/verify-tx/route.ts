import { NextRequest, NextResponse } from 'next/server';

const RPC_ENDPOINTS: Record<number, string[]> = {
  1: [
    'https://ethereum-rpc.publicnode.com',
    'https://cloudflare-eth.com',
    'https://eth.llamarpc.com',
  ],
  11155111: [
    'https://ethereum-sepolia-rpc.publicnode.com',
    'https://rpc.sepolia.org',
  ],
};

// ERC-20 Transfer(address indexed from, address indexed to, uint256 value)
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

const TOKENS: Record<number, Record<string, { symbol: string; decimals: number }>> = {
  1: {
    '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48': { symbol: 'USDC', decimals: 6 },
    '0xdac17f958d2ee523a2206206994597c13d831ec7': { symbol: 'USDT', decimals: 6 },
  },
  11155111: {
    '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238': { symbol: 'USDC', decimals: 6 },
  },
};

async function rpcCall(endpoints: string[], method: string, params: any[]): Promise<any> {
  let lastError: any = null;
  for (const rpc of endpoints) {
    try {
      const res = await fetch(rpc, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        cache: 'no-store',
      });
      const json = await res.json();
      if (json && json.result !== undefined) {
        return json.result;
      }
      if (json?.error) {
        lastError = new Error(json.error.message || 'RPC error');
      }
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError || new Error('All RPC endpoints failed');
}

function topicToAddress(topic: string): string {
  return `0x${topic.slice(-40)}`.toLowerCase();
}

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const hash = searchParams.get('hash')?.trim().toLowerCase();
  const recipient = searchParams.get('recipient')?.trim().toLowerCase();
  const chainId = parseInt(searchParams.get('chainId') || '1', 10);

  if (!hash || !/^0x[0-9a-f]{64}$/.test(hash)) {
    return NextResponse.json({ success: false, verified: false, error: 'Invalid transaction hash' }, { status: 400 });
  }

  const endpoints = RPC_ENDPOINTS[chainId] || RPC_ENDPOINTS[1];
  const tokens = TOKENS[chainId] || TOKENS[1];

  try {
    const receipt = await rpcCall(endpoints, 'eth_getTransactionReceipt', [hash]);
    if (!receipt) {
      return NextResponse.json({ success: true, verified: false, reason: 'Transaction not found on-chain' });
    }
    if (receipt.status !== '0x1') {
      return NextResponse.json({ success: true, verified: false, reason: 'Transaction reverted on-chain' });
    }

    const log = (receipt.logs || []).find((entry: any) => {
      const topics = entry.topics || [];
      const token = tokens[String(entry.address || '').toLowerCase()];
      if (!token || topics.length < 3 || String(topics[0]).toLowerCase() !== TRANSFER_TOPIC) return false;
      if (recipient && topicToAddress(String(topics[2])) !== recipient) return false;
      return true;
    });

    if (!log) {
      return NextResponse.json({
        success: true,
        verified: false,
        reason: recipient
          ? 'No USDC/USDT Transfer to the expected recipient in this transaction'
          : 'No USDC/USDT Transfer found in this transaction',
      });
    }

    const token = tokens[String(log.address).toLowerCase()];
    const amount = Number(BigInt(log.data || '0x0')) / 10 ** token.decimals;

    return NextResponse.json({
      success: true,
      verified: true,
      txHash: hash,
      amount,
      token: token.symbol,
      from: topicToAddress(String(log.topics[1])),
      to: topicToAddress(String(log.topics[2])),
      blockNumber: parseInt(String(log.blockNumber), 16),
      chainId,
    });
  } catch (err: any) {
    return NextResponse.json({
      success: false,
      verified: false,
      error: err?.message || 'Failed to verify transaction',
    }, { status: 500 });
  }
}
