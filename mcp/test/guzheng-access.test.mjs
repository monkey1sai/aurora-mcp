import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import worker, { AdmissionBudget, KeyStore, RenderJob } from '../cloud-worker.mjs';
import { bindGuzhengWork, privateGuzhengAccess, sha256 } from '../guzheng/samples.mjs';
import { nodeAdapter } from '../node-adapter.mjs';
import { hashKey } from '../licensing/keys.mjs';
import { createProject, validateProject } from '../../src/creation/project.js';
import { encodePcmWav, renderPlan } from '../../src/creation/render.js';
import { GUZHENG_21, GUZHENG_21_TUNING } from '../../src/creation/guzheng/contract/score.js';
import { guzhengPerformancePlan } from '../../src/creation/guzheng/contract/performance.js';
import { pickGuzhengAttack } from '../../src/dsp/guzheng/selection.js';
import { GUZHENG_VOICE_FRAMES, guzhengTrackVoices } from '../../src/dsp/guzheng/voices.js';
import { ns } from './fake-env.mjs';
import { Storage } from './fake-storage.mjs';

const bankDirectory = process.env.AURORA_TEST_GUZHENG_DIRECTORY;
const project = () => {
  const score = createProject({ instrument: GUZHENG_21, seed: 7 });
  score.lengthBeats = 1;
  score.tracks[0].events.push({ type: 'on', id: 'anchor', note: 62, beat: 0, dur: 0.5, vel: 0.64 });
  return score;
};
const keyRoute = (keys, route, data) => keys.get('keys').fetch('https://keys' + route, {
  method: 'POST', body: JSON.stringify(data),
});
const issue = async (keys, orderId) => (await (await keyRoute(keys, '/issue', {
  orderId, email: 'sample-test@example.test', source: 'manual',
})).json()).key;
const denied = { code: 'GUZHENG_ACCESS_DENIED' };
const revalidate = keys => async hash => (await keyRoute(keys, '/revalidate-guzheng', { hash })).ok;
const bind = (score, metadata, options) => bindGuzhengWork(score, renderPlan(score, options), metadata);

const syntheticHostTest = 'guzheng synthetic workerd boundary';
const syntheticHostPattern = '^' + syntheticHostTest + '$';
const silentCapacityTest = 'guzheng synthetic muted 100 second workerd capacity and accounting';
const silentExpiryTest = 'guzheng synthetic muted 100 second workerd natural expiry';
const silentStopTest = 'guzheng synthetic expiry stop and evidence preservation';
const syntheticLayoutTest = 'guzheng synthetic budget directory layout';
const privateD4Test = 'guzheng authorized D4 on Node and local workerd';
const privateRainTest = 'guzheng authorized Rain over Jiangnan capacity and natural expiry on local workerd';
const rainPreflightTest = 'guzheng Rain over Jiangnan plan and synthetic private alarm';
const rainListeningTest = 'guzheng export the authorized Node Rain over Jiangnan private listening WAV';
const pinnedCompatibilityDate = '2026-09-23';

async function physicalDirectory(fs, directory) {
  assert.ok(path.isAbsolute(directory), 'an absolute directory is required');
  for (let parent = directory; ; parent = path.dirname(parent)) {
    assert.ok((await fs.lstat(parent)).isDirectory(), 'a directory or ancestor is missing or linked');
    if (parent === path.dirname(parent)) break;
  }
  assert.ok(await fs.realpath(directory) === directory, 'directory resolved outside its physical path');
}

async function ordinaryFile(fs, file) {
  const stat = await fs.lstat(file);
  return stat.isFile() && stat.nlink === 1 && await fs.realpath(file) === file;
}

async function verifiedAppRoot(fs) {
  const app = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
  assert.equal(path.basename(app), 'verify', 'run this check from the verified copy');
  await physicalDirectory(fs, app);
  assert.equal(await fs.lstat(path.join(app, '.git')).then(() => 'present', error => error.code), 'ENOENT');
  const pin = path.join(app, '..', 'isolated.sha256');
  assert.ok(await ordinaryFile(fs, pin), 'verified copy manifest must be an ordinary file');
  assert.equal(await sha256(await fs.readFile(pin)), '5de574d5f51aa388fb4b07641a2a4609e78db0e791e667a4e2f88070f0fac94c');
  return app;
}

async function pinnedHostTools(fs) {
  const { homedir } = await import('node:os');
  const { createRequire } = await import('node:module');
  assert.equal(process.versions.node, '22.22.0');
  assert.equal(process.platform, 'win32');
  assert.equal(process.arch, 'x64');
  for (const name of ['ESBUILD_BINARY_PATH', 'MINIFLARE_WORKERD_PATH', 'MINIFLARE_WORKERD_CONFIG_DEBUG',
    'MINIFLARE_WORKERD_AUTOGATES', 'MINIFLARE_WORKERD_V8_FLAGS']) {
    assert.ok(!Object.hasOwn(process.env, name), 'host tool override is outside the isolated test');
  }
  const cache = path.resolve(homedir(), 'AppData/Local/npm-cache/_npx/1bbd4feae803c2bb/node_modules');
  await physicalDirectory(fs, cache);
  const requireCached = createRequire(cache + path.sep);
  const packages = [
    ['esbuild', '0.28.2', '9d0bc453f4e791553c4cc2298ba023b409241fd9801e494741666eb0f6051490',
      'lib/main.js', '61ec0ba144ff93f4bf0e96ad6fab6f430ede0aa13e27ace8063ed63ba416b3cd'],
    ['@esbuild/win32-x64', '0.28.2', '89382df45735edcd917c492a810ab514920fa07d36c653cdc122bdfd8f526964',
      'esbuild.exe', 'c7bee37877d0aa6a046e52783fa0a2cf1a9ce5579d68bb3083bda99d4bff18ef'],
    ['miniflare', '5.20261208.1', '97c63c103f78efed9c92df93c0a0c510b8cecc70391d732ec967329007f45c21',
      'dist/src/index.js', '026ca11e94c6321a9a2c0ce14a60090a808c537cd9fdd6d2c584f1a4ec960420'],
    ['workerd', '1.20261208.1', '2053a52290cec22d06f2529a52273e42da5ac4367dd47da8e606c034e0c7aa8b',
      'lib/main.js', '88883894c4b29436bfaaa22d7076d5635bf1d6306184c47d59166bfca4e7953d'],
    ['@cloudflare/workerd-windows-64', '1.20261208.1', 'c9141c974cbac92e43b77be91052868fd5792fb14e846aba46fe90d7693e9882',
      'bin/workerd.exe', '0f0bbf9e98d910fb59936e5ef4563367279ba2a8a000419448356ad6337b31d7'],
  ];
  const verifiedEntries = new Map();
  for (const [name, version, manifestHash, entry, entryHash] of packages) {
    const root = path.join(cache, name);
    const entryPath = path.join(root, entry);
    const manifestPath = path.join(root, 'package.json');
    await physicalDirectory(fs, path.dirname(entryPath));
    assert.ok(await ordinaryFile(fs, manifestPath) && await ordinaryFile(fs, entryPath), 'cached tool must be an ordinary file');
    const manifest = await fs.readFile(manifestPath);
    assert.equal(await sha256(manifest), manifestHash, name + ' manifest');
    assert.equal(JSON.parse(manifest).version, version, name);
    assert.equal(await sha256(await fs.readFile(entryPath)), entryHash, name + ' entry');
    verifiedEntries.set(name, entryPath);
  }
  for (const [importer, request, target] of [
    ['esbuild', '@esbuild/win32-x64/esbuild.exe', '@esbuild/win32-x64'],
    ['miniflare', 'workerd', 'workerd'],
    ['workerd', '@cloudflare/workerd-windows-64/bin/workerd.exe', '@cloudflare/workerd-windows-64'],
  ]) {
    assert.ok(createRequire(verifiedEntries.get(importer)).resolve(request) === verifiedEntries.get(target),
      'cached tool resolved outside the pinned package');
  }
  return { esbuild: requireCached(verifiedEntries.get('esbuild')), runtime: requireCached(verifiedEntries.get('miniflare')),
    nativeRuntime: verifiedEntries.get('@cloudflare/workerd-windows-64') };
}

function startPinnedWorkerd({ Log, LogLevel, Miniflare }, { app, script, resourcePersistencePath, resourceTmpPath, onOutbound }) {
  return new Miniflare({
    host: '127.0.0.1', port: 0, cf: false, enableDevRegistry: false,
    telemetry: { enabled: false }, log: new Log(LogLevel.NONE), resourcePersistencePath, resourceTmpPath,
    workers: [{
      config: {
        name: '', compatibilityDate: pinnedCompatibilityDate,
        manifest: { modulesRoot: app, mainModule: 'mcp/cloud-worker.mjs',
          modules: { 'mcp/cloud-worker.mjs': { type: 'esm', contents: script } } },
        env: {
          KEYS: { type: 'durable-object', worker: '', exportName: 'KeyStore' },
          JOBS: { type: 'durable-object', worker: '', exportName: 'RenderJob' },
          BUDGET: { type: 'durable-object', worker: '', exportName: 'AdmissionBudget' },
          LIMITER: { type: 'rate-limit', namespace: '1001', simple: { limit: 60, period: 60 } },
          GUZHENG_PRIVATE_SAMPLES: { type: 'r2', name: 'synthetic-empty-attack-bank' },
        },
        exports: {
          KeyStore: { type: 'durable-object', storage: 'sqlite' },
          RenderJob: { type: 'durable-object', storage: 'sqlite' },
          AdmissionBudget: { type: 'durable-object', storage: 'sqlite' },
        },
      },
      dev: { rootPath: app, outboundService: {
        type: 'fetcher', handler: () => { onOutbound(); return new Response(null, { status: 403 }); },
      } },
    }],
  });
}

const childCount = () => process.getActiveResourcesInfo().filter(name => name === 'ProcessWrap').length;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitForChildren() {
  for (let i = 0; childCount() && i < 20; i++) await pause(25);
  assert.equal(childCount(), 0, 'the runner still has a child process');
}

const aclStopCodes = new Set([
  'ACL_CHILD', 'ACL_PS51', 'ACL_ITEM', 'ACL_DESCRIPTOR', 'ACL_OWNER', 'ACL_RULE_COUNT', 'ACL_RULE_TYPE',
]);
const nativeStopCodes = new Set(['WINDOWS_METADATA', 'TEMP_NEW_NAME', 'TEMP_PROCESS', 'TEMP_BIRTH', 'TEMP_LAYOUT',
  'TEMP_ACTIVITY', 'TEMP_CHANGED', 'TEMP_WATCH_ERROR', 'TEMP_NO_FILENAME']);
const metadataError = code => Object.assign(new Error(code), { code });

async function windowsMetadata(script, input = {}, code = 'WINDOWS_METADATA') {
  const { execFile } = await import('node:child_process');
  const executable = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return new Promise((resolve, reject) => {
    const deniedMetadata = () => reject(metadataError(code));
    const query = execFile(executable, ['-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference = 'Stop'; " + script], { windowsHide: true, timeout: 15_000 },
    (error, stdout) => {
      if (error) return deniedMetadata();
      try { resolve(JSON.parse(stdout)); }
      catch { deniedMetadata(); }
    });
    query.stdin.on('error', deniedMetadata);
    query.stdin.end(JSON.stringify(input));
  });
}

async function checkRestrictedAcl(boundary, entries) {
  const result = await windowsMetadata(`
    $phase = 'ACL_PS51'
    try {
      if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'version' }
      $phase = 'ACL_CHILD'
      $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
      $self = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
      $principals = @($self, 'S-1-5-18', 'S-1-5-32-544')
      $verified = 0
      foreach ($entry in $request.entries) {
        $phase = 'ACL_ITEM'
        $item = Get-Item -LiteralPath $entry -Force
        if ($item.FullName -cne $entry -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'item' }
        $phase = 'ACL_DESCRIPTOR'
        $acl = $item.GetAccessControl()
        $phase = 'ACL_OWNER'
        $protected = $entry -ceq $request.boundary
        if ($acl.AreAccessRulesProtected -ne $protected -or
            $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $self) { throw 'owner or boundary' }
        $phase = 'ACL_RULE_COUNT'
        $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
        $flags = if ($item.PSIsContainer) { 3 } else { 0 }
        $actual = @($rules | ForEach-Object { $_.IdentityReference.Value } | Sort-Object -Unique)
        if ($rules.Count -ne 3 -or $actual.Count -ne 3) { throw 'rule count' }
        $phase = 'ACL_RULE_TYPE'
        foreach ($rule in $rules) {
          if ($rule.IdentityReference.Value -notin $principals -or [int]$rule.AccessControlType -ne 0 -or
              ([int]$rule.FileSystemRights -band 2032127) -ne 2032127 -or
              $rule.IsInherited -eq $protected -or [int]$rule.InheritanceFlags -ne $flags -or
              [int]$rule.PropagationFlags -ne 0) { throw 'rule type or scope' }
        }
        $verified++
      }
      @{code = 'ACL_OK'; verified = $verified} | ConvertTo-Json -Compress
    } catch {
      @{code = $phase} | ConvertTo-Json -Compress
    }
  `, { boundary, entries }, 'ACL_CHILD');
  if (result.code !== 'ACL_OK' || result.verified !== entries.length) {
    throw metadataError(aclStopCodes.has(result.code) ? result.code : 'ACL_CHILD');
  }
}

async function restrictedTree(fs, boundary, root) {
  const entries = [];
  async function visit(directory) {
    await physicalDirectory(fs, directory);
    entries.push(directory);
    for (const item of await fs.readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, item.name);
      if (item.isDirectory()) await visit(file);
      else {
        assert.ok(item.isFile() && await ordinaryFile(fs, file), 'unexpected non-ordinary private runtime entry');
        entries.push(file);
      }
    }
  }
  await visit(root);
  await checkRestrictedAcl(boundary, entries);
  return entries;
}

async function currentWorkerd() {
  const result = await windowsMetadata(`
    $processes = @(Get-CimInstance Win32_Process -Filter "Name = 'workerd.exe'" |
      Select-Object ProcessId, ParentProcessId, ExecutablePath)
    @{rows = $processes} | ConvertTo-Json -Compress
  `);
  return result.rows;
}

const observationTime = () => ({ utc: new Date().toISOString(), monotonicMs: performance.now() });

function nativeTempMonitor(diagnose) {
  const stopSignal = new AbortController();
  const observations = new Map();
  let disposing = false, stop;
  function latch(code) {
    if (stop) return;
    stop = { code, ...observationTime() };
    stopSignal.abort(metadataError(code));
    diagnose({ nativeTempFirstStop: stop });
  }
  function observe(scope, type, event, stop) {
    const phase = disposing ? 'dispose' : 'active';
    const eventType = event === 'change' || event === 'rename' ? event : 'unreported';
    const key = [phase, scope, type, eventType].join('/');
    let entry = observations.get(key);
    const first = !entry;
    if (!entry) {
      const { utc: firstUtc, monotonicMs: firstMonotonicMs } = observationTime();
      entry = { phase, scope, type, eventType, firstUtc, firstMonotonicMs, count: 0 };
      observations.set(key, entry);
    }
    entry.count++;
    if (stop) latch(stop);
    if (first) diagnose({ nativeTempNotice: { ...entry } });
  }
  return {
    signal: stopSignal.signal,
    assertActive: () => stopSignal.signal.throwIfAborted(),
    observe,
    ownedActivity: event => observe('attributed-native-root', 'activity', event, disposing ? undefined : 'TEMP_ACTIVITY'),
    disposing() { disposing = true; },
    async snapshot(phase, sample) {
      try {
        stopSignal.signal.throwIfAborted();
        await sample();
        stopSignal.signal.throwIfAborted();
      } catch (error) {
        if (nativeStopCodes.has(error?.code)) latch(error.code);
        if (stop) diagnose({ nativeTempSnapshotStop: { phase, code: stop.code, ...observationTime() } });
        stopSignal.signal.throwIfAborted();
        throw error;
      }
    },
    reportNotices: () => diagnose({ nativeTempNotices: [...observations.values()] }),
  };
}

function watchTempScope(watch, monitor, target, scope, options, onNamedEvent) {
  try {
    const watcher = watch(target, options, (event, name) => {
      if (!name) monitor.observe(scope, 'missing-filename', event, 'TEMP_NO_FILENAME');
      else onNamedEvent(event, name);
    });
    watcher.on('error', () => monitor.observe(scope, 'watch-error', undefined, 'TEMP_WATCH_ERROR'));
    return watcher;
  } catch {
    monitor.observe(scope, 'watch-error', undefined, 'TEMP_WATCH_ERROR');
    monitor.assertActive();
  }
}

async function observeNativeTemp(fs, nativeRuntime, diagnose) {
  const { tmpdir } = await import('node:os');
  const { watch } = await import('node:fs');
  const top = path.resolve(tmpdir());
  await physicalDirectory(fs, top);
  assert.equal((await currentWorkerd()).length, 0, 'active workerd already exists');
  const prior = new Set((await fs.readdir(top)).filter(name => name.startsWith('miniflare-')));
  const added = new Set();
  let directory, ownedWatcher, baseline, ownedPid;
  let events = 0, disposeEvents = 0, disposing = false;
  const started = Date.now();
  const monitor = nativeTempMonitor(diagnose);
  const topWatcher = watchTempScope(watch, monitor, top, 'temp-parent', {}, (event, name) => {
    if (name.startsWith('miniflare-') && !prior.has(name)) {
      added.add(name);
      monitor.observe('temp-parent', 'startup-candidate', event);
    }
  });
  const expected = new Map([
    ['email-store', ['miniflare-email-store']],
    ['email-store/miniflare-email-store', ['metadata.sqlite', 'metadata.sqlite-shm', 'metadata.sqlite-wal']],
  ]);
  const subpaths = new Set(expected.keys());
  for (const name of expected.get('email-store/miniflare-email-store')) {
    subpaths.add('email-store/miniflare-email-store/' + name);
  }
  const snapshot = (phase, report = true) => monitor.snapshot(phase, async () => {
    await physicalDirectory(fs, directory);
    const rootItems = await fs.readdir(directory, { withFileTypes: true });
    if (!(rootItems.length === 1 && rootItems[0].name === 'email-store' && rootItems[0].isDirectory())) {
      throw metadataError('TEMP_LAYOUT');
    }
    for (const [subpath, expectedNames] of expected) {
      const items = await fs.readdir(path.join(directory, subpath), { withFileTypes: true });
      if (!(items.length === expectedNames.length && items.every(item => expectedNames.includes(item.name) &&
        (subpath === 'email-store' ? item.isDirectory() : item.isFile())))) throw metadataError('TEMP_LAYOUT');
    }
    const entries = [];
    for (const subpath of [...subpaths].sort()) {
      const file = path.join(directory, subpath);
      const stat = await fs.lstat(file, { bigint: true });
      const type = expected.has(subpath) ? 'directory' : 'file';
      if (!((type === 'directory' ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n) &&
        await fs.realpath(file) === file)) throw metadataError('TEMP_LAYOUT');
      entries.push({ pathHash: await sha256(Buffer.from(subpath)), type, size: type === 'file' ? Number(stat.size) : 0,
        birth: String(stat.birthtimeNs), modified: String(stat.mtimeNs), changed: String(stat.ctimeNs),
        dev: String(stat.dev), fileId: String(stat.ino) });
    }
    const fingerprint = await sha256(Buffer.from(JSON.stringify(entries)));
    monitor.assertActive();
    if (baseline && fingerprint !== baseline) throw metadataError('TEMP_CHANGED');
    baseline = fingerprint;
    if (report) diagnose({ phase, bytes: entries.reduce((sum, entry) => sum + entry.size, 0), fingerprint, events,
      ...(phase === 'ready' ? { entries } : {}) });
  });
  return {
    assertActive: monitor.assertActive,
    signal: monitor.signal,
    async ready() {
      const readyAt = Date.now();
      const newNames = (await fs.readdir(top)).filter(name => name.startsWith('miniflare-') && !prior.has(name));
      monitor.assertActive();
      if (!(newNames.length === 1 && added.size === 1 && added.has(newNames[0]) &&
        /^miniflare-[0-9a-f]{32}$/.test(newNames[0]))) throw metadataError('TEMP_NEW_NAME');
      const processes = await currentWorkerd();
      const processInfo = processes[0];
      if (!(processes.length === 1 && processInfo.ParentProcessId === process.pid &&
        typeof processInfo.ExecutablePath === 'string' && path.relative(nativeRuntime, processInfo.ExecutablePath) === '' &&
        await fs.realpath(processInfo.ExecutablePath) === nativeRuntime)) throw metadataError('TEMP_PROCESS');
      ownedPid = processes[0].ProcessId;
      directory = path.join(top, newNames[0]);
      const stat = await fs.lstat(directory);
      if (!(stat.isDirectory() && stat.birthtimeMs >= started && stat.birthtimeMs <= readyAt)) throw metadataError('TEMP_BIRTH');
      // Stop observing the general Temp parent after the single new instance is attributed.
      topWatcher.close();
      ownedWatcher = watchTempScope(watch, monitor, directory, 'attributed-native-root', { recursive: true }, event => {
        if (disposing) disposeEvents++;
        else events++;
        monitor.ownedActivity(event);
      });
      await snapshot('ready');
      try { await delay(350, undefined, { signal: monitor.signal }); }
      catch (error) { monitor.assertActive(); throw error; }
      await snapshot('stable-before-sample');
    },
    snapshot,
    async processUsage() {
      assert.ok(Number.isSafeInteger(ownedPid) && ownedPid > 0, 'workerd process was not attributed');
      return windowsMetadata(`
        $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
        $p = Get-Process -Id $request.pid -ErrorAction Stop
        if ($p.ProcessName -ne 'workerd') { throw 'WORKERD_PROCESS' }
        @{cpuMs = $p.TotalProcessorTime.TotalMilliseconds; rss = $p.WorkingSet64;
          lifetimePeakRss = $p.PeakWorkingSet64; privateBytes = $p.PrivateMemorySize64} | ConvertTo-Json -Compress
      `, { pid: ownedPid });
    },
    disposing() { disposing = true; monitor.disposing(); },
    async closed({ allowStop = false } = {}) {
      const processes = await currentWorkerd();
      await waitForChildren();
      assert.ok(ownedPid !== undefined && processes.length === 0, 'workerd exit not verified');
      assert.equal(await fs.lstat(directory).then(() => 'present', error => error.code), 'ENOENT');
      diagnose({ phase: 'dispose', events: disposeEvents, ownedDirectoryAbsent: true, ownChildExited: true,
        childCount: childCount(), ...observationTime() });
      if (!allowStop) monitor.assertActive();
    },
    close() {
      ownedWatcher?.close();
      topWatcher.close();
      monitor.reportNotices();
    },
  };
}

