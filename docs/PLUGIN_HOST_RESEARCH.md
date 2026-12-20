# Plugin host research: WebCLAP (WCLAP) + WAM 2 in dæwæb

Status: **wired** (WS-E2, 2026-12-16). `src/plugins/index.js` exports `loadPlugin` / `createPluginLoader` / `listPlugins` / `getPluginInfo`; `createPluginLoader({confirm})` is what the rack adapter shim `src/rack/audio/adapters/plugin.js` receives as `services.loadPlugin`. The contract, trust policy, limits and failure model are in `src/plugins/host-contract.md`; licences in the root `THIRD-PARTY-NOTICES.md`. Sections 1-12 below are the research record and are kept as written, with the corrections marked **(WS-E2)**. Pairs with `PLUGIN_STRATEGY.md` (adapter boundaries, qualification gates) and `PLUGIN_CRT_SPEC.md` (editor lifecycle). Written 2026-12-16. Every claim is either (V) executed/verified in this repo, (S) read from a pinned source, or marked **UNVERIFIED**.

Style: short on purpose. Exact names, versions, hashes kept.

## 0. Verdicts

1. **Load real plugins in-browser: YES, with no cross-origin isolation.** Headless Chromium 158 on a page with `crossOriginIsolated=false` and `typeof SharedArrayBuffer === 'undefined'` (the GitHub Pages condition) ran, inside an `AudioWorklet`: 2 own plugins, Clack gain + polysynth, Signalsmith Basics chorus + reverb (+ its webview UI), and the Signalsmith C++ example synth; plus 2 real WAM 2 plugins through the real SDK. (V) `scripts/plugin-research/browser-qa.mjs`: 59/59 without isolation, 59/59 with `COI=1`. The Node probe `wclap-probe.mjs` loads all 4 prebuilt modules (12 plugins: Clack 2, Signalsmith Basics 6, Signalsmith C++ 4) + the 2 own plugins: 126/126.
2. **Do not enable isolation by default.** Needed only for WCLAPs that start threads (wasi-threads) or for passing shared memory between threads. None of the vendored plugins needs it. Fallback plan (verified): section 10.
3. **Write our own WCLAP host (done: ~380 lines JS, zero deps).** The reference hosts (`browser-test-host`, `wclap-host-js`) have **no LICENSE file** (all rights reserved by default) and depend on a ~3 MB C++ `host.wasm` + CBOR. Use them as design reference only (section 6).
4. **WAM 2: use the real `@webaudiomodules/sdk` 0.0.12 bundle (vendored).** Works off-the-shelf in realtime; GUI lifecycle verified. Caveat: some WAMs (Burns Synth-101) only produce sound in a realtime `AudioContext`, not `OfflineAudioContext` (V, section 11).
6. **(WS-E2) Result of wiring it.** `scripts/plugin-qa.py` drives the real rack (`RackRuntime` + the real shim + `createDefaultRack()`) with every catalogue plugin: Chromium 278/278 on a plain page, 278/278 under the `/d-w-b/` prefix and 278/278 with COOP/COEP (834 total); Firefox 144 headless 260 passed, 0 failed, 8 skipped (see section 13). Node tests: 63 new `tests/plugin-*.test.js` (all pass); `npm test` 664/664. COI stays OFF and is not needed. Redistribution of the Burns plugins and the WAM SDK rests on package metadata only: see section 13.
5. **License traps:** SDK has an MPL-2.0 RingBuffer file; Burns plugins are "MIT" only per npm `package.json` (no LICENSE file in repo); Signalsmith C++ examples are BSL-1.0. All kept with notices (section 7).

## 1. Method / environment

- Node 22, clang 18.1.3 + wasm-ld 18 (`--target=wasm32`), Playwright Chromium 158.0.8127.88 headless. `raw.githubusercontent.com`, `registry.npmjs.org`, `cdn.jsdelivr.net`, `data.jsdelivr.com` reachable; `github.com` HTML and `api.github.com` are 403 (use raw/jsdelivr/MCP).
- Vendored binaries were re-downloaded from the pinned commit/version and hash-compared after the fact (V).
- Not tested: Safari/iOS, Android, real speakers/latency (headless has no audio device; offline renders and an analyser node were used). **(WS-E2)** Firefox 144 headless was tested for the production host (section 13); WebKit could not start here (host libraries missing).

## 2. WCLAP ABI summary

Source (S): `https://raw.githubusercontent.com/WebCLAP/.github/main/profile/README.md`; CLAP 1.2.11 headers (tag commit `e0657772aac32bb40ab383d9bc2e342ee77aab6a`).

A WCLAP = a CLAP plugin module compiled to WebAssembly. Module rules:

| rule | detail |
|---|---|
| `clap_entry` | exported global = integer address of `clap_plugin_entry`. Check the integer type: `i32` = wasm32 (only supported), `i64` = wasm64 (no host supports it). Host rejects bigint. |
| memory | imports memory (**must be shared**) OR exports memory (may be shared). If both: ignore the export. |
| table | exports **exactly one** function table, growable. Host grows it to inject its callbacks (`WebAssembly.Table.set` needs real wasm functions, see forwarding trick below). Link with `--growable-table`. |
| allocator | exports `malloc(size_t)` or `cabi_realloc` (component-style). Host uses it to pass strings/structs in. |
| WASI | optional `wasi_snapshot_preview1`. Hosts should provide it. Logging = fd 1/2. Bundle dir should appear in the WASI FS root `/` and its path is passed to `entry.init()`. |
| reactor | if `_initialize` exported, call it once before reading `clap_entry` (as-clap sets the global there). |
| threads | optional wasi-threads, needs `SharedArrayBuffer` => cross-origin isolation. |
| distribution | single `*.wclap.wasm` (serve as `application/wasm`) or bundle `*.wclap.tar.gz` containing `module.wasm` + any files (webview HTML). Don't sniff, use extension (magic `00 61 73 6D` wasm, `1F 8B` gzip). |
| GUI | `clap.webview/3` (draft, since CLAP 1.2.7): plugin supplies a start URI (`get_uri`), file bytes (`get_resource`), and message passing (`receive` plugin side, host ext `send`). Optional `clap.gui` with `CLAP_WINDOW_API_WEBVIEW = "webview"` for show/hide/size. |

### 2.1 wasm32 CLAP struct layout (V: `layout-check.c` compiles with `_Static_assert`s, "LAYOUT-OK")

