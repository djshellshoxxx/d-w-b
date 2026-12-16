/* dæwæb Basics: a minimal real WCLAP module (wasm32, freestanding, zero imports) exposing two CLAP plugins.
 *   app.daewaeb.gain   audio effect: stereo in/out, Gain (dB) + Polarity, clap.state, clap.latency
 *   app.daewaeb.synth  instrument: 8-voice poly (saw/square/triangle) + one-pole low-pass + A/R, note-ports, NOTE_END out events
 * Build: see build.sh. License: MIT (dæwæb). */
#include <clap/clap.h>
#include "dwb-rt.h"

/* ============================ shared plumbing ============================ */
typedef struct { clap_plugin_t plugin; const clap_host_t *host; double sr; bool active; void *impl; } dwb_plugin;
#define SELF(p) ((dwb_plugin *)(p)->plugin_data)

static bool write_all(const clap_ostream_t *s, const void *buf, uint64_t n) {
  const uint8_t *p = (const uint8_t *)buf;
  while (n) { int64_t w = s->write(s, p, n); if (w <= 0) return false; p += w; n -= (uint64_t)w; }
  return true;
}
static bool read_all(const clap_istream_t *s, void *buf, uint64_t n) {
  uint8_t *p = (uint8_t *)buf;
  while (n) { int64_t r = s->read(s, p, n); if (r <= 0) return false; p += r; n -= (uint64_t)r; }
  return true;
}
static bool stereo_port(bool is_input, uint32_t index, clap_audio_port_info_t *info, uint32_t count_in, uint32_t count_out) {
  if (index >= (is_input ? count_in : count_out)) return false;
  info->id = 0;
  dwb_strcpy(info->name, sizeof info->name, is_input ? "Main In" : "Main Out");
  info->flags = CLAP_AUDIO_PORT_IS_MAIN;
  info->channel_count = 2;
  info->port_type = CLAP_PORT_STEREO;
  info->in_place_pair = CLAP_INVALID_ID;
  return true;
}
static void set_param(clap_param_info_t *i, clap_id id, uint32_t flags, const char *name, const char *module, double mn, double mx, double df) {
  dwb_memset(i, 0, sizeof *i);
  i->id = id; i->flags = flags; i->cookie = 0;
  dwb_strcpy(i->name, sizeof i->name, name);
  dwb_strcpy(i->module, sizeof i->module, module);
  i->min_value = mn; i->max_value = mx; i->default_value = df;
}
static bool plugin_init(const clap_plugin_t *p) { (void)p; return true; }
static bool plugin_start(const clap_plugin_t *p) { (void)p; return true; }
static void plugin_stop(const clap_plugin_t *p) { (void)p; }
static void plugin_main_thread(const clap_plugin_t *p) { (void)p; }

/* ================================= GAIN ================================== */
enum { G_GAIN = 0, G_POL = 1, G_N = 2 };
typedef struct { double v[G_N]; float smooth_gain; } gain_state;

static double clampd(double v, double lo, double hi, double fallback) { return v != v ? fallback : v < lo ? lo : v > hi ? hi : v; } /* NaN-safe */
static const double gain_min[G_N] = { -60., 0. }, gain_max[G_N] = { 24., 1. }, gain_def[G_N] = { 0., 0. };
static void gain_apply_event(gain_state *s, const clap_event_header_t *h) {
  if (h->space_id != CLAP_CORE_EVENT_SPACE_ID || h->type != CLAP_EVENT_PARAM_VALUE) return;
  const clap_event_param_value_t *e = (const clap_event_param_value_t *)h;
  if (e->param_id < G_N) s->v[e->param_id] = clampd(e->value, gain_min[e->param_id], gain_max[e->param_id], gain_def[e->param_id]);
}
static float gain_target(const gain_state *s) { return dwb_db_to_lin((float)s->v[G_GAIN]) * (s->v[G_POL] >= 0.5 ? -1.f : 1.f); }

