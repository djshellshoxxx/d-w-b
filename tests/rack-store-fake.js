// Minimal fake IndexedDB for the rack store tests: databases, one object store with out-of-line keys,
// transactions that stay open while promise continuations issue more requests and auto-commit on idle, and that
// wait for each other as native ones do (one that writes runs alone, in the order of creation), request errors
// that abort the transaction, blocked/denied opens, injected quota errors. MIT licence.
// Not a test file (does not match *.test.js). Fidelity is deliberately limited to what the store uses.

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

class FakeRequest {
  constructor() { this.result = undefined; this.error = null; this.onsuccess = null; this.onerror = null; }
}

class FakeTransaction {
  constructor(db, names, mode) {
    this.db = db;
    this.mode = mode;
    this.names = names;
    this.error = null;
    this.oncomplete = null;
    this.onerror = null;
    this.onabort = null;
    this.queue = [];
    this.done = false;
    this.staged = null; // the data this transaction sees, once it has started
    this.pumping = false;
    db.raw.transactions.push(this);
    setTimeout(() => this.#pump(), 0);
  }

  /** Several transactions may read at once. One that writes waits for all before it, and all after it wait for it. */
  #start() {
    if (this.staged) return true;
    const open = this.db.raw.transactions, earlier = open.slice(0, open.indexOf(this));
    if (earlier.some(other => this.mode === 'readwrite' || other.mode === 'readwrite')) return false;
    this.staged = new Map(this.db.raw.data);
    return true;
  }

  #finish() {
    this.done = true;
    const open = this.db.raw.transactions;
    open.splice(open.indexOf(this), 1);
    for (const next of open) setTimeout(() => next.#pump(), 0);
  }

  objectStore(name) {
    if (!this.names.includes(name)) throw new DOMException('No such store.', 'NotFoundError');
    const enqueue = (kind, key, op) => {
      if (this.done) throw new DOMException('Transaction is finished.', 'TransactionInactiveError');
      const request = new FakeRequest();
      this.queue.push({ request, op: () => { this.db.raw.fake.onOperation?.(kind, key); return op(); } });
      if (!this.pumping) setTimeout(() => this.#pump(), 0);
      return request;
    };
    return {
      get: key => enqueue('get', key, () => structuredClone(this.staged.get(key))),
      getAllKeys: () => enqueue('getAllKeys', undefined, () => [...this.staged.keys()].sort()),
      put: (value, key) => enqueue('put', key, () => {
        if (this.mode !== 'readwrite') throw new DOMException('Read-only transaction.', 'ReadOnlyError');
        const injected = this.db.raw.fake.failPut;
        if (injected) { this.db.raw.fake.failPut = null; throw injected; }
        this.staged.set(key, structuredClone(value));
        return key;
      }),
      delete: key => enqueue('delete', key, () => {
        if (this.mode !== 'readwrite') throw new DOMException('Read-only transaction.', 'ReadOnlyError');
        this.staged.delete(key);
      })
    };
  }

  async #pump() {
    if (this.pumping || this.done || !this.#start()) return;
    this.pumping = true;
    while (!this.done) {
      const next = this.queue.shift();
      if (!next) {
        await tick();
        if (!this.queue.length) break;
        continue;
      }
      try {
        next.request.result = next.op();
      } catch (error) {
        next.request.error = error;
        this.#fail(next.request, error);
        return;
      }
      try { next.request.onsuccess?.({ target: next.request }); } catch (error) { this.abort(error); return; }
      await tick();
    }
    this.pumping = false;
    if (!this.done) this.#complete();
  }

  #fail(request, error) {
    request.onerror?.({ target: request });
    this.error = error;
    this.onerror?.({ target: request });
    this.#abortNow();
  }

  #abortNow() {
    if (this.done) return;
    this.#finish();
    this.pumping = false;
    const pending = this.queue.splice(0);
    setTimeout(() => {
      // An abort fails every request that is still waiting, as in a browser.
      for (const { request } of pending) {
        request.error = new DOMException('The transaction was aborted, so the request cannot be fulfilled.', 'AbortError');
        request.onerror?.({ target: request });
        this.onerror?.({ target: request });
      }
      this.onabort?.({ target: this });
    }, 0);
  }

  #complete() {
    if (this.mode === 'readwrite') this.db.raw.data = this.staged;
    this.#finish();
    setTimeout(() => this.oncomplete?.({ target: this }), 0);
  }

  abort(error) {
    if (this.done) throw new DOMException('Transaction is finished.', 'InvalidStateError');
    if (error) this.error = this.error ?? null;
    this.#abortNow();
  }
}

