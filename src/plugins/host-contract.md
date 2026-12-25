# Plugin host contract

`src/plugins/` loads real WebCLAP (`wclap`) and Web Audio Modules 2 (`wam`) plugins into the rack. Zero dependencies, no bundler, runs under the GitHub
Pages prefix `/d-w-b/`. This file is the contract between the host and its callers (the rack shim in `src/rack/audio/adapters/plugin.js`, the UI,
tests). Code is the reference where this file and the code differ; `tests/plugin-host.test.js` and `scripts/plugin-qa.py` pin everything below.

## Entry points (`src/plugins/index.js`)

| export | meaning |
|---|---|
| `loadPlugin(descriptor, {context, signal?, confirm?, timeoutMs?, midi?, deviceId?, ...})` | resolves a `PluginInstance` or a `PlaceholderInstance`. Rejects **only** with an `AbortError` when `signal` aborts. |
| `createPluginLoader(defaults)` | binds `confirm`, `registry` ... once; the result is the `services.loadPlugin(device.plugin, {context, midi, deviceId})` function the rack runtime calls. |
| `listPlugins({adapter?, kind?, includeDevOnly?, includeUnsupported?})` | bundled catalogue entries with a resolved `assetUrl`. Default: every entry except `dev-only` ones, `unsupported` entries included (the rack's host fronts list them and say why they cannot run); `includeUnsupported:false` gives `status:'ok'` only. |
| `getPluginInfo(id)` | one entry (any status) or `null`. |
| `clearPluginCaches()` | drop compiled modules and imported SDKs (tests). Running instances are unaffected. |
| `PluginError` (`.code`), `LIMITS`, `PlaceholderInstance`, `PluginRegistry`, `validateRegistry`, `sha256Hex`, `decideTrust`, `wamWarning`, `buildParameterPanel`, `mountParameterPanel` | helpers re-exported for tests and UI. |

Wiring: `new RackRuntime({context, services: {loadPlugin: createPluginLoader({confirm})}})`.

### Descriptor

`device.plugin` from rack state: `{adapter:'wclap'|'wam', pluginId, version, assetSha256, state?: base64}`. A bundled plugin is found by `pluginId`;
`assetSha256`, when present and different from the catalogue's hash, rejects with `hash-mismatch` (a project saved with another build is never
silently run with a different binary; the user gets a placeholder that keeps the saved state).

User-supplied sources (not representable in rack state v1, whose `plugin` has strict keys; WS-A would have to extend it): `{adapter, url}` or
`{adapter, file:{name, bytes:Uint8Array}}`, plus `pluginId` when a WCLAP module holds more than one plugin and optionally `kind:'effect'|'instrument'`.

### Catalogue (`registry.json`)

16 entries: 14 `ok`, 2 `unsupported` (signalsmith note-effect plugins that have no audio port). Per entry: `id, adapter, kind, name, vendor, version, url (relative
to src/plugins/), sha256, bytes, license (SPDX), licenseEvidence, source, status, reason?, offlineRender?`. `runtime.wamSdk` pins the WAM SDK.
`status:'dev-only'` entries are hidden from `listPlugins()` and refuse to load unless `loadPlugin(..., {allowDevOnly:true})`; this is the switch used when
redistribution rights are not established (see `THIRD-PARTY-NOTICES.md`). Urls are resolved against `import.meta.url`, so the prefix does not matter;
absolute, protocol-relative, `..`, backslash, control-character and over-200-character paths are rejected.

## Security model

1. **Every fetched bundled asset is hashed with `crypto.subtle` (SHA-256) before it is compiled or imported.** A mismatch rejects with `hash-mismatch`;
   nothing from that fetch executes. The hash is of the bytes that are then used (`fetchVerified` returns the verified buffer).
2. **Trust policy** (`trust.js`):
   - bundled + hash-pinned: loads silently;
   - user WCLAP (file or url): allowed without a prompt because it is sandboxed wasm. The module is scanned (`wasm-scan.js`): the only imports allowed are `env.memory` and
     the `wasi_snapshot_preview1` functions in `WASI_ALLOWED` (all no-I/O stubs; no network, no filesystem; anything else rejects with `unsupported`), size caps (16 MiB wasm, 32 MiB
     download, 128 MiB memory ceiling = 2048 pages, declared max clamped), then its init code runs in a throwaway Worker (`inspectWclap`) with a
     timeout so an infinite init loop cannot hang the page;
   - user WAM (file or url): **runs arbitrary JavaScript with full page privileges** (it is not sandboxed). `confirm(warning, details)` must return
     `true` (it may be async) or the load ends with `untrusted` (placeholder). With no `confirm` callback the answer is no. The warning text names
     the origin and says that the code can read and change the page. A file is imported from a blob URL (revoked on dispose). A user url must be `https:`, `blob:`, or `http:` on
     loopback (no `data:`, `file:`, `javascript:`, `ftp:`); the SDK itself is still the pinned, verified copy.
