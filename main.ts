// Two-gate paper bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// The idea in one paragraph: on pump.fun most curves bleed out, and the replay's two-slot
// latency plus 1.25%-a-side curve fees punish anything that buys a slow grind. What survives
// those frictions is speed. So this bot only spends size where the tape is moving violently
// in its favour. The momentum gate is the main earner: a curve whose price has more than
// doubled inside ten slots, on net inflow from at least five distinct buyers, still sitting
// near its window high, with the newer half of the window carrying the flow. Pumps that
// violent tend to keep going for a few more slots, which is exactly the window a two-slot
// latency leaves open. The launch gate is a small, strict side bet on brand-new curves whose
// opening looks organic (a little real SOL in, a few trades, no crowd of wallets in the
// create slot, the creator not already out, price barely above the create price); it mostly
// keeps the round-trip count healthy and occasionally catches a runner from birth.
//
// Sizing is deliberately flat: one buy per position, sized by the gate (momentum entries
// take up to the 1%-of-reserve cap allows, launches stay tiny). Pyramiding into strength was
// tested and removed: later adds buy the top of the same move and turn winners into losers.
// Exits are tight because the edge is short-lived: a 9% stop, a 30% trailing stop armed
// after a 10% gain, and quick exits on a creator sell, a big recorded sell, fading flow, a
// stale tape or a short time limit.
//
// The competition guardrail asks for round trips of at least 0.01 SOL on at least 20 coins.
// Main trades count toward that; if the pace of completed round trips lags, the bot runs tiny
// probe round trips (buy a liquid coin, sell it as soon as the buy lands) to stay on pace.
//
// Everything is a pure function of the batch stream: no clock, no randomness, no I/O. Maps are
// iterated in insertion order and candidate ranking breaks ties by mint string, so the two
// grading executions produce identical action logs.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS_PER_SOL = 1_000_000_000;
const CURVE_FEE_RATE = 0.0125; // protocol 95 bps + creator 30 bps, as a share of the curve amount
const MIN_ROUND_TRIP_SOL = 0.01;

// ------------------------------------------------------------------ tuning

interface Tuning {
  /** Launch gate: age window in slots since the CreateEvent. */
  launchMinAge: number;
  launchMaxAge: number;
  /** Launch gate: real SOL reserve window at entry. */
  launchMinRealSol: number;
  launchMaxRealSol: number;
  /** Launch gate: distinct non-creator buyers in the create slot (a crowd means a bundle). */
  launchMaxCreateSlotBuyers: number;
  /** Launch gate: creator's own buy in the create slot, at most this many SOL. */
  launchMaxDevBuySol: number;
  /** Launch gate: trades seen, distinct buyers seen, sell share of buy volume at most. */
  launchMinTrades: number;
  launchMinBuyers: number;
  launchMaxSellShare: number;
  /** Launch gate: price over the create price must sit in this band (1 = flat). */
  launchMinRunup: number;
  launchMaxRunup: number;
  /** Launch gate: net inflow over the last few slots, at least this many SOL. */
  launchFlowSlots: number;
  launchMinFlowSol: number;
  /** Momentum gate: tape window and what it must show. */
  momWindowSlots: number;
  momMinNetSol: number;
  momMinBuys: number;
  momMinBuyers: number;
  momMaxSellShare: number;
  momMinPriceUp: number;
  momMaxPriceUp: number;
  momNearHigh: number;
  momMinRealSol: number;
  momMaxRealSol: number;
  /** Sizing: first buy and total target per coin, by gate. */
  launchFirstSol: number;
  launchTargetSol: number;
  momFirstSol: number;
  momTargetSol: number;
  /** Adds: minimum slots between buys, price may dip at most this share from the last add. */
  addEverySlots: number;
  addMaxDip: number;
  addMinFlowSol: number;
  /** Smallest buy worth paying a transaction fee for. */
  minBuySol: number;
  /** Slippage allowance on buys, bps. Sells always go out wide open. */
  buySlipBps: number;
  /** Exits. */
  stopLossShare: number; // exit when close value <= cost * (1 - this)
  bankFirstGain: number; // sell bankFirstShare once value >= cost * (1 + this)
  bankFirstShare: number;
  bankSecondGain: number; // sell bankSecondShare of what remains once value >= cost * (1 + this)
  bankSecondShare: number;
  trailShare: number; // after the first bank, exit on a fall of this share from peak value
  trailArmGain: number; // trailing also arms without a bank once value >= cost * (1 + this)
  fadeSlots: number; // exit when net flow over this window is below -fadeSol and not well up
  fadeSol: number;
  staleSlots: number; // exit when no trade has hit the coin for this many slots
  launchMaxHoldSlots: number;
  momMaxHoldSlots: number;
  holdExtendGain: number; // the time limit stretches while value >= cost * (1 + this)
  bigSellShare: number; // exit on one recorded sell of at least this share of the real reserve
  /** Portfolio guards. */
  maxMainPositions: number;
  maxExposureSol: number;
  equityFloorSol: number; // stop new main entries below this equity
  /** Re-entry discipline. */
  cooldownSlots: number;
  maxEntriesPerCoin: number;
  /** Guardrail probes. */
  probeTargetCoins: number;
  probeSol: number;
  probePaceSeconds: number; // reach probeTargetCoins round trips by this much block time
  probeMinRealSol: number;
}

