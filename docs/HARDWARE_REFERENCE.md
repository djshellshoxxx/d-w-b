# Hardware reference for the dæwæb studio rack

Purpose: ground the full-screen realistic rack redesign (front panels plus rear patch panels) in real gear. Short dense notes. Exact numbers kept. Researched Dec 2026 by web search and fetch.

Rules used: a fact with no tag was read in a cited source this session. `UNVERIFIED` = not confirmed (searched and not found, source blocked, or recalled from memory). `DERIVED` = computed from verified numbers. `DESIGN` = our choice, not a hardware fact. Blocked during research: vintagesynth.com (bot wall), some manufacturer PDFs (403). No trademark logos or artwork are to be copied; all dæwæb model names below are original.

Companion docs: [GUI_DESIGN](GUI_DESIGN.md), [RACK_INTERACTIONS](RACK_INTERACTIONS.md), [BRIDGE_RACK_GUI](BRIDGE_RACK_GUI.md), [PLUGIN_CRT_SPEC](PLUGIN_CRT_SPEC.md), [PLUGIN_STRATEGY](PLUGIN_STRATEGY.md), [TOOLS](TOOLS.md).

## 0. What the five user photos show (observed, not specs)

1. Black 19-inch rack, 7 units stacked, tight gaps, screw heads with plastic cup washers at every ear. Boss SE-70 (black, orange legend, small LCD, 1U), Korg Triton Rack (champagne/silver face, big grey LCD about one third of the width, floppy drive left, keypad cluster right, rocker power far right, 2U), E-mu UltraProteus (black, red/orange logotype, yellow-green 2x16 LCD, big ridged data knob right, 1U), TC Electronic (black, blue LCD, big encoder, yellow "REV 1" sticker), Lexicon MPX1 (dark face, dot-matrix display, silver encoder, rubber buttons), Zoom RFX-2000 (black, red LED numeric display, green fluorescent parameter table, knobs ringed by LEDs), dual graphic EQ (banks of white-capped sliders, black face; band count not legible). Lesson: every unit has its own colour, font, display tint and one dominant "hero" control (screen, encoder or slider bank).
2. Road case with ball corners and butterfly latches. Furman power conditioner on top, Mesa/Boogie preamps (black, chicken-head knobs, gold legend, 7-seg), Decimator ProRackG (black, red legend), GCX, Radial and Voodoo Lab panels, Mesa stereo power amp at bottom (chrome handles, black grille). Lesson: power conditioner on top, amp at bottom, blank/handle panels act as spacers.
3. Three stacked road-case racks, black laminate, aluminium edge, mixed units (Mellotron cream face with blue LCDs, GCX, Hum Extractor), teal/blue jack-field panels at the bottom with cables dropping out the front. Lesson: patchbay lives at the bottom; cabinets differ in height; units are densely packed.
4. Reason rear view: NN-19 olive-green back and Subtractor teal back. Jacks grouped in recessed black pads with captions under each group ("Sequencer Control: Gate, CV", "Modulation Input: OSC Pitch, Filter 1 Cutoff, Filter 1 Res, Level, Mod Wheel, Pitch Wheel" each with a trim knob beside its jack, "Modulation Output", "Gate Input", "Audio Output L R"). Also: device name tape on the left rail, blue 7-seg device number, serial-number sticker, warning label, vent grille, IEC inlet with fat black coiled power cable, screws at the corners. Cables are long drooping curves: red/orange (audio), green, yellow (CV), crossing the whole rack.
5. Rear-of-front patching: dbx ProVocal (black, red LEDs, red numeric display, combo XLR on the front left), surge protector (big red rocker, three green LEDs, two outlets), two Behringer Ultrapatch Pro 1U patchbays (light grey/white panels, numbered 1 to 24, black jacks) with short looping coloured patch cords (yellow, blue, black, white, green, red, orange, grey), MIDI matrix unit with two white handles and a big rocker. Lesson: short colour-varied cords with strong tangled curves read instantly as "patched"; handles appear from 2U up.

## 1. Rack geometry (EIA-310) and pixel scale

Source: https://en.wikipedia.org/wiki/19-inch_rack (read in full this session); secondary https://help.racksolutions.com/hc/en-us/articles/10431608060692-What-is-EIA-310

| Item | Value |
| --- | --- |
| 1U | 44.45 mm = 1.75 in |
| Panel width (across ears) | 482.6 mm = 19 in |
| Rack post width | 15.875 mm (0.625 in) |
| Clear opening between posts | 450.85 mm (17.75 in); minimum often quoted 450 mm |
| Horizontal hole spacing centre to centre | 465.1 mm nominal (18.28 to 18.34 in, 464.2 to 465.8 mm) |
| Vertical hole pattern | 12.7 / 15.875 / 15.875 mm, repeats each U; hole centres at 6.35, 22.25, 38.1 mm from the U boundary |
| Panel height for n U | `44.45 n - 0.794` mm (1U = 43.656, 2U = 88.106, 3U = 132.556, 4U = 177.006, 5U = 221.456) |
| Ear width each side | 15.875 mm DERIVED ((482.6 - 450.85) / 2) |
| Ear hole centre from panel edge | 8.75 mm DERIVED ((482.6 - 465.1) / 2) |
| Screw thread | 10-32 UNF usual, M6 less often |
| Full-height cabinet | 42U (server standard) = 1866.9 mm DERIVED |
| Depth | no standard. Examples from this research: 115 mm (Zoom RFX-2000), 195 mm (TC D-Two), 217 mm (PEQ2200), 279 mm (MasterLink), 281 mm (XV-5080), 342 mm (HD24), 344 mm (Triton Rack), 650 mm (rack LCD drawer) |
| Square/round hole and screw-head dimensions, cup-washer diameter | UNVERIFIED. DESIGN: draw slot 6.5 x 9.5 mm, screw head 9 mm, cup washer 12 mm |

CSS pixel scale at 96 dpi (1 mm = 3.7795 px): 1U pitch = 168.0 px; panel face 1U = 165.0 px, 2U = 333 px, 3U = 501 px, 4U = 669 px; panel width = 1824 px; opening = 1704 px; ear = 60 px. Device pixels at dpr 2 are double.

DESIGN rule, one source of truth: `--mm: calc(<container width> / (var(--cols) * 490.6))`; cabinet = 482.6 mm + 2 x 4 mm case cheek. Every size in the UI is `calc(N * var(--mm))` with N in millimetres taken from real gear. Panel face height = `calc((44.45 * n - 0.794) * var(--mm))`. Never hard-code px for a panel.

