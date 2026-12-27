import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import {
  createEmptyBookState,
  getBookSnapshot,
  getTradeHistory,
  hydrateBookState,
  placeAsk,
  placeBid,
  seedSampleBook,
  type OrderBookSnapshot,
  type OrderBookState,
  type OrderSide,
  type PlaceOrderInput,
} from "@orderbook/orderbook";
import { BENCHMARK_ENABLED, benchCollector } from "./bench.js";
import { ColdPathSync } from "./cold-sync.js";
import {
  closeDb,
  initDb,
  isDbConnected,
  loadPersistedState,
  persistBatchResults,
} from "./db.js";
import { applyWalRecovery, WriteAheadLog } from "./wal.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
dotenv.config({ path: path.resolve(REPO_ROOT, ".env") });

const PORT = Number(process.env.PORT) || 3001;
const WAL_PATH =
  process.env.WAL_PATH || path.resolve(REPO_ROOT, "data", "orderbook.wal");

const wal = new WriteAheadLog(WAL_PATH);
const coldSync = new ColdPathSync(wal);

let bookState: OrderBookState = createEmptyBookState();
let cachedSnapshotState: OrderBookState | null = null;
let cachedSnapshot: OrderBookSnapshot | null = null;
let cachedSnapshotJson = "";

const sseClients = new Set<ServerResponse>();
let sseScheduled = false;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

const JSON_HEADERS = {
  ...CORS_HEADERS,
  "Content-Type": "application/json; charset=utf-8",
};

function getCachedSnapshotJson(): string {
  if (cachedSnapshotState !== bookState || cachedSnapshot === null) {
    cachedSnapshotState = bookState;
    cachedSnapshot = getBookSnapshot(bookState);
    cachedSnapshotJson = JSON.stringify(cachedSnapshot);
  }
  return cachedSnapshotJson;
}

function sendJson(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, JSON_HEADERS);
  res.end(body);
}

function scheduleBroadcast(): void {
  if (sseClients.size === 0 || sseScheduled) return;
  sseScheduled = true;
  setImmediate(() => {
    sseScheduled = false;
    if (sseClients.size === 0) return;
    const bookJson = getCachedSnapshotJson();
    const tradesJson = JSON.stringify(getTradeHistory(bookState));
    const dbState = isDbConnected() ? "connected" : "disconnected";
    const frame = `data: {"book":${bookJson},"trades":${tradesJson},"db":"${dbState}"}\n\n`;
    for (const client of sseClients) {
      client.write(frame);
    }
  });
}

function readJsonBody(
  req: IncomingMessage,
  onDone: (err: Error | null, parsed?: Partial<PlaceOrderInput>) => void,
): void {
  let firstChunk: Buffer | null = null;
  let extraChunks: Buffer[] | null = null;
  let totalLen = 0;

  req.on("data", (chunk: Buffer) => {
    totalLen += chunk.length;
    if (totalLen > 65_536) {
      req.destroy();
      onDone(new Error("Payload too large."));
      return;
    }
    if (firstChunk === null) {
      firstChunk = chunk;
    } else {
      if (extraChunks === null) extraChunks = [firstChunk];
      extraChunks.push(chunk);
    }
  });

  req.on("end", () => {
    try {
      const raw =
        extraChunks !== null
          ? Buffer.concat(extraChunks, totalLen).toString("utf8")
          : firstChunk !== null
            ? firstChunk.toString("utf8")
            : "{}";
      onDone(null, JSON.parse(raw) as Partial<PlaceOrderInput>);
    } catch {
      onDone(new Error("Invalid JSON body."));
    }
  });

  req.on("error", (err) => onDone(err));
}

function handlePlaceOrder(
  side: OrderSide,
  req: IncomingMessage,
  res: ServerResponse,
  requestStartNs: bigint,
): void {
  readJsonBody(req, (err, body) => {
    if (err || !body) {
      sendJson(
        res,
        400,
        JSON.stringify({ error: err?.message ?? `Invalid ${side} order request.` }),
      );
      return;
    }

    try {
      const input: PlaceOrderInput = {
        price: Number(body.price),
        qty: Number(body.qty),
      };

      // 1. Hot-path matching in Persistent AVL Tree (RAM)
      const matchStartNs = BENCHMARK_ENABLED ? process.hrtime.bigint() : 0n;
      const result =
        side === "bid" ? placeBid(bookState, input) : placeAsk(bookState, input);
      bookState = result.state;
      const matchEndNs = BENCHMARK_ENABLED ? process.hrtime.bigint() : 0n;

      // 2. Hot-path durability: append to Write-Ahead Log (OS page cache)
      const walStartNs = BENCHMARK_ENABLED ? process.hrtime.bigint() : 0n;
      const walSeq = wal.append(result);
      const walEndNs = BENCHMARK_ENABLED ? process.hrtime.bigint() : 0n;

      // 3. Cold-path PostgreSQL sync (non-blocking O(1) enqueue)
      coldSync.enqueue(walSeq, result);

      if (BENCHMARK_ENABLED) {
        const matchingNs = matchEndNs - matchStartNs;
        const walNs = walEndNs - walStartNs;
        res.once("finish", () => {
          const totalNs = process.hrtime.bigint() - requestStartNs;
          benchCollector.record(side, matchingNs, walNs, totalNs);
        });
      }

      scheduleBroadcast();

      // Avoid recomputing/re-stringifying the entire book when ?brief=1 is passed or reuse cached JSON
      const bookJson = getCachedSnapshotJson();
      const responseJson =
        `{"order":${JSON.stringify(result.order)},"trades":${JSON.stringify(result.trades)},"book":${bookJson}}`;

      sendJson(res, 201, responseJson);
    } catch (e) {
      const message =
        e instanceof Error ? e.message : `Invalid ${side} order request.`;
      sendJson(res, 400, JSON.stringify({ error: message }));
    }
  });
}

