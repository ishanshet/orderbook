import { doublePrecision, pgTable, text, timestamp } from "drizzle-orm/pg-core";

export const orders = pgTable("orders", {
  id: text("id").primaryKey(),
  side: text("side").$type<"bid" | "ask">().notNull(),
  price: doublePrecision("price").notNull(),
  qty: doublePrecision("qty").notNull(),
  remaining: doublePrecision("remaining").notNull(),
  status: text("status").$type<"open" | "partial" | "filled">().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});

export const trades = pgTable("trades", {
  id: text("id").primaryKey(),
  price: doublePrecision("price").notNull(),
  qty: doublePrecision("qty").notNull(),
  side: text("side").$type<"bid" | "ask">().notNull(),
  buyOrderId: text("buy_order_id").notNull(),
  sellOrderId: text("sell_order_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});

export type OrderRow = typeof orders.$inferSelect;
export type NewOrderRow = typeof orders.$inferInsert;
export type TradeRow = typeof trades.$inferSelect;
export type NewTradeRow = typeof trades.$inferInsert;