Sizes (bytes): `clap_version` 12; `clap_plugin_entry` 24 (init@12, deinit@16, get_factory@20); `clap_plugin_factory` 12; `clap_plugin_descriptor` 48 (id@12, features@44); `clap_plugin` 48 (init@8 destroy@12 activate@16 deactivate@20 start_processing@24 stop_processing@28 reset@32 process@36 get_extension@40 on_main_thread@44); `clap_host` 48 (host_data@12, get_extension@32, request_callback@44); `clap_process` 40 (frames_count@8 transport@12 audio_inputs@16 audio_outputs@20 in_cnt@24 out_cnt@28 in_events@32 out_events@36); `clap_audio_buffer` 24 (channel_count@8 constant_mask@16); `clap_event_header` 16; `clap_event_note` 40 (velocity@32); `clap_event_param_value` 48 (value@40); `clap_event_midi` 24 (data@18); `clap_input_events` 12; `clap_output_events` 8; `clap_istream`/`clap_ostream` 8; `clap_param_info` 1320 (name@12 module@268 min@1296 default@1312); `clap_audio_port_info` 276 (flags@260 channel_count@264 port_type@268 in_place_pair@272); `clap_note_port_info` 268; `clap_plugin_state` 8; `clap_plugin_webview` 12; `clap_host_webview` 4.

Rules that bit us (V):
- All host callbacks (`clap_input_events.get`, `clap_output_events.try_push`, `clap_istream.read`, ...) receive the **struct pointer**, not a context. Read `ctx`/`host_data` out of the struct (first u32; `clap_host+12`).
- Host callbacks must be real wasm functions to go in the table: build a tiny forwarding wasm module that imports JS functions and re-exports them (this is what `wclap-host-js` `generate-forwarding-wasm.mjs` does; our core builds it inline).
- `clap_entry.clap_version` can be zero (as-clap): record, do not reject.
- `activate(sample_rate, min_frames >= 1, max_frames)`; `process` must return `CLAP_PROCESS_*` and the host must treat `SLEEP` as a hint only.
- Streams: plugins may not loop on partial `read` (Signalsmith/as-clap), so give full chunks where possible; the probe also tests 3-byte chunking with our own plugins.
- `get_extension` ids used by tested plugins: `clap.audio-ports`, `clap.note-ports`, `clap.params`, `clap.state`, `clap.latency`, `clap.tail`, `clap.webview/3`, `clap.gui`.

## 3. How a host runs a WCLAP inside an AudioWorklet (V in `src/plugins/wclap/`)

```
main thread                               AudioWorkletGlobalScope (1 processor = 1 plugin instance = 1 wasm instance)
-----------                               ------------------------------------------------------------
fetch .wasm / .tar.gz  -> bytes
inspectImports(bytes)  -> {memory{shared,initial,max}, wasi}
WebAssembly.compile -> Module   ---processorOptions(module, info, pluginId)--->  WclapModule.fromCompiled (sync ctor)
                                                                                  creates imported shared memory itself if needed
                                                                                  instantiate, grow table, install host fns
                                                                                  entry.init(path) -> get_factory -> create_plugin
                                                                                  plugin.init, activate(sampleRate,1,512), start_processing
                                  <---------------- {type:'ready', outCh,inCh} ---
node.schedule(...events)  ---------{type:'events', events[{time=ctxSeconds}]}-->  queue sorted by absolute frame
                                                                                  process(): drain events < f0+frames, time=frame-f0
                                                                                  plugin.process(); copy to outputs; return true
```

Facts that shaped it:
- **Never create the shared Memory on the main thread and post it** on a non-isolated page: `postMessage` of a shared `WebAssembly.Memory` throws `DataCloneError` (V, section 10). Instead the worklet creates `new WebAssembly.Memory({shared:true, initial, maximum})` itself (allowed without isolation, V). Works for single-threaded Signalsmith modules (`env.memory` import, shared, initial 2, max 32768 pages).
- `Module` objects (not instances) are structured-cloneable to the worklet, so compile once on the main thread, instantiate synchronously in the processor constructor (`new WebAssembly.Instance`). Async instantiate in the worklet would race with `process()`.
- `AudioWorkletGlobalScope` in the tested Chromium has no `TextEncoder`/`TextDecoder` and no `performance`: core carries fallbacks. `TextDecoder.decode` rejects `SharedArrayBuffer`-backed views: copy with `view.slice()` first (bit us in `fd_write`).
- Fixed `MAX_FRAMES = 512` scratch buffers (render quantum is 128; a larger `renderSizeHint` still fits up to 512; **beyond 512 frames/quantum UNVERIFIED**, process would need chunking).
- Output node: `numberOfOutputs: 1, outputChannelCount: [2]`; mono plugin output is copied to both channels; plugin outputs with >2 channels are truncated (UNVERIFIED for surround; sidechain/second input bus ignored).
- Memory growth: `memory.grow` detaches non-shared `ArrayBuffer`s; core re-reads `memory.buffer` for every DataView and keeps a pooled arena for event/audio scratch. 60 create/destroy cycles grow memory by 0 B (V).
- Exceptions: any trap marks the processor failed, posts `{type:'error'}`, and keeps `process()` returning `true` with silence. Never `return false` for a live plugin (node would be GC-able and silently die); only after `dispose`.

### 3.1 Events, params, notes (V)

Host-side event shape: `{type:'note_on'|'note_off'|'param'|'midi', time (AudioContext seconds), key, velocity, channel, id, value, bytes}`. Core converts to `clap_event_note` (type 0/1), `clap_event_param_value` (type 5), `clap_event_midi` (type 10), header `size/time/space_id/type/flags` and sorts by time. Plugin out-events (e.g. `CLAP_EVENT_NOTE_END`) come back as `{type:'out-events'}`.

**The host must sanitize events** (V: fuzz). 400 random events including `NaN`, out-of-range values, unknown param ids, bad keys/channels, unsorted times: unsanitized `NaN` reached the output of the gain plugin. `WclapPlugin.#sanitize` clamps to `[min,max]` from `clap_param_info`, drops NaN/unknown ids/bad keys, masks MIDI bytes, clamps time to the block, sorts, and counts dropped events. `trustEvents` flag exists to skip it for already-clean streams. Plugins must also be NaN-safe themselves (our `basics.c` is).

Param mapping: `params()` -> one entry per `clap.params` param: `{id, name, module, min, max, default, flags, stepped, value, text}` (`value` via `get_value`, `text` via `value_to_text`); `paramFromText` via the extension; automation = `param` event scheduled on the ctx clock, flags `CLAP_EVENT_IS_LIVE`. Events are written with `cookie = NULL` (CLAP params.h: the host may pass NULL and the plugin "must gracefully handle" it). Event type ids used: NOTE_ON 0, NOTE_OFF 1, NOTE_CHOKE 2, NOTE_END 3, PARAM_VALUE 5, MIDI 10 (checked against `events.h`).

