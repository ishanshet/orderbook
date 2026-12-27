import { avlCollectLevelsAsc, avlCollectLevelsDesc } from "./avl.js";
import type { OrderBookSnapshot, OrderBookState, Trade } from "./types.js";

function roundTo(value: number, decimals = 8): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

export function getBookSnapshot(state: OrderBookState): OrderBookSnapshot {
  const bids = avlCollectLevelsDesc(state.bidTree);
  const asks = avlCollectLevelsAsc(state.askTree);
  const bestBid = state.bestBidPrice;
  const bestAsk = state.bestAskPrice;
  const spread =
    bestBid !== null && bestAsk !== null ? roundTo(bestAsk - bestBid, 2) : null;
  const midPrice =
    bestBid !== null && bestAsk !== null
      ? roundTo((bestAsk + bestBid) / 2, 2)
      : null;
  const lastPrice =
    state.lastTradePrice !== null ? state.lastTradePrice : midPrice;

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

export function getTradeHistory(state: OrderBookState, limit = 50): Trade[] {
  if (limit <= 0) {
    return [];
  }
  const out: Trade[] = [];
  let curr = state.tradeHead;
  while (curr !== null && out.length < limit) {
    out.push({ ...curr.trade });
    curr = curr.next;
  }
  return out;
}
