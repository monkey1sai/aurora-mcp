# AURORA MCP Pop-Music-Grade Timbre Engine & DSP Upgrade Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Upgrade AURORA's DSP foundation (4 pop wavetables + `eq.air` & `eq.bassmono`) and build a pure-JS pop timbre design, semantic layering, mix-engineer polishing, and acoustic inspection suite exposed through MCP.

**Architecture:**
1. Extend `src/dsp/` backward-compatibly with 4 mipmapped pop wavetables (`14.85 MB < 16 MB`) and zero-allocation `eq.air` / `eq.bassmono` in `eq.js` + `fxchain.js`, keeping existing patches bit-identical at default `0` and syncing UI controls (`panelFx.js`, `paramHelp.js`).
2. Add pure-JS `src/creation/timbre-analysis.js` (FFT, K-weighted LUFS, 7-band spectrum, stereo/low-end correlation, macro safety, loudness calibration) and `src/creation/timbre-engine.js` (28 3-layer pop archetypes, 8 semantic layers, 5 polish targets).
3. Register `design_timbre`, `layer_timbre`, `polish_timbre`, `inspect_timbre`, and `pop_timbre` prompt in `mcp/server.mjs` with worker-thread isolation in `mcp/node-adapter.mjs` / `mcp/render-worker.mjs` and strict zero-`Synth` fallback in `mcp/cloud-worker.mjs`.

**Tech Stack:** Plain ES Modules (Node 22+), Web Audio / AudioWorklet DSP, `@modelcontextprotocol/server` v2.2.0, `zod` v4, `node:test`, `node:worker_threads`, Cloudflare Workers / Wrangler 4.133.0.

**Spec:** `docs/superpowers/specs/2026-12-02-pop-timbre-dsp-design.md`

## Global Constraints
1. `src/dsp/*` and `src/creation/*` MUST remain pure ES modules: zero `Math.random()`, zero DOM (`window`/`document`), zero Node built-ins (`fs`, `path`, `node:zlib`, `process`). `src/creation/timbre-analysis.js` MUST NOT import `tools/analyze.mjs` or `tools/png.mjs`.
2. DSP audio path MUST have zero per-block heap allocations (pre-allocate all `Float64Array` / `Uint8Array` / scalar fields in constructors; pass numeric inputs via fields, not double arguments across non-inlined calls).
3. Wavetables total memory MUST stay `< 16 MB` and total generation `< 300 ms` (`wavetableStats()`).
4. Existing 100 factory presets (`PRESETS.length === 100`), `project v1.0.0` strict schema, existing 39/40 MCP tools, and `generate_jam` / `compose_music` stay 100% backward-compatible. When `eq.air === 0` and `eq.bassmono === 0`, EQ output MUST be bit-identical and skipped at ~zero CPU cost.
5. `eq.air` and `eq.bassmono` MUST stay finite, alias-clean, and click-free across `16 kHz` to `192 kHz` (`compat` test suite).
6. Cloudflare Worker (`mcp/cloud-worker.mjs`) MUST NEVER instantiate `Synth` or wavetables on the Worker.
7. Every implementer subagent MUST NOT spawn subagents or reviewers.

## Review Focus
1. **Zero drift on existing patches:** With `eq.air = 0` and `eq.bassmono = 0`, rendering `Aurora Pad` and `Moonlit Suitcase` produces bit-identical samples to bypassed defaults (Task 2).
2. **Extreme sample-rate safety (`16 kHz` / `192 kHz`):** `eq.air` (12 kHz shelf clamped to `0.42·fs`, 4.5 kHz HPF clamped to `0.35·fs`) and `eq.bassmono` (140 Hz crossover clamped to `0.25·fs`) produce finite, non-aliasing, non-clipping audio (Task 2).
3. **Engine slot conflict policy:** `layer_timbre` auto-selects first free compatible slot; when all compatible slots are occupied, `overwrite: false` throws `ENGINE_SLOT_BUSY` and `overwrite: true` cleanly replaces the primary slot (Task 4).
4. **3 dB loudness reference parity:** `inspect_timbre` (default `useTrackEvents: false`) and `calibratePatchLoudness` produce identical LUFS/metrics whether given a standalone `patch` or a `createProject()` track (`master.volume = -6`), while `useTrackEvents: true` reflects the track's own events and gain (Task 3 & Task 5).
5. **Zero-`Synth` Cloudflare isolation:** Calling `cloud-worker.mjs` for all 4 new tools succeeds with `timbreInspection: 'static'`, `mode: 'static'`, `calibration.mode === 'analytical-fallback'`, and `wavetableStats().generated === 0` (Task 5).

---

### Task 1: DSP Wavetables Upgrade (`airChoir`, `silkBell`, `modernSaw`, `popBrass`)
**Files:**
- Modify: `src/dsp/params.js`
- Modify: `src/dsp/engines/wavetables.js`
- Modify: `src/demo/moods.js`
- Create: `mcp/test/timbre-dsp.test.mjs`
**Interfaces:**
- Produces: `WAVETABLES` (14 entries, indices `0..9` unchanged, `10..13` = `airChoir`, `silkBell`, `modernSaw`, `popBrass`).
- [ ] Write failing test in `mcp/test/timbre-dsp.test.mjs`
- [ ] Run `node --test mcp/test/timbre-dsp.test.mjs` and confirm FAIL
- [ ] Implement 4 spectral generators + `WAVETABLES`/`WAVETABLE_LABELS`/`DEFS`/`WAVETABLE_REF_HZ`/`BRIGHT_TABLES`
- [ ] Verify `node --test mcp/test/timbre-dsp.test.mjs` and `node tools/test.mjs --only purity,params,engines` PASS
- [ ] Commit `feat(dsp): add four pop-production wavetables (airChoir, silkBell, modernSaw, popBrass)`

