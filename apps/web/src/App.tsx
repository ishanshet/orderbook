import { useEffect, useMemo, useState, type FormEvent } from "react";
import type { OrderBookSnapshot, OrderSide, Trade } from "@orderbook/orderbook";

interface StreamPayload {
  book: OrderBookSnapshot;
  trades: Trade[];
  db?: "connected" | "disconnected";
}

function formatPrice(value: number | null): string {
  if (value === null) return "—";
  return value.toFixed(2);
}

function formatQty(value: number): string {
  return value.toFixed(4).replace(/\.?0+$/, "");
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleTimeString([], {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function App() {
  const [book, setBook] = useState<OrderBookSnapshot>({
    bids: [],
    asks: [],
    bestBid: null,
    bestAsk: null,
    spread: null,
    midPrice: null,
    lastPrice: null,
  });
  const [trades, setTrades] = useState<Trade[]>([]);
  const [side, setSide] = useState<OrderSide>("bid");
  const [price, setPrice] = useState<string>("100.00");
  const [qty, setQty] = useState<string>("1.5");
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<{
    type: "success" | "error";
    text: string;
  } | null>(null);
  const [live, setLive] = useState(false);
  const [dbStatus, setDbStatus] = useState<"connected" | "disconnected">(
    "disconnected"
  );

  useEffect(() => {
    let active = true;

    async function loadInitial() {
      try {
        const [bookRes, histRes, healthRes] = await Promise.all([
          fetch("/api/book"),
          fetch("/api/history"),
          fetch("/health"),
        ]);
        if (!active) return;
        if (bookRes.ok) setBook(await bookRes.json());
        if (histRes.ok) {
          const data = await histRes.json();
          setTrades(data.trades || []);
        }
        if (healthRes.ok) {
          const h = await healthRes.json();
          if (h.db === "connected" || h.db === "disconnected") {
            setDbStatus(h.db);
          }
        }
      } catch {
        // SSE reconnect will recover
      }
    }

    loadInitial();

    const es = new EventSource("/api/stream");
    es.onopen = () => setLive(true);
    es.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data) as StreamPayload;
        if (data.book) setBook(data.book);
        if (data.trades) setTrades(data.trades);
        if (data.db) setDbStatus(data.db);
        setLive(true);
      } catch {
        // ignore malformed frame
      }
    };
    es.onerror = () => setLive(false);

    return () => {
      active = false;
      es.close();
    };
  }, []);

  const maxBidTotal = useMemo(
    () => book.bids.reduce((max, b) => Math.max(max, b.total), 0) || 1,
    [book.bids]
  );
  const maxAskTotal = useMemo(
    () => book.asks.reduce((max, a) => Math.max(max, a.total), 0) || 1,
    [book.asks]
  );

  const displayAsks = useMemo(() => [...book.asks].slice(0, 12).reverse(), [book.asks]);
  const displayBids = useMemo(() => book.bids.slice(0, 12), [book.bids]);

  const estimatedTotal = useMemo(() => {
    const p = Number(price);
    const q = Number(qty);
    if (!Number.isFinite(p) || !Number.isFinite(q) || p <= 0 || q <= 0) {
      return "0.00";
    }
    return (p * q).toFixed(2);
  }, [price, qty]);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setFeedback(null);
    setSubmitting(true);

    try {
      const endpoint = side === "bid" ? "/api/bid" : "/api/ask";
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          price: Number(price),
          qty: Number(qty),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setFeedback({
          type: "error",
          text: data.error || "Failed to place order.",
        });
      } else {
        const fillCount = data.trades?.length || 0;
        const statusText =
          fillCount > 0
            ? `${side.toUpperCase()} ${data.order.status} (${fillCount} trade${fillCount > 1 ? "s" : ""} matched)`
            : `${side.toUpperCase()} placed on book at $${formatPrice(data.order.price)}`;
        setFeedback({ type: "success", text: statusText });
      }
    } catch {
      setFeedback({ type: "error", text: "Network error reaching API." });
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col">
      {/* Top Bar */}
      <header className="border-b border-slate-800/80 bg-slate-900/70 backdrop-blur px-6 py-3.5">
        <div className="max-w-7xl mx-auto flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="h-8 w-8 rounded-lg bg-emerald-500/15 border border-emerald-500/40 flex items-center justify-center font-mono text-sm font-bold text-emerald-400">
              OB
            </div>
            <div>
              <h1 className="text-base font-semibold tracking-tight text-white">
                BTC / USD
              </h1>
              <p className="text-xs text-slate-400">Limit Order Book</p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-6 font-mono text-xs">
            <div>
              <span className="text-slate-400 block">Last Price</span>
              <span className="text-sm font-semibold text-white">
                ${formatPrice(book.lastPrice)}
              </span>
            </div>
            <div>
              <span className="text-slate-400 block">Best Bid</span>
              <span className="text-sm font-semibold text-emerald-400">
                ${formatPrice(book.bestBid)}
              </span>
            </div>
            <div>
              <span className="text-slate-400 block">Best Ask</span>
              <span className="text-sm font-semibold text-rose-400">
                ${formatPrice(book.bestAsk)}
              </span>
            </div>
            <div>
              <span className="text-slate-400 block">Spread</span>
              <span className="text-sm font-semibold text-amber-300">
                ${formatPrice(book.spread)}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2.5 text-xs font-mono">
            <span
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border ${
                dbStatus === "connected"
                  ? "border-sky-500/40 bg-sky-500/10 text-sky-300"
                  : "border-amber-500/40 bg-amber-500/10 text-amber-300"
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  dbStatus === "connected" ? "bg-sky-400" : "bg-amber-400"
                }`}
              />
              PG: {dbStatus}
            </span>
            <span
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border ${
                live
                  ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
                  : "border-rose-500/40 bg-rose-500/10 text-rose-300"
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  live ? "bg-emerald-400 animate-pulse" : "bg-rose-400"
                }`}
              />
              {live ? "LIVE" : "OFFLINE"}
            </span>
          </div>
        </div>
      </header>

      {/* Main 3-Column Grid */}
      <main className="flex-1 max-w-7xl w-full mx-auto p-6 grid grid-cols-1 lg:grid-cols-12 gap-5">
        {/* Column 1: Order Entry */}
        <section className="lg:col-span-4 rounded-xl border border-slate-800 bg-slate-900/60 p-5 flex flex-col gap-5 h-fit">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-300">
              Place Order
            </h2>
            <span className="text-xs font-mono text-slate-500">
              POST /api/{side}
            </span>
          </div>

          {/* Bid / Ask Toggle */}
          <div className="grid grid-cols-2 gap-1.5 p-1 rounded-lg bg-slate-950 border border-slate-800">
            <button
              type="button"
              onClick={() => setSide("bid")}
              className={`py-2 rounded-md text-sm font-semibold transition cursor-pointer ${
                side === "bid"
                  ? "bg-emerald-500 text-slate-950 shadow"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              Buy (Bid)
            </button>
            <button
              type="button"
              onClick={() => setSide("ask")}
              className={`py-2 rounded-md text-sm font-semibold transition cursor-pointer ${
                side === "ask"
                  ? "bg-rose-500 text-white shadow"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              Sell (Ask)
            </button>
          </div>

          <form onSubmit={handleSubmit} className="flex flex-col gap-4">
            <label className="flex flex-col gap-1.5">
              <span className="text-xs font-medium text-slate-400">
                Price (USD)
              </span>
              <input
                type="number"
                step="0.01"
                min="0.01"
                required
                value={price}
                onChange={(e) => setPrice(e.target.value)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3.5 py-2.5 font-mono text-sm text-white focus:outline-none focus:border-emerald-400"
              />
            </label>

            <label className="flex flex-col gap-1.5">
              <span className="text-xs font-medium text-slate-400">
                Quantity (BTC)
              </span>
              <input
                type="number"
                step="0.01"
                min="0.0001"
                required
                value={qty}
                onChange={(e) => setQty(e.target.value)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3.5 py-2.5 font-mono text-sm text-white focus:outline-none focus:border-emerald-400"
              />
            </label>

            <div className="flex items-center justify-between text-xs font-mono px-3 py-2.5 rounded-lg bg-slate-950/80 border border-slate-800">
              <span className="text-slate-400">Estimated Total</span>
              <span className="text-slate-100 font-semibold">
                ${estimatedTotal}
              </span>
            </div>

            <button
              type="submit"
              disabled={submitting}
              className={`w-full py-2.5 rounded-lg font-semibold text-sm transition cursor-pointer disabled:opacity-50 ${
                side === "bid"
                  ? "bg-emerald-500 hover:bg-emerald-400 text-slate-950"
                  : "bg-rose-500 hover:bg-rose-400 text-white"
              }`}
            >
              {submitting
                ? "Submitting..."
                : side === "bid"
                  ? "Place Buy Order"
                  : "Place Sell Order"}
            </button>
          </form>

          {feedback && (
            <div
              className={`rounded-lg border px-3.5 py-2.5 text-xs font-mono ${
                feedback.type === "success"
                  ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
                  : "border-rose-500/40 bg-rose-500/10 text-rose-300"
              }`}
            >
              {feedback.text}
            </div>
          )}

          <p className="text-xs text-slate-500">
            Tip: Click any price level in the order book to autofill the price.
          </p>
        </section>

        {/* Column 2: Live Order Book */}
        <section className="lg:col-span-4 rounded-xl border border-slate-800 bg-slate-900/60 p-5 flex flex-col">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-300">
              Order Book
            </h2>
            <span className="text-xs font-mono text-slate-500">
              GET /api/book
            </span>
          </div>

          <div className="grid grid-cols-3 text-[11px] font-mono uppercase text-slate-500 pb-2 border-b border-slate-800">
            <span>Price (USD)</span>
            <span className="text-right">Size</span>
            <span className="text-right">Total</span>
          </div>

          {/* Asks */}
          <div className="flex flex-col gap-0.5 py-2 min-h-[180px] justify-end">
            {displayAsks.length === 0 ? (
              <p className="text-xs text-slate-500 text-center py-6">
                No open asks
              </p>
            ) : (
              displayAsks.map((level) => {
                const depthPct = Math.min(100, (level.total / maxAskTotal) * 100);
                return (
                  <button
                    key={`ask-${level.price}`}
                    type="button"
                    onClick={() => setPrice(level.price.toFixed(2))}
                    className="relative grid grid-cols-3 items-center py-1 px-1.5 rounded font-mono text-xs hover:bg-slate-800/70 transition cursor-pointer overflow-hidden"
                  >
                    <div
                      className="absolute inset-y-0 right-0 bg-rose-500/15 pointer-events-none"
                      style={{ width: `${depthPct}%` }}
                    />
                    <span className="relative text-left text-rose-400 font-medium">
                      {formatPrice(level.price)}
                    </span>
                    <span className="relative text-right text-slate-200">
                      {formatQty(level.qty)}
                    </span>
                    <span className="relative text-right text-slate-400">
                      {formatQty(level.total)}
                    </span>
                  </button>
                );
              })
            )}
          </div>

          {/* Spread Bar */}
          <div className="my-1 py-2 px-3 rounded-lg bg-slate-950 border border-slate-800 flex items-center justify-between font-mono text-xs">
            <span className="text-slate-400">
              Mid: <strong className="text-white">${formatPrice(book.midPrice)}</strong>
            </span>
            <span className="text-amber-300">
              Spread: ${formatPrice(book.spread)}
            </span>
          </div>

          {/* Bids */}
          <div className="flex flex-col gap-0.5 py-2 min-h-[180px]">
            {displayBids.length === 0 ? (
              <p className="text-xs text-slate-500 text-center py-6">
                No open bids
              </p>
            ) : (
              displayBids.map((level) => {
                const depthPct = Math.min(100, (level.total / maxBidTotal) * 100);
                return (
                  <button
                    key={`bid-${level.price}`}
                    type="button"
                    onClick={() => setPrice(level.price.toFixed(2))}
                    className="relative grid grid-cols-3 items-center py-1 px-1.5 rounded font-mono text-xs hover:bg-slate-800/70 transition cursor-pointer overflow-hidden"
                  >
                    <div
                      className="absolute inset-y-0 right-0 bg-emerald-500/15 pointer-events-none"
                      style={{ width: `${depthPct}%` }}
                    />
                    <span className="relative text-left text-emerald-400 font-medium">
                      {formatPrice(level.price)}
                    </span>
                    <span className="relative text-right text-slate-200">
                      {formatQty(level.qty)}
                    </span>
                    <span className="relative text-right text-slate-400">
                      {formatQty(level.total)}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </section>

        {/* Column 3: Trade History */}
        <section className="lg:col-span-4 rounded-xl border border-slate-800 bg-slate-900/60 p-5 flex flex-col">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-300">
              Trade History
            </h2>
            <span className="text-xs font-mono text-slate-500">
              GET /api/history
            </span>
          </div>

          <div className="grid grid-cols-4 text-[11px] font-mono uppercase text-slate-500 pb-2 border-b border-slate-800">
            <span>Price</span>
            <span className="text-right">Size</span>
            <span className="text-center">Side</span>
            <span className="text-right">Time</span>
          </div>

          <div className="flex-1 overflow-y-auto max-h-[460px] divide-y divide-slate-800/50 mt-1">
            {trades.length === 0 ? (
              <p className="text-xs text-slate-500 text-center py-10">
                No matched trades yet
              </p>
            ) : (
              trades.map((trade) => (
                <div
                  key={trade.id}
                  className="grid grid-cols-4 items-center py-1.5 font-mono text-xs"
                >
                  <span
                    className={
                      trade.side === "bid"
                        ? "text-emerald-400 font-medium"
                        : "text-rose-400 font-medium"
                    }
                  >
                    {formatPrice(trade.price)}
                  </span>
                  <span className="text-right text-slate-200">
                    {formatQty(trade.qty)}
                  </span>
                  <span className="text-center">
                    <span
                      className={`inline-block px-1.5 py-0.5 rounded text-[10px] font-semibold ${
                        trade.side === "bid"
                          ? "bg-emerald-500/15 text-emerald-300"
                          : "bg-rose-500/15 text-rose-300"
                      }`}
                    >
                      {trade.side === "bid" ? "BUY" : "SELL"}
                    </span>
                  </span>
                  <span className="text-right text-slate-400">
                    {formatTime(trade.timestamp)}
                  </span>
                </div>
              ))
            )}
          </div>
        </section>
      </main>
    </div>
  );
}
