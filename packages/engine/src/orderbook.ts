import type {
  Order,
  OrderBookLevel,
  OrderBookSnapshot,
  OrderSide,
  OrderStatus,
  Trade,
} from "./types.js";

function roundTo(value: number, decimals = 8): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

export interface PlacedOrder extends Order {
  filled: number;
  status: OrderStatus;
}

export interface PlaceOrderResult {
  order: PlacedOrder;
  trades: Trade[];
  touchedOrders: Order[];
}

export class OrderBook {
  public bids: Order[] = [];
  public asks: Order[] = [];
  public trades: Trade[] = [];
  private orderSeq = 1;
  private tradeSeq = 1;

  private validate(price: number, qty: number): { price: number; qty: number } {
    const p = Number(price);
    const q = Number(qty);
    if (!Number.isFinite(p) || p <= 0) {
      throw new Error("Price must be a positive number.");
    }
    if (!Number.isFinite(q) || q <= 0) {
      throw new Error("Quantity must be a positive number.");
    }
    return { price: roundTo(p, 2), qty: roundTo(q, 6) };
  }

  public hydrate(openOrders: Order[], trades: Trade[]): void {
    this.bids = [];
    this.asks = [];
    this.trades = [...trades];

    let maxOrderSeq = 0;
    for (const o of openOrders) {
      const match = /^ORD-(\d+)$/.exec(o.id);
      if (match) maxOrderSeq = Math.max(maxOrderSeq, Number(match[1]));
      if (o.remaining > 0) {
        if (o.side === "bid") {
          this.insertBid({ ...o });
        } else {
          this.insertAsk({ ...o });
        }
      }
    }

    let maxTradeSeq = 0;
    for (const t of trades) {
      const match = /^TRD-(\d+)$/.exec(t.id);
      if (match) maxTradeSeq = Math.max(maxTradeSeq, Number(match[1]));
      const buyMatch = /^ORD-(\d+)$/.exec(t.buyOrderId);
      if (buyMatch) maxOrderSeq = Math.max(maxOrderSeq, Number(buyMatch[1]));
      const sellMatch = /^ORD-(\d+)$/.exec(t.sellOrderId);
      if (sellMatch) maxOrderSeq = Math.max(maxOrderSeq, Number(sellMatch[1]));
    }

    this.orderSeq = Math.max(this.orderSeq, maxOrderSeq + 1);
    this.tradeSeq = Math.max(this.tradeSeq, maxTradeSeq + 1);
  }

  public placeBid(price: number, qty: number): PlaceOrderResult {
    return this.placeOrder("bid", price, qty);
  }

  public placeAsk(price: number, qty: number): PlaceOrderResult {
    return this.placeOrder("ask", price, qty);
  }

  private placeOrder(side: OrderSide, price: number, qty: number): PlaceOrderResult {
    const validated = this.validate(price, qty);
    const order: Order = {
      id: `ORD-${this.orderSeq++}`,
      side,
      price: validated.price,
      qty: validated.qty,
      remaining: validated.qty,
      timestamp: new Date().toISOString(),
    };

    const executedTrades: Trade[] = [];
    const touchedOrders: Order[] = [];

    if (side === "bid") {
      while (
        order.remaining > 0 &&
        this.asks.length > 0 &&
        this.asks[0].price <= order.price
      ) {
        const bestAsk = this.asks[0];
        const fillQty = roundTo(Math.min(order.remaining, bestAsk.remaining), 6);

        order.remaining = roundTo(order.remaining - fillQty, 6);
        bestAsk.remaining = roundTo(bestAsk.remaining - fillQty, 6);
        touchedOrders.push({ ...bestAsk });

        const trade: Trade = {
          id: `TRD-${this.tradeSeq++}`,
          price: bestAsk.price,
          qty: fillQty,
          side: "bid",
          buyOrderId: order.id,
          sellOrderId: bestAsk.id,
          timestamp: new Date().toISOString(),
        };
        this.trades.unshift(trade);
        executedTrades.push(trade);

        if (bestAsk.remaining <= 0) {
          this.asks.shift();
        }
      }

      if (order.remaining > 0) {
        this.insertBid(order);
      }
    } else {
      while (
        order.remaining > 0 &&
        this.bids.length > 0 &&
        this.bids[0].price >= order.price
      ) {
        const bestBid = this.bids[0];
        const fillQty = roundTo(Math.min(order.remaining, bestBid.remaining), 6);

        order.remaining = roundTo(order.remaining - fillQty, 6);
        bestBid.remaining = roundTo(bestBid.remaining - fillQty, 6);
        touchedOrders.push({ ...bestBid });

        const trade: Trade = {
          id: `TRD-${this.tradeSeq++}`,
          price: bestBid.price,
          qty: fillQty,
          side: "ask",
          buyOrderId: bestBid.id,
          sellOrderId: order.id,
          timestamp: new Date().toISOString(),
        };
        this.trades.unshift(trade);
        executedTrades.push(trade);

        if (bestBid.remaining <= 0) {
          this.bids.shift();
        }
      }

      if (order.remaining > 0) {
        this.insertAsk(order);
      }
    }

    const filled = roundTo(order.qty - order.remaining, 6);
    const status: OrderStatus =
      order.remaining === 0
        ? "filled"
        : order.remaining < order.qty
          ? "partial"
          : "open";

    return {
      order: { ...order, filled, status },
      trades: executedTrades,
      touchedOrders,
    };
  }

