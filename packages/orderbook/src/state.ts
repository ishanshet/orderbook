import {
  avlCollectOrdersAsc,
  avlCollectOrdersDesc,
  avlInsertOrder,
  avlMaxNode,
  avlMinNode,
  type PriceLevelNode,
} from "./avl.js";
import type { Order, OrderBookState, Trade, TradeListNode } from "./types.js";

function extractSeq(id: string, prefix: "ORD" | "TRD"): number {
  const pattern = prefix === "ORD" ? /^ORD-(\d+)$/ : /^TRD-(\d+)$/;
  const match = pattern.exec(id);
  return match ? Number(match[1]) : 0;
}

function compareByTime(a: Order, b: Order): number {
  const t = a.timestamp.localeCompare(b.timestamp);
  return t !== 0 ? t : a.id.localeCompare(b.id);
}

export function collectTradeList(head: TradeListNode | null, limit?: number): Trade[] {
  const out: Trade[] = [];
  let curr = head;
  while (curr !== null && (limit === undefined || out.length < limit)) {
    out.push(curr.trade);
    curr = curr.next;
  }
  return out;
}

/**
 * Constructs a plain OrderBookState object backed by immutable AVL price trees
 * and an O(1) persistent trade linked list, with lazy non-enumerable getters
 * for `.bids`, `.asks`, and `.trades`.
 */
// WeakMap + shared getter functions keep state objects fast with zero per-order closures
const bidsCache = new WeakMap<OrderBookState, readonly Order[]>();
const asksCache = new WeakMap<OrderBookState, readonly Order[]>();
const tradesCache = new WeakMap<OrderBookState, readonly Trade[]>();

function getBids(this: OrderBookState): readonly Order[] {
  let cached = bidsCache.get(this);
  if (cached === undefined) {
    cached = avlCollectOrdersDesc(this.bidTree);
    bidsCache.set(this, cached);
  }
  return cached;
}

function getAsks(this: OrderBookState): readonly Order[] {
  let cached = asksCache.get(this);
  if (cached === undefined) {
    cached = avlCollectOrdersAsc(this.askTree);
    asksCache.set(this, cached);
  }
  return cached;
}

function getTrades(this: OrderBookState): readonly Trade[] {
  let cached = tradesCache.get(this);
  if (cached === undefined) {
    cached = collectTradeList(this.tradeHead);
    tradesCache.set(this, cached);
  }
  return cached;
}

const LAZY_VIEW_PROPS: PropertyDescriptorMap = {
  bids: { enumerable: false, get: getBids },
  asks: { enumerable: false, get: getAsks },
  trades: { enumerable: false, get: getTrades },
};

export function buildBookState(
  bidTree: PriceLevelNode | null,
  askTree: PriceLevelNode | null,
  tradeHead: TradeListNode | null,
  bidCount: number,
  askCount: number,
  tradeCount: number,
  bestBidPrice: number | null,
  bestAskPrice: number | null,
  lastTradePrice: number | null,
  nextOrderSeq: number,
  nextTradeSeq: number,
): OrderBookState {
  const state = {
    bidTree,
    askTree,
    tradeHead,
    bidCount,
    askCount,
    tradeCount,
    bestBidPrice,
    bestAskPrice,
    lastTradePrice,
    nextOrderSeq,
    nextTradeSeq,
  } as OrderBookState;
  Object.defineProperties(state, LAZY_VIEW_PROPS);
  return state;
}

export function createEmptyBookState(): OrderBookState {
  return buildBookState(null, null, null, 0, 0, 0, null, null, null, 1, 1);
}

export function hydrateBookState(
  openOrders: readonly Order[],
  trades: readonly Trade[],
): OrderBookState {
  let bidTree: PriceLevelNode | null = null;
  let askTree: PriceLevelNode | null = null;
  let bidCount = 0;
  let askCount = 0;
  let maxOrderSeq = 0;

  // Sort open orders by timestamp ASC so equal-price inserts preserve FIFO order
  const sortedOpen = [...openOrders].sort(compareByTime);
  for (const order of sortedOpen) {
    maxOrderSeq = Math.max(maxOrderSeq, extractSeq(order.id, "ORD"));
    if (order.remaining > 0) {
      const cloned: Order = { ...order };
      if (cloned.side === "bid") {
        bidTree = avlInsertOrder(bidTree, cloned);
        bidCount += 1;
      } else {
        askTree = avlInsertOrder(askTree, cloned);
        askCount += 1;
      }
    }
  }

  let maxTradeSeq = 0;
  let tradeHead: TradeListNode | null = null;
  // Input `trades` is newest-first; build linked list from oldest -> newest so head is newest
  for (let i = trades.length - 1; i >= 0; i--) {
    const trade = trades[i];
    maxTradeSeq = Math.max(maxTradeSeq, extractSeq(trade.id, "TRD"));
    maxOrderSeq = Math.max(
      maxOrderSeq,
      extractSeq(trade.buyOrderId, "ORD"),
      extractSeq(trade.sellOrderId, "ORD"),
    );
    tradeHead = { trade: { ...trade }, next: tradeHead };
  }

  const bestBid = avlMaxNode(bidTree);
  const bestAsk = avlMinNode(askTree);

  return buildBookState(
    bidTree,
    askTree,
    tradeHead,
    bidCount,
    askCount,
    trades.length,
    bestBid ? bestBid.price : null,
    bestAsk ? bestAsk.price : null,
    tradeHead ? tradeHead.trade.price : null,
    Math.max(1, maxOrderSeq + 1),
    Math.max(1, maxTradeSeq + 1),
  );
}