async function verifiedWorkerBundle(app, fs, esbuild) {
  const manifestPins = [
    ['isolated.sha256', '5de574d5f51aa388fb4b07641a2a4609e78db0e791e667a4e2f88070f0fac94c', 2105],
    ['origin-overlay.manifest', '992630c5bd589e49770aff0ed8c9e6156f0e4940fe09d73e46cfca73856366c3', 13],
  ];
  const allowed = new Map();
  for (const [name, digest, count] of manifestPins) {
    const file = path.join(app, '..', name);
    assert.ok(await ordinaryFile(fs, file), 'verified copy manifest must be an ordinary file');
    const bytes = await fs.readFile(file);
    assert.equal(await sha256(bytes), digest);
    const lines = bytes.toString('utf8').trimEnd().split(/\r?\n/);
    assert.equal(lines.length, count);
    for (const line of lines) {
      assert.match(line, /^[a-f0-9]{64}  [^\\]+$/);
      allowed.set(line.slice(66), line.slice(0, 64));
    }
  }
  assert.equal(allowed.size, 2106);
  const check = async (name, absolute = path.resolve(app, name)) => {
    assert.ok(allowed.has(name), 'unapproved bundle input');
    assert.equal(await fs.realpath(absolute), path.normalize(absolute));
    assert.equal(await sha256(await fs.readFile(absolute)), allowed.get(name), name);
  };
  await check('node_modules/@modelcontextprotocol/server/package.json');
  const sdk = JSON.parse(await fs.readFile(path.join(app, 'node_modules/@modelcontextprotocol/server/package.json'), 'utf8'));
  assert.equal(sdk.version, '2.2.0');
  const loaded = new Set();
  const result = await esbuild.build({
    absWorkingDir: app, entryPoints: ['mcp/cloud-worker.mjs'], platform: 'browser',
    format: 'esm', target: 'es2022', conditions: ['workerd', 'worker'], bundle: true,
    write: false, metafile: true, tsconfigRaw: {}, sourcemap: false, logLevel: 'silent',
    plugins: [{ name: 'verify-input-digests', setup(build) {
      build.onLoad({ filter: /.*/, namespace: 'file' }, async args => {
        const name = path.relative(app, args.path).split(path.sep).join('/');
        await check(name, args.path);
        loaded.add(name);
        return null;
      });
    } }],
  });
  const inputs = Object.keys(result.metafile.inputs).sort();
  assert.equal(inputs.length, 196);
  assert.deepEqual(inputs, [...loaded].sort());
  await Promise.all(inputs.map(name => check(name)));
  const inputDigest = await sha256(Buffer.from(inputs.map(name => allowed.get(name) + '  ' + name + '\n').join('')));
  assert.equal(inputDigest, '83ef1f46caff4b31782cced2a09e446771461b4bd7fe8ca1b0460528f121af91');
  assert.equal(result.warnings.length, 0);
  assert.equal(result.outputFiles.length, 1);
  const outputs = Object.values(result.metafile.outputs);
  assert.equal(outputs.length, 1);
  assert.deepEqual(outputs[0].imports, []);
  assert.deepEqual([...outputs[0].exports].sort(), ['AdmissionBudget', 'KeyStore', 'RenderJob', 'default']);
  const [output] = result.outputFiles;
  const digest = await sha256(output.contents);
  assert.equal(output.contents.length, 2581829);
  assert.equal(digest, '8b51858f3e3bea7ed817622bf73be10d4af6851782d3bef28b0240f1f450028d');
  const { gzipSync } = await import('node:zlib');
  assert.equal(gzipSync(output.contents).length, 545947);
  return { script: output.text, inputDigest, digest };
}

async function inspectBudgetDirectory(fs, storageRoot, id, diagnose) {
  const summary = { classification: 'rejected', count: null, daily: null, metadata: null, unknown: null, verified: false };
  const objectRoot = path.join(storageRoot, 'do', '-AdmissionBudget');
  const suffixes = ['', '-wal', '-shm'];
  const files = suffixes.map(suffix => id + '.sqlite' + suffix);
  try {
    assert.ok(typeof id === 'string' && /^[0-9a-f]{64}$/.test(id));
    await physicalDirectory(fs, objectRoot);
    const metadata = suffixes.map(suffix => 'metadata.sqlite' + suffix);
    const entries = await fs.readdir(objectRoot);
    summary.count = entries.length;
    summary.daily = entries.filter(name => files.includes(name)).length;
    summary.metadata = entries.filter(name => metadata.includes(name)).length;
    summary.unknown = entries.length - summary.daily - summary.metadata;
    assert.ok(summary.daily === files.length && (summary.metadata === 0 || summary.metadata === metadata.length) &&
      summary.unknown === 0);
    for (const name of entries) assert.ok(await ordinaryFile(fs, path.join(objectRoot, name)));
    summary.classification = summary.metadata ? 'daily-and-metadata' : 'daily-only';
    summary.verified = true;
  } catch {
    assert.fail('AdmissionBudget directory ownership, file set or file type could not be verified');
  } finally {
    diagnose(summary);
  }
  return { objectRoot, files, summary };
}

test(syntheticLayoutTest, {
  skip: !process.execArgv.includes('--test-name-pattern=^' + syntheticLayoutTest + '$'),
}, async t => {
  const fs = await import('node:fs/promises');
  const app = await verifiedAppRoot(fs);
  const fixtureRoot = await fs.mkdtemp(path.join(path.dirname(app), 'budget-layout-'));
  const id = 'a'.repeat(64);
  const daily = ['', '-wal', '-shm'].map(suffix => id + '.sqlite' + suffix);
  const metadata = ['', '-wal', '-shm'].map(suffix => 'metadata.sqlite' + suffix);
  const check = { ...fs, readFile: () => assert.fail('layout check must never read file contents') };
  const expectedRejection = /AdmissionBudget directory ownership, file set or file type/;
  try {
    for (const [name, entries, classification] of [
      ['daily', daily, 'daily-only'],
      ['daily and metadata', [...daily, ...metadata], 'daily-and-metadata'],
      ['missing daily', daily.slice(1), 'rejected'],
      ['incomplete metadata', [...daily, ...metadata.slice(1)], 'rejected'],
      ['other instance', [...daily, 'b'.repeat(64) + '.sqlite'], 'rejected'],
      ['unknown file', [...daily, 'unknown'], 'rejected'],
      ['directory in daily slot', daily.slice(1), 'rejected'],
      ['hard link in metadata slot', [...daily, ...metadata.slice(1)], 'rejected'],
      ['linked ancestor', daily, 'rejected'],
    ]) {
      const root = path.join(fixtureRoot, name);
      const folder = path.join(root, 'do', '-AdmissionBudget');
      await fs.mkdir(folder, { recursive: true });
      for (const entry of entries) await fs.writeFile(path.join(folder, entry), '');
      if (name === 'directory in daily slot') await fs.mkdir(path.join(folder, daily[0]));
      if (name === 'hard link in metadata slot') {
        const extra = path.join(root, 'linked-file');
        await fs.writeFile(extra, '');
        await fs.link(extra, path.join(folder, metadata[0]));
      }
      let candidate = root;
      if (name === 'linked ancestor') {
        const link = path.join(fixtureRoot, 'linked-root');
        await fs.symlink(root, link, 'junction');
        candidate = link;
      }
      const details = [];
      const inspected = inspectBudgetDirectory(check, candidate, id, summary => details.push(summary));
      if (classification === 'rejected') await assert.rejects(inspected, expectedRejection);
      else assert.deepEqual((await inspected).files, daily);
      assert.equal(details.length, 1);
      assert.equal(details[0].classification, classification, name);
      assert.equal(details[0].verified, classification !== 'rejected', name);
      t.diagnostic(JSON.stringify({ fixture: name, ...details[0] }));
    }
  } finally {
    await physicalDirectory(fs, fixtureRoot);
    await fs.rm(fixtureRoot, { recursive: true });
  }
});

async function readSyntheticBudget(fs, storageRoot, runRoot, id, diagnose) {
  const { objectRoot, files, summary } = await inspectBudgetDirectory(fs, storageRoot, id, diagnose);
  const readFiles = folder => Promise.all(files.map(async name => {
    const file = path.join(folder, name);
    assert.ok(await ordinaryFile(fs, file), 'ordinary unlinked SQLite file required');
    return fs.readFile(file);
  }));
  const before = await readFiles(objectRoot);
  const snapshot = await fs.mkdtemp(path.join(runRoot, 'budget-copy-'));
  await physicalDirectory(fs, snapshot);
  const { COPYFILE_EXCL } = (await import('node:fs')).constants;
  for (const name of files) await fs.copyFile(path.join(objectRoot, name), path.join(snapshot, name), COPYFILE_EXCL);
  const copied = await readFiles(snapshot);
  const hashes = buffers => Promise.all(buffers.map(sha256));
  const originalHashes = await hashes(before);
  assert.deepEqual(await hashes(copied), originalHashes);

  const { DatabaseSync } = await import('node:sqlite');
  const { deserialize } = await import('node:v8');
  let counter;
  try {
    const db = new DatabaseSync(path.join(snapshot, files[0]), { readOnly: true, allowExtension: false });
    try {
      const row = db.prepare('SELECT "value" FROM "_cf_KV" WHERE "key" = ? LIMIT 1').get('counter');
      assert.ok(row?.value instanceof Uint8Array);
      counter = deserialize(row.value);
    } finally {
      db.close();
    }
  } catch {
    assert.fail('the isolated counter row is missing or could not be decoded');
  }
  const checkedAgain = await inspectBudgetDirectory(fs, storageRoot, id, () => {});
  assert.deepEqual(checkedAgain.summary, summary);
  assert.deepEqual(await hashes(await readFiles(objectRoot)), originalHashes);
  const after = await readFiles(snapshot);
  const copyAfter = await hashes(after);
  assert.deepEqual(copyAfter.slice(0, 2), originalHashes.slice(0, 2));
  assert.equal(after[2].length, copied[2].length);
  const changedOffsets = [];
  for (let i = 0; i < after[2].length; i++) if (copied[2][i] !== after[2][i]) changedOffsets.push(i);
  assert.ok(counter && /^\d{4}-\d\d-\d\d$/.test(counter.day));
  for (const field of ['requests', 'jobs', 'bytes']) {
    assert.ok(Number.isSafeInteger(counter[field]) && counter[field] >= 0);
  }
  return {
    totals: { day: counter.day, requests: counter.requests, jobs: counter.jobs, bytes: counter.bytes },
    originalHashes, copyAfter, snapshot, shm: { beforeBytes: copied[2].length, afterBytes: after[2].length, changedOffsets },
  };
}

test(syntheticHostTest, {
  skip: !process.execArgv.includes('--test-name-pattern=' + syntheticHostPattern), timeout: 60_000,
}, async t => {
  const fs = await import('node:fs/promises');
  const app = await verifiedAppRoot(fs);
  const taskRoot = path.dirname(app);
  const { esbuild, runtime } = await pinnedHostTools(fs);
  const { script, inputDigest, digest } = await verifiedWorkerBundle(app, fs, esbuild).finally(() => esbuild.stop());
  await waitForChildren();

  const day = new Date().toISOString().slice(0, 10);
  const score = project();
  const options = { sampleRate: 48000, tailSeconds: 0, bitDepth: 24 };
  const plan = renderPlan(score, options);
  assert.ok(plan.bytes > 44);
  assert.deepEqual(bind(score, { id: studioJobId, ownerHash: 'a'.repeat(64), expiresAt: Date.now() + 60_000 }, options).ids,
    ['62-v1-rr1']);

  const runRoot = await fs.mkdtemp(path.join(taskRoot, 'synthetic-workerd-'));
  const resourcePersistencePath = path.join(runRoot, 'resources');
  await physicalDirectory(fs, runRoot);
  assert.deepEqual(await fs.readdir(runRoot), []);
  let host;
  let completed = false;
  let outbound = 0;
  try {
    host = startPinnedWorkerd(runtime, {
      app, script, resourcePersistencePath, resourceTmpPath: path.join(runRoot, 'tmp'),
      onOutbound: () => { outbound++; },
    });
    let buyerBefore, buyerAfterControl, buyerAfterRender, budgetId;
    try {
      const origin = await host.ready;
      assert.equal(origin.protocol, 'http:');
      assert.equal(origin.hostname, '127.0.0.1');
      assert.equal(childCount(), 1);
      const post = (id, { originHeader = origin.origin, authorization, tool = 'get_capabilities', args = {} } = {}) => {
        const headers = new Headers({ origin: originHeader, 'content-type': 'application/json',
          accept: 'application/json, text/event-stream' });
        if (authorization !== undefined) headers.set('authorization', 'Bearer ' + authorization);
        return host.dispatchFetch(new URL('/mcp', origin), {
          method: 'POST', headers, redirect: 'error',
          body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: tool, arguments: args } }),
        });
      };
      for (const [request, status, code] of [
        [{ originHeader: 'http://localhost:' + origin.port }, 403, 'ORIGIN_REJECTED'],
        [{ originHeader: 'null' }, 403, 'ORIGIN_REJECTED'],
        [{}, 401, 'KEY_REQUIRED'],
        [{ authorization: 'synthetic-unissued-marker' }, 401, 'KEY_INVALID'],
      ]) {
        const response = await post(1, request);
        assert.equal(response.status, status);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        assert.ok((await response.json()).error === code, code);
      }
      const bucket = await host.getR2Bucket('GUZHENG_PRIVATE_SAMPLES');
      const assertEmpty = async () => {
        const listing = await bucket.list();
        assert.equal(listing.truncated, false);
        assert.equal(listing.objects.length, 0);
        assert.equal(await bucket.head('62-v1-rr1.s16le') === null, true);
      };
      await assertEmpty();
      const keyNamespace = await host.getDurableObjectNamespace('KEYS');
      const keys = { get: name => keyNamespace.get(keyNamespace.idFromName(name)) };
      const budgetNamespace = await host.getDurableObjectNamespace('BUDGET');
      budgetId = budgetNamespace.idFromName('daily').toString();
      const orderId = 'synthetic-workerd-buyer';
      const today = async () => {
        const response = await keyRoute(keys, '/list', {});
        assert.equal(response.status, 200);
        const records = (await response.json()).keys;
        assert.equal(records.length, 1);
        assert.ok(records[0].orderId === orderId && records[0].kind === 'buyer' && records[0].status === 'active');
        const { requests, jobs } = records[0].today;
        return { requests, jobs };
      };
      const rpcResult = async (response, id) => {
        assert.equal(response.status, 200);
        try {
          const text = await response.text();
          const event = text.split('\n').find(line => line.startsWith('data:'));
          const rpc = JSON.parse(event ? event.slice(5) : text);
          assert.ok(rpc.id === id && rpc.result);
          return rpc.result;
        } catch {
          assert.fail('MCP did not return the expected response envelope');
        }
      };
      let authorization = await issue(keys, orderId);
      assert.ok(typeof authorization === 'string' && authorization.length > 0, 'in-process issuance failed');
      try {
        buyerBefore = await today();
        assert.deepEqual(buyerBefore, { requests: 0, jobs: 0 });
        const control = await rpcResult(await post(2, { authorization }), 2);
        assert.ok(!control.isError && control.structuredContent?.status === 'validated');
        buyerAfterControl = await today();
        assert.deepEqual(buyerAfterControl, { requests: 1, jobs: 0 });
        const rendered = await post(3, { authorization, tool: 'render_audio', args: { project: score, options } });
        assert.ok(!rendered.headers.has('location') && !rendered.headers.has('content-disposition'));
        assert.ok(!rendered.headers.get('content-type')?.startsWith('audio/'));
        const result = await rpcResult(rendered, 3);
        const envelope = {
          status: 'error', data: { ...denied, message: 'Private guzheng rendering requires current authorization for this work' },
        };
        assert.ok(result.isError === true);
        assert.ok(isDeepStrictEqual(result.structuredContent, envelope), 'no deliverable in MCP error envelope');
        assert.ok(result.content?.length === 1 && result.content[0].type === 'text' &&
          result.content[0].text === JSON.stringify(envelope), 'no deliverable in MCP text');
        buyerAfterRender = await today();
        assert.deepEqual(buyerAfterRender, { requests: 2, jobs: 1 });
        await assertEmpty();
      } finally {
        authorization = undefined;
        assert.equal((await keyRoute(keys, '/status', { orderId, status: 'disabled' })).status, 200);
      }
      assert.equal(outbound, 0);
    } finally {
      await host.dispose();
    }
    await waitForChildren();
    t.diagnostic(JSON.stringify({
      inputDigest, digest, compatibilityDate: pinnedCompatibilityDate, buyerBefore, buyerAfterControl, buyerAfterRender,
      outbound, childrenAfterDispose: childCount(),
      missingAttack: '62-v1-rr1', deniedStatuses: [403, 403, 401, 401],
    }));
    const budget = await readSyntheticBudget(fs, resourcePersistencePath, runRoot, budgetId,
      layout => t.diagnostic(JSON.stringify({ budgetLayout: layout })));
    assert.equal(new Date().toISOString().slice(0, 10), day, 'UTC date changed mid-test');
    assert.deepEqual(budget.totals, { day, requests: 2, jobs: 1, bytes: plan.bytes });
    t.diagnostic(JSON.stringify({
      site: budget.totals, originalBudgetHashes: budget.originalHashes, copyAfter: budget.copyAfter, copiedShm: budget.shm,
    }));
    assert.equal(path.dirname(runRoot), taskRoot);
    await physicalDirectory(fs, runRoot);
    const expected = ['resources', 'tmp', path.basename(budget.snapshot)];
    const childrenOfRunRoot = await fs.readdir(runRoot);
    assert.ok(childrenOfRunRoot.includes('resources') && childrenOfRunRoot.includes(path.basename(budget.snapshot)) &&
      childrenOfRunRoot.every(name => expected.includes(name)), 'unknown entries in test storage root');
    for (const name of childrenOfRunRoot) await physicalDirectory(fs, path.join(runRoot, name));
    completed = true;
  } finally {
    if (completed) {
      await fs.rm(runRoot, { recursive: true });
      t.diagnostic('removed the fresh synthetic storage and budget copy after disposal');
    } else {
      t.diagnostic('preserved the fresh synthetic storage for the stopped check');
    }
  }
});

const d4Attack = { id: '62-v1-rr1', file: '62-v1-rr1.s16le', bytes: 514848,
  sha256: 'eb51224818f3ca88e221f027ce05968c7d98bf3bdcfdb5ace1aacabc4e69d432' };