  private insertBid(order: Order): void {
    const idx = this.bids.findIndex((o) => o.price < order.price);
    if (idx === -1) {
      this.bids.push(order);
    } else {
      this.bids.splice(idx, 0, order);
    }
  }

  private insertAsk(order: Order): void {
    const idx = this.asks.findIndex((o) => o.price > order.price);
    if (idx === -1) {
      this.asks.push(order);
    } else {
      this.asks.splice(idx, 0, order);
    }
  }

  private aggregateLevels(orders: Order[]): OrderBookLevel[] {
    const map = new Map<number, { price: number; qty: number; orders: number }>();
    for (const o of orders) {
      const existing = map.get(o.price);
      if (existing) {
        existing.qty = roundTo(existing.qty + o.remaining, 6);
        existing.orders += 1;
      } else {
        map.set(o.price, { price: o.price, qty: o.remaining, orders: 1 });
      }
    }

    let cumulative = 0;
    const levels: OrderBookLevel[] = [];
    for (const level of map.values()) {
      cumulative = roundTo(cumulative + level.qty, 6);
      levels.push({
        price: level.price,
        qty: level.qty,
        total: cumulative,
        orders: level.orders,
      });
    }
    return levels;
  }

  public getBookSnapshot(): OrderBookSnapshot {
    const bids = this.aggregateLevels(this.bids);
    const asks = this.aggregateLevels(this.asks);
    const bestBid = bids.length > 0 ? bids[0].price : null;
    const bestAsk = asks.length > 0 ? asks[0].price : null;
    const spread =
      bestBid !== null && bestAsk !== null ? roundTo(bestAsk - bestBid, 2) : null;
    const midPrice =
      bestBid !== null && bestAsk !== null
        ? roundTo((bestAsk + bestBid) / 2, 2)
        : null;
    const lastPrice = this.trades.length > 0 ? this.trades[0].price : midPrice;

    return {
      bids,
      asks,
      bestBid,
      bestAsk,
      spread,
      midPrice,
      lastPrice,
    };
  }

  public getTradeHistory(limit = 50): Trade[] {
    return this.trades.slice(0, limit);
  }

  public seedSampleData(): PlaceOrderResult[] {
    const results: PlaceOrderResult[] = [];
    results.push(this.placeBid(99.5, 4.2));
    results.push(this.placeBid(99.0, 6.5));
    results.push(this.placeBid(98.5, 9.0));
    results.push(this.placeBid(98.0, 12.4));
    results.push(this.placeBid(97.5, 7.8));

    results.push(this.placeAsk(100.5, 3.8));
    results.push(this.placeAsk(101.0, 5.5));
    results.push(this.placeAsk(101.5, 8.2));
    results.push(this.placeAsk(102.0, 11.0));
    results.push(this.placeAsk(102.5, 6.4));

    results.push(this.placeAsk(100.0, 2.0));
    results.push(this.placeBid(100.0, 2.0));
    results.push(this.placeBid(100.2, 1.5));
    results.push(this.placeAsk(100.2, 1.5));
    return results;
  }
}