3. **Known gap, WAM bundled plugins:** after the hash is verified the module is loaded with `import(url)` (the Burns bundles find their sibling
   worklet files via `import.meta.url`, so a blob re-import is impossible). A server that serves different bytes the second time would not be caught.
   Same-origin static hosting on Pages makes this a documented, accepted gap; the first fetch is cached by the browser's HTTP cache.
4. Tar bundles (`.wclap.tar.gz`): `safeTarPath` rejects absolute, `..`, backslash, NUL and over-long paths; at most 256 entries and 32 MiB decompressed
   (gzip-bomb guard); a link, device or other special entry rejects the whole bundle (`bad-bundle`); only regular files, directories and pax/GNU long-name metadata are accepted.
5. The WCLAP processor is fail-safe: a trap or a thrown error inside the plugin marks the instance failed (`status.state==='failed'`, an `'error'` event) and the
   node then passes audio through (effects) or is silent (instruments); the page and the rest of the rack keep running. Output is sanitised (non-finite becomes 0, clamped to ±256). A `process()` that never returns
   (an infinite loop in plugin code) cannot be stopped; that is a limit of AudioWorklets and is accepted.
6. COI (cross-origin isolation) is **not used and not needed**. The worklet instantiates its own memory; the compiled `WebAssembly.Module` is
   structured-cloned. No `SharedArrayBuffer`, no service worker, no extra headers. `scripts/plugin-qa.py --mode coi` runs the full suite on a page
   served with COOP/COEP and gets the same result, so enabling COI later breaks nothing. Entries with `needsIsolation:true` would refuse to load
   on a non-isolated page (`needs-isolation`); none exist today.

## Failure model

`loadPlugin` never throws into the rack. On any failure it resolves a **PlaceholderInstance**:

- effect: audio passes through unchanged (a `GainNode`, gain 1); instrument: silent (gain 0);
- `status = {state:'placeholder', code, reason, warnings}` and the instance emits `'status'` and `'error'`;
- the saved state blob is kept verbatim (`saveState()` returns exactly what the project held) so saving the project does not lose the settings;
- `retryable` / `await placeholder.retry()` runs the load again and **resolves a new instance**; the caller swaps it in (the placeholder is not mutated);
- `createGui` shows the reason and a retry button.

Codes: `bad-descriptor, not-found, unsupported, hash-mismatch, fetch-failed, too-large, bad-module, bad-bundle, untrusted, timeout, aborted, bad-state,
failed, disposed, needs-isolation, unavailable, user-plugin` (`user-plugin`: a saved `url:` / `file:` plugin, which the project cannot re-fetch). Load deadline `LIMITS.loadTimeoutMs` (20 s, override with `timeoutMs`). `signal.abort()` rejects
with `AbortError` and releases everything created so far (nodes disconnected, workers terminated, blob URLs revoked).

## PluginInstance

Common members (WCLAP, WAM and placeholder; `contract` version `CONTRACT_VERSION = 1`):

```
format 'wclap'|'wam'|'placeholder'    id    name    vendor    version    kind 'effect'|'instrument'
node            AudioNode: connect it from/to the rack ports. Effects: audio in -> out. Instruments: out only.
status          {state:'loading'|'ready'|'placeholder'|'failed'|'disposed', code, reason, warnings[]}
params          [{id:String, name, module?, min, max, default, stepped, enum?:[{value,label}], automatable, hidden?}]
latencySamples  number (WCLAP: the plugin's own latency extension; WAM: hint, see below)
on(type, fn) -> unsubscribe     off(type, fn)      types: 'status' 'params' 'state' 'latency' 'gui' 'error'
setParam(id, value, t?)  getParam(id)  await refreshParams()
send(bytes, t?)  noteOn(...)  noteOff(...)  allNotesOff(t?)      MIDI; `t` = context time in seconds (see timing)
saveState() -> Uint8Array       await refreshState() -> Uint8Array       await loadState(bytes) -> boolean
createGui(container, size?) -> Promise<handle>      destroyGui()      await parameterPanel()
await sync()    await settle()    dispose()   (idempotent, synchronous)   await release()   (dispose + wait until the processor is gone)
```

