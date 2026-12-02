# Design: Pop-Music-Grade Timbre Engine & DSP Upgrades for `aurora-mcp` (Approach 2)

- **Date:** 2026-12-02
- **Status:** Approved by user
- **Branch / Worktree:** `feat/pop-timbre-dsp` (`c:\Repos\aurora-mcp\.worktrees\pop-timbre-dsp`)

## 1. Intent & Why
Upgrade `aurora-mcp` at both the DSP foundation (`src/dsp/`) and MCP Sound Design layer (`src/creation/` + `mcp/`) so AI clients can design, layer, polish, and acoustically inspect commercial pop-music-grade timbres (Mandopop, City Pop, K-Pop / Future-Pop, Modern R&B / Neo-Soul, Dance-Pop, Indie Pop): multi-layer Body + Transient/Harmonic + Air/Space depth, silky 10–14 kHz sheen without 2–5 kHz harshness, tight mono low-end with wide stereo highs, expressive velocity/key-tracking dynamics, coherent 4 macros, and studio-calibrated −19 LUFS loudness.

## 2. Goals, Non-Goals, Anti-Goals
- **Goals:**
  1. **DSP Foundation Upgrades (`src/dsp/` + UI sync):**
     - Add 4 band-limited pop-production wavetables appended at indices `10..13` (`airChoir`, `silkBell`, `modernSaw`, `popBrass`) so indices `0..9` stay identical.
     - Add 2 zero-allocation pop mastering parameters to `group: 'eq'`:
       - `eq.air` (`0..1`, def `0`): silky 12 kHz high-shelf (up to +4.5 dB, safely frequency-clamped to `0.42·fs`) + ultra-gentle >4.5 kHz soft harmonic sheen, alias-clean across 16–192 kHz.
       - `eq.bassmono` (`0..1`, def `0`): 2nd-order 140 Hz Mid/Side crossover collapsing low-end Side energy proportionally while keeping stereo width above 140 Hz.
     - Both default to `0`, resulting in zero CPU cost and bit-identical output for all existing 100 factory presets.
     - Sync `FxChain`, `panelFx.js`, `paramHelp.js`, `moods.js` (`BRIGHT_TABLES`), and param-count assertions (`237`).
  2. **Pop Timbre Design, Layering, Polishing & Acoustic Inspection (`src/creation/` + `mcp/`):**
     - `design_timbre`: 28 curated 3-layer pop archetypes across 8 roles (`keys`, `pad`, `lead`, `pluck`, `bass`, `strings`, `bell`, `drum`) and 13 styles (6 pop + 7 native AURORA styles mapped cleanly), with qualitative controls (`warmth`, `air`, `punch`, `width`, `vintage`, `motion`, `space`), deterministic seed, and either in-place project track update or ready-to-render single-track audition project.
     - `layer_timbre`: 8 semantic complementary layers (`air_shimmer`, `sub_anchor`, `attack_transient`, `velvet_pad`, `fm_bell_top`, `vocal_breath`, `analog_body`, `octave_sparkle`) with ordered compatible slot priority, automatic free-slot selection, `ENGINE_SLOT_BUSY` when all compatible slots are active and `overwrite: false`, and loudness compensation.
     - `polish_timbre`: mix-engineer finishing tailored to `role` + `target` (`pop_gloss`, `warm_analog`, `intimate_ballad`, `club_punch`, `ethereal_wide`) with low-end cleanup, 2–5 kHz harshness control, `eq.air` / `eq.bassmono` / `comp.amount`, expressive dynamics, and loudness calibration (`~−19 LUFS`, `peak ≤ −1 dBFS`).
     - `inspect_timbre`: pure-JS acoustic evaluator in Node (`mode: 'acoustic'`, isolated worker) computing LUFS, peak/true-peak, crest, centroid, 7-band spectrum (including 2.5–5 kHz `harsh` & >10 kHz `air`), `stereoWidth`, `stereoCorrelation`, `lowEndCorrelation` (<150 Hz), `onsetMs`, `t60Sec`, and `macroSafety`; automatic `mode: 'static'` in Cloudflare Workers without ever instantiating `Synth`.
     - Catalog additions (`timbreArchetypes`, `timbreStyles`, `timbreLayers`, `polishTargets`), `get_capabilities().timbreInspection`, and new prompt `pop_timbre`.
- **Non-Goals:**
  - Full multi-section song arrangement (`compose_song` / `write_part`) is deferred to Phase 2.
  - Zero external audio samples and zero new npm dependencies.
  - Zero breaking changes to `project v1.0.0`, existing 100 presets, or existing 39/40 MCP tools.
- **Anti-Goals:**
  - Per-block heap allocations or GC spikes in DSP (`eq.js`, `wavetables.js`).
  - Exceeding `< 16 MB` wavetable memory or `< 300 ms` generation budget.
  - Instantiating `Synth` / wavetables on Cloudflare Workers.

## 3. Settled Engineering Decisions (Approved)
1. **Worker Isolation & Cloudflare Fallback:**
   - Node runs `inspect_timbre` and `polish_timbre(calibrate: true)` through injected `adapters` in isolated `worker_threads` (`256 MB` old-gen cap, `AbortSignal`, bounded timeout).
   - Cloudflare Workers NEVER instantiate `Synth` or wavetables: `inspect_timbre` returns `mode: 'static'` and `polish_timbre` uses deterministic analytical gain estimation (`calibration.mode: 'analytical-fallback'`).
2. **Tool Input Contracts & −19 LUFS Reference Alignment:**
   - `design_timbre` without `project` returns a ready-to-render single-track audition `{ project, patch, archetype, summary }` (with audition phrase and macro rides). With `project`, updates `tracks[index].patch` and increments `revision`.
   - `layer_timbre`, `polish_timbre`, and `inspect_timbre` accept either `{ project, index? }` or standalone `{ patch }`.
   - Default acoustic inspection (`useTrackEvents: false`) and loudness calibration use the factory preset reference (`master.volume = -3 dB`, `track.gain = 0 dB` + category audition phrase), avoiding a 3 dB mismatch against `createProject()`'s `-6 dB` default. `useTrackEvents: true` inspects actual authored track events and project/track gain.
3. **`layer_timbre` Engine Slot Conflict Policy:**
   - Each of the 8 semantic layers defines an ordered list of compatible engine slots and picks the first inactive slot automatically, reporting `slotUsed`. If all compatible slots are active and `overwrite !== true`, it throws `CreationError('ENGINE_SLOT_BUSY', ...)`. With `overwrite: true`, it cleanly replaces the primary compatible slot.
4. **Unified Style Vocabulary:**
   - `timbreStyles` defines 13 styles: 6 modern pop styles (`mandopop`, `city_pop`, `kpop_future`, `rnb_soul`, `dance_pop`, `indie_pop`) + all 7 native AURORA styles (`synthwave`, `lofi`, `house`, `cinematic`, `ambient`, `pentatonic`, `chiptune`).
