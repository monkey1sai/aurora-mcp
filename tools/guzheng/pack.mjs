#!/usr/bin/env node
// Bundle a Worker with `wrangler deploy --dry-run` and write a manifest. Nothing is uploaded.
//
//   node tools/guzheng/pack.mjs --wrangler <dir with node_modules/wrangler> --outdir <new dir>
//                               [--config wrangler.guzheng.jsonc] [--no-scan]
//
// Wrangler runs with a minimal environment and an empty home, so no account, token or login
// can reach it, and telemetry is off. --no-scan skips the guzheng-only content checks.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const flag = name => { const at = args.indexOf('--' + name); return at < 0 ? undefined : args[at + 1]; };
const wranglerDir = flag('wrangler') ?? process.env.GUZHENG_WRANGLER_DIR;
const outdir = flag('outdir'), config = flag('config') ?? 'wrangler.guzheng.jsonc';
if (!wranglerDir || !outdir) {
  console.error('usage: node tools/guzheng/pack.mjs --wrangler <dir> --outdir <dir> [--config <file>] [--no-scan]');
  process.exit(2);
}
const wrangler = path.join(path.resolve(wranglerDir), 'node_modules', 'wrangler');
const version = JSON.parse(readFileSync(path.join(wrangler, 'package.json'), 'utf8')).version;
if (version !== '4.133.0') { console.error('wrangler 4.133.0 required, found ' + version); process.exit(2); }

const out = path.resolve(outdir), home = path.join(out, '.home');
mkdirSync(home, { recursive: true });
const keep = ['PATH', 'Path', 'SYSTEMROOT', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT'];
const env = Object.fromEntries(keep.filter(name => process.env[name]).map(name => [name, process.env[name]]));
Object.assign(env, { WRANGLER_SEND_METRICS: 'false', CI: 'true', HOME: home, USERPROFILE: home, APPDATA: home,
  LOCALAPPDATA: home, XDG_CONFIG_HOME: home, TEMP: home, TMP: home });
const bundleDir = path.join(out, 'bundle');
const run = spawnSync(process.execPath, [path.join(wrangler, 'bin', 'wrangler.js'), 'deploy', '--dry-run',
  '--outdir', bundleDir, '--config', config], { env, encoding: 'utf8' });
writeFileSync(path.join(out, 'wrangler-output.txt'), (run.stdout ?? '') + (run.stderr ?? ''));
if (run.status !== 0) { console.error((run.stdout ?? '') + (run.stderr ?? '')); process.exit(run.status ?? 1); }

const files = readdirSync(bundleDir).sort().map(name => {
  const bytes = readFileSync(path.join(bundleDir, name));
  return { name, bytes: statSync(path.join(bundleDir, name)).size, sha256: createHash('sha256').update(bytes).digest('hex') };
});
const manifest = { config, wrangler: version, upload: /Total Upload: [^\n]+/.exec(run.stdout ?? '')?.[0] ?? null, files };

if (!args.includes('--no-scan')) {
  // Trial and bootstrap identifiers must not ship, and no sample audio may be embedded.
  const forbidden = ['GuzhengAcceptanceAdmin', 'WorkflowEntrypoint', 'activatePrebound', 'GUZHENG_ACCEPTANCE_ADMIN',
    'GUZHENG_BOOTSTRAP', 'guzheng.test', 'guzheng-mcp-local', 'cloudflare:workers'];
  const script = files.find(file => file.name.endsWith('.js'));
  const code = readFileSync(path.join(bundleDir, script.name));
  const text = code.toString('latin1');
  manifest.forbidden = Object.fromEntries(forbidden.map(word => [word, text.split(word).length - 1]));
  // Audio containers by magic number, and any long run of bytes outside printable text.
  manifest.audioMagic = Object.fromEntries(['RIFF', 'fLaC', 'OggS', 'ID3'].map(tag =>
    [tag, files.filter(file => readFileSync(path.join(bundleDir, file.name)).subarray(0, 4).toString('latin1') === tag).length]));
  let binary = 0, longest = 0;
  for (const byte of code) {
    if (byte === 9 || byte === 10 || byte === 13 || byte >= 32) { binary = 0; continue; }
    longest = Math.max(longest, ++binary);
  }
  manifest.longestControlByteRun = longest;
  manifest.nonScriptFiles = files.filter(file => !/\.(js|js\.map|md)$/.test(file.name)).map(file => file.name);
  manifest.clean = Object.values(manifest.forbidden).every(count => count === 0) &&
    Object.values(manifest.audioMagic).every(count => count === 0) && longest < 16 && manifest.nonScriptFiles.length === 0;
}
writeFileSync(path.join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(JSON.stringify(manifest, null, 2));
if (manifest.clean === false) process.exit(1);
