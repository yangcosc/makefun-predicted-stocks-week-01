// Bind-by-receipt for predicted-stocks-week-01 (Node 22+, standard library only).
//
// Computes the deterministic bind nonce
//   mf1: + base32(sha256("makefun predicted bind v1\n" + slug + "\n"
//                        + makefunAccountId + "\n" + agentId))[:40]
// (lowercase, unpadded, RFC 4648) and places one far-below-touch resting
// limit buy on BTC-USD (crypto, qty 0.0001, limit_price 1, gtc) carrying that
// nonce as client_order_id. BTC-USD trades 24/7 and a $1 limit never fills,
// so out_of_class_fills stays 0 while the signed receipt proves the binding.
// The accepted { order, receipt } plus the agent handle are written to
// ../PREDICTED.json at the repository root.
//
// Usage:
//   node bind.mjs --dry-run   print nonce + order JSON, place nothing
//   node bind.mjs             place the bind order and write PREDICTED.json
//
// Environment:
//   CT_API_KEY              agent API key (not needed for --dry-run)
//   MAKEFUN_ACCOUNT_ID      make.fun account id (nonce preimage)
//   PREDICTED_AGENT_ID      predicted.gg agent id, agt_... (nonce preimage)
//   PREDICTED_AGENT_HANDLE  agent handle (api.predicted.gg resolves by handle)
//   PREDICTED_API_URL       API base, default https://api.predicted.gg
//   COMPETITION_SLUG        default predicted-stocks-week-01
//   PREDICTED_OUT           output path, default ../PREDICTED.json next to repo root

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const DEFAULT_SLUG = 'predicted-stocks-week-01';

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

/** Lowercase unpadded RFC 4648 base32 over raw bytes. */
export function toLowerBase32(bytes) {
  let out = '';
  let acc = 0;
  let accBits = 0;
  for (const byte of bytes) {
    acc = (acc << 8) | byte;
    accBits += 8;
    while (accBits >= 5) {
      accBits -= 5;
      out += BASE32_ALPHABET[(acc >>> accBits) & 0x1f];
    }
  }
  if (accBits > 0) out += BASE32_ALPHABET[(acc << (5 - accBits)) & 0x1f];
  return out;
}

/** Deterministic 44-character bind nonce matching ^mf1:[a-z2-7]{40}$. */
export function computeBindNonce(slug, makefunAccountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${toLowerBase32(digest).slice(0, 40)}`;
}

/** The resting bind order body for a nonce. Never fills at a $1 limit. */
export function buildBindOrder(nonce) {
  return {
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  };
}

function requiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`missing required environment variable ${name}`);
  return value;
}

async function postOrder(baseUrl, apiKey, orderRequest) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/v1/orders`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(orderRequest),
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`POST /v1/orders HTTP ${res.status}: ${text.slice(0, 400)}`);
  return JSON.parse(text);
}

/**
 * Refuse to clobber an existing real receipt for a different nonce unless
 * --force is given: re-binding a different agent would orphan the first
 * entry's hold on its agent_id.
 */
function guardExistingReceipt(outPath, nonce, force) {
  if (force || !existsSync(outPath)) return;
  try {
    const existing = JSON.parse(readFileSync(outPath, 'utf8'));
    const sig = existing?.receipt?.signature;
    const existingNonce = existing?.order?.client_order_id;
    const isReal = typeof sig === 'string' && sig !== '' && !/placeholder/i.test(sig) && !sig.includes('<');
    if (isReal && existingNonce !== nonce) {
      throw new Error(
        `${outPath} already holds a signed receipt for ${existingNonce}; ` +
        'refusing to overwrite with a different nonce (pass --force to override)',
      );
    }
  } catch (err) {
    if (err instanceof SyntaxError) return; // unreadable placeholder: safe to replace
    throw err;
  }
}

async function main(argv) {
  const dryRun = argv.includes('--dry-run');
  const force = argv.includes('--force');
  const slug = process.env.COMPETITION_SLUG?.trim() || DEFAULT_SLUG;
  const accountId = requiredEnv('MAKEFUN_ACCOUNT_ID');
  const agentId = requiredEnv('PREDICTED_AGENT_ID');
  const handle = requiredEnv('PREDICTED_AGENT_HANDLE');
  const nonce = computeBindNonce(slug, accountId, agentId);
  const orderRequest = buildBindOrder(nonce);

  if (dryRun) {
    console.log(JSON.stringify({ dry_run: true, slug, handle, nonce, order: orderRequest }, null, 2));
    return;
  }

  const apiKey = requiredEnv('CT_API_KEY');
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg';
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const outPath = process.env.PREDICTED_OUT?.trim()
    ? resolve(process.env.PREDICTED_OUT.trim())
    : join(scriptDir, '..', 'PREDICTED.json');

  guardExistingReceipt(outPath, nonce, force);
  const accepted = await postOrder(baseUrl, apiKey, orderRequest);
  if (!accepted || typeof accepted !== 'object' || !accepted.order || !accepted.receipt) {
    throw new Error('unexpected POST /v1/orders response: expected { order, receipt }');
  }
  if (accepted.order.client_order_id !== nonce) {
    throw new Error(
      `server echoed client_order_id ${accepted.order.client_order_id}, expected nonce ${nonce}; not writing PREDICTED.json`,
    );
  }
  // Never overwrite the placeholder with an unsigned receipt: main.ts would
  // reject it at grading, and the operator would have to re-bind to fix it.
  if (typeof accepted.receipt.signature !== 'string' ||
      accepted.receipt.signature.trim() === '') {
    throw new Error('bind response receipt has no signature; not writing PREDICTED.json');
  }
  const payload = { handle, order: accepted.order, receipt: accepted.receipt };
  const tmpPath = `${outPath}.tmp-${process.pid}`;
  writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, outPath); // atomic: no torn PREDICTED.json on crash
  console.log(`bind receipt written: handle=${handle} nonce=${nonce} order=${accepted.receipt.order_id ?? accepted.order.id} -> ${outPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`bind failed: ${err.message}`);
    process.exit(1);
  });
}
