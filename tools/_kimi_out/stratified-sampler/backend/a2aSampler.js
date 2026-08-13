/**
 * backend/a2aSampler.js
 * Stratified, deterministic sampling over the A2A JSONL action log.
 */

"use strict";

const fs   = require("fs");
const path = require("path");
const { promisify } = require("util");

const fsReaddir = promisify(fs.readdir);
const fsStat    = promisify(fs.stat);

const DEFAULT_DIR         = "./logs/a2a";
const DEFAULT_NAME_PREFIX = "a2a";

function makePrng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function hashString(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function resolveSeed(seed) {
  if (seed === undefined || seed === null) return (Date.now() ^ 0x5f3759df) >>> 0;
  if (typeof seed === "string") return hashString(seed);
  if (typeof seed === "number") {
    if (!Number.isFinite(seed)) throw new Error("A2aSampler: seed must be finite");
    return seed >>> 0;
  }
  throw new Error("A2aSampler: seed must be a number or string");
}

function parseIsoMs(s) {
  if (typeof s !== "string") return null;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

function recordMatches(rec, f) {
  if (!rec || typeof rec !== "object" || Array.isArray(rec)) return false;
  if (f.kind !== undefined && rec.kind !== f.kind) return false;
  if (f.action !== undefined && rec.action !== f.action) return false;
  if (f.source !== undefined && rec.source !== f.source) return false;
  if (f.since !== undefined) {
    const recTs = parseIsoMs(rec.ts), sinceMs = parseIsoMs(f.since);
    if (recTs !== null && sinceMs !== null && recTs < sinceMs) return false;
  }
  if (f.until !== undefined) {
    const recTs = parseIsoMs(rec.ts), untilMs = parseIsoMs(f.until);
    if (recTs !== null && untilMs !== null && recTs >= untilMs) return false;
  }
  if (f.minPriority !== undefined && (typeof rec.priority !== "number" || rec.priority < f.minPriority)) return false;
  if (f.maxPriority !== undefined && (typeof rec.priority !== "number" || rec.priority > f.maxPriority)) return false;
  if (f.reasonContains !== undefined && (typeof rec.reason !== "string" || !rec.reason.includes(f.reasonContains))) return false;
  return true;
}

async function listLogFiles(dir, prefix) {
  let entries;
  try { entries = await fsReaddir(dir); }
  catch (err) { return err && err.code === "ENOENT" ? [] : Promise.reject(err); }
  const candidates = entries.filter((n) => n.startsWith(prefix) && n.endsWith(".jsonl"));
  const withMtime = await Promise.all(candidates.map(async (name) => {
    try {
      const st = await fsStat(path.join(dir, name));
      return { name, mtimeMs: st.mtimeMs };
    } catch (_) { return null; }
  }));
  return withMtime.filter(Boolean).sort((a, b) => a.mtimeMs - b.mtimeMs).map((x) => x.name);
}

async function readRecords(dir, prefix, filters, verbose) {
  const out = [];
  for (const fname of await listLogFiles(dir, prefix)) {
    const full = path.join(dir, fname);
    let content;
    try { content = await fs.promises.readFile(full, "utf8"); }
    catch (err) {
      if (verbose) process.stderr.write(`[a2aSampler] skip ${fname}: ${err.message}\n`);
      continue;
    }
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line) continue;
      let rec;
      try { rec = JSON.parse(line); }
      catch (_) {
        if (verbose) process.stderr.write(`[a2aSampler] skip malformed line in ${fname}:${i + 1}\n`);
        continue;
      }
      if (recordMatches(rec, filters)) out.push(JSON.parse(JSON.stringify(rec)));
    }
  }
  return out;
}

function groupByStratum(records, strata) {
  const buckets = new Map();
  for (const rec of records) {
    const values = {};
    let ok = true;
    for (const s of strata) {
      const v = rec[s.key];
      if (!s.values.includes(v)) { ok = false; break; }
      values[s.key] = v;
    }
    if (!ok) continue;
    const key = strata.map((s) => `${s.key}=${rec[s.key]}`).join("|");
    if (!buckets.has(key)) buckets.set(key, { values, recs: [] });
    buckets.get(key).recs.push(rec);
  }
  return buckets;
}

