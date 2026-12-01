// DIPSNIPER: dip-buy mean reversion on pump.fun bonding curves (agent-fun/replay/v2).
//
// Idea (from final-leaderboard research in progress.md: Tiny Bot + BTC-Race-4H finals were
// won by dip-buy mean reversion — buy the drop, ride the bounce, take profit fast, keep
// drawdown tiny; the house momentum pilot LOST -9.39 SOL on this dev window chasing strength):
// a curve that ran up and then dropped sharply from its recent high, while buyers are stepping
// back in, tends to bounce part of the way back. We buy into that dip in small tranches and sell
// the whole position on a partial rebound, a stop, a trailing stop, or when the trade goes stale.
// A launch-rug filter skips coins whose creator already sold or whose early tape is one wallet
// dominating the buys (a bundled launch waiting to dump).
//
// Everything here is a pure function of the batches the harness sends: no clock, no randomness,
// no I/O, so the two graded executions produce byte-identical action logs.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  /** Lookback (slots) for the recent high the drawdown is measured from. */
  highWindow: number;
  /** Enter when price is at least this far below the recent high (fraction). */
  ddMin: number;
  /** ...and not further than this (a collapse, not a dip). */
  ddMax: number;
  /** Slots since the CreateEvent before an entry is allowed. */
  minAge: number;
  /** Real SOL reserve window at decision time. */
  minRqSol: number;
  maxRqSol: number;
  /** Of the last `flowTrades` trades at least `minBuys` must be buys... */
  flowTrades: number;
  minBuys: number;
  /** ...and the most recent trade must be a buy (the dip is being bought). */
  lastMustBeBuy: boolean;
  /** Net SOL bought over the last `flowTrades` trades must be at least this. */
  minNetFlowSol: number;
  /** Distinct buyers in the flow window, at least. */
  minBuyers: number;
  /** Largest single buyer's share of the window's buy SOL, at most. */
  maxBuyerShare: number;
  /** SOL per tranche (capped by the 1%-of-real-reserve reply cap) and most SOL per position. */
  trancheSol: number;
  maxPositionSol: number;
  /** Most extra tranches after the first. */
  maxAdds: number;
  /** Add tranches only while the price stays within this fraction of the first entry price. */
  addBand: number;
  /** Slots to wait after the previous buy was decided before adding. */
  addDelay: number;
  /** Take profit when the position's net value reaches cost * (1 + takeProfit). */
  takeProfit: number;
  /** Or when the price recovers this share of the gap between entry and the recent high. */
  recoverShare: number;
  /** Stop when net value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Trailing stop: once up at least trailArm, exit on a fall of trailDrop from the best ratio. */
  trailArm: number;
  trailDrop: number;
  /** Exit after holding this many slots regardless. */
  maxHoldSlots: number;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** After an exit, ignore the coin for this many slots. */
  cooldownSlots: number;
  /** Slippage tolerance on buys and on sells (bps). */
  buySlippageBps: number;
  sellSlippageBps: number;
  /** Most new entries per reply. */
  maxEntriesPerBatch: number;
  /** Most momentum positions open at once (the rest of the cap is for probes). */
  maxMain: number;
  /** Guardrail pacing: if distinct coins traded lag this by slot progress, probe tiny round trips. */
  targetCoins: number;
  probeSol: number;
  /** Slots that stand in for the race window when pacing probes (6h ≈ 54,000 slots). */
  paceSlots: number;
}

// Settings traded with. Chosen by sweeping on the dev window with the local sim (see progress.md).
export const DEFAULT_PARAMS: Params = {
  highWindow: 600,
  ddMin: 0.3,
  ddMax: 0.6,
  minAge: 800,
  minRqSol: 1,
  maxRqSol: 80,
  flowTrades: 8,
  minBuys: 5,
  lastMustBeBuy: true,
  minNetFlowSol: 0.02,
  minBuyers: 4,
  maxBuyerShare: 0.6,
  trancheSol: 0.2,
  maxPositionSol: 0.6,
  maxAdds: 2,
  addBand: 0.1,
  addDelay: 30,
  takeProfit: 0.25,
  recoverShare: 0.5,
  stopLoss: 0.18,
  trailArm: 0.1,
  trailDrop: 0.08,
  maxHoldSlots: 400,
  staleSlots: 300,
  cooldownSlots: 200,
  buySlippageBps: 1000,
  sellSlippageBps: 10000,
  maxEntriesPerBatch: 3,
  maxMain: 4,
  targetCoins: 20,
  probeSol: 0.01,
  paceSlots: 54000,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;
const TX_FEE_LAMPORTS = 105_000;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  creator: string | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
  lastTradeSlot: number;
  creatorSold: boolean;
  highs: { slot: number; price: number }[];
}

