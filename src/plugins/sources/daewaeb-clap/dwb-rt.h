/* Freestanding runtime for wasm32 WCLAPs: no libc, no WASI, zero imports.
 * Provides what a WCLAP host needs from a module: malloc/free (exported), plus tiny string/number helpers.
 * License: MIT (dæwæb). */
#pragma once
#include <stddef.h>
#include <stdint.h>
#include <stdbool.h>

extern unsigned char __heap_base; /* defined by wasm-ld */

/* ---- allocator: power-of-two size classes with a free list per class; memory grows on demand ---- */
typedef struct dwb_block { uint32_t cls; uint32_t pad; } dwb_block; /* 8-byte header keeps 8-byte alignment */
static uint8_t *dwb_brk;
static dwb_block *dwb_free_lists[28];

static void *dwb_sbrk(uint32_t bytes) {
  if (!dwb_brk) dwb_brk = (uint8_t *)(((uintptr_t)&__heap_base + 15u) & ~15u);
  uint8_t *p = dwb_brk, *end = p + bytes;
  uint32_t have = (uint32_t)__builtin_wasm_memory_size(0) * 65536u;
  if ((uintptr_t)end > have) {
    uint32_t need = (uint32_t)(((uintptr_t)end - have + 65535u) / 65536u);
    if (__builtin_wasm_memory_grow(0, need) == (size_t)-1) return 0;
  }
  dwb_brk = end;
  return p;
}
__attribute__((export_name("malloc"))) void *malloc(size_t n) {
  uint32_t cls = 4; /* 16-byte minimum payload */
  while (((size_t)1 << cls) < n && cls < 27) cls++;
  if (((size_t)1 << cls) < n) return 0;
  if (dwb_free_lists[cls]) {
    dwb_block *b = dwb_free_lists[cls];
    dwb_free_lists[cls] = *(dwb_block **)(b + 1);
    return b + 1;
  }
  dwb_block *b = (dwb_block *)dwb_sbrk((uint32_t)(((size_t)1 << cls) + sizeof(dwb_block)));
  if (!b) return 0;
  b->cls = cls;
  return b + 1;
}
void free(void *p) {
  if (!p) return;
  dwb_block *b = (dwb_block *)p - 1;
  *(dwb_block **)p = dwb_free_lists[b->cls];
  dwb_free_lists[b->cls] = b;
}

/* ---- memory / string helpers (bulk-memory lowers these builtins to memory.copy/fill) ---- */
#define dwb_memcpy __builtin_memcpy
#define dwb_memset __builtin_memset
static bool dwb_streq(const char *a, const char *b) {
  while (*a && *a == *b) { a++; b++; }
  return *a == *b;
}
static void dwb_strcpy(char *dst, uint32_t cap, const char *src) {
  uint32_t i = 0;
  if (!cap) return;
  while (src[i] && i + 1 < cap) { dst[i] = src[i]; i++; }
  dst[i] = 0;
}

/* ---- math: exp2/pow-free DSP helpers; sqrtf/floorf are single wasm instructions ---- */
static float dwb_exp2(float x) {
  if (x < -126.f) return 0.f;
  if (x > 126.f) x = 126.f;
  float fl = __builtin_floorf(x), f = x - fl;
  float p = 1.f + f * (0.6931472f + f * (0.2402265f + f * (0.0555041f + f * (0.0096181f + f * 0.0013333f))));
  union { uint32_t u; float f; } s;
  s.u = (uint32_t)((int32_t)fl + 127) << 23;
  return p * s.f;
}
static float dwb_db_to_lin(float db) { return dwb_exp2(db * 0.16609640474f); } /* log2(10)/20 */

/* number -> text, `dec` decimals, then unit suffix; returns false if it doesn't fit */
static bool dwb_fmt(char *out, uint32_t cap, double v, int dec, const char *unit) {
  char tmp[40]; int n = 0;
  if (v < 0) { tmp[n++] = '-'; v = -v; }
  double scale = 1; for (int i = 0; i < dec; i++) scale *= 10;
  uint64_t iv = (uint64_t)(v * scale + 0.5);
  uint64_t ip = iv / (uint64_t)scale, fp = iv % (uint64_t)scale;
  char d[24]; int dn = 0; do { d[dn++] = (char)('0' + ip % 10); ip /= 10; } while (ip);
  while (dn) tmp[n++] = d[--dn];
  if (dec) { tmp[n++] = '.'; for (int i = dec - 1; i >= 0; i--) { uint64_t q = 1; for (int k = 0; k < i; k++) q *= 10; tmp[n++] = (char)('0' + (fp / q) % 10); } }
  for (const char *u = unit; *u && n < 38; u++) tmp[n++] = *u;
  tmp[n] = 0;
  if ((uint32_t)n + 1 > cap) return false;
  dwb_memcpy(out, tmp, (size_t)n + 1);
  return true;
}
/* text -> number (optional sign, digits, one '.'); trailing junk ignored */
static bool dwb_parse(const char *s, double *out) {
  bool neg = false, any = false; double v = 0, frac = 0.1;
  if (*s == '-') { neg = true; s++; }
  while (*s >= '0' && *s <= '9') { v = v * 10 + (*s++ - '0'); any = true; }
  if (*s == '.') { s++; while (*s >= '0' && *s <= '9') { v += (*s++ - '0') * frac; frac *= 0.1; any = true; } }
  if (!any) return false;
  *out = neg ? -v : v;
  return true;
}
