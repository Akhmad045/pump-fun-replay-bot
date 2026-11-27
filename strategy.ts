// Launch sniper for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// The bet: most new pump.fun coins go to zero within minutes, so the edge is not
// picking winners — it is buying many tiny, filtered launches, cutting losers
// fast, and letting the rare runner pay for the rest. Every coin is watched from
// its CreateEvent and may only be bought in its first few slots, while it is
// still cheap and its creator has not sold. One small buy per coin, no adds, no
// order splitting (splitting only bleeds transaction fees). A position leaves on
// the first of: take-profit, stop-loss, trailing stop, a 20-slot time limit, or
// the creator selling while it is held.
//
// The settings below were chosen on the kit's FULL dev window (24h, 1,222 mints,
// all three dataset parts) by backtesting, preferring a flat region over a
// single best cell. Two lessons from that sweep: (1) the kit's own local tools
// read only part-00000 of the dataset, so early numbers on a third of the data
// do not carry over — everything here was re-verified on all parts; (2) the
// binding trade-off is reserve depth against coin count — demanding at least
// 7 SOL of real reserve at entry keeps the 1% size cap large enough that
// transaction fees stop eating the position, while still clearing the 20-coin
// guardrail (26 coins). The pilot momentum bot loses about -9 SOL on a third
// of the same window with a 95% drawdown; this design loses -0.10 SOL with a
// 1.6% drawdown. The final window is fresh data, so dev numbers are
// indicative only — the design goal is survival first: tiny drawdown, enough
// diversified coins, tight stops.
//
// Wire notes: hello arrives once before the first batch; each batch carries one
// slot of chain events plus marks, fills and the account, and onBatch answers
// with the orders decided on this slot.

import { BPS, type Batch, type Bot, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Oldest age (slots since CreateEvent) at which a first buy may be decided. */
  maxAgeSlots: number;
  /** Real SOL reserve window at decision time (lamports). The lower bound keeps
   *  the 1%-of-reserve size cap above the 0.01 SOL minimum buy, so every round
   *  trip counts toward the 20-coin guardrail. */
  minRealSolLamports: number;
  maxRealSolLamports: number;
  /** Creator's own buys in the create slot, at most (lamports). */
  maxDevBuyLamports: number;
  /** Trades seen and distinct non-creator buyers seen before entry. */
  minTrades: number;
  minBuyers: number;
  /** Distinct non-creator buyers before entry, at most: a launch bundled by many
   *  wallets is usually the creator's cluster waiting to dump. */
  maxBuyers: number;
  /** Lamports sold by others / lamports bought, as bps, at most. */
  maxSellRatioBps: number;
  /** Lamports to aim for per coin in total (each buy is still capped at 1% of
   *  the coin's real SOL reserve). */
  stakeLamports: number;
  /** Smallest single buy worth paying the transaction fee for (lamports). */
  minBuyLamports: number;
  /** Slippage allowed on buys (bps). Wide open: a buy is never refused for the
   *  price moving during the 2-slot latency. */
  buySlippageBps: number;
  /** Exit when the position is worth this much over its cost (bps). */
  takeProfitBps: number;
  /** Exit when it is worth this much under its cost (bps). */
  stopLossBps: number;
  /** Trailing stop: once up at least trailArmBps, exit on a fall of trailBps
   *  from the best value seen. */
  trailArmBps: number;
  trailBps: number;
  /** Exit after holding this many slots. */
  maxHoldSlots: number;
  /** Exit at once when the creator sells while the position is held. */
  exitOnCreatorSell: boolean;
}

export const DEFAULT_PARAMS: Params = {
  maxAgeSlots: 6,
  minRealSolLamports: 7_000_000_000,
  maxRealSolLamports: 30_000_000_000,
  maxDevBuyLamports: 2_500_000_000,
  minTrades: 2,
  minBuyers: 2,
  maxBuyers: 3,
  maxSellRatioBps: 10_000,
  stakeLamports: 300_000_000,
  minBuyLamports: 10_000_000,
  buySlippageBps: 10_000,
  takeProfitBps: 2500,
  stopLossBps: 800,
  trailArmBps: 1000,
  trailBps: 2000,
  maxHoldSlots: 20,
  exitOnCreatorSell: true,
};

/** Curve fees on a sale: protocol 95 bps + creator 30 bps = 1.25%. */
const FEE_BPS = 125n;

interface Coin {
  mint: Pubkey;
  creator: Pubkey;
  createSlot: number;
  /** Creator's buys in the create slot. */
  devBuy: bigint;
  trades: number;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  /** Never buy it again (exited, filtered out for good, or completed). */
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  /** Transaction fees paid on this position's orders so far. */
  txPaid: bigint;
  /** Best close value seen (lamports). */
  best: bigint;
  devSoldAtOpen: boolean;
}