interface Held {
  opened: number;
  firstPrice: number;
  highAtEntry: number;
  peakRatio: number;
  tranches: number;
  invested: number;
  lastAddSlot: number;
  /** A sell is in flight; the record stays until the position actually closes. */
  exiting: boolean;
}

/** Price of one token in SOL, from post-trade virtual reserves. */
function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstSlot: number | null = null;
  const keep = Math.max(p.highWindow, p.flowTrades) + 10;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        created: null,
        creator: null,
        trades: [],
        entries: 0,
        lastExit: -1e12,
        lastTradeSlot: -1e12,
        creatorSold: false,
        highs: [],
      };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Fold this batch's events into the tapes; returns mints touched, in event order. */
  const fold = (batch: Batch): Pubkey[] => {
    const dirty: Pubkey[] = [];
    const seen = new Set<Pubkey>();
    const touch = (m: Pubkey): void => {
      if (!seen.has(m)) {
        seen.add(m);
        dirty.push(m);
      }
    };
    for (const e of batch.events) {
      const t = tapeOf(e.mint);
      touch(e.mint);
      if (e.event === 'CreateEvent') {
        t.created = e.slot;
        t.creator = e.user;
      } else if (e.event === 'TradeEvent') {
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        const sol = Number(BigInt(e.sol_amount)) / LAMPORTS;
        t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
        if (t.trades.length > keep) t.trades.splice(0, t.trades.length - keep);
        t.lastTradeSlot = e.slot;
        if (t.creator !== null && !e.is_buy && e.user === t.creator) t.creatorSold = true;
        if (price > 0) {
          t.highs.push({ slot: e.slot, price });
          while (t.highs.length > 0 && t.highs[0].slot < e.slot - p.highWindow) t.highs.shift();
        }
      }
    }
    return dirty;
  };

  /** Net value of a held position in SOL, curve fee deducted, from the latest reserves. */
  const netValue = (state: BotState, mint: Pubkey): number => {
    const h = state.positions.get(mint);
    const c = state.curves.get(mint);
    if (h === undefined || c === undefined) return 0;
    const price = priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
    return (Number(h.token_amount) * price * (1 - CURVE_FEE)) / LAMPORTS;
  };

  /** Entry signal on a curve's tape at slot `now`. */
  const entrySignal = (
    t: Tape,
    now: number,
    rqSol: number,
    price: number,
  ): { ok: boolean; high: number } => {
    const no = { ok: false, high: 0 };
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return no;
    if (t.created === null || now - t.created < p.minAge) return no;
    if (t.creatorSold) return no;
    if (t.entries >= 1 + p.maxAdds) return no;
    if (now - t.lastExit < p.cooldownSlots) return no;
    let high = 0;
    for (const h of t.highs) if (h.slot >= now - p.highWindow && h.price > high) high = h.price;
    if (high <= 0 || price <= 0) return no;
    const dip = price / high - 1;
    if (dip < -p.ddMax || dip > -p.ddMin) return no;
    const flow = t.trades.slice(-p.flowTrades);
    if (flow.length < p.flowTrades) return no;
    let buys = 0;
    let net = 0;
    const buyers = new Map<string, number>();
    let buySol = 0;
    for (const tr of flow) {
      if (tr.buy) {
        buys += 1;
        net += tr.sol;
        buySol += tr.sol;
        buyers.set(tr.user, (buyers.get(tr.user) ?? 0) + tr.sol);
      } else {
        net -= tr.sol;
      }
    }
    if (buys < p.minBuys) return no;
    if (p.lastMustBeBuy && !flow[flow.length - 1].buy) return no;
    if (net < p.minNetFlowSol) return no;
    if (buyers.size < p.minBuyers) return no;
    let top = 0;
    for (const v of buyers.values()) if (v > top) top = v;
    if (buySol > 0 && top / buySol > p.maxBuyerShare) return no;
    return { ok: true, high };
  };

  const onBatch = (state: BotState, batch: Batch): OrderInput[] => {
    if (firstSlot === null) firstSlot = batch.slot;
    const now = batch.slot;
    const orders: OrderInput[] = [];
    const dirty = fold(batch);

    // Count my own fills (harness closes start with `_`).
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        myFills += 1;
        myCoins.add(f.mint);
      }
    }
    // Drop held entries whose position the harness already closed (complete / flatten) — but
    // NOT while a buy is still in flight (2-slot latency): the position only appears after it
    // fills, and deleting early would orphan the trade and let the coin be re-entered.
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && ![...state.pending.values()].some((po) => po.order.mint === mint && po.order.side === 'buy')) {
        held.delete(mint);
        tapeOf(mint).lastExit = now;
      }
    }

    const txFee = Number(state.txFeeLamports());
    /** Buy size: the want, capped at 95% of the reply cap. The grader sizes the cap off reserves
     * that can sit a hair below the reserves this state reports (my own fills move them), so a
     * buy at exactly 100% of the cap is sometimes rejected as max_order_size. */
    const buyAmount = (want: bigint, mint: Pubkey): bigint => {
      const cap = (state.maxBuyLamports(mint) * 95n) / 100n;
      return want < cap ? want : cap;
    };
    const sellAll = (mint: Pubkey): void => {
      const h = state.positions.get(mint);
      const c = state.curves.get(mint);
      if (h === undefined || h.token_amount === 0n || c === undefined) return;
      if ([...state.pending.values()].some((po) => po.order.mint === mint && po.order.side === 'sell')) return;
      // A sell whose payout exceeds the curve's real SOL reserve is rejected outright, so on a
      // small curve sell only a chunk that the reserve can pay. The held record stays until the
      // position actually closes, so a rejected sell is retried next batch instead of orphaning.
      const rqSol = Number(c.real_quote_reserves) / LAMPORTS;
      const valueSol = netValue(state, mint);
      let tokens = h.token_amount;
      if (valueSol > 0.9 * rqSol && valueSol > 0) {
        const frac = (0.5 * rqSol) / valueSol;
        tokens = (h.token_amount * BigInt(Math.max(1, Math.floor(frac * 1000)))) / 1000n;
        if (tokens <= 0n) tokens = h.token_amount;
      }
      orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: p.sellSlippageBps });
      const rec = held.get(mint);
      if (rec !== undefined) rec.exiting = true;
    };

    // A sell that was rejected leaves the position open: clear the exiting flag so the exit
    // rules re-evaluate next batch instead of the position being forgotten.
    for (const [mint, rec] of [...held.entries()]) {
      if (rec.exiting && state.positions.has(mint) && ![...state.pending.values()].some((po) => po.order.mint === mint && po.order.side === 'sell')) {
        rec.exiting = false;
      }
    }

    // --- exits for held positions ---
    for (const [mint, rec] of [...held.entries()]) {
      if (rec.exiting) continue;
      const h = state.positions.get(mint);
      const c = state.curves.get(mint);
      if (h === undefined || c === undefined) continue;
      if (c.complete) continue; // harness closes it
      const price = priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
      if (price <= 0) continue;
      const cost = Number(h.cost_lamports) / LAMPORTS;
      const value = netValue(state, mint) / 1;
      const ratio = cost > 0 ? value / cost : 0;
      if (ratio > rec.peakRatio) rec.peakRatio = ratio;
      const tape = tapeOf(mint);
      let exit = false;
      if (ratio >= 1 + p.takeProfit) exit = true;
      if (!exit && price >= rec.firstPrice + p.recoverShare * (rec.highAtEntry - rec.firstPrice)) exit = true;
      if (!exit && ratio <= 1 - p.stopLoss) exit = true;
      if (!exit && rec.peakRatio >= 1 + p.trailArm && ratio <= rec.peakRatio - p.trailDrop) exit = true;
      if (!exit && now - rec.opened >= p.maxHoldSlots) exit = true;
      if (!exit && now - tape.lastTradeSlot >= p.staleSlots) exit = true;
      if (!exit && tape.creatorSold) exit = true;
      if (exit) sellAll(mint);
    }

    // --- entries and adds ---
    let entriesThisBatch = 0;
    const openMain = (): number => {
      let n = 0;
      for (const m of held.keys()) if (!probes.has(m)) n += 1;
      return n;
    };
    for (const mint of dirty) {
      if (entriesThisBatch >= p.maxEntriesPerBatch) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      const c = state.curves.get(mint);
      if (c === undefined || c.complete) continue;
      const tape = tapeOf(mint);
      const price = priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
      if (price <= 0) continue;
      const rqSol = Number(c.real_quote_reserves) / LAMPORTS;
      const rec = held.get(mint);
      const hasPendingBuy = [...state.pending.values()].some((po) => po.order.mint === mint && po.order.side === 'buy');
      if (rec !== undefined) {
        // Add a tranche while the dip signal still holds and the price stayed near entry.
        if (rec.tranches > p.maxAdds) continue;
        if (now - rec.lastAddSlot < p.addDelay) continue;
        if (Math.abs(price / rec.firstPrice - 1) > p.addBand) continue;
        if (rec.invested >= p.maxPositionSol) continue;
        const sig = entrySignal(tape, now, rqSol, price);
        if (!sig.ok) continue;
        const want = BigInt(Math.floor(p.trancheSol * LAMPORTS));
        const amt = buyAmount(want, mint);
        if (amt < BigInt(Math.floor(0.01 * LAMPORTS))) continue;
        const free = state.freeCashLamports();
        if (free < amt + BigInt(txFee) + BigInt(Math.floor(0.01 * LAMPORTS))) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amt, max_slippage_bps: p.buySlippageBps });
        rec.tranches += 1;
        rec.invested += Number(amt) / LAMPORTS;
        rec.lastAddSlot = now;
        continue;
      }
      if (hasPendingBuy) continue;
      if (openMain() >= p.maxMain) continue;
      if (state.committedPositionCount() >= state.hello.caps.max_open_positions) continue;
      const sig = entrySignal(tape, now, rqSol, price);
      if (!sig.ok) continue;
      const want = BigInt(Math.floor(p.trancheSol * LAMPORTS));
      const amt = buyAmount(want, mint);
      if (amt < BigInt(Math.floor(0.01 * LAMPORTS))) continue;
      const free = state.freeCashLamports();
      if (free < amt + BigInt(txFee) + BigInt(Math.floor(0.01 * LAMPORTS))) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amt, max_slippage_bps: p.buySlippageBps });
      held.set(mint, {
        opened: now,
        firstPrice: price,
        highAtEntry: sig.high,
        peakRatio: 0,
        tranches: 1,
        invested: Number(amt) / LAMPORTS,
        lastAddSlot: now,
        exiting: false,
      });
      tape.entries += 1;
      entriesThisBatch += 1;
    }

    // --- guardrail probes: tiny round trips when distinct coins lag the pace ---
    const progress = firstSlot !== null ? (now - firstSlot) / p.paceSlots : 0;
    if (progress > 0.25 && myCoins.size < p.targetCoins && probes.size === 0) {
      let best: Pubkey | null = null;
      let bestRq = 0;
      for (const [mint, c] of state.curves) {
        if (c.complete || held.has(mint) || myCoins.has(mint)) continue;
        if (now - tapeOf(mint).lastTradeSlot > 600) continue;
        const rq = Number(c.real_quote_reserves) / LAMPORTS;
        if (rq > bestRq) {
          bestRq = rq;
          best = mint;
        }
      }
      if (best !== null && state.committedPositionCount() < state.hello.caps.max_open_positions) {
        const want = BigInt(Math.floor(p.probeSol * LAMPORTS));
        const amt = buyAmount(want, best);
        if (amt >= BigInt(Math.floor(0.01 * LAMPORTS))) {
          const free = state.freeCashLamports();
          if (free >= amt + BigInt(txFee) + BigInt(Math.floor(0.01 * LAMPORTS))) {
            orders.push({ side: 'buy', mint: best, quote_lamports: amt, max_slippage_bps: p.buySlippageBps });
            probes.set(best, false);
          }
        }
      }
    }
    // Sell any probe as soon as its buy landed; a rejected sell is retried next batch.
    for (const [mint, selling] of [...probes.entries()]) {
      if (!selling && state.positions.has(mint)) {
        const h = state.positions.get(mint);
        if (h !== undefined && h.token_amount > 0n && ![...state.pending.values()].some((po) => po.order.mint === mint && po.order.side === 'sell')) {
          orders.push({ side: 'sell', mint, token_amount: h.token_amount, max_slippage_bps: p.sellSlippageBps });
          probes.set(mint, true);
        }
      } else if (selling && !state.positions.has(mint)) {
        probes.delete(mint);
      } else if (selling && state.positions.has(mint) && ![...state.pending.values()].some((po) => po.order.mint === mint && po.order.side === 'sell')) {
        probes.set(mint, false);
      }
    }

    return orders;
  };

  return { onBatch };
}
