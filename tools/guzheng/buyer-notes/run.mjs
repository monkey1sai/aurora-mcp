// node tools/guzheng/buyer-notes/run.mjs <private PCM folder> <outside-repo output directory>
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { localBuyer } from './local.mjs';
import { measure } from './measure.mjs';

const [, , bank, destination] = process.argv;
assert.ok(bank && destination, 'Supply PCM folder and output directory');
const root = await realpath(fileURLToPath(new URL('../../../', import.meta.url)));
await mkdir(destination, { recursive: true });
const out = await realpath(destination);
assert.ok(path.relative(root, out).startsWith('..' + path.sep) || path.isAbsolute(path.relative(root, out)));
const save = (name, value) => writeFile(path.join(out, name), Buffer.isBuffer(value) ? value : JSON.stringify(value, null, 2));
const service = await localBuyer(bank);
const options = { sampleRate: 48000, bitDepth: 24, tailSeconds: 1 };
async function call(name, args = {}, who = 0, failure) {
  const result = await service.rpc('tools/call', { name, arguments: args }, who);
  assert.ok(result.structuredContent, result.content?.[0]?.text);
  const { data, status } = result.structuredContent;
  console.log(name, status, data.project?.revision ?? '', data.code ?? '', data.message ?? '');
  if (failure) {
    assert.equal(status, 'error');
    assert.equal(data.code, failure);
    assert.doesNotMatch(data.message, /received function|\[object Object\]|node_modules/i);
  } else assert.notEqual(status, 'error', data.message);
  return data;
}

async function render(work, filename) {
  const job = await call('render_audio', { ...work, options });
  const result = await call('get_render_result', { id: job.id });
  const response = await service.download(result.downloadUrl);
  assert.equal(response.status, 200);
  const wav = Buffer.from(await response.arrayBuffer());
  const sha256 = createHash('sha256').update(wav).digest('hex');
  for (const record of [job, result]) {
    assert.equal(wav.length, record.bytes);
    assert.equal(sha256, record.sha256);
  }
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
  assert.equal(wav.readUInt16LE(20), 1);
  assert.equal(wav.readUInt16LE(22), 2);
  assert.equal(wav.readUInt32LE(24), 48000);
  assert.equal(wav.readUInt16LE(34), 24);
  assert.equal(wav.readUInt32LE(40), wav.length - 44);
  assert.equal((await service.download(result.downloadUrl, 1)).status, 403);
  await save(filename, wav);
  console.log(filename, wav.length, sha256);
  return wav;
}

