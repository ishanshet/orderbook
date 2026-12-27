import {
  avlInsertOrder,
  avlMaxNode,
  avlMinNode,
  avlRemoveMax,
  avlRemoveMin,
  avlReplaceMax,
  avlReplaceMin,
  type PriceLevelNode,
} from "./avl.js";
import { buildBookState, createEmptyBookState } from "./state.js";
import type {
  Order,
  OrderBookState,
  OrderSide,
  OrderStatus,
  PlacedOrder,
  PlaceOrderInput,
  PlaceOrderOptions,
  PlaceOrderResult,
  Trade,
  TradeListNode,
} from "./types.js";

let lastIsoMs = 0;
let lastIsoStr = "";

function fastIsoNow(): string {
  const ms = Date.now();
  if (ms !== lastIsoMs) {
    lastIsoMs = ms;
    lastIsoStr = new Date(ms).toISOString();
  }
  return lastIsoStr;
}

function roundPrice(value: number): number {
  return Math.round(value * 100) / 100;
}

function roundQty(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function validateInput(input: PlaceOrderInput): { price: number; qty: number } {
  const rawPrice = Number(input.price);
  const rawQty = Number(input.qty);

  if (!Number.isFinite(rawPrice) || rawPrice <= 0) {
    throw new Error("Price must be a positive number.");
  }
  if (!Number.isFinite(rawQty) || rawQty <= 0) {
    throw new Error("Quantity must be a positive number.");
  }

  const price = roundPrice(rawPrice);
  const qty = roundQty(rawQty);

  if (price <= 0) {
    throw new Error("Price must be a positive number.");
  }
  if (qty <= 0) {
    throw new Error("Quantity must be a positive number.");
  }

  return { price, qty };
}

export function placeOrder(
  state: OrderBookState,
  side: OrderSide,
  input: PlaceOrderInput,
  options?: PlaceOrderOptions,
): PlaceOrderResult {
  const validated = validateInput(input);
  const customNow = options?.now;
  const orderTimestamp = customNow ? customNow() : fastIsoNow();

  let nextOrderSeq = state.nextOrderSeq;
  let nextTradeSeq = state.nextTradeSeq;

  const orderId = `ORD-${nextOrderSeq++}`;
  let remaining = validated.qty;

  const executedTrades: Trade[] = [];
  const touchedOrders: Order[] = [];

  let nextBidTree: PriceLevelNode | null = state.bidTree;
  let nextAskTree: PriceLevelNode | null = state.askTree;
  let nextBidCount = state.bidCount;
  let nextAskCount = state.askCount;
  let nextBestBid = state.bestBidPrice;
  let nextBestAsk = state.bestAskPrice;
  let nextTradeHead: TradeListNode | null = state.tradeHead;
  let nextTradeCount = state.tradeCount;
  let nextLastTradePrice = state.lastTradePrice;

  if (side === "bid") {
    // Fast O(1) check against cached bestAskPrice before touching the AVL tree
    if (nextBestAsk !== null && nextBestAsk <= validated.price) {
      while (remaining > 0 && nextAskTree !== null) {
        const bestLevel = avlMinNode(nextAskTree)!;
        if (bestLevel.price > validated.price) {
          nextBestAsk = bestLevel.price;
          break;
        }

        const levelOrders = bestLevel.orders;
        const levelLen = levelOrders.length;
        let idx = 0;
        let levelQty = bestLevel.totalQty;
        let partialOrder: Order | null = null;

        while (remaining > 0 && idx < levelLen) {
          const resting = levelOrders[idx];
          const fillQty = roundQty(Math.min(remaining, resting.remaining));
          remaining = roundQty(remaining - fillQty);
          levelQty = roundQty(levelQty - fillQty);

          const updatedResting: Order = {
            ...resting,
            remaining: roundQty(resting.remaining - fillQty),
          };
          touchedOrders.push(updatedResting);

          const trade: Trade = {
            id: `TRD-${nextTradeSeq++}`,
            price: resting.price,
            qty: fillQty,
            side: "bid",
            buyOrderId: orderId,
            sellOrderId: resting.id,
            timestamp: customNow ? customNow() : orderTimestamp,
          };
          executedTrades.push(trade);
          nextTradeHead = { trade, next: nextTradeHead };
          nextTradeCount += 1;
          nextLastTradePrice = trade.price;

          if (updatedResting.remaining <= 0) {
            idx += 1;
            nextAskCount -= 1;
          } else {
            partialOrder = updatedResting;
            break;
          }
        }

        if (idx === levelLen && partialOrder === null) {
          // Entire price level consumed -> remove min node in O(log P)
          nextAskTree = avlRemoveMin(nextAskTree);
          const nextMin = avlMinNode(nextAskTree);
          nextBestAsk = nextMin ? nextMin.price : null;
        } else {
          // Price level still has remaining orders -> path-copy min node in O(log P)
          const remainingOrders = levelOrders.slice(idx);
          if (partialOrder !== null) {
            remainingOrders[0] = partialOrder;
          }
          nextAskTree = avlReplaceMin(nextAskTree, remainingOrders, levelQty);
          nextBestAsk = bestLevel.price;
        }
      }
    }

    if (remaining > 0) {
      nextBidTree = avlInsertOrder(nextBidTree, {
        id: orderId,
        side: "bid",
        price: validated.price,
        qty: validated.qty,
        remaining,
        timestamp: orderTimestamp,
      });
      nextBidCount += 1;
      if (nextBestBid === null || validated.price > nextBestBid) {
        nextBestBid = validated.price;
      }
    }
  } else {
    // Fast O(1) check against cached bestBidPrice before touching the AVL tree
    if (nextBestBid !== null && nextBestBid >= validated.price) {
      while (remaining > 0 && nextBidTree !== null) {
        const bestLevel = avlMaxNode(nextBidTree)!;
        if (bestLevel.price < validated.price) {
          nextBestBid = bestLevel.price;
          break;
        }

        const levelOrders = bestLevel.orders;
        const levelLen = levelOrders.length;
        let idx = 0;
        let levelQty = bestLevel.totalQty;
        let partialOrder: Order | null = null;

        while (remaining > 0 && idx < levelLen) {
          const resting = levelOrders[idx];
          const fillQty = roundQty(Math.min(remaining, resting.remaining));
          remaining = roundQty(remaining - fillQty);
          levelQty = roundQty(levelQty - fillQty);

          const updatedResting: Order = {
            ...resting,
            remaining: roundQty(resting.remaining - fillQty),
          };
          touchedOrders.push(updatedResting);

          const trade: Trade = {
            id: `TRD-${nextTradeSeq++}`,
            price: resting.price,
            qty: fillQty,
            side: "ask",
            buyOrderId: resting.id,
            sellOrderId: orderId,
            timestamp: customNow ? customNow() : orderTimestamp,
          };
          executedTrades.push(trade);
          nextTradeHead = { trade, next: nextTradeHead };
          nextTradeCount += 1;
          nextLastTradePrice = trade.price;

          if (updatedResting.remaining <= 0) {
            idx += 1;
            nextBidCount -= 1;
          } else {
            partialOrder = updatedResting;
            break;
          }
        }

        if (idx === levelLen && partialOrder === null) {
          nextBidTree = avlRemoveMax(nextBidTree);
          const nextMax = avlMaxNode(nextBidTree);
          nextBestBid = nextMax ? nextMax.price : null;
        } else {
          const remainingOrders = levelOrders.slice(idx);
          if (partialOrder !== null) {
            remainingOrders[0] = partialOrder;
          }
          nextBidTree = avlReplaceMax(nextBidTree, remainingOrders, levelQty);
          nextBestBid = bestLevel.price;
        }
      }
    }

    if (remaining > 0) {
      nextAskTree = avlInsertOrder(nextAskTree, {
        id: orderId,
        side: "ask",
        price: validated.price,
        qty: validated.qty,
        remaining,
        timestamp: orderTimestamp,
      });
      nextAskCount += 1;
      if (nextBestAsk === null || validated.price < nextBestAsk) {
        nextBestAsk = validated.price;
      }
    }
  }

  const filled = roundQty(validated.qty - remaining);
  const status: OrderStatus =
    remaining === 0 ? "filled" : remaining < validated.qty ? "partial" : "open";

  const placedOrder: PlacedOrder = {
    id: orderId,
    side,
    price: validated.price,
    qty: validated.qty,
    remaining,
    timestamp: orderTimestamp,
    filled,
    status,
  };

  const nextState = buildBookState(
    nextBidTree,
    nextAskTree,
    nextTradeHead,
    nextBidCount,
    nextAskCount,
    nextTradeCount,
    nextBestBid,
    nextBestAsk,
    nextLastTradePrice,
    nextOrderSeq,
    nextTradeSeq,
  );

  return {
    state: nextState,
    order: placedOrder,
    trades: executedTrades,
    touchedOrders,
  };
}

export function placeBid(
  state: OrderBookState,
  input: PlaceOrderInput,
  options?: PlaceOrderOptions,
): PlaceOrderResult {
  return placeOrder(state, "bid", input, options);
}

export function placeAsk(
  state: OrderBookState,
  input: PlaceOrderInput,
  options?: PlaceOrderOptions,
): PlaceOrderResult {
  return placeOrder(state, "ask", input, options);
}

export function seedSampleBook(
  state?: OrderBookState,
  options?: PlaceOrderOptions,
): { state: OrderBookState; results: PlaceOrderResult[] } {
  const sampleOrders: ReadonlyArray<{ side: OrderSide; input: PlaceOrderInput }> = [
    { side: "bid", input: { price: 99.5, qty: 4.2 } },
    { side: "bid", input: { price: 99.0, qty: 6.5 } },
    { side: "bid", input: { price: 98.5, qty: 9.0 } },
    { side: "bid", input: { price: 98.0, qty: 12.4 } },
    { side: "bid", input: { price: 97.5, qty: 7.8 } },
    { side: "ask", input: { price: 100.5, qty: 3.8 } },
    { side: "ask", input: { price: 101.0, qty: 5.5 } },
    { side: "ask", input: { price: 101.5, qty: 8.2 } },
    { side: "ask", input: { price: 102.0, qty: 11.0 } },
    { side: "ask", input: { price: 102.5, qty: 6.4 } },
    { side: "ask", input: { price: 100.0, qty: 2.0 } },
    { side: "bid", input: { price: 100.0, qty: 2.0 } },
    { side: "bid", input: { price: 100.2, qty: 1.5 } },
    { side: "ask", input: { price: 100.2, qty: 1.5 } },
  ];

  let currentState = state ?? createEmptyBookState();
  const results: PlaceOrderResult[] = [];

  for (const item of sampleOrders) {
    const result = placeOrder(currentState, item.side, item.input, options);
    currentState = result.state;
    results.push(result);
  }

  return { state: currentState, results };
}
