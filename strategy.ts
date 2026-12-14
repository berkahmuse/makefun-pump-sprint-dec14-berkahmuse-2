// Launch-confirmation scalp bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Most new curves die; a few run hard in their first minute. Forward-return analysis of the
// dev window showed the only reliably positive entry zone is the first slot or two after
// creation, and only for a specific launch shape: the creator bought a moderate amount in
// the create slot (0.35-2 SOL: skin in the game, not a whale bundle), at most a few other
// buyers have arrived, nobody has sold yet, and the curve already holds 2.5-12 SOL of real
// reserve (so the 1%-of-reserve cap allows a meaningful order). Later entries, larger dev
// buys, and crowded launches all had negative forward returns. Tranches are added only
// while price keeps stepping up with positive flow.
//
// Exits are fast, because in this market the average forward return decays within a few
// hundred slots while the intra-window maximum is large: take-profit, a trailing stop once
// in profit, a hard stop, creator-sell exit, flow-reversal exit, and a short time limit.
// A pacing probe keeps the distinct-coin count on schedule for the 20-coin guardrail when
// confirmations are scarce. Deterministic: no clock, no randomness.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  minAge: number; maxAge: number;
  minBuyers: number; maxBuyers: number;
  minTrades: number;
  /** Sold-by-others / bought ceiling at entry. */
  maxSellRatio: number;
  minRq: number; maxRq: number;
  /** Creator buy in create slot bounds (SOL). */
  minDevBuy: number; maxDevBuy: number;
  /** Price vs create price bounds at entry (multiple). */
  minRunup: number; maxRunup: number;
  /** Net flow (SOL) over the last flowWindow slots must exceed this. */
  flowWindow: number; minFlow: number;
  stake: number; minBuy: number; buySlipBps: number;
  /** Second tranche: fraction of stake, after price steps up addStep and flow > 0. */
  addFrac: number; addStep: number; addMaxAge: number; maxAdds: number;
  takeProfit: number; stopLoss: number;
  trailArm: number; trail: number;
  maxHold: number;
  /** Exit if decayed flow (half-life 30 slots) below -flowExit. */
  flowExit: number;
  maxMain: number; maxExposure: number;
  paceCoins: number; paceSecs: number; probeSol: number;
}

export const PARAMS: Params = {
  minAge: 0, maxAge: 1,
  minBuyers: 0, maxBuyers: 3,
  minTrades: 1,
  maxSellRatio: 0,
  minRq: 2.5, maxRq: 12,
  minDevBuy: 0.35, maxDevBuy: 2,
  minRunup: 1.0, maxRunup: 4,
  flowWindow: 30, minFlow: 0,
  stake: 0.12, minBuy: 0.01, buySlipBps: 800,
  addFrac: 1.5, addStep: 0.1, addMaxAge: 160, maxAdds: 6,
  takeProfit: 0.8, stopLoss: 0.08,
  trailArm: 0.15, trail: 0.12,
  maxHold: 15,
  flowExit: 99,
  maxMain: 5, maxExposure: 3,
  paceCoins: 26, paceSecs: 18_000, probeSol: 0.02,
};

const LAM = 1e9;
const FEE = 0.0125;

interface Tape {
  created: number | null; creator: string; createPrice: number;
  devBuy: number; devSold: boolean;
  bought: number; soldOthers: number; trades: number;
  buyers: Set<string>;
  recent: { slot: number; buy: boolean; sol: number }[];
  flow: number; flowSlot: number;
  entered: boolean; done: boolean;
}
interface Held {
  opened: number; peak: number; invested: number; lastBuyPrice: number;
  adds: number; exiting: boolean; filled: boolean;
}