### 3.2 State (V)

`clap.state.save` writes into a host `ostream`; `load` reads from an `istream` (host serves chunks). Both RPC'd through the port: `{type:'save'}` -> `{type:'state', bytes}`; `{type:'load', bytes}` -> `{type:'loaded', ok}`. Round trip with 3-byte chunks passes for our plugins. Third-party Signalsmith plugins accept short garbage state (informational, not a failure). `state_mark_dirty` -> `{type:'state-dirty'}`.

### 3.3 Latency / tail

`clap.latency.get()` => `latencySamples` for the PluginInstance contract. `latency_changed` host callback => `latency-changed` event; re-read and tell the rack runtime. All vendored plugins report 0 (V).

### 3.4 Webview GUI bridge (V, headless Chromium)

- Plugin side: `clap.webview/3.get_uri` returns e.g. `file:///plugin/html/index.html` (bundle path under the WASI root). `get_resource(path)` is optional; Signalsmith serves files straight from the bundle (probe checks both).
- Host side (`bundleToSrcdoc`): inline `<script src>`/`<link rel=stylesheet>`/`<img src>` from the bundle's files, then mount as `iframe.srcdoc` with `sandbox="allow-scripts"` (opaque origin; UI code cannot touch dæwæb). No service worker or file server needed, so it works under `/d-w-b/` and under COI.
- Messages: UI -> host `window.parent.postMessage(ArrayBuffer, '*')` -> `node.webviewSend(bytes)` -> `{type:'webview-receive'}` -> `clap_plugin_webview.receive`. Plugin -> UI: `clap_host_webview.send` -> `{type:'webview-message', bytes}` -> `iframe.contentWindow.postMessage(bytes, '*')`. Payload is CBOR in the Signalsmith UIs (bundled `cbor.min.js`).
- Verified end-to-end with Signalsmith Chorus: UI posted 8 messages, plugin replied 511 B parameter info, UI drew 4 dials, a real mouse drag changed `mix` "60%" -> "100%" and the plugin parameter changed.
- Reference host uses a **page-proxy service worker** (`page-proxy-service-worker.js`) instead of srcdoc, so UIs get a real origin path. Needed only if a UI uses relative `fetch`/`import`/`new Worker` of bundle files. UNVERIFIED which UIs do. `srcdoc` is our default; keep the SW proxy as plan B.
- `clap.gui` `create/set_scale/show/hide` calls: core calls `setWebviewOpen(open)` only (UNVERIFIED whether some plugin waits for `clap.gui.create` before serving its URI; the two tested bundles do not).

## 4. WAM 2 summary (S + V)

Packages: `@webaudiomodules/api` 2.0.0-alpha.6 (MIT, types), `@webaudiomodules/sdk` 0.0.12 (package.json MIT; MPL-2.0 `RingBuffer_LICENSE.txt`), `@webaudiomodules/sdk-parammgr` 0.0.13 (not needed unless a plugin needs it). SDK head `d425ee7ec0479b2a2ee0940374242356997b8ba6` ("0.0.12", 2024-07-26). The npm `dist/index.js` is an esbuild ESM bundle with no further imports: vendored as-is, no bundler.

Host lifecycle (V, `harness.html` `wamOffline/wamRealtime/wamGui`):

```js
import { initializeWamHost } from '/src/plugins/assets/wam/sdk/index.js';
const [hostGroupId, hostGroupKey] = await initializeWamHost(audioContext);     // once per context; adds WamEnv + WamGroup via blob-URL AudioWorklet modules
const { default: WAM } = await import('/src/plugins/assets/wam/burns-delay/index.js'); // module whose default export is the WebAudioModule class
const wam = await WAM.createInstance(hostGroupId, audioContext, initialState?);// reads ./descriptor.json beside the module (V)
const node = wam.audioNode;                                                     // WamNode extends AudioWorkletNode
```

| need | API (V unless noted) |
|---|---|
| params | `await node.getParameterInfo()` -> `Record<id, {id,label,type:'float'|'int'|'boolean'|'choice',defaultValue,minValue,maxValue,discreteStep,exponent,choices,units}>` (api `types.d.ts`); `await node.getParameterValues(normalized?, ...ids)` -> `Record<id,{id,value,normalized}>`; `await node.setParameterValues({id:{id,value,normalized}})` |
| automation / notes | `node.scheduleEvents(...events)` with `time` on the AudioContext clock: `{type:'wam-automation', data:{id,value,normalized}, time}`, `{type:'wam-midi', data:{bytes:[0x90,key,vel]}, time}` (also wam-sysex/wam-mpe/wam-osc/wam-transport/wam-info per api). `node.clearEvents()`. **UNVERIFIED** that `time` in the past plays immediately for every plugin |
| MIDI/event routing | `node.connectEvents(otherWamNodeId)` for wam->wam (UNVERIFIED in rack); we schedule events ourselves |
| state | `await node.getState()` -> JSON-serializable; `await node.setState(state)` (or pass to `createInstance`). Store as UTF-8 JSON bytes for the `saveState()->Uint8Array` contract |
| latency | `await node.getCompensationDelay()` (seconds; SDK comment "Compensation delay hint in seconds"; `WamProcessor` default `_compensationDelay = 0`) -> `latencySamples = round(x*sampleRate)`. **(WS-E2) Measured: both Burns plugins return 128**, which would be 128 s, so the host ignores any hint over 1 s (warning on `status.warnings`, `latencySamples` 0) |
| GUI | `const el = await wam.createGui()` -> append to a container; `wam.destroyGui(el)`. **Not** the same as `node.destroy()`. Verified create -> destroy -> create again (new DOM each time, shadow DOM, 211 / 59 nodes, 18 / 6 canvases) and param still settable while the editor is closed |
| dispose | `node.destroy()` (+ `disconnect()`); GUI first |
| SAB | SDK uses SAB ring buffers when `SharedArrayBuffer` exists, else `postMessage`. Both paths work (V: tested w/o SAB; with COI `sab:"function"` also passes) |

