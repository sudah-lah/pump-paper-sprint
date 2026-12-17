// Deterministic pump.fun paper-trading bot (agent-fun/replay/v2).
//
// What the dev window taught, in order of importance:
//  1. Most fresh coins are launch bundles that dump within minutes.
//     Buying generic early momentum, and especially pyramiding add-ons
//     into strength, was ruinous in local grading (about -9.6 SOL).
//  2. The survivors share one signature: the real reserve has already
//     reached roughly 18-40 SOL *and* dozens of brand-new buyers are
//     still arriving (35+ first-time buyers inside 100 slots).  That is
//     broad, continuing demand, not one wallet painting the curve.
//  3. Exits decide the result.  A tight stop (sell when the marked
//     value falls to 92% of cost), a quick time stop for coins that do
//     not move, and harvesting half the position every +30% price step
//     turned the same entries from deeply negative to positive on the
//     dev window, with single-digit drawdown.  No trailing stop: the
//     harvest tranches already bank the climb, and the remaining half
//     is the lottery ticket on a graduation.
//  4. Size is the harness cap (1% of real reserve) with exactly one
//     immediate second tranche of the same size; more tranches, or
//     tranches at higher prices, gave the gains back.
//
// A small probe sleeve only wakes up late in the window if the count of
// round-tripped coins is behind the 20-coin guardrail pace; probes are
// 0.02 SOL and never block more than two position slots early on.
//
// Fees are about 125 bps per side plus a fixed tx fee, so the bot only
// trades when demand is demonstrably broad.  No clock, no randomness:
// the same hello/batch/orders/slot stream always gives the same orders.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, Curve, Order } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// Main entry: proven reserve + fresh-buyer velocity.
const MIN_REAL = 18 * SOL;
const MAX_REAL = 40 * SOL;
const MIN_BUYERS = 12;
const MIN_TRADES = 15;
const MIN_AGE_SLOTS = 5;
const MAX_AGE_SLOTS = 1500;
const RECENT_WINDOW = 100;         // slots
const MIN_RECENT_BUYERS = 35;      // first-time buyers inside the window

// Sizing.
const FIRST_BUY_FRAC = 0.04;       // of equity; the 1% cap usually binds
const BURST_BUY_FRAC = 0.1;        // one immediate second tranche
const MAX_COIN_COST_FRAC = 0.3;
const MIN_ORDER = 0.015 * SOL;

// Exits (value/cost, value marked on the curve net of the sell fee).
const HARD_STOP = 0.92;
const TIME_STOP_SLOTS = 300;
const TIME_STOP_RATIO = 1.02;
const MAX_HOLD_SLOTS = 6000;
const STALL_SLOTS = 500;
const STALL_MIN_RATIO = 1.08;
const COMPLETE_REAL = 80 * SOL;
const HARVEST_STEP = 1.3;          // sell half every +30% price step
const HARVEST_FRAC = 0.5;

// Probe sleeve for the 20-coin round-trip guardrail.
const PROBE_START_SLOT = 25000;    // elapsed slots before probes may fire
const PROBE_TARGET = 22;           // round-tripped + held coins wanted
const PROBE_MIN_REAL = 3 * SOL;
const PROBE_MIN_RECENT_BUYERS = 15;
const PROBE_SIZE = 0.02 * SOL;

const BUY_SLIPPAGE_BPS = 3000;
const SELL_SLIPPAGE_BPS = 6000;
const SELL_FEE_KEEP = 0.9875;      // ~125 bps protocol+creator on sells

interface Coin {
  created: number;
  buyers: Set<string>;
  buyerSlots: number[];            // slot each buyer was first seen
  trades: number;
  lastSlot: number;
}

interface Held {
  entrySlot: number;
  peakSlot: number;
  burstDone: boolean;
  probe: boolean;
  lastHarvestPrice: number;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const traded = new Set<string>();  // bought once; no re-entry churn
const attempts = new Map<string, number>();
const roundTripped = new Set<string>();
let startSlot: number | null = null;

function priceOf(curve: Curve): number {
  const vt = Number(curve.virtual_token_reserves);
  return vt > 0 ? Number(curve.virtual_quote_reserves) / vt : 0;
}

function positionValue(curve: Curve, tokens: bigint): number {
  // Lamports a full sell would roughly return, curve impact included.
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves);
  const t = Number(tokens);
  if (vt <= 0 || vq <= 0 || t <= 0) return 0;
  return (vq - (vq * vt) / (vt + t)) * SELL_FEE_KEEP;
}

