# Usage guide

## Compose a pattern and share the transport

1. Open [Piano Roll](https://djshellshoxxx.github.io/d-w-b/piano-roll/). Audition the synth by clicking a key, choose the length and velocity for new notes, then click cells in the eight-beat grid.
2. Set the tempo, press **Play**, and listen while editing. **Save project** downloads an editable composition. **Export WAV** renders audio. **Export MIDI** writes the note and drum pattern, tempo and meter for a MIDI-capable sequencer.
3. To work across tabs, open Bridge for the same session and use **Connect to Bridge** in Piano Roll or the built-in Mixer. The tool switches to the Bridge project. Save a portable copy first if you want to move the standalone pattern into Bridge, then use **Open project** in Bridge to load it.
4. Adjust built-in synth and drum levels in Mixer. Switch between vertical channel strips and horizontal waveform lanes. Edits and playback follow the Bridge owner while connected.

**To audition sound designs separately**, open [Instruments](https://djshellshoxxx.github.io/d-w-b/instruments/). Choose the octave, focus a piano key, then use A W S E D F T G Y H U J K to step chromatically from C to the next C. Escape stops the sound. Set waveform, attack, release and cutoff. **Save preset** and **Open preset** move those sound settings between sessions.

## Bring recorded stems into a composition

1. In [Imported audio mixer](https://djshellshoxxx.github.io/d-w-b/mixer/?media=1), choose **Import WAV files**. Import same-rate PCM16 stems. Set per-track gain, pan, mute and solo, then check the master level during **Play preview**. **Undo** and **Redo** can recover recent edits and track removals during this session.
2. Choose **Save portable mix** to create a `.daewaeb-mix`. In Bridge, choose **Save checkpoint**. If **Migrate recovery** appears, review the current checkpoints and confirm migration. This enables checkpoints that can hold composition and media together.
3. Choose **Attach mix…** and select the mix. With **Loop** off, **Play** runs the complete composition and stems once. With Loop on, it repeats the region set under **Advanced control → Loop region**; connected Piano Roll and Mixer can also toggle Loop. Media keeps its original speed, and short stems leave silence through the loop end. Changing tempo with attached media stops playback at zero.
4. In **Attached stems**, adjust each stem's **Gain**, **Pan**, **Mute** or **Solo** from Bridge or the connected Mixer. **Media submix level** sets their combined level before the main Master; Solo affects only attached stems. Range changes apply on release and stop playback at the start. Press **Play** to hear the new balance. Use **Undo** or **Redo** in Bridge to recover previous balances. If another page changes the mix during a gesture, the unfinished edit is canceled so it cannot change a replacement attachment. Original source audio is preserved.
5. Use **Save bundle** for an editable `.daewaeb-bridge` with the complete media, stem controls and loop settings. **Export mix WAV** always renders the full composition and attached audio once, including audio outside the loop region. **Detach mix** removes the audio and can be undone. **Open bundle** and local recovery restore the saved settings with playback stopped. Connected tools receive control metadata; download complete backups and WAV exports from Bridge.

## Capture, trim and sequence a take

1. Open [Recorder](https://djshellshoxxx.github.io/d-w-b/recorder/), select an input, and press **Start recording**. Grant browser microphone access and watch **Input peak**. Press **Stop / cancel** and **Audition take**, then **Download WAV**.
2. In [Audio Editor](https://djshellshoxxx.github.io/d-w-b/audio-editor/), open the take. Drag the waveform or type the **Start frame** and **End frame (exclusive)**. Preview the selection. Trim to it, apply gain, or add a fade. **Undo** and **Redo** operate on the edits. **Save editor project** preserves the original WAV and edit history.
3. Use **Export selection WAV** to send just the selected audio to another workspace. To create two independently editable files, move the selection start to the cut and save the left and right split projects separately.
4. In [Arranger](https://djshellshoxxx.github.io/d-w-b/arranger/), import clips and place them by dragging the waveform or entering a timeline start frame. A clip's timeline start is its position in the song. The source start and end choose the part of the original recording to play. Zoom for a closer view or enter an exact split frame.
5. Set each clip's gain, pan, mute or solo and use **Play preview** to hear the overlap. **Save portable arrangement** keeps the source audio, clip placements, trims and mix. **Export WAV** renders the timeline to stereo audio.

![An arrangement with multiple clips and visible waveforms](https://raw.githubusercontent.com/djshellshoxxx/d-w-b/main/docs/assets/arranger-timeline.png)

## Process and deliver a WAV

1. Open [Effects](https://djshellshoxxx.github.io/d-w-b/effects/), select **Input WAV**, and add Contour EQ, Press compressor or Drift delay. Use **Connections** to set serial processing order. You can bypass individual devices while comparing settings.
2. Choose **Render rack**. **Cancel render** stops a long render. Audition original and processed audio, then download the processed WAV. Changing a parameter invalidates the last result. Render again to hear the new settings. The output retains the input duration, so leave enough space in the source if you want the end of a delay to ring out.
3. Use **Save rack preset** to keep the rack settings, and **Open rack preset** to apply them to another WAV. **Undo** brings back the previous layout after a preset is opened.
4. For a portable project, open [Export](https://djshellshoxxx.github.io/d-w-b/export/), choose the file and **Output channels**. Keep the rendered channels or create mono from the average, left, or right channel. Choose **Render WAV**, then **Download rendered WAV**. **Cancel render** abandons the pending result.

![Effects rack controls for rendering and comparing audio](https://raw.githubusercontent.com/djshellshoxxx/d-w-b/main/docs/assets/effects-rack.png)

[Source repository](https://github.com/djshellshoxxx/d-w-b) · [Circuit Drift Labs](https://djshellshoxxx.github.io/circuitdriftlabs/)
