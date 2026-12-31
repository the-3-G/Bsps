import * as admin from 'firebase-admin';
import * as functions from 'firebase-functions/v1';

const period = 4 * 3600000;

// Only a trusted accounting service may supply closed-period snapshots.
// All amounts are integers. USDC prices and principal use millionths.
export function quoteInterest(principal: number, price: number): bigint {
  if (!Number.isSafeInteger(principal) || principal < 0 ||
      !Number.isSafeInteger(price) || price <= 0) throw new Error('Invalid interest inputs');
  const tiers = [[5000000,270],[3000000,198],[1000000,170],[500000,150],
    [300000,130],[100000,110],[10000,90],[1,70]];
  const bps = tiers.find(([minimum]) => principal >= minimum * 1e6)?.[1] ?? 0;
  return BigInt(principal) * BigInt(bps) * 10n ** 18n / (60000n * BigInt(price));
}

function wei(value: unknown): bigint {
  if (typeof value !== 'string' || !/^\d{1,78}$/.test(value)) throw new Error('Invalid ledger amount');
  return BigInt(value);
}

// Private ledger only. Never trust client-writable users or collectionRecords.
export const settleInterest = functions.pubsub.schedule('0 */4 * * *').timeZone('UTC')
  .onRun(async context => {
    const db = admin.firestore();
    const cutoff = Math.floor(Date.parse(context.timestamp) / period) * period;
    const reserve = db.doc('interestFunding/reserve');
    const queue = db.collection('interestPeriods').where('endMs', '<=', cutoff)
      .orderBy('endMs').limit(100);
    let cursor: FirebaseFirestore.QueryDocumentSnapshot | undefined;
    for (;;) {
      const page: FirebaseFirestore.QuerySnapshot = await (cursor ? queue.startAfter(cursor) : queue).get();
      if (page.empty) return;
      for (const snapshot of page.docs) {
        await db.runTransaction(async tx => {
          const input = (await tx.get(snapshot.ref)).data();
          if (!input) return;
          const { uid, endMs, principalMicros, ethPriceMicros } = input;
          if (typeof uid !== 'string' || !/^evm_[a-f0-9]{40}$/.test(uid) ||
              !Number.isSafeInteger(endMs) || endMs <= 0 || endMs % period ||
              endMs > cutoff || snapshot.id !== uid + '_' + endMs ||
              input.verified !== true) throw new Error('Invalid period ' + snapshot.id);
          const account = db.doc('interestAccounts/' + uid);
          const entry = account.collection('credits').doc(String(endMs));
          if ((await tx.get(entry)).exists) {
            tx.delete(snapshot.ref);
            return;
          }
          const amount = quoteInterest(principalMicros, ethPriceMicros);
          const available = wei((await tx.get(reserve)).get('availableWei'));
          if (amount > available) throw new Error('Insufficient interest funding');
          const balance = await tx.get(account);
          const previous = balance.exists ? wei(balance.get('balanceWei')) : 0n;
          tx.update(reserve, { availableWei: String(available - amount) });
          tx.set(account, { balanceWei: String(previous + amount) }, { merge: true });
          tx.create(entry, { endMs, principalMicros, ethPriceMicros, amountWei: String(amount),
            postedAt: admin.firestore.FieldValue.serverTimestamp() });
          tx.delete(snapshot.ref);
        });
      }
      cursor = page.docs[page.docs.length - 1];
    }
  });
