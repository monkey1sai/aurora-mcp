import test from 'node:test';
import assert from 'node:assert/strict';
import { localBuyer } from '../../tools/guzheng/buyer-notes/local.mjs';
import { guzhengRenderVoices, guzhengVoiceFrames, GUZHENG_VOICE_FRAMES } from '../../src/dsp/guzheng/voices.js';

test('preflight and render agree exactly at the frame limit and one frame over', () => {
  const strokes = Array.from({ length: 83 }, () => ({ beat: 0, stop: Infinity }));
  const last = { beat: 0, stop: (GUZHENG_VOICE_FRAMES - 83 * 216000 - 11520) / 48000 };
  strokes.push(last);
  assert.equal(guzhengVoiceFrames(strokes, 60, 48000, 240000), GUZHENG_VOICE_FRAMES);
  assert.equal(guzhengRenderVoices(strokes, 60, 48000, 240000).reduce((n, v) => n + v.duration, 0), GUZHENG_VOICE_FRAMES);
  last.stop += 1 / 48000;
  assert.equal(guzhengVoiceFrames(strokes, 60, 48000, 240000), GUZHENG_VOICE_FRAMES + 1);
  assert.throws(() => guzhengRenderVoices(strokes, 60, 48000, 240000), { code: 'GUZHENG_RENDER_LIMIT' });
});

test('buyer saves an editable score, sees the full excess, and pays no render quota for a refusal', async t => {
  const service = await localBuyer('unused');
  t.after(() => service.close());
  const call = async (name, args = {}) => {
    const result = await service.rpc('tools/call', { name, arguments: args });
    assert.ok(result.structuredContent, result.content?.[0]?.text);
    return result.structuredContent;
  };
  const { writing } = (await call('get_capabilities')).data;
  const { workId } = (await call('create_project', { axes: { rhythm: { bpm: 60, bars: 13 } } })).data;
  const notes = Array.from({ length: 96 }, (_, i) => {
    const string = 1 + i % 12;
    return { id: 'ring' + i, beat: i / 2, note: writing.stringsHighToLow[string - 1], dur: 0.4, vel: 0.48, techniques: { string } };
  });
  const written = await call('compose_music', { workId, expectedRevision: 0, notes });
  assert.equal(written.status, 'saved-with-warning', written.data.message);
  const [low, high] = written.voiceBudgets;
  assert.equal(low.fits, true);
  assert.equal(high.used, 96 * 216000);
  assert.equal(high.excess, high.used - GUZHENG_VOICE_FRAMES);
  assert.match(high.message, /damp.*accompaniment.*sampleRate/);
  assert.deepEqual((await call('validate_project', { workId, readScore: true })).data, written.data);
  const args = { ...written.data, options: { sampleRate: 48000 } };
  const checked = await call('validate_project', args);
  assert.equal(checked.status, 'render-limit');
  assert.deepEqual(checked.data.conflicts, []);
  assert.deepEqual(checked.data.voiceBudget, high);
  assert.equal(checked.data.renderable, false);
  const before = await service.usage();
  assert.equal((await call('render_audio', args)).data.code, 'GUZHENG_RENDER_LIMIT');
  assert.equal((await service.usage()).jobs, before.jobs);
  assert.deepEqual((await call('validate_project', written.data)).data.voiceBudget, low);
});