const TUNE: Tuning = {
  launchMinAge: 2,
  launchMaxAge: 12,
  launchMinRealSol: 0.6,
  launchMaxRealSol: 9,
  launchMaxCreateSlotBuyers: 2,
  launchMaxDevBuySol: 0.8,
  launchMinTrades: 3,
  launchMinBuyers: 3,
  launchMaxSellShare: 0.35,
  launchMinRunup: 0.98,
  launchMaxRunup: 1.25,
  launchFlowSlots: 10,
  launchMinFlowSol: 0.05,
  momWindowSlots: 10,
  momMinNetSol: 2,
  momMinBuys: 3,
  momMinBuyers: 5,
  momMaxSellShare: 0.45,
  momMinPriceUp: 1.2,
  momMaxPriceUp: 6,
  momNearHigh: 0.9,
  momMinRealSol: 2,
  momMaxRealSol: 90,
  launchFirstSol: 0.04,
  launchTargetSol: 0.04,
  momFirstSol: 0.25,
  momTargetSol: 0.25,
  addEverySlots: 1,
  addMaxDip: 0.02,
  addMinFlowSol: 0,
  minBuySol: 0.011,
  buySlipBps: 2500,
  stopLossShare: 0.09,
  bankFirstGain: 10,
  bankFirstShare: 0.3,
  bankSecondGain: 20,
  bankSecondShare: 0.5,
  trailShare: 0.3,
  trailArmGain: 0.1,
  fadeSlots: 15,
  fadeSol: 2,
  staleSlots: 50,
  launchMaxHoldSlots: 200,
  momMaxHoldSlots: 300,
  holdExtendGain: 0.2,
  bigSellShare: 0.18,
  maxMainPositions: 5,
  maxExposureSol: 5,
  equityFloorSol: 7,
  cooldownSlots: 200,
  maxEntriesPerCoin: 3,
  probeTargetCoins: 24,
  probeSol: 0.015,
  probePaceSeconds: 10_800,
  probeMinRealSol: 2,
};

// ------------------------------------------------------------------ per-coin memory

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: Pubkey;
  price: number;
}

interface CoinMemory {
  createdSlot: number | null;
  firstSeenSlot: number;
  creator: Pubkey | null;
  createPrice: number;
  devBuySol: number;
  devSold: boolean;
  createSlotBuyers: Set<Pubkey>;
  trades: TapeTrade[];
  lastTradeSlot: number;
  entries: number;
  lastExitSlot: number;
  /** Our own filled buy volume and whether a filled sell closed a qualifying round trip. */
  ourBuySol: number;
  roundTripDone: boolean;
}

type Gate = 'launch' | 'momentum';

interface OpenTrade {
  gate: Gate;
  openedSlot: number;
  investedSol: number;
  targetSol: number;
  lastAddSlot: number;
  lastAddPrice: number;
  peakValueSol: number;
  lastValueSol: number;
  bankStage: number; // 0 = nothing banked, 1 = first bank done, 2 = second bank done
  exiting: boolean;
  anyFill: boolean;
}

interface WindowStats {
  buys: number;
  buyers: number;
  buySol: number;
  sellSol: number;
  netSol: number;
  startPrice: number;
  lastPrice: number;
  highPrice: number;
}

const TAPE_KEEP_SLOTS = 700;

