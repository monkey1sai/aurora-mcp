import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Client, StreamableHTTPClientTransport, InMemoryTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { createServer } from '../server.mjs';
import { startHttp } from '../http.mjs';
import { ROOT, nodeAdapter } from '../node-adapter.mjs';
import * as P from '../../src/creation/project.js';

const data = r => {
  assert.notEqual(r.isError, true, JSON.stringify(r).slice(0, 600));
  return r.structuredContent?.data || JSON.parse(r.content[0].text).data;
};

test('createServer + nodeAdapter supports full pop timbre design, layering, acoustic inspection, polish and render loop', async () => {
  const adapter = nodeAdapter({ timeoutMs: 60000 });
  const server = createServer(adapter);
  const client = new Client({ name: 'aurora-timbre-inmem', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const listed = await client.listTools();
    assert.equal(listed.tools.length, 43);
    for (const name of ['design_timbre', 'layer_timbre', 'polish_timbre', 'inspect_timbre']) {
      assert.ok(listed.tools.some(t => t.name === name), `missing tool ${name}`);
    }

    const cap = data(await client.callTool({ name: 'get_capabilities', arguments: {} }));
    assert.equal(cap.render, 'node-worker');
    assert.equal(cap.timbreInspection, 'acoustic');

    const catalog = data(await client.callTool({ name: 'get_catalog', arguments: {} }));
    assert.equal(catalog.timbreArchetypes.length, 28);
    assert.equal(catalog.timbreStyles.length, 13);
    assert.equal(catalog.timbreLayers.length, 8);
    assert.equal(catalog.polishTargets.length, 5);

    const schemaRes = data(await client.callTool({ name: 'get_parameter_schema', arguments: {} }));
    assert.equal(schemaRes.parameters.length, 237);
    const allIds = schemaRes.parameters.map(p => p.id);
    assert.ok(allIds.includes('eq.air'));
    assert.ok(allIds.includes('eq.bassmono'));

    const helpAll = data(await client.callTool({ name: 'get_parameter_help', arguments: { ids: allIds } }));
    assert.equal(helpAll.parameters.length, 237);

    // Full loop: design_timbre -> layer_timbre -> inspect_timbre -> polish_timbre -> render_audio
    const designed = data(await client.callTool({
      name: 'design_timbre',
      arguments: { archetype: 'mandopop_grand', style: 'mandopop', warmth: 0.6, air: 0.7, seed: 101 },
    }));
    assert.equal(designed.archetype.id, 'mandopop_grand');
    assert.equal(designed.project.revision, 1);

    const layered = data(await client.callTool({
      name: 'layer_timbre',
      arguments: { project: designed.project, layer: 'fm_bell_top', amount: 0.45 },
    }));
    assert.equal(layered.slotUsed, 'fm');
    assert.equal(layered.replacedSlot, null);
    assert.equal(layered.project.revision, 2);

    const inspected = data(await client.callTool({
      name: 'inspect_timbre',
      arguments: { project: layered.project, sampleRate: 24000, checkMacros: true },
    }));
    assert.equal(inspected.mode, 'acoustic');
    assert.equal(inspected.reference, 'factory-audition');
    assert.equal(inspected.macroSafety.checked, true);
    assert.equal(typeof inspected.score, 'number');
    assert.ok(inspected.metrics.lufs !== null);

    const polished = data(await client.callTool({
      name: 'polish_timbre',
      arguments: { project: layered.project, target: 'pop_gloss', amount: 0.7, calibrate: true },
    }));
    assert.equal(polished.calibration.mode, 'acoustic');
    assert.equal(polished.calibration.applied, true);
    assert.equal(polished.project.revision, 3);

    const artifact = data(await client.callTool({
      name: 'render_audio',
      arguments: { project: polished.project, options: { sampleRate: 16000, tailSeconds: 0.1 } },
    }));
    assert.equal(artifact.status, 'artifact-ready');
    assert.ok(artifact.metrics.peakDbFS > -60);

    const res = await client.readResource({ uri: artifact.resourceUri });
    const wav = Buffer.from(res.contents[0].blob, 'base64');
    assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
    assert.equal(wav.length, artifact.bytes);

    // Review Focus #4 over MCP: createProject() track with useTrackEvents=false matches standalone patch identically,
    // while useTrackEvents=true with quiet events reflects track-events.
    const quietProj = P.createProject({ patch: P.patchFromPreset('Aurora Pad') });
    quietProj.tracks[0].gain = -18;
    quietProj.tracks[0].events = [{ beat: 0, type: 'on', note: 60, vel: 0.08, dur: 1.5 }];

    const trackDefault = data(await client.callTool({
      name: 'inspect_timbre',
      arguments: { project: quietProj, useTrackEvents: false, sampleRate: 24000, checkMacros: false, seed: 42 },
    }));
    const standalonePatch = data(await client.callTool({
      name: 'inspect_timbre',
      arguments: { patch: quietProj.tracks[0].patch, sampleRate: 24000, checkMacros: false, seed: 42 },
    }));
    assert.equal(trackDefault.reference, 'factory-audition');
    assert.deepEqual(trackDefault, standalonePatch);

    const trackEvents = data(await client.callTool({
      name: 'inspect_timbre',
      arguments: { project: quietProj, useTrackEvents: true, sampleRate: 24000, checkMacros: false, seed: 42 },
    }));
    assert.equal(trackEvents.reference, 'track-events');
    assert.ok(trackEvents.metrics.lufs < trackDefault.metrics.lufs - 10);

    // Validation: inspect_timbre requires exact one-of project or patch
    const both = await client.callTool({
      name: 'inspect_timbre',
      arguments: { project: quietProj, patch: quietProj.tracks[0].patch },
    });
    assert.equal(both.isError, true);
    const neither = await client.callTool({ name: 'inspect_timbre', arguments: {} });
    assert.equal(neither.isError, true);
  } finally {
    await client.close();
    await server.close();
    await adapter.close();
  }
});

test('official SDK stdio client discovers timbre tools and pop_timbre prompt, designs, inspects and renders WAV', async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT, 'mcp/stdio.mjs')],
    cwd: ROOT,
    stderr: 'pipe',
  });
  const client = new Client({ name: 'aurora-timbre-stdio', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });

  try {
    await client.connect(transport);
    const tools = (await client.listTools()).tools.map(t => t.name);
    for (const name of ['design_timbre', 'layer_timbre', 'polish_timbre', 'inspect_timbre']) {
      assert.ok(tools.includes(name), `stdio missing ${name}`);
    }
    const prompts = await client.listPrompts();
    assert.ok(prompts.prompts.some(p => p.name === 'pop_timbre'));
    const promptRes = await client.getPrompt({
      name: 'pop_timbre',
      arguments: { description: 'warm mandopop piano', style: 'mandopop', role: 'keys' },
    });
    assert.ok(promptRes.messages[0].content.text.includes('design_timbre'));

    const designed = data(await client.callTool({
      name: 'design_timbre',
      arguments: { role: 'lead', style: 'city_pop', seed: 7 },
    }));
    const inspected = data(await client.callTool({
      name: 'inspect_timbre',
      arguments: { project: designed.project, sampleRate: 16000, checkMacros: false },
    }));
    assert.equal(inspected.mode, 'acoustic');

    const artifact = data(await client.callTool({
      name: 'render_audio',
      arguments: { project: designed.project, options: { sampleRate: 16000, tailSeconds: 0.1 } },
    }));
    const r = await client.readResource({ uri: artifact.resourceUri });
    assert.equal(Buffer.from(r.contents[0].blob, 'base64').toString('ascii', 0, 4), 'RIFF');
  } finally {
    await client.close();
    await transport.close();
  }
});