const rainDesignDigest = 'b755aaf9935dc11da425e2bb0dd59557006133e6745c7b7ecafb84ac8927c508';
const rainAttackPins = new Map([
  [d4Attack.id, [d4Attack.bytes, d4Attack.sha256]],
  ['53-v1-rr2', [506112, '9b9cb8c93cc520658ef7ff3e4d4e2f69daa866946cd575130804986c1eae40db']],
  ['57-v1-rr1', [384480, '384cde27c32e504a50d52c63d7a0648071917a82a810a60255b775a6556fd2d9']],
  ['60-v1-rr1', [511872, '80a38cf4026b9160e30f9f96d9567fb1aefe3bfeba478dbabbdb373b80dd839c']],
  ['60-v1-rr2', [487200, 'a9104e031de2301fcb1caf23ad6baa044d09b13f2edf2c83addb26bba5cbb9cb']],
  ['67-v1-rr1', [470880, '5b166f9a10d9c5bcb5613698a5038d00e7374461fb7012bc1835980fc064f1a8']],
  ['67-v1-rr2', [218208, 'b696762b4d14010ad378016123583ab0a54f5ff89a742fe74a540cb826f92a55']],
  ['67-v2-rr1', [237408, 'f881275bf01047bd35b6d873eb17f6a92ef5effe13c12d5ba9484d4cbd72a1a6']],
  ['72-v1-rr2', [412320, '839036b60f4d98a99f24c7ea6cf33cbfd46269018ef0808a6cafcc8529e778a9']],
  ['74-v1-rr1', [321600, 'ccc9566febee7254735cf7837fd747f5b51cdfbe7fca986c37193ef3b5faea77']],
]);

async function rainFixture(fs, app) {
  const file = path.join(app, '..', 'rain-design.json');
  assert.ok(await ordinaryFile(fs, file), 'rain design must be an ordinary pinned file');
  const data = await fs.readFile(file);
  assert.equal(await sha256(data), rainDesignDigest);
  const design = JSON.parse(data.toString('utf8'));
  const { bpm, beats, sampleRate, pcmBits, tailSec, notes } = design;
  assert.deepEqual([bpm, beats, tailSec, sampleRate, pcmBits, design.channels, notes.length],
    [75, 120, 4, 48000, 24, 2, 157]);
  assert.deepEqual(design.tuningMidi, GUZHENG_21_TUNING);
  assert.equal(design.instrument, '單一 21 弦古箏，D 五聲調弦');
  const score = createProject({ instrument: GUZHENG_21, title: design.title, seed: 7,
    axes: { rhythm: { bpm } } });
  // The composition length uses the project field exposed by resize_project.
  score.lengthBeats = beats;
  const authored = value => ({ value, source: 'score', protected: true });
  score.tracks[0].events = notes.map(n => {
    const fields = { string: authored(n.string), hand: authored(n.hand) };
    for (const name of ['pluck', 'vibrato', 'glissando', 'arpeggio']) {
      if (n[name] !== undefined) fields[name] = authored(n[name]);
    }
    // The draft supplies the damping time and the note hand. The contract
    // also requires a damper hand, which the DSP does not use for timing.
    if (n.dampAt !== undefined) fields.damp = authored({ offsetBeats: n.dampAt, hand: n.hand });
    if (n.bendBeatsCents) fields.bend = authored({ points: n.bendBeatsCents.map(([offsetBeats, cents]) => ({ offsetBeats, cents })) });
    if (n.tremoloHz !== undefined) fields.tremolo = authored({ rateHz: n.tremoloHz });
    if (n.partial !== undefined) fields.harmonic = authored({ partial: n.partial });
    return { type: 'on', id: n.id, beat: n.beat, note: n.midi, dur: n.dur, vel: n.vel, guzheng: fields };
  });
  validateProject(score);
  assert.equal(score.lengthBeats, beats);
  const options = { sampleRate, bitDepth: pcmBits, tailSeconds: tailSec, loop: false, normalize: false };
  const plan = renderPlan(score, options);
  assert.deepEqual([plan.frames, plan.bytes], [4800000, 28800044]);
  const performancePlan = guzhengPerformancePlan(score);
  assert.equal(performancePlan.tracks.length, 1);
  const voices = guzhengTrackVoices(performancePlan.tracks[0].events, false, plan, score.seed, bpm);
  const edges = voices.flatMap(({ start, duration }) => [[start, 1], [start + duration, -1]])
    .sort(([a, da], [b, db]) => a - b || da - db);
  let live = 0, peak = 0, firstPeak = 0;
  for (const [at, delta] of edges) {
    live += delta;
    if (live > peak) { peak = live; firstPeak = at; }
  }
  assert.equal(live, 0);
  const voiceFrames = voices.reduce((sum, v) => sum + v.duration, 0);
  assert.ok(voiceFrames > 0 && voiceFrames <= GUZHENG_VOICE_FRAMES);
  const work = bindGuzhengWork(score, plan, {});
  assert.deepEqual(work.ids, [...new Set(voices.map(v => v.attack.id))]);
  const attacks = work.ids.map(id => {
    const pin = rainAttackPins.get(id);
    assert.ok(pin, 'the calculated plan requires a sample outside the approved pins');
    return { id, file: id + '.s16le', bytes: pin[0], sha256: pin[1] };
  });
  return { score, options, plan, attacks, voices, measured: { notes: notes.length, strokes: voices.length, voiceFrames,
    voiceSeconds: voiceFrames / plan.sampleRate, limit: GUZHENG_VOICE_FRAMES, peak, firstPeakFrame: firstPeak,
    lastVoiceFrame: edges.at(-1)[0], strings: new Set(voices.map(v => v.string)).size,
    sampleIds: work.ids, frames: plan.frames, bytes: plan.bytes } };
}

test(rainPreflightTest, {
  skip: !process.execArgv.includes('--test-name-pattern=^' + rainPreflightTest + '$'),
}, async t => {
  const fs = await import('node:fs/promises');
  const { measured } = await rainFixture(fs, await verifiedAppRoot(fs));
  const storage = new Storage();
  const ttl = 3600_000, expiry = Date.now() + ttl, blockSize = 65536;
  const chunks = Math.ceil(measured.bytes / blockSize);
  assert.equal(chunks, 440);
  for (let i = 0; i < chunks; i++) {
    await storage.put('a' + i, new Uint8Array(Math.min(blockSize, measured.bytes - i * blockSize)));
  }
  await storage.put('job', { kind: 'guzheng-private', expiresAt: expiry, audioChunks: chunks });
  await storage.put('private-creator-binding', { synthetic: true });
  await storage.setAlarm(expiry);
  const before = await storage.list();
  assert.equal(await storage.getAlarm(), expiry);
  assert.equal(before.size, chunks + 2);
  assert.equal(before.get('job').audioChunks, chunks);
  assert.ok(before.has('private-creator-binding'));
  for (let i = 0; i < chunks; i++) assert.equal(before.get('a' + i)?.byteLength, i < chunks - 1 ? 65536 : 29740);
  await new RenderJob({ storage }, {}).alarm();
  assert.equal((await storage.list()).size, 0);
  t.diagnostic(JSON.stringify({ planning: measured, syntheticAlarm: { beforeKeys: before.size,
    beforeJob: 1, beforeCreatorBinding: 1, beforeAudioChunks: chunks, fullChunks: chunks - 1,
    lastChunkBytes: 29740, afterJob: 0, afterCreatorBinding: 0, afterAudioChunks: 0, remainingKeys: 0 } }));
});

async function buyerToday(keys, orderId, status = 'active') {
  const response = await keyRoute(keys, '/list', {});
  assert.equal(response.status, 200);
  const records = (await response.json()).keys;
  assert.ok(records.length === 1 && records[0].orderId === orderId && records[0].kind === 'buyer' &&
    records[0].status === status, 'isolated buyer record did not match the test');
  const { requests, jobs } = records[0].today;
  return { requests, jobs };
}

async function measureRainPhase(phase, instrumentation, operation) {
  if (!instrumentation) return operation();
  const { report, native } = instrumentation;
  const childBefore = native && await native.processUsage();
  const memoryBefore = process.memoryUsage();
  const cpuBefore = process.cpuUsage();
  const started = performance.now();
  const outcome = await operation();
  const wallMs = performance.now() - started;
  const runnerCpu = process.cpuUsage(cpuBefore), memoryAfter = process.memoryUsage();
  const childAfter = native && await native.processUsage();
  if (native) {
    assert.ok([childBefore, childAfter].every(sample =>
      ['cpuMs', 'rss', 'lifetimePeakRss', 'privateBytes'].every(key => Number.isFinite(sample[key]) && sample[key] >= 0)));
    assert.ok(childAfter.cpuMs >= childBefore.cpuMs);
  }
  report({ measurement: phase, wallMs, runnerCpuMicroseconds: runnerCpu,
    runnerMemoryBytes: { before: memoryBefore, after: memoryAfter, lifetimePeakRss: process.resourceUsage().maxRSS * 1024 },
    ...(native ? { workerdProcess: { cpuMs: childAfter.cpuMs - childBefore.cpuMs, before: childBefore, after: childAfter } } : {}) });
  return outcome;
}

function verifyD4Job(info, digestKey, plan) {
  assert.ok(info && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(info.id) &&
    info.status === 'artifact-ready' && info.bytes === plan.bytes && info.metrics?.frames === plan.frames &&
    Number.isSafeInteger(info.expiresAt) && info.expiresAt > Date.now() &&
    /^[0-9a-f]{64}$/.test(info[digestKey]), 'invalid scoped D4 result');
  assert.ok(!Object.keys(info).some(name => /url|uri|path/i.test(name)), 'private result includes a public location');
}

function verifyPcm24StereoHeader(wav, plan) {
  assert.equal(wav.length, plan.bytes);
  assert.ok(wav.toString('ascii', 0, 4) === 'RIFF' && wav.toString('ascii', 8, 16) === 'WAVEfmt ' &&
    wav.readUInt32LE(4) === wav.length - 8 && wav.readUInt32LE(16) === 16 &&
    wav.readUInt16LE(20) === 1 && wav.readUInt16LE(22) === 2 && wav.readUInt32LE(24) === 48000 &&
    wav.readUInt32LE(28) === 288000 && wav.readUInt16LE(32) === 6 && wav.readUInt16LE(34) === 24 &&
    wav.toString('ascii', 36, 40) === 'data' && wav.readUInt32LE(40) === plan.frames * 6, 'invalid stereo PCM header');
}

async function verifyD4Pcm(wav, plan, digest, checkTail = false) {
  verifyPcm24StereoHeader(wav, plan);
  const nonzero = [0, 0], clipped = [0, 0];
  const tailPeak = [0, 0, 0, 0];
  let lastNonzero = -1;
  for (let frame = 0; frame < plan.frames; frame++) for (let channel = 0; channel < 2; channel++) {
    const sample = wav.readIntLE(44 + frame * 6 + channel * 3, 3);
    if (sample !== 0) nonzero[channel]++;
    if (sample === -8388608 || sample === 8388607) clipped[channel]++;
    if (checkTail && frame >= plan.frames - 4 * plan.sampleRate) {
      const slice = Math.floor((frame - (plan.frames - 4 * plan.sampleRate)) / plan.sampleRate);
      tailPeak[slice] = Math.max(tailPeak[slice], Math.abs(sample));
      if (sample !== 0) lastNonzero = frame;
    }
  }
  assert.ok(nonzero.every(count => count > 0) && clipped.every(count => count === 0), 'D4 PCM is silent or clipped');
  assert.equal(await sha256(wav), digest);
  if (checkTail) assert.ok(tailPeak[0] > 0 && tailPeak[3] < tailPeak[0] && lastNonzero >= 0,
    'the PCM does not show decay across the measured four-second tail');
  return { frames: plan.frames, bytes: plan.bytes, sha256: digest, nonzeroFramesByChannel: nonzero, clipped,
    ...(checkTail ? { tailPeakBySecond: tailPeak, lastNonzeroTailFrame: lastNonzero } : {}) };
}

async function d4RpcArtifact(response, id) {
  assert.equal(response.status, 200);
  try {
    const text = await response.text();
    const event = text.split('\n').find(line => line.startsWith('data:'));
    const value = JSON.parse(event ? event.slice(5) : text);
    assert.ok(value.id === id && !value.result?.isError && value.result?.structuredContent?.status === 'artifact-ready');
    return value.result.structuredContent.data;
  } catch { assert.fail('the private MCP call did not return artifact-ready'); }
}

async function deliverNodeD4(score, options, plan, directory, transfer, attacks = [d4Attack], instrumentation, savePreview) {
  const { createMcpHandler } = await import('@modelcontextprotocol/server');
  const { createServer } = await import('../server.mjs');
  const keys = ns(KeyStore), orderId = savePreview ? 'node-rain-listening-test-buyer' : 'node-d4-test-buyer';
  const storage = keys.instanceFor('keys').state.storage;
  const ownerHash = await hashKey(await issue(keys, orderId));
  let checks = 0, adapter, wav;
  try {
    assert.deepEqual(await buyerToday(keys, orderId), { requests: 0, jobs: 0 });
    assert.equal((await keyRoute(keys, '/verify', { hash: ownerHash })).status, 200);
    assert.equal((await keyRoute(keys, '/reserve-job', { hash: ownerHash })).status, 200);
    const charged = await buyerToday(keys, orderId);
    assert.deepEqual(charged, { requests: 1, jobs: 1 });
    const revalidateOwner = async hash => {
      assert.ok(hash === ownerHash, 'unexpected Node work owner');
      checks++;
      return revalidate(keys)(hash);
    };
    adapter = nodeAdapter({ guzheng: { directory, ownerHash, revalidate: revalidateOwner } });
    const mcp = createMcpHandler(() => createServer(adapter), { legacy: 'stateless' });
    const call = async (id, tool, args) => d4RpcArtifact(await mcp.fetch(new Request('http://127.0.0.1/mcp', {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: tool, arguments: args } }),
    })), id);
    const info = await measureRainPhase('node-create', instrumentation, () => call(1, 'render_audio', { project: score, options }));
    verifyD4Job(info, 'hash', plan);
    const work = bind(score, { id: info.id, ownerHash, expiresAt: info.expiresAt }, options);
    assert.deepEqual(work.ids, attacks.map(attack => attack.id));
    const access = privateGuzhengAccess(work, { revalidate: revalidateOwner });
    const afterRender = checks;
    assert.equal(afterRender, 2 + 2 * attacks.length);
    const status = await measureRainPhase('node-status', instrumentation, () => call(2, 'get_render_result', { id: info.id }));
    assert.ok(status.id === info.id && status.hash === info.hash && status.expiresAt === info.expiresAt);
    await assert.rejects(adapter.readArtifact(info.id, 'wav'), denied);
    wav = await measureRainPhase('node-download', instrumentation, () => adapter.readGuzhengPreview(info.id));
    const audio = await verifyD4Pcm(wav, plan, info.hash, Boolean(instrumentation || savePreview));
    const afterDelivery = checks;
    assert.equal(afterDelivery, afterRender + 2);
    assert.deepEqual(await buyerToday(keys, orderId), charged);
    const authorizeSample = async sampleId => {
      assert.ok(work.ids.includes(sampleId), 'sample is outside the Node work');
      await access.check(info.id, ownerHash);
    };
    const authorizeDelivery = () => access.check(info.id, ownerHash);
    const delivery = savePreview ? await savePreview({ wav, audio, authorizeDelivery }) :
      await transfer({ id: info.id, audio, authorizeSample });
    const transferChecks = checks - afterDelivery;
    assert.equal(transferChecks, savePreview ? 2 : 2 * attacks.length);
    assert.deepEqual(await buyerToday(keys, orderId), charged);
    assert.equal((await keyRoute(keys, '/status', { orderId, status: 'disabled' })).status, 200);
    await assert.rejects(adapter.readGuzhengPreview(info.id), denied);
    assert.equal(checks, afterDelivery + transferChecks + 1);
    assert.deepEqual(await buyerToday(keys, orderId, 'disabled'), charged);
    return { [savePreview ? 'export' : 'workerd']: delivery,
      node: { audio, charged, rechecks: { afterRender, afterDelivery, transferChecks, afterDisableDenial: checks } } };
  } finally {
    wav?.fill(0);
    try { await adapter?.close(); } finally { await storage.deleteAll(); }
  }
}

function inspectRainListeningPcm(wav, plan, voices, measured) {
  const rate = plan.sampleRate;
  const frameAt = seconds => Math.round(seconds * rate);
  const sampleAt = (frame, channel) => wav.readIntLE(44 + frame * 6 + channel * 3, 3);
  const pcmWindow = (label, start, end) => {
    let peak = 0, squares = 0, nonzero = 0;
    for (let i = start; i < end; i++) for (let channel = 0; channel < 2; channel++) {
      const v = sampleAt(i, channel);
      peak = Math.max(peak, Math.abs(v));
      squares += v * v;
      if (v !== 0) nonzero++;
    }
    return { label, startSeconds: start / rate, endSeconds: end / rate, peak,
      rms: Number(Math.sqrt(squares / (2 * (end - start))).toFixed(4)), nonzeroSamples: nonzero };
  };
  const last = voices.at(-1);
  assert.ok(last.event.id === 'rain-157' && last.start === frameAt(94.584), 'final authored onset changed');
  assert.equal(measured.lastVoiceFrame, frameAt(99.084));
  const pcmWindows = [
    pcmWindow('before-final-onset', last.start - frameAt(0.265), last.start),
    pcmWindow('final-onset', last.start, last.start + frameAt(0.265)),
    pcmWindow('tail-96-97', frameAt(96), frameAt(97)),
    pcmWindow('tail-97-98', frameAt(97), frameAt(98)),
    pcmWindow('tail-98-99', frameAt(98), frameAt(99)),
    pcmWindow('before-last-voice-end', measured.lastVoiceFrame - frameAt(0.1), measured.lastVoiceFrame),
    pcmWindow('after-last-voice-end', measured.lastVoiceFrame, measured.lastVoiceFrame + frameAt(0.1)),
    pcmWindow('final-100-ms', plan.frames - frameAt(0.1), plan.frames),
  ];
  assert.ok(pcmWindows[1].nonzeroSamples > 0 && pcmWindows[2].nonzeroSamples > 0);

  const offset = frameAt(0.002), endOffset = frameAt(0.032), length = endOffset - offset;
  const correlation = (a, b) => {
    let xx = 0, yy = 0, xy = 0;
    for (let channel = 0; channel < 2; channel++) {
      let x = 0, y = 0, x2 = 0, y2 = 0, pair = 0;
      for (let i = offset; i < endOffset; i++) {
        const p = sampleAt(a + i, channel), q = sampleAt(b + i, channel);
        x += p; y += q; x2 += p * p; y2 += q * q; pair += p * q;
      }
      xx += x2 - x * x / length;
      yy += y2 - y * y / length;
      xy += pair - x * y / length;
    }
    assert.ok(xx > 0 && yy > 0, 'a comparison window has no measurable variance');
    return Number((xy / Math.sqrt(xx * yy)).toFixed(6));
  };
  const tremolo = ['rain-068', 'rain-077', 'rain-104', 'rain-116'].map(id => {
    const strokes = voices.filter(voice => voice.event.id === id);
    const excluded = [];
    const keep = strokes.map((voice, i) => {
      const short = voice.stop - voice.start < endOffset || voice.duration < endOffset;
      const bass = voices.some(other => other.event.note < voice.event.note &&
        other.start >= voice.start && other.start < voice.start + endOffset);
      if (short || bass) excluded.push({ strike: i + 1, short, simultaneousLowerOnset: bass });
      return !short && !bass;
    });
    const pairs = distance => strokes.flatMap((voice, i) => {
      const j = i + distance;
      return keep[i] && keep[j] ?
        [{ strikes: [i + 1, j + 1], correlation: correlation(voice.start, strokes[j].start) }] : [];
    });
    const adjacent = pairs(1), skipOne = pairs(2);
    assert.ok(adjacent.length > 0 && skipOne.length > 0, 'tremolo section lacks eligible comparisons');
    return { id, strokes: strokes.length, excluded, adjacent, skipOne };
  });
  return { pcmWindows, comparison: { fromMs: 2, toMsExclusive: 32,
    method: 'zero-mean per stereo channel; pooled normalized covariance', tremolo } };
}

