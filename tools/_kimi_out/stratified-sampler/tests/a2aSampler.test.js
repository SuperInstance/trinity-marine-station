/**
 * tests/a2aSampler.test.js
 * Tests for the stratified A2A log sampler.
 */

"use strict";

const fs   = require("fs");
const os   = require("os");
const path = require("path");

const { run, test, assert, assertEq } = require("./_harness");
const { A2aSampler } = require("../backend/a2aSampler");

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), "trinity-a2a-sampler-test-")); }

function writeLog(dir, records, opts = {}) {
  const ts = opts.timestamp || new Date().toISOString();
  const fname = `a2a-${ts.replace(/[:.]/g, "-")}.jsonl`;
  const full = path.join(dir, fname);
  fs.writeFileSync(full, records.map((r, i) => JSON.stringify({ ...r, _seq: i + 1 })).join("\n") + "\n", "utf8");
  if (opts.mtimeMs !== undefined) fs.utimesSync(full, new Date(opts.mtimeMs), new Date(opts.mtimeMs));
  return full;
}

function buildRecords(baseIsoMs) {
  const at = (o) => new Date(baseIsoMs + o).toISOString();
  return [
    { action: "raise_alert", source: "watcher", priority: 0.9, ts: at(0) },
    { action: "raise_alert", source: "watcher", priority: 0.8, ts: at(60_000) },
    { action: "raise_alert", source: "watcher", priority: 0.7, ts: at(120_000) },
    { action: "raise_alert", source: "system",  priority: 0.6, ts: at(180_000) },
    { action: "announce",    source: "narrator", priority: 0.5, ts: at(240_000) },
    { action: "announce",    source: "system",  priority: 0.4, ts: at(300_000) },
    { action: "morph_to_hazard_mode", source: "watcher", priority: 0.95, ts: at(360_000) },
  ];
}

const STRATA = [
  { key: "action", values: ["raise_alert", "announce"] },
  { key: "source", values: ["watcher", "system"] },
];

async function assertRejects(promise, pattern) {
  let thrown = null;
  try { await promise; } catch (e) { thrown = e; }
  if (thrown === null) throw new Error("assertRejects: expected rejection");
  const msg = thrown.message || String(thrown);
  if (!(pattern instanceof RegExp ? pattern.test(msg) : msg.includes(pattern))) {
    throw new Error(`assertRejects: ${JSON.stringify(msg)} did not match ${pattern}`);
  }
}

function keyOf(s) { return `${s.action}|${s.source}`; }

function counts(samples, fn = keyOf) {
  const m = new Map();
  for (const s of samples) m.set(fn(s), (m.get(fn(s)) || 0) + 1);
  return m;
}

async function withRecords(fn) {
  const dir = tmpDir();
  try {
    const baseMs = Date.parse("2026-07-25T12:00:00Z");
    writeLog(dir, buildRecords(baseMs), { mtimeMs: baseMs });
    return await fn(dir);
  } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} }
}

