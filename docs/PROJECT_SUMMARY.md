# Order Book (`orderbook1`) — Architecture, Implementation & Performance Summary

A full-stack limit order book monorepo engineered from an initial Excalidraw plan to a sub-100µs, crash-recoverable matching system (**119.6× lower server latency** than the initial v1 baseline).

---

## 1. Monorepo Structure

```text
orderbook1/
├── apps/
│   ├── api/                 # @orderbook/api — Native node:http server, WAL, cold-path Postgres sync (:3001)
│   └── web/                 # @orderbook/web — Vite + React + Tailwind live trading UI (:5173)
├── packages/
│   ├── orderbook/           # @orderbook/orderbook — Stateless, immutable AVL-tree matching engine + tests + bench
│   ├── db/                  # @orderbook/db — Drizzle ORM schema (orders, trades) & pg Pool client
│   └── engine/              # Legacy stateful engine (unused; superseded by @orderbook/orderbook)
├── scripts/
│   └── bench-api.mjs        # Isolated end-to-end HTTP + WAL + Cold Postgres benchmark runner
├── excalidraw/
│   └── diagram.excalidraw   # Initial architecture & build plan diagram
├── docker-compose.yml       # PostgreSQL 16 (orderbook1-postgres on :5432, volume orderbook1_postgres_data)
└── docs/
    └── PROJECT_SUMMARY.md   # This document
```

---

## 2. System Architecture (Hot Path vs. Cold Path)

The system separates **latency-critical order execution (Hot Path)** from **relational durability and analytics storage (Cold Path)** using an append-only Write-Ahead Log (WAL) as the bridge.

```mermaid
flowchart LR
    UI["Web UI\napps/web :5173\n(React + SSE)"]
    HTTP["Native HTTP API\napps/api :3001\n(node:http)"]
    AVL["Matching Engine\n@orderbook/orderbook\n(Persistent AVL Tree)"]
    WAL["Write-Ahead Log\ndata/orderbook.wal\n(fs.writeSync ~12µs)"]
    COLD["Cold-Path Archiver\ncold-sync.ts\n(Batch 50ms / 250 orders)"]
    PG["PostgreSQL 16\norderbook1-postgres :5432\n(Single-CTE Upsert)"]

    UI -->|"POST /api/bid, /api/ask\n(Vite proxy + CORS)"| HTTP
    HTTP -->|"SSE /api/stream"| UI
    HTTP -->|"1. Match in RAM (~7µs)"| AVL
    HTTP -->|"2. Append (~12µs)"| WAL
    HTTP -.->|"3. O(1) async enqueue"| COLD
    COLD -->|"4. Atomic CTE batch"| PG
    COLD -.->|"5. Advance checkpoint & compact"| WAL
```

### Order Lifecycle (Hot Path — `0.083 ms` mean)

```mermaid
sequenceDiagram
    participant Client as Web UI / Client
    participant API as Native HTTP API (:3001)
    participant AVL as @orderbook/orderbook (AVL Tree)
    participant WAL as Write-Ahead Log (OS FD)
    participant Cold as ColdPathSync (Background)
    participant PG as PostgreSQL (:5432)

    Client->>API: POST /api/bid { price, qty }
    API->>AVL: placeBid(bookState, input)
    AVL-->>API: { state, order, trades, touchedOrders } (0.007 ms)
    API->>API: bookState = result.state
    API->>WAL: wal.append(result) via fs.writeSync (0.012 ms)
    WAL-->>API: walSeq
    API--)Cold: coldSync.enqueue(walSeq, result) (O(1), non-blocking)
    API-->>Client: 201 Created { order, trades, book } (0.083 ms total)
    API--)Client: Coalesced SSE frame on /api/stream

    Note over Cold,PG: Asynchronous Cold Path (every 50 ms or 250 orders)
    Cold->>PG: 1 atomic CTE (jsonb_to_recordset) for full batch
    PG-->>Cold: COMMIT
    Cold->>WAL: markCheckpointed(maxSeq) + compact at 4 MB
```

### Crash & Restart Recovery