try {
  await service.rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'buyer-test', version: '1' } });
  const caps = await call('get_capabilities');
  await save('capabilities.json', caps);
  const { create, write, read, stringsHighToLow: pitches, noteSchema } = caps.writing;
  const fields = noteSchema.properties.techniques.properties;
  assert.equal(Object.keys(fields).length, 13);
  const tools = (await service.rpc('tools/list', {})).tools;
  assert.doesNotMatch(JSON.stringify(tools), /get_parameter_help|see render_audio/i);
  console.log(tools.map(t => t.name), caps.buyerLimits, caps.renderLimits);
  const createWork = () => call(create.tool, { ...create.arguments, seed: 78031 });
  const { workId, project } = await createWork();
  const readWork = (who = 0) => call(read.tool, { ...read.arguments, workId }, who);
  const batch = (notes, expectedRevision = project.revision) => ({ ...write.arguments, workId, expectedRevision, notes });
  const note = (id, string, beat, dur, techniques = {}, vel = 0.7, pitch = pitches[string - 1]) =>
    ({ id, note: pitch, beat, dur, vel, techniques: { string, ...techniques } });
  const bend = { points: [{ offsetBeats: 0.2, cents: 0 }, { offsetBeats: 0.65, cents: 160 }] };
  const vibrato = { offsetBeats: 0.1, rateHz: 5, depthCents: 55 };
  const tremolo = { rateHz: 8 };
  const glissando = { direction: 'ascending', toString: 8 };
  const harmonic = { partial: 2 };
  const chord = beat => [13, 11, 9].map((string, order) => note('arc' + order, string, beat, 0.9,
    { arpeggio: { group: 'arc', order }, hand: 'right', rightFinger: ['middle', 'index', 'thumb'][order] }));
  // 原創「石階微光」。音高由能力說明的 D 宮定弦取出。
  const notes = [
    note('a', 11, 0, 1.4, { bend, hand: 'right', leftFinger: 'middle', rightFinger: 'index' }),
    note('b', 8, 1.75, 0.45, {}, 0.54), note('c', 10, 2.5, 0.5),
    note('d', 16, 3.25, 1.6, { vibrato }, 0.8, pitches[14]),
    note('e', 6, 5.25, 0.6), note('f', 7, 6, 1.5, { tremolo, pluck: 'strong' }),
    note('g', 12, 8, 0.6, { hand: 'left', voice: 'accompaniment' }, 0.5),
    note('h', 10, 8.75, 0.6), note('i', 13, 10, 1.5, { glissando }),
    note('j', 7, 12, 0.5, {}, 0.5), note('k', 5, 12.75, 0.5),
    note('l', 11, 14, 1, { harmonic }, 0.65, pitches[10] + 12),
    ...chord(16), note('m', 6, 17.75, 0.75), note('n', 8, 19, 0.4),
    note('o', 10, 19.75, 0.6), note('p', 12, 21, 0.9, { damp: { offsetBeats: 0.8, hand: 'left' } }),
    note('q', 11, 22.5, 1.5, {}, 0.52),
  ];
  for (const event of notes) {
    assert.ok(pitches.includes(event.note));
    for (const name of Object.keys(event.techniques)) assert.ok(Object.hasOwn(fields, name));
  }
  await save('write.json', batch(notes));
  const usage = await service.usage();
  const written = await call(write.tool, batch(notes));
  assert.deepEqual(await service.usage(), { ...usage, requests: usage.requests + 1 });
  assert.equal(written.project.revision, 1);
  const readBack = await readWork();
  assert.deepEqual(readBack, written);
  const expected = notes.map(({ techniques, ...event }) => ({ ...event, type: 'on',
    guzheng: Object.fromEntries(Object.entries(techniques).map(([key, value]) => [key, { value, source: 'user', protected: true }])) }));
  assert.deepEqual(readBack.project.tracks[0].events, expected);
  await save('read.json', readBack);
  const edits = [{ id: 'f', techniques: { pluck: 'soft' } }, { id: 'q', techniques: { bend } }];
  const count = service.writes();
  const edited = await call(write.tool, batch(edits, 1));
  assert.equal(service.writes(), count + 1);
  const target = structuredClone(readBack);
  target.project.revision++;
  for (const { id, techniques } of edits) {
    const event = target.project.tracks[0].events.find(n => n.id === id);
    for (const [field, value] of Object.entries(techniques)) event.guzheng[field] = { value, source: 'user', protected: true };
  }
  assert.deepEqual(edited, target);
  assert.deepEqual(await readWork(), target);
  await save('edited.json', edited);
  console.log('PASS 20 notes, two edits, 18 unchanged, one put, revision 1 -> 2');
  const checked = await call('validate_project', { ...edited, options });
  assert.deepEqual(checked.conflicts, []);
  await save('validated.json', checked);
  await render(edited, 'steps.wav');
  console.log('PASS 1–6');
  const failures = [];
  async function reject(name, args, error, who = 0, pattern) {
    const before = service.writes(), { jobs } = await service.usage();
    const result = await call(name, args, who, error);
    if (pattern) assert.match(result.message, pattern);
    assert.equal(service.writes(), before);
    assert.equal((await service.usage()).jobs, jobs);
    failures.push({ name, ...result, workWrites: 0, jobsBefore: jobs, jobsAfter: jobs });
  }
  await reject(write.tool, batch(edits, 1), 'REVISION_CONFLICT');
  await reject(read.tool, { workId, readScore: true }, 'GUZHENG_WORK_UNAVAILABLE', 1);
  await reject(write.tool, batch(edits, 2), 'GUZHENG_WORK_UNAVAILABLE', 1);
  await reject(write.tool, batch([{ id: 'a', techniques: { slideX: {} } }], 2), 'INVALID_ARGUMENT', 0, /a.*slideX/);
  await reject(write.tool, batch([{ id: 'f', techniques: { tremolo: { rateHz: 25 } } }], 2), 'INVALID_ARGUMENT', 0, /f.*rateHz.*24/);
  await reject(write.tool, batch([{ id: 'd', note: pitches[15] }], 2), 'GUZHENG_UNPLAYABLE', 0, /d.*vibrato/);
  await reject(write.tool, batch([note('late', 11, 31, 2)], 2), 'INVALID_ARGUMENT', 0, /late.*dur/);
  assert.deepEqual(await readWork(), edited);
  const long = await call('resize_project', { ...edited, lengthBeats: 69 });
  for (const name of ['validate_project', 'render_audio']) {
    await reject(name, { ...long, options }, 'RESOURCE_LIMIT', 0, /70.0 s at 48000/);
  }
  assert.deepEqual(await readWork(), long);
  await save('rejections.json', failures);
  console.log('PASS nine refusals, zero work writes and zero render charges');

  // Widely separated attacks in paired scores keep earlier tails out of
  // each analysis window. Same seed, event IDs, velocities and master gain.
  const probes = [
    note('press', 11, 0, 1.5, { bend }),
    note('shake', 11, 5, 1.6, { vibrato }, 0.7, pitches[9]),
    note('repeat', 8, 10, 1, { tremolo }),
    note('sweep', 13, 15, 1.5, { glissando }),
    ...chord(20),
    note('touch', 11, 25, 1.5, { harmonic }, 0.7, pitches[10] + 12),
  ];
  const control = structuredClone(probes);
  for (const n of control) {
    for (const field of ['bend', 'vibrato', 'tremolo', 'glissando', 'arpeggio', 'harmonic']) delete n.techniques[field];
    if (n.id === 'touch') n.techniques.string = pitches.indexOf(n.note) + 1;
  }
  const audio = {};
  for (const [label, score] of [['ornaments', probes], ['plain', control]]) {
    const test = await createWork();
    const work = await call(write.tool, { ...batch(score), workId: test.workId });
    await save(label + '.json', score);
    audio[label] = await render(work, label + '.wav');
  }
  await save('measurements.json', measure(audio.ornaments, audio.plain));
  console.log('PASS 1–8，聽感未驗');
} finally {
  await service.close();
}