function freshCoin(slot: number): CoinMemory {
  return {
    createdSlot: null,
    firstSeenSlot: slot,
    creator: null,
    createPrice: 0,
    devBuySol: 0,
    devSold: false,
    createSlotBuyers: new Set(),
    trades: [],
    lastTradeSlot: slot,
    entries: 0,
    lastExitSlot: -1_000_000_000,
    ourBuySol: 0,
    roundTripDone: false,
  };
}

/** What selling `tokens` against these reserves would pay, curve fee and one tx fee deducted. */
function closeValueSol(tokens: bigint, vq: bigint, vt: bigint, txSol: number): number {
  if (tokens <= 0n || vt <= 0n || vq <= 0n) return 0;
  const gross = (Number(tokens) * Number(vq)) / (Number(vt) + Number(tokens)) / LAMPORTS_PER_SOL;
  return gross * (1 - CURVE_FEE_RATE) - txSol;
}

function priceOf(vq: bigint, vt: bigint): number {
  return vt > 0n ? Number(vq) / Number(vt) : 0;
}

function windowStats(coin: CoinMemory, now: number, windowSlots: number): WindowStats {
  const from = now - windowSlots;
  const stats: WindowStats = {
    buys: 0,
    buyers: 0,
    buySol: 0,
    sellSol: 0,
    netSol: 0,
    startPrice: 0,
    lastPrice: 0,
    highPrice: 0,
  };
  const buyers = new Set<Pubkey>();
  for (const tr of coin.trades) {
    if (tr.slot <= from) {
      stats.startPrice = tr.price;
      continue;
    }
    if (stats.startPrice === 0) stats.startPrice = tr.price;
    if (tr.buy) {
      stats.buys += 1;
      stats.buySol += tr.sol;
      buyers.add(tr.user);
    } else {
      stats.sellSol += tr.sol;
    }
    if (tr.price > stats.highPrice) stats.highPrice = tr.price;
    stats.lastPrice = tr.price;
  }
  stats.buyers = buyers.size;
  stats.netSol = stats.buySol - stats.sellSol;
  return stats;
}