const server = http.createServer((req, res) => {
  const requestStartNs = BENCHMARK_ENABLED ? process.hrtime.bigint() : 0n;
  const method = req.method;
  const url = req.url ?? "/";

  // Fast-path hot routes first
  if (method === "POST") {
    if (url === "/api/bid") {
      handlePlaceOrder("bid", req, res, requestStartNs);
      return;
    }
    if (url === "/api/ask") {
      handlePlaceOrder("ask", req, res, requestStartNs);
      return;
    }
    if (BENCHMARK_ENABLED && url === "/internal/bench/reset") {
      benchCollector.reset();
      sendJson(
        res,
        200,
        JSON.stringify({ status: "reset", startedAt: benchCollector.report().startedAt }),
      );
      return;
    }
    if (BENCHMARK_ENABLED && url === "/internal/flush") {
      void coldSync.flushNow().then(() => {
        sendJson(res, 200, JSON.stringify({ status: "flushed", coldPath: coldSync.stats() }));
      });
      return;
    }
  } else if (method === "GET") {
    if (url === "/api/book") {
      sendJson(res, 200, getCachedSnapshotJson());
      return;
    }
    if (url === "/health") {
      sendJson(
        res,
        200,
        JSON.stringify({
          status: "ok",
          service: "@orderbook/api",
          db: isDbConnected() ? "connected" : "disconnected",
          walSeq: wal.getLastSeq(),
          coldPath: coldSync.stats(),
        }),
      );
      return;
    }
    if (url.startsWith("/api/history")) {
      const qIdx = url.indexOf("?");
      let limit = 50;
      if (qIdx !== -1) {
        const params = new URLSearchParams(url.slice(qIdx + 1));
        const limitParam = Number(params.get("limit"));
        if (Number.isInteger(limitParam) && limitParam > 0) {
          limit = Math.min(limitParam, 500);
        }
      }
      sendJson(res, 200, JSON.stringify({ trades: getTradeHistory(bookState, limit) }));
      return;
    }
    if (url === "/api/stream") {
      res.writeHead(200, {
        ...CORS_HEADERS,
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      const bookJson = getCachedSnapshotJson();
      const tradesJson = JSON.stringify(getTradeHistory(bookState));
      const dbState = isDbConnected() ? "connected" : "disconnected";
      res.write(`data: {"book":${bookJson},"trades":${tradesJson},"db":"${dbState}"}\n\n`);
      sseClients.add(res);
      req.on("close", () => {
        sseClients.delete(res);
      });
      return;
    }
    if (BENCHMARK_ENABLED && url === "/internal/bench") {
      sendJson(res, 200, JSON.stringify(benchCollector.report(coldSync.stats())));
      return;
    }
  } else if (method === "OPTIONS") {
    res.writeHead(204, CORS_HEADERS);
    res.end();
    return;
  }

  sendJson(res, 404, `{"error":"Not found"}`);
});

async function shutdown() {
  coldSync.stop();
  await coldSync.flushNow();
  wal.syncAndClose();
  await closeDb();
  server.close(() => process.exit(0));
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

async function start() {
  const dbReady = await initDb();
  const pendingWalEntries = wal.openAndRecover();

  if (dbReady) {
    const dbState = await loadPersistedState();
    const recovered = applyWalRecovery(
      dbState.openOrders,
      dbState.trades,
      pendingWalEntries,
    );

    if (dbState.hasAnyData || recovered.replayedCount > 0) {
      bookState = hydrateBookState(recovered.openOrders, recovered.trades);
      console.log(
        `Loaded ${recovered.openOrders.length} open orders and ${recovered.trades.length} trades (replayed ${recovered.replayedCount} WAL entries).`,
      );
      if (pendingWalEntries.length > 0) {
        coldSync.enqueueRecovered(pendingWalEntries);
      }
    } else {
      const seeded = seedSampleBook(bookState);
      bookState = seeded.state;
      await persistBatchResults(seeded.results);
      console.log("Seeded initial order book data into PostgreSQL.");
    }
  } else if (pendingWalEntries.length > 0) {
    const recovered = applyWalRecovery([], [], pendingWalEntries);
    bookState = hydrateBookState(recovered.openOrders, recovered.trades);
    console.log(`Recovered ${recovered.replayedCount} WAL entries (PostgreSQL offline).`);
  } else {
    const seeded = seedSampleBook(bookState);
    bookState = seeded.state;
    console.log("Seeded initial in-memory order book data.");
  }

  coldSync.start();

  server.listen(PORT, "127.0.0.1", () => {
    const mode = BENCHMARK_ENABLED ? " [BENCHMARK=1]" : "";
    console.log(`@orderbook/api listening on http://127.0.0.1:${PORT}${mode}`);
  });
}

start();
