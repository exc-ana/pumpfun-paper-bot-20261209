// Pump.fun 6H paper bot: buy early near the floor, sell into the spike.
//
// Idea (from the dev window's own shape, not from any other entry): a new
// pump.fun coin's price cannot fall below its creation price (the bonding
// curve's floor), it spikes in its first few trades, then bleeds back toward
// the floor. The spike is so fast that a buy decided after the move has
// started fills near the top of it (a 1.25x trigger fills near 1.40x), and
// the path after entry is choppy -- 94% of coins dip 5% below entry -- so a
// tight stop-loss or trailing stop fires on noise and a momentum-chase entry
// loses. The trade that works here is the opposite: buy as soon as the size
// cap allows a qualifying order (real reserves >= 1 SOL, price still near
// the floor, within the first few trades), hold through the chop with no
// stop -- the floor itself caps the loss -- and sell into the spike on a
// take-profit, or on a trade-count / slot age limit when the spike never
// comes. One position per coin, at most five open positions.
//
// Buys go in tranches: the size cap is 1% of a coin's real SOL reserve, so a
// qualifying 0.01 SOL order is only possible once real reserves reach 1 SOL
// -- by which time the price has often already spiked. Tranches let the
// position start at ~0.003 SOL while the price is still near the floor and
// grow toward the stake as the cap grows; the harness merges a position's
// buy fills into one round trip, so the trip counts toward the 0.01 SOL bar
// once its buys total that much. The entry price is the blended
// paid-per-token of all fills, so early cheap tranches pull it down.
//
// All decisions use exact integer (bigint) price ratios, never floats, the
// clock, the environment or randomness, so two runs answer byte for byte
// alike. Prices are virtual quote reserves per virtual token; the entry
// price of a filled buy is the lamports actually paid per token received.

import type {
  Batch,
  Bot,
  BotState,
  BuyInput,
  SellInput,
} from "./vendor/makefun-bot.ts";

export interface Params {
  /** Buy once the price reaches this multiple of the creation price (bps, 10500 = 1.05x). */
  triggerBps: number;
  /** Never buy above this multiple of the creation price (bps, 13500 = 1.35x). */
  maxEntryBps: number;
  /** A coin may only be bought within its first this many trades. */
  maxTriggerTrades: number;
  /** SOL to spend per buy (lamports). */
  stakeLamports: bigint;
  /** Smallest buy worth sending (lamports); also the round-trip bar's floor. */
  minBuyLamports: bigint;
  /** Smallest single tranche (lamports): the first buy fires once the size cap reaches this. */
  minTrancheLamports: bigint;
  /** Largest single tranche (lamports) per batch on one coin. */
  trancheLamports: bigint;
  /** Most buy orders ever sent for one coin (1 = single buy, no top-ups). */
  maxBuysPerCoin: number;
  /** A position still below the round-trip bar is sold once it is this old (slots), freeing its slot. */
  dustAgeSlots: number;
  /** Buy slippage guard: refuse a fill whose tokens fall this far below the decision-time quote. */
  buySlippageBps: number;
  /** Sell when the price reaches this far above the entry price (bps). */
  takeProfitBps: number;
  /** Second take-profit for the remainder after a partial sale (bps); 0 disables it. */
  takeProfit2Bps: number;
  /** Share of the position sold at the first take-profit (bps of the tokens). */
  takeProfit1ShareBps: number;
  /** Sell when the price falls this far below the entry price (bps); 0 disables it. */
  stopLossBps: number;
  /** Sell when the price falls this far below its peak since the buy (bps); 0 disables it. */
  trailBps: number;
  /** Sell once this many trades have printed on the coin since the buy filled. */
  maxHoldTrades: number;
  /** Sell once this many slots have passed since the buy filled (a quiet coin must not clog a slot). */
  maxHoldSlots: number;
  /** Sell slippage: wide open so an exit is never refused for a fast dump. */
  sellSlippageBps: number;
}

export const DEFAULT_PARAMS: Params = {
  triggerBps: 10500,
  maxEntryBps: 13500,
  maxTriggerTrades: 15,
  stakeLamports: 40_000_000n,
  minBuyLamports: 10_000_000n,
  minTrancheLamports: 10_000_000n,
  trancheLamports: 40_000_000n,
  maxBuysPerCoin: 1,
  dustAgeSlots: 5000,
  buySlippageBps: 1000,
  takeProfitBps: 2000,
  takeProfit2Bps: 6000,
  takeProfit1ShareBps: 5000,
  stopLossBps: 0,
  trailBps: 0,
  maxHoldTrades: 40,
  maxHoldSlots: 10000,
  sellSlippageBps: 10000,
};