On startup (`apps/api/src/index.ts`):
1. Connects to PostgreSQL (`initDb()`) and loads open orders (`remaining > 0`) plus the latest 200 trades (`loadPersistedState()`).
2. Opens `data/orderbook.wal` (`wal.openAndRecover()`), ignores any truncated partial trailing line, finds the highest checkpoint (`{"ckpt": N}`), and returns all order records with `seq > N`.
3. Replays un-checkpointed WAL entries on top of the PostgreSQL snapshot (`applyWalRecovery()`), hydrates the AVL tree (`hydrateBookState()`), and enqueues those replayed entries to `ColdPathSync` so PostgreSQL catches up immediately.
4. If PostgreSQL is empty and no WAL exists, seeds the initial sample order book (`seedSampleBook()`) in a single atomic batch CTE.

---

## 3. Core Components & Data Structures

### `@orderbook/orderbook` — Stateless, Immutable Matching Engine
- **Persistent AVL Balanced BST (`packages/orderbook/src/avl.ts`)**:
  - Stores one `PriceLevelNode` per distinct price (`price`, `orders` FIFO queue, pre-aggregated `totalQty`, `height`, `left`, `right`).
  - Copy-on-write path updates touch only `O(log P)` nodes (~9 nodes at 400 price levels) instead of copying thousands of resting orders.
  - Strictly self-balancing via LL, RR, LR, and RL rotations.
- **O(1) Best Bid/Ask & O(1) Trade List (`packages/orderbook/src/state.ts`, `matcher.ts`)**:
  - Caches `bestBidPrice`, `bestAskPrice`, `lastTradePrice`, and order counts directly on `OrderBookState` so non-crossing orders skip the opposite tree in `O(1)`.
  - Appends matched trades via an immutable singly-linked list (`TradeListNode`) in `O(1)`—eliminating full-history array copies.
  - Exposes `.bids`, `.asks`, and `.trades` via lazy WeakMap-cached getters so matching never allocates flat arrays unless explicitly read.
  - Millisecond-cached ISO timestamps (`fastIsoNow()`) avoid redundant `Date.prototype.toISOString()` formatting within the same millisecond.
- **Direct Tree Snapshots (`packages/orderbook/src/snapshot.ts`)**:
  - `getBookSnapshot()` walks only price-level nodes (each already carrying `totalQty` and `orders.length`), avoiding `Map` re-aggregation.

### `@orderbook/db` — Drizzle ORM & PostgreSQL Schema
- **`orders` table (`packages/db/src/schema.ts`)**: `id` (PK), `side` (`'bid'|'ask'`), `price`, `qty`, `remaining`, `status` (`'open'|'partial'|'filled'`), `created_at`.
- **`trades` table (`packages/db/src/schema.ts`)**: `id` (PK), `price`, `qty`, `side`, `buy_order_id`, `sell_order_id`, `created_at`.
- **Single-Statement Atomic Batch CTE (`apps/api/src/db.ts`)**:
  - Uses `WITH upserted_orders AS (INSERT ... FROM jsonb_to_recordset($1::jsonb) ON CONFLICT (id) DO UPDATE ...) INSERT INTO trades ... FROM jsonb_to_recordset($2::jsonb)`.
  - Deduplicates order mutations per batch via a `Map<string, OrderUpsertRow>` in execution order so multiple fills on the same resting order never conflict.

### `apps/api` — Native HTTP Server, WAL & Cold Sync
- **Native `node:http` (`apps/api/src/index.ts`)**: Eliminates Express router, `body-parser`, and ETag hashing overhead while keeping all routes (`/health`, `/api/book`, `/api/history`, `/api/bid`, `/api/ask`, `/api/stream`) and CORS headers intact.
- **Reference-Memoized Snapshot JSON**: Caches `cachedSnapshotJson` keyed by immutable `bookState` reference.
- **Coalesced SSE Broadcasts**: Schedules at most one frame per `setImmediate` tick when browser tabs are connected, and skips serialization completely when `sseClients.size === 0`.
- **Write-Ahead Log (`apps/api/src/wal.ts`)**: Synchronous OS-level `fs.writeSync` on the hot path (~12 µs), periodic 1-second background `fs.fsync` (Redis `appendfsync everysec` model), `fsyncSync` on graceful shutdown, and automatic compaction at 4 MB once checkpointed.
- **Env-Gated Benchmarking (`apps/api/src/bench.ts`)**: Activated only with `BENCHMARK=1`; uses built-in Node `perf_hooks.createHistogram()` and `res.once("finish")` with zero pollution of public API or SSE payloads.

