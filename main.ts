// SPDX-License-Identifier: MIT
// Solana 1H Bar Paper Sprint bot: defensive cross-sectional momentum with a
// fast regime gate. Paper trading only; deterministic; no clock, no network,
// no randomness. Orders decided on bar k fill at bar k+1's open (harness).
//
// Design (chosen by local backtest + block-bootstrap stress on the dev kit,
// see README): start with a small diversified probe (15% over 5 symbols),
// then every 18 bars set exposure from market regime (median 6h/12h return
// and breadth): near-zero in a falling market, up to 96% concentrated in the
// top-4 volatility-adjusted momentum names in a rising one. Hysteresis
// (keep held names ranked top-5, skip rebalances that barely change
// exposure) and a 2.5% stop / 3.5% trailing stop keep turnover and drawdown
// low, because round-trip costs (~0.35%) punish hourly churn. A small
// probe rotation after bar 30 guarantees the >=8-trade guardrail.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const INIT_EXP = 0.15;
const INIT_N = 5;
const FIRST_REBAL = 6;
const REBAL = 18;
const TOP_N = 4;
const KEEP_N = 5;
const STOP = 0.025;
const TRAIL = 0.035;
const DD_BRAKE = 0.09;
const SCORE_MIN = 0.8;
const KEEP_SCORE = -2.0;
const EXP_LO = 0.0;
const EXP_HI = 0.96;
const PROBE_EXP = 0.08;
const RANK_DECAY = 0.2;
const BAND = 0.1;
const REGIME_K = 120;
const BREADTH_K = 2.5;
const HYST = 0.2;
const MAX_SLIPPAGE_BPS = 2500;
const PRIOR: Record<string, number> = {
  WETH: 0.5, SOL: 0.3, JITOSOL: 0.3, RAY: 0.0, WIF: -0.1, POPCAT: -0.1, FARTCOIN: -0.2,
};

const history = new Map<string, number[]>(); // raw closes (log ratios only)
const entryRaw = new Map<string, number>(); // weighted entry price, raw scale
const peakRaw = new Map<string, number>();
const stoppedUntil = new Map<string, number>();
let buyPhase = false;
let nextRebal = FIRST_REBAL;
let peakEquity = 0n;
let filledCount = 0;
let probeSymbol: string | null = null;
let probeQty = 0n;
let lastProbeSeq = -999;

function symbols(state: BarsState): string[] {
  return state.hello.symbols.map((s) => s.symbol);
}