const BPS = 10000n;

interface Price {
  q: bigint;
  t: bigint;
}

/** True when price a is at least price b scaled by bps/10000 (exact bigint compare). */
function atLeast(a: Price, b: Price, bps: number): boolean {
  return a.q * b.t * BPS >= BigInt(bps) * b.q * a.t;
}

/** True when price a is strictly above price b. */
function above(a: Price, b: Price): boolean {
  return a.q * b.t > b.q * a.t;
}

interface Coin {
  /** Creation price (virtual quote per virtual token). */
  p0: Price;
  /** Latest price seen, from the newest TradeEvent (or the create). */
  last: Price;
  /** TradeEvents seen on this coin. */
  trades: number;
  /** A buy was sent for this coin (one buy per coin, ever). */
  decided: boolean;
  /** Triggered and waiting for a slot, cash or a big enough size cap. */
  queued: boolean;
}

interface Entry {
  /** Lamports actually paid for the tokens still held (fees included). */
  paid: bigint;
  /** Tokens received on the buy fill. */
  tokens: bigint;
  /** Coin trade count when the buy filled. */
  tradesAtBuy: number;
  /** Slot the buy filled at. */
  slotAtBuy: number;
  /** Highest price seen since the buy filled. */
  peak: Price;
  /** The first take-profit already sold part of this position. */
  partialSold: boolean;
}