### Task 2: DSP Mastering Polish (`eq.air`, `eq.bassmono`) + UI / ParamHelp / Count Sync
**Files:**
- Modify: `src/dsp/params.js`
- Modify: `src/dsp/fx/eq.js`
- Modify: `src/dsp/fx/fxchain.js`
- Modify: `src/ui/app/panelFx.js`
- Modify: `src/ui/app/paramHelp.js`
- Modify: `mcp/test/creation.test.mjs`
- Modify: `mcp/test/timbre-dsp.test.mjs`
**Interfaces:**
- Produces: `eq.air` (`0..1`, def `0`, `group: 'eq'`), `eq.bassmono` (`0..1`, def `0`, `group: 'eq'`), `PARAMS.length === 237`.
- [ ] Add failing tests to `mcp/test/timbre-dsp.test.mjs` (bit-identity at 0, 16–192 kHz stability, >10 kHz boost vs 2.5–5 kHz harsh control, 80 Hz Side collapse vs 4 kHz Side preservation)
- [ ] Run test and confirm FAIL
- [ ] Implement zero-allocation `eq.air` & `eq.bassmono` in `eq.js`, `fxchain.js`, `panelFx.js`, `paramHelp.js`, and update `creation.test.mjs`
- [ ] Verify `node --test mcp/test/timbre-dsp.test.mjs`, `node --test mcp/test/creation.test.mjs`, and `node tools/test.mjs --only purity,params,fx,synth,ui,compat` PASS
- [ ] Commit `feat(dsp): add eq.air sheen and eq.bassmono low-end tightener with UI sync`

### Task 3: Pure-JS Acoustic & Structural Timbre Analysis (`src/creation/timbre-analysis.js`)
**Files:**
- Create: `src/creation/timbre-analysis.js`
- Create: `mcp/test/timbre-analysis.test.mjs`
**Interfaces:**
- Produces: `analyzeTimbreAudio(L, R, sr, opts)`, `inspectTimbreStatic(patch, opts)`, `inspectTimbreAcoustic(patch, opts)`, `calibratePatchLoudness(patch, opts)`.
- [ ] Write failing test `mcp/test/timbre-analysis.test.mjs`
- [ ] Run test and confirm FAIL
- [ ] Implement pure-JS `src/creation/timbre-analysis.js` (zero imports from `tools/analyze.mjs` or `png.mjs`)
- [ ] Verify `node --test mcp/test/timbre-analysis.test.mjs` and `node tools/test.mjs --only purity` PASS
- [ ] Commit `feat(creation): add pure-JS acoustic and static timbre inspection and loudness calibration`

### Task 4: Pop Timbre Design, Layering & Polishing Engine (`src/creation/timbre-engine.js`)
**Files:**
- Create: `src/creation/timbre-engine.js`
- Modify: `src/creation/compose.js`
- Create: `mcp/test/timbre-engine.test.mjs`
**Interfaces:**
- Consumes: `src/creation/timbre-analysis.js`, `src/creation/compose.js` (`applyPhrase`), `src/creation/project.js`, `src/demo/generator.js` (`makeRng`).
- Produces: `TIMBRE_STYLES` (13), `TIMBRE_ARCHETYPES` (28), `TIMBRE_LAYERS` (8), `POLISH_TARGETS` (5), `designTimbre`, `layerTimbre`, `polishTimbre`, `timbreCatalog`.
- [ ] Write failing test `mcp/test/timbre-engine.test.mjs`
- [ ] Run test and confirm FAIL
- [ ] Implement `src/creation/timbre-engine.js` and merge `timbreCatalog()` into `compose.js` `catalog()`
- [ ] Verify `node --test mcp/test/timbre-engine.test.mjs` PASS
- [ ] Commit `feat(creation): add 28-archetype pop timbre designer, semantic layerer, and mix polisher`

### Task 5: MCP Tools, Schemas, Worker Isolation, Cloudflare Compatibility & Docs
**Files:**
- Modify: `mcp/schemas.mjs`
- Modify: `mcp/render-worker.mjs`
- Modify: `mcp/node-adapter.mjs`
- Modify: `mcp/cloud-worker.mjs`
- Modify: `mcp/server.mjs`
- Modify: `docs/mcp/MCP.md`
- Create: `mcp/test/timbre-mcp.test.mjs`
**Interfaces:**
- Consumes: `src/creation/timbre-engine.js`, `src/creation/timbre-analysis.js`.
- Produces: MCP tools `design_timbre`, `layer_timbre`, `polish_timbre`, `inspect_timbre`, prompt `pop_timbre`, `get_capabilities().timbreInspection`.
- [ ] Write failing test `mcp/test/timbre-mcp.test.mjs`
- [ ] Run test and confirm FAIL
- [ ] Implement schemas, worker modes, node/cloud adapters, server tools/prompt, and `docs/mcp/MCP.md`
- [ ] Verify `npm run test:mcp`, `npm run build`, and `npx wrangler@4.133.0 deploy --config wrangler.mcp.jsonc --dry-run` PASS
- [ ] Commit `feat(mcp): expose pop timbre design, layering, polish and acoustic inspection tools`