Findings:
- Burns plugin bundles are **webpack dev-mode (`eval`) builds**: if dæwæb ever adds a CSP, `script-src` needs `'unsafe-eval'` for these (repo has no CSP today, V). Prefer plugins with production builds when choosing more.
- Their GUIs build inside a shadow DOM and size themselves (1264 x 220 / 235 in our test box); the rack must clip/scale this container, not rewrite it.
- **Offline-render limit (Chromium):** Burns Synth-101 notes are scheduled from the main thread against the live context clock; an `OfflineAudioContext` render (even with `suspend()/resume()` scheduling) is silent. **(WS-E2)** Firefox 144 renders it offline (held-note rms 0.09, silent after release); the registry flag `offlineRender:false` describes Chromium. Delay effect renders offline fine (tail rms 0.0134 after a burst). Realtime AudioContext: Synth-101 rms 0.19, note-off silent; Delay rms 0.66. So bounce/export of WAM instruments needs per-plugin qualification (or a realtime-capture bounce). WCLAP renders offline correctly (it is sample-accurate by construction).
- Community catalog (S): `https://www.webaudiomodules.com/community/plugins.json` (58 entries, HTTP 200 at research time). `wam-examples` repo: root MIT LICENSE but per-plugin package.json `UNLICENSED`/private -> not safe to vendor; too large for jsdelivr listing. `wam-community` npm 0.4.9 is 195 MB, no license field. Only Burns plugins vendored. More candidates need an individual license check (UNVERIFIED).

## 5. Recommended dæwæb architecture

Files (all dependency-free ES modules, no bundler; static paths work under `/d-w-b/`):

```
src/plugins/host-contract.md          DONE  PluginInstance contract, trust policy, failure model, timing rules
src/plugins/wclap/wclap-core.mjs      DONE  pure host: parse imports, WASI stubs, WclapModule, WclapPlugin (Node/Worker/Worklet safe)
src/plugins/wclap/wclap-processor.js  DONE  AudioWorkletProcessor 'wclap-processor'
src/plugins/wclap/wclap-node.mjs      DONE  main thread: fetchWasm/fetchBundle, inspectWclap, WclapNode, bundleToSrcdoc
src/plugins/wclap/wclap-host.js       DONE  (WS-E2) WclapNode -> PluginInstance
src/plugins/wam/wam-host.js           DONE  (WS-E2) WAM -> PluginInstance
src/plugins/registry.json (+registry.js) DONE (WS-E2) catalogue, replaces the planned catalog.json: id, adapter, kind, url, sha256, license, status
src/plugins/index.js                  DONE  (WS-E2) loadPlugin / createPluginLoader / listPlugins / getPluginInfo
src/plugins/{limits,hash,tar,wasm-scan,trust,instance,placeholder,panel}.js  DONE  (WS-E2)
```

`PluginInstance` mapping (contract from RACK_ARCHITECTURE.md section 5):

| member | WCLAP (`WclapNode`) | WAM 2 (`WamNode`) |
|---|---|---|
| `node` | the `WclapNode` itself (an `AudioWorkletNode`, 2 out; 1 in for effects, 0 in for instruments) | `wam.audioNode` |
| `inputs/outputs` | from `meta.audio.inputs/outputs` (channels, main flag) | descriptor `hasAudioInput/Output` (2 ch assumed, UNVERIFIED per plugin) |
| `params` | `meta.params` -> `{id,name,min,max,default,unit}` | `getParameterInfo()` |
| `setParam(id,v,t?)` | `schedule({type:'param', id, value:v, time:t ?? ctx.currentTime})` | `scheduleEvents({type:'wam-automation', data:{id,value,normalized:false}, time})` |
| `getParam(id)` | cache of the last `setParam` value; refresh with `(await node.params())` (RPC, includes `value`/`text` from `params.get_value`). No sync read across the worklet boundary | `getParameterValues(false,id)` |
| `noteOn/noteOff/send(midi,t)` | `schedule({type:'note_on', key, velocity, channel, time})` / `note_off` / `midi{bytes}` (velocity 0..1 float) | `scheduleEvents({type:'wam-midi', data:{bytes}, time})` |
| `saveState/loadState` | `saveState()`/`loadState(bytes)` raw plugin blob | `JSON.stringify(await getState())` bytes / `setState(JSON.parse(...))` |
| `createGui(container,{width,height})` | `uri = await openWebview()`; build srcdoc; mount sandboxed iframe; wire `webviewSend` / `onWebviewMessage`; resolves `null` if plugin has no webview => fall back to auto param panel from `params` | `await wam.createGui()` append; resolves handle |
| `destroyGui()` | remove iframe, `closeWebview()`; audio keeps running | `wam.destroyGui(el)`; audio keeps running |
| `latencySamples` | `clap.latency` via `meta`/RPC | `round(await getCompensationDelay() * sampleRate)` |
| `dispose()` | `await node.dispose()` (stop_processing, destroy, deinit) then `disconnect()` | `destroyGui` if open, `node.destroy()`, `disconnect()` |

Rules:
- Editor open/close never changes audio state (PLUGIN_CRT_SPEC): iframe/GUI is torn down and rebuilt freely; plugin param/state lives in the node.
- One `AudioContext` for the rack; `initializeWamHost(ctx)` once per context and cache `[groupId,groupKey]`. Add `wclap-processor.js` once per context (`added` WeakSet in `wclap-node.mjs`).
- One wasm instance + memory per plugin instance (isolation + simple dispose). Cost = 1 memory (initial pages, e.g. Signalsmith 2 pages -> small); cap with `maximumMemoryPages` for shared memories that declare 32768 (2 GB virtual) so mobile browsers do not refuse (UNVERIFIED on mobile; option exists in core and mirrors `wclap-host-js` commit `75792ade…` "Honor plug-in-declared memory limits").
- Verify `sha256` from `registry.json` before `WebAssembly.compile` (untrusted binary, sandboxed by wasm, but protects against CDN/asset swaps). Placeholder on failure keeps saved state (adapter shim already does that).
- Missing plugin => placeholder (already in `adapters/plugin.js`). Failed load must never throw out of `loadPlugin`.
- Treat everything from a plugin as hostile: events sanitized on the way in (core); out-events/webview messages size-capped (**WS-E2 done**: 1 MiB per message, 400 messages per second, 64 plugin events per block); webview iframe sandbox without `allow-same-origin`.
- Latency: WCLAP adds 0 extra buffering of its own (processes in the same render quantum, V: event time = frame offset). Message path main->worklet is async, so **always schedule with a lead time** (e.g. `ctx.currentTime + 0.02..0.05`) and with absolute ctx-clock timestamps; past timestamps land at frame 0 of the next block. **(WS-E2)** The processor now splits `process()` at queued event frames, so timestamped events land on the exact sample even in plugins that apply all events at call start (measured offset 0 samples at quantum 128/256/1024/4096). On an `OfflineAudioContext` messages posted before `startRendering()` can arrive late; use `suspend(0)` + `await instance.sync()` (host-contract.md, Timing). Measured offline realtime factors (V, headless, Chromium 158): own gain 180x, own synth 220x, Clack gain 278x, Clack polysynth 263x, Signalsmith chorus 57x, reverb 38x (1 s of 48 kHz audio rendered offline in headless Chromium; a sanity ratio, not a CPU budget).
- Dispose order: `closeWebview` -> `dispose` RPC (stop_processing, destroy, deinit, release memory) -> `disconnect`. After `dispose`, `process()` returns `false` once.