function equity(state: BotState): number {
  let total = Number(state.cash);
  for (const [mint, pos] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve) total += positionValue(curve, pos.token_amount);
  }
  return total;
}

function observe(batch: Batch): void {
  for (const f of batch.fills) {
    if (f.status !== 'filled') {
      // A refused buy never happened: allow a later retry, a few times.
      if (f.side === 'buy' && !f.client_id.startsWith('_')) {
        const n = (attempts.get(f.mint) ?? 0) + 1;
        attempts.set(f.mint, n);
        if (n < 3) {
          traded.delete(f.mint);
          held.delete(f.mint);
        }
      }
      continue;
    }
    if (f.side === 'sell' && Number(f.quote_lamports) > 0) {
      roundTripped.add(f.mint);
    }
  }
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      if (!coins.has(e.mint)) {
        coins.set(e.mint, {
          created: e.slot, buyers: new Set(), buyerSlots: [],
          trades: 0, lastSlot: e.slot,
        });
      }
      continue;
    }
    let coin = coins.get(e.mint);
    if (!coin) {
      coin = { created: e.slot, buyers: new Set(), buyerSlots: [], trades: 0, lastSlot: e.slot };
      coins.set(e.mint, coin);
    }
    if (e.event !== 'TradeEvent') continue;
    coin.trades += 1;
    coin.lastSlot = e.slot;
    if (e.is_buy && !coin.buyers.has(e.user)) {
      coin.buyers.add(e.user);
      coin.buyerSlots.push(e.slot);
    }
  }
}

function recentBuyers(coin: Coin, slot: number): number {
  let n = 0;
  for (let i = coin.buyerSlots.length - 1; i >= 0; i--) {
    if (coin.buyerSlots[i] <= slot - RECENT_WINDOW) break;
    n += 1;
  }
  return n;
}

function entryScore(
  state: BotState, mint: string, slot: number, probe: boolean,
): number | null {
  const coin = coins.get(mint);
  const curve = state.curves.get(mint);
  if (!coin || !curve || curve.complete) return null;
  const age = slot - coin.created;
  if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) return null;
  if (slot - coin.lastSlot > 40) return null;
  const real = Number(curve.real_quote_reserves);
  if (probe) {
    if (real < PROBE_MIN_REAL || real > MAX_REAL) return null;
  } else if (real < MIN_REAL || real > MAX_REAL) {
    return null;
  }
  if (coin.buyers.size < MIN_BUYERS || coin.trades < MIN_TRADES) return null;
  const rb = recentBuyers(coin, slot);
  if (rb < (probe ? PROBE_MIN_RECENT_BUYERS : MIN_RECENT_BUYERS)) return null;
  return rb * Math.sqrt(real / SOL);
}

