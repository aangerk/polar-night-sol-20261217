// Polar Night SOL Hourly Sprint bot: range rebalancer, not a trend chaser.
//
// Idea: on 72 forward hourly bars across seven correlated Solana assets,
// the repeatable edge for a long-only rules bot is the rebalancing
// premium inside a range — systematically trim what has stretched above
// its own 24-hour mean and add to what has sagged below it — while
// keeping enough basket exposure to participate if the whole market
// rises, and cutting that exposure when breadth says the range has
// become a bleed. Buy-and-hold is 100% invested in equal weights from
// bar 0 and never trims; this bot holds a z-tilted basket at a
// breadth-scaled exposure and only trades when a position has drifted
// far enough from target to pay for the round trip (10 bps fee + 5 bps
// slippage each way).
//
// Rules (deterministic: no clock, no randomness, no network, no
// environment reads; the same bars always give the same orders):
//   - Every 8 scored bars, each symbol gets a target weight from its
//     z-score versus its trailing 24-bar mean (shorter window, minimum
//     8 bars, while history is still building): base 9% of equity,
//     plus 5% per unit of negative z, minus 5% per unit of positive z,
//     clamped to [0%, 22%] — under the 25% harness cap. A symbol
//     stretched above z = +1.2 is trimmed to zero: the range top is
//     sold, not chased.
//   - Range-break guard: when the 24-bar efficiency ratio exceeds 0.55
//     while z is below -0.8, the move is a trend, not a range sag, so
//     the target is cut to 35% — averaging into a breakdown is how
//     mean-reversion bots die.
//   - Breadth scales total exposure: at least 5 of 7 symbols up over
//     the window scales targets by 1.20, at least 6 down scales by
//     0.60, otherwise 0.90; the sum is capped at 96% of equity so
//     cash always covers fees and drift.
//   - No-trade band: a position is only adjusted when it sits more
//     than 4.5% of equity away from target, so fees are spent on
//     real drift, not noise. Trims and adds never share a reply (a
//     sell's proceeds cannot fund a same-bar buy anyway), and adds wait
//     for the next scheduled rebalance instead of chasing the trim on
//     the next bar — on the dev window that extra churn cost more in
//     fees and whipsaw than the faster redeployment earned.
//   - Hard stop: a position worth 6% under its cost is sold whole and
//     that symbol's target is zero for 12 bars.
//   - Drawdown brake: past 8% equity drawdown from peak, targets
//     scale by 0.6; past 12%, by 0.3 — the 25% max-drawdown guardrail
//     outranks any single rebalance.
//   - Guardrail insurance: at least 8 trades are required. If by
//     scored bar 54 fewer than 10 orders have been sent, the band
//     narrows to 1% and, if still nothing trades, the most oversold
//     symbol is bought at 12% of equity.
//   - Slippage is capped at 100 bps past the close each order was
//     decided on, so an order into a liquidity gap is refused rather
//     than filled for almost nothing. Long only, no leverage.
//
// Wire: speaks agent-fun/bars-replay/v1 on stdin/stdout (hello,
// batch..., done; one reply per batch echoing its seq). Node 22
// standard library only (node:readline). Amounts are exact bigint
// quote units; z-scores use plain arithmetic on closes, which is
// deterministic for identical input.

import { createInterface } from 'node:readline';

// ---------------------------------------------------------------- parameters

/** Trailing window for the mean/z-score, in bars (shorter while building). */
const WINDOW_BARS = 24;
/** Minimum bars of history before a symbol gets a target. */
const MIN_BARS = 8;
/** Base target weight per symbol, in bps of equity (9% x 7 = 63% at scale 1). */
const BASE_BPS = 900;
/** Target tilt per unit of z-score, in bps (buy the sag, trim the stretch). */
const TILT_BPS = 500;
/** Per-symbol target cap, in bps — safely under the 25% harness cap. */
const CAP_BPS = 2200;
/** Above this z-score the target is zero: the range top is sold. */
const Z_TOP = 1.2;
/** Efficiency ratio above which a sagging symbol is trending, not ranging... */
const ER_BREAK = 0.55;
/** ...when its z-score is also below this; then its target is cut to 35%. */
const Z_BREAK = -0.8;
/** Breadth exposure scales, in bps multipliers: broad rise / mixed / bleed. */
const SCALE_UP_BPS = 12000;
const SCALE_MID_BPS = 9000;
const SCALE_DOWN_BPS = 6000;
/** Symbols up (of 7) for the broad-rise scale; down for the bleed scale. */
const BREADTH_UP_MIN = 5;
const BREADTH_DOWN_MIN = 6;
/** Total target exposure cap, in bps of equity. */
const TOTAL_CAP_BPS = 9600;
/** Rebalance cadence, in scored bars. */
const REBAL_BARS = 8;
/** No-trade band around target, in bps of equity. */
const BAND_BPS = 450;
/** Late-window guardrail insurance: band narrows to this many bps. */
const BAND_LATE_BPS = 100;
/** Hard stop: sell whole once worth this many bps under cost (-6%). */
const STOP_BPS = 600;
/** Bars a stopped-out symbol's target stays at zero. */
const COOLDOWN_BARS = 12;
/** Drawdown brake: past -8% targets scale 0.6, past -12% they scale 0.3. */
const BRAKE_BPS = 800;
const BRAKE_HARD_BPS = 1200;
/** Guardrail insurance starts at this scored bar if too few orders were sent. */
const LATE_BAR = 54;
const LATE_MIN_ORDERS = 10;
/** Insurance buy size, in bps of equity, when nothing else trades. */
const LATE_BUY_BPS = 1200;
/** Slippage cap on every order, in bps past the close it was decided on. */
const MAX_SLIPPAGE_BPS = 100;

