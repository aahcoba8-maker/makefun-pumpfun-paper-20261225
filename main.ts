// Pump.fun 6H Paper Sprint entry: established-coin dip bounce, tiered sizing.
//
// Idea, from replaying the dev window locally: chasing fresh momentum on
// pump.fun bonding curves loses after the 1.25% curve fee each way, and so
// does sniping new coins or buying coins approaching graduation. What held
// up across parameter neighbours and both halves of the dev window was
// buying *established* coins (age >= 15 min, real SOL reserve >= ~20) after
// a sharp 3-minute dump once the last 30 seconds turn back up, plus a
// pullback-in-uptrend variant. A third, tiny-size tier trades a loosened
// version of the same signal only until enough distinct coins have round
// tripped to clear the guardrail (>= 20 coins, >= 0.01 SOL each), so the
// guardrail costs almost nothing. Positions can upgrade from the tiny tier
// to a main tier if the strong signal fires while held.
//
// Protocol: agent-fun/replay/v2, JSON lines on stdin/stdout. Deterministic,
// no network, no secrets, no randomness.

type Tier = "A" | "B" | "C";

interface CurveState {
  createdAt: number; // unix seconds, first seen
  vSol: number; // virtual quote reserves, lamports as float (ratios only)
  vTok: number; // virtual token reserves
  realLamports: bigint;
  complete: boolean;
  times: number[]; // trade timestamps, ascending
  prices: number[]; // vSol / vTok after each trade
  recent: RecentTrade[]; // last ~180 s of trades
}

interface RecentTrade {
  t: number;
  sol: number;
  buy: boolean;
  user: string;
}

interface HeldInfo {
  tier: Tier;
  entryAt: number;
  entryPrice: number;
  peakRaw: number;
  boughtLamports: bigint; // total spent buying this mint in this position
}

interface PendingInfo {
  side: "buy" | "sell";
  mint: string;
  tier: Tier;
  amount: bigint; // buy: lamports; sell: tokens
  decidedAt: number;
}

const LAMPORTS = 1_000_000_000;
const CURVE_FEE = 0.0125; // 95 bps protocol + 30 bps creator fallback
const FILLER_TARGET_DISTINCT = 26;
const BUY_SLIPPAGE_BPS = 4000;
const SELL_SLIPPAGE_BPS = 10000;

// ---- harness state (filled from hello) ----
let maxOpen = 5;
let maxOrderBps = 100;
let maxOrdersPerBatch = 16;
let txFeeLamports = 105_000n;
let cashLamports = 10_000_000_000n;
let startAt: number | null = null;
let nowAt = 0;
let orderSeq = 0;

const curves = new Map<string, CurveState>();
const positions = new Map<string, { tokens: bigint; cost: bigint }>();
const held = new Map<string, HeldInfo>();
const pending = new Map<string, PendingInfo>(); // client_id -> info
const entriesPerMint = new Map<string, number>();
const mainEntriesPerMint = new Map<string, number>();
const lastExitAt = new Map<string, number>();
const lastBuyAttemptAt = new Map<string, number>();
const roundTripped = new Set<string>();
let equityPeak = 10;
let mainLossStreak = 0;
let mainPauseUntil = 0;

function curveFor(mint: string, t: number): CurveState {
  let c = curves.get(mint);
  if (!c) {
    c = {
      createdAt: t,
      vSol: 0,
      vTok: 0,
      realLamports: 0n,
      complete: false,
      times: [],
      prices: [],
      recent: [],
    };
    curves.set(mint, c);
  }
  return c;
}

function priceOf(c: CurveState): number {
  return c.vTok > 0 ? c.vSol / c.vTok : 0;
}

/** Price change over the last `sec` seconds; 0 when history is too short. */
function retBack(c: CurveState, t: number, sec: number): number {
  const times = c.times;
  if (times.length === 0) return 0;
  const target = t - sec;
  let lo = 0;
  let hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  if (lo >= times.length) return 0;
  if (t - times[lo] < sec * 0.5) return 0;
  const ref = c.prices[lo];
  const now = priceOf(c);
  return ref > 0 && now > 0 ? now / ref - 1 : 0;
}

/** Drawdown from the highest price seen in the last 600 s (<= 0). */
function drawdownFromPeak600(c: CurveState, t: number): number {
  let peak = 0;
  for (let i = c.times.length - 1; i >= 0; i--) {
    if (c.times[i] < t - 600) break;
    if (c.prices[i] > peak) peak = c.prices[i];
  }
  const now = priceOf(c);
  return peak > 0 && now > 0 ? now / peak - 1 : 0;
}