run("a2aSampler", async () => {

  test("empty and missing directories return empty samples", async () => {
    const dir1 = tmpDir();
    try {
      const r1 = await new A2aSampler({ dir: dir1 }).sample({ n: 10, strata: STRATA });
      assertEq(r1.samples.length, 0);
    } finally { try { fs.rmSync(dir1, { recursive: true, force: true }); } catch (_) {} }
    const dir2 = path.join(os.tmpdir(), "trinity-a2a-sampler-missing-", Date.now().toString());
    const r2 = await new A2aSampler({ dir: dir2 }).sample({ n: 10, strata: STRATA });
    assertEq(r2.samples.length, 0);
  });

  test("proportional allocation mirrors distribution", async () => {
    await withRecords(async (dir) => {
      const { samples, info } = await new A2aSampler({ dir }).sample({ n: 4, allocation: "proportional", seed: 7, strata: STRATA });
      assertEq(info.total, 5);
      assertEq(info.returned, 4);
      const c = counts(samples);
      assertEq(c.get("raise_alert|watcher"), 2);
      assertEq(c.get("raise_alert|system"), 1);
      assertEq(c.get("announce|system"), 1);
    });
  });

  test("equal allocation balances strata", async () => {
    await withRecords(async (dir) => {
      const { samples, info } = await new A2aSampler({ dir }).sample({ n: 6, allocation: "equal", seed: 11, strata: STRATA });
      assertEq(info.total, 5);
      assertEq(info.returned, 4, "capped by small strata");
      const c = counts(samples);
      assertEq(c.get("raise_alert|watcher"), 2);
      assertEq(c.get("raise_alert|system"), 1);
      assertEq(c.get("announce|system"), 1);
    });
  });

  test("seed makes sampling deterministic", async () => {
    await withRecords(async (dir) => {
      const a = await new A2aSampler({ dir }).sample({ n: 4, seed: 12345, strata: STRATA });
      const b = await new A2aSampler({ dir }).sample({ n: 4, seed: 12345, strata: STRATA });
      assertEq(a.info.seed, b.info.seed);
      assertEq(JSON.stringify(a.samples), JSON.stringify(b.samples));
      const c = await new A2aSampler({ dir }).sample({ n: 4, seed: 999999, strata: STRATA });
      assert(a.samples.map((s) => s._seq).join(",") !== c.samples.map((s) => s._seq).join(","));
    });
  });

  test("n larger than corpus returns all eligible records", async () => {
    await withRecords(async (dir) => {
      const { samples, info } = await new A2aSampler({ dir }).sample({ n: 100, allocation: "proportional", seed: 3, strata: STRATA });
      assertEq(info.total, 5);
      assertEq(info.returned, 5);
      assertEq(samples.length, 5);
    });
  });

  test("n = 0 returns empty sample", async () => {
    await withRecords(async (dir) => {
      const { samples, info } = await new A2aSampler({ dir }).sample({ n: 0, seed: 5, strata: STRATA });
      assertEq(samples.length, 0);
      assertEq(info.returned, 0);
    });
  });

  test("returned records are deep-copied", async () => {
    const dir = tmpDir();
    try {
      const baseMs = Date.parse("2026-07-25T12:00:00Z");
      writeLog(dir, [{ action: "raise_alert", source: "watcher", payload: { zone: "alpha" }, ts: new Date(baseMs).toISOString() }], { mtimeMs: baseMs });
      const sampler = new A2aSampler({ dir });
      const first = await sampler.sample({ n: 1, seed: 1, strata: STRATA });
      first.samples[0].payload.zone = "mutated";
      const second = await sampler.sample({ n: 1, seed: 1, strata: STRATA });
      assertEq(second.samples[0].payload.zone, "alpha");
    } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} }
  });

  test("filters are applied before stratification", async () => {
    await withRecords(async (dir) => {
      const { samples, info } = await new A2aSampler({ dir }).sample({
        n: 10, allocation: "proportional", seed: 2,
        strata: [{ key: "action", values: ["raise_alert"] }],
        filters: { source: "watcher" },
      });
      assertEq(info.total, 3);
      assertEq(samples.length, 3);
      for (const s of samples) { assertEq(s.action, "raise_alert"); assertEq(s.source, "watcher"); }
    });
  });

  test("records outside stratum values are excluded", async () => {
    await withRecords(async (dir) => {
      const { samples, info } = await new A2aSampler({ dir }).sample({ n: 10, seed: 4, strata: [{ key: "action", values: ["morph_to_hazard_mode"] }] });
      assertEq(info.total, 1);
      assertEq(samples.length, 1);
      assertEq(samples[0].action, "morph_to_hazard_mode");
    });
  });

  test("byStratum metadata reports availability", async () => {
    await withRecords(async (dir) => {
      const { info } = await new A2aSampler({ dir }).sample({ n: 4, allocation: "equal", seed: 8, strata: STRATA });
      const meta = info.byStratum.get("action=raise_alert|source=watcher");
      assert(meta);
      assertEq(meta.available, 3);
      assertEq(meta.values.action, "raise_alert");
      assertEq(meta.values.source, "watcher");
    });
  });

  test("rejects invalid options", async () => {
    const sampler = new A2aSampler({ dir: tmpDir() });
    await assertRejects(sampler.sample({ strata: STRATA }), /opts\.n/);
    await assertRejects(sampler.sample({ n: -1, strata: STRATA }), /opts\.n/);
    await assertRejects(sampler.sample({ n: 1 }), /opts\.strata/);
    await assertRejects(sampler.sample({ n: 1, strata: [{ values: ["x"] }] }), /strata\[0\]\.key/);
    await assertRejects(sampler.sample({ n: 1, strata: [{ key: "a", values: [] }] }), /strata\[0\]\.values/);
    await assertRejects(sampler.sample({ n: 1, strata: STRATA, allocation: "random" }), /allocation/);
    await assertRejects(sampler.sample({ n: 1, strata: STRATA, filters: "bad" }), /filters/);
  });

});
