// A patient paper trader for the pump.fun replay.
//
// The idea in one breath: most fresh curves are a bonfire, so this bot never
// snipes a launch. It waits until a crowd has already shown up, the creator
// has kept their hands off the sell button, real SOL reserves have built up,
// and fresh money is still arriving. Only then does it risk a small ticket.
// Exits are mechanical: a hard stop, banking half into strength, a trailing
// stop on the rest, and an immediate walk-away if the creator sells.
//
// Everything here is a pure function of the hello, batch and orders stream:
// no clock, no randomness, no network, no environment. The same replay in
// gives the same orders out, byte for byte.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

// --- entry gates -----------------------------------------------------------
const MIN_AGE_SLOTS = 40; // let the launch slot chaos settle first
const MAX_AGE_SLOTS = 1_200; // older than this, the move is usually over
const MIN_BUYERS = 50; // distinct non-creator buyers: a real crowd
const MIN_TRADES = 80;
const MAX_SELL_SHARE = 0.22; // sells as a share of buys, by count
const MIN_REAL_RESERVES = 10n * SOL; // real SOL in the curve, not virtual
const MIN_PRICE_RATIO = 1.2; // price vs creation price: proven demand
const MAX_PRICE_RATIO = 2.0; // but not already vertical
const FLOW_WINDOW = 120; // slots of recent flow to inspect
const MIN_FLOW_SOL = 2_000_000_000n; // 2 SOL of fresh buys inside that window
const MIN_FLOW_BUYERS = 15; // and it must come from many wallets
const MAX_CREATOR_BUY = 3n * SOL; // a creator who loaded up can dump

// --- sizing ----------------------------------------------------------------
const TICKET = 18_000_000n; // 0.018 SOL standard ticket
const TICKET_STRONG = 28_000_000n; // 0.028 SOL when every signal is loud
const TICKET_PACE = 12_000_000n; // minimum-bar pace ticket, just over 0.01
const MAX_OPEN = 5;
const SLIPPAGE_BPS = 1_200;

// --- exits -----------------------------------------------------------------
const STOP_RATIO = 0.78; // cut at 22% below cost, no arguing
const BANK_RATIO = 2.0; // sell half at double
const TRAIL_ARM = 1.6; // trailing stop wakes up at +60%
const TRAIL_KEEP = 0.65; // and exits if value falls to 65% of the peak
const STALE_SLOTS = 500; // no progress in this long means leave
const STALE_RATIO = 1.05;
const MAX_HOLD_SLOTS = 1_800;
const WHALE_SELL_SHARE = 0.15; // one sell eating 15% of reserves: leave

// --- capital guard ---------------------------------------------------------
const SOFT_FLOOR = 9_850_000_000n; // below this equity, tickets shrink
const HARD_FLOOR = 9_550_000_000n; // below this, stop opening new trades

interface Coin {
  mint: string;
  createdSlot: number;
  creator: string;
  startPrice: number; // virtual quote per virtual token at creation
  buyers: Set<string>;
  buyCount: number;
  sellCount: number;
  creatorBought: bigint;
  creatorSold: boolean;
  recent: { slot: number; user: string; lamports: bigint }[];
  lastPrice: number;
}

interface Held {
  entrySlot: number;
  peakRatio: number;
  banked: boolean;
  exitSent: boolean;
}

