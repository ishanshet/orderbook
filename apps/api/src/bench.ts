import { createHistogram, type RecordableHistogram } from "node:perf_hooks";
import type { OrderSide } from "@orderbook/orderbook";
import type { ColdSyncStats } from "./cold-sync.js";

export const BENCHMARK_ENABLED = process.env.BENCHMARK === "1";

export interface HistogramSummary {
  minMs: number;
  meanMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
}

export interface BenchmarkReport {
  enabled: boolean;
  count: number;
  bySide: { bid: number; ask: number };
  startedAt: string;
  matching: HistogramSummary;
  wal: HistogramSummary;
  subProcesses: HistogramSummary;
  overhead: HistogramSummary;
  total: HistogramSummary;
  coldPath?: ColdSyncStats;
}

function roundMs(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function nsToMs(ns: number): number {
  return roundMs(ns / 1e6);
}

function clampNs(diffNs: bigint): number {
  const n = Number(diffNs);
  return n >= 1 ? Math.round(n) : 1;
}

function summarize(h: RecordableHistogram, count: number): HistogramSummary {
  if (count === 0) {
    return { minMs: 0, meanMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
  }
  return {
    minMs: nsToMs(h.min),
    meanMs: nsToMs(h.mean),
    p50Ms: nsToMs(h.percentile(50)),
    p95Ms: nsToMs(h.percentile(95)),
    p99Ms: nsToMs(h.percentile(99)),
    maxMs: nsToMs(h.max),
  };
}

class OrderBenchmarkCollector {
  private matching = createHistogram();
  private wal = createHistogram();
  private subProcesses = createHistogram();
  private overhead = createHistogram();
  private total = createHistogram();
  private count = 0;
  private bySide = { bid: 0, ask: 0 };
  private startedAt = new Date().toISOString();

  record(
    side: OrderSide,
    matchingNs: bigint,
    walNs: bigint,
    totalNs: bigint,
  ): void {
    const subNs = matchingNs + walNs;
    const overheadNs = totalNs > subNs ? totalNs - subNs : 0n;

    this.matching.record(clampNs(matchingNs));
    this.wal.record(clampNs(walNs));
    this.subProcesses.record(clampNs(subNs));
    this.overhead.record(clampNs(overheadNs));
    this.total.record(clampNs(totalNs));

    this.count += 1;
    this.bySide[side] += 1;
  }

  reset(): void {
    this.matching.reset();
    this.wal.reset();
    this.subProcesses.reset();
    this.overhead.reset();
    this.total.reset();
    this.count = 0;
    this.bySide = { bid: 0, ask: 0 };
    this.startedAt = new Date().toISOString();
  }

  report(coldPath?: ColdSyncStats): BenchmarkReport {
    return {
      enabled: BENCHMARK_ENABLED,
      count: this.count,
      bySide: { ...this.bySide },
      startedAt: this.startedAt,
      matching: summarize(this.matching, this.count),
      wal: summarize(this.wal, this.count),
      subProcesses: summarize(this.subProcesses, this.count),
      overhead: summarize(this.overhead, this.count),
      total: summarize(this.total, this.count),
      coldPath,
    };
  }
}

export const benchCollector = new OrderBenchmarkCollector();