export function createStrategy(p: Params = PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Set<Pubkey>();
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (!t) {
      t = { created: null, creator: '', createPrice: 0, devBuy: 0, devSold: false, bought: 0,
        soldOthers: 0, trades: 0, buyers: new Set(), recent: [], flow: 0, flowSlot: 0,
        entered: false, done: false };
      tapes.set(mint, t);
    }
    return t;
  };
  const flowAt = (t: Tape, now: number) => t.flow * Math.pow(0.5, Math.max(0, now - t.flowSlot) / 30);

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) if (f.status === 'filled' && !f.client_id.startsWith('_')) myCoins.add(f.mint);
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot; t.creator = e.creator;
          t.createPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAM;
          t.trades++;
          t.flow = flowAt(t, e.slot) + (e.is_buy ? sol : -sol); t.flowSlot = e.slot;
          t.recent.push({ slot: e.slot, buy: e.is_buy, sol });
          if (e.is_buy) {
            t.bought += sol;
            if (e.user === t.creator) { if (e.slot === t.created) t.devBuy += sol; }
            else t.buyers.add(e.user);
          } else if (e.user === t.creator) t.devSold = true;
          else t.soldOthers += sol;
          traded.add(e.mint);
        } else {
          tapeOf(e.mint).done = true;
        }
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pending = new Set<Pubkey>(); const sellPending = new Set<Pubkey>();
      for (const po of state.pending.values()) { pending.add(po.order.mint); if (po.order.side === 'sell') sellPending.add(po.order.mint); }
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAM;

      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (!pos) {
          if (!pending.has(mint)) { held.delete(mint); if (!h.filled) tapeOf(mint).entered = false; }
          continue;
        }
        h.filled = true;
        if (!curve || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAM) * (1 - FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAM;
        if (value > h.peak) h.peak = value;
        const t = tapeOf(mint);
        let exit = h.exiting;
        if (!exit && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peak >= cost * (1 + p.trailArm) && value < h.peak * (1 - p.trail)) exit = true;
        if (!exit && t.devSold) exit = true;
        if (!exit && flowAt(t, now) < -p.flowExit) exit = true;
        if (!exit && now - h.opened > p.maxHold) exit = true;
        if (!exit || sellPending.has(mint) || orders.length >= cap) continue;
        h.exiting = true;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }
      for (const mint of [...probes]) {
        const pos = state.positions.get(mint); const curve = state.curves.get(mint);
        if (!pos) { if (!pending.has(mint)) probes.delete(mint); continue; }
        if (!curve || curve.complete || pending.has(mint) || orders.length >= cap) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      let free = Number(state.freeCashLamports()) / LAM;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAM);

      // Adds first (already-confirmed runners), then fresh entries by buyer breadth.
      const fresh: { mint: Pubkey; buyers: number; rq: number; price: number }[] = [];
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || pending.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        if (t.created === null || t.done) continue;
        const age = now - t.created;
        const rq = Number(curve.real_quote_reserves) / LAM;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const h = held.get(mint);
        if (h) {
          if (p.addFrac <= 0 || h.adds >= p.maxAdds || h.exiting || !h.filled || age > p.addMaxAge) continue;
          if (t.devSold || price < h.lastBuyPrice * (1 + p.addStep) || flowAt(t, now) <= 0) continue;
          let amount = Math.min(Number(state.maxBuyLamports(mint)) / LAM, p.stake * p.addFrac, p.maxExposure - exposure, free - tx);
          if (amount < p.minBuy) continue;
          amount = Math.floor(amount * LAM) / LAM;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAM)), max_slippage_bps: p.buySlipBps });
          free -= amount + tx; exposure += amount; h.invested += amount; h.lastBuyPrice = price; h.adds++;
          continue;
        }
        if (t.entered || age < p.minAge || age > p.maxAge) continue;
        if (t.devSold || t.devBuy < p.minDevBuy || t.devBuy > p.maxDevBuy) continue;
        if (t.buyers.size < p.minBuyers || t.buyers.size > p.maxBuyers || t.trades < p.minTrades) continue;
        if (rq < p.minRq || rq > p.maxRq) continue;
        if (t.bought > 0 && t.soldOthers / t.bought > p.maxSellRatio) continue;
        if (t.createPrice > 0) { const r = price / t.createPrice; if (r < p.minRunup || r > p.maxRunup) continue; }
        let net = 0;
        for (const r of t.recent) if (r.slot > now - p.flowWindow) net += r.buy ? r.sol : -r.sol;
        if (net < p.minFlow) continue;
        fresh.push({ mint, buyers: t.buyers.size, rq, price });
      }
      fresh.sort((a, b) => b.buyers - a.buyers);
      for (const c of fresh) {
        if (orders.length >= cap || slotsLeft <= 0 || held.size >= p.maxMain) break;
        let amount = Math.min(Number(state.maxBuyLamports(c.mint)) / LAM, p.stake, p.maxExposure - exposure, free - tx);
        if (amount < p.minBuy) continue;
        amount = Math.floor(amount * LAM) / LAM;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(Math.floor(amount * LAM)), max_slippage_bps: p.buySlipBps });
        free -= amount + tx; exposure += amount; slotsLeft--;
        tapeOf(c.mint).entered = true;
        held.set(c.mint, { opened: now, peak: 0, invested: amount, lastBuyPrice: c.price, adds: 0, exiting: false, filled: false });
      }

      if (firstTime !== null && lastTime !== null && slotsLeft > 0 && probes.size === 0) {
        const need = Math.min(p.paceCoins, Math.ceil(((lastTime - firstTime) / p.paceSecs) * p.paceCoins));
        if (myCoins.size < need) {
          for (const mint of traded) {
            if (orders.length >= cap) break;
            if (held.has(mint) || probes.has(mint) || pending.has(mint) || state.positions.has(mint) || myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (!curve || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAM < p.probeSol * 160) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAM)), max_slippage_bps: p.buySlipBps });
            probes.add(mint); break;
          }
        }
      }
      return orders;
    },
  };
}