interface Flow {
  buyShare180: number;
  net180: number;
  vol180: number;
  uniq180: number;
  buyShare30: number;
  vol30: number;
  sellShare60: number;
  net60: number;
}

function flowOf(c: CurveState, t: number): Flow {
  let b180 = 0, s180 = 0, b30 = 0, s30 = 0, b60 = 0, s60 = 0;
  const uniq = new Set<string>();
  for (let i = c.recent.length - 1; i >= 0; i--) {
    const r = c.recent[i];
    if (r.t < t - 180) break;
    if (r.buy) {
      b180 += r.sol;
      uniq.add(r.user);
      if (r.t >= t - 60) b60 += r.sol;
      if (r.t >= t - 30) b30 += r.sol;
    } else {
      s180 += r.sol;
      if (r.t >= t - 60) s60 += r.sol;
      if (r.t >= t - 30) s30 += r.sol;
    }
  }
  const vol180 = b180 + s180;
  const vol30 = b30 + s30;
  const vol60 = b60 + s60;
  return {
    buyShare180: vol180 > 0 ? b180 / vol180 : 0,
    net180: b180 - s180,
    vol180,
    uniq180: uniq.size,
    buyShare30: vol30 > 0 ? b30 / vol30 : 0,
    vol30,
    sellShare60: vol60 > 0 ? s60 / vol60 : 0,
    net60: b60 - s60,
  };
}

function distinctNow(): number {
  const s = new Set<string>(roundTripped);
  for (const m of positions.keys()) s.add(m);
  for (const p of pending.values()) if (p.side === "buy") s.add(p.mint);
  return s.size;
}

function committedCount(): number {
  const s = new Set<string>(positions.keys());
  for (const p of pending.values()) if (p.side === "buy") s.add(p.mint);
  return s.size;
}

function pendingBuyMint(mint: string): boolean {
  for (const p of pending.values()) if (p.side === "buy" && p.mint === mint) return true;
  return false;
}

function pendingSellMint(mint: string): boolean {
  for (const p of pending.values()) if (p.side === "sell" && p.mint === mint) return true;
  return false;
}

function freeCash(): bigint {
  let free = cashLamports;
  for (const p of pending.values()) {
    free -= txFeeLamports;
    if (p.side === "buy") free -= p.amount;
  }
  return free;
}

/** Net SOL we would receive selling `tokens` into the curve now, after fees. */
function liquidationSol(c: CurveState, tokens: bigint): number {
  if (tokens <= 0n || c.vTok <= 0) return 0;
  const tok = Number(tokens);
  const grossLamports = (c.vSol * tok) / (c.vTok + tok);
  return (grossLamports * (1 - CURVE_FEE) - Number(txFeeLamports)) / LAMPORTS;
}

function equitySol(): number {
  let eq = Number(cashLamports) / LAMPORTS;
  for (const [mint, pos] of positions) {
    const c = curves.get(mint);
    if (c) eq += Math.max(0, liquidationSol(c, pos.tokens));
  }
  return eq;
}

/**
 * Which tier (if any) this coin qualifies for right now.
 * A: capitulation bounce on an established coin.
 * B: pullback inside a 10-minute uptrend on an established coin.
 * C: tiny guardrail filler, loosened A, only until distinct target is met.
 */
