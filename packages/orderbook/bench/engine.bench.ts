import { createHistogram } from "node:perf_hooks";
import {
  createEmptyBookState,
  placeAsk,
  placeBid,
  seedSampleBook,
  type OrderBookState,
} from "../src/index.js";

const WARMUP = Number(process.env.BENCH_WARMUP) || 2_000;
const ITERATIONS = Number(process.env.BENCH_ITERATIONS) || 20_000;

function formatUs(ns: number): string {
  return `${(ns / 1_000).toFixed(2)} µs`;
}

function formatMs(ns: number): string {
  return `${(ns / 1e6).toFixed(3)} ms`;
}

// Deterministic pseudo-random generator for reproducible runs
let seed = 42;
function nextRand(): number {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 0x100000000;
}

function nextOrder(i: number): { side: "bid" | "ask"; price: number; qty: number } {
  const side = i % 2 === 0 ? "bid" : "ask";
  // Cluster prices around $100.00 so ~50% cross and ~50% rest
  const offset = (nextRand() - 0.5) * 4;
  const price = Math.round((100 + offset) * 100) / 100;
  const qty = Math.round((0.5 + nextRand() * 4.5) * 100) / 100;
  return { side, price, qty };
}

function runBatch(
  initialState: OrderBookState,
  count: number,
  record: boolean,
): { state: OrderBookState; trades: number; elapsedNs: bigint; hist: ReturnType<typeof createHistogram> } {
  let state = initialState;
  let trades = 0;
  const hist = createHistogram();
  const startAll = process.hrtime.bigint();

  for (let i = 0; i < count; i++) {
    const order = nextOrder(i);
    const t0 = record ? process.hrtime.bigint() : 0n;
    const res =
      order.side === "bid"
        ? placeBid(state, { price: order.price, qty: order.qty })
        : placeAsk(state, { price: order.price, qty: order.qty });
    state = res.state;
    if (record) {
      const dt = Number(process.hrtime.bigint() - t0);
      hist.record(dt >= 1 ? dt : 1);
      trades += res.trades.length;
    }
  }

  return {
    state,
    trades,
    elapsedNs: process.hrtime.bigint() - startAll,
    hist,
  };
}

// 1. Warmup V8 JIT
runBatch(seedSampleBook(createEmptyBookState()).state, WARMUP, false);

// 2. Measured run on a freshly seeded book
const { state: finalState, trades, elapsedNs, hist } = runBatch(
  seedSampleBook(createEmptyBookState()).state,
  ITERATIONS,
  true,
);

const totalSec = Number(elapsedNs) / 1e9;
const opsPerSec = Math.round(ITERATIONS / totalSec);

console.log("\n=== @orderbook/orderbook Pure Engine Micro-Benchmark ===");
console.log(`Orders:       ${ITERATIONS.toLocaleString()} (warmup: ${WARMUP.toLocaleString()})`);
console.log(`Trades:       ${trades.toLocaleString()} matched`);
console.log(`Resting book: ${finalState.bids.length} bids / ${finalState.asks.length} asks`);
console.log(`Total time:   ${formatMs(Number(elapsedNs))}`);
console.log(`Throughput:   ${opsPerSec.toLocaleString()} orders/sec\n`);

console.table([
  {
    stage: "placeBid / placeAsk (pure FIFO)",
    min: formatUs(hist.min),
    mean: formatUs(hist.mean),
    p50: formatUs(hist.percentile(50)),
    p95: formatUs(hist.percentile(95)),
    p99: formatUs(hist.percentile(99)),
    max: formatUs(hist.max),
  },
]);