async function saveRainListeningWav(fs, boundary, root, { wav, authorizeDelivery }) {
  const file = path.join(root, 'jiangnan-rain-guzheng-100s.wav');
  const verifyDirectory = async () => {
    await physicalDirectory(fs, root);
    await checkRestrictedAcl(boundary, [boundary, root]);
  };
  await verifyDirectory();
  assert.deepEqual(await fs.readdir(root), [], 'dedicated private output directory is not empty');
  await authorizeDelivery();
  const handle = await fs.open(file, 'wx+');
  const verifyIdentity = async () => {
    await physicalDirectory(fs, root);
    assert.ok(await ordinaryFile(fs, file), 'output is linked or outside its physical path');
    await checkRestrictedAcl(boundary, [boundary, root, file]);
    const [opened, current] = await Promise.all([handle.stat({ bigint: true }), fs.lstat(file, { bigint: true })]);
    assert.ok(opened.isFile() && current.isFile() && opened.nlink === 1n && current.nlink === 1n &&
      opened.ino !== 0n && opened.ino === current.ino && opened.dev === current.dev, 'output identity changed');
    return opened.size;
  };
  try {
    assert.equal(await verifyIdentity(), 0n);
    await authorizeDelivery();
    await handle.writeFile(wav);
    await handle.sync();
    assert.equal(await verifyIdentity(), BigInt(wav.length));
    const readback = await fs.readFile(file);
    try {
      assert.ok(readback.equals(wav), 'readback does not match the verified private preview');
      assert.equal(await sha256(readback), '82e8206e7e1611cf9ac1eb658766f0de248393889c2f1a63427866165705e227');
    } finally { readback.fill(0); }
    assert.equal(await verifyIdentity(), BigInt(wav.length));
  } finally { await handle.close(); }
  await verifyDirectory();
  assert.ok(await ordinaryFile(fs, file), 'closed output is linked');
  await checkRestrictedAcl(boundary, [file]);
  assert.deepEqual(await fs.readdir(root), [path.basename(file)]);
  return { files: 1, exclusiveCreate: true, readback: true, privateAcl: true, singleLink: true };
}

test(rainListeningTest, {
  skip: !process.execArgv.includes('--test-name-pattern=^' + rainListeningTest + '$'), timeout: 120_000,
}, async t => {
  const fs = await import('node:fs/promises');
  let phase = 'VERIFIED_COPY';
  try {
    const app = await verifiedAppRoot(fs);
    const taskId = path.basename(path.dirname(app));
    assert.match(taskId, /^task_[0-9a-f]{12}$/);
    const boundary = path.resolve(process.env.APPDATA, 'orca');
    const root = path.join(boundary, 'guzheng-preview-' + taskId);
    await physicalDirectory(fs, boundary);
    assert.ok(typeof bankDirectory === 'string' && path.isAbsolute(bankDirectory), 'approved source directory required');
    const directory = path.normalize(bankDirectory);
    assert.ok(path.dirname(directory) === boundary && root !== directory && path.dirname(root) === boundary &&
      !app.toLowerCase().startsWith((root + path.sep).toLowerCase()) &&
      !root.toLowerCase().startsWith((path.join(boundary, 'workspaces') + path.sep).toLowerCase()));
    phase = 'DESTINATION_BOUNDARY';
    await checkRestrictedAcl(boundary, [boundary]);
    await fs.mkdir(root);
    await physicalDirectory(fs, root);
    await checkRestrictedAcl(boundary, [root]);
    assert.deepEqual(await fs.readdir(root), []);
    phase = 'SOURCE_AND_PLAN';
    const { score, options, plan, attacks, voices, measured } = await rainFixture(fs, app);
    assert.deepEqual([measured.notes, measured.strokes, attacks.length], [157, 232, 10]);
    await physicalDirectory(fs, directory);
    const sampleFiles = attacks.map(attack => path.join(directory, attack.file));
    for (const [i, file] of sampleFiles.entries()) {
      assert.ok(await ordinaryFile(fs, file) && (await fs.lstat(file)).size === attacks[i].bytes);
    }
    await checkRestrictedAcl(boundary, [directory, ...sampleFiles]);
    phase = 'NODE_AUTHORIZED_PREVIEW';
    let inspection;
    const results = await deliverNodeD4(score, options, plan, directory, undefined, attacks, undefined,
      async preview => {
        phase = 'PCM_VERIFICATION';
        assert.deepEqual([preview.audio.frames, preview.audio.bytes, preview.audio.sha256],
          [4800000, 28800044, '82e8206e7e1611cf9ac1eb658766f0de248393889c2f1a63427866165705e227']);
        inspection = inspectRainListeningPcm(preview.wav, plan, voices, measured);
        phase = 'PRIVATE_WRITING';
        const proof = await saveRainListeningWav(fs, boundary, root, preview);
        phase = 'DISABLE_AND_DENY';
        return proof;
      });
    await waitForChildren();
    t.diagnostic(JSON.stringify({ planning: measured, metrics: inspection, ...results,
      publicDenial: true, disabledDenial: true, childrenAfterClose: childCount() }));
  } catch (error) {
    const detail = aclStopCodes.has(error?.code) ? ' ' + error.code : '';
    assert.fail('Private Node listening verification stopped at ' + phase + detail);
  }
});

async function renderWorkerdD4(host, origin, keys, bucket, score, options, plan, native, nodeResult, stage,
  attackCount = 1, report) {
  const orderId = 'workerd-d4-test-buyer';
  const post = (id, tool, args, authorization, originHeader = origin.origin) => {
    const headers = new Headers({ origin: originHeader, 'content-type': 'application/json',
      accept: 'application/json, text/event-stream' });
    if (authorization !== undefined) headers.set('authorization', 'Bearer ' + authorization);
    return host.dispatchFetch(new URL('/mcp', origin), { method: 'POST', headers, redirect: 'error',
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: tool, arguments: args } }) });
  };
  const blocked = async (response, status, code) => {
    assert.equal(response.status, status);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.ok(!response.headers.has('location') && !response.headers.has('content-disposition') &&
      /^application\/json\b/.test(response.headers.get('content-type') ?? ''), 'denial has an unexpected response type');
    assert.ok((await response.json()).error === code, 'denial code changed');
  };
  await blocked(await post(1, 'render_audio', {}, undefined, 'http://localhost:' + origin.port), 403, 'ORIGIN_REJECTED');
  await blocked(await post(2, 'render_audio', {}, undefined, 'null'), 403, 'ORIGIN_REJECTED');
  await blocked(await post(3, 'render_audio', {}), 401, 'KEY_REQUIRED');
  await blocked(await post(4, 'render_audio', {}, 'synthetic-unissued-marker'), 401, 'KEY_INVALID');
  let authorization = await issue(keys, orderId);
  assert.ok(typeof authorization === 'string' && authorization.length > 0, 'ephemeral Worker issuance failed');
  let disabled = false, wav, stagingRechecks = 0;
  try {
    const initial = await buyerToday(keys, orderId);
    assert.deepEqual(initial, { requests: 0, jobs: 0 });
    const workerHash = await hashKey(authorization);
    const authorizeStaging = async () => {
      assert.ok(await revalidate(keys)(workerHash), 'missing current Worker authorization for staging');
      stagingRechecks++;
    };
    const size = await stage(bucket, authorizeStaging);
    assert.equal(stagingRechecks, 2 * attackCount);
    assert.deepEqual(await buyerToday(keys, orderId), initial);
    const instrumentation = report && { report, native };
    let createStarted, createFinished;
    const info = await measureRainPhase('workerd-create', instrumentation, async () => {
      createStarted = Date.now();
      const result = await d4RpcArtifact(await post(5, 'render_audio', { project: score, options }, authorization), 5);
      createFinished = Date.now();
      return result;
    });
    verifyD4Job(info, 'sha256', plan);
    assert.ok(info.renderer === 'private-local' && info.id !== nodeResult.id);
    await native.snapshot('worker-render');
    const afterRender = await buyerToday(keys, orderId);
    assert.deepEqual(afterRender, { requests: 1, jobs: 1 });
    const status = await measureRainPhase('workerd-status', instrumentation, async () =>
      d4RpcArtifact(await post(6, 'get_render_result', { id: info.id }, authorization), 6));
    verifyD4Job(status, 'sha256', plan);
    assert.ok(status.id === info.id && status.expiresAt === info.expiresAt && status.sha256 === info.sha256 &&
      status.renderer === 'private-local', 'Worker status does not describe the same work');
    let blockedAuth = 0;
    const getAudio = authorization => host.dispatchFetch(new URL('/jobs/' + info.id + '/audio', origin), {
      method: 'GET', redirect: 'error', headers: authorization ? { authorization: 'Bearer ' + authorization } : {},
    });
    await blocked(await getAudio(), 403, denied.code);
    blockedAuth++;
    const afterStatus = await buyerToday(keys, orderId);
    assert.deepEqual(afterStatus, { requests: 2, jobs: 1 });
    await measureRainPhase('workerd-download', instrumentation, async () => {
      const audio = await getAudio(authorization);
      assert.equal(audio.status, 200);
      assert.equal(audio.headers.get('content-type'), 'audio/wav');
      assert.equal(audio.headers.get('cache-control'), 'no-store');
      assert.equal(audio.headers.get('content-length'), String(plan.bytes));
      wav = Buffer.from(await audio.arrayBuffer());
    });
    const pcm = await verifyD4Pcm(wav, plan, info.sha256, Boolean(report));
    assert.equal(pcm.sha256, nodeResult.audio.sha256);
    assert.deepEqual(await buyerToday(keys, orderId), afterStatus);
    await native.snapshot('worker-delivery');
    assert.equal((await keyRoute(keys, '/status', { orderId, status: 'disabled' })).status, 200);
    disabled = true;
    await blocked(await getAudio(authorization), 403, denied.code);
    blockedAuth++;
    assert.deepEqual(await buyerToday(keys, orderId, 'disabled'), afterStatus);
    await native.snapshot('worker-disabled');
    if (report) {
      assert.ok(info.expiresAt - 3600_000 >= createStarted && info.expiresAt - 3600_000 <= createFinished,
        'the real Worker deadline does not match the natural lifetime');
    }
    return { size, pcm, initial, stagingRechecks, afterRender, afterStatus, blockedAuth,
      entryDeniedStatuses: [403, 403, 401, 401], distinctWork: true,
      ...(report ? { expiry: { id: info.id, at: info.expiresAt, createdBetween: [createStarted, createFinished] } } : {}) };
  } finally {
    wav?.fill(0);
    authorization = undefined;
    if (!disabled) assert.equal((await keyRoute(keys, '/status', { orderId, status: 'disabled' })).status, 200);
  }
}

function silentCapacityFixture() {
  const score = createProject({ instrument: GUZHENG_21, seed: 7, axes: { rhythm: { bpm: 75 } } });
  score.lengthBeats = 120;
  score.tracks[0].events.push({ type: 'on', id: 'silent-anchor', note: 62, beat: 0, dur: 0.5, vel: 0.64 });
  const options = { sampleRate: 48000, bitDepth: 24, tailSeconds: 4, loop: false, normalize: false };
  validateProject(score);
  const plan = renderPlan(score, options);
  const identity = { id: studioJobId, ownerHash: 'a'.repeat(64), expiresAt: Date.now() + 60_000 };
  assert.deepEqual(bindGuzhengWork(score, plan, identity).ids, [d4Attack.id]);
  score.tracks[0].mute = true;
  validateProject(score);
  assert.deepEqual(bindGuzhengWork(score, plan, identity).ids, []);
  assert.deepEqual([plan.seconds, plan.frames, plan.bytes], [100, 4800000, 28800044]);
  return { score, options, plan };
}

const silentLifetimeMs = 3_600_000;
const silentProbeLeadMs = 15_000;
const utcDay = () => new Date().toISOString().slice(0, 10);

async function waitForSilentProbe(deadline, native, run) {
  const signal = AbortSignal.any([native.signal, run.signal]);
  let remaining;
  while ((remaining = deadline - Date.now()) > 0) {
    native.assertActive();
    const waitMs = Math.min(remaining, 30_000);
    const waiting = observationTime();
    const expectedWake = { utc: new Date(Date.parse(waiting.utc) + waitMs).toISOString(),
      monotonicMs: waiting.monotonicMs + waitMs };
    try {
      await delay(waitMs, undefined, { signal });
    } catch (error) {
      native.assertActive();
      throw error;
    } finally {
      run.report({ silentExpiryWake: { waiting, expectedWake, actualWake: observationTime(),
        monitorStop: native.signal.reason?.code ?? null, timerCancelled: signal.aborted } });
    }
    await native.snapshot('silent-expiry-wait', false);
    native.assertActive();
    run.signal.throwIfAborted();
    run.assertNoOutbound();
  }
  native.assertActive();
  run.signal.throwIfAborted();
  assert.ok(Date.now() < deadline + silentProbeLeadMs, 'missed the natural expiry probe window');
}

async function guardedAudioGet(native, signal, prepare, send) {
  await native.snapshot('before-audio-get', false);
  const request = prepare();
  // Nothing yields between this check and dispatch.
  native.assertActive();
  signal.throwIfAborted();
  try {
    const response = await send(request);
    if (signal.aborted) await response.body?.cancel().catch(() => {});
    native.assertActive();
    signal.throwIfAborted();
    return response;
  } catch (error) {
    native.assertActive();
    throw error;
  }
}

async function timedExpiryStep(report, phase, action) {
  const started = observationTime();
  let finished = false;
  try {
    const result = await action();
    finished = true;
    return result;
  } finally {
    report({ silentExpiryStep: { phase, started, ended: observationTime(), finished } });
  }
}

async function readSilentRefusal(response, afterExpiry = false) {
  const json = /^application\/json\b/.test(response.headers.get('content-type') ?? '');
  if (!json) await response.body?.cancel();
  assert.ok(json && response.headers.get('cache-control') === 'no-store' &&
    !response.headers.has('content-disposition') && !response.headers.has('location'));
  const code = (await response.json()).error;
  if (response.status === 403 && code === denied.code) return denied.code;
  if (afterExpiry && response.status === 404 && code === 'JOB_EXPIRED_OR_MISSING') return code;
  assert.fail(response.status === 429 ? 'rate-limited probe is inconclusive' : 'unexpected audio response');
}

async function removeVerifiedExpiryRoot(expiry, remove) {
  assert.ok(expiry?.creator === 'JOB_EXPIRED_OR_MISSING' && expiry.anonymous === 'JOB_EXPIRED_OR_MISSING',
    'denial without a matching 404 does not establish job absence');
  await remove();
}

async function checkSilentWorkerd(host, origin, native, score, options, plan, keys, expiryRun) {
  const orderId = 'synthetic-muted-workerd-buyer';
  const signal = expiryRun ? AbortSignal.any([native.signal, expiryRun.signal]) : native.signal;
  const assertActive = () => { native.assertActive(); signal.throwIfAborted(); };
  const checked = async operation => {
    assertActive();
    const result = await operation();
    assertActive();
    return result;
  };
  let authorization;
  let wav, disableAttempted = false;
  const disable = async () => {
    disableAttempted = true;
    const action = async () => assert.equal((await keyRoute(keys, '/status', { orderId, status: 'disabled' })).status, 200);
    if (expiryRun) await timedExpiryStep(expiryRun.report, 'disable', action);
    else await action();
  };
  try {
    assertActive();
    authorization = await issue(keys, orderId);
    assert.ok(typeof authorization === 'string' && authorization.length > 0, 'synthetic issuance failed');
    const initial = await checked(() => buyerToday(keys, orderId));
    assert.deepEqual(initial, { requests: 0, jobs: 0 });
    const hash = await hashKey(authorization);
    const call = async (id, tool, args) => d4RpcArtifact(await host.dispatchFetch(new URL('/mcp', origin), {
      method: 'POST', redirect: 'error',
      headers: { origin: origin.origin, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
        authorization: 'Bearer ' + authorization },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: tool, arguments: args } }),
    }), id);
    const recheck = () => checked(() => revalidate(keys)(hash));
    assert.ok(await recheck());
    assert.deepEqual(await checked(() => buyerToday(keys, orderId)), initial);
    const chargeDay = utcDay();
    const createStarted = Date.now(), createMonotonic = performance.now();
    const info = await checked(() => call(1, 'render_audio', { project: score, options }));
    const createFinished = Date.now();
    verifyD4Job(info, 'sha256', plan);
    assert.ok(info.renderer === 'private-local' && info.metrics.warnings.some(w => w.startsWith('SILENT_OUTPUT:')));
    const afterRender = await checked(() => buyerToday(keys, orderId));
    assert.deepEqual(afterRender, { requests: 1, jobs: 1 });
    await native.snapshot('silent-create');
    const status = await checked(() => call(2, 'get_render_result', { id: info.id }));
    verifyD4Job(status, 'sha256', plan);
    assert.ok(status.id === info.id && status.sha256 === info.sha256 && status.expiresAt === info.expiresAt &&
      status.renderer === info.renderer && status.metrics.warnings.some(w => w.startsWith('SILENT_OUTPUT:')));
    const afterStatus = await checked(() => buyerToday(keys, orderId));
    assert.deepEqual(afterStatus, { requests: 2, jobs: 1 });
    assert.equal(utcDay(), chargeDay);
    await native.snapshot('silent-status');
    const get = (key, onDispatch) => guardedAudioGet(native, signal,
      () => new Request(new URL('/jobs/' + info.id + '/audio', origin), {
        method: 'GET', redirect: 'error', headers: key === undefined ? {} : { authorization: 'Bearer ' + key }, signal,
      }), request => {
        onDispatch?.();
        return host.dispatchFetch(request.url, { method: request.method, redirect: request.redirect,
          headers: request.headers, signal: request.signal });
      });
    const verifyDelivery = async response => {
      if (response.status !== 200) await response.body?.cancel();
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('content-type'), 'audio/wav');
      assert.equal(response.headers.get('content-length'), String(plan.bytes));
      assert.equal(response.headers.get('cache-control'), 'no-store');
      wav = Buffer.from(await response.arrayBuffer());
      verifyPcm24StereoHeader(wav, plan);
      assert.ok(wav.subarray(44).every(byte => byte === 0), 'muted PCM contains a nonzero sample');
      assert.equal(await sha256(wav), info.sha256);
      return 'verified-all-zero';
    };
    const checkBuyer = async (state = 'active') => {
      const day = utcDay();
      const totals = await checked(() => buyerToday(keys, orderId, state));
      assert.equal(utcDay(), day);
      assert.deepEqual(totals, day === chargeDay ? afterStatus : { requests: 0, jobs: 0 });
      return { day, ...totals };
    };
    const probe = async (when, who, verify) => {
      let started;
      const response = await get(who === 'creator' ? authorization : undefined, () => { started = Date.now(); });
      const headersAt = Date.now();
      let observed;
      try {
        observed = await verify(response);
        assertActive();
      } finally {
        expiryRun.report({ expiryProbe: { when, who, status: response.status, observed: observed ??
          (response.status === 429 ? 'inconclusive-rate-limit' : 'unexpected'),
          startedUtc: new Date(started).toISOString(), headersUtc: new Date(headersAt).toISOString(),
          startedRelativeMs: started - info.expiresAt, headersRelativeMs: headersAt - info.expiresAt,
          finishedRelativeMs: Date.now() - info.expiresAt } });
      }
      assert.ok(when === 'before' ? started >= info.expiresAt - silentProbeLeadMs && Date.now() < info.expiresAt :
        started >= info.expiresAt + silentProbeLeadMs && started < info.expiresAt + 2 * silentProbeLeadMs);
      return observed;
    };
    if (expiryRun) {
      const createdAt = info.expiresAt - silentLifetimeMs;
      assert.ok(createdAt >= createStarted && createdAt <= createFinished, 'deadline is not one hour from creation');
      await expiryRun.waiting({ expiresUtc: new Date(info.expiresAt).toISOString(), createdBetweenUtc:
        [createStarted, createFinished].map(ms => new Date(ms).toISOString()), ttlSeconds: silentLifetimeMs / 1000,
        chargeDay, buyer: afterStatus, sameJobAndDeadline: true });
      await waitForSilentProbe(info.expiresAt - silentProbeLeadMs, native, expiryRun);
      await probe('before', 'creator', verifyDelivery);
      await probe('before', 'anonymous', readSilentRefusal);
      expiryRun.report({ buyerBeforeExpiry: await checkBuyer() });
    } else {
      await readSilentRefusal(await get());
      assert.ok(await recheck());
      await verifyDelivery(await get(authorization));
      assert.deepEqual(await checked(() => buyerToday(keys, orderId)), afterStatus);
    }
    await native.snapshot('silent-delivery');
    const fullChunks = Math.floor(wav.length / 65536);
    const lastChunkBytes = wav.length % 65536;
    assert.deepEqual([fullChunks, lastChunkBytes], [439, 29740]);
    const result = { initial, afterRender, afterStatus, creatorHttp: 200, anonymousHttp: 403,
      warnings: ['SILENT_OUTPUT'], pcm: { frames: plan.frames, bytes: wav.length, sampleRate: plan.sampleRate,
        bitDepth: plan.bitDepth, channels: 2, nonzeroSamples: 0, sha256: info.sha256 },
      capacity: { chunks: fullChunks + 1, fullChunks, lastChunkBytes } };
    wav.fill(0);
    wav = undefined;
    if (!expiryRun) {
      await checked(disable);
      await readSilentRefusal(await get(authorization));
      assert.equal(await recheck(), false);
      assert.deepEqual(await checked(() => buyerToday(keys, orderId, 'disabled')), afterStatus);
      await native.snapshot('silent-disabled');
      return { ...result, disabledHttp: 403, explicitRechecks: { active: 2, disabled: 1 } };
    }
    await waitForSilentProbe(info.expiresAt + silentProbeLeadMs, native, expiryRun);
    const elapsedMonotonicMs = Math.round(performance.now() - createMonotonic);
    assert.ok(elapsedMonotonicMs >= silentLifetimeMs &&
      Math.abs(elapsedMonotonicMs - (Date.now() - createStarted)) < 5000, 'observable clock differs from elapsed time');
    assert.ok(await recheck(), 'creator must still be authorized before the expiry GET');
    const creator = await probe('after', 'creator', response => readSilentRefusal(response, true));
    assert.ok(await recheck(), 'creator must still be authorized after the expiry GET');
    const anonymous = await probe('after', 'anonymous', response => readSilentRefusal(response, true));
    const buyerAfterExpiry = await checkBuyer();
    await checked(disable);
    assert.equal(await recheck(), false);
    const buyerAfterDisable = await checkBuyer('disabled');
    await native.snapshot('silent-expiry-disabled');
    return { ...result, chargeDay, buyerAfterExpiry, buyerAfterDisable,
      expiry: { creator, anonymous, elapsedMonotonicMs, creatorRevalidatedBeforeAndAfter: true },
      explicitRechecks: { active: 3, disabled: 1 } };
  } catch (error) {
    native.assertActive();
    throw error;
  } finally {
    wav?.fill(0);
    const disableOnExit = (expiryRun || native.signal.aborted) && authorization && !disableAttempted;
    authorization = undefined;
    if (disableOnExit) {
      try {
        await disable();
        expiryRun?.report({ disabledAfterStop: true });
      } catch { expiryRun?.report({ disabledAfterStop: false }); }
    }
  }
}