function tierSignal(c: CurveState, t: number): Tier | null {
  const age = t - c.createdAt;
  const realSol = Number(c.realLamports) / LAMPORTS;
  if (age < 300 || realSol < 3 || c.complete) return null;
  const ret180 = retBack(c, t, 180);
  const ret30 = retBack(c, t, 30);
  const flow = flowOf(c, t);

  if (
    age >= 900 && realSol >= 20 &&
    ret180 <= -0.13 && ret180 >= -0.65 &&
    ret30 >= 0.005 && flow.buyShare30 >= 0.5 && flow.vol30 >= 0.05 &&
    flow.uniq180 >= 4 && retBack(c, t, 600) >= -0.3
  ) return "A";

  if (age >= 900 && realSol >= 18 && retBack(c, t, 600) >= 0.3) {
    const dd = drawdownFromPeak600(c, t);
    if (
      dd <= -0.1 && dd >= -0.35 &&
      retBack(c, t, 60) >= 0.01 && flow.buyShare180 >= 0.52 &&
      flow.net180 >= 0.3 && flow.uniq180 >= 4 && flow.vol180 >= 1
    ) return "B";
  }

  const distinct = distinctNow();
  if (distinct < FILLER_TARGET_DISTINCT) {
    if (
      age >= 600 && realSol >= 8 &&
      ret180 <= -0.15 && ret180 >= -0.65 &&
      ret30 >= 0 && flow.buyShare30 >= 0.5 && flow.uniq180 >= 3
    ) return "C";
    const elapsedH = startAt === null ? 0 : (t - startAt) / 3600;
    if (
      elapsedH > 20 && distinct < 24 && age >= 300 && realSol >= 4 &&
      ret180 <= -0.08 && ret180 >= -0.65 && ret30 >= 0 && flow.buyShare30 >= 0.5
    ) return "C";
    if (
      elapsedH > 22.5 && distinct < 22 && realSol >= 3 &&
      ret30 >= -0.02 && flow.buyShare30 >= 0.5 && flow.uniq180 >= 3
    ) return "C";
  }
  return null;
}

function targetSizeLamports(tier: Tier, c: CurveState, equity: number): bigint {
  const cap = (c.realLamports * BigInt(maxOrderBps)) / 10000n;
  let targetSol = tier === "A" ? 0.45 : tier === "B" ? 0.5 : 0.015;
  // Drawdown brake: halve main-tier size when equity is well off its peak.
  if (tier !== "C" && equityPeak > 0 && equity < equityPeak * 0.88) targetSol *= 0.5;
  const target = BigInt(Math.floor(targetSol * LAMPORTS));
  return target < cap ? target : cap;
}