const BPS = 10_000n;

// ---------------------------------------------------------------- wire types

interface HelloSymbol { symbol: string; mint: string; price_scale: number; qty_scale: number }
interface Hello {
  type: 'hello'; protocol: string; seed: string; symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  bar_interval: string; first_close_ms: number;
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number; shorts: boolean; leverage: boolean };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  latency_bars: number; warmup_bars?: number;
}
interface Bar { symbol: string; t: number; o: string; h: string; l: string; c: string; v: string | null; o_depth: string[]; c_depth: string[] }
interface Position { symbol: string; qty: string; cost_quote_units: string }
interface Account { cash_quote_units: string; positions: Position[]; equity_quote_units: string }
interface Batch { type: 'batch'; seq: number; t: number; bars: Bar[]; fills: unknown[]; account: Account }
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

// ---------------------------------------------------------------- bot state

let hello: Hello | null = null;
/** Each symbol's close per batch seq (null before its first bar), by symbol. */
const closes = new Map<string, (bigint | null)[]>();
/** Latest close per symbol, however many bars back. */
const latest = new Map<string, bigint>();
/** Cash and equity, from the latest batch's account. */
let cash = 0n;
let equity = 0n;
/** Held quantities and their cost (fees included), by symbol. */
const positions = new Map<string, { qty: bigint; cost: bigint }>();
/** Seq until which a stopped-out symbol's target stays at zero. */
const cooldownUntil = new Map<string, number>();
/** Peak scored equity so far, for the drawdown brake. */
let peakEquity = 0n;
/** Orders sent so far this run, for the late-window guardrail insurance. */
let ordersSent = 0;
/** Deterministic client-id counter: o1, o2, ... never reused in a run. */
let nextClientId = 1;

function clientId(): string {
  return `o${nextClientId++}`;
}

interface Stats { z: number; er: number; windowReturn: number }

/** Trailing-window stats for a symbol, or null without enough history. */
function stats(symbol: string, seq: number): Stats | null {
  const hist = closes.get(symbol);
  if (hist === undefined || hist[seq] === null || hist[seq] === undefined) return null;
  const window: number[] = [];
  for (let i = seq; i >= 0 && window.length < WINDOW_BARS; i--) {
    const v = hist[i];
    if (v === null || v === undefined) break;
    window.push(Number(v));
  }
  if (window.length < MIN_BARS) return null;
  window.reverse();
  const n = window.length;
  const mean = window.reduce((a, b) => a + b, 0) / n;
  const variance = window.reduce((a, b) => a + (b - mean) * (b - mean), 0) / n;
  const sd = Math.sqrt(variance);
  const last = window[n - 1];
  const z = sd > 0 ? (last - mean) / sd : 0;
  let path = 0;
  for (let i = 1; i < n; i++) path += Math.abs(window[i] - window[i - 1]);
  const er = path > 0 ? Math.abs(last - window[0]) / path : 0;
  return { z, er, windowReturn: window[0] > 0 ? last / window[0] - 1 : 0 };
}

/** What a held position is worth at the latest close, in quote units. */
function valueAt(symbol: string): bigint {
  const p = positions.get(symbol);
  const price = latest.get(symbol);
  const meta = hello!.symbols.find((s) => s.symbol === symbol);
  if (p === undefined || price === undefined || meta === undefined) return 0n;
  return (p.qty * price * 10n ** BigInt(hello!.capital.quote_scale)) / 10n ** BigInt(meta.qty_scale + meta.price_scale);
}