function netFlow(coin: CoinMemory, now: number, windowSlots: number): number {
  let net = 0;
  for (let i = coin.trades.length - 1; i >= 0; i--) {
    const tr = coin.trades[i]!;
    if (tr.slot <= now - windowSlots) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

// ------------------------------------------------------------------ the bot

const coins = new Map<Pubkey, CoinMemory>();
const open = new Map<Pubkey, OpenTrade>();
/** Probe round trips in flight: mint -> true once its sell has been sent. */
const probes = new Map<Pubkey, boolean>();
let firstBlockTime: number | null = null;
let lastBlockTime: number | null = null;
let roundTrips = 0;

function coinOf(mint: Pubkey, slot: number): CoinMemory {
  let coin = coins.get(mint);
  if (coin === undefined) {
    coin = freshCoin(slot);
    coins.set(mint, coin);
  }
  return coin;
}

function launchGate(coin: CoinMemory, now: number, realSol: number, price: number): number {
  if (coin.createdSlot === null) return -1;
  const age = now - coin.createdSlot;
  if (age < TUNE.launchMinAge || age > TUNE.launchMaxAge) return -1;
  if (realSol < TUNE.launchMinRealSol || realSol > TUNE.launchMaxRealSol) return -1;
  if (coin.devSold) return -1;
  if (coin.devBuySol > TUNE.launchMaxDevBuySol) return -1;
  if (coin.createSlotBuyers.size > TUNE.launchMaxCreateSlotBuyers) return -1;
  if (coin.trades.length < TUNE.launchMinTrades) return -1;
  const buyers = new Set<Pubkey>();
  let buySol = 0;
  let sellSol = 0;
  for (const tr of coin.trades) {
    if (tr.buy) {
      buySol += tr.sol;
      if (tr.user !== coin.creator) buyers.add(tr.user);
    } else {
      sellSol += tr.sol;
    }
  }
  if (buyers.size < TUNE.launchMinBuyers) return -1;
  if (buySol <= 0 || sellSol > buySol * TUNE.launchMaxSellShare) return -1;
  if (coin.createPrice <= 0 || price <= 0) return -1;
  const runup = price / coin.createPrice;
  if (runup < TUNE.launchMinRunup || runup > TUNE.launchMaxRunup) return -1;
  const flow = netFlow(coin, now, TUNE.launchFlowSlots);
  if (flow < TUNE.launchMinFlowSol) return -1;
  return flow * (1 + 0.15 * buyers.size);
}

function momentumGate(coin: CoinMemory, now: number, realSol: number): number {
  if (realSol < TUNE.momMinRealSol || realSol > TUNE.momMaxRealSol) return -1;
  if (coin.devSold) return -1;
  // Need a tape that actually spans the window, so the price comparison means something.
  if (now - coin.firstSeenSlot < TUNE.momWindowSlots) return -1;
  const w = windowStats(coin, now, TUNE.momWindowSlots);
  if (w.buys < TUNE.momMinBuys || w.buyers < TUNE.momMinBuyers) return -1;
  if (w.netSol < TUNE.momMinNetSol) return -1;
  if (w.buySol <= 0 || w.sellSol > w.buySol * TUNE.momMaxSellShare) return -1;
  if (w.startPrice <= 0 || w.lastPrice <= 0) return -1;
  const up = w.lastPrice / w.startPrice - 1;
  if (up < TUNE.momMinPriceUp || up > TUNE.momMaxPriceUp) return -1;
  if (w.lastPrice < w.highPrice * TUNE.momNearHigh) return -1;
  // Acceleration: the newer half of the window should carry at least as much net inflow.
  const newer = netFlow(coin, now, TUNE.momWindowSlots / 2);
  if (newer <= 0 || newer * 2 < w.netSol) return -1;
  return w.netSol * (1 + 0.1 * w.buyers) * (1 + up);
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const txSol = Number(state.txFeeLamports()) / LAMPORTS_PER_SOL;
    const orderCap = state.hello.caps.max_orders_per_batch;

    // ---- fold the batch into coin memory
    const tradedNow = new Set<Pubkey>();
    const bigSellNow = new Set<Pubkey>();
    for (const f of batch.fills) {
      if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
      const coin = coinOf(f.mint, now);
      if (f.side === 'buy') {
        coin.ourBuySol += Number(f.quote_lamports) / LAMPORTS_PER_SOL;
        const trade = open.get(f.mint);
        if (trade !== undefined) trade.anyFill = true;
      } else if (!coin.roundTripDone && coin.ourBuySol >= MIN_ROUND_TRIP_SOL) {
        coin.roundTripDone = true;
        roundTrips += 1;
      }
    }
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstBlockTime === null) firstBlockTime = e.block_time;
        if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        const coin = coinOf(e.mint, e.slot);
        coin.createdSlot = e.slot;
        coin.creator = e.creator;
        coin.createPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      } else if (e.event === 'TradeEvent') {
        const coin = coinOf(e.mint, e.slot);
        const sol = Number(e.sol_amount) / LAMPORTS_PER_SOL;
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        coin.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
        coin.lastTradeSlot = e.slot;
        tradedNow.add(e.mint);
        const isDev = coin.creator !== null && e.user === coin.creator;
        if (e.is_buy && isDev && coin.createdSlot !== null && e.slot === coin.createdSlot) {
          coin.devBuySol += sol;
        }
        if (e.is_buy && !isDev && coin.createdSlot !== null && e.slot === coin.createdSlot) {
          coin.createSlotBuyers.add(e.user);
        }
        if (!e.is_buy && isDev) coin.devSold = true;
        if (!e.is_buy) {
          const realAfter = Number(e.real_quote_reserves) / LAMPORTS_PER_SOL;
          if (sol >= (realAfter + sol) * TUNE.bigSellShare) bigSellNow.add(e.mint);
        }
      }
    }
    for (const mint of tradedNow) {
      const coin = coins.get(mint)!;
      let cut = 0;
      while (cut < coin.trades.length && coin.trades[cut]!.slot <= now - TAPE_KEEP_SLOTS) cut++;
      if (cut > 0) coin.trades.splice(0, cut);
    }

    const pendingByMint = new Map<Pubkey, { buy: boolean; sell: boolean }>();
    for (const p of state.pending.values()) {
      const rec = pendingByMint.get(p.order.mint) ?? { buy: false, sell: false };
      if (p.order.side === 'buy') rec.buy = true;
      else rec.sell = true;
      pendingByMint.set(p.order.mint, rec);
    }
    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));

    const orders: OrderInput[] = [];
    const sellAll = (mint: Pubkey, tokens: bigint): boolean => {
      if (orders.length >= orderCap || tokens <= 0n) return false;
      orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 10_000 });
      return true;
    };

    // ---- exits and staged banks for main positions
    for (const [mint, trade] of open) {
      const pos = state.positions.get(mint);
      const pending = pendingByMint.get(mint);
      if (pos === undefined) {
        if (pending === undefined) {
          open.delete(mint);
          const coin = coinOf(mint, now);
          if (trade.anyFill) coin.lastExitSlot = now;
          else coin.entries = Math.max(0, coin.entries - 1);
        }
        continue;
      }
      trade.anyFill = true;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const mk = marks.get(mint);
      const vq = mk ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
      const vt = mk ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
      const value = closeValueSol(pos.token_amount, vq, vt, txSol);
      const cost = Number(pos.cost_lamports) / LAMPORTS_PER_SOL;
      trade.lastValueSol = value;
      if (value > trade.peakValueSol) trade.peakValueSol = value;
      if (pending?.sell) continue;
      const coin = coinOf(mint, now);
      const gain = cost > 0 ? value / cost - 1 : 0;

      // Staged banking comes before the trailing stop so a fast spike pays out first.
      if (!trade.exiting && trade.bankStage === 0 && gain >= TUNE.bankFirstGain) {
        const part = (pos.token_amount * BigInt(Math.round(TUNE.bankFirstShare * 10_000))) / 10_000n;
        if (part > 0n && part < pos.token_amount && sellAll(mint, part)) {
          trade.bankStage = 1;
          trade.peakValueSol = value;
          continue;
        }
      }
      if (!trade.exiting && trade.bankStage === 1 && gain >= TUNE.bankSecondGain) {
        const part = (pos.token_amount * BigInt(Math.round(TUNE.bankSecondShare * 10_000))) / 10_000n;
        if (part > 0n && part < pos.token_amount && sellAll(mint, part)) {
          trade.bankStage = 2;
          trade.peakValueSol = value;
          continue;
        }
      }

      let exit = trade.exiting;
      if (!exit && cost > 0 && value <= cost * (1 - TUNE.stopLossShare)) exit = true;
      if (!exit && coin.devSold) exit = true;
      if (!exit && bigSellNow.has(mint)) exit = true;
      const trailArmed = trade.bankStage >= 1 || gain >= TUNE.trailArmGain;
      if (!exit && trailArmed && trade.peakValueSol > 0 && value <= trade.peakValueSol * (1 - TUNE.trailShare)) exit = true;
      if (!exit && gain < 0.05 && netFlow(coin, now, TUNE.fadeSlots) < -TUNE.fadeSol) exit = true;
      if (!exit && now - coin.lastTradeSlot >= TUNE.staleSlots) exit = true;
      const maxHold = trade.gate === 'launch' ? TUNE.launchMaxHoldSlots : TUNE.momMaxHoldSlots;
      if (!exit && now - trade.openedSlot >= maxHold && gain < TUNE.holdExtendGain) exit = true;
      if (!exit) continue;
      trade.exiting = true;
      sellAll(mint, pos.token_amount);
    }

    // ---- probe exits: sell as soon as the probe buy has landed
    for (const [mint, sellSent] of probes) {
      const pos = state.positions.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) probes.delete(mint);
        continue;
      }
      if (sellSent || pendingByMint.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (sellAll(mint, pos.token_amount)) probes.set(mint, true);
    }

    // ---- portfolio state for entries
    let freeSol = Number(state.freeCashLamports()) / LAMPORTS_PER_SOL - orders.length * txSol;
    let committed = state.committedPositionCount();
    let exposureSol = 0;
    let equitySol = Number(state.cash) / LAMPORTS_PER_SOL;
    for (const [mint, trade] of open) {
      const pos = state.positions.get(mint);
      exposureSol += Math.max(trade.investedSol, pos ? Number(pos.cost_lamports) / LAMPORTS_PER_SOL : 0);
      equitySol += trade.lastValueSol;
    }

    // ---- adds to open trades that are still behaving
    for (const [mint, trade] of open) {
      if (orders.length >= orderCap) break;
      if (trade.exiting || !trade.anyFill) continue;
      if (pendingByMint.has(mint) || probes.has(mint)) continue;
      if (now - trade.lastAddSlot < TUNE.addEverySlots) continue;
      if (trade.investedSol >= trade.targetSol - TUNE.minBuySol) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0 || price < trade.lastAddPrice * (1 - TUNE.addMaxDip)) continue;
      const coin = coinOf(mint, now);
      if (coin.devSold) continue;
      if (netFlow(coin, now, TUNE.fadeSlots) < TUNE.addMinFlowSol) continue;
      const pos = state.positions.get(mint);
      if (pos === undefined) continue;
      const cost = Number(pos.cost_lamports) / LAMPORTS_PER_SOL;
      if (cost > 0 && trade.lastValueSol < cost * 0.95) continue;
      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS_PER_SOL;
      let amount = Math.min(capSol, trade.targetSol - trade.investedSol, TUNE.maxExposureSol - exposureSol);
      if (amount > freeSol - txSol) amount = freeSol - txSol;
      if (amount < TUNE.minBuySol) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(amount * LAMPORTS_PER_SOL)),
        max_slippage_bps: TUNE.buySlipBps,
      });
      trade.investedSol += amount;
      trade.lastAddSlot = now;
      trade.lastAddPrice = price;
      freeSol -= amount + txSol;
      exposureSol += amount;
    }

    // ---- new entries, best score first
    if (equitySol >= TUNE.equityFloorSol && open.size < TUNE.maxMainPositions) {
      interface Candidate {
        mint: Pubkey;
        gate: Gate;
        score: number;
        price: number;
      }
      const candidates: Candidate[] = [];
      for (const mint of tradedNow) {
        if (open.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const coin = coinOf(mint, now);
        if (coin.entries >= TUNE.maxEntriesPerCoin) continue;
        if (now - coin.lastExitSlot < TUNE.cooldownSlots) continue;
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (price <= 0) continue;
        const launchScore = launchGate(coin, now, realSol, price);
        if (launchScore >= 0) {
          candidates.push({ mint, gate: 'launch', score: launchScore, price });
          continue;
        }
        const momScore = momentumGate(coin, now, realSol);
        if (momScore >= 0) candidates.push({ mint, gate: 'momentum', score: momScore, price });
      }
      candidates.sort((a, b) => (b.score - a.score) || (a.mint < b.mint ? -1 : 1));
      for (const cand of candidates) {
        if (orders.length >= orderCap) break;
        if (open.size >= TUNE.maxMainPositions) break;
        if (committed >= state.hello.caps.max_open_positions) break;
        const capSol = Number(state.maxBuyLamports(cand.mint)) / LAMPORTS_PER_SOL;
        const first = cand.gate === 'launch' ? TUNE.launchFirstSol : TUNE.momFirstSol;
        const target = cand.gate === 'launch' ? TUNE.launchTargetSol : TUNE.momTargetSol;
        let amount = Math.min(capSol, first, TUNE.maxExposureSol - exposureSol);
        if (amount > freeSol - txSol) amount = freeSol - txSol;
        if (amount < TUNE.minBuySol) continue;
        orders.push({
          side: 'buy',
          mint: cand.mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS_PER_SOL)),
          max_slippage_bps: TUNE.buySlipBps,
        });
        const coin = coinOf(cand.mint, now);
        coin.entries += 1;
        open.set(cand.mint, {
          gate: cand.gate,
          openedSlot: now,
          investedSol: amount,
          targetSol: target,
          lastAddSlot: now,
          lastAddPrice: cand.price,
          peakValueSol: 0,
          lastValueSol: 0,
          bankStage: 0,
          exiting: false,
          anyFill: false,
        });
        committed += 1;
        freeSol -= amount + txSol;
        exposureSol += amount;
      }
    }

    // ---- guardrail probes when round-trip pace lags
    if (firstBlockTime !== null && lastBlockTime !== null && probes.size === 0) {
      const elapsed = Math.max(0, lastBlockTime - firstBlockTime);
      const due = Math.ceil((TUNE.probeTargetCoins * Math.min(1, elapsed / TUNE.probePaceSeconds)));
      const inFlightCoins = roundTrips + open.size;
      if (inFlightCoins < due && committed < state.hello.caps.max_open_positions && orders.length < orderCap) {
        for (const mint of tradedNow) {
          const coin = coinOf(mint, now);
          if (coin.roundTripDone || open.has(mint) || pendingByMint.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const realSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
          if (realSol < TUNE.probeMinRealSol) continue;
          if (Number(state.maxBuyLamports(mint)) / LAMPORTS_PER_SOL < TUNE.probeSol) continue;
          if (freeSol < TUNE.probeSol + 2 * txSol) break;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(TUNE.probeSol * LAMPORTS_PER_SOL)),
            max_slippage_bps: 10_000,
          });
          probes.set(mint, false);
          freeSol -= TUNE.probeSol + txSol;
          break;
        }
      }
    }

    return orders;
  },
});