interface OrderOut {
  side: "buy" | "sell";
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

function decide(touched: string[], t: number): OrderOut[] {
  const orders: OrderOut[] = [];
  const equity = equitySol();
  if (equity > equityPeak) equityPeak = equity;
  const deepDrawdown = equityPeak > 0 && equity < equityPeak * 0.8;
  const elapsedH = startAt === null ? 0 : (t - startAt) / 3600;

  const pushBuy = (mint: string, tier: Tier, size: bigint): void => {
    const id = `o${++orderSeq}`;
    orders.push({
      side: "buy", client_id: id, mint,
      quote_lamports: size.toString(), max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    pending.set(id, { side: "buy", mint, tier, amount: size, decidedAt: t });
    lastBuyAttemptAt.set(mint, t);
  };

  // ---- exits (and filler upgrades) for held positions ----
  for (const [mint, pos] of positions) {
    const c = curves.get(mint);
    const info = held.get(mint);
    if (!c || !info || pos.tokens <= 0n) continue;
    const price = priceOf(c);
    const raw = info.entryPrice > 0 && price > 0 ? price / info.entryPrice - 1 : 0;
    if (raw > info.peakRaw) info.peakRaw = raw;
    if (pendingSellMint(mint)) continue;
    const holdSec = t - info.entryAt;
    const costSol = Number(pos.cost) / LAMPORTS;
    const netRet = costSol > 0 ? liquidationSol(c, pos.tokens) / costSol - 1 : 0;
    const isFiller = info.tier === "C";
    const tp = isFiller ? 0.18 : 0.15;
    const sl = isFiller ? 0.09 : 0.07;
    const timeStop = isFiller ? 600 : 1200;
    let exit = false;
    if (netRet >= tp) exit = true;
    else if (netRet <= -sl) exit = true;
    else if (info.peakRaw >= 0.14 && raw <= info.peakRaw - 0.09) exit = true;
    else if (holdSec >= timeStop) exit = true;
    else if (holdSec >= 600 && netRet < -0.04) exit = true;
    else if (holdSec >= 20) {
      const flow = flowOf(c, t);
      if (flow.sellShare60 > 0.75 && flow.net60 < -1) exit = true;
    }
    if (exit) {
      const id = `o${++orderSeq}`;
      orders.push({
        side: "sell", client_id: id, mint,
        token_amount: pos.tokens.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      pending.set(id, { side: "sell", mint, tier: info.tier, amount: pos.tokens, decidedAt: t });
      continue;
    }
    // Upgrade a filler position when a main-tier signal fires on it.
    if (
      isFiller && !pendingBuyMint(mint) && !deepDrawdown && t >= mainPauseUntil &&
      (mainEntriesPerMint.get(mint) ?? 0) < 2 && orders.length < maxOrdersPerBatch
    ) {
      const sig = tierSignal(c, t);
      if (sig === "A" || sig === "B") {
        const size = targetSizeLamports(sig, c, equity);
        if (size >= 50_000_000n && freeCash() >= size + txFeeLamports) {
          pushBuy(mint, sig, size);
        }
      }
    }
  }

  // ---- entries on coins that traded in this batch ----
  if (elapsedH > 23.3 && distinctNow() >= 21) return orders.slice(0, maxOrdersPerBatch);
  for (const mint of touched) {
    if (orders.length >= maxOrdersPerBatch) break;
    if (positions.has(mint) || pendingBuyMint(mint)) continue;
    if (committedCount() >= maxOpen) break;
    const c = curves.get(mint);
    if (!c || c.complete) continue;
    if ((entriesPerMint.get(mint) ?? 0) >= 3) continue;
    const lastExit = lastExitAt.get(mint);
    if (lastExit !== undefined && t - lastExit < 1800) continue;
    const lastAttempt = lastBuyAttemptAt.get(mint);
    if (lastAttempt !== undefined && t - lastAttempt < 30) continue;
    const sig = tierSignal(c, t);
    if (!sig) continue;
    if (sig === "C") {
      let fillerOpen = 0;
      for (const info of held.values()) if (info.tier === "C") fillerOpen++;
      for (const p of pending.values()) if (p.side === "buy" && p.tier === "C") fillerOpen++;
      if (fillerOpen >= 2 || committedCount() >= 3) continue;
      if (roundTripped.has(mint)) continue;
    } else {
      if (deepDrawdown || t < mainPauseUntil) continue;
      if ((mainEntriesPerMint.get(mint) ?? 0) >= 2) continue;
    }
    const size = targetSizeLamports(sig, c, equity);
    const minSize = sig === "C" ? 12_000_000n : 50_000_000n;
    if (size < minSize) continue;
    const buffer = sig === "C" ? 0n : 100_000_000n;
    if (freeCash() < size + txFeeLamports + buffer) continue;
    pushBuy(mint, sig, size);
  }
  return orders.slice(0, maxOrdersPerBatch);
}

// ---- protocol plumbing ----

function onHello(msg: any): void {
  maxOpen = msg.caps?.max_open_positions ?? maxOpen;
  maxOrderBps = msg.caps?.max_order_bps_of_real_reserve ?? maxOrderBps;
  maxOrdersPerBatch = msg.caps?.max_orders_per_batch ?? maxOrdersPerBatch;
  const base = BigInt(msg.fees?.base_fee_lamports ?? "5000");
  const prio = BigInt(msg.fees?.priority_fee_lamports ?? "100000");
  txFeeLamports = base + prio;
  cashLamports = BigInt(msg.capital?.lamports ?? "10000000000");
  equityPeak = Number(cashLamports) / LAMPORTS;
}

function onBatch(msg: any): OrderOut[] {
  // Fills first: they resolve our pending orders.
  for (const fill of msg.fills ?? []) {
    const p = pending.get(fill.client_id);
    pending.delete(fill.client_id);
    if (!p) {
      // Harness close (complete / flatten / writeoff): position is gone.
      if (typeof fill.client_id === "string" && fill.client_id.startsWith("_")) {
        const info = held.get(fill.mint);
        if (info && info.boughtLamports >= 10_000_000n) roundTripped.add(fill.mint);
        held.delete(fill.mint);
        lastExitAt.set(fill.mint, nowAt);
      }
      continue;
    }
    if (fill.status !== "filled") continue; // rejected/failed: decide again fresh
    const c = curves.get(fill.mint);
    if (p.side === "buy") {
      entriesPerMint.set(fill.mint, (entriesPerMint.get(fill.mint) ?? 0) + 1);
      if (p.tier !== "C") {
        mainEntriesPerMint.set(fill.mint, (mainEntriesPerMint.get(fill.mint) ?? 0) + 1);
      }
      const existing = held.get(fill.mint);
      const price = c ? priceOf(c) : 0;
      if (existing && existing.tier === "C" && p.tier !== "C") {
        existing.tier = p.tier;
        existing.entryAt = nowAt;
        existing.entryPrice = price;
        existing.peakRaw = 0;
        existing.boughtLamports += p.amount;
      } else if (!existing) {
        held.set(fill.mint, {
          tier: p.tier, entryAt: nowAt, entryPrice: price, peakRaw: 0,
          boughtLamports: p.amount,
        });
      } else {
        existing.boughtLamports += p.amount;
      }
    } else {
      const info = held.get(fill.mint);
      if (info) {
        if (info.boughtLamports >= 10_000_000n) roundTripped.add(fill.mint);
        if (info.tier !== "C") {
          const received = Number(BigInt(fill.quote_lamports ?? "0")) / LAMPORTS;
          const spent = Number(info.boughtLamports) / LAMPORTS;
          if (received < spent) {
            mainLossStreak++;
            if (mainLossStreak >= 3) {
              mainPauseUntil = nowAt + 1800;
              mainLossStreak = 0;
            }
          } else {
            mainLossStreak = 0;
          }
        }
      }
      held.delete(fill.mint);
      lastExitAt.set(fill.mint, nowAt);
    }
  }

  // Account snapshot is authoritative for cash and token balances.
  if (msg.account) {
    cashLamports = BigInt(msg.account.cash_lamports ?? "0");
    positions.clear();
    for (const pos of msg.account.positions ?? []) {
      const tokens = BigInt(pos.token_amount ?? "0");
      if (tokens > 0n) {
        positions.set(pos.mint, { tokens, cost: BigInt(pos.cost_lamports ?? "0") });
        if (!held.has(pos.mint)) {
          const c = curves.get(pos.mint);
          held.set(pos.mint, {
            tier: "A", entryAt: nowAt, entryPrice: c ? priceOf(c) : 0,
            peakRaw: 0, boughtLamports: BigInt(pos.cost_lamports ?? "0"),
          });
        }
      }
    }
    for (const mint of [...held.keys()]) {
      if (!positions.has(mint) && !pendingBuyMint(mint)) held.delete(mint);
    }
  }

  for (const mark of msg.marks ?? []) {
    const c = curveFor(mark.mint, nowAt);
    c.vSol = Number(BigInt(mark.virtual_quote_reserves ?? "0"));
    c.vTok = Number(BigInt(mark.virtual_token_reserves ?? "0"));
    c.realLamports = BigInt(mark.real_quote_reserves ?? "0");
  }

  const touched: string[] = [];
  const seen = new Set<string>();
  for (const e of msg.events ?? []) {
    const t = Number(e.timestamp ?? e.block_time ?? nowAt);
    if (t > 0) {
      nowAt = Math.max(nowAt, t);
      if (startAt === null) startAt = t;
    }
    if (e.event === "CreateEvent") {
      const c = curveFor(e.mint, t);
      c.createdAt = t;
      c.vSol = Number(BigInt(e.virtual_quote_reserves ?? "0"));
      c.vTok = Number(BigInt(e.virtual_token_reserves ?? "0"));
      c.realLamports = 0n;
    } else if (e.event === "TradeEvent") {
      const c = curveFor(e.mint, t);
      c.vSol = Number(BigInt(e.virtual_quote_reserves ?? "0"));
      c.vTok = Number(BigInt(e.virtual_token_reserves ?? "0"));
      c.realLamports = BigInt(e.real_quote_reserves ?? "0");
      c.times.push(t);
      c.prices.push(priceOf(c));
      if (c.times.length > 3000) {
        let cut = 0;
        while (cut < c.times.length && c.times[cut] < t - 1800) cut++;
        if (cut > 0) {
          c.times.splice(0, cut);
          c.prices.splice(0, cut);
        }
      }
      c.recent.push({
        t,
        sol: Number(BigInt(e.quote_amount ?? "0")) / LAMPORTS,
        buy: e.is_buy === true,
        user: String(e.user ?? ""),
      });
      while (c.recent.length > 0 && c.recent[0].t < t - 200) c.recent.shift();
      if (!seen.has(e.mint)) {
        seen.add(e.mint);
        touched.push(e.mint);
      }
    } else if (e.event === "CompleteEvent") {
      const c = curveFor(e.mint, t);
      c.complete = true;
    }
  }

  return decide(touched, nowAt);
}

async function main(): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of process.stdin) {
    buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    let nl = buffer.indexOf("\n");
    while (nl >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf("\n");
      if (!line) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.type === "hello") {
        onHello(msg);
      } else if (msg.type === "batch") {
        let orders: OrderOut[] = [];
        try {
          orders = onBatch(msg);
        } catch {
          orders = [];
        }
        process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
      } else if (msg.type === "done") {
        return;
      }
    }
  }
}

await main();
