#!/usr/bin/env node
// Runs one of the periodic jobs that Firebase Cloud Scheduler would run on the
// Blaze plan. The project stays on Spark (free), so GitHub Actions cron calls
// these exported job functions from functions/lib/index.js directly — the exact
// same code Cloud Scheduler would invoke.
//
// Usage: node scripts/run-scheduled-task.mjs <sync|accrual|auto-collect>
//
// Required env (set via GitHub repo secrets in CI, or functions/.env locally):
//   GOOGLE_APPLICATION_CREDENTIALS  path to a service-account JSON (CI)
//   SPENDER_PRIVATE_KEY             spender key (auto-collect only)
//   RPC_URL, USDC_CONTRACT_ADDRESS, ...  (same vars as functions/.env)

import { createRequire } from 'node:module';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const TASKS = {
  sync: 'jobSyncOnChainDeposits',
  accrual: 'jobAccrueUsdcInterest',
  'auto-collect': 'jobAutoCollectApprovedUsdc',
};

const task = process.argv[2];
if (!TASKS[task]) {
  console.error(`Usage: node scripts/run-scheduled-task.mjs <${Object.keys(TASKS).join('|')}>`);
  process.exit(2);
}

// Load functions/.env for local runs; in CI the workflow provides env directly.
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const envFile = join(repoRoot, 'functions', '.env');
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined && !m[2].startsWith('#')) {
      process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
    }
  }
}

const require = createRequire(import.meta.url);
const fnName = TASKS[task];
const jobs = require(join(repoRoot, 'functions', 'lib', 'index.js'));
const job = jobs[fnName];
if (typeof job !== 'function') {
  console.error(`Job ${fnName} not found in functions/lib/index.js — run: npm --prefix functions run build`);
  process.exit(1);
}

console.log(`[run-scheduled-task] starting ${task} -> ${fnName}`);
const startedAt = Date.now();
try {
  const result = await job();
  if (result !== undefined) {
    console.log('[run-scheduled-task] result', JSON.stringify(result, null, 2).slice(0, 4000));
  }
  console.log(`[run-scheduled-task] ${task} OK in ${Date.now() - startedAt}ms`);
} catch (err) {
  console.error(`[run-scheduled-task] ${task} FAILED`, err);
  process.exit(1);
}
