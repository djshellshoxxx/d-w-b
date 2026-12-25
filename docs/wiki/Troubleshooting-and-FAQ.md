# Troubleshooting and FAQ

| Symptom | What to check |
| --- | --- |
| Play produces silence | Press **Play** or an audition key after the page opens to enable Web Audio. Check the device's output selection, system volume, track mute/solo state and master level. In a shared session, listen to the Bridge owner's audio output. |
| Recorder cannot start | Use HTTPS or localhost, allow microphone access in the browser and operating system, select the intended input and refresh the input list. Capture is limited to mono/stereo at 8–48 kHz. A recovered partial take may require attention first. |
| A WAV will not import | Check the actual encoding. Re-export the source as signed 16-bit PCM RIFF/WAVE, mono or stereo, at 8–48 kHz. Trim long files to 60 seconds or less. A WAV extension alone can also describe float or compressed audio. |
| Two clips work separately but cannot be imported together | Convert all sources to the same sample rate. Check the eight-track/clip limit, aggregate 16 MiB source limit, decoded-sample budget and 60-second Arranger timeline. |
| Recorder shows a partial recording | Download **partial WAV** if you need it. After securing a copy, explicitly discard the partial recording to start another take. The recovered file contains the last successfully checkpointed audio. Recent samples may be missing. The last finalized take is kept separately. |
| Mixer or Piano Roll cannot connect | Open Bridge on the same origin, in the same browser profile and named session. Confirm the Bridge shows **Session owner**. If an older Bridge is still open, save and close it before choosing **Claim control** in the intended tab. After an app update, reload connected workspaces together. |
| Project-only export or standalone copy is unavailable while connected | An attached mix contains audio that a composition-only file cannot represent. Use **Save bundle** or **Export mix WAV** in Bridge for the complete session. To work with the composition alone, save a bundle first, then detach the mix intentionally. |
| Bridge refuses media attachment | Checkpoint and migrate the session if prompted, then turn **Loop** off. Attach the `.daewaeb-mix` produced by Imported audio mixer. A full Bridge bundle opens through **Open bundle**. A bundle with an incompatible live loop can still be rendered offline. |
| A recovery conflict or storage error appears | Download the portable project from the tab that contains your desired edits. Saving from a stale tab may be blocked to preserve newer work. Inspect the other tab and current/previous checkpoints before reopening your chosen version. If Bridge offers **Download inspected latest bundle** or **previous bundle**, keep those copies before changing recovery. |
| Effects controls changed but playback sounds the same | Run **Render rack** again and compare original with processed audio. Check the serial order in **Connections**, each device's bypass state, and the selected source. Only built-in audio devices process samples. |
| Export refuses a file | Use a supported composition, Bridge, mix, arrangement or editor project with its original extension, or a valid PCM16 WAV. Rack and instrument presets describe settings. Open those in Effects or Instruments. |

## Does work follow me to another browser or device?

Download the portable project and open it on the destination device. Browser recovery belongs to the current origin and profile. A local server, the hosted app, a private window and another browser can each see different storage. Clearing site data may remove checkpoints.

## Can I load third-party plugins or desktop DAW sessions?

Not desktop sessions: exchange a rendered WAV or a Piano Roll MIDI file with other tools. Plugins: the rack page has two host units, HX-C for WebCLAP and HX-W for WAM 2. They load the plugins bundled with the app (listed in the repository's third-party notices) and, from the host unit's URL field or file chooser, a WebCLAP (`.wasm`, `.wclap`) or WAM 2 plugin you supply. A WAM is JavaScript that runs with full access to the page, so the app asks you to confirm each one; use only code you trust. A plugin you supply is not restored after a reload; choose it again. Desktop `.clap`, VST3 and Audio Unit binaries cannot run in a browser. The standalone Effects page does not host plugins. [Roadmap](https://github.com/djshellshoxxx/d-w-b/blob/main/docs/ROADMAP.md)

[Source repository](https://github.com/djshellshoxxx/d-w-b) · [Report an issue](https://github.com/djshellshoxxx/d-w-b/issues) · [Circuit Drift Labs](https://djshellshoxxx.github.io/circuitdriftlabs/)
