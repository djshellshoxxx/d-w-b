// Adapter registry: maps device kinds to adapter factories. One registry per
// runtime (no module-level mutable state), so tests and pages can extend or
// replace adapters without leaking into each other. MIT.
import { isForbiddenKey } from './util.js';

/**
 * @returns {{register(name:string, factory:Function):void, alias(kind:string, name:string):void,
 *   resolve(device:object, descriptor?:object|null):{name:string, factory:Function}, names():string[]}}
 */
export function createRegistry() {
  const factories = new Map();
  const aliases = new Map();
  const checkName = name => {
    if (typeof name !== 'string' || name.length < 1 || name.length > 64 || isForbiddenKey(name)) throw new TypeError('Adapter and kind names must be short plain strings.');
  };
  return {
    register(name, factory) {
      checkName(name);
      if (typeof factory !== 'function') throw new TypeError('An adapter factory must be a function.');
      factories.set(name, factory);
    },
    alias(kind, name) {
      checkName(kind);
      checkName(name);
      aliases.set(kind, name);
    },
    /**
     * Pick the adapter for a device: an attached plugin always uses 'plugin';
     * otherwise an alias for the kind, then a factory named after the kind, then
     * an alias for the descriptor's `effect`, then 'passive'.
     */
    resolve(device, descriptor = null) {
      const candidates = [];
      if (device?.plugin) candidates.push('plugin');
      candidates.push(aliases.get(device?.kind), device?.kind);
      if (descriptor && typeof descriptor.effect === 'string') candidates.push(aliases.get(`effect:${descriptor.effect}`));
      candidates.push('passive');
      for (const name of candidates) {
        if (typeof name === 'string' && factories.has(name)) return { name, factory: factories.get(name) };
      }
      throw new Error('No audio adapter is registered (not even "passive").');
    },
    names: () => [...factories.keys()],
  };
}