### `apps/web` — Live Trading UI
- Dark-mode React + Tailwind v4 interface (`apps/web/src/App.tsx`) with Bid/Ask order form, clickable order book levels, depth bars, spread/mid/last header ticker, live trade history, SSE connection badge, and PostgreSQL status indicator.
- Vite dev proxy (`apps/web/vite.config.ts`) forwards `/api/*` and `/health` to `http://127.0.0.1:3001`.

---

## 4. How the Benchmark Table Works

### Column Definitions (Percentiles)
Given `N` measured requests sorted from fastest to slowest:
- **`min`**: Single fastest request.
- **`mean`**: Arithmetic average (`sum ÷ N`).
- **`p50` (median)**: 50% of requests finished faster than this (typical latency).
- **`p95`**: 95% of requests finished faster than this (slowest 5% threshold).
- **`p99`**: 99% of requests finished faster than this (worst-case tail latency).
- **`max`**: Single slowest request.

### Stopwatch Boundaries
1. **Matching**: Right before `placeBid`/`placeAsk` → right after `bookState = result.state`.
2. **Hot Persistence (DB in Gen 1–2 / WAL in Gen 3)**: Right before persistence call → right after it returns.
3. **Sub-processes (`1 + 2`)**: Combined business logic + hot persistence per request.
4. **HTTP / API Overhead**: `Server Total − (1 + 2)` (HTTP routing, CORS, JSON parsing, snapshot serialization, SSE scheduling, socket flush).
5. **Server Total (`entry → finish`)**: Request arrival in HTTP handler → Node's `res.once("finish")` event.
6. **Client Round-Trip**: Benchmark client request start → full JSON response parsed (includes loopback TCP + client scheduling).

---

## 5. Performance Progression (Gen 1 → Gen 3)

### Pure Matching Engine (`pnpm.cmd run bench:engine` — 20,000 orders, 15,613 trades)

| Generation | Data Structure | Throughput | min | mean | p50 | p95 | p99 | max |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| **Gen 1** | Sorted arrays (`O(N)` scan + full copies) | `16,435 /s` | 1.90 µs | 60.33 µs | 29.71 µs | 192.13 µs | 364.03 µs | 1,742.85 µs |
| **Gen 2** | Binary search + structural sharing | `65,802 /s` | 1.30 µs | 14.90 µs | 6.10 µs | 56.41 µs | 77.12 µs | 886.27 µs |
| **Gen 3** | **Persistent AVL BST + O(1) trade list** | **`285,842 /s`** | **0.80 µs** | **3.20 µs** | **1.80 µs** | **5.10 µs** | **10.70 µs** | **2,461.70 µs** |
| *Gain (Gen 1 → 3)* | | ***17.4×*** | | ***18.9×*** | ***16.5×*** | ***37.7×*** | ***34.0×*** | |

### Full-Stack API (`pnpm.cmd run bench:api`)