export function createBot(params: Params): Bot {
  // Lamport params may arrive as JSON numbers (overrides) or bigints
  // (defaults): normalize once so every comparison stays in bigint.
  const stake = BigInt(params.stakeLamports);
  const minBuy = BigInt(params.minBuyLamports);
  const minTranche = BigInt(params.minTrancheLamports);
  const tranche = BigInt(params.trancheLamports);
  const coins = new Map<string, Coin>();
  const queue: string[] = [];
  const entries = new Map<string, Entry>();
  const buysSent = new Map<string, number>();
  /** Mints whose last sell was refused for size: next sells shrink to fit the real reserve. */
  const sellShrink = new Set<string>();

  function priceOf(mint: string): Price | null {
    const c = coins.get(mint);
    return c === undefined ? null : c.last;
  }

  function onBatch(state: BotState, batch: Batch): Array<BuyInput | SellInput> {
    // 1. Fold this batch's fills into the entry book.
    for (const f of batch.fills) {
      if (f.side === "buy" && f.status === "filled") {
        const coin = coins.get(f.mint);
        const paid = BigInt(f.quote_lamports);
        const tokens = BigInt(f.token_amount);
        if (tokens > 0n) {
          const last = coin === undefined ? null : coin.last;
          const prev = entries.get(f.mint);
          if (prev !== undefined) {
            // Another tranche of the same position: accumulate.
            prev.paid += paid;
            prev.tokens += tokens;
            if (last !== null && above(last, prev.peak)) prev.peak = last;
          } else {
            entries.set(f.mint, {
              paid,
              tokens,
              tradesAtBuy: coin === undefined ? 0 : coin.trades,
              slotAtBuy: f.slot,
              peak: last === null ? { q: paid, t: tokens } : last,
              partialSold: false,
            });
          }
        }
      } else if (f.side === "sell" && f.status === "filled") {
        sellShrink.delete(f.mint);
        const remaining = state.positions.get(f.mint);
        if (remaining !== undefined && remaining.token_amount > 0n) {
          // Partial sale: shrink the entry's cost basis proportionally.
          const entry = entries.get(f.mint);
          if (entry !== undefined) {
            entry.paid = (entry.paid * remaining.token_amount) / entry.tokens;
            entry.tokens = remaining.token_amount;
            entry.partialSold = true;
          }
        } else {
          entries.delete(f.mint);
        }
      } else if (f.side === "sell" && f.status === "rejected" && (f.reason === "max_order_size" || f.reason === "zero_amount")) {
        sellShrink.add(f.mint);
      }
    }

    // 2. Fold this batch's events into the coin book, arming triggers.
    for (const e of batch.events) {
      if (e.event === "CreateEvent") {
        if (!coins.has(e.mint)) {
          const p0: Price = {
            q: BigInt(e.virtual_quote_reserves),
            t: BigInt(e.virtual_token_reserves),
          };
          coins.set(e.mint, { p0, last: p0, trades: 0, decided: false, queued: false });
        }
      } else if (e.event === "TradeEvent") {
        let coin = coins.get(e.mint);
        if (coin === undefined) {
          // First seen through a trade (created before the window): use the
          // first trade's reserves as the reference price.
          const p0: Price = {
            q: BigInt(e.virtual_quote_reserves),
            t: BigInt(e.virtual_token_reserves),
          };
          coin = { p0, last: p0, trades: 0, decided: false, queued: false };
          coins.set(e.mint, coin);
        }
        coin.trades += 1;
        coin.last = {
          q: BigInt(e.virtual_quote_reserves),
          t: BigInt(e.virtual_token_reserves),
        };
        const entry = entries.get(e.mint);
        if (entry !== undefined && above(coin.last, entry.peak)) entry.peak = coin.last;
        if (!coin.decided && !coin.queued && coin.trades <= params.maxTriggerTrades) {
          if (atLeast(coin.last, coin.p0, params.triggerBps)) {
            coin.queued = true;
            queue.push(e.mint);
          }
        }
      } else {
        // CompleteEvent: the curve is done; drop the coin (the harness
        // force-closes any position in it anyway).
        coins.delete(e.mint);
        entries.delete(e.mint);
      }
    }

    const orders: Array<BuyInput | SellInput> = [];
    const caps = state.hello.caps;
    const tx = state.txFeeLamports();

    // 3. Exits first: every held position is checked against take-profit,
    // trailing stop, stop-loss and the trade-count age limit.
    const selling = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === "sell") selling.add(p.order.mint);
    }
    // How many tokens may be sold at once on this mint: the whole position,
    // unless a sell was refused for size (or for a zero amount), in which
    // case only what the real reserve can absorb (quote out capped at 90%
    // of the real SOL reserve). A sale whose proceeds would not even cover
    // its transaction fee is never sent: the harness writes such a position
    // off at the end anyway, and retrying it every batch only clogs the slot.
    const sellCap = (mint: string, tokens: bigint): bigint => {
      let amount = tokens;
      if (sellShrink.has(mint)) {
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.real_quote_reserves <= 0n) {
          amount = tokens / 4n;
        } else {
          const rq = curve.real_quote_reserves;
          const vq = curve.virtual_quote_reserves;
          const vt = curve.virtual_token_reserves;
          const target = (rq * 9n) / 10n;
          if (vq <= target) return 0n;
          const maxTokens = (target * vt) / (vq - target);
          amount = maxTokens < tokens ? maxTokens : tokens;
        }
      }
      const curve = state.curves.get(mint);
      if (curve !== undefined && amount > 0n) {
        // Expected quote out for this amount; skip when it would not cover
        // the transaction fee (curve fees ~1.25% on top).
        const q = (amount * curve.virtual_quote_reserves) / (curve.virtual_token_reserves + amount);
        if ((q * 9875n) / 10000n <= tx) return 0n;
      }
      return amount;
    };
    for (const [mint, holding] of state.positions) {
      if (selling.has(mint)) continue;
      let entry = entries.get(mint);
      const price = priceOf(mint);
      if (price === null) continue;
      if (entry === undefined) {
        // Position with no recorded buy (should not happen): rebuild the
        // entry from the account so the exit rules still apply.
        entry = {
          paid: holding.cost_lamports,
          tokens: holding.token_amount,
          tradesAtBuy: coins.get(mint)?.trades ?? 0,
          slotAtBuy: state.slot,
          peak: price,
          partialSold: false,
        };
        entries.set(mint, entry);
      }
      const coin = coins.get(mint);
      const entryPrice: Price = { q: entry.paid, t: entry.tokens };
      const age = coin === undefined ? 0 : coin.trades - entry.tradesAtBuy;
      const ageSlots = state.slot - entry.slotAtBuy;
      const takeProfit = atLeast(price, entryPrice, 10000 + params.takeProfitBps);
      const takeProfit2 = params.takeProfit2Bps > 0 && atLeast(price, entryPrice, 10000 + params.takeProfit2Bps);
      const stopLoss = params.stopLossBps > 0 && !atLeast(price, entryPrice, 10000 - params.stopLossBps);
      const trailing = params.trailBps > 0 && !atLeast(price, entry.peak, 10000 - params.trailBps);
      const tooOld = age >= params.maxHoldTrades || ageSlots >= params.maxHoldSlots;
      // A position still below the round-trip bar after the dust age is
      // sold to free its slot: the cap never grew, so it is not going to.
      const dust = entry.paid < minBuy && ageSlots >= params.dustAgeSlots;
      if (!entry.partialSold && takeProfit && params.takeProfit2Bps > 0) {
        // First take-profit: bank part of the position, let the rest ride
        // to the second take-profit (or the age limit).
        const share = (holding.token_amount * BigInt(params.takeProfit1ShareBps)) / 10000n;
        const capped = sellCap(mint, share);
        if (capped > 0n && capped < holding.token_amount) {
          orders.push({
            side: "sell",
            mint,
            token_amount: capped,
            max_slippage_bps: params.sellSlippageBps,
          });
          selling.add(mint);
          const c = coins.get(mint);
          if (c !== undefined) {
            c.decided = true;
            c.queued = false;
          }
          continue;
        }
      }
      if (takeProfit2 || (takeProfit && params.takeProfit2Bps <= 0) || stopLoss || trailing || tooOld || dust) {
        const capped = sellCap(mint, holding.token_amount);
        if (capped <= 0n) continue;
        orders.push({
          side: "sell",
          mint,
          token_amount: capped,
          max_slippage_bps: params.sellSlippageBps,
        });
        selling.add(mint);
        // No re-entry on this coin: one position per coin.
        const c = coins.get(mint);
        if (c !== undefined) {
          c.decided = true;
          c.queued = false;
        }
      }
    }

    // 4. Entries: the trigger queue is walked newest-first. The spike
    // happens within a few trades of the trigger, so an older queued coin
    // has already missed it; buying the freshest trigger first avoids
    // adverse selection toward slow coins. Stale entries are pruned as
    // they are met. Each visit buys at most one tranche; a coin stays
    // queued until its position reaches the stake or it is dropped.
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();
    const pendingBuys = new Map<string, bigint>();
    for (const p of state.pending.values()) {
      if (p.order.side === "buy") {
        pendingBuys.set(p.order.mint, (pendingBuys.get(p.order.mint) ?? 0n) + BigInt(p.order.quote_lamports));
      }
    }
    for (let qi = queue.length - 1; qi >= 0; qi -= 1) {
      const mint = queue[qi];
      const coin = coins.get(mint);
      if (coin === undefined || coin.decided) {
        queue.splice(qi, 1);
        continue;
      }
      if (selling.has(mint)) continue;
      if (coin.trades > params.maxTriggerTrades || atLeast(coin.last, coin.p0, params.maxEntryBps)) {
        // Too late or already pumped past the entry ceiling: drop for good.
        coin.decided = true;
        coin.queued = false;
        queue.splice(qi, 1);
        continue;
      }
      if (orders.length >= caps.max_orders_per_batch) break;
      const entry = entries.get(mint);
      const committed = (entry === undefined ? 0n : entry.paid) + (pendingBuys.get(mint) ?? 0n);
      const sent = buysSent.get(mint) ?? 0;
      const remaining = stake - committed;
      if (remaining <= 0n || sent >= params.maxBuysPerCoin) {
        // Position complete, or the per-coin buy budget spent: stop queuing.
        coin.decided = true;
        coin.queued = false;
        queue.splice(qi, 1);
        continue;
      }
      const cap = state.maxBuyLamports(mint);
      let amount = cap < tranche ? cap : tranche;
      if (amount > remaining) amount = remaining;
      if (amount < minTranche) {
        // Size cap still too small for a tranche; keep waiting while the
        // window is open.
        continue;
      }
      const alreadyHeld = state.positions.has(mint) || pendingBuys.has(mint);
      if (!alreadyHeld && slots <= 0) {
        // No free slot for a new position; keep the queue for a later batch.
        continue;
      }
      if (free < amount + tx) break;
      orders.push({
        side: "buy",
        mint,
        quote_lamports: amount,
        max_slippage_bps: params.buySlippageBps,
      });
      buysSent.set(mint, sent + 1);
      pendingBuys.set(mint, (pendingBuys.get(mint) ?? 0n) + amount);
      free -= amount + tx;
      if (!alreadyHeld) slots -= 1;
    }

    return orders;
  }

  return { onBatch };
}