const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

/** What selling `tokens` against (vq, vt) pays after the 1.25% curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - ceilDiv(q * FEE_BPS, BPS);
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Mints with a sell in flight. */
  const selling = new Set<Pubkey>();

  const hasPendingBuy = (state: BotState, mint: Pubkey): boolean => {
    for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'buy') return true;
    return false;
  };
  const hasPendingSell = (state: BotState, mint: Pubkey): boolean => {
    for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') return true;
    return false;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      // Fold this slot's events into the per-coin tapes.
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          coins.set(e.mint, {
            mint: e.mint,
            creator: e.creator,
            createSlot: e.slot,
            devBuy: 0n,
            trades: 0,
            buyers: new Set(),
            bought: 0n,
            soldByOthers: 0n,
            devSold: false,
            lastTradeSlot: e.slot,
            done: false,
            complete: false,
          });
        } else if (e.event === 'TradeEvent') {
          const c = coins.get(e.mint);
          if (c === undefined) continue;
          const sol = BigInt(e.sol_amount);
          c.trades += 1;
          c.lastTradeSlot = e.slot;
          const isDev = e.user === c.creator;
          if (e.is_buy) {
            c.bought += sol;
            if (isDev && e.slot === c.createSlot) c.devBuy += sol;
            else if (!isDev) c.buyers.add(e.user);
          } else if (isDev) {
            c.devSold = true;
          } else {
            c.soldByOthers += sol;
          }
        } else {
          const c = coins.get(e.mint);
          if (c !== undefined) {
            c.complete = true;
            c.done = true;
          }
        }
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });

      // Fold the fills: open held records on filled buys, track tx fees paid,
      // and drop records the harness closed (complete / flatten / writeoff).
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        const h = held.get(f.mint);
        if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
          held.set(f.mint, {
            openedSlot: f.slot,
            txPaid: BigInt(f.tx_fee_lamports),
            best: 0n,
            devSoldAtOpen: coins.get(f.mint)?.devSold ?? false,
          });
        }
      }
      for (const mint of [...selling]) if (!hasPendingSell(state, mint)) selling.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPendingBuy(state, mint)) held.delete(mint);
      }

      // Exits first.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaid: tx, best: 0n, devSoldAtOpen: c?.devSold ?? false };
          held.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        if (basis <= 0n) continue;
        if (value > h.best) h.best = value;
        let exit = false;
        if (value * BPS >= basis * (BPS + BigInt(p.takeProfitBps))) exit = true;
        if (value * BPS <= basis * (BPS - BigInt(p.stopLossBps))) exit = true;
        if (h.best * BPS >= basis * (BPS + BigInt(p.trailArmBps)) && value * BPS <= h.best * (BPS - BigInt(p.trailBps))) exit = true;
        if (state.slot - h.openedSlot >= p.maxHoldSlots) exit = true;
        if (p.exitOnCreatorSell && c !== undefined && c.devSold && !h.devSoldAtOpen) exit = true;
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) c.done = true;
      }

      // Entries: one small buy per qualifying launch, whole (never split).
      // A coin is skipped only while it is held, has a buy in flight, or is
      // already positioned — so a rejected buy is retried on the next batch
      // inside its window instead of losing the coin for good.
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();
      for (const c of coins.values()) {
        if (orders.length >= cap) break;
        if (c.done || c.complete || state.positions.has(c.mint) || held.has(c.mint) || hasPendingBuy(state, c.mint)) continue;
        const age = state.slot - c.createSlot;
        if (age > p.maxAgeSlots) {
          c.done = true;
          continue;
        }
        if (open >= state.hello.caps.max_open_positions) continue;
        if (c.devSold) {
          c.done = true;
          continue;
        }
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        const rq = curve.real_quote_reserves;
        if (rq < BigInt(p.minRealSolLamports) || rq > BigInt(p.maxRealSolLamports)) continue;
        if (c.devBuy > BigInt(p.maxDevBuyLamports)) continue;
        if (c.trades < p.minTrades || c.buyers.size < p.minBuyers || c.buyers.size > p.maxBuyers) continue;
        if (c.bought > 0n && c.soldByOthers * BPS > c.bought * BigInt(p.maxSellRatioBps)) continue;
        const stake = BigInt(p.stakeLamports);
        const maxBuy = state.maxBuyLamports(c.mint);
        const amount = stake < maxBuy ? stake : maxBuy;
        if (amount < BigInt(p.minBuyLamports)) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
        free -= amount + tx;
        open += 1;
      }
      return orders;
    },
  };
}