**Parameter ids are strings.** WCLAP `clap_id` (uint32) becomes `String(clapId)`; WAM ids are the plugin's own strings.
`setParam` clamps to `[min,max]`, ignores non-finite values and unknown ids (returns `false`).

**MIDI.** `send` accepts `[status,d1,d2]`, `{status,d1,d2}`, `{key, velocity(0..1), channel}` or a bare key number; channel messages 0x80..0xEF only
(no sysex). WCLAP: note on/off/choke become CLAP note events, CC/pitch bend/aftertouch become `clap_event_midi`. WAM: `wam-midi` events. A velocity-0 note-on
is a note-off for WCLAP (the WAM gets the bytes as sent; the host's held-note tracker treats it as a release). `allNotesOff` releases **every channel** that has a held note (note-off for each tracked note, then CC 123 on each involved channel).

**State.** `saveState()` is synchronous and returns the last **cached** blob; the plugin's own state call is asynchronous (a worklet round trip). A caller
that must save the live state (project save, export) does `await instance.refreshState()` first. The rack shim currently calls `saveState()` only
(WS-D change request). The blob is the plugin's own opaque state (WCLAP `clap_plugin_state` bytes; WAM `getState()` JSON), at most 1 MiB. The rack's
base64 limit `RACK_LIMITS.maxPluginState` is 128 K characters, which is lower. `loadState(bytes)` resolves `true` when the plugin accepted the blob (the cached state and parameter values are then refreshed from the plugin), `false` when the plugin
has no state or refuses it, and throws `PluginError('bad-state')` for a blob over the cap or (WAM) not valid JSON. After a failed load the cache is unchanged, and the shim should
keep its original blob instead of overwriting it with `saveState()`.

**GUI.** `createGui(container, {width,height}?)` resolves `handle = {kind, size, destroy()}`:
- `kind:'webview'` (WCLAP with `clap.webview/3`): sandboxed `<iframe sandbox="allow-scripts">` that serves the plugin's bundle files through a `postMessage`
  bridge (no network, size/rate limited: 1 MiB per message, 400 messages per second);
- `kind:'wam'`: the plugin's own `createGui()` element;
- `kind:'parameters'`: the **automatic parameter panel** used whenever the plugin has no GUI (or its GUI failed). Sliders, stepped selects and toggles from
  `params`, live-updating from `'params'` events.
  A second `createGui` while one is mounted tears down the first (no overlap); `destroyGui()` is safe at any time, also during a pending create.

**Dispose.** `dispose()` disconnects the node, tells the processor to stop (`process` returns `false` so the worklet node can be collected), terminates
inspection workers and revokes blob URLs. QA S8 loads and disposes a plugin 20 times and sees 0 retained nodes and less than 0.05 MiB heap growth
(realtime context; an `OfflineAudioContext` that never renders retains its nodes by design, that is a browser property).

## Timing

- **Realtime:** `t` is an `AudioContext.currentTime`-based second value. Events are queued and land on the exact sample.
- **WCLAP:** each quantum the processor splits its `process()` calls at the frames of the queued events (`MAX_SPLITS = 32` per quantum; beyond that the rest
  go along with in-call time offsets). Result: parameter changes and notes land on the exact stamped sample for plugins that apply all events at the start
  of a call too. Measured offsets are 0 samples at render quantum 128, 256, 1024 and 4096.
- **WAM:** the SDK's parameter manager *interpolates to a stamped value from the previous event on that parameter*. A lone future event would therefore be
  a long ramp. `setParam(id, v, t)` emits an anchor event (the previous value) one sample earlier, so the change is a step at `t`; `{ramp:true}` keeps the SDK's ramp.
- **Offline rendering (important).** On an `OfflineAudioContext`, a message posted from the main thread **before `startRendering()`** may be processed after
  block 0, or even after the whole render. Deterministic render recipe:
  ```js
  ctx.suspend(0).then(async () => { instance.setParam('1', 0.5, 0); instance.noteOn({key: 60, velocity: 0.8}, 0); await instance.sync(); ctx.resume(); });
  await ctx.startRendering();
  ```
  `sync()` is a round trip through the processor (WCLAP: `diag()`; WAM: a parameter RPC; placeholder/base: no-op), so everything posted before it has
  been delivered when it resolves. A live `AudioContext` needs none of this.
- **Latency.** WCLAP: the plugin's `latency` extension (Signalsmith limiter 882 samples, crunch 32, the rest 0), re-read after `activate` and on `latency.changed`; the
  rack shim exposes it as `latencySamples`. WAM: `getCompensationDelay()` is used when plausible. The Burns plugins return 128 where the SDK says
  *seconds*; hints over 1 s are ignored with a warning and `latencySamples` stays 0.
- Every WAM RPC (`getState`, `setState`, `getParameterInfo`, ...) never rejects in the SDK, so the host wraps each in a 5 s timeout.

## Limits (`limits.js`, all enforced)

wasm module 16 MiB; fetched asset 32 MiB; WAM script 8 MiB; tar 256 entries, 16 MiB per file, 32 MiB decompressed, paths up to 200 characters; linear memory 2048
pages (128 MiB); saved state 1 MiB; 512 parameters; 64 plugins per module; scheduled-event queue 4096 per processor, 1024 events per message, 16384 in flight;
64 plugin-emitted events per block; webview message 1 MiB and 400 per second; activate `max_frames` 1024 (larger render quanta are chunked); load deadline 20 s;
init inspection 8 s; plugin-supplied strings 4096 bytes.

## Known limits

- A hostile WCLAP that loops forever inside `process()` blocks its worklet thread; the page survives, audio of that context stalls. Not preventable.
- A module whose memory export has no declared maximum is monitored, not hard-capped (growth is checked after each call).
- The verify-then-`import(url)` gap for bundled WAMs (security model, item 3).
- Burns synth101 produces silence on an `OfflineAudioContext` (registry `offlineRender:false`); it renders correctly on a realtime context.
- Burns bundles are webpack `eval` builds. A future Content-Security-Policy would need `unsafe-eval` for them.
- Burns bundles print "DelayNode constructor()" to the console (third-party noise).
- Rack state v1 cannot store a user url/file plugin (it keeps `url:<name>` / `file:<name>` and a hash, so after a reload the unit is a placeholder with code `user-plugin` until the URL or file is chosen again), and its 128 K base64 state cap is lower than the host's 1 MiB.
- A WAM's own `destroy()` is plugin code: Burns synth101 never stops its oscillators. `WamInstance.release()` therefore stops and disconnects every Web Audio node the plugin object holds (`releasePluginNodes`); a node the plugin keeps in a closure (synth101's looping noise source and its gain) cannot be reached and stays alive: one source + one gain per load.
- The rack's Export unit renders the RACK (`src/rack/audio/offline.js`, driven by `src/rack/app/export-host.js`): the project through the cables, effect units, patchbay and plug-in hosts, using the offline recipe above (MIDI posted inside a `suspend`, `await instance.sync()`, `resume`). A plug-in flagged `offlineRender:false` in `registry.json` is not loaded for the render and is reported to the user (warning, not a silent drop). The project-only renders (Studio Export WAV, bundle render, standalone Export page) are unchanged. `scripts/rack-export-qa.py` compares the file with a live capture; the host's own offline path is also exercised by `scripts/plugin-qa.py` and `scripts/rack-integration-qa.py`.
- A `.wasm` / `.wclap` FILE chosen with the File key must hold one plugin (the descriptor cannot pick one of several: "The module contains 2 plugins; the descriptor must name one"). Bundled entries name theirs.

## What the shim should change (requests to the rack owner)

1. `await instance.refreshState?.()` before `saveState()` when saving. (Done: `adapter.refreshState()` exists and the page calls it, then `PluginController.persistAll()`, before export/flush/replace and on a timer; see `src/rack/app/persist.js`.)
2. Show `instance.status.state==='placeholder'` (the shim reports `ready` for any loaded instance today) and offer `placeholder.retry()`; swap the result in.
3. Keep the original blob when `loadState` returns `false`.
4. `setParam` has no time argument in the shim; timed automation needs `adapter.instance.setParam(id, v, t)`.
5. When `createGui` resolves `kind:'parameters'` it is the automatic panel, not a native plugin GUI.
