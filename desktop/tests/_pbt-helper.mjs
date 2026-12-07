'use strict';

/**
 * Tiny zero-dependency deterministic property-based testing helper for desktop/tests/*.pbt.test.mjs.
 * Uses seeded mulberry32 PRNG and bounded deterministic shrinking.
 */

export const DEFAULT_SEED = 0x5eed1234;
export const DEFAULT_RUNS = 80;

export function resolveSeed(fallback = DEFAULT_SEED) {
  const raw = process.env.PBT_SEED;
  if (raw === undefined || raw.trim() === '') return fallback >>> 0;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? (parsed >>> 0) : fallback >>> 0;
}

export function resolveRuns(fallback = DEFAULT_RUNS) {
  const raw = process.env.PBT_RUNS;
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shrinkInt(value, min, max) {
  const out = [];
  if (min <= 0 && max >= 0 && value !== 0) out.push(0);
  if (value !== min) out.push(min);
  const mid = value > min ? Math.floor((value + min) / 2) : value;
  if (mid !== value && mid >= min && mid <= max && !out.includes(mid)) out.push(mid);
  if (value > min && !out.includes(value - 1)) out.push(value - 1);
  return out;
}

function shrinkArray(items, min, elemShrink) {
  const out = [];
  if (items.length > min) {
    out.push(items.slice(0, min));
    const half = Math.max(min, Math.floor(items.length / 2));
    if (half < items.length) out.push(items.slice(0, half));
    for (let i = 0; i < items.length && out.length < 10; i += 1) {
      out.push([...items.slice(0, i), ...items.slice(i + 1)]);
    }
  }
  for (let i = 0; i < items.length && out.length < 16; i += 1) {
    for (const smaller of elemShrink(items[i]).slice(0, 2)) {
      const next = items.slice();
      next[i] = smaller;
      out.push(next);
    }
  }
  return out;
}

export const ALNUM = 'abcdefghijklmnopqrstuvwxyz0123456789';
export const LOWER = 'abcdefghijklmnopqrstuvwxyz';
export const HEX = '0123456789abcdef';

export const gen = {
  constant: (value) => ({ sample: () => value, shrink: () => [] }),
  constantFrom: (...items) => ({
    sample: (rng) => items[Math.floor(rng() * items.length)],
    shrink: (v) => (items.length > 0 && v !== items[0] ? [items[0]] : []),
  }),
  bool: () => ({
    sample: (rng) => rng() < 0.5,
    shrink: (v) => (v ? [false] : []),
  }),
  int: (min, max) => ({
    sample: (rng) => min + Math.floor(rng() * (max - min + 1)),
    shrink: (v) => shrinkInt(v, min, max),
  }),
  string: ({ min = 0, max = 16, alphabet = ALNUM } = {}) => ({
    sample: (rng) => {
      const len = min + Math.floor(rng() * (max - min + 1));
      let s = '';
      for (let i = 0; i < len; i += 1) s += alphabet[Math.floor(rng() * alphabet.length)];
      return s;
    },
    shrink: (s) => {
      if (s.length <= min) return [];
      const out = [];
      if (min === 0) out.push('');
      const half = Math.max(min, Math.floor(s.length / 2));
      if (half < s.length) out.push(s.slice(0, half));
      if (s.length - 1 >= min) out.push(s.slice(0, -1));
      return out;
    },
  }),
  array: (elemGen, { min = 0, max = 8 } = {}) => ({
    sample: (rng) => {
      const len = min + Math.floor(rng() * (max - min + 1));
      const arr = [];
      for (let i = 0; i < len; i += 1) arr.push(elemGen.sample(rng));
      return arr;
    },
    shrink: (arr) => shrinkArray(arr, min, elemGen.shrink),
  }),
  record: (shape) => {
    const keys = Object.keys(shape);
    return {
      sample: (rng) => {
        const obj = {};
        for (const k of keys) obj[k] = shape[k].sample(rng);
        return obj;
      },
      shrink: (obj) => {
        const out = [];
        for (const k of keys) {
          for (const smaller of shape[k].shrink(obj[k]).slice(0, 3)) {
            out.push({ ...obj, [k]: smaller });
          }
        }
        return out;
      },
    };
  },
  oneOf: (...gens) => ({
    sample: (rng) => gens[Math.floor(rng() * gens.length)].sample(rng),
    shrink: () => [],
  }),
  map: (base, fn) => ({
    sample: (rng) => fn(base.sample(rng)),
    shrink: () => [],
  }),
};

function formatFailure(label, seed, runIndex, value, error) {
  const detail = error && error.message ? error.message : String(error);
  return new Error(`PBT failed${label ? ` [${label}]` : ''} (seed=${seed}, run=${runIndex}, value=${JSON.stringify(value)}): ${detail}`);
}

export function assertProperty(arbitrary, predicate, options = {}) {
  const seed = options.seed ?? resolveSeed();
  const runs = options.runs ?? resolveRuns();
  const rng = mulberry32(seed);
  for (let i = 0; i < runs; i += 1) {
    const sample = arbitrary.sample(rng);
    try {
      const result = predicate(sample, i);
      if (result === false) throw new Error('predicate returned false');
    } catch (initialError) {
      let best = sample;
      let bestError = initialError;
      let improved = true;
      let steps = 0;
      while (improved && steps < 40) {
        improved = false;
        steps += 1;
        for (const candidate of arbitrary.shrink(best)) {
          try {
            const res = predicate(candidate, i);
            if (res === false) throw new Error('predicate returned false');
          } catch (err) {
            best = candidate;
            bestError = err;
            improved = true;
            break;
          }
        }
      }
      throw formatFailure(options.label, seed, i, best, bestError);
    }
  }
}

export async function assertAsyncProperty(arbitrary, predicate, options = {}) {
  const seed = options.seed ?? resolveSeed();
  const runs = options.runs ?? resolveRuns();
  const rng = mulberry32(seed);
  for (let i = 0; i < runs; i += 1) {
    const sample = arbitrary.sample(rng);
    try {
      const result = await predicate(sample, i);
      if (result === false) throw new Error('predicate returned false');
    } catch (initialError) {
      let best = sample;
      let bestError = initialError;
      let improved = true;
      let steps = 0;
      while (improved && steps < 30) {
        improved = false;
        steps += 1;
        for (const candidate of arbitrary.shrink(best)) {
          try {
            const res = await predicate(candidate, i);
            if (res === false) throw new Error('predicate returned false');
          } catch (err) {
            best = candidate;
            bestError = err;
            improved = true;
            break;
          }
        }
      }
      throw formatFailure(options.label, seed, i, best, bestError);
    }
  }
}
