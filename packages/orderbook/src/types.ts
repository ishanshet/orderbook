import type { PriceLevelNode } from "./avl.js";

export type OrderSide = "bid" | "ask";

export type OrderStatus = "open" | "partial" | "filled";

export interface Order {
  id: string;
  side: OrderSide;
  price: number;
  qty: number;
  remaining: number;
  timestamp: string;
}

export interface PlacedOrder extends Order {
  filled: number;
  status: OrderStatus;
}

export interface PlaceOrderInput {
  price: number;
  qty: number;
}

export interface Trade {
  id: string;
  price: number;
  qty: number;
  side: OrderSide;
  buyOrderId: string;
  sellOrderId: string;
  timestamp: string;
}

/** Immutable singly-linked trade node for O(1) trade recording. */
export interface TradeListNode {
  readonly trade: Trade;
  readonly next: TradeListNode | null;
}

export interface OrderBookLevel {
  price: number;
  qty: number;
  total: number;
  orders: number;
}

export interface OrderBookSnapshot {
  bids: OrderBookLevel[];
  asks: OrderBookLevel[];
  bestBid: number | null;
  bestAsk: number | null;
  spread: number | null;
  midPrice: number | null;
  lastPrice: number | null;
}

export interface OrderBookState {
  readonly bidTree: PriceLevelNode | null;
  readonly askTree: PriceLevelNode | null;
  readonly tradeHead: TradeListNode | null;
  readonly bidCount: number;
  readonly askCount: number;
  readonly tradeCount: number;
  readonly bestBidPrice: number | null;
  readonly bestAskPrice: number | null;
  readonly lastTradePrice: number | null;
  readonly nextOrderSeq: number;
  readonly nextTradeSeq: number;
  /** Lazily materialized views of the underlying AVL trees & trade list. */
  readonly bids: readonly Order[];
  readonly asks: readonly Order[];
  readonly trades: readonly Trade[];
}

export interface PlaceOrderOptions {
  now?: () => string;
  maxTrades?: number;
}

export interface PlaceOrderResult {
  state: OrderBookState;
  order: PlacedOrder;
  trades: Trade[];
  touchedOrders: Order[];
}