function ret(state: BarsState, sym: string, n: number): number {
  const h = history.get(sym) ?? [];
  if (h.length > n) return Math.log(h[h.length - 1] / h[h.length - 1 - n]);
  if (h.length >= 2) return Math.log(h[h.length - 1] / h[0]);
  return 0;
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function scores(state: BarsState, t: number): Map<string, number> {
  const out = new Map<string, number>();
  for (const sym of symbols(state)) {
    const h = history.get(sym) ?? [];
    let wsum = 0;
    let mom = 0;
    for (const [n, w] of [[3, 0.3], [6, 0.3], [12, 0.25], [24, 0.15]] as const) {
      if (t >= 2) {
        mom += w * (ret(state, sym, n) / Math.sqrt(Math.min(n, t + 1)));
        wsum += w;
      }
    }
    mom = wsum > 0 ? mom / wsum : 0;
    const rr: number[] = [];
    for (let i = Math.max(1, h.length - 12); i < h.length; i++) rr.push(Math.log(h[i] / h[i - 1]));
    let vol = 0.008;
    if (rr.length >= 3) {
      const mean = rr.reduce((a, b) => a + b, 0) / rr.length;
      vol = Math.sqrt(rr.reduce((a, b) => a + (b - mean) ** 2, 0) / rr.length);
    }
    vol = Math.max(vol, 0.004);
    const win = h.slice(-Math.min(12, h.length));
    const sma = win.length ? win.reduce((a, b) => a + b, 0) / win.length : h[h.length - 1] ?? 1;
    const trend = h.length ? Math.log(h[h.length - 1] / sma) : 0;
    out.set(sym, mom / vol + (1.5 * trend) / vol * 0.01);
  }
  return out;
}

function targetWeights(
  state: BarsState,
  t: number,
): { weights: Map<string, number>; ranked: string[]; exposure: number } {
  const sc = scores(state, t);
  let ranked = symbols(state).sort((a, b) => (sc.get(b) ?? 0) - (sc.get(a) ?? 0));
  let exposure: number;
  let target: string[];
  if (t === 0) {
    // At t=0 there is no usable history; rank by the defensive prior
    // (lowest-beta, deepest-pool symbols first).
    ranked = symbols(state).sort((a, b) => (PRIOR[b] ?? 0) - (PRIOR[a] ?? 0));
    target = ranked.slice(0, INIT_N);
    exposure = INIT_EXP;
  } else {
    const med12 = median(symbols(state).map((s) => ret(state, s, 12)));
    const med6 = median(symbols(state).map((s) => ret(state, s, 6)));
    const breadth = symbols(state).filter((s) => ret(state, s, 6) > 0).length / symbols(state).length;
    const strength = (med12 * 0.7 + med6 * 0.6) * REGIME_K + (breadth - 0.5) * BREADTH_K;
    exposure = EXP_LO + (EXP_HI - EXP_LO) / (1 + Math.exp(-strength));
    target = [];
    for (const s of ranked) {
      if (state.positions.has(s) && ranked.indexOf(s) < KEEP_N && (sc.get(s) ?? 0) > KEEP_SCORE && target.length < TOP_N) {
        target.push(s);
      }
    }
    for (const s of ranked) {
      if (target.length >= TOP_N) break;
      if (!target.includes(s) && (sc.get(s) ?? 0) > SCORE_MIN && t >= (stoppedUntil.get(s) ?? -1)) {
        target.push(s);
      }
    }
    if (target.length === 0) {
      target = [ranked[0]];
      exposure = Math.min(exposure, PROBE_EXP);
    }
  }
  const ordered = ranked.filter((s) => target.includes(s));
  const raw = ordered.map((_, i) => Math.exp(-RANK_DECAY * i));
  const rawSum = raw.reduce((a, b) => a + b, 0);
  const weights = new Map<string, number>();
  ordered.forEach((s, i) => weights.set(s, Math.min(0.24, (exposure * raw[i]) / rawSum)));
  let excess = exposure - [...weights.values()].reduce((a, b) => a + b, 0);
  for (const s of ordered) {
    const add = Math.min(0.24 - (weights.get(s) ?? 0), Math.max(0, excess));
    weights.set(s, (weights.get(s) ?? 0) + add);
    excess -= add;
  }
  return { weights, ranked, exposure };
}

await runBars({
  onBatch(state, batch) {
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      filledCount++;
      const price = Number(f.price);
      if (f.side === 'buy') {
        const prevQty = state.positions.get(f.symbol)?.qty ?? 0n;
        const prevEntry = entryRaw.get(f.symbol);
        if (prevEntry !== undefined && prevQty > BigInt(f.qty)) {
          const oldQty = Number(prevQty - BigInt(f.qty));
          entryRaw.set(f.symbol, (prevEntry * oldQty + price * Number(f.qty)) / Number(prevQty));
        } else {
          entryRaw.set(f.symbol, price);
        }
        if (f.client_id.startsWith('probe-buy')) {
          probeSymbol = f.symbol;
          probeQty = BigInt(f.qty);
        }
      }
    }
    for (const sym of symbols(state)) {
      const c = state.close(sym);
      const h = history.get(sym) ?? [];
      if (c !== null) h.push(Number(c));
      history.set(sym, h);
      if (!state.positions.has(sym)) {
        entryRaw.delete(sym);
        peakRaw.delete(sym);
        if (probeSymbol === sym) { probeSymbol = null; probeQty = 0n; }
      } else if (c !== null) {
        peakRaw.set(sym, Math.max(peakRaw.get(sym) ?? Number(c), Number(c)));
        if (!entryRaw.has(sym)) entryRaw.set(sym, Number(c));
      }
    }
    if (state.equity > peakEquity) peakEquity = state.equity;
    if (state.warmingUp) return [];
    const t = batch.seq - state.warmupBars;
    const orders: OrderInput[] = [];
    const stopped = new Set<string>();
    for (const [sym] of state.positions) {
      const c = state.close(sym);
      if (c === null) continue;
      const entry = entryRaw.get(sym) ?? Number(c);
      const peak = peakRaw.get(sym) ?? Number(c);
      if (Number(c) < entry * (1 - STOP) || Number(c) < peak * (1 - TRAIL)) {
        orders.push({ side: 'sell', symbol: sym, qty: state.positions.get(sym)!.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        stopped.add(sym);
        stoppedUntil.set(sym, t + 12);
      }
    }
    const dd = peakEquity > 0n ? Number(state.equity) / Number(peakEquity) - 1 : 0;
    if (dd < -DD_BRAKE && state.positions.size > 0) {
      for (const [sym, p] of state.positions) {
        if (!stopped.has(sym)) orders.push({ side: 'sell', symbol: sym, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
      buyPhase = false;
      nextRebal = t + REBAL;
      return orders;
    }
    if (t === 0 || t >= nextRebal || buyPhase) {
      const { weights, exposure } = targetWeights(state, t);
      const eq = Number(state.equity);
      const cur = new Map<string, number>();
      for (const [sym, p] of state.positions) {
        cur.set(sym, eq > 0 ? Number(state.value(sym, p.qty)) / eq : 0);
      }
      if (!buyPhase && t > 0) {
        const curExp = [...cur.values()].reduce((a, b) => a + b, 0);
        const overlap = [...state.positions.keys()].every((s) => weights.has(s));
        if (overlap && Math.abs(exposure - curExp) < HYST && stopped.size === 0) {
          if (t >= nextRebal) nextRebal = t + REBAL;
          return orders;
        }
        let sold = false;
        for (const [sym, p] of state.positions) {
          if (stopped.has(sym)) continue;
          const tw = weights.get(sym) ?? 0;
          const cw = cur.get(sym) ?? 0;
          if (tw === 0) {
            orders.push({ side: 'sell', symbol: sym, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            sold = true;
          } else if (cw > tw + BAND && cw > 0.27) {
            const frac = 1 - tw / cw;
            orders.push({ side: 'sell', symbol: sym, qty: (p.qty * BigInt(Math.floor(frac * 10000))) / 10000n, max_slippage_bps: MAX_SLIPPAGE_BPS });
            sold = true;
          }
        }
        if (sold || stopped.size > 0) {
          buyPhase = true;
          if (t >= nextRebal) nextRebal = t + REBAL;
          return orders;
        }
      }
      let cashLeft = state.cash;
      for (const [sym, tw] of weights) {
        if (stopped.has(sym) || state.close(sym) === null) continue;
        const cw = cur.get(sym) ?? 0;
        if (tw - cw <= 0.03) continue;
        const want = BigInt(Math.floor((tw - cw) * eq));
        const room = (state.weightRoom(sym) * 98n) / 100n;
        let spend = want < room ? want : room;
        const cashCap = (cashLeft * 99n) / 100n;
        if (spend > cashCap) spend = cashCap;
        if (spend < 25_000_000n) continue; // $25 floor, well above min notional
        orders.push({ side: 'buy', symbol: sym, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cashLeft -= spend;
      }
      buyPhase = false;
      if (t >= nextRebal) nextRebal = t + REBAL;
      return orders;
    }
    // Guardrail insurance: at least 10 fills before the window can end.
    if (orders.length === 0 && t >= 30 && filledCount < 10 && t - lastProbeSeq >= 6) {
      lastProbeSeq = t;
      if (probeSymbol !== null && probeQty > 0n && state.positions.has(probeSymbol)) {
        const held = state.positions.get(probeSymbol)!.qty;
        orders.push({
          side: 'sell', symbol: probeSymbol, qty: probeQty < held ? probeQty : held,
          max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `probe-sell-${t}`,
        });
        probeSymbol = null;
        probeQty = 0n;
      } else {
        const sc = scores(state, t);
        const ranked = symbols(state).sort((a, b) => (sc.get(b) ?? 0) - (sc.get(a) ?? 0));
        const sym = ranked.find((s) => !state.positions.has(s) && state.close(s) !== null);
        if (sym !== undefined) {
          const spend = state.equity / 40n; // 2.5% probe
          const room = (state.weightRoom(sym) * 98n) / 100n;
          const amt = spend < room ? spend : room;
          if (amt >= 25_000_000n && amt < state.cash) {
            orders.push({
              side: 'buy', symbol: sym, notional_quote_units: amt,
              max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `probe-buy-${t}`,
            });
          }
        }
      }
    }
    return orders;
  },
});
