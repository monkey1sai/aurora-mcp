#!/usr/bin/env node
// Measure what one cloud render costs: CPU time, wall time and peak memory of the same
// pipeline the RenderJob object runs (sample load, render, WAV encode, SHA-256, 64 KiB chunks).
//
//   node tools/guzheng/measure-render.mjs <private PCM directory> [seconds=100] [bpm=40] [scene]
//
// The PCM directory stays outside the repo. Nothing is written; one JSON line is printed.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createProject, edited } from '../../src/creation/project.js';
import { GUZHENG_21 } from '../../src/creation/guzheng/contract/score.js';
import { composeGuzhengScene } from '../../src/creation/guzheng/performance/compose.js';
import { encodePcmWav, renderPlan, renderProject } from '../../src/creation/render.js';
import { guzhengRenderer } from '../../src/dsp/guzheng/instrument.js';
import { bindGuzhengWork, privateGuzhengAccess, sha256 } from '../../mcp/guzheng/samples.mjs';

const [directory, seconds = '100', bpm = '40', scene = '江上清風，緩緩流動'] = process.argv.slice(2);
if (!directory) { console.error('usage: node tools/guzheng/measure-render.mjs <private PCM directory> [seconds] [bpm] [scene]'); process.exit(2); }
const options = { sampleRate: 48000, bitDepth: 24, tailSeconds: 3 };
let project = createProject({ title: 'Measure', instrument: GUZHENG_21, axes: { rhythm: { bpm: +bpm, bars: 16 } } });
project = edited(project, next => { next.lengthBeats = +seconds * +bpm / 60; });
project = edited(project, next => { next.tracks[0].events = composeGuzhengScene({ scene, project }); });
const plan = renderPlan(project, options);

const id = '00000000-0000-4000-8000-000000000000', ownerHash = 'a'.repeat(64);
const work = bindGuzhengWork(project, plan, { id, ownerHash, expiresAt: Date.now() + 3600000 });
const access = privateGuzhengAccess(work, { revalidate: async () => true, read: name => readFile(path.join(directory, name)) });
const attacks = await access.load(id, ownerHash);

const cpu = process.cpuUsage(), started = performance.now();
const result = renderProject(project, options, { renderGuzhengTrack: guzhengRenderer(attacks) });
const rendered = performance.now();
const wav = encodePcmWav(result.L, result.R, plan.sampleRate, plan.bitDepth);
const encoded = performance.now();
const digest = await sha256(wav);
const chunks = [];
for (let offset = 0; offset < wav.byteLength; offset += 65536) chunks.push(wav.slice(offset, offset + 65536));
const finished = performance.now(), used = process.cpuUsage(cpu), memory = process.memoryUsage();
console.log(JSON.stringify({
  seconds: plan.seconds, sampleRate: plan.sampleRate, bitDepth: plan.bitDepth, frames: plan.frames, wavBytes: wav.byteLength,
  notes: project.tracks[0].events.filter(event => event.type === 'on').length, samplesLoaded: work.ids.length,
  renderMs: Math.round(rendered - started), encodeMs: Math.round(encoded - rendered), hashAndChunkMs: Math.round(finished - encoded),
  wallMs: Math.round(finished - started), cpuMs: Math.round((used.user + used.system) / 1000),
  peakRssMb: Math.round(process.resourceUsage().maxRSS / 1024), arrayBuffersMb: Math.round(memory.arrayBuffers / 1048576),
  heapUsedMb: Math.round(memory.heapUsed / 1048576), chunks: chunks.length, sha256: digest.slice(0, 16),
}));