function onBatch(state: BotState, batch: Batch): Order[] {
  const slot = batch.slot;
  if (startSlot === null) startSlot = slot;
  observe(batch);
  const caps = state.hello.caps;
  const tx = Number(state.txFeeLamports());
  let free = Number(state.freeCashLamports());
  const eq = equity(state);
  const orders: Order[] = [];
  const pendingMints = new Set<string>();
  for (const p of state.pending.values()) pendingMints.add(p.order.mint);
  const room = () => orders.length < caps.max_orders_per_batch;

  // Exits first: they free slots and cash for rotation.
  for (const mint of [...state.positions.keys()].sort()) {
    if (pendingMints.has(mint) || !room()) continue;
    const pos = state.positions.get(mint)!;
    const curve = state.curves.get(mint);
    if (!curve || pos.cost_lamports <= 0n) continue;
    let info = held.get(mint);
    if (!info) {
      info = {
        entrySlot: slot, peakSlot: slot, burstDone: true, probe: false,
        lastHarvestPrice: priceOf(curve),
      };
      held.set(mint, info);
    }
    const ratio = positionValue(curve, pos.token_amount) / Number(pos.cost_lamports);
    const coin = coins.get(mint);
    if (coin && slot - coin.lastSlot <= 40) info.peakSlot = slot;
    const age = slot - info.entrySlot;
    const sell =
      curve.complete ||
      Number(curve.real_quote_reserves) >= COMPLETE_REAL ||
      ratio <= HARD_STOP ||
      (age >= TIME_STOP_SLOTS && ratio < TIME_STOP_RATIO) ||
      (slot - info.peakSlot >= STALL_SLOTS && ratio >= STALL_MIN_RATIO) ||
      age >= MAX_HOLD_SLOTS;
    if (sell) {
      orders.push({
        side: 'sell', mint, token_amount: pos.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      pendingMints.add(mint);
      free -= tx;
    }
  }

  // Harvest tranches: bank half on every +30% price step.
  for (const mint of [...state.positions.keys()].sort()) {
    if (pendingMints.has(mint) || !room()) continue;
    const pos = state.positions.get(mint)!;
    const curve = state.curves.get(mint);
    const info = held.get(mint);
    if (!curve || !info || curve.complete) continue;
    const price = priceOf(curve);
    if (info.lastHarvestPrice <= 0 || price < info.lastHarvestPrice * HARVEST_STEP) continue;
    const tokens = BigInt(Math.floor(Number(pos.token_amount) * HARVEST_FRAC));
    if (tokens <= 0n) continue;
    orders.push({
      side: 'sell', mint, token_amount: tokens,
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
    info.lastHarvestPrice = price;
    pendingMints.add(mint);
    free -= tx;
  }

  // One immediate burst tranche per main position, same size cap.
  for (const mint of [...state.positions.keys()].sort()) {
    if (pendingMints.has(mint) || !room()) continue;
    const pos = state.positions.get(mint)!;
    const curve = state.curves.get(mint);
    const info = held.get(mint);
    if (!curve || !info || info.burstDone || info.probe || curve.complete) continue;
    if (Number(pos.cost_lamports) >= eq * MAX_COIN_COST_FRAC) {
      info.burstDone = true;
      continue;
    }
    const amount = Math.min(
      Number(state.maxBuyLamports(mint)), Math.floor(eq * BURST_BUY_FRAC),
    );
    if (amount < MIN_ORDER || free < amount + tx) continue;
    orders.push({
      side: 'buy', mint, quote_lamports: BigInt(amount),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    info.burstDone = true;
    pendingMints.add(mint);
    free -= amount + tx;
  }

  // Fresh entries, best score first, into free position slots.
  let slotsFree = caps.max_open_positions - state.committedPositionCount();
  const elapsed = slot - startSlot;
  const paceCount = roundTripped.size + state.positions.size;
  const probeWanted = elapsed >= PROBE_START_SLOT && paceCount < PROBE_TARGET;
  if (slotsFree > 0 && room()) {
    const candidates: Array<[number, string, boolean]> = [];
    for (const [mint, coin] of coins) {
      if (traded.has(mint) || state.positions.has(mint) || pendingMints.has(mint)) continue;
      if (slot - coin.lastSlot > 40) continue;
      const main = entryScore(state, mint, slot, false);
      if (main !== null) {
        candidates.push([main, mint, false]);
      } else if (probeWanted && slotsFree >= 3) {
        const probe = entryScore(state, mint, slot, true);
        if (probe !== null) candidates.push([probe / 10, mint, true]);
      }
    }
    candidates.sort((a, b) => b[0] - a[0] || (a[1] < b[1] ? -1 : 1));
    for (const [, mint, probe] of candidates) {
      if (slotsFree <= 0 || !room()) break;
      if (probe && slotsFree < 3) continue;
      const capAmount = Number(state.maxBuyLamports(mint));
      const amount = probe
        ? Math.min(capAmount, PROBE_SIZE)
        : Math.min(capAmount, Math.floor(eq * FIRST_BUY_FRAC));
      if (amount < (probe ? SOL / 100 : MIN_ORDER) || free < amount + tx) continue;
      orders.push({
        side: 'buy', mint, quote_lamports: BigInt(amount),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      traded.add(mint);
      held.set(mint, {
        entrySlot: slot, peakSlot: slot, burstDone: probe, probe,
        lastHarvestPrice: priceOf(state.curves.get(mint)!),
      });
      pendingMints.add(mint);
      free -= amount + tx;
      slotsFree -= 1;
    }
  }

  return orders;
}

await runBot({ onBatch });