static bool gain_activate(const clap_plugin_t *p, double sr, uint32_t mn, uint32_t mx) {
  (void)mn; (void)mx; dwb_plugin *d = SELF(p); d->sr = sr; d->active = true;
  gain_state *s = (gain_state *)d->impl; s->smooth_gain = gain_target(s); return true;
}
static void gain_deactivate(const clap_plugin_t *p) { SELF(p)->active = false; }
static void gain_reset(const clap_plugin_t *p) { gain_state *s = (gain_state *)SELF(p)->impl; s->smooth_gain = gain_target(s); }

static clap_process_status gain_process(const clap_plugin_t *p, const clap_process_t *pr) {
  dwb_plugin *d = SELF(p); gain_state *s = (gain_state *)d->impl;
  if (!pr->audio_inputs_count || !pr->audio_outputs_count) return CLAP_PROCESS_ERROR;
  const clap_audio_buffer_t *in = &pr->audio_inputs[0]; clap_audio_buffer_t *out = &pr->audio_outputs[0];
  uint32_t n = pr->frames_count, nev = pr->in_events->size(pr->in_events), ei = 0, pos = 0;
  float coef = 1.f - dwb_exp2(-1.f / (0.005f * (float)d->sr) * 1.442695f); /* ~5 ms smoothing */
  while (pos < n) {
    while (ei < nev) { const clap_event_header_t *h = pr->in_events->get(pr->in_events, ei); if (h->time > pos) break; gain_apply_event(s, h); ei++; }
    uint32_t end = n;
    if (ei < nev) { uint32_t t = pr->in_events->get(pr->in_events, ei)->time; if (t < end) end = t; }
    float target = gain_target(s);
    for (uint32_t c = 0; c < out->channel_count; c++) {
      const float *src = in->data32[c < in->channel_count ? c : in->channel_count - 1];
      float *dst = out->data32[c], g = s->smooth_gain;
      for (uint32_t i = pos; i < end; i++) { g += (target - g) * coef; dst[i] = src[i] * g; }
      if (c == out->channel_count - 1) s->smooth_gain = g;
    }
    pos = end;
  }
  return CLAP_PROCESS_CONTINUE;
}
static void gain_flush(const clap_plugin_t *p, const clap_input_events_t *in, const clap_output_events_t *out) {
  (void)out; gain_state *s = (gain_state *)SELF(p)->impl;
  for (uint32_t i = 0, n = in->size(in); i < n; i++) gain_apply_event(s, in->get(in, i));
}
static uint32_t gain_params_count(const clap_plugin_t *p) { (void)p; return G_N; }
static bool gain_params_info(const clap_plugin_t *p, uint32_t i, clap_param_info_t *info) {
  (void)p;
  if (i == G_GAIN) set_param(info, G_GAIN, CLAP_PARAM_IS_AUTOMATABLE, "Gain", "", -60., 24., 0.);
  else if (i == G_POL) set_param(info, G_POL, CLAP_PARAM_IS_AUTOMATABLE | CLAP_PARAM_IS_STEPPED, "Invert", "", 0., 1., 0.);
  else return false;
  return true;
}
static bool gain_params_get(const clap_plugin_t *p, clap_id id, double *out) {
  if (id >= G_N) return false; *out = ((gain_state *)SELF(p)->impl)->v[id]; return true;
}
static bool gain_params_text(const clap_plugin_t *p, clap_id id, double v, char *buf, uint32_t cap) {
  (void)p; if (id == G_GAIN) return dwb_fmt(buf, cap, v, 1, " dB");
  if (id == G_POL) { dwb_strcpy(buf, cap, v >= 0.5 ? "Inverted" : "Normal"); return true; }
  return false;
}
static bool gain_params_value(const clap_plugin_t *p, clap_id id, const char *txt, double *out) {
  (void)p; if (id == G_GAIN) return dwb_parse(txt, out);
  if (id == G_POL) { *out = (txt[0] == 'I' || txt[0] == 'i' || txt[0] == '1') ? 1. : 0.; return true; }
  return false;
}
static const clap_plugin_params_t gain_params = { gain_params_count, gain_params_info, gain_params_get, gain_params_text, gain_params_value, gain_flush };
static uint32_t gain_ports_count(const clap_plugin_t *p, bool in) { (void)p; (void)in; return 1; }
static bool gain_ports_get(const clap_plugin_t *p, uint32_t i, bool in, clap_audio_port_info_t *info) { (void)p; return stereo_port(in, i, info, 1, 1); }
static const clap_plugin_audio_ports_t gain_ports = { gain_ports_count, gain_ports_get };
static uint32_t gain_latency_get(const clap_plugin_t *p) { (void)p; return 0; }
static const clap_plugin_latency_t gain_latency = { gain_latency_get };
/* state: "DWG1" + 2 little-endian doubles */
static bool gain_state_save(const clap_plugin_t *p, const clap_ostream_t *os) {
  gain_state *s = (gain_state *)SELF(p)->impl; uint32_t magic = 0x31475744u;
  return write_all(os, &magic, 4) && write_all(os, s->v, sizeof s->v);
}
static bool gain_state_load(const clap_plugin_t *p, const clap_istream_t *is) {
  gain_state *s = (gain_state *)SELF(p)->impl; uint32_t magic = 0; double v[G_N];
  if (!read_all(is, &magic, 4) || magic != 0x31475744u || !read_all(is, v, sizeof v)) return false;
  dwb_memcpy(s->v, v, sizeof v); s->smooth_gain = gain_target(s); return true;
}
static const clap_plugin_state_t gain_state_ext = { gain_state_save, gain_state_load };
static const void *gain_get_extension(const clap_plugin_t *p, const char *id) {
  (void)p;
  if (dwb_streq(id, CLAP_EXT_AUDIO_PORTS)) return &gain_ports;
  if (dwb_streq(id, CLAP_EXT_PARAMS)) return &gain_params;
  if (dwb_streq(id, CLAP_EXT_STATE)) return &gain_state_ext;
  if (dwb_streq(id, CLAP_EXT_LATENCY)) return &gain_latency;
  return 0;
}