test('official SDK HTTP client discovers and invokes timbre tools and pop_timbre prompt', async () => {
  const app = await startHttp({ port: 0 });
  const client = new Client({ name: 'aurora-timbre-http', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(app.url + '/mcp')));
    const listed = await client.listTools();
    assert.equal(listed.tools.length, 44);
    for (const name of ['design_timbre', 'layer_timbre', 'polish_timbre', 'inspect_timbre', 'browser_command']) {
      assert.ok(listed.tools.some(t => t.name === name), `http missing ${name}`);
    }
    const prompts = await client.listPrompts();
    assert.ok(prompts.prompts.some(p => p.name === 'pop_timbre'));

    const designed = data(await client.callTool({
      name: 'design_timbre',
      arguments: { archetype: 'city_pop_ep', style: 'city_pop', seed: 11 },
    }));
    const inspected = data(await client.callTool({
      name: 'inspect_timbre',
      arguments: { project: designed.project, sampleRate: 16000, checkMacros: false },
    }));
    assert.equal(inspected.mode, 'acoustic');
  } finally {
    await client.close();
    await app.close();
  }
});

test('Cloudflare Worker isolation: zero Synth or wavetable instantiation across get_capabilities, design, layer, polish, inspect', () => {
  const script = `
    import assert from 'node:assert/strict';
    import worker from './mcp/cloud-worker.mjs';
    import { wavetableStats } from './src/dsp/engines/wavetables.js';

    const env = {
      LIMITER: { async limit() { return { success: true }; } },
      BUDGET: {
        idFromName(n) { return n; },
        get() { return { async fetch() { return new Response(JSON.stringify({ status: 'reserved' }), { status: 200 }); } }; },
      },
      KEYS: {
        idFromName(n) { return n; },
        get() { return { async fetch() { return Response.json({ kind: 'owner', orderId: null }); } }; },
      },
      ASSETS: { async fetch() { return new Response('ok'); } },
    };

    async function rpc(method, params, id = 1) {
      const req = new Request('https://aurora-mcp.test/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'accept': 'application/json, text/event-stream',
          'authorization': 'Bearer aur_test',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      });
      const res = await worker.fetch(req, env);
      assert.equal(res.status, 200, 'HTTP status for ' + method);
      const ct = res.headers.get('content-type') || '';
      const text = await res.text();
      let payload;
      if (ct.includes('text/event-stream')) {
        const dataLines = text.split(/\\r?\\n/).filter(l => l.startsWith('data: ')).map(l => l.slice(6));
        payload = JSON.parse(dataLines.at(-1));
      } else {
        payload = JSON.parse(text);
      }
      assert.equal(payload.error, undefined, JSON.stringify(payload.error));
      return payload.result;
    }

    await rpc('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'cf-isolation-test', version: '1.0.0' },
    }, 1);

    const listRes = await rpc('tools/list', {}, 2);
    assert.equal(listRes.tools.length, 43, 'expected 43 public Cloudflare tools');

    const callTool = async (name, args, id) => {
      const r = await rpc('tools/call', { name, arguments: args }, id);
      assert.notEqual(r.isError, true, name + ' error: ' + JSON.stringify(r));
      return r.structuredContent?.data || JSON.parse(r.content[0].text).data;
    };

    const cap = await callTool('get_capabilities', {}, 3);
    assert.equal(cap.timbreInspection, 'static');

    const designed = await callTool('design_timbre', { archetype: 'mandopop_grand', style: 'mandopop', seed: 42 }, 4);
    assert.equal(designed.archetype.id, 'mandopop_grand');

    const layered = await callTool('layer_timbre', { project: designed.project, layer: 'fm_bell_top', amount: 0.4 }, 5);
    assert.equal(layered.slotUsed, 'fm');

    const polished = await callTool('polish_timbre', { project: layered.project, target: 'pop_gloss', calibrate: true }, 6);
    assert.equal(polished.calibration.mode, 'analytical-fallback');

    const inspected = await callTool('inspect_timbre', { project: polished.project }, 7);
    assert.equal(inspected.mode, 'static');
    assert.equal(inspected.reference, 'static-patch');

    const stats = wavetableStats();
    assert.equal(stats.generated, 0, 'Expected zero wavetable generation on Cloudflare Worker, got ' + stats.generated);
    console.log(JSON.stringify({ tools: listRes.tools.length, generated: stats.generated, inspectMode: inspected.mode, polishMode: polished.calibration.mode }));
  `;

  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  const parsed = JSON.parse(out.trim().split(/\r?\n/).at(-1));
  assert.equal(parsed.tools, 43);
  assert.equal(parsed.generated, 0);
  assert.equal(parsed.inspectMode, 'static');
  assert.equal(parsed.polishMode, 'analytical-fallback');
});