/** Quantity worth `quoteUnits` at the latest close, in the symbol's qty units. */
function qtyForValue(symbol: string, quoteUnits: bigint): bigint {
  const price = latest.get(symbol);
  const meta = hello!.symbols.find((s) => s.symbol === symbol);
  if (price === undefined || price === 0n || meta === undefined) return 0n;
  return (quoteUnits * 10n ** BigInt(meta.qty_scale + meta.price_scale)) / (price * 10n ** BigInt(hello!.capital.quote_scale));
}

/**
 * Target weights in bps of equity for every symbol with stats, after the
 * z tilt, range-break cut, breadth scale, drawdown brake and total cap.
 */
function targets(seq: number): Map<string, number> | null {
  const all = new Map<string, Stats>();
  for (const { symbol } of hello!.symbols) {
    const st = stats(symbol, seq);
    if (st !== null) all.set(symbol, st);
  }
  if (all.size === 0) return null;
  let up = 0;
  let down = 0;
  for (const st of all.values()) {
    if (st.windowReturn > 0) up++;
    if (st.windowReturn < 0) down++;
  }
  let scaleBps = up >= BREADTH_UP_MIN ? SCALE_UP_BPS : down >= BREADTH_DOWN_MIN ? SCALE_DOWN_BPS : SCALE_MID_BPS;
  if (peakEquity > 0n && equity * BPS <= peakEquity * (BPS - BigInt(BRAKE_HARD_BPS))) {
    scaleBps = Math.floor((scaleBps * 3) / 10);
  } else if (peakEquity > 0n && equity * BPS <= peakEquity * (BPS - BigInt(BRAKE_BPS))) {
    scaleBps = Math.floor((scaleBps * 6) / 10);
  }
  const out = new Map<string, number>();
  for (const [symbol, st] of all) {
    let weight = BASE_BPS - TILT_BPS * st.z;
    if (st.z > Z_TOP) weight = 0;
    if (st.er > ER_BREAK && st.z < Z_BREAK) weight *= 0.35;
    if (seq < (cooldownUntil.get(symbol) ?? -1)) weight = 0;
    weight = Math.max(0, Math.min(CAP_BPS, weight)) * (scaleBps / 10_000);
    out.set(symbol, weight);
  }
  const total = [...out.values()].reduce((a, b) => a + b, 0);
  if (total > TOTAL_CAP_BPS) {
    for (const [symbol, weight] of out) out.set(symbol, (weight * TOTAL_CAP_BPS) / total);
  }
  return out;
}