/* ================================= SYNTH ================================= */
enum { S_WAVE = 0, S_CUTOFF = 1, S_ATTACK = 2, S_RELEASE = 3, S_LEVEL = 4, S_N = 5 };
enum { ENV_OFF = 0, ENV_ATTACK, ENV_SUSTAIN, ENV_RELEASE };
#define VOICES 8
typedef struct { int env_stage; int32_t note_id; int16_t port, channel, key; float vel, phase, inc, env, lp; uint32_t age; } voice;
typedef struct { double v[S_N]; voice voices[VOICES]; uint32_t age; } synth_state;

static const double synth_min[S_N] = { 0., 40., 0., 1., -48. }, synth_max[S_N] = { 2., 18000., 2000., 5000., 6. }, synth_def[S_N] = { 0., 8000., 5., 250., -6. };
static void synth_defaults(synth_state *s) { s->v[S_WAVE] = 0; s->v[S_CUTOFF] = 8000; s->v[S_ATTACK] = 5; s->v[S_RELEASE] = 250; s->v[S_LEVEL] = -6; }
static void note_on(synth_state *s, double sr, int32_t id, int16_t port, int16_t ch, int16_t key, double vel) {
  if (key < 0 || key > 127) return; vel = clampd(vel, 0., 1., 0.);
  voice *v = &s->voices[0];
  for (int i = 0; i < VOICES; i++) { voice *c = &s->voices[i]; if (c->env_stage == ENV_OFF) { v = c; goto found; } }
  for (int i = 1; i < VOICES; i++) if (s->voices[i].age < v->age) v = &s->voices[i]; /* steal oldest */
found:
  v->env_stage = ENV_ATTACK; v->note_id = id; v->port = port; v->channel = ch; v->key = key; v->vel = (float)vel;
  v->inc = 440.f * dwb_exp2((float)(key - 69) / 12.f) / (float)sr; v->phase = 0; v->env = 0; v->lp = 0; v->age = ++s->age;
}
static void note_off(synth_state *s, int32_t id, int16_t ch, int16_t key) {
  for (int i = 0; i < VOICES; i++) {
    voice *v = &s->voices[i];
    if (v->env_stage == ENV_OFF || v->env_stage == ENV_RELEASE) continue;
    if ((id < 0 || v->note_id == id) && (ch < 0 || v->channel == ch) && (key < 0 || v->key == key)) v->env_stage = ENV_RELEASE;
  }
}
static void synth_event(synth_state *s, double sr, const clap_event_header_t *h) {
  if (h->space_id != CLAP_CORE_EVENT_SPACE_ID) return;
  switch (h->type) {
    case CLAP_EVENT_NOTE_ON: { const clap_event_note_t *e = (const clap_event_note_t *)h; note_on(s, sr, e->note_id, e->port_index, e->channel, e->key, e->velocity); break; }
    case CLAP_EVENT_NOTE_OFF: { const clap_event_note_t *e = (const clap_event_note_t *)h; note_off(s, e->note_id, e->channel, e->key); break; }
    case CLAP_EVENT_NOTE_CHOKE: { const clap_event_note_t *e = (const clap_event_note_t *)h; for (int i = 0; i < VOICES; i++) if ((e->key < 0 || s->voices[i].key == e->key)) s->voices[i].env_stage = ENV_OFF; break; }
    case CLAP_EVENT_PARAM_VALUE: { const clap_event_param_value_t *e = (const clap_event_param_value_t *)h;
      if (e->param_id < S_N) s->v[e->param_id] = clampd(e->value, synth_min[e->param_id], synth_max[e->param_id], synth_def[e->param_id]); break; }
    case CLAP_EVENT_MIDI: {
      const clap_event_midi_t *e = (const clap_event_midi_t *)h; uint8_t st = e->data[0] & 0xF0, ch = e->data[0] & 0x0F;
      if (st == 0x90 && e->data[2]) note_on(s, sr, -1, e->port_index, ch, e->data[1], e->data[2] / 127.0);
      else if (st == 0x80 || st == 0x90) note_off(s, -1, ch, e->data[1]);
      else if (st == 0xB0 && e->data[1] == 123) for (int i = 0; i < VOICES; i++) if (s->voices[i].env_stage != ENV_OFF) s->voices[i].env_stage = ENV_RELEASE;
      break; }
  }
}
static float osc(int wave, float ph, float inc) {
  float t = ph, y;
  if (wave == 0) { y = 2.f * ph - 1.f; /* saw + polyBLEP */
    if (t < inc) { float x = t / inc; y -= x + x - x * x - 1.f; } else if (t > 1.f - inc) { float x = (t - 1.f) / inc; y -= x * x + x + x + 1.f; } }
  else if (wave == 1) { y = ph < 0.5f ? 1.f : -1.f; /* square + polyBLEP on both edges */
    if (t < inc) { float x = t / inc; y += x + x - x * x - 1.f; } else if (t > 1.f - inc) { float x = (t - 1.f) / inc; y += x * x + x + x + 1.f; }
    float t2 = t + 0.5f; if (t2 >= 1.f) t2 -= 1.f;
    if (t2 < inc) { float x = t2 / inc; y -= x + x - x * x - 1.f; } else if (t2 > 1.f - inc) { float x = (t2 - 1.f) / inc; y -= x * x + x + x + 1.f; } }
  else { y = 4.f * (ph < 0.5f ? ph : 1.f - ph) - 1.f; }
  return y;
}
static bool synth_activate(const clap_plugin_t *p, double sr, uint32_t mn, uint32_t mx) {
  (void)mn; (void)mx; dwb_plugin *d = SELF(p); d->sr = sr; d->active = true;
  synth_state *s = (synth_state *)d->impl; for (int i = 0; i < VOICES; i++) s->voices[i].env_stage = ENV_OFF; return true;
}
static void synth_deactivate(const clap_plugin_t *p) { SELF(p)->active = false; }
static void synth_reset(const clap_plugin_t *p) { synth_state *s = (synth_state *)SELF(p)->impl; for (int i = 0; i < VOICES; i++) s->voices[i].env_stage = ENV_OFF; }