async function runSilentWorkerd(t, naturalExpiry = false) {
  const fs = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const report = data => t.diagnostic(JSON.stringify(data));
  const { score, options, plan } = silentCapacityFixture();
  report({ planning: { validMute: true, tracks: 1, notes: 1, requiredSamples: 0, seconds: plan.seconds } });
  let phase = 'ISOLATION', runRoot, native, host, disposeStarted = false, watchClosed = false;
  let exited = false, removed = false, failure;
  const dispose = async () => {
    disposeStarted = true;
    native?.disposing();
    await timedExpiryStep(report, 'dispose', () => host.dispose());
    host = undefined;
  };
  try {
    const app = await verifiedAppRoot(fs);
    const boundary = path.resolve(process.env.APPDATA, 'orca');
    const separate = (a, b) => {
      const relative = path.relative(a, b);
      return path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep);
    };
    await physicalDirectory(fs, boundary);
    await checkRestrictedAcl(boundary, [boundary]);
    const prefix = path.join(boundary, naturalExpiry ? 'guzheng-silent-expiry-' : 'guzheng-silent-workerd-');
    runRoot = await fs.mkdtemp(prefix);
    assert.ok(path.dirname(runRoot) === boundary && runRoot.startsWith(prefix) &&
      separate(runRoot, app) && separate(app, runRoot) && separate(runRoot, tmpdir()) && separate(tmpdir(), runRoot));
    await physicalDirectory(fs, runRoot);
    await checkRestrictedAcl(boundary, [runRoot]);
    assert.deepEqual(await fs.readdir(runRoot), []);
    const resourcePersistencePath = path.join(runRoot, 'resources');
    report({ isolation: { privateNewRoot: true, empty: true, outsideCopyAndNativeTemp: true } });
    phase = 'PINNED_WORKER_BUNDLE';
    const { esbuild, runtime, nativeRuntime } = await pinnedHostTools(fs);
    const { script, inputDigest, digest } = await verifiedWorkerBundle(app, fs, esbuild).finally(() => esbuild.stop());
    await waitForChildren();
    report({ inputDigest, digest, compatibilityDate: pinnedCompatibilityDate });
    phase = 'NATIVE_TEMP_PRELAUNCH';
    native = await observeNativeTemp(fs, nativeRuntime, report);
    const day = new Date().toISOString().slice(0, 10);
    let outbound = 0;
    phase = 'WORKERD_START';
    const workerStartedUtc = new Date().toISOString();
    host = startPinnedWorkerd(runtime, { app, script, resourcePersistencePath, onOutbound: () => { outbound++; } });
    const origin = await host.ready;
    assert.ok(origin.protocol === 'http:' && origin.hostname === '127.0.0.1' && childCount() === 1);
    phase = 'NATIVE_TEMP_ATTRIBUTION';
    await native.ready();
    native.assertActive();
    phase = 'EMPTY_SAMPLE_BUCKET';
    const bucket = await host.getR2Bucket('GUZHENG_PRIVATE_SAMPLES');
    const assertEmpty = async () => {
      native.assertActive();
      const listing = await bucket.list();
      native.assertActive();
      assert.ok(!listing.truncated && listing.objects.length === 0, 'synthetic sample bucket must stay empty');
    };
    await assertEmpty();
    const entries = await restrictedTree(fs, boundary, runRoot);
    native.assertActive();
    report({ emptySampleBucketBefore: true, verifiedPrivateEntries: entries.length, loopback: true });
    const keyNamespace = await host.getDurableObjectNamespace('KEYS');
    native.assertActive();
    const keys = { get: name => keyNamespace.get(keyNamespace.idFromName(name)) };
    const budgetNamespace = await host.getDurableObjectNamespace('BUDGET');
    native.assertActive();
    const budgetId = budgetNamespace.idFromName('daily').toString();
    phase = 'SILENT_MCP_AND_DELIVERY';
    const expiryRun = naturalExpiry ? {
      signal: t.signal, report, assertNoOutbound: () => assert.equal(outbound, 0),
      async waiting(data) {
        phase = 'NATURAL_EXPIRY';
        await assertEmpty();
        await native.snapshot('silent-expiry-start');
        assert.equal(outbound, 0);
        const waiting = { workerStartedUtc, beganWaitingUtc: new Date().toISOString(), emptyBucket: true, ...data };
        native.assertActive();
        await fs.writeFile(path.join(app, '..', 'silent-expiry-wait.json'), JSON.stringify(waiting) + '\n', { flag: 'wx' });
        native.assertActive();
        report({ waiting });
      },
    } : undefined;
    const outcome = await checkSilentWorkerd(host, origin, native, score, options, plan, keys, expiryRun);
    await assertEmpty();
    await native.snapshot('silent-bucket-still-empty');
    assert.equal(outbound, 0);
    report({ ...outcome, emptySampleBucketAfter: true, outbound });
    phase = 'DISPOSE';
    native.assertActive();
    await dispose();
    await native.closed();
    exited = true;
    native.close();
    watchClosed = true;
    phase = 'BUDGET_AFTER_DISPOSE';
    native.assertActive();
    await restrictedTree(fs, boundary, runRoot);
    native.assertActive();
    const budget = await readSyntheticBudget(fs, resourcePersistencePath, runRoot, budgetId,
      layout => report({ budgetLayout: layout }));
    if (!naturalExpiry) assert.equal(utcDay(), day);
    assert.deepEqual(budget.totals, { day: outcome.chargeDay ?? day, requests: 2, jobs: 1, bytes: plan.bytes });
    report({ site: budget.totals, originalBudgetHashes: budget.originalHashes, copyAfter: budget.copyAfter,
      copiedShm: budget.shm });
    phase = 'CLEANUP';
    await restrictedTree(fs, boundary, runRoot);
    assert.equal(path.dirname(runRoot), boundary);
    assert.deepEqual((await fs.readdir(runRoot)).sort(), [path.basename(budget.snapshot), 'resources'].sort());
    await waitForChildren();
    const remove = async () => {
      native.assertActive();
      await fs.rm(runRoot, { recursive: true });
      removed = true;
    };
    if (naturalExpiry) {
      phase = 'EXPIRY_EVIDENCE';
      await removeVerifiedExpiryRoot(outcome.expiry, remove);
    } else await remove();
  } catch (error) {
    const first = native?.signal.reason ?? error;
    const code = aclStopCodes.has(first?.code) || nativeStopCodes.has(first?.code) ? ' ' + first.code : '';
    failure = 'Synthetic silent capacity stopped at ' + phase + code;
  } finally {
    if (host && !disposeStarted) {
      try { await dispose(); } catch { report({ disposeFailed: true }); }
    }
    if (!exited) {
      try {
        const remaining = await currentWorkerd();
        await waitForChildren();
        exited = remaining.length === 0;
      } catch { exited = false; }
      if (exited && native && !host) {
        try { await native.closed({ allowStop: true }); }
        catch { report({ nativeTempRemovalUnverified: true }); }
      }
    }
    if (native && !watchClosed) {
      try { native.close(); } catch { report({ nativeTempCloseFailed: true }); }
    }
    try { await waitForChildren(); } catch { exited = false; }
    report({ cleanup: { removed, preserved: Boolean(runRoot) && !removed, exited, childCount: childCount(),
      ...observationTime() } });
  }
  if (failure) assert.fail(failure);
  assert.ok(exited, 'silent workerd or its final query did not settle');
}

test(silentCapacityTest, {
  skip: !process.execArgv.includes('--test-name-pattern=^' + silentCapacityTest + '$'), timeout: 90_000,
}, t => runSilentWorkerd(t));

test(silentExpiryTest, {
  skip: !process.execArgv.includes('--test-name-pattern=^' + silentExpiryTest + '$'), timeout: 65 * 60_000,
}, t => runSilentWorkerd(t, true));

test(silentStopTest, {
  skip: !process.execArgv.includes('--test-name-pattern=^' + silentStopTest + '$'), timeout: 110_000,
}, async t => {
  const fs = await import('node:fs/promises');
  const { watch } = await import('node:fs');
  const evidence = path.dirname(await verifiedAppRoot(fs));
  const root = await fs.mkdtemp(path.join(evidence, 'silent-stop-fixtures-'));
  assert.equal(path.dirname(root), evidence);
  await physicalDirectory(fs, root);
  assert.deepEqual(await fs.readdir(root), []);

  for (const kind of ['no-notice', 'single-named-activity', 'after-check-before-send']) {
    const fixture = path.join(root, kind);
    await fs.mkdir(fixture);
    await physicalDirectory(fs, fixture);
    const blank = path.join(fixture, 'blank');
    if (kind === 'single-named-activity') {
      await (await fs.open(blank, 'wx')).close();
      assert.ok(await ordinaryFile(fs, blank) && (await fs.lstat(blank)).size === 0);
    }
    const events = [];
    const report = event => { events.push(event); t.diagnostic(JSON.stringify({ kind, ...event })); };
    const monitor = nativeTempMonitor(report);
    const cancel = new AbortController();
    const signal = AbortSignal.any([monitor.signal, cancel.signal, t.signal]);
    const steps = [];
    let snapshots = 0, prepared = 0, sent = 0;
    const native = { assertActive: monitor.assertActive, signal: monitor.signal,
      snapshot: phase => monitor.snapshot(phase, () => { snapshots++; }) };
    const watcher = watchTempScope(watch, monitor, fixture, 'attributed-native-root', {}, event => {
      monitor.ownedActivity(event);
      if (kind === 'single-named-activity') cancel.abort();
    });
    const syntheticResponse = (status, error) => Response.json({ error }, { status, headers: { 'cache-control': 'no-store' } });
    const send = async () => { sent++; return syntheticResponse(404, 'JOB_EXPIRED_OR_MISSING'); };
    const run = { signal, report, assertNoOutbound: () => assert.equal(sent, 0) };
    try {
      if (kind === 'no-notice') {
        await waitForSilentProbe(Date.now() + 60_000, native, run);
        const response = () => guardedAudioGet(native, signal, () => { prepared++; }, send);
        const creator = await readSilentRefusal(await response(), true);
        const anonymous = await readSilentRefusal(await response(), true);
        assert.deepEqual([prepared, sent], [2, 2]);
        assert.equal(events.some(event => event.nativeTempNotice), false);
        await removeVerifiedExpiryRoot({ creator, anonymous }, async () => {
          watcher.close();
          await fs.rmdir(fixture);
        });
        assert.equal(await fs.lstat(fixture).then(() => 'present', error => error.code), 'ENOENT');
        report({ result: { sent, prepared, snapshots, removedAfterDouble404: true } });
        continue;
      }
      if (kind === 'single-named-activity') {
        const fired = delay(250, undefined, { signal: t.signal }).then(() => {
          const now = new Date();
          return fs.utimes(blank, now, now);
        });
        await Promise.all([fired, assert.rejects(waitForSilentProbe(Date.now() + 30_000, native, run),
          error => error === monitor.signal.reason && error.code === 'TEMP_ACTIVITY')]);
        const stop = events.find(event => event.nativeTempFirstStop).nativeTempFirstStop;
        const wake = events.find(event => event.silentExpiryWake).silentExpiryWake;
        const latencyMs = wake.actualWake.monotonicMs - stop.monotonicMs;
        assert.ok(wake.timerCancelled && latencyMs >= 0 && latencyMs < 1000 &&
          wake.actualWake.monotonicMs < wake.expectedWake.monotonicMs);
        assert.equal(snapshots, 0);
        const notices = events.filter(event => event.nativeTempNotice?.type === 'activity');
        assert.equal(notices.length, 1);
        assert.equal(notices[0].nativeTempNotice.eventType, 'change');
        report({ wakeLatencyMs: latencyMs, firstStopWonOverTimerCancellation: true });
      } else {
        await assert.rejects(guardedAudioGet(native, signal, () => {
          assert.equal(snapshots, 1);
          prepared++;
          monitor.ownedActivity('change');
          cancel.abort();
        }, send), error => error === monitor.signal.reason && error.code === 'TEMP_ACTIVITY');
        assert.equal(prepared, 1);
      }
      assert.equal(sent, 0);
      const original = monitor.signal.reason;
      await timedExpiryStep(report, 'disable', () => { steps.push('disable'); });
      await timedExpiryStep(report, 'dispose', () => {
        steps.push('dispose');
        monitor.disposing();
        monitor.observe('attributed-native-root', 'watch-error', undefined, 'TEMP_WATCH_ERROR');
        watcher.close();
      });
      assert.equal(monitor.signal.reason, original);
      assert.deepEqual(steps, ['disable', 'dispose']);
      const creator = await readSilentRefusal(syntheticResponse(404, 'JOB_EXPIRED_OR_MISSING'), true);
      const anonymous = await readSilentRefusal(syntheticResponse(403, denied.code), true);
      let removed = false;
      await assert.rejects(removeVerifiedExpiryRoot({ creator, anonymous }, () => { removed = true; }),
        /does not establish job absence/);
      assert.equal(removed, false);
      assert.ok((await fs.lstat(fixture)).isDirectory());
      await waitForChildren();
      report({ result: { sent, prepared, snapshots, steps, childCount: childCount(), firstStopRetained: true,
        preservedAfterMixed404and403: true } });
    } finally {
      cancel.abort();
      watcher.close();
      monitor.reportNotices();
    }
  }
});

async function waitForRainExpiry(host, origin, expiry, native, checkEmpty, checkOutbound, report) {
  const expected = { before: [403, denied.code], after: [404, 'JOB_EXPIRED_OR_MISSING'] };
  const waitUntil = async deadline => {
    while (Date.now() < deadline) {
      await pause(Math.min(deadline - Date.now(), 30_000));
      await native.snapshot('expiry-wait', false);
      checkOutbound();
    }
  };
  const probe = async when => {
    const started = Date.now();
    const response = await host.dispatchFetch(new URL('/jobs/' + expiry.id + '/audio', origin),
      { method: 'GET', redirect: 'error' });
    const received = Date.now();
    const isJson = /^application\/json\b/.test(response.headers.get('content-type') ?? '');
    const metadata = isJson ? await response.json() : undefined;
    if (!isJson) await response.body?.cancel();
    const safeCodes = [denied.code, 'JOB_EXPIRED_OR_MISSING', 'RATE_LIMIT'];
    report({ expiryProbe: when, startedUtc: new Date(started).toISOString(),
      receivedUtc: new Date(received).toISOString(), status: response.status,
      code: safeCodes.includes(metadata?.error) ? metadata.error : 'UNEXPECTED_REPLY', json: isJson });
    assert.ok(isJson && response.headers.get('cache-control') === 'no-store' &&
      !response.headers.has('content-disposition') && !response.headers.has('location'));
    assert.ok(response.status === expected[when][0] && metadata?.error === expected[when][1],
      'natural expiry probe returned an unexpected result');
    assert.ok(when === 'before' ? received < expiry.at : started >= expiry.at);
  };
  await waitUntil(expiry.at - 15_000);
  await checkEmpty();
  await probe('before');
  await waitUntil(expiry.at + 15_000);
  await probe('after');
  await checkEmpty();
  await native.snapshot('expiry-probed');
}

