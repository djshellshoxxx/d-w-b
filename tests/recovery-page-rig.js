// Runs a real tool page module in Node: its imports resolve to the real modules (unless overridden), the DOM is a
// small stand-in and IndexedDB is the fake from rack-store-fake.js, so recovery goes through the real stores.
// Not a test file (does not match *.test.js).
import { readFileSync } from 'node:fs';
import { FakeIndexedDB } from './rack-store-fake.js';
import { encodeWav } from '../src/core/synthesis.js';

export const quota = () => new DOMException('Injected quota', 'QuotaExceededError');
export const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
export async function until(check, what = 'condition', ms = 20000) {
  for (const end = Date.now() + ms; Date.now() < end; await pause(5)) if (check()) return;
  throw new Error('Timed out waiting for ' + (typeof what === 'function' ? what() : what));
}
export async function wavFile(name = 'Clip.wav', frames = 8000) {
  const samples = new Float32Array(frames).fill(.25);
  const wav = encodeWav({ numberOfChannels: 1, sampleRate: 8000, length: frames, getChannelData: () => samples });
  return new File([await wav.arrayBuffer()], name, { type: 'audio/wav' });
}

/** Installs one fake IndexedDB for the test. Pages opened during the test share it like tabs of one browser. */
export function useFakeStorage(t) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  const storage = new FakeIndexedDB();
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: storage });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'indexedDB', previous); else delete globalThis.indexedDB;
  });
  return storage;
}

class Element {
  constructor() {
    this.listeners = []; this.children = []; this.dataset = {}; this.files = []; this.options = [];
    this.value = ''; this.textContent = ''; this.clientWidth = 320; this.width = 320; this.height = 100;
    this.style = { setProperty() {}, removeProperty() {} };
    this.classList = { add() {}, remove() {}, toggle: () => false };
  }
  get valueAsNumber() { return this.value === '' ? NaN : Number(this.value); }
  get parentElement() { return this.parent ??= new Element(); }
  addEventListener(type, callback) { this.listeners.push([type, callback]); }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  setAttribute() {} hasPointerCapture() { return false; } focus() {} add() {} remove() {} click() {}
  querySelector() { return null; } getContext() { return null; }
  getBoundingClientRect() { return { left: 0, width: 0, height: 0 }; }
}
/** Fire an event at an element or window stand-in and wait for its handlers. */
export async function fire(target, type, event = {}) {
  const sent = { type, target, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...event };
  const own = target['on' + type] ? [target['on' + type].call(target, sent)] : [];
  await Promise.all([...own, ...target.listeners.filter(([name]) => name === type).map(([, callback]) => callback.call(target, sent))]);
  return sent;
}

/**
 * Open a page module. `overrides` replaces imported names or browser globals, `expose` lists the page's own
 * functions the test needs.
 */
export async function openPage(file, { overrides = {}, expose = [] } = {}) {
  const url = new URL('../src/' + file, import.meta.url), names = {};
  const source = readFileSync(url, 'utf8').replace(/^import \{(.*)\} from '(.*)';\n/gm, (_, bindings, from) => {
    for (const binding of bindings.split(',')) names[binding.trim()] = from;
    return '\n';
  }).replaceAll('import.meta.url', JSON.stringify(url.href));
  const imported = {};
  for (const [name, from] of Object.entries(names)) if (!(name in overrides)) imported[name] = (await import(new URL(from, url)))[name];
  const nodes = new Map(), created = [], window = new Element();
  const byId = id => {
    const made = created.findLast(node => node.id === id);
    if (made) return made;
    if (!nodes.has(id)) { const node=new Element();node.ownerDocument=document;nodes.set(id,node); }
    return nodes.get(id);
  };
  const make = () => { const node = new Element();node.ownerDocument=document;created.push(node);return node; };
  const document = Object.assign(new Element(),{ getElementById: byId, querySelector: byId, createElement: make, createElementNS: make, body: new Element(), documentElement: new Element() });
  // Ordinary browser identity/DOM ownership, not a replacement for the real
  // sample browser module. The page still mounts and binds its production UI.
  window.parent=window;
  window.location=new URL('https://daw.test/'+file.replace(/\.js$/, '/'));
  const globals = {
    document, window, location:window.location, navigator: {}, confirm: () => true, ResizeObserver: class { observe() {} },
    requestAnimationFrame: () => 0, getComputedStyle: () => ({ getPropertyValue: () => '' }), ...imported, ...overrides
  };
  window.confirm = globals.confirm;
  const run = new Function(...Object.keys(globals), `'use strict';${source}\nreturn {${expose.join(',')}};`);
  const api = run(...Object.values(globals));
  const flush = async () => {
    const waits = [];
    await fire(window, 'dwb-flush', { detail: { waitUntil: promise => waits.push(promise) } });
    return waits;
  };
  const asks = async isTrusted => (await fire(window, 'beforeunload', { isTrusted })).defaultPrevented;
  return {
    api, window, $: byId, text: id => byId(id).textContent,
    /** What the rack does before it removes a close-up: returns the promises the page asked it to wait for. */
    flush,
    /** Whether the browser would ask before it leaves the page. */
    guarded: () => asks(true),
    /**
     * Close the page as the rack does (src/rack/ui/closeup.js): it asks the page with a scripted beforeunload event, lets
     * it save, and asks again. Returns how many saves it waited for and whether it would then ask the user. The rack does
     * not wait for ever: `slow` asks again while the save still runs.
     */
    async close({ slow = false } = {}) {
      if (!await asks(false)) return { saves: 0, asks: false };
      const waits = await flush();
      if (!slow) await Promise.all(waits);
      return { saves: waits.length, asks: await asks(false) };
    }
  };
}
