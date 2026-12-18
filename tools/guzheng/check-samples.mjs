#!/usr/bin/env node
// Check a folder of guzheng PCM samples against the pinned byte counts and SHA-256 values.
//
//   node tools/guzheng/check-samples.mjs <folder>
//
// Use it on the private source folder before uploading to the R2 bucket, and on a folder
// downloaded back from the bucket afterwards. Only names, sizes and hashes are printed.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { samplePins } from '../../mcp/guzheng/samples.mjs';

const folder = process.argv[2];
if (!folder) { console.error('usage: node tools/guzheng/check-samples.mjs <folder>'); process.exit(2); }
const pins = samplePins(), present = new Set(readdirSync(folder));
let failed = 0;
for (const { name, bytes, sha256 } of pins) {
  let verdict = 'OK';
  if (!present.has(name)) verdict = 'MISSING';
  else {
    const data = readFileSync(path.join(folder, name));
    if (data.length !== bytes) verdict = `WRONG SIZE (${data.length}, expected ${bytes})`;
    else if (createHash('sha256').update(data).digest('hex') !== sha256) verdict = 'WRONG SHA-256';
  }
  if (verdict !== 'OK') failed++;
  console.log(`${name.padEnd(16)} ${String(bytes).padStart(7)}  ${sha256}  ${verdict}`);
}
const extra = [...present].filter(name => !pins.some(pin => pin.name === name));
if (extra.length) console.log(`not part of the bank (do not upload): ${extra.length} other file(s)`);
console.log(failed ? `FAILED: ${failed} of ${pins.length} files do not match` : `PASS: ${pins.length} of ${pins.length} files match`);
process.exit(failed ? 1 : 0);
