# Firestore Collections Schema & Data Model

This document provides the authoritative schema specification for Cloud Firestore collections in project `bspc-be4f8`.

---

## Key Data Model Updates (Phase 6)

1. **`walletChallenges/{challengeId}`**: Stored timestamps (`issuedAt`, `expiresAt`, `usedAt`, `createdAt`) use Firestore `Timestamp` objects. Stores `nonceHash` (SHA-256), `message` (EIP-4361 string), `domain`, `uri`, `status` (`'pending' | 'consumed' | 'expired' | 'revoked'`). Client read & write are strictly denied (`allow read, write: if false;`).
2. **`loginEvents/{eventId}`**: Audit log of security authentication events (`eventType`: `'CHALLENGE_CREATED'`, `'LOGIN_SUCCESS'`, `'INVALID_SIGNATURE'`, `'UNSUPPORTED_CHAIN'`). Client writes are strictly denied (`allow create: if false;`).
3. **`users/{uid}`**: User UID format for Web3 wallet users is `evm_<lowercase-address-without-0x>`. Custom claim set is `{ actorType: "wallet_user" }`. `createdAt` is preserved across logins.

---

## Collection Definitions

### `walletChallenges/{challengeId}`
- **Purpose**: Server-managed challenge nonces for EIP-4361 wallet sign-in.
- **Access Control**: Client read: DENIED (`if false`); Client write: DENIED (`if false`); Server-only.
- **Fields**:
  - `challengeId`: `string` [Immutable]
  - `walletAddress`: `string` (EIP-55 checksummed)
  - `walletAddressLowercase`: `string`
  - `chainId`: `number` (Sepolia `11155111`)
  - `nonceHash`: `string` (SHA-256 hash of plaintext nonce)
  - `message`: `string` (Full EIP-4361 formatted string)
  - `domain`: `string` (`bspc.io`)
  - `uri`: `string` (`https://bspc.io`)
  - `issuedAt`: `Timestamp`
  - `expiresAt`: `Timestamp` (300 seconds TTL)
  - `usedAt`: `Timestamp | null`
  - `status`: `'pending' | 'consumed' | 'expired' | 'revoked'`
  - `requestIpHash`: `string` (SHA-256 hash of IP)
  - `userAgentHash`: `string` (SHA-256 hash of user agent)
  - `createdAt`: `Timestamp`

### `loginEvents/{eventId}`
- **Purpose**: Audit log of login events and security alerts.
- **Access Control**: Client read: Owner or Admin; Client write: DENIED (`if false`); Server-only.
- **Fields**:
  - `eventId`: `string` [Immutable]
  - `eventType`: `string`
  - `success`: `boolean`
  - `walletAddress`: `string`
  - `reasonCode`: `string`
  - `ipHash`: `string`
  - `userAgentSummary`: `string`
  - `createdAt`: `Timestamp`

### `depositEvents/{walletLowercase_slotKey}`
- **Purpose**: Balance-delta deposit detections produced by the 5-minute on-chain balance poller; promoted to `verified` when the transaction indexer finds matching on-chain USDC transfers.
- **Access Control**: Client read: any signed-in user; Client write: DENIED (`if false`); Server-only writes.
- **Fields**:
  - `id`: `string` [Immutable] (`<walletLowercase>_<YYYY-MM-DD-HHMM>`)
  - `userUid`: `string`
  - `walletAddress`: `string`
  - `walletAddressLowercase`: `string`
  - `chainId`: `number`
  - `tokenAddress`: `string` (USDC contract)
  - `depositDeltaUsdc`: `number`
  - `onChainDepositUsdc`: `number`
  - `allowanceUsdc`: `number`
  - `blockNumber`: `number | null`
  - `slotKey`: `string` (5-minute slot)
  - `status`: `'detected' | 'verified'`
  - `detectedAt`: `Timestamp`
  - `verifiedAt`: `Timestamp?`
  - `verifiedBlockNumber`: `number?`
  - `verifiedTransactionHashes`: `string[]?`