Fit-all solver (DESIGN): for cols c in 1..4, scale `s = min(vw / (c * 490.6), vh / (ceil(U / c) * 44.45))`; pick c maximising s with 1U >= 56 px. Spare rows become real-rack filler: vented blank panels, a 1U/2U drawer holding the Connections list, a keyboard shelf holding the on-screen keyboard (1U LCD-and-keyboard drawers are real: https://www.cdw.com/product/startech.com-1u-17-rackmount-lcd-console-usb-ps-2/1194168, Chatsworth spec 1U x 19 in x 25.6 in deep). Total planned: about 42U (section 4 sum), exactly one classic cabinet.

| Viewport (CSS px) | cols | px per mm | 1U px | U visible per column | 12 mm knob | 20 mm knob |
| --- | --- | --- | --- | --- | --- | --- |
| 390 x 844 portrait phone | 1 | 0.795 | 35.3 | 23.9 | 9.5 | 15.9 |
| 412 x 915 portrait phone | 1 | 0.840 | 37.3 | 24.5 | 10.1 | 16.8 |
| 768 x 1024 tablet portrait | 1 | 1.565 | 69.6 | 14.7 | 18.8 | 31.3 |
| 844 x 390 landscape phone | 1 | 1.72 | 76 | 5.1 | 20.6 | 34.4 |
| 844 x 390 landscape phone | 2 | 0.86 | 38 | 10.2 | 10.3 | 17.2 |
| 1024 x 768 tablet landscape | 2 | 1.044 | 46.4 | 16.6 | 12.5 | 20.9 |
| 1366 x 768 laptop | 2 | 1.392 | 61.9 | 12.4 | 16.7 | 27.8 |
| 1440 x 900 | 2 | 1.468 | 65.2 | 13.8 | 17.6 | 29.4 |
| 1920 x 1080 | 2 | 1.957 | 87.0 | 12.4 | 23.5 | 39.1 |
| 1920 x 1080 | 3 | 1.305 | 58.0 | 18.6 | 15.7 | 26.1 |
| 2560 x 1440 | 3 | 1.739 | 77.3 | 18.6 | 20.9 | 34.8 |

All DERIVED. Takeaway: at 1920x1080 three columns give 1U = 58 px (all 42U visible with 12U filler); two columns give 1U = 87 px (scroll). Knob hit area must be padded to the touch minimum (section 8). Phone portrait needs the focus mode of section 8.

## 2. Connector vocabulary and cable conventions

Sources: https://en.wikipedia.org/wiki/Phone_connector_(audio), https://en.wikipedia.org/wiki/XLR_connector, https://en.wikipedia.org/wiki/RCA_connector, https://en.wikipedia.org/wiki/MIDI, https://en.wikipedia.org/wiki/CV/gate, HD24 overview https://www.alesis.com/rscdn/1582/documents/alesis_hd24_productoverview.pdf, Reason colours https://docs.propellerheads.se/reason9/RoutingAudioAndCV.15.3.html

| Signal | Real connector (verified facts) | Jack look to draw | Cable colour (DESIGN) | Rear label |
| --- | --- | --- | --- | --- |
| Line audio, unbalanced | 1/4 in TS, 6.35 mm. RCA phono: pin 3.175 mm, shell about 8.3 to 8.47 mm; red = right, white (or black/grey) = left | round metal collar with hex nut, black recessed pad | audio: shades of red (Reason: instrument to mixer = reds) | `OUT L`, `IN R` |
| Balanced line / mic | 1/4 in TRS (tip hot, ring cold, sleeve ground) or XLR3 (pin 1 ground, 2 hot, 3 cold; outputs male, inputs female; 48 V phantom) | XLR: round shell with latch notch; TRS like TS plus ring marker | red family, thicker | `MAIN OUT L XLR` |
| Insert / send-return | TRS, convention tip send ring return (older gear reversed); dbx 166xs has a 1/4 in TRS sidechain insert | TRS jack in a bracketed pair, caption "INSERT" | green (Reason: effect connections = greens) | `INSERT SEND`, `RETURN` |
| Sidechain | TRS insert (dbx 166xs) | orange ring around jack, caption "SC IN" | orange, dashed look | `SC IN` |
| MIDI / events | 5-pin DIN 180 degree (DIN 41524), 31.25 kbaud, 5 mA current loop, pins 4 and 5 carry data, pin 2 shield, max 15 m, IN / OUT / THRU | round DIN socket with 5 dots | violet | `MIDI IN`, `MIDI THRU` |
| CV / gate / modulation | CV: 1 V/oct (Moog, Roland, Eurorack) or Hz/V (Korg, Yamaha). Gate: V-trig 2 to 10 V by brand, S-trig shorted to ground. Eurorack uses 3.5 mm jacks. Reason uses jacks labelled Gate, CV, Pitch, etc. | small 3.5 mm jack, yellow collar, trim knob beside it when it is a mod input | yellow (Reason: CV = yellows) | `GATE`, `CV`, `MOD CUTOFF` |
| Clock / sync | BNC word clock 75 ohm, ADAT sync DB-9, SMPTE/LTC on 1/4 in jacks (MTP AV, HD24) | BNC bayonet for clock, DB-9 for session | white/cyan thin | `SYNC IN`, `SESSION 1..8` |
| Digital audio | S/PDIF coax on RCA (orange in the RCA colour code), EIAJ optical, AES/EBU on XLR | orange RCA | n/a | `DIG OUT` |
| Headphone | 1/4 in TRS stereo (tip L, ring R) | front panel only | none | `PHONES` |
| Footswitch / pedal | 1/4 in (D-Two, RFX-2000 BYPASS, MMT-8) | small jack | none | `PEDAL` |
| Mains | IEC inlet (IEC 60320, https://en.wikipedia.org/wiki/IEC_60320) with fuse / voltage selector on older units | 3-prong inlet, black coiled cable | black | `AC IN` |
| Bridge session | DESIGN: DB-9 (ADAT-sync look) or RJ-45 | 9-pin shell, green LED beside it | grey-blue cable, green plug LED glows when connected | `SESSION` |

Rules that follow the project docs: colour is never the only cue. Every jack carries a printed caption, a direction mark (`IN` / `OUT` / `THRU`) and a shape. Outputs get a filled triangle pointing out, inputs get an outline triangle pointing in. Hover or keyboard focus highlights both ends and prints "source -> destination". Hex DESIGN palette: audio `#d4382c` (+/- 8 degrees hue per cable), effect `#33a852`, CV `#e6b422`, MIDI `#8f5bd9`, sidechain `#f2801c`, clock `#7fdcff`, session `#7b8fa8`, power `#111`. Patch cords in the front patchbay use the seven-colour set seen in photo 5 (yellow, blue, black, white, green, red, orange, grey) with short slack.

Rear panel layout pattern (Reason, photo 4): recessed black pad per group, caption under group in small caps, jacks in a column with the label to the right, trim knob left of each mod input, group order = Sequencer control, Modulation in, Modulation out, Gate in, Audio out, then IEC at far right bottom. Warning label, serial sticker, vent grille, device tape on the left rail. Reuse this.

## 3. Rack flip, cables and routing UX to copy

Sources: Reason 13 https://docs.reasonstudios.com/reason13/working-with-the-rack, Reason 9 https://docs.propellerheads.se/reason9/RoutingAudioAndCV.15.3.html and https://docs.propellerheads.se/reason9/RoutingAudioAndCV.15.5.html, VCV menu https://vcvrack.com/manual/MenuBar, VCV cable behaviour https://vcvrack.com/news/2025-03-27-Rack-2.6 and https://community.vcvrack.com/t/sell-me-on-stackable-inputs/22045 (community posts, secondary).

Reason (verified):
- Flip front/back with Tab, a Flip Rack button, or Options > Toggle Rack Front/Rear. Rear shows cables and is where you route, delete or reroute.
- Rack has several columns side by side, each holds at least one device. Devices fold to save space. Drag to the left or right edge to make a new column.
- Colours: instrument to mixer audio = reds; effect connections = greens; CV = yellows; Combinator = blue. MIDI is not shown as cables.
- Manual patch: press on a jack and drag, a loose cable appears. Drag either end of an existing cable to another jack. Valid jack highlights when the plug is over a jack of the right type (audio/CV, in/out). Esc while still holding the mouse cancels. Drop away from any jack to disconnect, or right-click/Ctrl-click a jack and choose Disconnect. Disconnect Device removes all cables of selected devices.
- Stereo: connect left channels and the right-channel cable is added automatically.
- Press-and-hold or right-click on a jack lists compatible connections; an asterisk marks an occupied one; choosing it replaces the cable. "Scroll to Connected Device" jumps to the other end.
- Reduce Cable Clutter (K): show only for selected devices (others go transparent), hide auto-routed cables, or hide all cables (connections show as coloured dots in the jacks). Hover a jack for a tooltip with the connected device and connector. Routing works while cables are hidden.
- Auto-routing on create: new instrument gets a sequencer track and mixer channel (device group). New effect with an instrument selected is inserted between instrument and its mix channel. Effect with a mixer channel selected = insert effect. Effect with a Mixer 14:2 or Line Mixer 6:2 selected = send effect. Shift skips auto-routing.
- Cable sag/swing physics: not documented in the manuals I could read. The photos show long drooping curves. UNVERIFIED whether Reason runs a rope simulation.

VCV Rack (secondary sources): click-drag from a port moves the top cable or creates one; Ctrl/Cmd-drag always creates a new cable at that port; Shift+Ctrl-drag anchors at the opposite end; outputs can stack many cables (since 0.4); inputs can stack and sum (2.5.0); 2.6 lets you drag all cables off a port at once; per-cable colour, optional auto-rotate palette; View menu has Cable tension (relative length, double-click resets to 50 percent) and Cable opacity (double-click resets to 50 percent); Clear cables in Edit.

dæwæb adoption (DESIGN):
1. Rear view = `rotateY` flip of the same cabinet, same slots, 450 ms; Tab and a visible Flip button; keyboard focus persists on the same unit.
2. Cable = SVG cubic Bezier from jack A to jack B. Sag drop `d = clamp(0.28 * dist + 28 * tension, 0, 260 px)`, control points `(x0, y0 + d)` and `(x1, y1 + d)`, stroke 4.5 mm at 1.0 scale with a dark under-stroke 1.2 x wider and a 0.35 alpha highlight stroke. Optional spring settle on drop: damped spring, 380 ms, stop when residual < 0.2 px (no continuous physics loop; saves battery). Plugs are drawn at both ends (barrel 9 mm x 22 mm).
3. Drag from either end; dragging an occupied output starts a stacked new cable; modifier or long-press moves the existing one; Esc cancels; valid jacks glow, invalid dim; tap-tap alternative for touch (tap source jack, then tap destination).
4. Cable display modes: all, selected devices only, hidden (dots in jacks). Opacity and tension sliders on the patchbay drawer.
5. Auto-route on add: instrument -> mixer channel; effect -> insert between its source and destination; Shift skips. Show a one-line toast with the exact links created, undo in one step (RACK_INTERACTIONS "Removing devices" rules).
6. Connections list drawer mirrors the graph (required by RACK_INTERACTIONS).
7. Do not mirror panel x-positions on the rear; draw each unit's rear as its own chassis with its own layout (mirroring UNVERIFIED in Reason).

## 4. Module catalogue (13 dæwæb units plus filler)

Each entry: reference units with U / year / key verified facts and URLs; front panel pattern; displays; finish; rear; power; then the dæwæb adaptation. Heights in mm are panel + overall unit when the source gave them. Sum of U at the end. Handles: none on most 1U, optional on 2U, standard from 3U up (photos 2 and 5). Ears are 15.875 mm with two slotted holes per U-aligned pair; every unit shows four screws with cup washers.

### 4.1 BR-01 Bridge (master controller: transport, tempo, project, session clock)

Refs
- MOTU MIDI Timepiece AV, 1U, reviewed Jan 1997. LCD, front Pedal B jack; rear 8 MIDI in / 8 out, network serial, Mac and PC computer ports, ADAT sync out, 1/4 in SMPTE/MTC jacks, Pedal A, video sync in. Listings add 16x2 backlit LCD, four programmable knobs, two pedal inputs, panic button, 115 to 220 V internal supply. https://www.soundonsound.com/reviews/motu-mtp-av ; https://www.bhphotovideo.com/c/product/176659-REG/MOTU_1156_MIDI_Timepiece_AV_USB_Serial.html
- Alesis ADAT XT, 3U, plasma metering, 10-point autolocator accurate to 10 ms, EDAC +4 dBu balanced and phono -10 dBV, 2 EIAJ optical jacks. XT blue/grey face, XT20 champagne face. Year UNVERIFIED (SOS review). https://www.soundonsound.com/reviews/alesis-adat-xt
- Tascam DA-3000, EIA 1U (B&H). Year, front layout UNVERIFIED. https://www.bhphotovideo.com/c/product/984513-REG/tascam_da_3000_high_definition.html

Front L to R: ears; power rocker + lamp; VFD/plasma time display (BBT + elapsed) 40% width; transport block REW / FF / STOP / PLAY / REC as rubber-key buttons with LEDs, LOOP, TAP; large tempo/jog encoder; project block SAVE / OPEN / RECOVER; eight session LEDs (one per unit). Finish: graphite, amber legend.
Rear: 8 SESSION ports, 2 CLOCK (in/out BNC), MASTER OUT L/R (XLR), MIDI OUT A/B (DIN), IEC.
Power: rocker front; lamp amber standby, green on.

dæwæb: **BR-01 Bridge**, 2U. Colours: panel `#26282c`, legend `#ffb000`, ear `#4a4d52`, encoder silver. Map: Bridge transport and tempo -> transport block and encoder (stop/play/loop state); project/recovery actions -> SAVE/OPEN/RECOVER buttons; session peers -> 8 LEDs (green only when the handshake completed, per BRIDGE_RACK_GUI); live telemetry -> display (em dash when unavailable). Front ports: PHONES (1/4 in TRS) + knob, USB-A FILE (open/save bundle), MIDI IN (DIN). Standalone vs Connected text on the display.

### 4.2 PC-4 Phrase Canvas (Piano Roll sequencer, big screen)

Refs
- Yamaha QY700: 320 x 240 dot full-graphic LCD with event list, track view and piano-roll display (Yamaha manual); SOS calls the display the largest and brightest it had seen on an instrument. Rack height UNVERIFIED (desktop unit). Year UNVERIFIED. https://www.soundonsound.com/reviews/yamaha-qy700 ; https://www.manualslib.com/manual/196936/Yamaha-Qy700.html?page=5
- Alesis MMT-8 (reviewed Feb 1988; a 1987 release per one catalogue): sloping panel, centred 2x16 backlit LCD, numeric keypad with +/- and page up/down, 8 track buttons each with a red LED, transport (Play, Stop/Continue, Record, FF, Rew), function keys Part, Edit, Song, Loop, MIDI Echo with red LEDs, rubber keys; rear 9 V DC, MIDI In/Out/Thru, tape in/out, footswitch, click out; GBP 299. Rack height UNVERIFIED. https://www.muzines.co.uk/articles/alesis-mmt8-sequencer/2238 ; https://soundprogramming.net/sequencers/alesis/alesis-mmt-8/
- Roland XV-5080: 320 x 80 pixel graphic LCD, 2U, rotary encoder (screen size precedent in rack gear). https://www.soundonsound.com/reviews/roland-xv5080

Front: left strip tool buttons (SELECT / DRAW / ERASE, LEDs), snap and velocity knobs, 8 track buttons with red LEDs; centre screen about 60% of panel width; right strip transport shortcut, data wheel, UNDO / REDO, VARIATION buttons. Finish: deep navy, cyan legend, rubber keys.
Rear: MIDI IN, MIDI OUT, 4 GATE+CV out pairs (to instruments), DRUMS OUT, SYNC IN, SESSION.

dæwæb: **PC-4 Phrase Canvas**, 4U (face 177.0 mm). Screen window about 290 x 150 mm DESIGN (60% of panel width, aspect 1.9:1) mounting the live piano-roll canvas, bezel 6 mm; the editor keeps its native coordinates. Colours: panel `#14213a`, legend `#6fe3ff`, key caps `#2e3b57`. Map: tools, snap, velocity, lock, repeat, variation, undo/redo -> buttons and encoders; note grid -> screen. Front port: MIDI IN (DIN). Rear as above.

### 4.3 MX-5 Strip Console (Mixer)

Refs
- Alesis iMultiMix 9R: rack mixer, 480 W x 206 D x 134 H mm, EIA 3 spaces, 4 kg, 60 mm faders, 5 mic/line inputs (XLR + TRS), insert TRS per channel, aux send/return, 2-band shelving EQ per channel, 48 V, meter -24 dB to PK, main out TRS balanced +4 dBu and RCA -10 dBV, peak LED per channel. https://www.fullcompass.com/common/files/15435-AlesisiMultiMix9RSpecSheet.pdf
- Behringer MX882 Ultralink Pro, 1U (8.5 x 1.75 x 19 in original), per-channel LEVEL +/-15 dB, 4/8-segment I/O meters, XLR and TRS. https://www.behringer.com/en/products/0602-AAB ; https://www.bhphotovideo.com/c/product/184925-REG/Behringer_MX882_MX882_ULTRALINK_PRO_8_Channel.html
- PreSonus StudioLive RM16AI, 3U digital rack mixer. Nearly all controls and connections on the front: locking XLR mic inputs, per-aux XLR outputs. Rear only AC, MIDI in/out, DB25 mix mirrors, power switch. https://www.fullcompass.com/gearcast/presonus-studiolive-rm16ai-and-rm32ai-rackmount-digital-mixers

Front: ears, 4 strips + master, each strip: pan knob, mute and solo buttons with LEDs, 60 mm fader, 12-segment LED meter; right: master fader, MONITOR knob, PHONES, VIEW (strip / waveform) button. Rear: per strip INSERT SEND / RETURN (TRS), IN L/R, OUT; AUX SEND / RTN; SC IN; MAIN OUT XLR L/R + RCA; IEC.
Finish: charcoal powder coat, white legend, coloured fader caps.

dæwæb: **MX-5 Strip Console**, 3U (face 132.6 mm fits a 60 mm fader plus legends). Panel `#2b2d31`, legend `#f1f1ee`, caps = channel colour. Map: Keys / Drums / Master strip controls -> 3 strips + master; strip/horizontal waveform layout switch -> VIEW; inserts, sends, buses -> rear jacks (section 3 behaviour). Front ports: PHONES + MONITOR. The current prototype has two built-in tracks; imported stems use the unit below.

### 4.4 SM-8 Stemline (imported-audio mixer)

Refs
- Alesis ADAT HD24, 3U, 24 bar-graph track meters with peak hold and a track-select button under each, plasma time display, 2 caddy bays, transport and locate keys (SOS Feb 2002). https://www.soundonsound.com/reviews/alesis-hd24
- Behringer MX882, 1U, 8 channels with per-channel level and meters (above).
- PreSonus RM16AI, front-loaded connections (above).

Front: eight narrow level sliders (45 mm throw DESIGN) with bar meters and select buttons beneath, 2x16 stem-name LCD, data encoder, FILE slot (USB-A), SAVE / LOAD / UNDO, master slider. Finish: warm grey, black legend, amber stem LEDs.
Rear: STEM OUT 1-8 (TRS), MIX OUT L/R, SC, SESSION.

dæwæb: **SM-8 Stemline**, 2U (face 88.1 mm). Panel `#8d8b84`, legend `#16171a`, accent `#ffb000`. Map: PCM16 stems, gain, undo, save/reopen portable mix, render WAV -> sliders, UNDO, SAVE/LOAD, RENDER. Front ports: USB-A FILE. Attach to Bridge via rear SESSION.

### 4.5 WE-4 Lathe (Audio Editor)

Refs
- Akai S6000, reported 4U (S5000 3U), 1998, removable front panel with 320 x 240 backlit LCD, front expansion slot for 3.5 in drive. Conflicting sources on polyphony; jog/data wheel not confirmed. https://soundprogramming.net/samplers/akai/akai-s6000 ; https://www.soundonsound.com/reviews/akai-s6000-s5000
- Alesis MasterLink ML-9600, 2U (19 x 3.5 x 11 in = 483 x 88 x 279 mm, 6.2 kg, 90 to 240 V, 40 W max). Overview lists fades, track gain, start points, cropping, normalizing; large fluorescent display and a "Create CD" button (Stereophile); 4.3 GB drive per vendor listings. https://www.alesis.com/rscdn/1566/documents/Masterlink_ML-9600_Product_Overview.pdf ; https://stereophile.com/content/alesis-masterlink-ml-9600-hard-diskcd-r-recorder-page-2
- Fostex D2424LV MkII, rackmount 24-track with removable front remote. Height, LCD, jog UNVERIFIED. https://www.zzounds.com/item--FOSD2424LV

Front: screen about 55% width; right: 60 mm knurled jog/shuttle wheel, IN / OUT trim buttons, FADE IN / FADE OUT knobs, GAIN knob, ZOOM encoder, transport. Left: format readout (rate, channels, frames), UNDO, SPLIT, EXPORT. Finish: dark forest green, phosphor-green legend.
Rear: AUDIO IN L/R, OUT L/R (TRS), SYNC IN, IEC.

dæwæb: **WE-4 Lathe**, 4U. Panel `#1f2a24`, legend `#86f7a0`, wheel brushed alloy. Map: trim, gain, fades, preview, undo, split, export (original source WAV retained) -> IN/OUT, GAIN, FADE knobs, jog = playhead, ZOOM encoder = waveform zoom. Front ports: USB-A FILE (import/export WAV), PHONES not needed (Bridge/Mixer have them).

### 4.6 AR-4 Songline (Arranger)

Refs: no true rack timeline-workstation was verified. Closest verified: Yamaha QY700 track view on a 320 x 240 screen (above); Alesis HD24 3U chassis with bar meters and locate keys (above); Roland VS-2480 24-track workstation with a large LCD, desktop (https://www.roland.com/au/products/vs-2480/specifications/ , rack form UNVERIFIED); Fostex D2424LV (above, UNVERIFIED).
Front: wide screen about 70% width mounting the live arranger timeline; left: 8 track-select buttons with LEDs and record-arm; right: jog wheel, SNAP and ZOOM encoders, LOOP IN / OUT, SPLIT, section buttons. Finish: oxblood panel, silver legend.
Rear: STEREO MIX OUT (TRS), TRACK OUT 1-8, SYNC, SESSION.

dæwæb: **AR-4 Songline**, 4U. Panel `#3b1c1f`, legend `#e8e4da`, accent `#ffb000`. Map: sample-frame timeline, split, trim, clip gain, preview, render stereo mix -> screen + wheel + buttons; arrangement file keeps its source WAVs (save/open on the front USB-A FILE).

### 4.7 RC-3 Capture (Recorder)

Refs
- Alesis ADAT HD24, 3U, 133 x 483 x 342 mm (5.24 x 19 x 13.5 in), 21 lb (9.6 kg), 60 W; 24 balanced TRS in and 24 out, 3 pairs ADAT optical, 9-pin ADAT sync in/out, MIDI in/out, BNC word clock 75 ohm, footswitch, LRC, 10Base-T; 24 tracks at 24 bit/48 kHz; reviewed Feb 2002; IEC, hard power switch, fan grille. https://www.alesis.com/rscdn/1582/documents/alesis_hd24_productoverview.pdf ; https://www.soundonsound.com/reviews/alesis-hd24
- Alesis ADAT XT, 3U (above).
- Tascam DA-30 (MkI 482 x 150.5 x 346 mm; MkII is 3U, SOS). https://www.radiomuseum.org/r/teac_tascam_digital_audio_tape_deck_da_30mki.html ; https://www.soundonsound.com/reviews/tascam-da30-mk-ii

Front: stereo 24-segment bar meters, plasma/VFD time display, source selector (MIC / LINE), GAIN knob, MON knob, REC / PLAY / STOP / PAUSE with red REC LED, TAKE +/- buttons, 48 V button with LED. Finish: slate blue, cool white legend.
Rear: LINE IN L/R, LINE OUT L/R (TRS), SYNC, SESSION (aligned recording into Bridge is planned; label it PLANNED).

dæwæb: **RC-3 Capture**, 3U. Panel `#2a3544`, legend `#dfe6ef`, REC `#ff3b30`. Map: bounded mono/stereo capture, audition, save WAV, recover take -> transport + TAKE buttons + meters; checkpoint inspect -> menu. Front ports: 2 combo XLR/TRS inputs, 48 V, PHONES.

### 4.8 SY-2 Ember (Instruments synth)

Refs
- Korg Triton Rack, 2U, 482 x 344.3 x 89 mm, 4.8 kg, 28 W, autumn 2000 (SOS Nov 2000, GBP 1799). 240 x 64 dot LCD, four real-time knobs, Audition, Demo/Song, Menu buttons, cursor keys, built-in floppy. Rear L/R + 4 individual outs, 2 inputs (mic/line switch), 24-bit S/PDIF out, ADAT and mLAN option slots. https://www.soundonsound.com/reviews/korg-triton-rack ; https://soundprogramming.net/synthesizers/korg/korg-triton-rack
- E-mu UltraProteus, 1U, SOS Aug 1994: 2x16 LCD, data entry knob, volume, 4 mode buttons plus cursor / copy / home-enter, headphone socket, data card slot; rear 3 audio output pairs, 3 MIDI, mains. https://www.soundonsound.com/node/4926479
- Roland XV-5080, 2U, 482 x 281 x 88 mm, 4.9 kg, 25 W, 2000: 320 x 80 LCD, encoder, Patch Finder; rear 8 analogue outs, S/PDIF coax + optical, MIDI In1 / In2 / Thru / Out, SCSI, word clock in, R-Bus; stereo phones. https://www.roland.com/us/products/xv-5080/specifications/ ; https://www.soundonsound.com/reviews/roland-xv5080

Front: ears; PHONES; small LCD; four knobs; preset slot; AUDITION; MENU; cursor keys; data encoder; power. Finish: champagne/silver upper field with a black control sub-panel and orange legend; do not copy artwork.
Rear: OUT L/R, GATE IN, CV IN (pitch), MOD IN (cutoff with trim knob), MIDI IN, SESSION.

dæwæb: **SY-2 Ember**, 2U. Panel `#d9d2c0`, sub-panel `#1b1c1f`, legend `#e8590c`. Map: the four sound parameters (waveform selector, attack, release, cutoff) -> the four real-time knobs, exactly the Triton Rack pattern; octave up/down buttons; preset save/open -> card slot / USB-A; on-screen and computer keyboard stay in the keyboard drawer filler. Front ports: MIDI IN (DIN), PHONES.

### 4.9 Effects trio: Contour EQ, Press compressor, Drift delay (1U each)

EQ refs
- Behringer Ultra-Q Pro PEQ2200, 1U (44.5 x 482.6 x 217 mm), 5 parametric bands each with frequency, bandwidth 0.03 to 2 octaves, +/-15 dB, per-band in/out, sweepable high and low cut, 12-segment LED in/out metering, detented pots, illuminated switches, XLR and TRS servo-balanced, IEC, relay hard bypass, spec sheet May 2000. https://www.fullcompass.com/common/files/2307-PEQ2200SpecSheet.pdf
- dbx 215s, 1U (19 x 1.75 x 6.75 in), 2 x 15 bands, 20 mm sliders (1 in throw, centre detent), +/-6 or +/-12 dB, bypass, 4-segment LED ladders, 50 Hz low cut, 4.8 lb. https://www.crutchfield.com/S-S6P69Kd5nlK/p_856215S/dbx-215s.html
- Photo 1 dual 15-band graphic EQ at the bottom: slider bank as hero control.

Compressor refs
- dbx 166xs, 1U. Per channel: compressor threshold, ratio, attack, release, output gain, Auto switch, gate threshold, bypass; stereo couple switch; OverEasy or hard knee; LEDs for threshold below/at/above and gain reduction; XLR and TRS in/out; TRS sidechain insert (normalled). The control list is taken from the 166XL spec text; verify for the xs. https://www.la-bs.com/Objets/166XS-DBX_dt.pdf ; https://www.manualslib.com/manual/730241/Dbx-166xs.html
- Universal Audio 1176LN, 2U (19 x 3.5 x 12.25 in). Large input and output knobs, small attack and release knobs scaled 1 to 7, four interlocking ratio buttons 4:1 / 8:1 / 12:1 / 20:1, illuminated VU meter with mode switches (gain reduction, +8, +4, off); rear IEC with fuse and voltage selector, XLR in/out mono, 7-way terminal strip, remote meter, phono 1176SA stereo link, 600 ohm. Panel colour not confirmed. https://www.soundonsound.com/reviews/universal-appeal ; https://www.uaudio.com/hardware/compressors/1176ln.html
- FMR RNC1773, 1/3-rack width, 1U high, stereo, TRS insert and sidechain jacks, external PSU jack, normal and "Super Nice" modes (button layout UNVERIFIED). https://www.soundonsound.com/reviews/fmr-rnc1773-really-nice-compressor

Delay refs
- TC Electronic D-Two, 1U (483 x 44 x 195 mm, 1.85 kg, under 15 W), reviewed May 2000: 23-char / 280-icon STN LCD (three-colour illumination), two large infinite encoders, two pots (input level, effect mix), 16 buttons with a Feedback Rhythm LED, input meters, gain-reduction meter, two tempo-flash squares; rear balanced TRS in/out, S/PDIF on RCA, IEC, pedal jack, MIDI DIN in/out/thru; anodised aluminium face, painted steel chassis; up to 10 s delay. https://www.soundonsound.com/reviews/tc-electronic-d-two ; https://www.fullcompass.com/common/files/382-tcelectronicDTwoBrochure.pdf
- Zoom RFX-2000, 1U (482 x 44 x 115 mm, 1.5 kg, external 12 V AC adapter), 716 programs, 44.1 kHz, 20-bit converters. Front: POWER, MIC IN jack, INPUT, OUTPUT, MIX knob with LED, CANCEL, COMPARE, MIDI, PARM CHECK, STORE, level meter, VALUE UP/DOWN, BANK + 6 bank LEDs, display, TAP + LED, BYPASS + LED, EFFECT TYPE selector with LED, four edit knobs each with its own LED (the LED lights when the knob differs from the stored value). Rear: MIDI IN/OUT/THRU, BYPASS jack, digital out coax and optical, OUTPUT L/R, INPUT L/MONO and R. https://zoomcorp.com/media/documents/E_RFX2000.pdf
- Lexicon MPX1, dual DSP, alphanumeric plus large numeric displays, lit effect-select buttons, user "soft" controls, Dec 1996 preview; rack height and rear connectors UNVERIFIED. https://www.soundonsound.com/reviews/lexicon-mpx1 ; https://www.fullcompass.com/common/files/702-MPX1DataSheet.pdf
- Boss SE-70, Micro Rack family, 35 effects and 145 memory locations, 16-bit converters, 1993; rack height UNVERIFIED. https://support.roland.com/hc/en-us/articles/201926779-SE-70-Technical-Specifications

Front pattern: ear, power lamp, IN knob, 3 to 5 control knobs, small meter, IN/BYPASS button with LED, ear. Rear: IN L/R, OUT L/R (TRS), SC IN on compressor, SESSION not needed (effects are chain devices).

dæwæb:
- **EQ-3 Contour** 1U (face 43.7 mm): LOW shelf, MID gain, MID freq, HIGH shelf knobs, 8-seg in/out meter, IN button + LED. Panel matte black `#17181a`, legend `#36d1c4`. Map: Contour low shelf, peaking mid, high shelf.
- **CP-1 Press** 1U: THRESHOLD, RATIO, ATTACK, RELEASE knobs, 8-seg gain-reduction ladder, SC ENABLE and BYPASS buttons. Panel silver `#c9cbcf` with black knobs, legend `#16171a`. Map: native compressor threshold/ratio/attack/release. Rear: IN/OUT L/R, SC IN (orange ring). Note the unit-level lookahead latency shows in the status area.
- **DL-2 Drift** 1U: TIME, FEEDBACK, WIDTH, MIX knobs, TAP, 3-digit red numeric display for ms, BYPASS. Panel aubergine `#2b2036`, legend `#ff5a5f`. Map: Drift delay time, feedback, stereo width, mix. Tail beyond source duration is cut; say so in the manual label.
Front ports: none (chain devices). Real half-width shelves exist (FMR is 1/3 rack); allowed DESIGN trick: two half-width 1U units on one 1U row.

### 4.10 EX-2 Master Print (Export / mastering)

Refs
- Alesis MasterLink ML-9600, 2U, 24-bit/96 kHz, 1800 min at 44.1 kHz/16-bit, Red Book and CD24 read/write; rear spartan: AES/EBU-compatible balanced XLR digital, S/PDIF coax RCA, balanced XLR analog +4 dBu, unbalanced RCA -10 dBV, AC inlet; large fluorescent display, "Create CD" button. https://www.alesis.com/rscdn/1566/documents/Masterlink_ML-9600_Product_Overview.pdf ; https://stereophile.com/content/alesis-masterlink-ml-9600-hard-diskcd-r-recorder-page-2
- Tascam CD-RW900 family, 2U, analog input controls on front, rear RCA I/O and S/PDIF optical + coax, front PS/2 keyboard input; SX sibling has a 105 mm display (Canford). https://tascam.com/us/product/cd-rw900/faq ; https://www.canford.co.uk/TASCAM-CD-RECORDERS
- Tascam DA-3000, 1U (above).

Front: VFD display with progress and format, big CREATE button, CANCEL, FORMAT / CHANNELS selectors, range knob, DEST USB-A. Finish: pewter, white legend.
Rear: IN L/R (XLR), TAPE OUT (RCA), DIGITAL, SESSION.

dæwæb: **EX-2 Master Print** 2U. Panel `#3a3d42`, legend `#f1f1ee`, CREATE `#ff3b30`. Map: render or cancel, channel select / mono average, format, download -> CREATE / CANCEL / selectors / DEST. Front ports: USB-A DEST. A disc tray is decorative only: draw a "FILE" bay, do not fake CD burning.

### 4.11 PB-48 Patchfield (patchbay)

Refs
- Behringer Ultrapatch Pro PX3000: 1U, 482.6 x 44.5 x 93 mm (a listing), 48 balanced 1/4 in TRS points (24 channels), per-channel top-side switches: Normal (rear jacks connected; a plug in either front jack breaks them), Half-Normal (only the lower front jack breaks the link), Thru (each rear jack to its front jack). https://www.fullcompass.com/common/files/40151-PX3000DataSheet.pdf ; https://www.adorama.com/BEPX3000.html
- Photo 5 patchbays and MIDI matrix (maker/model not legible: UNVERIFIED).

Front: 24 channel numbers, two rows of jacks (upper = rear-top, lower = rear-bottom), white/light-grey panel, black jacks, writable strip. Rear: matching 48 TRS jacks (here: routed to the units by cables).
dæwæb: **PB-48 Patchfield** 2U (two 1U rows as in photo 5). Panel `#dcdcd8`, legend `#16171a`, mode switches with 3 positions. Rule: front = quick patch with short coloured cords; rear = unit-to-unit wiring, the real rewire surface. Normalling preserves the default path; patching in breaks it exactly as Normal / Half-Normal / Thru behave, shown by the switch positions and a Connections list entry. Front ports are the 48 jacks themselves.

### 4.12 PWR-8 Mains (power conditioner / sequencer)

Refs
- Furman PL-PLUS C, 1U, 19 x 10.5 x 1.75 in, about 12 lb, 15 A, 9 outlets (8 rear, 1 front), two pull-out dimmable LED lamps, BNC lamp jack with front switch, LED metering and diagnostic light, surge suppression, linear filtering, extreme-voltage shutdown, 10 ft cord, voltmeter on the C. https://www.bhphotovideo.com/c/product/584422-REG/Furman_PL_PLUS_C_PL_PLUS_C_Power_Conditioner.html
- Furman M-8x2, 1U, 8 switched rear outlets, 15 A, 170 joules, 3.75 in deep, 6 ft cord. Front lamp/switch UNVERIFIED for this model. https://www.crutchfield.com/S-GEW5qs1jNiT/p_756M8X2/Furman-M-8x2.html
- Photo 5 surge protector with big red rocker and three green LEDs.

Front: ears, large rocker + lamp, pull-out lamp slider, voltage/status LEDs, one front outlet. Rear: 8 IEC outlets, one captive cord.
dæwæb: **PWR-8 Mains** 1U. Panel black `#101112`, legend `#e8e4da`, lamp `#ff3b30` (off) / `#33a852` (on). Map (DESIGN, resolves browser autoplay): rocker = resume the AudioContext; display shows real `AudioContext.state`, sampleRate, baseLatency only. Rear outlets link each unit's IEC cable: pulling a unit's power cable or switching its outlet turns that device dark; sequence-on is a press-and-hold (80 ms stagger per unit). Pull-out lamp slider toggles night mode (rack lighting).

### 4.13 HX-C and HX-W plugin hosts (WebCLAP and WAM 2, CRT/LCD screen)

Refs
- Muse Research Receptor, 2U, optional rack ears, SOS Mar 2005: blue brushed-aluminium face, 2x24 LCD, four push encoders under the display plus two more, input and output knobs, 12 buttons (top row Source, FX A, B, C, Mix), USB 2.0, high-Z guitar jack, headphone socket. Rear: two pairs balanced TRS, two coax S/PDIF (clock-capable), ADAT out, MIDI in/out/thru, four USB, 100Base-T, VGA (1024 x 768), mouse and keyboard ports. Plug-in GUI shown through VGA or a remote-control app on a computer. 40 GB drive. https://www.soundonsound.com/reviews/muse-research-receptor ; https://www.sweetwater.com/store/detail/Receptor
- Panasonic TR-990C, 9 in monochrome CRT, over 700 lines, rack kit TY-K930, 5U, about 8.75 x 19 x 9.625 in. https://archive.org/download/panasonic_tr-990c_/panasonic_tr-990c_.pdf
- Ikegami PM-9050, 9 in monochrome, over 800 lines, 19 in rack mountable, 30 W or less. Sony BVM-D9H1U 9 in with MB-520 kit. https://ia601502.us.archive.org/33/items/pm9050-1/pm9050.pdf ; https://www.manualslib.com/manual/918243/Sony-Bvm-D9h1j.html?page=71
- 1U rack LCD drawers (17 in, 1280 x 1024 typical, some 1920 x 1080): https://www.cdw.com/product/startech.com-1u-17-rackmount-lcd-console-usb-ps-2/1194168

Front pattern (Receptor-like control strip + monitor): left ears; power/standby lamp; format badge; 2x24 preset LCD; four push encoders for the first four exposed host parameters; buttons BYPASS / EDITOR / EXPAND / PRESET -/+; centre-right the monitor window. Finish: CLAP host blue-grey `#1c2733` with orange `#ff8a3d` badge; WAM host green-grey `#1d2a24` with cyan `#5bd0e6` badge.
Display: 9 in CRT is 4:3, about 183 x 137 mm DERIVED, which is too small for many plugin editors; use a 5U frame (221.5 mm) with a screen window about 270 x 190 mm DESIGN, plus an Expand action that follows PLUGIN_CRT_SPEC (native geometry preserved, scanlines are pointer-transparent, plain-screen mode required). CRT tint DESIGN: bezel black `#0b0c0d`, phosphor glow only on the surround.
Rear: AUDIO IN L/R, AUDIO OUT L/R, SC IN, NOTE/MIDI IN (violet), PARAM MOD IN (yellow, per exposed parameter with trim knob), SESSION, IEC. Ports shown must match real descriptors (PLUGIN_STRATEGY).

dæwæb: **HX-C CLAP Host** and **HX-W WAM Host**, 5U each. Front ports: MIDI IN (DIN), PHONES none. Map: preset name, bypass, editor open/close/expand, parameter encoders; status area from PLUGIN_CRT_SPEC (connection, engine availability, bypass). Missing plugin = dark screen, labelled placeholder, state retained.

### 4.14 Unit height budget

Power 1, Bridge 2, Phrase Canvas 4, Songline 4, Lathe 4, Master Print 2, Ember 2, HX-C 5, HX-W 5, Contour 1, Press 1, Drift 1, Strip Console 3, Stemline 2, Capture 3, Patchfield 2 = **42U** (one full cabinet). Add filler (vented blanks, keyboard shelf, Connections drawer) only to fill columns exactly.

Suggested columns (DESIGN, 14 / 14 / 15 U): A composition = PWR-8 on top (photo 2), BR-01, PC-4, AR-4, EX-2, plus a 1U keyboard shelf filler (13U + 1U); B sound = SY-2, HX-C, HX-W, EQ-3, CP-1 (14U); C mix and I/O = DL-2, WE-4, MX-5, SM-8, RC-3, PB-48 at the bottom (patchbay low, as in photo 3) (15U). At 1920 x 1080 and 3 columns each column has room for 18U, so add vented blanks or drawers to fill it.

## 5. Front panel essentials (what stays on the front)

PHONES (1/4 in TRS) on BR-01 and MX-5; 2 combo XLR/TRS mic/line inputs plus 48 V on RC-3; MIDI IN (DIN) on PC-4, SY-2, HX-C, HX-W; USB-A file port on BR-01, WE-4, AR-4, SM-8, EX-2 (the Receptor has a front USB 2.0, verified); power rocker + lamp on PWR-8; per-unit standby lamp on every unit; PB-48 jacks. Everything else (audio, CV/gate, sidechain, MIDI out, clock, session) is rear only.

## 6. Visual recipes (SVG + CSS), DESIGN unless noted

Author art in millimetres: `<svg viewBox="0 0 W*10 H*10">` (0.1 mm per unit), static faceplate raster cached once per unit at `dpr` into an OffscreenCanvas/ImageBitmap; dynamic parts (LEDs, meters, screens, knob pointers) in a separate layer. Rationale: ~42 units x ~30 controls = 1200+ nodes; filters on every node cost too much. MDN: https://developer.mozilla.org/en-US/docs/Web/API/Window/devicePixelRatio , https://developer.mozilla.org/en-US/docs/Web/SVG/Reference/Element/radialGradient , https://developer.mozilla.org/en-US/docs/Web/SVG/Reference/Element/feDropShadow , https://developer.mozilla.org/en-US/docs/Web/CSS/conic-gradient

Light: one source, top-left (azimuth 315 degrees). Every highlight is top-left, every shadow is offset +x +y: 0.4 mm x, 0.8 mm y.
Panel: base colour; vertical gradient from +4% lightness at top to -6% at bottom; 1 device-pixel top bevel `rgba(255,255,255,.35)`, 1 device-pixel bottom `rgba(0,0,0,.5)`; brushed aluminium = `feTurbulence baseFrequency="0.002 0.9" numOctaves=2`, grey alpha 0.06 to 0.10, blend overlay; powder-coat = `baseFrequency=0.8`, alpha 0.05. Silkscreen legend: 0.35 mm stroke minimum, caps, condensed grotesque; 4 pt (1.4 mm cap height) is the smallest printed text; group boxes with 0.3 mm rules like the Reason rear pads.
Rack ear + screw: ear 15.875 mm; screw head 9 mm, radial gradient highlight at 35% 30% (`#d8dadd` 0, `#8b8f96` 55%, `#3a3d42` 100%), random slot angle per screw; cup washer 12 mm black nylon ring gradient; shadow 0.6 mm x, 0.8 mm y, blur 0.8 mm, `rgba(0,0,0,.55)`. Handles from 2U: 6 mm tube, 170 mm long, chrome gradient `#f5f5f5, #9a9a9a 45%, #fff 50%, #6d6d6d 100%`.
Knob: body diameters 12 / 16 / 20 / 25 / 32 mm. Layers: contact shadow (ellipse 105% of d, 35% alpha, blur 0.6 mm); skirt (flange) d + 20%, radial gradient dark rim; cap: metal = conic gradient `from 210deg #fff 0, #8a8a8a 25%, #ddd 50%, #666 75%, #fff 100%`, rubber = radial `#3b3b3d` to `#151516`; knurl ring `repeating-conic-gradient(rgba(255,255,255,.08) 0 3deg, transparent 3deg 6deg)`; pointer line 0.9 mm wide, 35% of radius, contrasting colour; value ring radius `r + 2.2 mm`, sweep 270 degrees (-135 to +135), 11 major ticks 1.4 mm, minor ticks between, 0.35 mm stroke with `vector-effect: non-scaling-stroke` so lines stay one device pixel crisp. Only the pointer rotates (use `<use>` for body, transform on pointer). Drag law: 200 px of vertical drag = full range, Shift = x0.1, double-click or double-tap resets, long-press (450 ms) opens typed entry, arrow keys +/- 1%, PageUp/Down +/- 10%, role `slider` with aria-valuenow/text.
Fader: slot 3 mm wide, throw 60 mm (iMultiMix 9R verified) or 100 mm; 20 mm throw sliders on EQs (dbx 215s verified); slot inset shadow `inset 0 1px 2px #000`; cap 10 x 22 mm, three grip lines, 1.2 mm white index; scale 0 / -10 / -20 / -40 on a printed ladder.
LED: 3 mm and 5 mm. On = radial `#fff 0, colour 35%, darker 100%` + `0 0 6px colour, 0 0 14px colour/.5`; off = same hue at 12% lightness with a 25% specular dot. Bicolour for REC/READY. Connected glow follows the docs state table (dark when disconnected).
Meter: LED ladder segments 2.2 x 1.4 mm, 12 segments (PEQ2200 has 12, MX882 8, dbx 215s 4, ADAT 24-bar): green to -6 dBFS, amber -6 to -1, red above; peak-hold 1.5 s; fall 20 dB/s; no fake motion at silence. VU needle style (1176LN) optional for compressor gain reduction.
Displays (all live content, pointer events pass through the glass): LCD STN `#b5c26b` background, `#1b2a10` ink, backlight vignette; plasma/VFD `#3df0ff` or `#ff8a00` with 12% ghost segments; 7-seg red `#ff2a1a`, ghost `#3a0a08`; bezel inner radius 1.5 mm, inset shadow, reflection overlay `linear-gradient(160deg, rgba(255,255,255,.10), transparent 40%)` with `pointer-events:none`. Respect `prefers-reduced-motion` and keep a plain-screen mode.
Jacks: 1/4 in = 10 mm collar d, 6.35 mm bore; 3.5 mm = 6 mm collar; XLR 21 mm shell DESIGN; DIN 17 mm DESIGN; BNC 11 mm DESIGN; pad radius 1 mm, caption 4 pt.
Perf budget: 60 fps with 42 units visible on mid-range phone; no CSS `filter` on knobs; bake shadows into gradients; cap on-screen meters to rAF at display rate; pause rear cable draw when hidden.

## 7. Plug-in host fidelity notes (links to the CRT spec)

Hardware precedent shows the plug-in GUI lives on a separate screen (Receptor VGA / remote app), and the unit keeps a small LCD and encoders for the essentials. dæwæb copies that split: encoders and preset LCD on the chassis, live editor inside the monitor window, expand for the full geometry.

## 8. Mobile and touch strategy

Sources: https://developer.mozilla.org/en-US/docs/Web/API/Pointer_events , https://developer.mozilla.org/en-US/docs/Web/CSS/touch-action , https://developer.mozilla.org/en-US/docs/Web/API/VisualViewport , https://developer.mozilla.org/en-US/docs/Web/CSS/CSS_containment/Container_queries , WCAG 2.2 target size https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.html (24 x 24 CSS px, AA) and https://www.w3.org/WAI/WCAG22/Understanding/target-size-enhanced.html (44 x 44, AAA).

- Layout is container-query driven: `--cols` = 1 for portrait phone and tablet portrait, 2 for tablet landscape and small laptop, 3 for 1920 and wider; the solver in section 1 picks it.
- Portrait phone (390 x 844): the cabinet at width-fit gives 1U = 35 px, unreadable. Use two modes. Overview: whole cabinet as a mini-map (1U 35 px) that shows state LEDs, meters and unit names; tap a unit to open Focus. Focus: one unit, panel reflowed into 3 stacked zones (ears + display / controls / ports) each 160 mm wide so `s = 390 / (160 + 8) = 2.32` px/mm and 1U = 103 px (DERIVED); then 12 mm knob = 27.8 px, 20 mm = 46 px. Swipe left/right goes to the next/previous unit; vertical scroll stays native.
- Landscape phone (844 x 390): 1 cabinet gives 1U = 76 px and 5 U visible (scroll). The 2-cabinet overview gives 1U = 38 px, usable only as overview with pinch zoom. Recommended default: 2 cabinets as overview, pinch zoom 1x to 4x with a custom two-pointer handler, double-tap zooms to the tapped unit.
- Tablet portrait (768 x 1024): 1 cabinet, 1U = 69.6 px, 14.7 U visible. Tablet landscape (1024 x 768): 2 cabinets, 1U = 46 px; knobs padded.
- Hit targets: every control gets an invisible hit circle `max(visual diameter, 24 CSS px)` on pointer devices and `max(visual, 44 CSS px)` on `(pointer: coarse)` where space allows; spacing keeps neighbours from overlapping (AA exemption).
- Gestures: `touch-action: none` on knobs, faders, jacks, wheels; `touch-action: pan-y` on the cabinet scroller; pointer capture for drag; one finger adjusts a knob with relative vertical drag (160 px = full range on touch); two-finger gesture never changes a control. Long press 450 ms = context menu (typed value, reset, MIDI learn later). Cable creation: drag, or tap-tap.
- Rear flip on touch: Flip button (thumb zone, bottom right), swipe from edge optional. Cable hide toggle prominent because cables hide controls on small screens.
- Safe areas and viewport: `viewport-fit=cover`, `100dvh`, `env(safe-area-inset-*)`; `overscroll-behavior: contain` on the rack scroller; use `visualViewport` to avoid keyboard overlap on typed entry.
- Performance: pause meters when the tab is hidden; reduce shadows when `prefers-reduced-motion` or low battery; render one focus unit at full detail, others as cached bitmaps when scale < 0.5 px/mm.

## 9. UNVERIFIED and gaps

- Rack heights not confirmed: Alesis MMT-8, Yamaha QY700, Lexicon MPX1, Boss SE-70, Fostex D2424LV, Roland VS-2480 (rack form), Tascam DA-3000 dimensions beyond "1U" listing.
- Release years not confirmed: ADAT XT, QY700, DA-3000, MPX1 (1996 preview only), D-Two (2000 review date only).
- Panel colours: UA 1176LN panel colour (not stated in SOS); all hex values here are DESIGN.
- dbx 166xs front-panel list is from the 166XL spec text; PX3000 rear wiring (normalling pin detail) not read.
- Reason cable physics, whether Reason mirrors the rear layout, Reason pixel sizes.
- EIA hole sizes, cup-washer diameter, DIN / XLR / BNC shell diameters (section 6 uses DESIGN values).
- Half-rack width (about 241 mm DERIVED, 1/3-rack FMR per retailer).
- VCV details are from community and news sources, not the official manual.
- The Receptor Rev C LCD spec is 24 x 2 from a retailer; first generation from SOS agrees.
- Triton Rack panel colour (champagne) from the photo only.

## 10. Sources (all fetched or returned by search this session)

Geometry: https://en.wikipedia.org/wiki/19-inch_rack ; https://help.racksolutions.com/hc/en-us/articles/10431608060692-What-is-EIA-310
Connectors: https://en.wikipedia.org/wiki/Phone_connector_(audio) ; https://en.wikipedia.org/wiki/XLR_connector ; https://en.wikipedia.org/wiki/RCA_connector ; https://en.wikipedia.org/wiki/MIDI ; https://en.wikipedia.org/wiki/CV/gate ; https://en.wikipedia.org/wiki/IEC_60320
Reason / VCV: https://docs.reasonstudios.com/reason13/working-with-the-rack ; https://docs.propellerheads.se/reason9/RoutingAudioAndCV.15.3.html ; https://docs.propellerheads.se/reason9/RoutingAudioAndCV.15.5.html ; https://vcvrack.com/manual/MenuBar ; https://vcvrack.com/news/2025-03-27-Rack-2.6 ; https://community.vcvrack.com/t/sell-me-on-stackable-inputs/22045
Sound on Sound reviews: motu-mtp-av, alesis-adat-xt, alesis-hd24, korg-triton-rack, roland-xv5080, tc-electronic-d-two, universal-appeal (1176LN), lexicon-mpx1, muse-research-receptor, yamaha-qy700, akai-s6000-s5000, fmr-rnc1773-really-nice-compressor, tascam-da30-mk-ii, plus https://www.soundonsound.com/node/4926479 (UltraProteus), all under https://www.soundonsound.com/reviews/
Manufacturer and spec sheets: Alesis HD24 overview, MasterLink overview (URLs in 4.5 and 4.7), Alesis iMultiMix 9R spec sheet, Behringer PEQ2200 and PX3000 sheets, TC D-Two brochure, Zoom RFX-2000 manual, dbx 166xs data (URLs inline above).
Other: https://www.muzines.co.uk/articles/alesis-mmt8-sequencer/2238 ; https://www.bhphotovideo.com (MTP AV, DA-3000, Furman PL-PLUS C, MX882) ; https://www.crutchfield.com (dbx 215s, Furman M-8x2) ; https://archive.org/download/panasonic_tr-990c_/panasonic_tr-990c_.pdf ; https://ia601502.us.archive.org/33/items/pm9050-1/pm9050.pdf ; https://www.stereophile.com/content/alesis-masterlink-ml-9600-hard-diskcd-r-recorder-measurements
MDN / W3C: URLs in sections 6 and 8.