static void synth_render(synth_state *s, double sr, float *l, float *r, uint32_t from, uint32_t to) {
  int wave = (int)(s->v[S_WAVE] + 0.5); float level = dwb_db_to_lin((float)s->v[S_LEVEL]);
  float fc = (float)s->v[S_CUTOFF]; if (fc > (float)sr * 0.45f) fc = (float)sr * 0.45f;
  float lpk = 1.f - dwb_exp2(-6.2831853f * fc / (float)sr * 1.442695f);
  float atk = 1.f / (((float)s->v[S_ATTACK] * 0.001f + 0.0005f) * (float)sr);
  float rel = dwb_exp2(-1.f / (((float)s->v[S_RELEASE] * 0.001f + 0.001f) * (float)sr) * 1.442695f * 6.f); /* -> ~-52 dB over the release time */
  for (int vi = 0; vi < VOICES; vi++) {
    voice *v = &s->voices[vi]; if (v->env_stage == ENV_OFF) continue;
    for (uint32_t i = from; i < to; i++) {
      if (v->env_stage == ENV_ATTACK) { v->env += atk; if (v->env >= 1.f) { v->env = 1.f; v->env_stage = ENV_SUSTAIN; } }
      else if (v->env_stage == ENV_RELEASE) { v->env *= rel; if (v->env < 0.0005f) { v->env_stage = ENV_OFF; break; } }
      float y = osc(wave, v->phase, v->inc); v->phase += v->inc; if (v->phase >= 1.f) v->phase -= 1.f;
      v->lp += (y - v->lp) * lpk;
      float o = v->lp * v->env * v->vel * level; l[i] += o; r[i] += o;
    }
  }
}
static clap_process_status synth_process(const clap_plugin_t *p, const clap_process_t *pr) {
  dwb_plugin *d = SELF(p); synth_state *s = (synth_state *)d->impl;
  if (!pr->audio_outputs_count) return CLAP_PROCESS_ERROR;
  clap_audio_buffer_t *out = &pr->audio_outputs[0];
  uint32_t n = pr->frames_count, nev = pr->in_events->size(pr->in_events), ei = 0, pos = 0;
  float *l = out->data32[0], *r = out->data32[out->channel_count > 1 ? 1 : 0];
  for (uint32_t i = 0; i < n; i++) { l[i] = 0.f; if (r != l) r[i] = 0.f; }
  bool was_on[VOICES]; for (int i = 0; i < VOICES; i++) was_on[i] = s->voices[i].env_stage != ENV_OFF;
  while (pos < n) {
    while (ei < nev) { const clap_event_header_t *h = pr->in_events->get(pr->in_events, ei); if (h->time > pos) break; synth_event(s, d->sr, h); ei++; }
    uint32_t end = n;
    if (ei < nev) { uint32_t t = pr->in_events->get(pr->in_events, ei)->time; if (t < end) end = t; }
    synth_render(s, d->sr, l, r == l ? l : r, pos, end);
    pos = end;
  }
  for (int i = 0; i < VOICES; i++) { /* tell the host a voice has fully ended (CLAP_EVENT_NOTE_END) */
    voice *v = &s->voices[i];
    if (was_on[i] && v->env_stage == ENV_OFF && pr->out_events) {
      clap_event_note_t e; dwb_memset(&e, 0, sizeof e);
      e.header.size = sizeof e; e.header.time = n ? n - 1 : 0; e.header.space_id = CLAP_CORE_EVENT_SPACE_ID; e.header.type = CLAP_EVENT_NOTE_END;
      e.note_id = v->note_id; e.port_index = v->port; e.channel = v->channel; e.key = v->key; e.velocity = 0;
      pr->out_events->try_push(pr->out_events, &e.header);
    }
  }
  return CLAP_PROCESS_CONTINUE; /* never SLEEP: browser hosts may drop an AudioWorklet that stops returning true */
}
static void synth_flush(const clap_plugin_t *p, const clap_input_events_t *in, const clap_output_events_t *out) {
  (void)out; dwb_plugin *d = SELF(p); synth_state *s = (synth_state *)d->impl;
  for (uint32_t i = 0, n = in->size(in); i < n; i++) { const clap_event_header_t *h = in->get(in, i); if (h->type == CLAP_EVENT_PARAM_VALUE) synth_event(s, d->sr, h); }
}
static uint32_t synth_params_count(const clap_plugin_t *p) { (void)p; return S_N; }
static bool synth_params_info(const clap_plugin_t *p, uint32_t i, clap_param_info_t *info) {
  (void)p; const uint32_t A = CLAP_PARAM_IS_AUTOMATABLE;
  switch (i) {
    case S_WAVE: set_param(info, S_WAVE, A | CLAP_PARAM_IS_STEPPED | CLAP_PARAM_IS_ENUM, "Wave", "Osc", 0., 2., 0.); break;
    case S_CUTOFF: set_param(info, S_CUTOFF, A, "Cutoff", "Filter", 40., 18000., 8000.); break;
    case S_ATTACK: set_param(info, S_ATTACK, A, "Attack", "Amp", 0., 2000., 5.); break;
    case S_RELEASE: set_param(info, S_RELEASE, A, "Release", "Amp", 1., 5000., 250.); break;
    case S_LEVEL: set_param(info, S_LEVEL, A, "Level", "Amp", -48., 6., -6.); break;
    default: return false;
  }
  return true;
}
static bool synth_params_get(const clap_plugin_t *p, clap_id id, double *out) { if (id >= S_N) return false; *out = ((synth_state *)SELF(p)->impl)->v[id]; return true; }
static bool synth_params_text(const clap_plugin_t *p, clap_id id, double v, char *buf, uint32_t cap) {
  (void)p;
  switch (id) {
    case S_WAVE: dwb_strcpy(buf, cap, v < 0.5 ? "Saw" : v < 1.5 ? "Square" : "Triangle"); return true;
    case S_CUTOFF: return dwb_fmt(buf, cap, v, 0, " Hz");
    case S_ATTACK: case S_RELEASE: return dwb_fmt(buf, cap, v, 0, " ms");
    case S_LEVEL: return dwb_fmt(buf, cap, v, 1, " dB");
  }
  return false;
}
static bool synth_params_value(const clap_plugin_t *p, clap_id id, const char *t, double *out) {
  (void)p;
  if (id == S_WAVE) { *out = (t[0] == 'q' || t[0] == 'Q' || t[1] == 'q') ? 1. : (t[0] == 'T' || t[0] == 't') ? 2. : 0.; return true; }
  return id < S_N ? dwb_parse(t, out) : false;
}
static const clap_plugin_params_t synth_params = { synth_params_count, synth_params_info, synth_params_get, synth_params_text, synth_params_value, synth_flush };
static uint32_t synth_audio_count(const clap_plugin_t *p, bool in) { (void)p; return in ? 0 : 1; }
static bool synth_audio_get(const clap_plugin_t *p, uint32_t i, bool in, clap_audio_port_info_t *info) { (void)p; return stereo_port(in, i, info, 0, 1); }
static const clap_plugin_audio_ports_t synth_audio = { synth_audio_count, synth_audio_get };
static uint32_t synth_note_count(const clap_plugin_t *p, bool in) { (void)p; return in ? 1 : 0; }
static bool synth_note_get(const clap_plugin_t *p, uint32_t i, bool in, clap_note_port_info_t *info) {
  (void)p; if (!in || i) return false;
  info->id = 0; info->supported_dialects = CLAP_NOTE_DIALECT_CLAP | CLAP_NOTE_DIALECT_MIDI; info->preferred_dialect = CLAP_NOTE_DIALECT_CLAP;
  dwb_strcpy(info->name, sizeof info->name, "Notes In"); return true;
}
static const clap_plugin_note_ports_t synth_notes = { synth_note_count, synth_note_get };
static bool synth_state_save(const clap_plugin_t *p, const clap_ostream_t *os) {
  synth_state *s = (synth_state *)SELF(p)->impl; uint32_t magic = 0x31535744u; /* "DWS1" */
  return write_all(os, &magic, 4) && write_all(os, s->v, sizeof s->v);
}
static bool synth_state_load(const clap_plugin_t *p, const clap_istream_t *is) {
  synth_state *s = (synth_state *)SELF(p)->impl; uint32_t magic = 0; double v[S_N];
  if (!read_all(is, &magic, 4) || magic != 0x31535744u || !read_all(is, v, sizeof v)) return false;
  dwb_memcpy(s->v, v, sizeof v); return true;
}
static const clap_plugin_state_t synth_state_ext = { synth_state_save, synth_state_load };
static const void *synth_get_extension(const clap_plugin_t *p, const char *id) {
  (void)p;
  if (dwb_streq(id, CLAP_EXT_AUDIO_PORTS)) return &synth_audio;
  if (dwb_streq(id, CLAP_EXT_NOTE_PORTS)) return &synth_notes;
  if (dwb_streq(id, CLAP_EXT_PARAMS)) return &synth_params;
  if (dwb_streq(id, CLAP_EXT_STATE)) return &synth_state_ext;
  return 0;
}

