# Stratified A2A Log Sampler

Deterministic stratified sampling over the A2A JSONL action log, using the
same file layout as `backend/a2aQuery.js`.

## Files

- `backend/a2aSampler.js` — implementation
- `tests/a2aSampler.test.js` — harness-based tests

## API

```js
const { A2aSampler } = require("./backend/a2aSampler");
const sampler = new A2aSampler({ dir: "./logs/a2a" });

const { samples, info } = await sampler.sample({
  n: 40,
  allocation: "proportional",  // or "equal"
  seed: 42,                    // optional; omit for time-based randomness
  strata: [
    { key: "action", values: ["raise_alert", "announce"] },
    { key: "source", values: ["watcher", "system"] },
  ],
  filters: { since: "2026-07-25T00:00:00Z" }, // optional a2aQuery-style filters
});
```

## Allocation strategies

- **proportional** (default): each stratum's sample share mirrors its share of
  the matching log records.
- **equal**: every non-empty stratum receives the same target count, capped by
  its available records.

## Determinism & safety

- Same `seed`, `n`, `allocation`, `strata`, `filters`, and log contents always
  produce the same sample.
- The PRNG is a tiny self-contained 32-bit LCG; no external dependencies.
- Every returned record is deep-copied so mutating samples cannot affect the
  source log.