## 6. Borrowable code table

| repo | path | license | pinned commit | use |
|---|---|---|---|---|
| free-audio/clap | `include/clap/**` | MIT, (c) 2021 Alexandre BIQUE | tag `1.2.11` = `e0657772aac32bb40ab383d9bc2e342ee77aab6a` | vendored 48 headers in `src/plugins/sources/third_party/clap/` |
| WebCLAP/browser-test-host | `clap-audionode/clap-audionode.mjs`, `clap-audioworkletprocessor.mjs`, `host-imports.mjs`, `cbor.mjs`, `page-proxy-service-worker.js`, prebuilt `host.wasm` (~3 MB) | **NO LICENSE FILE** | `b42ade615bef2c989f96400a7b0b2ef15cabd396` (2026-08-12) | design reference only. Do NOT copy |
| WebCLAP/wclap-host-js | `es6/wclap.mjs` (16250 B), `wclap-plugin.mjs`, `wasm-memory.mjs`, `targz.mjs` (embeds js-untar MIT), `generate-forwarding-wasm.mjs`, `cpp/wclap-js-instance.*` | **NO LICENSE FILE** (bundled js-untar is MIT) | `75792ade475b88ce85694a3725d8da86d2765394` (2026-09-14) | design reference only (forwarding-wasm trick, memory limits) |
| WebCLAP/wclap-host-cpp | C++ host helpers | MIT, (c) 2025 Geraint Luff, Alexandre Bique | `233946a4a591748de3138381d9f1f76963117f48` (2026-01-29) | not used; reference for struct handling |
| WebCLAP/wasi.wasm | `wasi-bundled.mjs` (357960 B), `wasi.wasm` (260981 B) | MIT, Signalsmith Audio 2022 | `254898d8903b7ed02a6ddce88b31b217c2881950` (2026-10-15) | **borrowable if** a plugin needs a real WASI filesystem (our stubs have none, section 11). Not vendored |
| WebCLAP/wclap-bridge | native Wasmtime CLAP/VST3 bridge | Boost (per README/search, UNVERIFIED file) | n/a | irrelevant for browser; note "~1.5x native CPU" claim (S) |
| WebCLAP/as-clap | AssemblyScript CLAP lib | package.json `"BSL"` | n/a | tested, not vendored (section 11) |
| WebCLAP/examples | prebuilt WCLAPs | per-directory LICENSE | `dfb8220af7ce45bb0ab46baf8a37235f946703b3` (2026-01-29) | vendored: clack, signalsmith-basics, signalsmith-clap-cpp |
| webaudiomodules/sdk | `dist/index.js` (npm 0.0.12) | package.json MIT + MPL-2.0 RingBuffer | repo head `d425ee7ec0479b2a2ee0940374242356997b8ba6` | vendored |
| boourns/burns-audio-wam | npm `burns-audio-wam@0.2.54` `dist/plugins/*` | package.json MIT, no LICENSE file | repo head `30869512b1efe5743576cb43e124f62c14b43018` (2024-03-05) | vendored delay + synth101 |
| gzuidhof/coi-serviceworker | `coi-serviceworker.js` (6028 B, v0.1.7) | MIT, (c) 2021 Guido Zuidhof | `7b1d2a092d0d2dd2b7270b6f12f13605de26f214` (2023-12-09), sha256 `e97bbac6017322d48aa54a5bc7ce473c725a4b7376ff245002e0ba71c3dcdd7e` | NOT vendored; fetched+hash-checked by `coi-sw-check.mjs`; copy in only if isolation is enabled |

Org repos found (S): browser-test-host, wclap-bridge, as-clap, wclap-host-js, wclap-host-cpp, wasi.wasm, .github, examples. Live demos: `https://webclap.github.io/browser-test-host/`, `https://signalsmith-audio.github.io/wasm-clap-browserhost/` (not exercised).

Action item: ask the WebCLAP maintainers to add a LICENSE to browser-test-host and wclap-host-js (issue not filed; I did not contact anyone).

## 7. Vendored assets (all re-hash-verified against the pinned source; each dir has `SOURCE.md` + license)

| path (under `src/plugins/assets/`) | bytes | sha256 | license | content |
|---|---|---|---|---|
| `wclap/daewaeb-basics/basics.wclap.wasm` | 15868 | `a5bb17e03517817f55c5b35acc1ad7bb5ed4e94e2301052ed382b4c5d0412719` | repo (own) | `app.daewaeb.gain` (stereo effect, params Gain -60..24 dB, Invert; smoothed ~5 ms; state `DWG1`), `app.daewaeb.synth` (8-voice polyBLEP saw/square/triangle, LP, A/R; params Wave/Cutoff/Attack/Release/Level; note ports CLAP+MIDI; NOTE_END; state `DWS1`). No imports. No webview |
| `wclap/clack/clack_plugin_gain.wasm` | 139210 | `a5a4fb24d5bd3a696e9c51dd683ce4fe0845b20e93703635d0982e9393aac008` | MIT OR Apache-2.0 | `org.rust-audio.clack.gain`, effect, 1 param, CLAP 1.2.2, exports memory 17 pages |
| `wclap/clack/clack_plugin_polysynth.wasm` | 155856 | `73bc777b3e481c163b0557012936387e218f6387bceb7ece30026aecd7d62fe1` | MIT OR Apache-2.0 | `org.rust-audio.clack.polysynth`, instrument, mono out, 1 param |
| `wclap/signalsmith-basics/basics.wclap.tar.gz` | 217167 | `79fff879aca3aff7042344fff1ae905230a63e7bc30a2faac8cea72b640ff9a2` | MIT (c) 2022-2025 Signalsmith Audio / Geraint Luff | 6 effects: chorus, crunch, freq-shifter, limiter, reverb, analyser; all `clap.webview/3` + `clap.gui`; `module.wasm` 651077 B; shared `env.memory` import (initial 2, max 32768) + WASI |
| `wclap/signalsmith-clap-cpp/example-plugins.wclap.tar.gz` | 116191 | `0d783de56bd311a84c05976b60c04100a4d1f630d37ff15ae7313ec51c8798ac` | BSL-1.0 | example-audio-plugin (chorus), example-note-plugin, example-keyboard, example-synth; `module.wasm` 370319 B; shared memory + WASI `random_get` |
| `wam/sdk/index.js` | 59920 | `527634fd27db423c50dddb27bc2e901725a9e099f6538cb1551006352364d711` | MIT (npm), RingBuffer part MPL-2.0 (`RingBuffer_LICENSE.txt`) | `@webaudiomodules/sdk` 0.0.12 `dist/index.js` |
| `wam/burns-synth101/index.js` (+ `EnvelopeGeneratorProcessor.js` 6522, `SlewProcessor.js` 2529, `descriptor.json`, `screenshot.png`) | 201805 | `2ee9527cfb835a52651bd93f85db88f8e3cc56cf5c3dfcbee81a6c5437cb24b8` | MIT per npm package.json only | `com.sequencerParty.synth101`, instrument, MIDI in, SH-101 style mono synth |
| `wam/burns-delay/index.js` (+ `descriptor.json`, `screenshot.png`) | 170605 | `a1504e26e0591e3795b248cf42c9897f694558ca541f85e168e2a2664eef3457` | MIT per npm package.json only | `com.sequencerParty.simpleDelay`, effect, stereo filtered delay |