test('nodeAdapter enforces concurrency gate across timbre workers and honors tight timeoutMs with task labels', async () => {
  const patch = P.patchFromPreset('Aurora Pad');

  // Concurrency gating: concurrent inspectTimbre / calibrateTimbre / render rejects with RENDER_BUSY
  const busyAdapter = nodeAdapter({ concurrency: 1, timeoutMs: 60000 });
  try {
    const first = busyAdapter.inspectTimbre(patch, { sampleRate: 48000, checkMacros: true });
    await assert.rejects(
      () => busyAdapter.calibrateTimbre(patch, { sampleRate: 24000 }),
      err => err.code === 'RENDER_BUSY',
    );
    const inspected = await first;
    assert.equal(inspected.mode, 'acoustic');

    // Slot released after completion -> subsequent sequential calls succeed
    const calibrated = await busyAdapter.calibrateTimbre(patch, { sampleRate: 24000 });
    assert.equal(calibrated.mode, 'acoustic');
    assert.equal(typeof calibrated.converged, 'boolean');
  } finally {
    await busyAdapter.close();
  }

  // Tight timeoutMs is honored (not stretched to 15s) and reports task-specific labels
  const tightAdapter = nodeAdapter({ concurrency: 1, timeoutMs: 20 });
  try {
    const started = Date.now();
    await assert.rejects(
      () => tightAdapter.inspectTimbre(patch, { sampleRate: 48000, checkMacros: true }),
      err => err.code === 'RENDER_TIMEOUT' && /Timbre inspection/.test(err.message),
    );
    assert.ok(Date.now() - started < 5000, 'tight timeoutMs should not be clamped up to 15s');

    // Slot must still be released after timeout
    await assert.rejects(
      () => tightAdapter.calibrateTimbre(patch, { sampleRate: 48000 }),
      err => err.code === 'RENDER_TIMEOUT' && /Timbre calibration/.test(err.message),
    );
  } finally {
    await tightAdapter.close();
  }
});