async function verifyPrivateHost(t, long) {
  const fs = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const app = await verifiedAppRoot(fs);
  const { esbuild, runtime, nativeRuntime } = await pinnedHostTools(fs);
  const { script, inputDigest, digest } = await verifiedWorkerBundle(app, fs, esbuild).finally(() => esbuild.stop());
  await waitForChildren();
  const diagnostic = values => t.diagnostic(JSON.stringify(values));
  assert.ok(typeof bankDirectory === 'string' && path.isAbsolute(bankDirectory), 'approved private bank argument is required');
  const directory = path.normalize(bankDirectory), boundary = path.join(process.env.APPDATA, 'orca');
  const separate = (a, b) => {
    const relative = path.relative(a, b);
    return path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep);
  };
  const day = new Date().toISOString().slice(0, 10);
  let score, options, plan, attacks, measured;
  if (long) {
    ({ score, options, plan, attacks, measured } = await rainFixture(fs, app));
    diagnostic({ planning: measured });
  } else {
    score = project();
    assert.ok(score.seed === 7 && score.globals['global.bpm'] === 110 && score.lengthBeats === 1 &&
      score.tracks.length === 1 && score.tracks[0].events.length === 1 && score.tracks[0].events[0].note === 62);
    options = { sampleRate: 48000, bitDepth: 24, tailSeconds: 0, loop: false, normalize: false };
    plan = renderPlan(score, options);
    assert.deepEqual({ frames: plan.frames, bytes: plan.bytes }, { frames: 26182, bytes: 157136 });
    attacks = [d4Attack];
  }
  const files = attacks.map(attack => path.join(directory, attack.file));
  const attempted = new Map();
  const expectedSizes = attacks.map(attack => attack.bytes).sort((a, b) => a - b);
  let phase = 'BANK_ANCESTORS', runRoot, host, native, eraseOwnedR2, completed = false, exitProved = false;
  let putAttempted = false, removalStarted = false, r2Absent = false, disposeStarted = false;
  try {
    await physicalDirectory(fs, directory);
    assert.ok(path.dirname(directory) === boundary && separate(directory, path.dirname(app)) &&
      separate(path.dirname(app), directory) && separate(directory, tmpdir()) && separate(tmpdir(), directory),
    'private bank is outside the approved isolated location');
    phase = 'BANK_SAMPLE_METADATA';
    for (const [index, file] of files.entries()) {
      assert.ok(await ordinaryFile(fs, file) && (await fs.lstat(file)).size === attacks[index].bytes,
        'an approved attack must be an ordinary pinned file');
    }
    phase = 'BANK_ACL';
    await checkRestrictedAcl(boundary, [boundary, directory, ...files]);
    phase = 'NEW_PRIVATE_ROOT';
    const newRoot = path.join(directory, crypto.randomUUID());
    await fs.mkdir(newRoot);
    runRoot = newRoot;
    await physicalDirectory(fs, runRoot);
    await checkRestrictedAcl(boundary, [runRoot]);
    assert.deepEqual(await fs.readdir(runRoot), []);
    const resourcePersistencePath = path.join(runRoot, 'resources');
    const r2Path = path.join(resourcePersistencePath, 'r2');
    diagnostic({ phase, restrictedBoundary: true, sourceBytes: expectedSizes.reduce((sum, size) => sum + size, 0),
      emptyPrivateRoot: true,
      projectEvidenceAndNativeTempExcluded: true, inputDigest, digest, compatibilityDate: pinnedCompatibilityDate });

    phase = 'NATIVE_TEMP_PRELAUNCH';
    native = await observeNativeTemp(fs, nativeRuntime, diagnostic);
    let outbound = 0;
    phase = 'WORKERD_START';
    host = startPinnedWorkerd(runtime, { app, script, resourcePersistencePath, onOutbound: () => { outbound++; } });
    const origin = await host.ready;
    assert.ok(origin.protocol === 'http:' && origin.hostname === '127.0.0.1');
    phase = 'NATIVE_TEMP_ATTRIBUTION';
    await native.ready();
    const bucket = await host.getR2Bucket('GUZHENG_PRIVATE_SAMPLES');
    const assertEmpty = async () => {
      const listing = await bucket.list();
      assert.ok(!listing.truncated && listing.objects.length === 0);
      for (const attack of attacks) assert.equal(await bucket.head(attack.file), null);
    };
    phase = 'R2_EMPTY_ROOT';
    await assertEmpty();
    await physicalDirectory(fs, r2Path);
    const entriesBefore = await restrictedTree(fs, boundary, runRoot);
    diagnostic({ phase: 'before delivery', verifiedPrivateEntries: entriesBefore.length, emptyR2: true });
    eraseOwnedR2 = async () => {
      assert.ok(attempted.size > 0 && !removalStarted, 'R2 removal requires puts from this run');
      removalStarted = true;
      try {
        await restrictedTree(fs, boundary, runRoot);
        const listing = await bucket.list();
        assert.ok(!listing.truncated && listing.objects.length <= attempted.size &&
          listing.objects.every(object => attempted.get(object.key) === object.size),
        'R2 ownership cannot be confirmed for removal');
        if (listing.objects.length > 0) await bucket.delete(listing.objects.map(object => object.key));
        await assertEmpty();
        r2Absent = true;
      } finally {
        diagnostic({ r2Removal: { putAttempted, attemptedCount: attempted.size, exactObjectAbsent: r2Absent } });
      }
    };
    await native.snapshot('before-node');
    const keyNamespace = await host.getDurableObjectNamespace('KEYS');
    const keys = { get: name => keyNamespace.get(keyNamespace.idFromName(name)) };
    const budgetNamespace = await host.getDurableObjectNamespace('BUDGET');
    const budgetId = budgetNamespace.idFromName('daily').toString();
    phase = 'NODE_DELIVERY';
    const results = await deliverNodeD4(score, options, plan, directory, async nodeWork => {
      await native.snapshot('node-delivery');
      assert.equal(await fs.lstat(path.join(app, 'renders')).then(() => 'present', error => error.code), 'ENOENT');
      phase = 'WORKERD_AUTHORIZATION';
      const workerd = await renderWorkerdD4(host, origin, keys, bucket, score, options, plan, native,
        nodeWork, async (bucket, authorizeWorker) => {
          phase = 'R2_PRECHECK';
          await native.snapshot('before-r2-read');
          await checkRestrictedAcl(boundary, [boundary, directory, ...files]);
          await restrictedTree(fs, boundary, runRoot);
          await assertEmpty();
          for (const [index, attack] of attacks.entries()) {
            const file = files[index];
            assert.ok(await ordinaryFile(fs, file) && (await fs.lstat(file)).size === attack.bytes);
            phase = 'SAMPLE_READ_AUTHORIZATION';
            await authorizeWorker();
            await nodeWork.authorizeSample(attack.id);
            phase = 'SAMPLE_SOURCE_PIN';
            const bytes = await fs.readFile(file);
            try {
              assert.equal(bytes.length, attack.bytes);
              assert.equal(await sha256(bytes), attack.sha256);
              await native.snapshot('before-r2-put');
              phase = 'R2_PUT_AUTHORIZATION';
              await authorizeWorker();
              await nodeWork.authorizeSample(attack.id);
              phase = 'R2_PUT';
              putAttempted = true;
              attempted.set(attack.file, attack.bytes);
              await bucket.put(attack.file, bytes);
            } finally { bytes.fill(0); }
            await native.snapshot('after-r2-put');
          }
          const listing = await bucket.list();
          assert.ok(!listing.truncated && listing.objects.length === attacks.length &&
            listing.objects.every(object => attempted.get(object.key) === object.size), 'R2 contains an unexpected object');
          const stored = await restrictedTree(fs, boundary, r2Path);
          const blobs = [];
          for (const entry of stored) {
            const stat = await fs.lstat(entry);
            if (stat.isFile() && path.basename(path.dirname(entry)) === 'blobs') blobs.push(stat.size);
          }
          assert.deepEqual(blobs.sort((a, b) => a - b), expectedSizes, 'restricted physical R2 blobs could not be attributed');
          diagnostic({ phase: 'restricted R2 put', objectCount: listing.objects.length, physicalBlobsOfPinnedSize: blobs.length,
            verifiedPrivateEntries: stored.length, sources: attacks.map(({ id, bytes, sha256 }) => ({ id, bytes, sha256 })) });
          phase = 'WORKERD_DELIVERY';
          return expectedSizes.reduce((sum, size) => sum + size, 0);
        }, attacks.length, long ? diagnostic : undefined);
      phase = 'NODE_REVOCATION_AND_ACCOUNTING';
      return workerd;
    }, attacks, long ? { report: diagnostic } : undefined);
    const { expiry, ...delivered } = results.workerd;
    diagnostic({ ...results, workerd: delivered });
    phase = 'R2_REMOVAL';
    await eraseOwnedR2();
    await native.snapshot('r2-absent');
    if (long) {
      phase = 'NATURAL_EXPIRY';
      assert.equal(outbound, 0);
      assert.equal(r2Absent, true);
      await assertEmpty();
      const waiting = { phase: 'NATURAL_EXPIRY_WAIT', expiresUtc: new Date(expiry.at).toISOString(),
        createdBetweenUtc: expiry.createdBetween.map(value => new Date(value).toISOString()), r2Absent,
        durationSeconds: 3600, beganWaitingUtc: new Date().toISOString(), node: results.node, workerd: delivered };
      await fs.writeFile(path.join(app, '..', 'expiry-wait.json'), JSON.stringify(waiting) + '\n', { flag: 'wx' });
      diagnostic(waiting);
      await waitForRainExpiry(host, origin, expiry, native, assertEmpty, () => assert.equal(outbound, 0), diagnostic);
    }
    phase = 'WORKERD_DISPOSE';
    diagnostic({ phase, outbound });
    assert.equal(outbound, 0);
    native.disposing();
    disposeStarted = true;
    await host.dispose();
    host = undefined;
    await native.closed();
    exitProved = true;

    phase = 'POST_DISPOSE_BUDGET';
    await restrictedTree(fs, boundary, runRoot);
    const budget = await readSyntheticBudget(fs, resourcePersistencePath, runRoot, budgetId,
      layout => diagnostic({ budgetLayout: layout }));
    assert.equal(new Date().toISOString().slice(0, 10), day);
    assert.deepEqual(budget.totals, { day, requests: 2, jobs: 1, bytes: plan.bytes });
    diagnostic({ site: budget.totals, originalBudgetHashes: budget.originalHashes, copyAfter: budget.copyAfter,
      copiedShm: budget.shm });
    await restrictedTree(fs, boundary, runRoot);
    assert.equal(path.dirname(runRoot), directory);
    const childNames = await fs.readdir(runRoot);
    assert.ok(childNames.length === 2 && childNames.includes('resources') &&
      childNames.includes(path.basename(budget.snapshot)), 'unowned item in the private run root');
    await fs.rm(runRoot, { recursive: true });
    completed = true;
    diagnostic({ cleanup: { privateRunRootRemoved: true, r2ObjectAbsent: true, childCount: childCount() } });
  } catch (error) {
    const detail = aclStopCodes.has(error?.code) || nativeStopCodes.has(error?.code) ? ' ' + error.code : '';
    assert.fail((long ? 'Long-track' : 'D4') + ' verification stopped at ' + phase + detail);
  } finally {
    if (host) {
      if (putAttempted && !removalStarted) {
        try { await eraseOwnedR2(); }
        catch { diagnostic({ code: 'R2_REMOVAL_HELD', privateRootPreserved: true }); }
      }
      if (!disposeStarted) {
        native?.disposing();
        try {
          await host.dispose();
          await waitForChildren();
          exitProved = (await currentWorkerd()).length === 0;
        } catch { exitProved = false; }
      }
    }
    native?.close();
    if (!completed) diagnostic({ cleanup: { privateRunRootPreserved: Boolean(runRoot), ownChildExited: exitProved,
      putAttempted, r2ObjectAbsent: r2Absent } });
  }
}

test(privateD4Test, {
  skip: !process.execArgv.includes('--test-name-pattern=^' + privateD4Test + '$'), timeout: 120_000,
}, t => verifyPrivateHost(t, false));

test(privateRainTest, {
  skip: !process.execArgv.includes('--test-name-pattern=^' + privateRainTest + '$'), timeout: 3_840_000,
}, t => verifyPrivateHost(t, true));

const studioJobId = '12345678-1234-1234-1234-123456789abc';
const studioMarker = 'synthetic-studio-marker';
const privateStudioWav = encodePcmWav(Float32Array.of(0.25), Float32Array.of(-0.25), 48000, 24);
const studioExpiryTest = 'private Studio direct audio expiry and manual alarm in memory';
let studioModuleInstance = 0;

function studioDeferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function studioFixture(t, { href = 'http://127.0.0.1:8787/studio.html', status, audio, decode, gateway } = {}) {
  const elements = new Map(), calls = [], lifecycle = [], downloads = [];
  const location = new URL(href), route = '/jobs/' + studioJobId + '/audio';
  const cleanups = [];
  const global = (name, value) => {
    const saved = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    cleanups.push(() => { if (saved) Object.defineProperty(globalThis, name, saved); else delete globalThis[name]; });
  };
  t.after(() => { for (const restore of cleanups.reverse()) restore(); });

  function element(tag) {
    const handlers = new Map(), attrs = {};
    return { tag, value: '', children: [], attrs, set id(id) { elements.set(id, this); },
      setAttribute(name, value) { attrs[name] = value; }, append(...children) { this.children.push(...children); },
      after(child) { this.following = child; }, remove() { lifecycle.push('link-removed'); },
      addEventListener(event, fn) { if (!handlers.has(event)) handlers.set(event, []); handlers.get(event).push(fn); },
      async emit(event) { for (const fn of handlers.get(event) ?? []) await fn({ target: this }); },
      getContext: () => ({ clearRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, fillRect() {} }),
      width: 1000, height: 220, click() { assert.equal(tag, 'a'); downloads.push(this.download); },
    };
  }
  function getElementById(id) {
    if (!elements.has(id)) elements.set(id, element('placeholder'));
    return elements.get(id);
  }
  getElementById('title').value = 'Synthetic Studio test';
  const window = element('window');
  global('window', window);
  global('document', { getElementById, createElement: element, body: element('body') });
  global('location', location);
  global('sessionStorage', { getItem: () => null, setItem() { assert.fail('unexpected persistence'); } });
  global('AudioContext', class {
    state = 'running';
    destination = {};
    resume() { return Promise.resolve(); }
    close() { lifecycle.push('context-closed'); this.state = 'closed'; return Promise.resolve(); }
    decodeAudioData(data) { lifecycle.push('decode'); return decode ? decode(data) : Promise.resolve({}); }
    createBufferSource() { return { connect() {}, disconnect() {},
      start() { lifecycle.push('playing'); }, stop() { lifecycle.push('stopped'); },
    }; }
  });
  t.mock.method(URL, 'createObjectURL', blob => {
    assert.equal(blob.type, 'audio/wav');
    assert.equal(blob.size, privateStudioWav.length);
    lifecycle.push('blob-created');
    return 'blob:synthetic-private-wav';
  });
  t.mock.method(URL, 'revokeObjectURL', url => { assert.equal(url, 'blob:synthetic-private-wav'); lifecycle.push('blob-revoked'); });

  const info = { id: studioJobId, status: 'artifact-ready', renderer: 'private-local',
    bytes: privateStudioWav.length, expiresAt: Date.now() + 60_000, sha256: await sha256(privateStudioWav) };
  const reply = (request, changes = {}, format = 'json') => {
    const envelope = { status: 'artifact-ready', data: { ...info, ...changes } };
    const rpc = { jsonrpc: '2.0', id: request.id, result: format === 'sse'
      ? { content: [{ type: 'text', text: JSON.stringify(envelope) }] } : { structuredContent: envelope } };
    return format === 'sse' ? new Response(': comment\r\nevent: message\r\ndata: ' + JSON.stringify(rpc) + '\r\n\r\n', {
      headers: { 'content-type': 'text/event-stream' },
    }) : Response.json(rpc);
  };
  const artifact = (bytes, headers = {}) => new Response(bytes, { headers: {
    'cache-control': 'no-store', 'content-length': String(bytes.length), 'content-type': 'audio/wav', ...headers,
  } });
  global('fetch', async (input, options) => {
    const target = new URL(input, location);
    if (target.pathname === '/health') return Response.json({ render: 'browser-worker' });
    const method = options?.method ?? 'GET';
    calls.push([method, target.pathname]);
    if (target.pathname === '/jobs/' + studioJobId && location.search && options?.headers?.authorization === undefined) {
      return Response.json({ project: project(), options: { sampleRate: 24000 }, status: 'artifact-ready' });
    }
    assert.equal(target.origin, location.origin);
    assert.equal(target.search + target.hash, '');
    assert.equal(options.headers.authorization, 'Bearer ' + studioMarker);
    assert.equal(options.mode, 'same-origin');
    assert.equal(options.redirect, 'error');
    assert.equal(options.cache, 'no-store');
    assert.equal(options.credentials, 'omit');
    assert.equal(new Headers(options.headers).has('origin'), false);
    let response;
    if (target.pathname === '/mcp') {
      assert.equal(method, 'POST');
      const request = JSON.parse(options.body);
      assert.equal(request.method, 'tools/call');
      assert.deepEqual(request.params, { name: 'get_render_result', arguments: { id: studioJobId } });
      if (gateway) response = await gateway(target, options);
      else {
        assert.equal(options.referrerPolicy, 'same-origin');
        assert.equal(options.referrer, '');
        response = status ? await status({ request, reply, info }) : reply(request);
      }
    } else {
      assert.equal(method, 'GET');
      assert.equal(target.pathname, route);
      assert.equal(options.body, undefined);
      assert.equal(options.referrerPolicy, 'no-referrer');
      assert.equal(options.referrer, undefined);
      if (gateway) response = await gateway(target, options);
      else response = audio ? await audio({ artifact, bytes: privateStudioWav, signal: options.signal }) : artifact(privateStudioWav);
    }
    if (!response.url) Object.defineProperty(response, 'url', { value: target.href });
    return response;
  });
  await import('../../src/creation/studio.js?synthetic=' + ++studioModuleInstance);
  function enter() {
    const id = elements.get('private-guzheng-job'), key = elements.get('private-guzheng-key');
    id.value = studioJobId;
    key.value = studioMarker;
  }
  const click = name => elements.get('private-guzheng-' + name).emit('click');
  return { calls, lifecycle, downloads, elements, enter, click, window };
}

test('private Studio uses fresh independent status and audio requests for playback and export without a public job', async t => {
  const requests = [];
  const ui = await studioFixture(t, { status: ({ request, reply }) => {
    requests.push(request.id);
    return reply(request, {}, requests.length === 1 ? 'sse' : 'json');
  } });
  assert.deepEqual(ui.calls, []);
  const input = ui.elements.get('private-guzheng-key');
  assert.equal(input.type, 'password');
  assert.equal(input.autocomplete, 'off');
  ui.enter();
  await ui.click('play');
  assert.equal(input.value, '');
  assert.ok(ui.lifecycle.includes('playing'));
  await ui.click('download');
  assert.equal(ui.calls.length, 2);
  assert.deepEqual(ui.downloads, []);
  ui.enter();
  await ui.click('download');
  assert.equal(input.value, '');
  assert.equal(new Set(requests).size, 2);
  assert.deepEqual(ui.downloads, ['aurora-guzheng.wav']);
  assert.deepEqual(ui.calls, [['POST', '/mcp'], ['GET', '/jobs/' + studioJobId + '/audio'],
    ['POST', '/mcp'], ['GET', '/jobs/' + studioJobId + '/audio']]);
  await ui.click('stop');
  assert.ok(ui.lifecycle.includes('blob-revoked'));
});

