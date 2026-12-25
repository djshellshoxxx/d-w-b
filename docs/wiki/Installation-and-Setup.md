# Installation and setup

**In a browser.** Open the [hosted studio](https://djshellshoxxx.github.io/d-w-b/). The home page is the rack, a studio of units with a front and a rear; a unit's Open key shows its tool as a close-up. Each workspace can also be bookmarked directly. Press a play or audition control to enable audio. Recorder asks for microphone access when you explicitly start a take.

**On your computer.** Install Git and Node.js 20 or newer. The app has no production npm dependencies and can run from a local checkout.

```sh
git clone https://github.com/djshellshoxxx/d-w-b.git
cd d-w-b
npm start
```

Visit [localhost:4173/bridge/](http://localhost:4173/bridge/). Keep the server running while working. To select a different port, set `PORT` before starting the server, for example `PORT=4174 npm start` in Bash or `$env:PORT='4174'; npm start` in PowerShell. A port change creates a different browser origin. Download backups before moving projects between origins.

## Browser and hosting requirements

- Serve the app through HTTP on localhost or HTTPS on a host. Opening an HTML file from disk can block module loading and the browser APIs the studio uses.
- Use the same browser profile and origin for connected workspaces. Web Locks protect Bridge ownership. BroadcastChannel carries commands and snapshots. Keep the tabs in the same named session.
- The browser needs Web Audio for playback, OfflineAudioContext for effects rendering, and microphone permission and AudioWorklet for Recorder. Site storage must be writable for local recovery to persist. Downloads remain a separate way to keep supported projects.
- GitHub Pages serves the real static application under `/d-w-b/`. The Node server is only needed for local development. Deployment and package checks are documented in the [Pages guide](https://github.com/djshellshoxxx/d-w-b/blob/main/docs/PAGES_DEPLOYMENT.md).

## Run the verification suite

```sh
npm test
python -m pip install playwright==1.57.0
python -m playwright install --with-deps chromium firefox webkit
python scripts/browser-smoke.py chromium
python scripts/browser-smoke.py firefox
python scripts/browser-smoke.py webkit
```

The Node suite covers data formats, project commands, rendering and session/recovery behavior. The browser runner starts an ephemeral local server and exercises real workspaces. On headless Linux, Firefox needs a working audio sink. The qualification workflow shows the PulseAudio setup. It also stages tracked runtime files and checks the Pages project path in Chromium. Browser automation exercises synthetic inputs. Physical microphone routing, speaker output and touch behavior should be checked on the devices where you plan to record.

[Qualification workflow](https://github.com/djshellshoxxx/d-w-b/blob/main/.github/workflows/qualification.yml) · [Source repository](https://github.com/djshellshoxxx/d-w-b) · [Circuit Drift Labs](https://djshellshoxxx.github.io/circuitdriftlabs/)