Full per-file sha256 lists are in each `SOURCE.md`. Total vendored+own size under `src/plugins` is ~1.4 MB (mostly the CLAP headers 292 KB, Signalsmith bundles 333 KB, Burns 0.46 MB).

Ports/params as probed (V, `wclap-probe.mjs`): all tested plugins expose `clap.audio-ports` and `clap.params`; instruments expose `clap.note-ports`. Examples from the realtime QA: dæwæb gain `Gain=0.0 dB, Invert=Normal`; dæwæb synth `Wave=Saw, Cutoff=8000 Hz, Attack=5 ms, Release=250 ms, Level=-6.0 dB`; Clack gain `Volume=100.00 %`. Full listing: run the probe (prints ports/params per plugin).

Not vendored but tested: `WebCLAP/as-clap` example (`example.wclap.wasm`): loads and processes, but the AssemblyScript runtime aborts (`~lib/rt/tlsf.ts(562:3)`) in a create/destroy loop, state save of the synth fails, `entry.clap_version` is zeroed. Treat AssemblyScript WCLAPs as unsupported until a fix upstream (cause **UNVERIFIED**: could be our `malloc` interplay or a real as-clap bug).

## 8. Build recipe: own real CLAP plugins -> WCLAP (V)

Prereqs: clang >= 18 with `wasm32` target and `wasm-ld` (Ubuntu `clang` + `lld` packages). No wasi-sdk, no emscripten, no libc.

```sh
cd src/plugins/sources/daewaeb-clap && ./build.sh   # -> ../../assets/wclap/daewaeb-basics/basics.wclap.wasm (15868 B), then runs layout-check
```

Flags that matter (`build.sh`): `--target=wasm32 -O2 -ffreestanding -fno-builtin-malloc -fno-builtin-free -nostdlib -fno-exceptions -fno-rtti -mbulk-memory -I../third_party/clap/include -Wl,--no-entry -Wl,--export=clap_entry -Wl,--export-memory -Wl,--export-table -Wl,--growable-table -Wl,-z,stack-size=131072 -Wl,--strip-all`. `-mbulk-memory` is required for `memcpy`/`memset` lowering (UNVERIFIED which browsers lack bulk memory: all current evergreen have it). Rebuild reproduced the identical sha256 (V). `dwb-rt.h` supplies `malloc`/`free` (size classes over `__heap_base`, `export_name("malloc")`), `exp2`, `dB->lin`, number formatting/parsing for `param_text`. `layout-check.c` `_Static_assert`s every CLAP offset the JS host hard-codes (section 2.1).

Authoring notes: export `clap_entry` as the address of a `const clap_plugin_entry_t` (data symbol, wasm32 => global holding the address); get host extensions only in `init`; do not allocate in `process`; clamp every param/NaN input; return `CLAP_PROCESS_CONTINUE` for synths (never `SLEEP` while voices ring); emit `CLAP_EVENT_NOTE_END`; give `state.save` one short `write` loop and make `load` tolerate short reads.

Other toolchains (S, not run here): WASI SDK (recommended by WebCLAP README), Emscripten, `clap-wrapper`, Rust `clack` (`wasm32-unknown-unknown`; rustc/cargo are installed, not exercised), AssemblyScript `as-clap`.

## 9. Test recipe (V)

```sh
node scripts/plugin-research/wclap-probe.mjs          # Node, no browser: loads every vendored WCLAP, 126 checks (ports, params, audio, events, state chunking, webview URI/files, 60x create/destroy)
node scripts/plugin-research/browser-qa.mjs           # headless Chromium, NO isolation (= GitHub Pages): 59 checks
node scripts/plugin-research/browser-qa.mjs --coi     # same suite with COOP/COEP headers from scripts/serve.mjs (COI=1): 59 checks
node scripts/plugin-research/coi-sw-check.mjs         # coi-serviceworker under a /d-w-b/ prefix without headers: becomes isolated
node --test tests/server.test.js                      # serve.mjs still fine after the MIME/COI edit
```

Setup facts:
- Playwright is resolved with `createRequire(import.meta.url)('playwright')` (repo has zero prod deps; Playwright is a global/dev tool). Chromium flags: `--autoplay-policy=no-user-gesture-required --no-sandbox`. Headless has an `AudioContext` and `audioWorklet` (V) but no output device; audio is checked via `OfflineAudioContext` rendering, plus a live `AnalyserNode` time-domain RMS read after ~700 ms for the realtime path.
- `scripts/serve.mjs` (edited): added MIME `.mjs`, `.wasm` (`application/wasm`), `.png`, `.txt`, `.md`; env `COI=1` adds `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: require-corp`, `Cross-Origin-Resource-Policy: same-origin`; `PORT=0` picks a free port and prints it.
- Offline rendering gotcha: messages posted before `startRendering()` can arrive after block 0. Use `processorOptions.initialEvents` (supported: `WclapNode.create(ctx,{initialEvents})`) or `ctx.suspend(t)`. WAM offline caveat in section 4.
- Fuzz (`wclapFuzz`) = 400 seeded random events per plugin as `initialEvents`: notes with keys -6..133 / velocity 0..2 / channels 0..19, note-offs, params with ids 0..5 and values +-5e5, `NaN` params, random 3-byte MIDI, unsorted times in [0, 0.9) s. No traps, finite output (V). Not fuzzed: +-Infinity, giant `bytes` arrays, malformed `webview-receive` payloads (UNVERIFIED).
- Clean up: harness spawns `serve.mjs`; if a run dies, `pgrep -fa scripts/serve.mjs` and kill only those PIDs.
- Headless-only: no real latency number. Realtime path verified for audio presence/silence-after-note-off/state RPC/dispose, not for glitch-free playback under CPU load (**UNVERIFIED**; needs a real device + long run).

