import fs from "node:fs";
import path from "node:path";
import type { Order, PlacedOrder, PlaceOrderResult, Trade } from "@orderbook/orderbook";

export interface WalOrderEntry {
  seq: number;
  order: PlacedOrder;
  touchedOrders: Order[];
  trades: Trade[];
}

interface WalCheckpointLine {
  ckpt: number;
}

const COMPACT_THRESHOLD_BYTES = 4 * 1024 * 1024; // 4 MB
const FSYNC_INTERVAL_MS = 1_000;

/**
 * Append-only Write-Ahead Log (WAL) for hot-path persistence.
 *
 * Hot-path writes go directly to the OS file descriptor via writeSync (sub-50µs,
 * survives immediate Node process crashes/restarts). A background interval fsyncs
 * to physical disk (Redis everysec-style), and once the cold-path PostgreSQL worker
 * confirms archival, checkpoints advance and old WAL bytes are compacted.
 */
export class WriteAheadLog {
  private readonly filePath: string;
  private fd: number | null = null;
  private lastSeq = 0;
  private checkpointedSeq = 0;
  private dirtyForFsync = false;
  private approxBytes = 0;
  private fsyncTimer: ReturnType<typeof setInterval> | null = null;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  public getFilePath(): string {
    return this.filePath;
  }

  public getLastSeq(): number {
    return this.lastSeq;
  }

  public getCheckpointedSeq(): number {
    return this.checkpointedSeq;
  }

  /**
   * Opens (or creates) the WAL file and returns any entries written after
   * the last durable PostgreSQL checkpoint so startup can replay them.
   */
  public openAndRecover(): WalOrderEntry[] {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });

    const allEntries: WalOrderEntry[] = [];
    let maxSeq = 0;
    let maxCkpt = 0;

    if (fs.existsSync(this.filePath)) {
      const stat = fs.statSync(this.filePath);
      this.approxBytes = stat.size;

      const raw = fs.readFileSync(this.filePath, "utf8");
      const lines = raw.split("\n");
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as Partial<WalOrderEntry & WalCheckpointLine>;
          if (typeof parsed.ckpt === "number") {
            if (parsed.ckpt > maxCkpt) maxCkpt = parsed.ckpt;
          } else if (typeof parsed.seq === "number" && parsed.order) {
            if (parsed.seq > maxSeq) maxSeq = parsed.seq;
            allEntries.push({
              seq: parsed.seq,
              order: parsed.order,
              touchedOrders: parsed.touchedOrders ?? [],
              trades: parsed.trades ?? [],
            });
          }
        } catch {
          // Ignore incomplete/truncated trailing line from a mid-write crash
        }
      }
    }

    this.lastSeq = Math.max(maxSeq, maxCkpt);
    this.checkpointedSeq = maxCkpt;
    this.fd = fs.openSync(this.filePath, "a+");

    this.fsyncTimer = setInterval(() => {
      if (this.fd !== null && this.dirtyForFsync) {
        this.dirtyForFsync = false;
        fs.fsync(this.fd, () => {});
      }
    }, FSYNC_INTERVAL_MS);
    this.fsyncTimer.unref();

    return allEntries.filter((entry) => entry.seq > maxCkpt);
  }

  /**
   * Hot-path append: writes one compact NDJSON record directly to the OS FD.
   * Returns the assigned WAL sequence number.
   */
  public append(result: PlaceOrderResult): number {
    const seq = ++this.lastSeq;
    if (this.fd === null) return seq;

    const line =
      `{"seq":${seq},"order":${JSON.stringify(result.order)},"touchedOrders":${JSON.stringify(result.touchedOrders)},"trades":${JSON.stringify(result.trades)}}\n`;
    const written = fs.writeSync(this.fd, line);
    this.approxBytes += written;
    this.dirtyForFsync = true;
    return seq;
  }

  /**
   * Marks all WAL entries up to `seq` as durably archived in PostgreSQL.
   * Compacts (truncates) the WAL when all records are synced and size exceeds threshold.
   */
  public markCheckpointed(seq: number): void {
    if (seq <= this.checkpointedSeq) return;
    this.checkpointedSeq = seq;
    if (this.fd === null) return;

    if (
      this.checkpointedSeq >= this.lastSeq &&
      this.approxBytes >= COMPACT_THRESHOLD_BYTES
    ) {
      this.truncateAndRewriteCheckpoint();
      return;
    }

    const line = `{"ckpt":${seq}}\n`;
    const written = fs.writeSync(this.fd, line);
    this.approxBytes += written;
    this.dirtyForFsync = true;
  }

  private truncateAndRewriteCheckpoint(): void {
    if (this.fd === null) return;
    try {
      fs.ftruncateSync(this.fd, 0);
      const line = `{"ckpt":${this.checkpointedSeq}}\n`;
      const written = fs.writeSync(this.fd, line);
      this.approxBytes = written;
      this.dirtyForFsync = true;
    } catch {
      // Non-fatal; next checkpoint can retry
    }
  }

  public syncAndClose(): void {
    if (this.fsyncTimer !== null) {
      clearInterval(this.fsyncTimer);
      this.fsyncTimer = null;
    }
    if (this.fd !== null) {
      try {
        fs.fsyncSync(this.fd);
        fs.closeSync(this.fd);
      } catch {
        // ignore close errors on exit
      }
      this.fd = null;
    }
  }
}

/**
 * Merges un-checkpointed WAL entries on top of the openOrders & trades loaded from
 * PostgreSQL so restarts recover 100% of orders/trades even if Postgres cold-sync
 * hadn't flushed before shutdown or crash.
 */
export function applyWalRecovery(
  dbOpenOrders: readonly Order[],
  dbTrades: readonly Trade[],
  walEntries: readonly WalOrderEntry[],
): { openOrders: Order[]; trades: Trade[]; replayedCount: number } {
  if (walEntries.length === 0) {
    return {
      openOrders: [...dbOpenOrders],
      trades: [...dbTrades],
      replayedCount: 0,
    };
  }

  const openMap = new Map<string, Order>();
  for (const order of dbOpenOrders) {
    if (order.remaining > 0) {
      openMap.set(order.id, { ...order });
    }
  }

  const tradeMap = new Map<string, Trade>();
  // dbTrades is newest-first
  for (const trade of dbTrades) {
    tradeMap.set(trade.id, { ...trade });
  }

  const recoveredTradesNewestFirst: Trade[] = [];

  for (const entry of walEntries) {
    const o = entry.order;
    if (o.remaining > 0) {
      openMap.set(o.id, {
        id: o.id,
        side: o.side,
        price: o.price,
        qty: o.qty,
        remaining: o.remaining,
        timestamp: o.timestamp,
      });
    } else {
      openMap.delete(o.id);
    }

    for (const touched of entry.touchedOrders) {
      if (touched.remaining > 0) {
        openMap.set(touched.id, { ...touched });
      } else {
        openMap.delete(touched.id);
      }
    }

    for (const trade of entry.trades) {
      if (!tradeMap.has(trade.id)) {
        tradeMap.set(trade.id, { ...trade });
        recoveredTradesNewestFirst.push({ ...trade });
      }
    }
  }

  recoveredTradesNewestFirst.reverse();
  const mergedTrades = [...recoveredTradesNewestFirst, ...dbTrades];

  return {
    openOrders: Array.from(openMap.values()),
    trades: mergedTrades,
    replayedCount: walEntries.length,
  };
}
