export interface LatencySummary {
  count: number;
  min_ms: number;
  p50_ms: number;
  p95_ms: number;
  p99_ms: number;
  max_ms: number;
  mean_ms: number;
  ops_per_sec: number;
}

export interface TokenPricing {
  input_per_1m: number;
  cache_read_per_1m: number;
  output_per_1m: number;
}

export const DEFAULT_PRICING: TokenPricing = {
  input_per_1m: 3.0,
  cache_read_per_1m: 0.3,
  output_per_1m: 15.0,
};

function roundNum(val: number, digits = 4): number {
  const factor = 10 ** digits;
  return Math.round(val * factor) / factor;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0];
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export function summarizeLatencies(samplesMs: number[], totalWallMs?: number): LatencySummary {
  if (samplesMs.length === 0) {
    return { count: 0, min_ms: 0, p50_ms: 0, p95_ms: 0, p99_ms: 0, max_ms: 0, mean_ms: 0, ops_per_sec: 0 };
  }
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const mean = sum / sorted.length;
  const wall = totalWallMs && totalWallMs > 0 ? totalWallMs : Math.max(sum, 0.001);
  return {
    count: sorted.length,
    min_ms: roundNum(sorted[0]),
    p50_ms: roundNum(percentile(sorted, 50)),
    p95_ms: roundNum(percentile(sorted, 95)),
    p99_ms: roundNum(percentile(sorted, 99)),
    max_ms: roundNum(sorted[sorted.length - 1]),
    mean_ms: roundNum(mean),
    ops_per_sec: roundNum((sorted.length / wall) * 1000, 1),
  };
}

export function measureSync(iterations: number, warmup: number, fn: (i: number) => void): LatencySummary {
  for (let i = 0; i < warmup; i++) fn(i);
  const samples: number[] = new Array(iterations);
  const tStart = performance.now();
  for (let i = 0; i < iterations; i++) {
    const s = performance.now();
    fn(i);
    samples[i] = performance.now() - s;
  }
  return summarizeLatencies(samples, performance.now() - tStart);
}

export async function measureAsync(
  iterations: number,
  warmup: number,
  fn: (i: number) => Promise<void>,
): Promise<LatencySummary> {
  for (let i = 0; i < warmup; i++) await fn(i);
  const samples: number[] = new Array(iterations);
  const tStart = performance.now();
  for (let i = 0; i < iterations; i++) {
    const s = performance.now();
    await fn(i);
    samples[i] = performance.now() - s;
  }
  return summarizeLatencies(samples, performance.now() - tStart);
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface BootstrapCI {
  mean: number;
  lower: number;
  upper: number;
}

export function bootstrapConfidenceInterval(
  values: number[],
  opts: { iterations?: number; alpha?: number; seed?: number } = {},
): BootstrapCI {
  if (values.length === 0) return { mean: 0, lower: 0, upper: 0 };
  const n = values.length;
  const mean = values.reduce((a, b) => a + b, 0) / n;
  if (n === 1) {
    const m = roundNum(mean, 6);
    return { mean: m, lower: m, upper: m };
  }
  const iters = opts.iterations ?? 1000;
  const alpha = opts.alpha ?? 0.05;
  const rng = mulberry32(opts.seed ?? 42_2026);
  const bootMeans: number[] = new Array(iters);
  for (let b = 0; b < iters; b++) {
    let sum = 0;
    for (let i = 0; i < n; i++) {
      sum += values[Math.floor(rng() * n)];
    }
    bootMeans[b] = sum / n;
  }
  bootMeans.sort((a, b) => a - b);
  const loIdx = Math.max(0, Math.floor((alpha / 2) * iters));
  const hiIdx = Math.min(iters - 1, Math.floor((1 - alpha / 2) * iters));
  return {
    mean: roundNum(mean, 6),
    lower: roundNum(bootMeans[loIdx], 6),
    upper: roundNum(bootMeans[hiIdx], 6),
  };
}

export function computePriceWeightedCostUsd(
  usage: { input_tokens?: number; cache_read_tokens?: number; output_tokens?: number },
  pricing: TokenPricing = DEFAULT_PRICING,
): number {
  const input = Number(usage.input_tokens ?? 0);
  const cacheRead = Number(usage.cache_read_tokens ?? 0);
  const output = Number(usage.output_tokens ?? 0);
  return roundNum(
    (input / 1_000_000) * pricing.input_per_1m +
      (cacheRead / 1_000_000) * pricing.cache_read_per_1m +
      (output / 1_000_000) * pricing.output_per_1m,
    6,
  );
}