function shuffle(arr, prng) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(prng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function allocateProportional(n, buckets) {
  const total = [...buckets.values()].reduce((sum, b) => sum + b.recs.length, 0);
  if (total === 0) return new Map([...buckets.keys()].map((k) => [k, 0]));
  if (n >= total) return new Map([...buckets.entries()].map(([k, b]) => [k, b.recs.length]));
  const floors = new Map(), fracs = new Map();
  let allocated = 0;
  for (const [key, b] of buckets) {
    const raw = (n * b.recs.length) / total;
    floors.set(key, Math.floor(raw));
    fracs.set(key, raw - Math.floor(raw));
    allocated += Math.floor(raw);
  }
  const deficit = n - allocated;
  const order = [...buckets.keys()].sort((a, b) => fracs.get(b) - fracs.get(a));
  const result = new Map(floors);
  for (let i = 0; i < deficit; i++) {
    const key = order[i % order.length];
    result.set(key, Math.min(result.get(key) + 1, buckets.get(key).recs.length));
  }
  return result;
}

function allocateEqual(n, buckets) {
  const keys = [...buckets.keys()].filter((k) => buckets.get(k).recs.length > 0);
  if (keys.length === 0) return new Map([...buckets.keys()].map((k) => [k, 0]));
  const base = Math.floor(n / keys.length), rem = n % keys.length;
  const result = new Map();
  let i = 0;
  for (const key of buckets.keys()) {
    const avail = buckets.get(key).recs.length;
    result.set(key, avail === 0 ? 0 : Math.min(avail, base + (i < rem ? 1 : 0)));
    if (avail > 0) i++;
  }
  return result;
}

class A2aSampler {
  constructor(opts = {}) {
    this._dir        = path.resolve(opts.dir ?? DEFAULT_DIR);
    this._namePrefix = opts.namePrefix ?? DEFAULT_NAME_PREFIX;
    this._verbose    = Boolean(opts.verbose);
  }

  async sample(opts = {}) {
    if (!opts || typeof opts !== "object" || Array.isArray(opts)) throw new Error("A2aSampler.sample: opts object is required");
    const n = opts.n;
    if (!Number.isInteger(n) || n < 0) throw new Error("A2aSampler.sample: opts.n (non-negative integer) is required");
    const strata = opts.strata;
    if (!Array.isArray(strata) || strata.length === 0) throw new Error("A2aSampler.sample: opts.strata (non-empty array) is required");
    for (let i = 0; i < strata.length; i++) {
      const s = strata[i];
      if (!s || typeof s.key !== "string" || !s.key) throw new Error(`A2aSampler.sample: strata[${i}].key (non-empty string) is required`);
      if (!Array.isArray(s.values) || s.values.length === 0) throw new Error(`A2aSampler.sample: strata[${i}].values (non-empty array) is required`);
    }
    const allocation = opts.allocation ?? "proportional";
    if (allocation !== "proportional" && allocation !== "equal") throw new Error("A2aSampler.sample: opts.allocation must be 'proportional' or 'equal'");
    const filters = opts.filters ?? {};
    if (typeof filters !== "object" || Array.isArray(filters)) throw new Error("A2aSampler.sample: opts.filters must be a plain object");

    const seed = resolveSeed(opts.seed);
    const prng = makePrng(seed);
    const records = await readRecords(this._dir, this._namePrefix, filters, this._verbose);
    const buckets = groupByStratum(records, strata);
    const totalEligible = [...buckets.values()].reduce((sum, b) => sum + b.recs.length, 0);
    const allocator = allocation === "equal" ? allocateEqual : allocateProportional;
    const targets = allocator(n, buckets);

    const byStratum = new Map();
    const samples = [];
    for (const [key, b] of buckets) {
      const target = targets.get(key);
      const picked = shuffle([...b.recs], prng).slice(0, target);
      samples.push(...picked);
      byStratum.set(key, { target, actual: picked.length, available: b.recs.length, values: b.values });
    }

    return { samples, info: { allocation, n, total: totalEligible, returned: samples.length, seed, byStratum } };
  }
}

module.exports = { A2aSampler };
