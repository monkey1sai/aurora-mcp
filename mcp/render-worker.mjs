import { parentPort, workerData } from 'node:worker_threads';
import { renderProject, encodePcmWav } from '../src/creation/render.js';
import { inspectTimbreAcoustic, calibratePatchLoudness } from '../src/creation/timbre-analysis.js';
import { guzhengRenderer } from '../src/dsp/guzheng/instrument.js';
try {
  const mode = workerData.mode || 'render';
  if (mode === 'render') {
    const renderer = workerData.guzhengAttacks && guzhengRenderer(workerData.guzhengAttacks);
    const r = renderProject(workerData.project, workerData.options, { renderGuzhengTrack: renderer });
    const wav = encodePcmWav(r.L, r.R, r.plan.sampleRate, r.plan.bitDepth);
    parentPort.postMessage({ wav: wav.buffer, metrics: r.metrics }, [wav.buffer]);
  } else if (mode === 'inspect') {
    parentPort.postMessage({ result: inspectTimbreAcoustic(workerData.patch, workerData.options) });
  } else if (mode === 'calibrate') {
    parentPort.postMessage({ result: calibratePatchLoudness(workerData.patch, workerData.options) });
  } else {
    parentPort.postMessage({ error: { code: 'INVALID_ARGUMENT', message: 'Unknown worker mode: ' + mode } });
  }
} catch (e) { parentPort.postMessage({ error: { code: e.code || 'RENDER_FAILED', message: e.message } }); }