/** Decide this batch's orders. */
function onBatch(batch: Batch): Order[] {
  const seq = batch.seq;
  const present = new Set<string>();
  for (const b of batch.bars) { latest.set(b.symbol, BigInt(b.c)); present.add(b.symbol); }
  for (const { symbol } of hello!.symbols) {
    const hist = closes.get(symbol) ?? [];
    hist.push(present.has(symbol) ? latest.get(symbol)! : null);
    closes.set(symbol, hist);
  }
  cash = BigInt(batch.account.cash_quote_units);
  equity = BigInt(batch.account.equity_quote_units);
  positions.clear();
  // Sorted so order (and client ids) never depends on harness array order.
  const held = [...batch.account.positions].sort((a, b) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0));
  for (const p of held) positions.set(p.symbol, { qty: BigInt(p.qty), cost: BigInt(p.cost_quote_units) });

  // Warm-up batches reject every order: wait for the scored window.
  const warmup = hello!.warmup_bars ?? 0;
  if (seq < warmup) return [];
  const scored = seq - warmup;
  if (equity > peakEquity) peakEquity = equity;

  // Hard stops first, every batch: a broken position leaves at once.
  // A stop whose sell was refused (slippage, gap) is retried while the
  // position remains, but the retry neither extends the cooldown nor
  // blocks rebalancing the rest of the basket — it rides along with
  // the trims instead of freezing the bot bar after bar.
  const stops: Order[] = [];
  const retryStops: Order[] = [];
  for (const [symbol, p] of positions) {
    if (!present.has(symbol)) continue;
    const v = valueAt(symbol);
    if (p.cost > 0n && v * BPS <= p.cost * (BPS - BigInt(STOP_BPS))) {
      const order: Order = { side: 'sell', client_id: clientId(), symbol, qty: p.qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS };
      if (seq < (cooldownUntil.get(symbol) ?? -1)) {
        retryStops.push(order);
      } else {
        stops.push(order);
        cooldownUntil.set(symbol, seq + COOLDOWN_BARS);
      }
    }
  }
  if (stops.length > 0) { ordersSent += stops.length + retryStops.length; return [...stops, ...retryStops]; }

  const late = scored >= LATE_BAR && ordersSent < LATE_MIN_ORDERS;
  if (scored % REBAL_BARS !== 0 && !late) {
    if (retryStops.length > 0) { ordersSent += retryStops.length; return retryStops; }
    return [];
  }
  if (equity <= 0n) return [];
  const target = targets(seq);
  if (target === null) return [];
  const bandBps = late ? BAND_LATE_BPS : BAND_BPS;
  const minNotional = BigInt(hello!.fees.min_notional_quote_units);
  const symbols = [...target.keys()].sort();

  // Trims first: sells go alone; adds wait for the next rebalance.
  const sells: Order[] = [...retryStops];
  const stopping = new Set(retryStops.map((o) => o.symbol));
  for (const symbol of symbols) {
    const p = positions.get(symbol);
    if (p === undefined || !present.has(symbol) || stopping.has(symbol)) continue;
    const currentBps = Number((valueAt(symbol) * BPS) / equity);
    const excessBps = currentBps - target.get(symbol)!;
    if (excessBps > bandBps) {
      const sellValue = (equity * BigInt(Math.floor(excessBps))) / BPS;
      // Sell whole when the trim is (nearly) the whole position.
      const qty = sellValue * 100n >= valueAt(symbol) * 99n ? p.qty : qtyForValue(symbol, sellValue);
      if (qty > 0n && sellValue >= minNotional) {
        sells.push({ side: 'sell', client_id: clientId(), symbol, qty: (qty > p.qty ? p.qty : qty).toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
  }
  if (sells.length > 0) { ordersSent += sells.length; return sells; }

  // Adds: buy up to target where the shortfall clears the band, scaled
  // proportionally to available cash.
  const wants: { symbol: string; amount: bigint }[] = [];
  for (const symbol of symbols) {
    if (!present.has(symbol)) continue;
    const currentBps = positions.has(symbol) ? Number((valueAt(symbol) * BPS) / equity) : 0;
    const shortfallBps = target.get(symbol)! - currentBps;
    if (shortfallBps > bandBps) {
      wants.push({ symbol, amount: (equity * BigInt(Math.floor(shortfallBps))) / BPS });
    }
  }
  const totalWant = wants.reduce((a, w) => a + w.amount, 0n);
  const buys: Order[] = [];
  for (const w of wants) {
    let slice = w.amount;
    if (totalWant > cash && totalWant > 0n) slice = (w.amount * cash) / totalWant;
    if (slice >= minNotional && slice > 0n) {
      buys.push({ side: 'buy', client_id: clientId(), symbol: w.symbol, notional_quote_units: slice.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  if (buys.length === 0 && late && cash > minNotional) {
    // Nothing drifted even past the narrow band: buy the most oversold
    // symbol so the minimum-trades guardrail is met with the exposure
    // the strategy would most want anyway.
    let best: string | null = null;
    let bestZ = Infinity;
    for (const symbol of symbols) {
      if (!present.has(symbol) || seq < (cooldownUntil.get(symbol) ?? -1)) continue;
      const st = stats(symbol, seq);
      if (st !== null && st.z < bestZ) { bestZ = st.z; best = symbol; }
    }
    if (best !== null) {
      let amount = (equity * BigInt(LATE_BUY_BPS)) / BPS;
      if (amount > cash) amount = cash;
      // Never let the insurance buy push a position past the weight cap.
      const capBps = Math.min(CAP_BPS, hello!.caps.max_weight_bps);
      const room = (equity * BigInt(capBps)) / BPS - valueAt(best);
      if (amount > room) amount = room > 0n ? room : 0n;
      if (amount >= minNotional) {
        buys.push({ side: 'buy', client_id: clientId(), symbol: best, notional_quote_units: amount.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
  }
  ordersSent += buys.length;
  return buys;
}

// ---------------------------------------------------------------- wire loop

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as { type: string };
    if (msg.type === 'hello') {
      if (hello !== null) throw new Error('a second hello');
      hello = msg as unknown as Hello;
      if (hello.protocol !== 'agent-fun/bars-replay/v1') throw new Error(`the harness speaks ${hello.protocol}`);
      cash = equity = BigInt(hello.capital.quote_units);
    } else if (msg.type === 'batch') {
      if (hello === null) throw new Error('batch before hello');
      const batch = msg as unknown as Batch;
      const orders = onBatch(batch);
      process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
    } else if (msg.type === 'done') {
      return;
    } else {
      throw new Error(`unknown message type ${msg.type}`);
    }
  }
  throw new Error(hello === null ? 'input ended before hello' : 'input ended before done');
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