## 10. GitHub Pages isolation plan

Facts (V, headless Chromium 158):
- Pages cannot set headers. Without them: `crossOriginIsolated === false`, `typeof SharedArrayBuffer === 'undefined'`, but `new WebAssembly.Memory({shared:true})` is allowed and `postMessage(sharedMemory)` throws `DataCloneError`.
- So the WCLAP host never posts memory; the worklet owns it (section 3). No isolation needed for: own plugins, Clack, Signalsmith Basics, Signalsmith C++ examples, Burns WAMs.
- Isolation IS required if a plugin (a) uses wasi-threads, (b) imports shared memory and expects the host to share it with its own workers, (c) a WAM uses SAB for lower overhead (optional; SDK falls back to `postMessage`). None vendored. Mark such catalog entries `needsIsolation: true`, and load only when `crossOriginIsolated`, else show the plugin as unavailable with the reason.

Decision: **default OFF** (**WS-E2: confirmed**; no `src/plugins/coi/` exists. The full production QA passes identically with COOP/COEP on: 278/278). If a future plugin needs it, use `coi-serviceworker`:
1. Copy `coi-serviceworker.js` (v0.1.7, sha256 `e97bbac6017322d48aa54a5bc7ce473c725a4b7376ff245002e0ba71c3dcdd7e`, MIT, from the commit in section 6) to the site root `/d-w-b/coi-serviceworker.js` (same directory as `index.html`; the service worker scope is the script's directory, i.e. `/d-w-b/`, matching Pages).
2. First tag in `<head>`: `<script src="coi-serviceworker.js"></script>` (not `type=module`; it needs `document.currentScript`). Optional `window.coi = { coepCredentialless: () => true, quiet: true }` before it.
3. Behavior (V locally, prefix `/d-w-b/`, no headers): SW registers (~one tick), logs "Reloading page to make use of updated COOP/COEP Service Worker", reloads once, and the page is `crossOriginIsolated:true` 167 ms after first navigation; SAB defined; shared-memory `postMessage` works; the SW adds `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: credentialless` (default) or `require-corp` (degrade), `Cross-Origin-Resource-Policy: cross-origin` (require-corp case). Check with `coi-sw-check.mjs`.
4. Costs: the first visit reloads; the SW intercepts every same-scope fetch (adds a hop and caches nothing); needs a secure context (HTTPS on Pages, `localhost` ok); not available in Firefox private mode (script logs it and does nothing). Reload on `updatefound`.
5. COEP side effects: with `require-corp`, cross-origin subresources (CDN scripts, images) need CORS/CORP; `credentialless` avoids that for no-cors requests but is Chromium/Firefox only (**Safari support UNVERIFIED**; script degrades to `require-corp` automatically if the first load fails to become isolated). Our `srcdoc` sandbox iframes passed with COI on (V: 59/59 with `--coi`). Anything loading third-party iframes/fonts/analytics must be re-checked (**UNVERIFIED**; dæwæb loads none today).
6. Local dev: `COI=1 node scripts/serve.mjs` sends the real headers (no SW needed). Production alternatives that need headers (Cloudflare Pages/Netlify `_headers`) are out of scope for GitHub Pages.
7. Gate: add `needsIsolation` check in `loadPlugin`: `if (entry.needsIsolation && !self.crossOriginIsolated) return placeholder('requires cross-origin isolation')`.

## 11. Risks / unknowns

| # | risk / unknown | status |
|---|---|---|
| 1 | No LICENSE in `browser-test-host`, `wclap-host-js` | do not copy; own host written from the public ABI + CLAP headers |
| 2 | Burns plugins "MIT" only via npm metadata | acceptable for dev/test; get explicit LICENSE or drop before a public release if strict |
| 3 | `@webaudiomodules/sdk` repo has no LICENSE file; MPL-2.0 RingBuffer inside | npm says MIT; keep `RingBuffer_LICENSE.txt`; do not modify RingBuffer code |
| 4 | WAM instruments silent in OfflineAudioContext (Synth-101) | per-plugin qualification; bounce via realtime capture for WAM instruments |
| 5 | Burns bundles use `eval` | blocks a strict CSP |
| 6 | Our WASI stubs have no filesystem (`fd_prestat_get` -> EBADF (8), `fd_read` -> ENOSYS (52), `fd_seek` -> ESPIPE (70)) | plugins that read bundle files via WASI FS fail. Tested plugins do not. Borrow `WebCLAP/wasi.wasm` (MIT) if needed. UNVERIFIED which real plugins need it |
| 7 | Shared memory max 32768 pages (2 GB virtual) | desktop Chromium fine (V); mobile/Safari **UNVERIFIED**; use `maximumMemoryPages` cap |
| 8 | Safari/iOS (AudioWorklet module imports, `DecompressionStream`, shared memory without isolation, `credentialless`) | **UNVERIFIED**; WebKit would not start here (missing libgtk-4 and others). **(WS-E2)** Firefox 144 headless: all 14 plugins load and render (section 13) |
| 9 | wasm64 / wasi-threads WCLAPs | unsupported by host; need isolation + thread spawn code (`wasi_thread_spawn` import) not written |
| 10 | `clap.gui` calls (`create/show/hide/set_size`) are not issued; only `setWebviewOpen` | UNVERIFIED need; add a call if a plugin requires it |
| 11 | Plugin trap kills only that instance (message `error`); no auto-restart, no watchdog for infinite loops inside `process` (would stall the whole audio thread) | **(WS-E2)** a trap now marks the instance `failed` and the node passes audio through (effects) or is silent (instruments); a user module's init code runs in a throwaway Worker with a timeout. An infinite loop inside `process()` stays unpreventable (accepted, documented) |
| 12 | Message flood from plugin (`out-events`, `webview-message`) not rate-limited | **(WS-E2) done**: 64 events per block, 1 MiB and 400 messages per second per webview, queue cap 4096 |
| 13 | Multiple instances: each has its own wasm memory (Signalsmith: 2 pages initial, grows). Worst-case memory = instances x max | monitor; cap pages |
| 14 | Block sizes > 512 frames | **(WS-E2) verified** in Chromium with `renderSizeHint` 256/1024/4096: gain exact, automation offset 0 samples (the processor chunks to `max_frames` 1024). Firefox ignores `renderSizeHint` |
| 15 | Realtime glitch behavior under load, real output devices, Bluetooth latency | **UNVERIFIED** (headless, no device) |
| 16 | Webview UIs with relative `fetch`/workers inside the bundle | `srcdoc` inlining won't work; fall back to the page-proxy service worker pattern (S, not built) |
| 17 | WAM `connectEvents` wam->wam routing, multi-WAM groups, hostGroupKey sharing across contexts | UNVERIFIED |
| 18 | WAM editors rendered in a different document/popup | N/A here; our `createGui` is in-page |
| 19 | Catalog: 58 community WAMs not individually license-checked | only vendor after per-plugin license read |
| 20 | `as-clap` / AssemblyScript abort | unsupported for now |

## 12. UNVERIFIED claims (collected)

- Safari/iOS/Android behavior of everything above (**WS-E2**: Firefox 144 headless is now covered, section 13).
- Realtime glitch-free performance on a real audio device; CPU budget per instance.
- `coi-serviceworker` `credentialless` on Safari; third-party embeds under COEP.
- That all WAM time-stamped events in the past play immediately for every plugin; `connectEvents` routing.
- Whether any real-world webview plugin requires `clap.gui.create/show` before serving its URI, or needs a real origin (page-proxy SW) rather than `srcdoc`.
- Whether any WCLAP needs a real WASI filesystem, `clock_time_get` precision, or `proc_exit`.
- wasm64 and wasi-threads WCLAPs (host unsupported, no sample available).
- Why `as-clap` aborts in the AssemblyScript runtime.
- License intent of the unlicensed repos (browser-test-host, wclap-host-js, WAM sdk repo, burns-audio-wam).
- Surround/sidechain buses. (Block sizes above 512 frames: verified, WS-E2.)

## 13. Production host: results and decisions (WS-E2)

Code: `src/plugins/` (see section 5 table). Contract: `src/plugins/host-contract.md`. Licences: `THIRD-PARTY-NOTICES.md` (root) and `src/plugins/THIRD-PARTY-NOTICES.md` (shipped copy; the Pages workflow packages `src/` only).

Verified (all numbers from `scripts/plugin-qa.py`, `tests/plugin-*.test.js`, `npm test`):

| check | result |
|---|---|
| node tests `tests/plugin-*.test.js` | 63/63 (processor 11, registry 11, hash+trust 11, tar+wasm 11, host 16, fuzz 3) |
| `npm test` (whole repo, includes other workstreams' tests) | 664/664 |
| research probe `wclap-probe.mjs`, `browser-qa.mjs`, `browser-qa.mjs --coi` | 126/126, 59/59, 59/59 (unchanged) |
| `plugin-qa.py` Chromium plain / `/d-w-b/` prefix / COI | 278/278 each, 834 total, 0 skipped |
| `plugin-qa.py` Firefox 144 headless, plain | 260 passed, 0 failed, 8 skipped (no audio sink: realtime-clock checks; no `renderSizeHint`; no `--expose-gc`) |
| WebKit | not run: `playwright install webkit` downloads, then the launch fails on missing host libraries (libgtk-4.so.1, libgraphene-1.0.so.0, libwoff2dec, libevent-2.1, libgstgl-1.0, libavif.so.16, libenchant-2, libsecret-1, libwayland-server, libmanette-0.2, libGLESv2). Not a proxy problem |
| exact gain | daewaeb -5.9999 dB for -6 dB; Clack volume 0.5 = -6.0206 dB; Burns delay wet=0 = 0.00 dB (also Firefox: -6.00 / -6.02) |
| timestamped automation | Clack gain, daewaeb Invert, Burns lowpass change at the stamped sample (offset 0 samples; at quantum 128/256/1024/4096) |
| latency | Signalsmith limiter 882 samples, crunch 32, all others 0; Burns hint (128) ignored |
| lifecycle | 20x load/dispose per plugin: 0 retained nodes, heap growth under 0.05 MiB (realtime context) |
| failure model (S9, 26/26) | flipped byte, truncation, corrupt header (WCLAP) and a tampered WAM script: all `hash-mismatch`, never executed; hung fetch (`timeout` placeholder after 801 ms for an 800 ms limit); unknown id; unsupported entry; saved-build hash differing from the bundled one. Each gives a placeholder, the rack keeps passing audio (max diff 0 vs unplugged), the saved blob comes back unchanged, `retry()` returns a working instance once the asset is fixed, `AbortSignal` gives `AbortError`, nothing leaks. Bad-state blobs are covered by the node tests |

Findings that changed the code:
1. Offline contexts deliver main-thread messages late: added `instance.sync()` and the `suspend(0)` recipe. Firefox has no `OfflineAudioContext.suspend()`; there the QA posts before `startRendering()` (best effort) and still measured offset 0.
2. The WAM SDK ParamMgr ramps toward a lone future automation event: a one-sample-earlier anchor event makes it a step (`{ramp:true}` keeps the ramp).
3. `getCompensationDelay()` = 128 from the Burns plugins: ignored over 1 s.
4. `allNotesOff` released channel 0 only: now every channel with a held note.
5. A race in the WAM create path destroyed the node early (15 s load, 0 params): fixed (loads in 30-65 ms).

Decisions and open items:
- **COI: off, not needed** (section 10 stands). `needsIsolation` is honoured by `loadPlugin` for future entries.
- **Burns plugins and WAM SDK licences (decision needed from the repository owner).** `boourns/burns-audio-wam` and `webaudiomodules/sdk` have no LICENSE file; MIT is stated only in package metadata. They ship `status:'ok'`, `licenseEvidence:'package-metadata'`, flagged UNVERIFIED in the notices. To withdraw them from the catalogue set `status:'dev-only'` in `registry.json` (hidden from `listPlugins`, load needs `allowDevOnly:true`). Without the SDK no WAM loads.
- WASI-SDK runtime code inside the Signalsmith binaries, Rust std in the Clack binaries and two minified helper scripts in the Signalsmith editor have no notices upstream (UNVERIFIED, listed in the notices).
- Rack state v1 `plugin` has strict keys: a user-supplied url/file plugin cannot be persisted, and `RACK_LIMITS.maxPluginState` (128 K base64) is lower than the host's 1 MiB state cap.
- Shim changes requested of the rack owner: `await instance.refreshState?.()` before `saveState()`, surface `status.state==='placeholder'` + `retry()`, keep the original blob after a failed `loadState`, timed automation via `adapter.instance.setParam(id, v, t)`.
- Known limits: infinite loop in plugin `process()`; exported memory without a declared maximum is monitored, not capped; verify-then-`import(url)` gap for bundled WAMs; Burns bundles need `unsafe-eval` under a future CSP.
