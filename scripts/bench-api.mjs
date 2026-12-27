import { execSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createHistogram } from "node:perf_hooks";

const REQUESTS = Number(process.env.BENCH_REQUESTS) || 2_000;
const CONCURRENCY = Number(process.env.BENCH_CONCURRENCY) || 20;
const WARMUP = Number(process.env.BENCH_WARMUP) || 200;
const BENCH_PORT = Number(process.env.BENCH_PORT) || 3098;
const EXTERNAL_URL = process.env.BENCH_URL || "";
const BENCH_DB_NAME = "orderbook_bench";
const BENCH_DB_URL =
  process.env.BENCH_DATABASE_URL ||
  `postgresql://orderbook:orderbook@127.0.0.1:5432/${BENCH_DB_NAME}`;
const BENCH_WAL_PATH = path.resolve("data", "bench.wal");

const agent = new http.Agent({
  keepAlive: true,
  maxSockets: Math.max(CONCURRENCY * 2, 64),
});

function roundMs(n) {
  return Math.round(n * 1000) / 1000;
}

function fmtMs(ms) {
  return `${ms.toFixed(3)} ms`;
}

function ensureBenchDatabase() {
  try {
    const exists = execSync(
      `docker exec orderbook1-postgres psql -U orderbook -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname='${BENCH_DB_NAME}'"`,
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();

    if (exists !== "1") {
      execSync(
        `docker exec orderbook1-postgres psql -U orderbook -d postgres -c "CREATE DATABASE ${BENCH_DB_NAME};"`,
        { stdio: "ignore" },
      );
    }

    execSync(
      `docker exec orderbook1-postgres psql -U orderbook -d ${BENCH_DB_NAME} -c "DROP TABLE IF EXISTS trades, orders;"`,
      { stdio: "ignore" },
    );
    return true;
  } catch {
    return false;
  }
}

async function startTempApi() {
  const dbPrepared = ensureBenchDatabase();
  try {
    fs.rmSync(BENCH_WAL_PATH, { force: true });
  } catch {}

  const cmd = process.platform === "win32" ? "cmd.exe" : "pnpm";
  const args =
    process.platform === "win32"
      ? ["/c", "pnpm.cmd", "--filter", "@orderbook/api", "exec", "tsx", "src/index.ts"]
      : ["--filter", "@orderbook/api", "exec", "tsx", "src/index.ts"];

  const child = spawn(cmd, args, {
    env: {
      ...process.env,
      PORT: String(BENCH_PORT),
      BENCHMARK: "1",
      WAL_PATH: BENCH_WAL_PATH,
      ...(dbPrepared ? { DATABASE_URL: BENCH_DB_URL } : {}),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("API startup timed out")), 15_000);
    child.stdout.on("data", (chunk) => {
      const text = chunk.toString();
      if (text.includes("listening on")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.stderr.on("data", (chunk) => {
      process.stderr.write(chunk);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`API exited early with code ${code}`));
    });
  });

  return child;
}

function stopChild(child) {
  if (!child || !child.pid) return;
  if (process.platform === "win32") {
    try {
      execSync(`taskkill /PID ${child.pid} /T /F`, { stdio: "ignore" });
    } catch {}
  } else {
    child.kill("SIGTERM");
  }
}

let seed = 1337;
function nextRand() {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 0x100000000;
}

function makeOrderPayload(i) {
  const side = i % 2 === 0 ? "bid" : "ask";
  const price = Math.round((99.5 + nextRand() * 1.5) * 100) / 100;
  const qty = Math.round((0.5 + nextRand() * 2.5) * 100) / 100;
  return {
    path: `/api/${side}`,
    body: Buffer.from(`{"price":${price},"qty":${qty}}`),
  };
}

function httpJson(baseUrl, reqPath, method = "GET", bodyBuf = null) {
  const url = new URL(reqPath, baseUrl);
  return new Promise((resolve, reject) => {
    const headers = bodyBuf
      ? {
          "Content-Type": "application/json",
          "Content-Length": bodyBuf.length,
        }
      : undefined;

    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method,
        agent,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          if (!res.statusCode || res.statusCode >= 400) {
            reject(new Error(`${method} ${reqPath} failed HTTP ${res.statusCode}: ${text}`));
            return;
          }
          resolve(JSON.parse(text));
        });
      },
    );
    req.on("error", reject);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