test('private Studio keeps simulated same-origin POST accepted by the Worker with read-only audio revalidation', async t => {
  const origin = 'http://127.0.0.1:8787', orderId = 'synthetic-studio-origin';
  const keys = ns(KeyStore), budget = ns(AdmissionBudget), storage = new Storage();
  const keyStorage = keys.instanceFor('keys').state.storage;
  const budgetStorage = budget.instanceFor('daily').state.storage;
  const ownerHash = await hashKey(studioMarker), expiresAt = Date.now() + 60_000;
  const record = { kind: 'buyer', orderId, status: 'active', expiresAt };
  await keyStorage.put('key:' + ownerHash, record);
  await keyStorage.put('order:' + orderId, ownerHash);
  const digest = await sha256(privateStudioWav);
  const info = { status: 'artifact-ready', renderer: 'private-local', id: studioJobId, expiresAt,
    bytes: privateStudioWav.length, sha256: digest, metrics: {} };
  await storage.put('job', { kind: 'guzheng-private', privateWork: { id: studioJobId, ownerHash, expiresAt },
    expiresAt, info, audioChunks: 1 });
  await storage.put('private-creator-binding', { id: studioJobId, ownerHash, sha256: digest });
  await storage.put('a0', privateStudioWav);

  const keyRoutes = [], received = [], settings = [];
  let limiterCalls = 0;
  const env = {
    KEYS: { ...keys, get: id => ({ fetch: (input, init) => {
      keyRoutes.push(new URL(input).pathname);
      return keys.get(id).fetch(input, init);
    } }) },
    BUDGET: budget,
    LIMITER: { limit: async () => { limiterCalls++; return { success: true }; } },
  };
  const renderJob = new RenderJob({ id: studioJobId, storage }, env);
  env.JOBS = { idFromName: String, get: id => {
    assert.equal(id, studioJobId);
    return { fetch: (input, init) => renderJob.fetch(new Request(input, init)) };
  } };

  for (const rejectedOrigin of ['null', 'http://localhost:8787']) {
    const rejected = await worker.fetch(new Request(origin + '/mcp', { method: 'POST', headers: {
      origin: rejectedOrigin, authorization: 'Bearer ' + studioMarker, 'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'get_render_result', arguments: { id: studioJobId } } }) }), env);
    assert.equal(rejected.status, 403);
    assert.deepEqual(await rejected.json(), { error: 'ORIGIN_REJECTED' });
  }
  assert.deepEqual(keyRoutes, []);
  assert.equal(limiterCalls, 0);
  assert.equal(await budgetStorage.get('counter'), undefined);

  const ui = await studioFixture(t, { gateway: async (target, options) => {
    const headers = new Headers(options.headers);
    // Model only the Origin distinction under test. Node does not supply browser-generated headers.
    if (options.method === 'POST') headers.set('origin', options.referrerPolicy === 'no-referrer' ? 'null' : target.origin);
    settings.push([options.method, options.referrerPolicy, options.referrer]);
    const response = await worker.fetch(new Request(target, { method: options.method, headers, body: options.body }), env);
    received.push([headers.get('origin'), response.status]);
    return response;
  } });
  ui.enter();
  await ui.click('download');
  assert.deepEqual(received, [[origin, 200], [null, 200]]);
  assert.deepEqual(settings, [['POST', 'same-origin', ''], ['GET', 'no-referrer', undefined]]);
  assert.deepEqual(ui.downloads, ['aurora-guzheng.wav']);
  assert.equal(ui.elements.get('private-guzheng-key').value, '');
  await ui.click('stop');
  assert.ok(ui.lifecycle.includes('blob-revoked'));
  assert.equal(limiterCalls, 2);
  assert.deepEqual(keyRoutes, ['/verify', ...Array(4).fill('/revalidate-guzheng')]);

  // Revocation after a successful status must still deny subsequent audio without charging again.
  await keyStorage.put('key:' + ownerHash, { ...record, status: 'disabled' });
  const revoked = await worker.fetch(new Request(origin + '/jobs/' + studioJobId + '/audio', {
    headers: { authorization: 'Bearer ' + studioMarker },
  }), env);
  assert.equal(revoked.status, 403);
  assert.deepEqual(await revoked.json(), { error: 'GUZHENG_ACCESS_DENIED' });
  assert.equal(keyRoutes.at(-1), '/revalidate-guzheng');
  const { requests, jobs } = await keyStorage.get('usage:' + ownerHash);
  assert.deepEqual({ requests, jobs }, { requests: 1, jobs: 0 });
  const total = await budgetStorage.get('counter');
  assert.deepEqual({ requests: total.requests, jobs: total.jobs, bytes: total.bytes }, { requests: 1, jobs: 0, bytes: 0 });
  assert.equal((await storage.list()).size, 3);
});

test(studioExpiryTest, {
  skip: !process.execArgv.includes('--test-name-pattern=^' + studioExpiryTest + '$'),
}, async t => {
  await verifiedAppRoot(await import('node:fs/promises'));
  const keys = ns(KeyStore), budget = ns(AdmissionBudget), storage = new Storage();
  const buyerStore = keys.instanceFor('keys').state.storage;
  const siteStore = budget.instanceFor('daily').state.storage;
  const orderId = 'synthetic-studio-expiry';
  const ownerHash = await hashKey(studioMarker);
  const expiresAt = Date.now() + 60_000;
  const buyerRecord = { kind: 'buyer', orderId, status: 'active', expiresAt };
  await buyerStore.put('key:' + ownerHash, buyerRecord);
  await buyerStore.put('order:' + orderId, ownerHash);

  // Seed nonzero prior usage in the isolated stores so the GETs must preserve actual records.
  const day = utcDay();
  const buyer = { day, requests: 1, jobs: 1 };
  const bytes = privateStudioWav.length;
  const site = { ...buyer, bytes };
  await buyerStore.put('usage:' + ownerHash, buyer);
  await siteStore.put('counter', site);

  const digest = await sha256(privateStudioWav);
  const info = { id: studioJobId, expiresAt, status: 'artifact-ready', renderer: 'private-local',
    bytes, sha256: digest, metrics: {} };
  const original = { kind: 'guzheng-private', privateWork: { id: studioJobId, ownerHash, expiresAt },
    expiresAt, info, audioChunks: 1 };
  const binding = { id: studioJobId, ownerHash, sha256: digest };
  await storage.put('job', original);
  await storage.put('private-creator-binding', binding);
  await storage.put('a0', privateStudioWav);

  let sampleReads = 0, budgetCalls = 0, limiterCalls = 0;
  const keyRoutes = [];
  const env = {
    KEYS: { ...keys, get: id => ({ fetch(input, init) {
      keyRoutes.push(new URL(input).pathname);
      return keys.get(id).fetch(input, init);
    } }) },
    BUDGET: { ...budget, get(id) { budgetCalls++; return budget.get(id); } },
    LIMITER: { async limit() { limiterCalls++; return { success: true }; } },
    GUZHENG_PRIVATE_SAMPLES: { async get() { sampleReads++; return null; } },
  };
  const renderJob = new RenderJob({ id: studioJobId, storage }, env);
  env.JOBS = { idFromName: String, get(id) {
    assert.ok(id === studioJobId);
    return { fetch(input, init) {
      const request = new Request(input, init);
      assert.ok(request.method === 'GET' && new URL(request.url).pathname === '/audio' &&
        !request.headers.has('authorization'));
      return renderJob.fetch(request);
    } };
  } };
  const verifyBuyer = async () => {
    assert.ok(await revalidate(env.KEYS)(ownerHash));
    assert.ok(isDeepStrictEqual(await buyerStore.get('key:' + ownerHash), buyerRecord));
  };
  const get = async internalRechecks => {
    const before = keyRoutes.length;
    const response = await worker.fetch(new Request('http://127.0.0.1:8787/jobs/' + studioJobId + '/audio', {
      method: 'GET', headers: { authorization: 'Bearer ' + studioMarker },
    }), env);
    assert.equal(keyRoutes.length - before, internalRechecks);
    return response;
  };
  const assertNoAudio = async (response, status, error) => {
    assert.equal(response.status, status);
    assert.match(response.headers.get('content-type') ?? '', /^application\/json\b/);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.ok(!response.headers.has('content-disposition') && !response.headers.has('location'));
    assert.deepEqual(await response.json(), { error });
  };
  const recordCounts = async (phase, expectedGets) => {
    const buyerNow = await buyerStore.get('usage:' + ownerHash);
    const siteNow = await siteStore.get('counter');
    assert.deepEqual(buyerNow, buyer);
    assert.deepEqual(siteNow, site);
    assert.deepEqual({ sampleReads, budgetCalls, limiterCalls }, { sampleReads: 0, budgetCalls: 0, limiterCalls: expectedGets });
    t.diagnostic(JSON.stringify({ phase, buyer: buyerNow, site: siteNow, sampleReads, budgetCalls, directGets: limiterCalls }));
  };

  await verifyBuyer();
  await recordCounts('baseline', 0);
  const audio = await get(2);
  assert.equal(audio.status, 200);
  assert.equal(audio.headers.get('content-type'), 'audio/wav');
  assert.equal(audio.headers.get('content-length'), String(bytes));
  assert.equal(audio.headers.get('cache-control'), 'no-store');
  const downloaded = new Uint8Array(await audio.arrayBuffer());
  try {
    assert.equal(downloaded.byteLength, bytes);
    assert.equal(await sha256(downloaded), digest);
  } finally { downloaded.fill(0); }
  await recordCounts('creator-get-200', 1);

  // Change only the three job deadlines. The real clock and the buyer's deadline keep running normally.
  const past = Date.now() - 1_000;
  const expired = { ...original, expiresAt: past, privateWork: { ...original.privateWork, expiresAt: past },
    info: { ...info, expiresAt: past } };
  await storage.put('job', expired);
  await verifyBuyer();
  await assertNoAudio(await get(0), 403, 'GUZHENG_ACCESS_DENIED');
  await verifyBuyer();
  await recordCounts('expired-get-403', 2);

  const beforeAlarm = await storage.list();
  assert.deepEqual([...beforeAlarm.keys()], ['a0', 'job', 'private-creator-binding']);
  assert.ok(isDeepStrictEqual(beforeAlarm.get('job'), expired));
  assert.ok(isDeepStrictEqual(beforeAlarm.get('private-creator-binding'), binding));
  const chunk = beforeAlarm.get('a0');
  assert.ok(chunk instanceof Uint8Array && chunk.byteLength === bytes && await sha256(chunk) === digest);
  assert.equal(await storage.getAlarm(), null);
  t.diagnostic(JSON.stringify({ phase: 'before-manual-alarm', keys: 3, currentJob: true,
    originalCreatorBinding: true, oneVerifiedAudioChunk: true, matchingExpiredDeadlines: true }));

  await renderJob.alarm();
  assert.equal((await storage.list()).size, 0);
  await recordCounts('manual-alarm-empty', 2);
  await assertNoAudio(await get(0), 404, 'JOB_EXPIRED_OR_MISSING');
  await verifyBuyer();
  assert.equal((await storage.list()).size, 0);
  assert.deepEqual(keyRoutes, Array(6).fill('/revalidate-guzheng'));
  await recordCounts('post-alarm-get-404', 3);
  t.diagnostic(JSON.stringify({ manualAlarmCalls: 1, remainingKeys: 0, buyerStillValid: true,
    mcpRequests: 0, scheduledAlarmObserved: false, verifiedAudioBytes: bytes }));
});

test('private Studio rejects wrong or expired work, redirected or denied delivery, and invalid WAVs', async t => {
  const cases = [
    ['wrong work', { status: ({ request, reply }) => reply(request, { id: 'other' }) }, 1],
    ['public work', { status: ({ request, reply }) => reply(request, { renderer: 'user-browser' }) }, 1],
    ['expired status', { status: ({ request, reply }) => reply(request, { expiresAt: Date.now() - 1 }) }, 1],
    ['wrong RPC response', { status: ({ request, reply }) => reply({ id: request.id + 1 }) }, 1],
    ['status revoked', { status: () => new Response(null, { status: 403 }) }, 1],
    ['status redirect', { status: () => Response.redirect('http://localhost:8787/mcp', 307) }, 1],
    ['audio after rotation', { audio: () => new Response(null, { status: 403 }) }, 2],
    ['audio redirect', { audio: () => Response.redirect('http://localhost:8787/no-data', 307) }, 2],
    ['response URL mismatch', { audio: ({ artifact, bytes }) => {
      const response = artifact(bytes);
      Object.defineProperty(response, 'url', { value: 'http://127.0.0.1:8787/jobs/other/audio' });
      return response;
    } }, 2],
    ['audio cacheable', { audio: ({ artifact, bytes }) => artifact(bytes, { 'cache-control': 'public' }) }, 2],
    ['wrong audio media type', { audio: ({ artifact, bytes }) => artifact(bytes, { 'content-type': 'application/json' }) }, 2],
    ['wrong byte count', { audio: ({ artifact, bytes }) => artifact(bytes.subarray(0, -1), { 'content-length': String(bytes.length) }) }, 2],
    ['wrong digest', { status: ({ request, reply }) => reply(request, { sha256: '0'.repeat(64) }) }, 2],
    ['wrong WAV with matching digest', { status: async ({ request, reply, info }) => reply(request, {
      sha256: await sha256(new Uint8Array(info.bytes)),
    }), audio: ({ artifact, bytes }) => artifact(new Uint8Array(bytes.length)) }, 2],
  ];
  for (const [name, mocks, count] of cases) await t.test(name, async t => {
    const ui = await studioFixture(t, mocks);
    ui.enter();
    await ui.click('download');
    assert.equal(ui.calls.length, count);
    assert.equal(ui.elements.get('private-guzheng-key').value, '');
    assert.deepEqual(ui.downloads, []);
    assert.deepEqual(ui.lifecycle, []);
  });
});

test('private Studio discards stale retrievals on replacement and decoded audio on pagehide', { timeout: 3000 }, async t => {
  const arrival = studioDeferred(), staleAudio = studioDeferred(), decoding = studioDeferred(), lateBuffer = studioDeferred();
  let first = true;
  const ui = await studioFixture(t, { audio: ({ artifact, bytes, signal }) => {
    if (!first) return artifact(bytes);
    first = false;
    arrival.resolve(signal);
    return staleAudio.promise.then(() => artifact(bytes));
  }, decode: () => { decoding.resolve(); return lateBuffer.promise; } });
  ui.enter();
  const firstAction = ui.click('download');
  const firstSignal = await arrival.promise;
  ui.enter();
  const secondAction = ui.click('play');
  await decoding.promise;
  assert.equal(firstSignal.aborted, true);
  await ui.window.emit('pagehide');
  staleAudio.resolve();
  lateBuffer.resolve({});
  await Promise.all([firstAction, secondAction]);
  assert.deepEqual(ui.lifecycle, ['decode', 'context-closed']);
  assert.deepEqual(ui.downloads, []);
  assert.equal(ui.elements.get('private-guzheng-key').value, '');
});

test('private Studio stays off non-loopback while the original public project uses its public route', async t => {
  const ui = await studioFixture(t, { href: 'https://example.test/studio.html?job=' + studioJobId });
  assert.equal(ui.elements.has('private-guzheng-key'), false);
  assert.deepEqual(ui.calls, [['GET', '/jobs/' + studioJobId]]);
  assert.ok(ui.elements.get('cloud-job').textContent.includes('檔案公開'));
});

const exportPreview = process.env.AURORA_TEST_GUZHENG_EXPORT === '1';

function rainPreviewScore() {
  const score = createProject({ instrument: GUZHENG_21, seed: 9321, title: '雨過江南',
    axes: { rhythm: { bpm: 75, bars: 7 } } });
  const fromScore = value => ({ value, source: 'score', protected: true });
  const pressure = cents => ({ bend: fromScore({ points: [
    { offsetBeats: 0, cents: 0 },
    { offsetBeats: 0.25, cents },
    { offsetBeats: 0.7, cents: 0 },
  ] }) });
  const vibrato = { vibrato: fromScore({ offsetBeats: 0.36, depthCents: 16, rateHz: 4.7 }) };
  const passages = [
    [0.5, 38, 0.65, 1.4], [3.25, 62, 0.65, 1.3], [6, 86, 0.65, 1.2],
    [8.5, 69, 0.30, 1.2, { pluck: fromScore('soft') }],
    [11.25, 69, 0.87, 1.2, { pluck: fromScore('strong') }],
    // A spaced opening, a descending answer, a brief cluster and a long final release.
    [15, 50, 0.54, 1], [15.38, 57, 0.43, 0.7], [16.02, 62, 0.59, 1, vibrato],
    [16.8, 64, 0.49, 0.9, pressure(65)], [17.42, 69, 0.60, 0.65], [17.88, 66, 0.48, 0.9],
    [19.15, 52, 0.47, 0.9], [19.57, 59, 0.39, 0.65], [20.02, 66, 0.45, 0.44],
    [20.27, 69, 0.52, 0.36], [20.48, 74, 0.60, 0.34], [20.66, 76, 0.67, 0.31],
    [20.86, 78, 0.70, 0.52], [21.15, 76, 0.58, 0.38], [21.37, 74, 0.56, 0.50],
    [21.8, 69, 0.49, 0.7], [22.6, 66, 0.46, 0.85, pressure(41)], [23.27, 64, 0.37, 0.80],
    [24.18, 62, 0.52, 1, vibrato], [24.7, 57, 0.43, 1], [25.5, 50, 0.50, 1.3],
  ];
  score.tracks[0].events = passages.map(([beat, note, vel, dur, guzheng], index) => ({
    type: 'on', id: 'courtyard-' + index, beat, note, vel, dur, ...(guzheng ? { guzheng } : {}),
  }));
  return score;
}

test('read-only key revalidation requires a current complete record and preserves normal counters', async () => {
  const keys = ns(KeyStore);
  const key = await issue(keys, 'buyer'), hash = await hashKey(key);
  const storage = keys.instanceFor('keys').state.storage;
  assert.ok((await keyRoute(keys, '/verify', { hash })).ok);
  assert.ok((await keyRoute(keys, '/reserve-job', { hash })).ok);
  const all = await storage.list(), alarm = await storage.getAlarm();
  for (let i = 0; i < 4; i++) assert.equal(await revalidate(keys)(hash), true);
  assert.deepEqual(await storage.list(), all);
  assert.equal(await storage.getAlarm(), alarm);
  assert.deepEqual({ ...(await storage.get('usage:' + hash)), day: '' }, { day: '', requests: 1, jobs: 1 });
  assert.equal(await revalidate(keys)(await hashKey('invalid-test-value')), false);

  const entry = await storage.get('key:' + hash);
  for (const invalid of [{ ...entry, orderId: '' }, { ...entry, expiresAt: Date.now() - 1 },
    { ...entry, expiresAt: null }, { ...entry, status: 'revoked' }]) {
    await storage.put('key:' + hash, invalid);
    assert.equal(await revalidate(keys)(hash), false);
  }
  await storage.put('key:' + hash, entry);
  await storage.delete('order:buyer');
  assert.equal(await revalidate(keys)(hash), false);
  await storage.put('order:buyer', hash);
  const rotated = await (await keyRoute(keys, '/rotate', { orderId: 'buyer' })).json();
  const next = await hashKey(rotated.key);
  assert.equal(await revalidate(keys)(hash), false);
  assert.equal(await revalidate(keys)(next), true);
  await keyRoute(keys, '/status', { orderId: 'buyer', status: 'disabled' });
  assert.equal(await revalidate(keys)(next), false);
});

test('work scope, owner, missing data, expiry and verifier errors fail before any sample read', async () => {
  const id = crypto.randomUUID(), ownerHash = await hashKey('work-owner');
  const metadata = { id, ownerHash, expiresAt: Date.now() + 30_000 };
  const work = bind(project(), metadata);
  assert.deepEqual(work.ids, ['62-v1-rr1']);
  let reads = 0;
  const access = (work, revalidate = async () => true) => privateGuzhengAccess(work, {
    revalidate, read: async () => { reads++; throw new Error('private storage detail'); },
  });
  for (const [attemptId, hash, sample] of [[crypto.randomUUID(), ownerHash, '62-v1-rr1'],
    [id, await hashKey('other-owner'), '62-v1-rr1'], [id, null, '62-v1-rr1'], [id, ownerHash, '74-v1-rr1']]) {
    await assert.rejects(access(work).attack(attemptId, hash, sample), denied);
  }
  for (const expiresAt of [undefined, NaN, Date.now() - 1]) {
    await assert.rejects(access({ ...work, expiresAt }).load(id, ownerHash), denied);
  }
  await assert.rejects(access(work, async () => { throw new Error('private verifier detail'); }).load(id, ownerHash), denied);
  await assert.rejects(access(work, async () => 'true').load(id, ownerHash), denied);
  assert.equal(reads, 0);
  await assert.rejects(access(work).load(id, ownerHash), {
    ...denied, message: 'Private guzheng rendering requires current authorization for this work',
  });
  assert.equal(reads, 1);
});

test('technique sample scope admits only the attacks used by audible strokes for the current work', async () => {
  const score = project();
  score.globals['global.bpm'] = 120;
  score.lengthBeats = 5;
  const field = value => ({ value, source: 'score', protected: true });
  const note = (id, beat, pitch, vel, guzheng) => ({ type: 'on', id, beat, note: pitch, dur: 1, vel, guzheng });
  const track = score.tracks[0];
  track.events = [
    note('sweep', 0, 57, 0.6, { string: field(13), glissando: field({ direction: 'ascending', toString: 11 }) }),
    note('shake', 1, 69, 0.86, { tremolo: field({ rateHz: 8 }) }),
    note('overtone', 2, 74, 0.68, { string: field(11), harmonic: field({ partial: 2 }) }),
    note('damp-only', 3, 86, 0.68, { pluck: field('none'), damp: field({ offsetBeats: 0.1, hand: 'right' }) }),
    note('silent', 4, 86, 0.68, { pluck: field('none'), tremolo: field({ rateHz: 8 }) }),
  ];
  score.tracks.push({ ...track, mute: true, events: [note('muted', 0, 86, 0.8, {})] });
  const keys = ns(KeyStore), storage = keys.instanceFor('keys').state.storage;
  const id = crypto.randomUUID(), ownerHash = await hashKey(await issue(keys, 'technique-owner'));
  const other = await hashKey(await issue(keys, 'technique-other'));
  const expiresAt = Date.now() + 30_000;
  const work = bind(score, { id, ownerHash, expiresAt });
  assert.deepEqual(work.ids.slice(0, 3).map(sample => sample.split('-')[0]), ['57', '60', '62']);
  assert.equal(work.ids[3], '67-v2-rr1');
  assert.ok(work.ids.slice(4).length && work.ids.slice(4).every(sample => /^67-v1-rr[12]$/.test(sample)));
  assert.equal(new Set(work.ids).size, work.ids.length);
  assert.ok(!work.ids.includes('74-v1-rr1'));

  assert.ok((await keyRoute(keys, '/verify', { hash: ownerHash })).ok);
  assert.ok((await keyRoute(keys, '/reserve-job', { hash: ownerHash })).ok);
  const counts = async () => [...(await storage.list({ prefix: 'usage:' })).values()]
    .map(({ requests, jobs }) => [requests, jobs]);
  const before = await counts();
  assert.deepEqual(before, [[1, 1]]);
  const reads = [];
  const read = async (name, length) => { reads.push(name); return new Uint8Array(length); };
  const access = privateGuzhengAccess(work, { revalidate: revalidate(keys), read });
  const selected = work.ids[0];
  for (const [job, hash, sample] of [[id, ownerHash, '74-v1-rr1'], [id, other, selected],
    [crypto.randomUUID(), ownerHash, selected], [id, null, selected]]) {
    await assert.rejects(access.attack(job, hash, sample), denied);
  }
  for (const invalid of [{ ...work, expiresAt: Date.now() - 1 }, { ...work, expiresAt: undefined }]) {
    await assert.rejects(privateGuzhengAccess(invalid, { revalidate: revalidate(keys), read }).load(id, ownerHash), denied);
  }
  assert.deepEqual(reads, []);
  // Authorized selection reaches storage, but the pinned checksum must reject synthetic bytes.
  assert.equal(await access.check(id, ownerHash), undefined);
  await assert.rejects(access.attack(id, ownerHash, selected), denied);
  assert.deepEqual(reads, [selected + '.s16le']);
  assert.deepEqual(await counts(), before);
  const next = await hashKey((await (await keyRoute(keys, '/rotate', { orderId: 'technique-owner' })).json()).key);
  const afterRotation = await counts();
  assert.deepEqual(afterRotation, []);
  for (const hash of [ownerHash, next]) await assert.rejects(access.load(id, hash), denied);
  assert.deepEqual(await counts(), afterRotation);
  const rebound = privateGuzhengAccess(bind(score, { id, ownerHash: next, expiresAt }), {
    revalidate: revalidate(keys), read,
  });
  await keyRoute(keys, '/status', { orderId: 'technique-owner', status: 'disabled' });
  const afterDisable = await counts();
  await assert.rejects(rebound.load(id, next), denied);
  assert.deepEqual(reads, [selected + '.s16le']);
  assert.deepEqual(await counts(), afterDisable);
});

test('private binding scopes only sounding frames and accepts a long tremolo within budget', () => {
  const score = project();
  score.globals['global.bpm'] = 60;
  const event = { type: 'on', id: 'shake', note: 69, beat: 0, dur: 0.1250005, vel: 0.86,
    guzheng: { tremolo: { value: { rateHz: 8 }, source: 'score', protected: true } } };
  score.tracks[0].events = [event];
  const metadata = { id: crypto.randomUUID(), ownerHash: null, expiresAt: Date.now() + 30_000 };
  score.lengthBeats = 0.125;
  assert.throws(() => bind(score, metadata, { sampleRate: 48000, tailSeconds: 0 }), { code: 'INVALID_ARGUMENT' });
  score.lengthBeats = 0.125001;
  assert.deepEqual(bindGuzhengWork(score, { sampleRate: 48000, frames: 6000 }, metadata).ids, ['67-v2-rr1']);
  for (const [length, expected] of [[0.125001, 1], [0.125021, 2]]) {
    score.lengthBeats = length;
    const work = bind(score, metadata, { sampleRate: 48000, tailSeconds: 0 });
    assert.equal(work.ids.length, expected);
    assert.equal(work.ids[0], '67-v2-rr1');
    if (expected === 2) assert.match(work.ids[1], /^67-v1-rr[12]$/);
  }
  score.lengthBeats = event.dur = 50;
  event.guzheng.tremolo.value.rateHz = 24;
  assert.ok(bind(score, metadata, { sampleRate: 48000, tailSeconds: 2 }).ids.length > 1);
  score.lengthBeats = event.dur = 60;
  assert.throws(() => bind(score, metadata, { sampleRate: 48000, tailSeconds: 2 }), { code: 'GUZHENG_RENDER_LIMIT' });
  assert.ok(bind(score, metadata, { sampleRate: 16000, tailSeconds: 2 }).ids.length > 1);
});

test('both private hosts reject an over-budget later track before any sample access', async () => {
  const score = project();
  score.globals['global.bpm'] = 60;
  score.lengthBeats = 60;
  const track = score.tracks[0];
  score.tracks.push({ ...track, events: [{ type: 'on', id: 'over-budget', beat: 0, dur: 60, note: 69, vel: 0.86,
    guzheng: { tremolo: { value: { rateHz: 24 }, source: 'score', protected: true } } }] });
  const output = { sampleRate: 48000, tailSeconds: 2 };
  const keys = ns(KeyStore), budget = ns(AdmissionBudget), reads = [];
  const credential = await issue(keys, 'preflight-owner');
  const ownerHash = await hashKey(credential);
  let rechecks = 0;
  const adapter = nodeAdapter({ guzheng: {
    ownerHash, directory: fileURLToPath(new URL('./unavailable-synthetic-bank', import.meta.url)),
    revalidate: async hash => { rechecks++; return revalidate(keys)(hash); },
  } });
  try {
    await assert.rejects(adapter.render(score, output), { code: 'GUZHENG_RENDER_LIMIT' });
    await assert.rejects(adapter.render({ ...score, tracks: score.tracks.slice(1) }, output), { code: 'GUZHENG_RENDER_LIMIT' });
    assert.equal(rechecks, 0);
  } finally {
    await adapter.close();
  }

  const jobStorage = new Storage();
  const env = { KEYS: keys, BUDGET: budget, LIMITER: { limit: async () => ({ success: true }) },
    GUZHENG_PRIVATE_SAMPLES: { async get(name) { reads.push(name); return null; } } };
  env.JOBS = { idFromName: String, get(id) {
    const job = new RenderJob({ id, storage: jobStorage }, env);
    return { fetch: (input, init) => job.fetch(new Request(input, init)) };
  } };
  const request = new Request('http://localhost/mcp', { method: 'POST', headers: {
    authorization: 'Bearer ' + credential, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
  }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
    name: 'render_audio', arguments: { project: score, options: output },
  } }) });
  const response = await worker.fetch(request, env);
  const text = await response.text();
  const event = text.split('\n').find(line => line.startsWith('data:'));
  const rpc = JSON.parse(event ? event.slice(5) : text);
  assert.equal(rpc.result?.isError, true);
  assert.deepEqual(reads, []);
  assert.equal((await jobStorage.list()).size, 0);
  const { requests, jobs } = await keys.instanceFor('keys').state.storage.get('usage:' + ownerHash);
  assert.deepEqual({ requests, jobs }, { requests: 1, jobs: 1 });
  const total = await budget.instanceFor('daily').state.storage.get('counter');
  assert.deepEqual({ requests: total.requests, jobs: total.jobs, bytes: total.bytes },
    { requests: 1, jobs: 1, bytes: renderPlan(score, output).bytes });
});

test('local render path scopes the real attack and rechecks a key disabled during delivery', {
  skip: !bankDirectory && 'requires the isolated CC0 PCM test bank',
}, async () => {
  const keys = ns(KeyStore), hash = await hashKey(await issue(keys, 'owner'));
  const id = crypto.randomUUID(), ownerHash = hash, expiresAt = Date.now() + 60_000;
  const work = bind(project(), { id, ownerHash, expiresAt });
  const raw = await readFile(path.join(bankDirectory, '62-v1-rr1.s16le'));
  let reads = 0;
  const make = read => privateGuzhengAccess(work, { revalidate: revalidate(keys), read });
  const bank = await make(async (name, size) => {
    assert.equal(name, '62-v1-rr1.s16le');
    assert.equal(size, raw.length);
    reads++;
    return raw;
  }).load(id, hash);
  assert.equal(reads, 1);
  assert.equal(bank.get('62-v1-rr1').length, 16800);
  const corrupted = Buffer.from(raw);
  corrupted[0] ^= 1;
  await assert.rejects(make(async () => corrupted).load(id, hash), denied);
  await assert.rejects(make(async () => {
    await keyRoute(keys, '/status', { orderId: 'owner', status: 'disabled' });
    return raw;
  }).load(id, hash), denied);
  assert.equal(await keys.instanceFor('keys').state.storage.get('usage:' + hash), undefined);
});

test('export the authorized Node preview and reject a repeated delivery after refund', {
  skip: !exportPreview && 'requires explicit export from the isolated verification copy',
}, async () => {
  assert.ok(bankDirectory, 'the isolated sample bank must be configured');
  assert.equal(path.basename(fileURLToPath(new URL('../../', import.meta.url))), 'verify');
  const keys = ns(KeyStore);
  const storage = keys.instanceFor('keys').state.storage;
  const orderId = 'local-preview-order';
  let adapter, audio, evidence;
  try {
    const ownerHash = await hashKey(await issue(keys, orderId));
    const usage = () => storage.get('usage:' + ownerHash);
    assert.equal(await usage(), undefined);
    assert.ok((await keyRoute(keys, '/verify', { hash: ownerHash })).ok);
    assert.ok((await keyRoute(keys, '/reserve-job', { hash: ownerHash })).ok);
    const charged = await usage();
    assert.equal(charged.requests, 1);
    assert.equal(charged.jobs, 1);

    const verifyCurrent = revalidate(keys);
    let checks = 0;
    adapter = nodeAdapter({
      guzheng: { directory: bankDirectory, ownerHash, revalidate: async hash => {
        checks++;
        return verifyCurrent(hash);
      } },
    });
    const score = rainPreviewScore();
    const sampleRate = 48000, bitDepth = 24, tailSeconds = 3.4;
    const result = await adapter.renderGuzheng(score, { sampleRate, bitDepth, tailSeconds, normalize: false });
    assert.equal(result.status, 'artifact-ready');
    assert.ok(!Object.keys(result).some(name => /url|uri|path/i.test(name)));
    await assert.rejects(adapter.readArtifact(result.id, 'wav'), denied);
    audio = await adapter.readGuzhengPreview(result.id);
    assert.equal(audio.subarray(0, 4).toString(), 'RIFF');
    assert.equal(audio.readUInt16LE(20), 1);
    assert.equal(audio.readUInt16LE(22), 2);
    assert.equal(audio.readUInt32LE(24), sampleRate);
    assert.equal(audio.readUInt16LE(34), bitDepth);
    assert.equal(audio.length, result.bytes);
    assert.equal(audio.readUInt32LE(40), result.metrics.frames * 6);
    assert.equal(await sha256(audio), result.hash);
    assert.deepEqual(await usage(), charged);

    const bpm = score.globals['global.bpm'];
    const timeline = score.tracks[0].events.map(({ id, note, beat, vel, guzheng }) => ({
      seconds: Number((beat * 60 / bpm).toFixed(3)), midi: note, velocity: vel,
      sample: pickGuzhengAttack({ id, note, vel, fields: guzheng ?? {} }, score.seed).id,
    }));
    const scopedSamples = new Set(timeline.map(note => note.sample)).size;
    assert.equal(checks, 2 * scopedSamples + 3);
    await keyRoute(keys, '/refund', { orderId });
    await assert.rejects(adapter.readGuzhengPreview(result.id), denied);
    assert.deepEqual(await usage(), charged);

    evidence = {
      title: score.title, bpm, sampleRate, bitDepth, tailSeconds,
      frames: result.metrics.frames, bytes: result.bytes, sha256: result.hash,
      metrics: { peakDbFS: result.metrics.peakDbFS, rmsDbFS: result.metrics.rmsDbFS, warnings: result.metrics.warnings },
      authorization: { requests: charged.requests, jobs: charged.jobs, checks, refundDeniesDelivery: true },
      timeline,
    };
  } finally {
    try { await adapter?.close(); } finally { await storage.deleteAll(); }
  }
  const destination = new URL('../../../', import.meta.url);
  await writeFile(new URL('jiangnan-rain-guzheng.wav', destination), audio, { flag: 'wx' });
  await writeFile(new URL('preview-evidence.json', destination), JSON.stringify(evidence, null, 2) + '\n', { flag: 'wx' });
});

test('private cloud job rejects anonymous, cross-work, cross-owner and revoked delivery without extra quota', {
  skip: !bankDirectory && 'requires the isolated CC0 PCM test bank',
}, async () => {
  const keys = ns(KeyStore), budget = ns(AdmissionBudget), jobs = new Map(), reads = [];
  const env = {
    KEYS: keys, BUDGET: budget, LIMITER: { limit: async () => ({ success: true }) },
    ASSETS: { fetch: async () => new Response(null, { status: 404 }) },
    GUZHENG_PRIVATE_SAMPLES: {
      async get(name) {
        reads.push(name);
        const bytes = await readFile(path.join(bankDirectory, name));
        return { size: bytes.length, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
      },
    },
  };
  env.JOBS = {
    idFromName: String,
    get(id) {
      if (!jobs.has(id)) {
        const storage = new Storage();
        jobs.set(id, { storage, job: new RenderJob({ id, storage }, env) });
      }
      return { fetch: (input, init) => jobs.get(id).job.fetch(new Request(input, init)) };
    },
  };
  const key = await issue(keys, 'creator'), other = await issue(keys, 'other');
  const hash = await hashKey(key), usageStore = keys.instanceFor('keys').state.storage;
  const route = (pathname, credentials, origin = 'http://localhost', extra = {}) => worker.fetch(new Request(origin + pathname, {
    ...extra, headers: { ...(credentials ? { authorization: 'Bearer ' + credentials } : {}), ...extra.headers },
  }), env);
  const rendered = await route('/mcp', key, 'http://localhost', {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      name: 'render_audio', arguments: { project: project(), options: { sampleRate: 16000, tailSeconds: 0.5, normalize: false } },
    } }),
  });
  assert.equal(rendered.status, 200);
  const text = await rendered.text();
  const event = text.split('\n').find(line => line.startsWith('data:'));
  const rpc = JSON.parse(event ? event.slice(5) : text);
  assert.notEqual(rpc.result?.isError, true, JSON.stringify(rpc.result?.content));
  const envelope = rpc.result.structuredContent ?? JSON.parse(rpc.result.content[0].text);
  const result = envelope.data;
  assert.equal(result.status, 'artifact-ready');
  assert.ok(!Object.keys(result).some(name => /url/i.test(name)));
  assert.deepEqual(reads, ['62-v1-rr1.s16le']);
  const usage = await usageStore.get('usage:' + hash);
  const total = await budget.instanceFor('daily').state.storage.get('counter');
  assert.equal(usage.requests, 1);
  assert.equal(usage.jobs, 1);
  assert.equal(total.requests, 1);
  assert.equal(total.jobs, 1);
  assert.equal(total.bytes, result.bytes);
  const link = '/jobs/' + result.id + '/audio';
  const { storage: state, job } = jobs.get(result.id);
  const statusOf = owner => job.fetch(new Request('https://job/status', {
    headers: { 'x-aurora-private-owner': owner },
  }));
  const assertDenied = async request => {
    const response = await request;
    assert.ok([403, 404].includes(response.status));
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.ok(!response.headers.get('content-type').includes('audio'));
    assert.ok((await response.text()).length < 120);
  };
  const assertPrivateDenied = async (request, label) => {
    const response = await request;
    assert.equal(response.status, 403, label);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.match(response.headers.get('content-type'), /^application\/json/);
    assert.deepEqual(await response.json(), { error: 'GUZHENG_ACCESS_DENIED' });
  };
  await assertDenied(route(link));
  await assertDenied(route(link, other));
  await assertDenied(route(link, key, 'https://non-loopback.example'));
  await assertDenied(route(link, null, 'http://localhost', { headers: { 'x-aurora-private-owner': hash } }));
  await assertDenied(route('/jobs/' + crypto.randomUUID() + '/audio', key));
  await assertDenied(route('/jobs/' + result.id + '/project', key));
  await assertDenied(route(link, key, 'http://localhost', { method: 'PUT', body: 'test' }));
  const audio = await route(link, key);
  assert.equal(audio.status, 200);
  assert.equal(audio.headers.get('cache-control'), 'no-store');
  const bytes = Buffer.from(await audio.arrayBuffer());
  assert.equal(bytes.subarray(0, 4).toString(), 'RIFF');
  assert.equal(bytes.length, result.bytes);
  assert.equal(await sha256(bytes), result.sha256);
  const status = await statusOf(hash);
  assert.equal(status.status, 200);
  assert.equal(status.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await status.json(), result);

  const stored = await state.get('job');
  assert.ok(stored.audioChunks > 1);
  const expired = Date.now() - 1, mismatched = stored.expiresAt - 1;
  const wrongWork = crypto.randomUUID(), wrongOwner = await hashKey(other);

  assert.equal(await revalidate(keys)(hash), true);
  assert.equal(await revalidate(keys)(wrongOwner), true);
  const otherUsage = await usageStore.get('usage:' + wrongOwner);
  try {
    await state.put('job', { ...stored, privateWork: { ...stored.privateWork, ownerHash: wrongOwner } });
    const responses = await Promise.all([
      statusOf(hash), route(link, key), statusOf(wrongOwner), route(link, other),
    ]);
    assert.deepEqual(responses.map(response => response.status), [403, 403, 403, 403],
      'inconsistent creator: original status/audio, then other holder status/audio');
    for (const response of responses) await assertPrivateDenied(response, 'inconsistent creator');
    assert.deepEqual(await usageStore.get('usage:' + hash), usage);
    assert.deepEqual(await usageStore.get('usage:' + wrongOwner), otherUsage);
    assert.deepEqual(await budget.instanceFor('daily').state.storage.get('counter'), total);
  } finally {
    await state.put('job', stored);
  }
  const restoredStatus = await statusOf(hash);
  assert.equal(restoredStatus.status, 200);
  assert.deepEqual(await restoredStatus.json(), result);
  const restoredAudio = await route(link, key);
  assert.equal(restoredAudio.status, 200);
  assert.equal(await sha256(await restoredAudio.arrayBuffer()), result.sha256);
  await assertPrivateDenied(statusOf(wrongOwner), 'other holder after restoration: status');
  await assertPrivateDenied(route(link, other), 'other holder after restoration: audio');

  const invalidRecords = [
    ['expired outer deadline', { expiresAt: expired }],
    ['expired binding deadline', { privateWork: { ...stored.privateWork, expiresAt: expired } }],
    ['expired status deadline', { info: { ...stored.info, expiresAt: expired } }],
    ['three matching but expired deadlines', { expiresAt: expired,
      privateWork: { ...stored.privateWork, expiresAt: expired }, info: { ...stored.info, expiresAt: expired } }],
    ['missing outer deadline', { expiresAt: undefined }],
    ['non-numeric deadline', { expiresAt: String(stored.expiresAt) }],
    ['unequal outer deadline', { expiresAt: mismatched }],
    ['unequal binding deadline', { privateWork: { ...stored.privateWork, expiresAt: mismatched } }],
    ['unequal status deadline', { info: { ...stored.info, expiresAt: mismatched } }],
    ['missing private marker', { kind: undefined }],
    ['missing binding', { privateWork: undefined }],
    ['missing status metadata', { info: undefined }],
    ['missing binding and status metadata', { info: undefined, privateWork: undefined }],
    ['wrong binding work', { privateWork: { ...stored.privateWork, id: wrongWork } }],
    ['wrong status work', { info: { ...stored.info, id: wrongWork } }],
    ['wrong binding creator', { privateWork: { ...stored.privateWork, ownerHash: wrongOwner } }],
    ['missing binding creator', { privateWork: { ...stored.privateWork, ownerHash: undefined } }],
    ['unfinished status', { info: { ...stored.info, status: 'queued' } }],
    ['wrong renderer', { info: { ...stored.info, renderer: 'user-browser' } }],
    ['missing chunk count', { audioChunks: undefined }],
    ['wrong chunk count', { audioChunks: stored.audioChunks + 1 }],
    ['invalid byte length', { info: { ...stored.info, bytes: 0 } }],
    ['wrong byte length', { info: { ...stored.info, bytes: stored.info.bytes - 1 } }],
    ['missing digest', { info: { ...stored.info, sha256: undefined } }],
    ['mismatched digest', { info: { ...stored.info, sha256: 'd'.repeat(64) } }],
  ];
  const denyBoth = async label => {
    await assertPrivateDenied(statusOf(hash), label + ': status');
    await assertPrivateDenied(route(link, key), label + ': audio');
  };
  const bindingRecord = 'private-creator-binding';
  const original = await state.get(bindingRecord);
  await state.delete(bindingRecord);
  await denyBoth('missing original creator binding');
  for (const [label, change] of [
    ['missing original creator', { ownerHash: undefined }],
    ['different original creator', { ownerHash: wrongOwner }],
    ['missing original work ID', { id: undefined }],
    ['different original work ID', { id: wrongWork }],
    ['missing original digest', { sha256: undefined }],
    ['different original digest', { sha256: 'd'.repeat(64) }],
  ]) {
    const invalid = { ...original, ...change };
    for (const field of Object.keys(change)) if (change[field] === undefined) delete invalid[field];
    await state.put(bindingRecord, invalid);
    await denyBoth(label);
  }
  await state.put(bindingRecord, original);

  for (const [label, change] of invalidRecords) {
    const invalid = { ...stored, ...change };
    for (const field of Object.keys(change)) if (change[field] === undefined) delete invalid[field];
    await state.put('job', invalid);
    await denyBoth(label);
  }
  await state.put('job', stored);

  const originalChunk = await state.get('a0');
  await state.delete('a0');
  await denyBoth('missing stored chunk');
  await state.put('a0', originalChunk.subarray(1));
  await denyBoth('wrong stored chunk length');
  const changedBytes = Uint8Array.from(originalChunk);
  changedBytes[100] ^= 1;
  await state.put('a0', changedBytes);
  await denyBoth('same-length bytes with a different digest');
  await state.put('a0', originalChunk);
  await state.put('a' + stored.audioChunks, new Uint8Array(1));
  await denyBoth('extra stored chunk');
  await state.delete('a' + stored.audioChunks);
  assert.equal((await statusOf(hash)).status, 200);
  assert.equal(await sha256(await (await route(link, key)).arrayBuffer()), result.sha256);

  // Revoke after reading the body chunks but before the final authorization check.
  const readChunks = state.list.bind(state);
  state.list = async options => {
    const chunks = await readChunks(options);
    const refunded = await keyRoute(keys, '/refund', { orderId: 'creator' });
    assert.equal(refunded.ok, true);
    return chunks;
  };
  try {
    await assertPrivateDenied(route(link, key), 'refund during delivery');
  } finally {
    state.list = readChunks;
  }
  assert.equal(await revalidate(keys)(hash), false);
  await denyBoth('refunded creator');
  assert.deepEqual(await usageStore.get('usage:' + hash), usage);
  assert.deepEqual(await budget.instanceFor('daily').state.storage.get('counter'), total);

  const rotated = await keyRoute(keys, '/rotate', { orderId: 'creator' });
  assert.equal(rotated.ok, true);
  const replacement = (await rotated.json()).key, replacementHash = await hashKey(replacement);
  assert.equal(await revalidate(keys)(hash), false);
  assert.equal(await revalidate(keys)(replacementHash), true);
  const afterRotation = await usageStore.list({ prefix: 'usage:' });
  await denyBoth('replaced creator');
  await assertPrivateDenied(statusOf(replacementHash), 'fresh key on original status');
  await assertPrivateDenied(route(link, replacement), 'fresh key on original audio');
  assert.deepEqual(await usageStore.list({ prefix: 'usage:' }), afterRotation);
  assert.deepEqual(await budget.instanceFor('daily').state.storage.get('counter'), total);
  assert.equal(await usageStore.get('usage:' + wrongOwner), undefined);
  assert.equal(await usageStore.get('usage:' + replacementHash), undefined);
  assert.deepEqual(reads, ['62-v1-rr1.s16le']);
});
