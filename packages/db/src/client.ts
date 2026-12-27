import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as schema from "./schema.js";

export const DEFAULT_DATABASE_URL =
  "postgresql://orderbook:orderbook@127.0.0.1:5432/orderbook";

export type OrderbookDb = NodePgDatabase<typeof schema>;

export function createDb(connectionString?: string): {
  pool: Pool;
  db: OrderbookDb;
} {
  const pool = new Pool({
    connectionString:
      connectionString || process.env.DATABASE_URL || DEFAULT_DATABASE_URL,
  });
  const db = drizzle(pool, { schema });
  return { pool, db };
}

export async function checkConnection(pool: Pool): Promise<boolean> {
  try {
    await pool.query("SELECT 1");
    return true;
  } catch {
    return false;
  }
}

export async function ensureSchema(pool: Pool): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS orders (
      id text PRIMARY KEY,
      side text NOT NULL,
      price double precision NOT NULL,
      qty double precision NOT NULL,
      remaining double precision NOT NULL,
      status text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS trades (
      id text PRIMARY KEY,
      price double precision NOT NULL,
      qty double precision NOT NULL,
      side text NOT NULL,
      buy_order_id text NOT NULL,
      sell_order_id text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
  `);
}
