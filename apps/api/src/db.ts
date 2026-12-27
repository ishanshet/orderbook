import {
  asc,
  checkConnection,
  createDb,
  desc,
  ensureSchema,
  gt,
  orders,
  sql,
  trades,
  type OrderbookDb,
} from "@orderbook/db";
import type { Order, OrderStatus, PlaceOrderResult, Trade } from "@orderbook/orderbook";

type PgPool = ReturnType<typeof createDb>["pool"];

export type PersistableOrderResult = Pick<
  PlaceOrderResult,
  "order" | "touchedOrders" | "trades"
>;

interface OrderUpsertRow {
  id: string;
  side: "bid" | "ask";
  price: number;
  qty: number;
  remaining: number;
  status: OrderStatus;
  created_at: string;
}

interface TradeInsertRow {
  id: string;
  price: number;
  qty: number;
  side: "bid" | "ask";
  buy_order_id: string;
  sell_order_id: string;
  created_at: string;
}

const PERSIST_BATCH_SQL = `
  WITH upserted_orders AS (
    INSERT INTO orders (id, side, price, qty, remaining, status, created_at)
    SELECT id, side, price, qty, remaining, status, created_at
    FROM jsonb_to_recordset($1::jsonb) AS x(
      id text,
      side text,
      price double precision,
      qty double precision,
      remaining double precision,
      status text,
      created_at timestamptz
    )
    ON CONFLICT (id) DO UPDATE SET
      remaining = EXCLUDED.remaining,
      status = EXCLUDED.status
  )
  INSERT INTO trades (id, price, qty, side, buy_order_id, sell_order_id, created_at)
  SELECT id, price, qty, side, buy_order_id, sell_order_id, created_at
  FROM jsonb_to_recordset($2::jsonb) AS x(
    id text,
    price double precision,
    qty double precision,
    side text,
    buy_order_id text,
    sell_order_id text,
    created_at timestamptz
  )
  ON CONFLICT (id) DO NOTHING;
`;

let db: OrderbookDb | null = null;
let pool: PgPool | null = null;
let connected = false;

export function isDbConnected(): boolean {
  return connected;
}

export async function initDb(): Promise<boolean> {
  const instance = createDb(process.env.DATABASE_URL);
  try {
    const ok = await checkConnection(instance.pool);
    if (!ok) {
      connected = false;
      console.warn("PostgreSQL healthcheck failed. Running with WAL + in-memory only.");
      return false;
    }
    await ensureSchema(instance.pool);
    db = instance.db;
    pool = instance.pool;
    connected = true;
    console.log("Connected to PostgreSQL via Drizzle ORM (cold path) and ensured schema.");
    return true;
  } catch (err) {
    connected = false;
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`PostgreSQL unavailable (${msg}). Running with WAL + in-memory only.`);
    return false;
  }
}

export async function loadPersistedState(): Promise<{
  openOrders: Order[];
  trades: Trade[];
  hasAnyData: boolean;
}> {
  if (!db || !connected) {
    return { openOrders: [], trades: [], hasAnyData: false };
  }

  const [orderCountRows, tradeCountRows, openOrderRows, tradeRows] =
    await Promise.all([
      db.select({ count: sql<number>`count(*)::int` }).from(orders),
      db.select({ count: sql<number>`count(*)::int` }).from(trades),
      db
        .select()
        .from(orders)
        .where(gt(orders.remaining, 0))
        .orderBy(asc(orders.createdAt), asc(orders.id)),
      db
        .select()
        .from(trades)
        .orderBy(desc(trades.createdAt), desc(trades.id))
        .limit(200),
    ]);

  const ordersCount = orderCountRows[0]?.count ?? 0;
  const tradesCount = tradeCountRows[0]?.count ?? 0;

  const openOrders: Order[] = openOrderRows.map((row) => ({
    id: row.id,
    side: row.side,
    price: Number(row.price),
    qty: Number(row.qty),
    remaining: Number(row.remaining),
    timestamp: row.createdAt.toISOString(),
  }));

  const mappedTrades: Trade[] = tradeRows.map((row) => ({
    id: row.id,
    price: Number(row.price),
    qty: Number(row.qty),
    side: row.side,
    buyOrderId: row.buyOrderId,
    sellOrderId: row.sellOrderId,
    timestamp: row.createdAt.toISOString(),
  }));

  return {
    openOrders,
    trades: mappedTrades,
    hasAnyData: ordersCount > 0 || tradesCount > 0,
  };
}

function orderStatus(order: Order): OrderStatus {
  if (order.remaining <= 0) return "filled";
  if (order.remaining < order.qty) return "partial";
  return "open";
}

function buildBatchPayload(results: readonly PersistableOrderResult[]): {
  orderRows: OrderUpsertRow[];
  tradeRows: TradeInsertRow[];
} {
  const orderMap = new Map<string, OrderUpsertRow>();
  const tradeRows: TradeInsertRow[] = [];

  for (const result of results) {
    const o = result.order;
    orderMap.set(o.id, {
      id: o.id,
      side: o.side,
      price: o.price,
      qty: o.qty,
      remaining: o.remaining,
      status: o.status,
      created_at: o.timestamp,
    });

    for (const touched of result.touchedOrders) {
      orderMap.set(touched.id, {
        id: touched.id,
        side: touched.side,
        price: touched.price,
        qty: touched.qty,
        remaining: touched.remaining,
        status: orderStatus(touched),
        created_at: touched.timestamp,
      });
    }

    for (const trade of result.trades) {
      tradeRows.push({
        id: trade.id,
        price: trade.price,
        qty: trade.qty,
        side: trade.side,
        buy_order_id: trade.buyOrderId,
        sell_order_id: trade.sellOrderId,
        created_at: trade.timestamp,
      });
    }
  }

  return {
    orderRows: Array.from(orderMap.values()),
    tradeRows,
  };
}

/**
 * Cold-path atomic batch writer: persists N order results in 1 PostgreSQL CTE.
 * Returns true if committed to Postgres, false if Postgres is unavailable or errored.
 */
export async function persistBatchResults(
  results: readonly PersistableOrderResult[],
): Promise<boolean> {
  if (!pool || !connected) return false;
  if (results.length === 0) return true;

  const { orderRows, tradeRows } = buildBatchPayload(results);
  try {
    await pool.query(PERSIST_BATCH_SQL, [
      JSON.stringify(orderRows),
      JSON.stringify(tradeRows),
    ]);
    return true;
  } catch (err) {
    console.error("Cold-path PostgreSQL batch persist failed:", err);
    return false;
  }
}

export async function closeDb(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
    db = null;
    connected = false;
  }
}