/* ============================ descriptors + factory ============================ */
static const char *const gain_features[] = { CLAP_PLUGIN_FEATURE_AUDIO_EFFECT, CLAP_PLUGIN_FEATURE_UTILITY, CLAP_PLUGIN_FEATURE_STEREO, 0 };
static const char *const synth_features[] = { CLAP_PLUGIN_FEATURE_INSTRUMENT, CLAP_PLUGIN_FEATURE_SYNTHESIZER, CLAP_PLUGIN_FEATURE_STEREO, 0 };
static const clap_plugin_descriptor_t descriptors[2] = {
  { CLAP_VERSION_INIT, "app.daewaeb.gain", "dæwæb Gain", "dæwæb", "https://github.com/djshellshoxxx/d-w-b", "", "", "0.1.0", "Smoothed stereo gain and polarity", gain_features },
  { CLAP_VERSION_INIT, "app.daewaeb.synth", "dæwæb Synth", "dæwæb", "https://github.com/djshellshoxxx/d-w-b", "", "", "0.1.0", "8-voice saw/square/triangle with low-pass and A/R envelope", synth_features },
};
static void plugin_destroy(const clap_plugin_t *p) { dwb_plugin *d = SELF(p); free(d->impl); free(d); }
static uint32_t factory_count(const clap_plugin_factory_t *f) { (void)f; return 2; }
static const clap_plugin_descriptor_t *factory_desc(const clap_plugin_factory_t *f, uint32_t i) { (void)f; return i < 2 ? &descriptors[i] : 0; }
static const clap_plugin_t *factory_create(const clap_plugin_factory_t *f, const clap_host_t *host, const char *id) {
  (void)f;
  int which = dwb_streq(id, descriptors[0].id) ? 0 : dwb_streq(id, descriptors[1].id) ? 1 : -1;
  if (which < 0 || !clap_version_is_compatible(host->clap_version)) return 0;
  dwb_plugin *d = (dwb_plugin *)malloc(sizeof *d);
  if (!d) return 0;
  dwb_memset(d, 0, sizeof *d);
  d->host = host; d->sr = 44100.;
  d->plugin.desc = &descriptors[which]; d->plugin.plugin_data = d;
  d->plugin.init = plugin_init; d->plugin.destroy = plugin_destroy; d->plugin.start_processing = plugin_start; d->plugin.stop_processing = plugin_stop;
  d->plugin.on_main_thread = plugin_main_thread;
  if (which == 0) {
    gain_state *s = (gain_state *)malloc(sizeof *s); if (!s) { free(d); return 0; } dwb_memset(s, 0, sizeof *s);
    d->impl = s; d->plugin.activate = gain_activate; d->plugin.deactivate = gain_deactivate; d->plugin.reset = gain_reset;
    d->plugin.process = gain_process; d->plugin.get_extension = gain_get_extension;
  } else {
    synth_state *s = (synth_state *)malloc(sizeof *s); if (!s) { free(d); return 0; } dwb_memset(s, 0, sizeof *s); synth_defaults(s);
    d->impl = s; d->plugin.activate = synth_activate; d->plugin.deactivate = synth_deactivate; d->plugin.reset = synth_reset;
    d->plugin.process = synth_process; d->plugin.get_extension = synth_get_extension;
  }
  return &d->plugin;
}
static const clap_plugin_factory_t factory = { factory_count, factory_desc, factory_create };
static bool entry_init(const char *path) { (void)path; return true; }
static void entry_deinit(void) {}
static const void *entry_get_factory(const char *id) { return dwb_streq(id, CLAP_PLUGIN_FACTORY_ID) ? &factory : 0; }
CLAP_EXPORT const clap_plugin_entry_t clap_entry = { CLAP_VERSION_INIT, entry_init, entry_deinit, entry_get_factory };
