import { persistBatchResults } from "./db.js";
import type { WalOrderEntry, WriteAheadLog } from "./wal.js";
import type { PlaceOrderResult } from "@orderbook/orderbook";

interface ColdQueueItem {
  seq: number;
  result: Pick<PlaceOrderResult, "order" | "touchedOrders" | "trades">;
}

export interface ColdSyncStats {
  queued: number;
  inFlight: boolean;
  flushedOrders: number;
  flushedBatches: number;
  lastSyncedSeq: number;
  walLastSeq: number;
  walCheckpointedSeq: number;
}

const DEFAULT_INTERVAL_MS = Number(process.env.COLD_SYNC_INTERVAL_MS) || 50;
const DEFAULT_BATCH_SIZE = Number(process.env.COLD_SYNC_BATCH_SIZE) || 250;

/**
 * Cold-path PostgreSQL archiver.
 * Receives order results asynchronously from the hot path (zero await on HTTP requests),
 * batches them, writes them to PostgreSQL via 1 atomic CTE, and advances the WAL checkpoint.
 */
export class ColdPathSync {
  private readonly wal: WriteAheadLog;
  private queue: ColdQueueItem[] = [];
  private inFlight = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private flushedOrders = 0;
  private flushedBatches = 0;
  private lastSyncedSeq = 0;
  private flushWaiters: Array<() => void> = [];

  constructor(wal: WriteAheadLog) {
    this.wal = wal;
  }

  public start(): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => {
      if (this.queue.length > 0 && !this.inFlight) {
        void this.drain();
      }
    }, DEFAULT_INTERVAL_MS);
    this.timer.unref();
  }

  public enqueue(
    seq: number,
    result: Pick<PlaceOrderResult, "order" | "touchedOrders" | "trades">,
  ): void {
    this.queue.push({ seq, result });
    if (this.queue.length >= DEFAULT_BATCH_SIZE && !this.inFlight) {
      void this.drain();
    }
  }

  public enqueueRecovered(entries: readonly WalOrderEntry[]): void {
    for (const entry of entries) {
      this.queue.push({
        seq: entry.seq,
        result: {
          order: entry.order,
          touchedOrders: entry.touchedOrders,
          trades: entry.trades,
        },
      });
    }
    if (this.queue.length > 0 && !this.inFlight) {
      void this.drain();
    }
  }

  public async flushNow(): Promise<void> {
    if (this.queue.length === 0 && !this.inFlight) return;
    const promise = new Promise<void>((resolve) => {
      this.flushWaiters.push(resolve);
    });
    if (!this.inFlight) {
      void this.drain();
    }
    return promise;
  }

  public stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public stats(): ColdSyncStats {
    return {
      queued: this.queue.length,
      inFlight: this.inFlight,
      flushedOrders: this.flushedOrders,
      flushedBatches: this.flushedBatches,
      lastSyncedSeq: this.lastSyncedSeq,
      walLastSeq: this.wal.getLastSeq(),
      walCheckpointedSeq: this.wal.getCheckpointedSeq(),
    };
  }

  private async drain(): Promise<void> {
    if (this.inFlight) return;
    this.inFlight = true;

    try {
      while (this.queue.length > 0) {
        const batch = this.queue.splice(0, Math.max(DEFAULT_BATCH_SIZE, this.queue.length));
        const ok = await persistBatchResults(batch.map((item) => item.result));
        if (!ok) {
          // Put back at front if Postgres is temporarily down; retry on next interval
          this.queue.unshift(...batch);
          break;
        }
        const maxSeq = batch[batch.length - 1].seq;
        this.flushedOrders += batch.length;
        this.flushedBatches += 1;
        this.lastSyncedSeq = maxSeq;
        this.wal.markCheckpointed(maxSeq);
      }
    } finally {
      this.inFlight = false;
      if (this.queue.length === 0 && this.flushWaiters.length > 0) {
        const waiters = this.flushWaiters;
        this.flushWaiters = [];
        for (const resolve of waiters) resolve();
      }
    }
  }
}