class FakeConnection {
  constructor(raw) {
    this.raw = raw;
    this.closed = false;
    this.onversionchange = null;
    this.onclose = null;
    this.objectStoreNames = { contains: name => raw.stores.has(name) };
  }

  transaction(names, mode = 'readonly') {
    if (this.closed) throw new DOMException('The connection is closed.', 'InvalidStateError');
    const list = Array.isArray(names) ? names : [names];
    for (const name of list) if (!this.raw.stores.has(name)) throw new DOMException(`No object store ${name}.`, 'NotFoundError');
    return new FakeTransaction(this, list, mode);
  }

  close() { this.closed = true; this.raw.connections.delete(this); }
}

/**
 * Fake IDBFactory. Knobs: `blocked` (open never succeeds, onblocked fires), `openError` (open request errors),
 * `throwOnOpen` (open throws synchronously), `failPut` (the next put fails with this error and aborts),
 * `onOperation` (called with the name and key of every request; what it throws fails the request and aborts).
 */
export class FakeIndexedDB {
  constructor() {
    this.databases = new Map();
    this.blocked = false;
    this.openError = null;
    this.throwOnOpen = null;
    this.failPut = null;
    this.onOperation = null;
    this.opened = 0;
  }

  open(name, version = 1) {
    if (this.throwOnOpen) throw this.throwOnOpen;
    const request = new FakeRequest();
    request.onblocked = null;
    request.onupgradeneeded = null;
    request.transaction = { abort() { request.aborted = true; } };
    setTimeout(() => {
      if (this.blocked) { request.onblocked?.({ target: request }); return; }
      if (this.openError) { request.error = this.openError; request.onerror?.({ target: request }); return; }
      let raw = this.databases.get(name);
      const fresh = !raw;
      if (fresh) {
        raw = { name, version, stores: new Set(), data: new Map(), connections: new Set(), transactions: [], fake: this };
        this.databases.set(name, raw);
      }
      const connection = new FakeConnection(raw);
      if (fresh) {
        request.result = { objectStoreNames: connection.objectStoreNames, createObjectStore: store => { raw.stores.add(store); } };
        request.onupgradeneeded?.({ target: request });
        if (request.aborted) { this.databases.delete(name); request.error = new DOMException('Aborted.', 'AbortError'); request.onerror?.({ target: request }); return; }
      }
      raw.connections.add(connection);
      this.opened++;
      request.result = connection;
      request.onsuccess?.({ target: request });
    }, 0);
    return request;
  }

  /** Simulate another tab upgrading the database: connections receive versionchange and close. */
  bumpVersion(name) {
    const raw = this.databases.get(name);
    for (const connection of [...(raw?.connections ?? [])]) connection.onversionchange?.({});
  }

  /** @returns {Map} the raw key/value map of a database (tests) */
  data(name) { return this.databases.get(name)?.data; }
}

/** Web Locks stand-in with a queue and abort signals, as `navigator.locks.request` behaves for exclusive locks. */
export function queueLocks() {
  const held = new Set(), queue = [];
  const run = async (name, callback) => {
    held.add(name);
    try { await Promise.resolve(); return await callback({ name }); } finally {
      held.delete(name);
      const at = queue.findIndex(job => job.name === name);
      if (at >= 0) queue.splice(at, 1)[0].start();
    }
  };
  return {
    held,
    get queued() { return queue.length; },
    request(name, { ifAvailable, signal } = {}, callback) {
      if (ifAvailable && signal) return Promise.reject(new DOMException('signal and ifAvailable', 'NotSupportedError'));
      if (!held.has(name)) return run(name, callback);
      if (ifAvailable) return Promise.resolve(callback(null));
      return new Promise((resolve, reject) => {
        const job = { name, start: () => run(name, callback).then(resolve, reject) };
        queue.push(job);
        signal?.addEventListener('abort', () => {
          const at = queue.indexOf(job);
          if (at < 0) return;
          queue.splice(at, 1);
          reject(new DOMException('aborted', 'AbortError'));
        });
      });
    }
  };
}