export class PatientBot {
  private coins = new Map<string, Coin>();
  private held = new Map<string, Held>();
  private tradedCoins = new Set<string>(); // filled buys, for the 20-coin bar
  private firstSlot = -1;
  private ordersSent = 0;

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (this.firstSlot < 0) this.firstSlot = batch.slot;
    this.learn(state, batch);
    const orders: OrderInput[] = [];
    this.planExits(state, batch, orders);
    this.planEntries(state, batch, orders);
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  }

  // Fold this batch's events and fills into the per-coin memory.
  private learn(state: BotState, batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.side === 'buy' && fill.status === 'filled') {
        this.tradedCoins.add(fill.mint);
        if (!this.held.has(fill.mint)) {
          this.held.set(fill.mint, {
            entrySlot: batch.slot,
            peakRatio: 1,
            banked: false,
            exitSent: false,
          });
        }
      }
      if (fill.side === 'sell') {
        // Filled, rejected or failed: the order is resolved either way, so
        // the exit logic may speak again on the next batch.
        const h = this.held.get(fill.mint);
        if (h) h.exitSent = false;
        if (fill.status === 'filled' && !state.positions.has(fill.mint)) {
          this.held.delete(fill.mint);
        }
      }
    }
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        this.coins.set(e.mint, {
          mint: e.mint,
          createdSlot: e.slot,
          creator: e.creator,
          startPrice: ratio(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          buyers: new Set(),
          buyCount: 0,
          sellCount: 0,
          creatorBought: 0n,
          creatorSold: false,
          recent: [],
          lastPrice: ratio(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        });
      } else if (e.event === 'TradeEvent') {
        let coin = this.coins.get(e.mint);
        if (!coin) {
          // First seen mid-life: no creation price, so it can never pass the
          // entry gates, but exits may still need its price.
          coin = {
            mint: e.mint,
            createdSlot: e.slot,
            creator: e.creator,
            startPrice: 0,
            buyers: new Set(),
            buyCount: 0,
            sellCount: 0,
            creatorBought: 0n,
            creatorSold: false,
            recent: [],
            lastPrice: 0,
          };
          this.coins.set(e.mint, coin);
        }
        const amount = BigInt(e.quote_amount);
        coin.lastPrice = ratio(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (e.is_buy) {
          coin.buyCount += 1;
          if (e.user === coin.creator) coin.creatorBought += amount;
          else {
            coin.buyers.add(e.user);
            coin.recent.push({ slot: e.slot, user: e.user, lamports: amount });
          }
        } else {
          coin.sellCount += 1;
          if (e.user === coin.creator) coin.creatorSold = true;
        }
        // Keep only the flow window; older buys stop mattering.
        const cutoff = e.slot - FLOW_WINDOW;
        while (coin.recent.length > 0 && coin.recent[0].slot < cutoff) coin.recent.shift();
      }
    }
    // Forget stale coins we neither hold nor could still enter.
    if (batch.slot % 500 === 0) {
      for (const [mint, coin] of this.coins) {
        const old = batch.slot - coin.createdSlot > MAX_AGE_SLOTS + MAX_HOLD_SLOTS;
        if (old && !state.positions.has(mint)) this.coins.delete(mint);
      }
    }
  }

  // Mark-to-market value of a holding at the curve's latest reserves,
  // before fees. Only used for ratios, so approximation is fine.
  private valueRatio(state: BotState, mint: string): number {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (!pos || !curve || pos.cost_lamports === 0n) return 1;
    const price = ratio(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    const value = Number(pos.token_amount) * price;
    return value / Number(pos.cost_lamports);
  }

  private planExits(state: BotState, batch: Batch, orders: OrderInput[]): void {
    for (const [mint, pos] of state.positions) {
      const held = this.held.get(mint) ?? {
        entrySlot: batch.slot,
        peakRatio: 1,
        banked: false,
        exitSent: false,
      };
      this.held.set(mint, held);
      if (held.exitSent) continue;
      const coin = this.coins.get(mint);
      const curve = state.curves.get(mint);
      if (curve?.complete) continue; // the harness closes it for us
      const now = this.valueRatio(state, mint);
      if (now > held.peakRatio) held.peakRatio = now;
      const age = batch.slot - held.entrySlot;

      const creatorDumped = coin?.creatorSold === true;
      const whaleHit = this.whaleSold(state, batch, mint);
      const stopped = now <= STOP_RATIO;
      const trailed = held.peakRatio >= TRAIL_ARM && now <= held.peakRatio * TRAIL_KEEP;
      const stale = age >= STALE_SLOTS && now < STALE_RATIO;
      const tooOld = age >= MAX_HOLD_SLOTS;

      if (creatorDumped || whaleHit || stopped || trailed || stale || tooOld) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: SLIPPAGE_BPS,
        });
        held.exitSent = true;
        continue;
      }
      if (!held.banked && now >= BANK_RATIO) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount / 2n,
          max_slippage_bps: SLIPPAGE_BPS,
        });
        held.banked = true;
        held.exitSent = true;
      }
    }
  }

  private whaleSold(state: BotState, batch: Batch, mint: string): boolean {
    const curve = state.curves.get(mint);
    if (!curve || curve.real_quote_reserves === 0n) return false;
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent' || e.mint !== mint || e.is_buy) continue;
      const sold = BigInt(e.quote_amount);
      if (sold * 100n >= curve.real_quote_reserves * BigInt(WHALE_SELL_SHARE * 100)) return true;
    }
    return false;
  }

  private equity(state: BotState): bigint {
    let total = state.cash;
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve) {
        total += pos.cost_lamports;
        continue;
      }
      const price = ratio(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      total += BigInt(Math.floor(Number(pos.token_amount) * price));
    }
    return total;
  }

  // Are we on pace for the 20-coin minimum bar? The window is about
  // 54,000 slots; if distinct traded coins lag the clock, relax.
  private pacePressure(batch: Batch): number {
    const elapsed = Math.max(0, batch.slot - this.firstSlot);
    const expected = (elapsed / 20_000) * 44; // aim a little past 20
    const behind = expected - this.tradedCoins.size;
    if (behind <= 2) return 0;
    if (behind <= 6) return 1;
    return 2;
  }

  private planEntries(state: BotState, batch: Batch, orders: OrderInput[]): void {
    const equity = this.equity(state);
    if (equity < HARD_FLOOR) return;
    const pressure = this.pacePressure(batch);
    let open = state.committedPositionCount();
    if (open >= Math.min(MAX_OPEN, state.hello.caps.max_open_positions)) return;

    const candidates: { coin: Coin; score: number; strong: boolean }[] = [];
    for (const coin of this.coins.values()) {
      const verdict = this.judge(state, batch, coin, pressure);
      if (verdict) candidates.push({ coin, score: verdict.score, strong: verdict.strong });
    }
    candidates.sort((a, b) => b.score - a.score || (a.coin.mint < b.coin.mint ? -1 : 1));

    for (const { coin, strong } of candidates) {
      if (open >= Math.min(MAX_OPEN, state.hello.caps.max_open_positions)) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      let ticket = strong ? TICKET_STRONG : TICKET;
      if (pressure === 2 && !strong) ticket = TICKET_PACE;
      if (equity < SOFT_FLOOR) ticket = ticket / 2n;
      const cap = state.maxBuyLamports(coin.mint);
      if (cap < TICKET_PACE) continue;
      if (ticket > cap) ticket = cap;
      if (ticket < TICKET_PACE) continue;
      if (state.freeCashLamports() < ticket + state.txFeeLamports() * 4n) break;
      orders.push({
        side: 'buy',
        mint: coin.mint,
        quote_lamports: ticket,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      this.ordersSent += 1;
      open += 1;
    }
  }

  // The entry checklist. Returns a ranking score, or null for "not this one".
  private judge(
    state: BotState,
    batch: Batch,
    coin: Coin,
    pressure: number,
  ): { score: number; strong: boolean } | null {
    if (state.positions.has(coin.mint)) return null;
    for (const p of state.pending.values()) if (p.order.mint === coin.mint) return null;
    const curve = state.curves.get(coin.mint);
    if (!curve || curve.complete || coin.startPrice <= 0) return null;
    const age = batch.slot - coin.createdSlot;
    if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) return null;
    if (coin.creatorSold || coin.creatorBought > MAX_CREATOR_BUY) return null;

    const relax = pressure === 2 ? 0.5 : pressure === 1 ? 0.7 : 1;
    if (coin.buyers.size < MIN_BUYERS * relax) return null;
    if (coin.buyCount + coin.sellCount < MIN_TRADES * relax) return null;
    if (coin.buyCount === 0) return null;
    if (coin.sellCount / coin.buyCount > MAX_SELL_SHARE + (pressure === 2 ? 0.1 : 0)) return null;
    if (curve.real_quote_reserves < (MIN_REAL_RESERVES * BigInt(Math.round(relax * 100))) / 100n) {
      return null;
    }
    const priceRatio = coin.lastPrice / coin.startPrice;
    const lowBand = pressure === 2 ? 1.05 : MIN_PRICE_RATIO;
    const highBand = pressure === 2 ? 3.0 : MAX_PRICE_RATIO;
    if (priceRatio < lowBand || priceRatio > highBand) return null;

    let flow = 0n;
    const flowBuyers = new Set<string>();
    for (const r of coin.recent) {
      if (batch.slot - r.slot <= FLOW_WINDOW) {
        flow += r.lamports;
        flowBuyers.add(r.user);
      }
    }
    if (flow < (MIN_FLOW_SOL * BigInt(Math.round(relax * 100))) / 100n) return null;
    if (flowBuyers.size < MIN_FLOW_BUYERS * relax) return null;

    const strong =
      coin.buyers.size >= 90 &&
      curve.real_quote_reserves >= 18n * SOL &&
      flow >= 4n * SOL &&
      coin.sellCount / coin.buyCount <= 0.15;
    const score =
      coin.buyers.size +
      Number(curve.real_quote_reserves / SOL) * 2 +
      Number(flow / SOL) * 10 +
      flowBuyers.size;
    return { score, strong };
  }
}

function ratio(numerator: bigint, denominator: bigint): number {
  if (denominator === 0n) return 0;
  return Number(numerator) / Number(denominator);
}
