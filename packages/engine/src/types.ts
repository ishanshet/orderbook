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