| Metric | Gen 1: Baseline (`c=10`, 200 orders) | Gen 2: Single-CTE Group Commit (`c=10`, 200 orders) | Gen 3: AVL + WAL + Cold DB (`c=10`, 200 orders) | Gen 3: AVL + WAL + Cold DB (`c=20`, 2,000 orders) | Speedup (Gen 1 → Gen 3) |
|---|---:|---:|---:|---:|---:|
| **Throughput** | `801 req/s` | `1,087 req/s` (`1,995 req/s` at `c=50`) | `7,658 req/s` | **`9,345 req/s`** | **11.7×** |
| **1. Matching (mean / p50 / p99)** | `0.022 / 0.020 / 0.061 ms` | `0.015 / 0.013 / 0.049 ms` | `0.008 / 0.007 / 0.027 ms` | **`0.007 / 0.005 / 0.032 ms`** | **3.1×** |
| **2. Hot Persistence (mean / p50 / p99)** | `9.563 / 8.335 / 23.101 ms` (Postgres) | `5.443 / 5.124 / 10.166 ms` (Postgres CTE) | `0.014 / 0.012 / 0.042 ms` (WAL) | **`0.012 / 0.009 / 0.061 ms`** (WAL) | **796.9× (mean)** |
| **3. API Overhead (mean / p50)** | `0.345 / 0.331 ms` (Express) | `0.557 / 0.500 ms` (Express) | `0.081 / 0.071 ms` (node:http) | **`0.064 / 0.049 ms`** (node:http) | **5.4×** |
| **4. Server Total — Mean** | `9.930 ms` | `6.015 ms` | `0.103 ms` | **`0.083 ms`** | **119.6×** |
| **4. Server Total — p50** | `8.716 ms` | `5.743 ms` | `0.091 ms` | **`0.063 ms`** | **138.3×** |
| **4. Server Total — p95** | `18.104 ms` | `8.225 ms` | `0.185 ms` | **`0.169 ms`** | **107.1×** |
| **4. Server Total — p99** | `23.560 ms` | `10.928 ms` | `0.286 ms` | **`0.322 ms`** | **73.2× (82.4× at `c=10`)** |
| **5. Client Round-Trip — p50 / p99** | `10.863 / 25.706 ms` | `8.229 / 14.361 ms` | **`1.118 / 2.593 ms`** | `1.860 / 6.558 ms` | **9.7× (p50) / 9.9× (p99)** |

---

## 6. Verification Evidence

- **Typecheck & Build**: `pnpm.cmd run typecheck` and `pnpm.cmd run build` pass across all 5 packages.
- **Unit Tests**: `pnpm.cmd --filter @orderbook/orderbook test` — **10/10 passing**, covering strict immutability, FIFO priority, full/partial/multi-level fills, hydration, input validation/rounding, seeding, and a 400-order randomized AVL balance & BST invariant stress test.
- **Cold-Path Durability Check**: After the 2,000-order benchmark (`+200` warmup + `14` seed), PostgreSQL contained **2,214 / 2,214 orders** and **1,746 / 1,746 trades** synced in 5 batches (`WAL ckpt=2200/2200`).
- **Hard-Kill Crash Recovery Test**:
  1. Started API with cold-sync paused (`COLD_SYNC_INTERVAL_MS=60000`) and submitted 25 orders.
  2. Confirmed PostgreSQL still had only the 14 seeded orders (25 new orders existed only in RAM + WAL).
  3. Hard-killed the process (`taskkill /F`), restarted the API, and confirmed `Loaded 35 open orders ... (replayed 25 WAL entries)` with all **39/39 orders** archived to PostgreSQL (`walCheckpointedSeq=25/25`).

---

## 7. Quickstart & Commands

```powershell
# Start PostgreSQL container
docker compose up -d

# Run API (:3001) + Web UI (http://localhost:5173)
pnpm.cmd dev

# Verify types, unit tests, and production builds
pnpm.cmd run typecheck
pnpm.cmd --filter @orderbook/orderbook test
pnpm.cmd run build

# Run benchmarks
pnpm.cmd run bench:engine
pnpm.cmd run bench:api

# Custom benchmark parameters
$env:BENCH_ITERATIONS="50000"; pnpm.cmd run bench:engine
$env:BENCH_REQUESTS="5000"; $env:BENCH_CONCURRENCY="50"; pnpm.cmd run bench:api
```

---

## 8. Potential Next Upgrades

- **Order management**: `DELETE /api/orders/:id` (cancel) and order modification (`O(log P)` lookup via an order-ID index map).
- **Order types**: Market orders, IOC (Immediate-or-Cancel), FOK (Fill-or-Kill).
- **Financial precision & schema hardening**: Switch Postgres `double precision` to integer ticks (`bigint`) or `numeric`, and add foreign keys (`trades.buy_order_id` / `sell_order_id` → `orders.id`).
- **Multi-symbol & streaming**: Multiple trading pairs (`BTC/USD`, `ETH/USD`), WebSockets for bidirectional order entry, and removing the unused `packages/engine` package.
