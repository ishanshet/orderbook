import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createEmptyBookState,
  getBookSnapshot,
  getTradeHistory,
  hydrateBookState,
  placeAsk,
  placeBid,
  placeOrder,
  seedSampleBook,
  type Order,
  type OrderBookState,
  type Trade,
} from "../src/index.js";

function makeClock(startMs = Date.parse("2026-01-01T00:00:00.000Z")): () => string {
  let tick = 0;
  return () => new Date(startMs + tick++ * 1000).toISOString();
}

function deepClone<T>(value: T): T {
  return structuredClone(value);
}

describe("@orderbook/orderbook", () => {
  it("preserves complete immutability across placeBid, placeAsk, and partial fills", () => {
    const now = makeClock();
    const s0 = createEmptyBookState();
    const s0Copy = deepClone(s0);

    const r1 = placeAsk(s0, { price: 100, qty: 10 }, { now });
    assert.deepEqual(s0, s0Copy);

    const s1 = r1.state;
    const s1Copy = deepClone(s1);
    const restingAskBefore = s1.asks[0];

    // Partial fill of resting ask
    const r2 = placeBid(s1, { price: 100, qty: 4 }, { now });
    assert.deepEqual(s1, s1Copy);
    assert.equal(restingAskBefore.remaining, 10);
    assert.notEqual(r2.state.asks[0], restingAskBefore);
    assert.equal(r2.state.asks[0].remaining, 6);

    const s2 = r2.state;
    const s2Copy = deepClone(s2);

    // Full fill + resting remainder on bid side
    const r3 = placeBid(s2, { price: 101, qty: 10 }, { now });
    assert.deepEqual(s2, s2Copy);
    assert.equal(r3.state.asks.length, 0);
    assert.equal(r3.state.bids.length, 1);
    assert.equal(r3.state.bids[0].remaining, 4);

    // Mutating returned trade history does not mutate state
    const history = getTradeHistory(r3.state);
    history[0].price = 999999;
    assert.notEqual(r3.state.trades[0].price, 999999);
  });

  it("enforces price-time priority (FIFO) on both bid and ask sides", () => {
    const now = makeClock();
    let state = createEmptyBookState();

    // Two asks at 100, one at 99 (better price)
    state = placeAsk(state, { price: 100, qty: 2 }, { now }).state; // ORD-1
    state = placeAsk(state, { price: 100, qty: 3 }, { now }).state; // ORD-2
    state = placeAsk(state, { price: 99, qty: 1 }, { now }).state; // ORD-3

    assert.deepEqual(
      state.asks.map((o) => o.id),
      ["ORD-3", "ORD-1", "ORD-2"],
    );

    // Incoming bid for 4 @ 100 should fill ORD-3 (1), ORD-1 (2), and 1 of ORD-2
    const res = placeBid(state, { price: 100, qty: 4 }, { now });
    assert.equal(res.order.status, "filled");
    assert.equal(res.order.filled, 4);
    assert.equal(res.order.remaining, 0);
    assert.deepEqual(
      res.trades.map((t) => ({ sellOrderId: t.sellOrderId, price: t.price, qty: t.qty })),
      [
        { sellOrderId: "ORD-3", price: 99, qty: 1 },
        { sellOrderId: "ORD-1", price: 100, qty: 2 },
        { sellOrderId: "ORD-2", price: 100, qty: 1 },
      ],
    );
    assert.equal(res.state.asks.length, 1);
    assert.equal(res.state.asks[0].id, "ORD-2");
    assert.equal(res.state.asks[0].remaining, 2);
  });

  it("handles exact full fill cleanly", () => {
    const now = makeClock();
    const s1 = placeBid(createEmptyBookState(), { price: 50.25, qty: 5 }, { now }).state;
    const res = placeAsk(s1, { price: 50.25, qty: 5 }, { now });

    assert.equal(res.order.status, "filled");
    assert.equal(res.order.filled, 5);
    assert.equal(res.order.remaining, 0);
    assert.equal(res.trades.length, 1);
    assert.equal(res.trades[0].price, 50.25);
    assert.equal(res.trades[0].qty, 5);
    assert.equal(res.trades[0].side, "ask");
    assert.equal(res.trades[0].buyOrderId, "ORD-1");
    assert.equal(res.trades[0].sellOrderId, "ORD-2");
    assert.equal(res.touchedOrders.length, 1);
    assert.equal(res.touchedOrders[0].remaining, 0);
    assert.equal(res.state.bids.length, 0);
    assert.equal(res.state.asks.length, 0);
  });

  it("handles partial fills for both incoming and resting orders", () => {
    const now = makeClock();
    const s1 = placeAsk(createEmptyBookState(), { price: 100, qty: 3 }, { now }).state;

    // Incoming larger than resting -> incoming partial, rests on book
    const rIncomingPartial = placeBid(s1, { price: 100, qty: 5 }, { now });
    assert.equal(rIncomingPartial.order.status, "partial");
    assert.equal(rIncomingPartial.order.filled, 3);
    assert.equal(rIncomingPartial.order.remaining, 2);
    assert.equal(rIncomingPartial.state.asks.length, 0);
    assert.equal(rIncomingPartial.state.bids.length, 1);
    assert.equal(rIncomingPartial.state.bids[0].remaining, 2);

    // Incoming smaller than resting -> incoming filled, resting partial
    const rRestingPartial = placeAsk(
      rIncomingPartial.state,
      { price: 100, qty: 0.75 },
      { now },
    );
    assert.equal(rRestingPartial.order.status, "filled");
    assert.equal(rRestingPartial.order.filled, 0.75);
    assert.equal(rRestingPartial.order.remaining, 0);
    assert.equal(rRestingPartial.touchedOrders[0].remaining, 1.25);
    assert.equal(rRestingPartial.state.bids[0].remaining, 1.25);
  });

  it("handles multi-level sweep across bids and asks", () => {
    const now = makeClock();
    let state = createEmptyBookState();
    state = placeBid(state, { price: 100, qty: 2 }, { now }).state; // ORD-1
    state = placeBid(state, { price: 99, qty: 3 }, { now }).state; // ORD-2
    state = placeBid(state, { price: 98, qty: 4 }, { now }).state; // ORD-3

    const sweep = placeAsk(state, { price: 98.5, qty: 6 }, { now });
    assert.equal(sweep.order.status, "partial");
    assert.equal(sweep.order.filled, 5);
    assert.equal(sweep.order.remaining, 1);
    assert.deepEqual(
      sweep.trades.map((t) => ({ id: t.id, price: t.price, qty: t.qty, buyOrderId: t.buyOrderId })),
      [
        { id: "TRD-1", price: 100, qty: 2, buyOrderId: "ORD-1" },
        { id: "TRD-2", price: 99, qty: 3, buyOrderId: "ORD-2" },
      ],
    );
    // state.trades is newest-first
    assert.deepEqual(
      sweep.state.trades.map((t) => t.id),
      ["TRD-2", "TRD-1"],
    );
    // 98 bid untouched; remaining 1 ask rests at 98.5
    assert.equal(sweep.state.bids.length, 1);
    assert.equal(sweep.state.bids[0].id, "ORD-3");
    assert.equal(sweep.state.asks.length, 1);
    assert.equal(sweep.state.asks[0].price, 98.5);
    assert.equal(sweep.state.asks[0].remaining, 1);
  });

  it("hydrates book state with proper sorting, filtering, and sequence computation", () => {
    const openOrders: Order[] = [
      { id: "ORD-5", side: "bid", price: 99, qty: 5, remaining: 5, timestamp: "2026-01-01T00:00:05.000Z" },
      { id: "ORD-2", side: "bid", price: 100, qty: 2, remaining: 2, timestamp: "2026-01-01T00:00:02.000Z" },
      { id: "ORD-1", side: "bid", price: 100, qty: 1, remaining: 1, timestamp: "2026-01-01T00:00:01.000Z" },
      { id: "ORD-9", side: "bid", price: 101, qty: 1, remaining: 0, timestamp: "2026-01-01T00:00:09.000Z" },
      { id: "ORD-4", side: "ask", price: 102, qty: 4, remaining: 4, timestamp: "2026-01-01T00:00:04.000Z" },
      { id: "ORD-3", side: "ask", price: 101, qty: 3, remaining: 3, timestamp: "2026-01-01T00:00:03.000Z" },
      { id: "ORD-6", side: "ask", price: 101, qty: 2, remaining: 2, timestamp: "2026-01-01T00:00:06.000Z" },
    ];
    const trades: Trade[] = [
      {
        id: "TRD-12",
        price: 100.5,
        qty: 1,
        side: "bid",
        buyOrderId: "ORD-15",
        sellOrderId: "ORD-14",
        timestamp: "2026-01-01T00:00:10.000Z",
      },
    ];

    const openOrdersCopy = deepClone(openOrders);
    const tradesCopy = deepClone(trades);

    const state = hydrateBookState(openOrders, trades);

    assert.deepEqual(openOrders, openOrdersCopy);
    assert.deepEqual(trades, tradesCopy);
    assert.deepEqual(
      state.bids.map((o) => o.id),
      ["ORD-1", "ORD-2", "ORD-5"],
    );
    assert.deepEqual(
      state.asks.map((o) => o.id),
      ["ORD-3", "ORD-6", "ORD-4"],
    );
    assert.equal(state.nextOrderSeq, 16);
    assert.equal(state.nextTradeSeq, 13);

    const next = placeBid(state, { price: 98, qty: 1 }, { now: makeClock() });
    assert.equal(next.order.id, "ORD-16");
  });

  it("computes accurate snapshots and trade history", () => {
    const emptySnapshot = getBookSnapshot(createEmptyBookState());
    assert.deepEqual(emptySnapshot, {
      bids: [],
      asks: [],
      bestBid: null,
      bestAsk: null,
      spread: null,
      midPrice: null,
      lastPrice: null,
    });

    const now = makeClock();
    let state: OrderBookState = createEmptyBookState();
    state = placeBid(state, { price: 99.5, qty: 2 }, { now }).state;
    state = placeBid(state, { price: 99.5, qty: 3 }, { now }).state;
    state = placeBid(state, { price: 99.0, qty: 4 }, { now }).state;
    state = placeAsk(state, { price: 100.5, qty: 1.5 }, { now }).state;
    state = placeAsk(state, { price: 101.0, qty: 2.5 }, { now }).state;

    const snapBeforeTrade = getBookSnapshot(state);
    assert.deepEqual(snapBeforeTrade.bids, [
      { price: 99.5, qty: 5, total: 5, orders: 2 },
      { price: 99.0, qty: 4, total: 9, orders: 1 },
    ]);
    assert.deepEqual(snapBeforeTrade.asks, [
      { price: 100.5, qty: 1.5, total: 1.5, orders: 1 },
      { price: 101.0, qty: 2.5, total: 4, orders: 1 },
    ]);
    assert.equal(snapBeforeTrade.bestBid, 99.5);
    assert.equal(snapBeforeTrade.bestAsk, 100.5);
    assert.equal(snapBeforeTrade.spread, 1);
    assert.equal(snapBeforeTrade.midPrice, 100);
    assert.equal(snapBeforeTrade.lastPrice, 100);

    // Execute a trade at 100.5 -> lastPrice reflects trade price
    state = placeBid(state, { price: 100.5, qty: 0.5 }, { now }).state;
    const snapAfterTrade = getBookSnapshot(state);
    assert.equal(snapAfterTrade.lastPrice, 100.5);
    assert.equal(getTradeHistory(state, 1).length, 1);
    assert.equal(getTradeHistory(state, 0).length, 0);
  });

  it("rejects invalid inputs and rounds price/qty properly", () => {
    const state = createEmptyBookState();
    const invalidInputs = [
      { price: 0, qty: 1 },
      { price: -10, qty: 1 },
      { price: Number.NaN, qty: 1 },
      { price: Number.POSITIVE_INFINITY, qty: 1 },
      { price: 0.001, qty: 1 }, // rounds to 0
      { price: 10, qty: 0 },
      { price: 10, qty: -5 },
      { price: 10, qty: Number.NaN },
      { price: 10, qty: 0.0000001 }, // rounds to 0
    ];

    for (const input of invalidInputs) {
      assert.throws(() => placeOrder(state, "bid", input));
      assert.throws(() => placeOrder(state, "ask", input));
    }

    const res = placeBid(state, { price: 12.3456, qty: 1.1234567 }, { now: makeClock() });
    assert.equal(res.order.price, 12.35);
    assert.equal(res.order.qty, 1.123457);
  });

  it("seeds sample book without mutating initial state", () => {
    const initial = createEmptyBookState();
    const initialCopy = deepClone(initial);

    const { state, results } = seedSampleBook(initial, { now: makeClock() });
    assert.deepEqual(initial, initialCopy);
    assert.equal(results.length, 14);

    const snapshot = getBookSnapshot(state);
    assert.equal(snapshot.bids.length, 5);
    assert.equal(snapshot.asks.length, 5);
    assert.equal(snapshot.bestBid, 99.5);
    assert.equal(snapshot.bestAsk, 100.5);
    assert.equal(snapshot.spread, 1);
    assert.equal(snapshot.midPrice, 100);
    assert.equal(snapshot.lastPrice, 100.2);
    assert.equal(state.trades.length, 2);
  });

  it("maintains strict AVL balance and BST ordering under randomized stress", () => {
    const now = makeClock();
    let state = createEmptyBookState();

    function assertValidAvl(node: OrderBookState["bidTree"], minP = -Infinity, maxP = Infinity): number {
      if (node === null) return 0;
      assert.ok(node.price > minP && node.price < maxP, `BST violated at ${node.price}`);
      assert.ok(node.orders.length > 0, "Empty price level node should not exist");
      const lh = assertValidAvl(node.left, minP, node.price);
      const rh = assertValidAvl(node.right, node.price, maxP);
      assert.ok(Math.abs(lh - rh) <= 1, `AVL balance violated at ${node.price}: ${lh} vs ${rh}`);
      const expectedH = Math.max(lh, rh) + 1;
      assert.equal(node.height, expectedH);
      return expectedH;
    }

    let seed = 7;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };

    for (let i = 0; i < 400; i++) {
      const price = Math.round((95 + rand() * 10) * 100) / 100;
      const qty = Math.round((0.5 + rand() * 3) * 100) / 100;
      state = (i % 2 === 0 ? placeBid : placeAsk)(state, { price, qty }, { now }).state;
    }

    assertValidAvl(state.bidTree);
    assertValidAvl(state.askTree);
    if (state.bestBidPrice !== null && state.bestAskPrice !== null) {
      assert.ok(state.bestBidPrice < state.bestAskPrice, "Book must never remain crossed");
    }
    assert.equal(state.bids.length, state.bidCount);
    assert.equal(state.asks.length, state.askCount);
  });
});
