import { makeRng } from '../../../demo/generator.js';
import { parseMoodText } from '../../../demo/moods.js';
import { GUZHENG_VOICE_FRAMES, guzhengRenderVoices, guzhengStrokes } from '../../../dsp/guzheng/voices.js';
import { LIMITS, copy, fail, validateProject } from '../../project.js';
import { GUZHENG_21_TUNING as tuning } from '../contract/score.js';
import { RING_SECONDS, physicalConflict, physicalEvent } from './physical.js';

const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
const mark = value => ({ value, source: 'inferred', protected: false });

function requestsTremolo(text) {
  const technique = /[搖摇]指|(?<![\p{Script=Latin}\p{M}\p{N}_])tremolos?(?![\p{Script=Latin}\p{M}\p{N}_])/gu;
  const action = /(?:加入|加上|添加|使用|採用|采用|改用|只用|運用|运用|安排|含|用|\b(?:add|use|play|include|with))$/u;
  const style = /(?:不斷|不断|不停|不疾不徐|不規則|不规则|無盡|无尽|斷續|断续|持續|持续|連續|连续|輕柔|轻柔|快速|慢速)的?$|\b(?:soft|slow|fast|continuous)$/u;
  // A verb in reported speech, a question or an arbitrary sentence is not a command.
  // Admit only direct requests, musical settings and explicit performance directions.
  const direct = /^(?:[請请](?:[幫帮]我)?|我?想要?|我要|希望|特[別别]|please|i (?:want|request))$/u;
  const position = /^(?:[請请]?[在於于]?(?:第[一二三四五六七八九十\d]+段|[前後后]半段?|尾聲|尾声|前奏|間奏|间奏|副歌|主歌|開頭|开头|結尾|结尾)|(?:in the )?(?:verse|chorus|intro|outro))$/u;
  // Keep scenery and placement phrases closed: arbitrary prose ending in a
  // scene noun can still be a negated, hypothetical or reported instruction.
  const sceneWord = /^(?:[無无]?[風风聲声]|[山水夜月雨雪風风雲云海林溪流春夏秋冬星晴晚霧雾明靜静安晨暮清間间]+|[離离送][別别]|旋律|[樂乐]曲)$/u;
  const sceneryEn = /^(?:(?:quiet|soft|calm|gentle|flowing|still|dark|bright) )?(?:music|song|melody|water|night|rain|wind|joy|sorrow)$/u;
  const otherTechnique = /^(?:不(?:要|使用|用)(?:刮奏|揉弦|泛音)|without (?:drums|vocals|strings))$/u;
  const direction = /^(?:不斷|不断|不要停|[別别]停|(?:不要|[別别])[太過过][快慢急]|on)$/u;
  const placement = /^(?:in (?:an?|the) (?:(?:(?:first|second|third|last) )?(?:verse|chorus|section)|room|studio|hall|office|garden)|without (?:drums|vocals|strings))$/u;

  // Only a later clause can withdraw a request. For a negative clause, require
  // a clear target other than tremolo; an ambiguous target vetoes the ornament.
  const withdraws = clause => {
    const words = clause.trim().replace(/\?+$/u, '').trimEnd();
    const zh = words.replace(/^(?:(?:但是?|可是|或者?|[請请]|就|也|先|[還还]是|[暫暂][時时])\s*)+/u, '')
      .replace(/(?:好[了吧]?|[了吧啦]+)$/u, '').trimEnd();
    if (direction.test(zh) || otherTechnique.test(zh) || zh.match(style)?.index === 0) return false;
    if (zh.split('的').every(word => sceneWord.test(word))) return false;
    if (/^(?:不要|[別别])(?:停(?:下[來来])?|改[變变]速度)$/u.test(zh)) return false;
    if (/^(?:不要|不用|[別别]|撤回|取消|拿掉|去掉|移除)(?:再|[對对]|[這这][個个])?(?:加入?|使用|用)?(?:刮奏|揉弦|泛音)(?:的要求)?$/u.test(zh)) return false;
    if (/^(?:刮奏|揉弦|泛音)(?:就|也)?(?:不用|不要|[沒没]必要|免|取消)$/u.test(zh)) return false;

    const en = words.replace(/^(?:(?:but|or|please|actually)\s+)+/u, '').replace(/ please$/u, '');
    const target = en.replace(/^(?:do not|don['’]t|never|not|no) /u, '');
    if (target !== en && /^(?:stop(?: playing)?|slow down|speed up|change the tempo|faster|slower|too (?:fast|slow))$/u.test(target)) return false;
    if (/^(?:(?:without|skip|remove|omit|drop|mind|add|use|include|leave) )?(?:the )?(?:drums|vocals|strings)(?: out)?$/u.test(target)) return false;

    // Look for negation or retraction anywhere in the remaining clause, without
    // limiting the words between the connective, predicate and sentence ending.
    return /[不勿沒没無无免別别禁]|算[了啦]|取消|放[棄弃]|省略|撤[回銷销]|[拿去刪删關关]掉|忽略|移除|收回|改[變变]主意|作[廢废罷罢]/u.test(words)
      || /\b(?:no|not|never|nevermind|without|off|unnecessary|cancel|stop|retract|withdraw|remove|drop|skip|omit|scratch|forget|disregard|undo|leave .+ out|changed my mind)\b|n['’]t\b/u.test(words);
  };

  let requested = false;
  for (const clause of text.split(/[,;。、!.]+/u)) {
    const mentions = [...clause.matchAll(technique)];
    if (!mentions.length) {
      if (requested && withdraws(clause)) return false;
      continue;
    }
    // Every mention must be affirmative. A single global ornament cannot
    // represent conflicting directions, even if one of them is explicit.
    if (mentions.length !== 1) return false;
    const [match] = mentions;
    if (match[0] === 'tremolos') return false; // Unsupported plural, including mixed instructions.
    const before = clause.slice(0, match.index).trim();
    const after = clause.slice(match.index + match[0].length).trim();
    const modifier = before.match(style);
    const lead = modifier ? before.slice(0, modifier.index).trimEnd() : before;
    const verb = lead.match(action);
    const context = verb ? lead.slice(0, verb.index).trim() : lead;
    if (context && !direct.test(context)) {
      if (!verb) return false;
      const sceneryZh = context.replace(/(?:中|[裡里時时]|之[後后])$/u, '').split('的').every(word => sceneWord.test(word));
      if (!sceneryZh && !sceneryEn.test(context) && !position.test(context) && !otherTechnique.test(context)) return false;
    }
    if (after && !direction.test(after) && !placement.test(after)) {
      if (!(verb || modifier) || !/^的(?:旋律|音樂|音乐|流水|樂句|乐句)$/u.test(after)) return false;
    }
    requested = true;
  }
  return requested;
}

function sceneProfile(scene, seed) {
  const normalized = scene.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
  const tremolo = requestsTremolo(normalized);
  // A separate technique request should decorate the same seeded melody.
  const request = /(?:^|[,;。、 ]+)(?:加入|加上|使用|含|with |add )?(?:[搖摇]指|tremolo)[。.!]?$/u;
  const description = tremolo ? normalized.replace(request, '') : normalized;
  let hash = seed;
  for (const char of description) hash = Math.imul(hash ^ char.codePointAt(0), 16777619);
  const rng = makeRng(hash >>> 0);
  const moods = new Map(parseMoodText(description).map(({ id, amount }) => [id, amount]));
  const spacious = /留白|靜|寧|月|雪|mist|still|quiet|sparse/u.test(description);
  const motion = /急|湧|奔|暴|舞|storm|rush|dance|rapid/u.test(description);
  return { rng, spacious, motion, tremolo, register: (moods.get('brighter') ?? 0) - (moods.get('darker') ?? 0) };
}

function addTremolos(events, phrases, bpm, seed) {
  const spb = 60 / bpm;
  const rateHz = clamp(8 / spb, 8, 12);
  const fields = events.map(({ guzheng }) => ({
    string: guzheng.string.value, hand: guzheng.hand.value, rightFinger: guzheng.rightFinger.value,
  }));
  const schedule = events.map((event, i) => physicalEvent(event, fields[i], spb));
  const ringFrames = Math.ceil(RING_SECONDS * LIMITS.sampleRate);
  let spare = GUZHENG_VOICE_FRAMES - events.length * ringFrames;
  for (const phrase of phrases) {
    // Sustain the longest playable thumb accent. Leave a stroke to reset before the next attack.
    for (const i of phrase.sort((a, b) => events[b].dur - events[a].dur)) {
      const event = events[i], next = events[i + 1];
      if (fields[i].rightFinger !== 'thumb' || event.dur * spb * rateHz < 4) continue;
      if (next && (next.beat - event.beat - event.dur) * spb * rateHz < 1) continue;
      const tremolo = { rateHz };
      const gesture = physicalEvent(event, { ...fields[i], tremolo }, spb);
      if (schedule.some((other, j) => i !== j && physicalConflict(gesture, other, []))) continue;

      // Account for every stroke and release, without assuming a later note cuts the tail.
      const annotated = { ...event.guzheng, tremolo: mark(tremolo) };
      const strokes = guzhengStrokes([{ ...event, fields: annotated }], bpm, seed);
      const frames = Math.ceil((event.beat + event.dur) * spb * LIMITS.sampleRate) + ringFrames;
      const work = guzhengRenderVoices(strokes, bpm, LIMITS.sampleRate, frames)
        .reduce((sum, voice) => sum + voice.duration, 0);
      if (work > spare + ringFrames) continue;
      spare += ringFrames - work;
      event.guzheng = annotated;
      schedule[i] = gesture;
      break;
    }
  }
}

/** Host adapter for the existing scene entry point. Returns editable score events. */
export function composeGuzhengScene({ scene, project }) {
  validateProject(project);
  const main = project.tracks[0];
  if (!main.instrument) fail('GUZHENG_NOT_ENABLED', 'Enable guzheng-21 on the first track before composing');
  if (main.events.some(event => event.type === 'on')) fail('GUZHENG_SCORE_EXISTS', 'Compose on an empty guzheng-21 score');
  if (typeof scene !== 'string' || !scene.trim() || scene.length > 500) fail('INVALID_ARGUMENT', 'Expected a 1..500 character scene');

  const { rng, spacious, motion, tremolo, register } = sceneProfile(scene, project.seed);
  const { lengthBeats: length, axes: { rhythm, harmony, expression } } = project;
  const spb = 60 / project.globals['global.bpm'];
  const totalEvents = project.tracks.reduce((sum, track) => sum + track.events.length, 0);
  // Each generated open stroke costs at most its full natural ring at 48 kHz.
  const maxNotes = Math.min(LIMITS.events - totalEvents,
    Math.floor(GUZHENG_VOICE_FRAMES / (RING_SECONDS * LIMITS.sampleRate)));
  if (maxNotes < 1) fail('RESOURCE_LIMIT', 'No remaining event budget for the scene');
  const homeMidi = clamp((harmony.octave + 1) * 12 + harmony.root, 52, 76);
  const home = tuning.reduce((best, pitch, i) =>
    Math.abs(pitch - homeMidi) < Math.abs(tuning[best] - homeMidi) ? i : best, 0);
  const center = clamp(home + rng.int(-1, 1) - Math.round(register * 3), 4, 16);
  const motif = [0];
  const motifLength = rng.int(4, 7);
  for (let i = 1; i < motifLength; i++) motif.push(clamp(motif.at(-1) + rng.pick([-2, -1, 1, 2]), -3, 3));
  const pulse = Math.max(0.22 / spb, length / maxNotes,
    (spacious ? 1.2 : motion ? 0.45 : 0.75) / Math.max(0.45, rhythm.density * 1.4));
  const sections = Math.min(4, Math.max(1, Math.floor(length / (pulse * motif.length))));
  const events = [];
  const phrases = [];
  let beat = 0, slot = 0, last = center;
  while (beat <= length - 0.001 && events.length < maxNotes) {
    const progress = beat / length;
    const phase = Math.min(sections - 1, Math.floor(progress * sections));
    const position = slot % motif.length;
    if (tremolo && (position === 0 || (motif.length >= 6 && position === Math.ceil(motif.length / 2)))) {
      phrases.push([]);
    }
    const step = pulse * rng.pick(spacious ? [1.1, 1.5, 2] : [1, 1, 1.25, 1.6]);
    const cadence = beat + step > length - 0.001;
    const opening = !events.length;
    if (opening || cadence || position === 0 || rng.next() > Math.min(0.75, rhythm.rest + (spacious ? 0.18 : 0))) {
      const inversion = phase === 2 ? -1 : 1;
      const shift = phase === 1 ? -2 : phase === 2 ? 2 : 0;
      const variation = phase && !cadence && position ? rng.int(-1, 1) : 0;
      const target = cadence ? center : center + shift + inversion * motif[position] + variation;
      const string = clamp(target, Math.max(0, last - 8), Math.min(tuning.length - 1, last + 8));
      const swell = Math.sin(Math.PI * progress) * (motion ? 0.24 : 0.12);
      const vel = clamp(expression.start + (expression.end - expression.start) * progress +
        swell + (position === 0 ? 0.08 : 0) + rng.tri() * expression.humanize * 0.2, 0.1, 0.95);
      const dur = Math.max(0.001, Math.min(length - beat,
        cadence ? length - beat : step * clamp(expression.articulation + (spacious ? 0.22 : 0), 0.3, 1)));
      if (tremolo) phrases.at(-1).push(events.length);
      events.push({ type: 'on', id: 'scene-' + (events.length + 1), note: tuning[string], beat, vel, dur,
        guzheng: { string: mark(string + 1), hand: mark('right'),
          rightFinger: mark(events.length % 2 ? 'index' : 'thumb') } });
      last = string;
    }
    beat += step;
    slot++;
  }
  if (tremolo) addTremolos(events, phrases, project.globals['global.bpm'], project.seed);
  // Apply the same JSON limit used by the host before returning the new notes.
  const check = copy(project);
  check.tracks[0].events.push(...events);
  validateProject(check);
  return events;
}