### `usdcTransactions/{chainId}-{txHash}-{logIndex}[-out]`
- **Purpose**: Verified per-transfer USDC records written by the 4-hour transaction indexer (`eth_getLogs` on the USDC `Transfer` event). Outbound records for a second client wallet append `-out` to the id.
- **Access Control**: Client read: any signed-in user; Client write: DENIED (`if false`); Server-only writes.
- **Fields**:
  - `recordId`: `string` [Immutable]
  - `userUid`: `string`
  - `walletAddress`: `string`
  - `walletAddressLowercase`: `string`
  - `direction`: `'in' | 'out'`
  - `counterpartyAddress`: `string`
  - `chainId`: `number`
  - `tokenAddress`: `string`
  - `amountBaseUnits`: `string` (base-unit string)
  - `amountUsdc`: `number`
  - `transactionHash`: `string`
  - `logIndex`: `number`
  - `blockNumber`: `number`
  - `confirmationCount`: `number`
  - `status`: `'pending' | 'confirmed'`
  - `createdAt`: `Timestamp`
  - `createdAtIso`: `string`

### `interestAccruals/{userUid}_{slotKey}`
- **Purpose**: Idempotent per-cycle interest credits from the 4-hour accrual job (6×/day, UTC slots `YYYY-MM-DD-S0..S5`), priced from the admin interest table (`config/vipTiers`) with a legacy daily-rate ladder fallback.
- **Access Control**: Client read: any signed-in user; Client write: DENIED (`if false`); Server-only writes.
- **Fields**:
  - `accrualId`: `string` [Immutable] (`<userUid>_<slotKey>`)
  - `userUid`: `string`
  - `walletAddress`: `string | null`
  - `walletAddressLowercase`: `string | null`
  - `principalUsdc`: `number`
  - `dailyRate`: `number` (daily fraction, e.g. `0.007`)
  - `cycleRate`: `number` (`dailyRate / 6`)
  - `interestUsdc`: `number`
  - `slotKey`: `string`
  - `slotIndex`: `number` (0..5)
  - `dayKey`: `string`
  - `status`: `'credited'`
  - `rateSource`: `'admin_vip_tiers' | 'default_daily_ladder'`
  - `createdAt`: `Timestamp`
  - `createdAtIso`: `string`

### `systemConfig/monitoringStatus`
- **Purpose**: Health summary of the scheduled monitoring jobs, merged after every run so the dashboard can display job freshness and error counts.
- **Access Control**: Client read/write: open (`if true`, matches existing `systemConfig` rule); primarily written by Cloud Functions.
- **Fields** (all merged per run):
  - `lastDepositSyncAt`: `Timestamp`, `lastDepositSyncAtIso`: `string`, `depositSyncSlot`, `depositSyncScanned`, `depositSyncSynced`, `depositSyncDepositsDetected`, `depositSyncErrors`, `depositSyncOk`
  - `lastTxIndexingAt`: `Timestamp`, `txIndexingOk`, `txIndexingMode`, `txIndexingLastBlock`, `txIndexingLatestBlock`, `txIndexingTxs`, `txIndexingInbound`, `txIndexingLogs`, `txIndexingDepositsVerified`, `txIndexingErrors`, `txIndexingClients`
  - `lastInterestAccrualAt`: `Timestamp`, `interestAccrualSlot`, `interestAccrualRateSource`, `interestAccrualProcessed`, `interestAccrualCredited`, `interestAccrualSkipped`, `interestAccrualErrors`, `interestAccrualNextRunAt`
  - `lastFullMonitorAt`: `Timestamp`, `lastFullMonitorAtIso`: `string`, `updatedAt`: `Timestamp`, `updatedAtIso`: `string`

### `systemConfig/usdcTransferIndexer`
- **Purpose**: Block cursor for incremental USDC `Transfer` indexing (`lastIndexedBlock`, advanced only after a batch completes; reorg margin of 12 confirmations is applied before the cursor).
- **Access Control**: Server-only writes; follows the `systemConfig` rule.

### `config/vipTiers`
- **Purpose**: Admin-editable interest table consumed by the accrual engine and mirrored live in the dApp (`tiers[]` with `vip`, `name`, `amountMin`, `amountMax`, `interestRate` as a daily percent string such as `"0.28334%"`).
- **Access Control**: Client read/write: open (`if true`); edited via the admin VIP tiers page.