async function sendOrder(baseUrl, i) {
  const { path: reqPath, body } = makeOrderPayload(i);
  const t0 = process.hrtime.bigint();
  await httpJson(baseUrl, reqPath, "POST", body);
  return process.hrtime.bigint() - t0;
}

async function runLoad(baseUrl, total, concurrency, recordHist) {
  const hist = createHistogram();
  let nextIdx = 0;
  const startAll = process.hrtime.bigint();

  async function worker() {
    while (true) {
      const idx = nextIdx++;
      if (idx >= total) break;
      const dtNs = await sendOrder(baseUrl, idx);
      if (recordHist) {
        const n = Number(dtNs);
        hist.record(n >= 1 ? n : 1);
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return { elapsedNs: process.hrtime.bigint() - startAll, hist };
}

const baseUrl = EXTERNAL_URL || `http://127.0.0.1:${BENCH_PORT}`;
let tempChild = null;

try {
  if (!EXTERNAL_URL) {
    console.log(
      `Starting isolated API on ${baseUrl} (WAL: data/bench.wal, Cold DB: ${BENCH_DB_NAME}, BENCHMARK=1)...`,
    );
    tempChild = await startTempApi();
  }

  const health = await httpJson(baseUrl, "/health");

  // Warmup
  await runLoad(baseUrl, WARMUP, Math.min(CONCURRENCY, WARMUP), false);

  // Reset server-side histograms before measured run
  await httpJson(baseUrl, "/internal/bench/reset", "POST");

  // Measured hot-path run
  const { elapsedNs, hist: clientHist } = await runLoad(baseUrl, REQUESTS, CONCURRENCY, true);

  await new Promise((r) => setTimeout(r, 20));
  const serverReport = await httpJson(baseUrl, "/internal/bench");

  // Flush cold-path Postgres archiver and verify completion
  const flushStart = process.hrtime.bigint();
  const flushRes = await httpJson(baseUrl, "/internal/flush", "POST");
  const flushMs = Number(process.hrtime.bigint() - flushStart) / 1e6;

  const totalSec = Number(elapsedNs) / 1e9;
  const rps = Math.round(REQUESTS / totalSec);

  console.log("\n=== Full-Stack API Benchmark (AVL Tree + WAL Hot Path + Cold Postgres) ===");
  console.log(`Target:      ${baseUrl} (cold db: ${health.db})`);
  console.log(`Workload:    ${REQUESTS.toLocaleString()} orders | concurrency=${CONCURRENCY} | warmup=${WARMUP}`);
  console.log(`Elapsed:     ${fmtMs(Number(elapsedNs) / 1e6)} | Throughput: ${rps.toLocaleString()} req/sec`);
  console.log(
    `Cold Sync:   flushed ${flushRes.coldPath.flushedOrders} orders in ${flushRes.coldPath.flushedBatches} batches (final drain: ${fmtMs(flushMs)}, WAL ckpt=${flushRes.coldPath.walCheckpointedSeq}/${flushRes.coldPath.walLastSeq})\n`,
  );

  const row = (label, s) => ({
    stage: label,
    min: fmtMs(s.minMs),
    mean: fmtMs(s.meanMs),
    p50: fmtMs(s.p50Ms),
    p95: fmtMs(s.p95Ms),
    p99: fmtMs(s.p99Ms),
    max: fmtMs(s.maxMs),
  });

  console.table([
    row("1. Matching (AVL Tree + state)", serverReport.matching),
    row("2. WAL Append (hot persistence)", serverReport.wal),
    row("   Sub-processes (1 + 2)", serverReport.subProcesses),
    row("3. HTTP / API Overhead", serverReport.overhead),
    row("4. Server Total (entry->finish)", serverReport.total),
    {
      stage: "5. Client Round-Trip (HTTP)",
      min: fmtMs(roundMs(clientHist.min / 1e6)),
      mean: fmtMs(roundMs(clientHist.mean / 1e6)),
      p50: fmtMs(roundMs(clientHist.percentile(50) / 1e6)),
      p95: fmtMs(roundMs(clientHist.percentile(95) / 1e6)),
      p99: fmtMs(roundMs(clientHist.percentile(99) / 1e6)),
      max: fmtMs(roundMs(clientHist.max / 1e6)),
    },
  ]);
} finally {
  agent.destroy();
  stopChild(tempChild);
}
