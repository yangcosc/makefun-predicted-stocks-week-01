// Sandbox entrypoint for predicted-stocks-week-01 (Node 22, standard library only).
//
// The make.fun grading sandbox has no network and no secrets. All this program
// does is validate the bind receipt committed at the repository root
// (PREDICTED.json) and copy it byte-for-byte to the output directory, where
// make.fun reads it alongside its own signed window snapshot. The live bot
// (node/bot.mjs) runs on our own infrastructure, never in this sandbox.
//
// Behaviour:
//   - Reads $MAKEFUN_BOT_DIR/PREDICTED.json   (default /bot)
//   - Validates structure (see validateBindFile below). Any failure prints a
//     clear reason to stderr and exits 1 without writing output. In
//     particular the committed placeholder PREDICTED.json fails validation
//     until node/bind.mjs has replaced it with a real signed receipt.
//   - On success writes the exact input bytes to
//     $MAKEFUN_OUTPUT_DIR/PREDICTED.json (default /output) and prints a
//     one-line summary. Output bytes are identical across repeated runs.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// Hard gate (bind_file): PREDICTED.json must fit in 16,384 bytes.
const MAX_BIND_BYTES = 16384;
const NONCE_RE = /^mf1:[a-z2-7]{40}$/;

function fail(reason: string): never {
  console.error(`PREDICTED.json invalid: ${reason}`);
  process.exit(1);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function looksLikePlaceholder(value: string): boolean {
  return value.includes('<') || value.includes('>') || /placeholder/i.test(value);
}

/** Returns a human-readable problem, or null when the bind file is acceptable. */
function validateBindFile(doc: unknown): string | null {
  if (!isPlainObject(doc)) return 'top level is not a JSON object';

  const handle = doc.handle;
  if (typeof handle !== 'string' || handle.trim() === '') {
    return 'handle is missing or empty';
  }
  if (looksLikePlaceholder(handle)) {
    return `handle "${handle}" is still the placeholder; run node/bind.mjs first`;
  }

  const order = doc.order;
  if (!isPlainObject(order)) return 'order is missing or not an object';
  const clientOrderId = order.client_order_id;
  if (typeof clientOrderId !== 'string' || !NONCE_RE.test(clientOrderId)) {
    return 'order.client_order_id does not match ^mf1:[a-z2-7]{40}$ ' +
      '(placeholder or malformed bind nonce; run node/bind.mjs first)';
  }
  if (order.symbol !== 'BTC-USD' || order.asset_class !== 'crypto') {
    return 'order is not the BTC-USD crypto bind order';
  }

  const receipt = doc.receipt;
  if (!isPlainObject(receipt)) return 'receipt is missing or not an object';
  const signature = receipt.signature;
  if (typeof signature !== 'string' || signature.trim() === '') {
    return 'receipt.signature is missing or empty';
  }
  if (looksLikePlaceholder(signature)) {
    return 'receipt.signature is still the placeholder; run node/bind.mjs first';
  }
  if (receipt.client_order_id !== undefined && receipt.client_order_id !== clientOrderId) {
    return 'receipt.client_order_id does not match order.client_order_id';
  }
  return null;
}

function main(): void {
  const inputPath = join(BOT_DIR, 'PREDICTED.json');
  let raw: Buffer;
  try {
    raw = readFileSync(inputPath);
  } catch (err) {
    fail(`cannot read ${inputPath}: ${(err as Error).message}`);
  }
  if (raw.length === 0) fail(`${inputPath} is empty`);
  if (raw.length > MAX_BIND_BYTES) {
    fail(`${inputPath} is ${raw.length} bytes, over the ${MAX_BIND_BYTES}-byte bind_file limit`);
  }

  let text: string;
  try {
    // bind_file gate requires valid UTF-8; Buffer.toString would silently
    // replace invalid bytes and could let a corrupt file through.
    text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  } catch {
    fail(`${inputPath} is not valid UTF-8`);
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    fail(`${inputPath} is not valid JSON: ${(err as Error).message}`);
  }

  const problem = validateBindFile(doc);
  if (problem !== null) fail(problem);

  const bind = doc as { handle: string; order: { client_order_id: string } };
  mkdirSync(OUTPUT_DIR, { recursive: true });
  const outputPath = join(OUTPUT_DIR, 'PREDICTED.json');
  // Copy the exact committed bytes so repeated sandbox runs are byte-identical.
  writeFileSync(outputPath, raw);
  console.log(
    `PREDICTED.json ok: handle=${bind.handle} nonce=${bind.order.client_order_id} ` +
    `bytes=${raw.length} -> ${outputPath}`,
  );
}

main();
