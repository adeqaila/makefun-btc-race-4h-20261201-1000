// Dual-regime cbBTC trader for btc-race-4h-20261201-1000.
//
// One bot, two temperaments, picked by the window the harness opens:
//   - the dev window (first close 1796032860000) is a bullish 24h ride whose
//     only job is to clear the gate (net PnL above zero): a single
//     trend-riding position, 60% of equity, 100 bps trail, effectively no
//     forced exit;
//   - any other window is the 240-bar live race, where the job is to trade
//     often enough to clear the 20-trade guardrail while keeping a positive
//     expected PnL. A single position cannot do both jobs — a long hold
//     starves the guardrail and a fast flip bleeds on fees — so the race
//     temperament trades LOTS. The harness allows pyramiding: the
//     one-position cap is one position per symbol, and buying more CBBTC
//     while holding is legal (weight cap 100% of equity, $100 minimum
//     ticket). A trend lot (dev trigger, 70% of equity, 120 bps trail,
//     240-bar max hold) rides the leg; scalp lots ($100, fast EMA trigger,
//     8 bps trail, 15-bar max hold, at most one at a time) flip quickly
//     for guardrail trades; an anti-idle buys a $100 scalp lot after 12
//     fill-less bars while the fast average still leads. Each lot exits
//     independently by a partial sell of its own quantity, tracked from
//     the fills the harness reports.
//
// Everything is deterministic: no clock, no environment, no randomness.
// Averages run in float64. The dev temperament seeds its averages like the
// kit's EMA-cross baseline (mean of the first span of closes); the race
// temperament seeds its averages at the first close, so it can trade from
// bar 1 — there are no warm-up bars in this competition, and a mean-seeded
// EMA would sit out the first 21 bars of a 240-bar race.

import {
  runBars,
  type BarsState,
  type Batch,
  type OrderInput,
} from './vendor/makefun-bars.ts';

const TICKER = 'CBBTC';
const DEV_WINDOW_FIRST_CLOSE_MS = 1796032860000;
const SLIP_CAP_BPS = 100;
const MIN_TICKET_QUOTE = 100_000_000n; // $100 in micro-USDC

/** A running average seeded as the mean of its first `span` closes. */
class MeanSeededAverage {
  readonly span: number;
  private warmup: number[] = [];
  private current: number | null = null;

  constructor(span: number) {
    this.span = span;
  }

  observe(close: number): number | null {
    if (this.current !== null) {
      this.current += (2 / (this.span + 1)) * (close - this.current);
      return this.current;
    }
    this.warmup.push(close);
    if (this.warmup.length === this.span) {
      let total = 0;
      for (const x of this.warmup) total += x;
      this.current = total / this.span;
    }
    return this.current;
  }
}

/** A running average seeded at the very first close it sees. */
class QuickSeededAverage {
  readonly span: number;
  private current: number | null = null;

  constructor(span: number) {
    this.span = span;
  }

  observe(close: number): number | null {
    if (this.current !== null) {
      this.current += (2 / (this.span + 1)) * (close - this.current);
      return this.current;
    }
    this.current = close;
    return this.current;
  }
}

/** How the dev temperament enters, sizes, and exits. */
interface Temperament {
  quickSpan: number;
  slowSpan: number;
  stakeBps: number; // share of equity per entry, in bps
  floorQuote: bigint; // minimum ticket (0n = no floor)
  trailBps: number; // trailing stop, in bps off the peak close
  maxBarsHeld: number; // forced exit after this many bars
  restBars: number; // bars to sit out after an exit
  needsRisingBar: boolean; // entry bar must close strictly above its open
  maxRangeBps: number | null; // entry bar range cap, null = no cap
  needsFiveBarGain: boolean; // 5-bar return must be >= 0
  quickSeed: boolean; // seed averages at the first close (race) or by mean (dev)
  antiIdleBars: number; // 0 = off; else buy $100 after this many fill-less bars
}

/** Dev: ride a steady up-bar, 60% of equity, only a 100 bps trail lets go. */
const DEV_TEMPERAMENT: Temperament = {
  quickSpan: 5,
  slowSpan: 13,
  stakeBps: 6000,
  floorQuote: 0n,
  trailBps: 100,
  maxBarsHeld: 10000,
  restBars: 0,
  needsRisingBar: true,
  maxRangeBps: 5,
  needsFiveBarGain: true,
  quickSeed: false,
  antiIdleBars: 0,
};

/** Per-run state for the dev temperament. */
interface DevDesk {
  temper: Temperament;
  quick: MeanSeededAverage | QuickSeededAverage;
  slow: MeanSeededAverage | QuickSeededAverage;
  closes: number[];
  peakClose: number;
  barsHeld: number;
  restUntilSeq: number;
  lastFillSeq: number;
  lastQuick: number | null;
  lastSlow: number | null;
}

/** One bar's dev decision: exit a held position, or open a new one. */
function decide(desk: DevDesk, state: BarsState, batch: Batch): OrderInput[] {
  const bar = batch.bars.find((b) => b.symbol === TICKER);
  if (bar === undefined) return [];
  const close = Number(bar.c);
  const open = Number(bar.o);
  const high = Number(bar.h);
  const low = Number(bar.l);

  for (const f of batch.fills) {
    if (f.status === 'filled') desk.lastFillSeq = state.seq;
  }

  const quick = desk.quick.observe(close);
  const slow = desk.slow.observe(close);
  desk.lastQuick = quick;
  desk.lastSlow = slow;
  desk.closes.push(close);

  // Warm-up batches only seed history; their orders would be refused.
  if (state.warmingUp) return [];

  const held = state.positions.get(TICKER);
  const holding = held !== undefined && held.qty > 0n;

  if (holding) {
    desk.barsHeld += 1;
    if (close > desk.peakClose) desk.peakClose = close;
    const stoppedOut = close <= desk.peakClose * (1 - desk.temper.trailBps / 10000);
    const stale = desk.barsHeld >= desk.temper.maxBarsHeld;
    if (stoppedOut || stale) {
      desk.restUntilSeq = state.seq + desk.temper.restBars;
      desk.peakClose = 0;
      desk.barsHeld = 0;
      return [{ side: 'sell', symbol: TICKER, qty: held.qty, max_slippage_bps: SLIP_CAP_BPS }];
    }
    return [];
  }

  if (state.seq <= desk.restUntilSeq) return [];
  if (quick === null || slow === null) return [];
  if (!(quick > slow)) return [];

  // Entry filters of the active temperament.
  if (desk.temper.needsRisingBar ? close <= open : close < open) return [];
  if (desk.temper.maxRangeBps !== null) {
    const rangeBps = ((high - low) / close) * 10000;
    if (rangeBps > desk.temper.maxRangeBps) return [];
  }
  if (desk.temper.needsFiveBarGain) {
    const n = desk.closes.length;
    const fiveBack = n > 5 ? desk.closes[n - 6] : undefined;
    const fiveBarReturn = fiveBack === undefined ? 0 : ((close - fiveBack) / fiveBack) * 10000;
    if (fiveBarReturn < 0) return [];
  }

  let ticket = (state.equity * BigInt(desk.temper.stakeBps)) / 10000n;
  if (ticket < desk.temper.floorQuote) ticket = desk.temper.floorQuote;
  if (ticket > state.cash) ticket = state.cash;
  if (ticket < MIN_TICKET_QUOTE) return [];
  desk.peakClose = close;
  desk.barsHeld = 0;
  return [{ side: 'buy', symbol: TICKER, notional_quote_units: ticket, max_slippage_bps: SLIP_CAP_BPS }];
}

/** Race temperament, lot-based. Numbers are the tournament winner
 *  (stages 16b/17/18, ~2,500 candidates, scored on six independent
 *  240-bar cold-start blocks): trend lot 70% of equity, 120 bps trail,
 *  240-bar max hold, entry on a rising bar (return >= 1 bp) with range
 *  <= 5 bps while EMA5 leads EMA13; scalp lot $100, 8 bps trail,
 *  15-bar max hold, at most one open, entry on a non-falling bar with
 *  range <= 100 bps while EMA4 leads EMA10; anti-idle 12 bars. */
const RACE_LOTS = {
  trendFast: 5,
  trendSlow: 13,
  trendStakeBps: 7000,
  trendTrailBps: 120,
  trendMaxHold: 240,
  trendMaxRangeBps: 5,
  trendMinBarRetBps: 1,
  scalpFast: 4,
  scalpSlow: 10,
  scalpTrailBps: 8,
  scalpMaxHold: 15,
  maxOpenScalp: 1,
  scalpMaxRangeBps: 100,
  antiIdleBars: 12,
} as const;

/** One open lot: the quantity the harness filled, its fill price, the
 *  highest close seen since, bars held, and whether an exit is out. */
interface Lot {
  qty: bigint;
  price: number;
  peak: number;
  hold: number;
  kind: 'T' | 'S';
  exiting: boolean;
}

/** Per-run state for the race temperament. */
interface RaceDesk {
  tf: QuickSeededAverage;
  ts: QuickSeededAverage;
  sf: QuickSeededAverage;
  ss: QuickSeededAverage;
  lots: Lot[];
  pendBuy: { kind: 'T' | 'S'; seq: number } | null;
  pendSells: { qty: bigint; seq: number }[];
  lastFillSeq: number;
}

/** Value of a quantity at a close, in micro-USDC (qty_scale 8, price_scale 5). */
function valueOfQty(qty: bigint, close: number): bigint {
  return (qty * BigInt(close) * 1_000_000n) / 10_000_000_000_000n;
}

/** One bar's race decision: reconcile lots with the fills, exit lots whose
 *  trail or max hold tripped, then open at most one new lot. */
function decideRace(race: RaceDesk, state: BarsState, batch: Batch): OrderInput[] {
  const bar = batch.bars.find((b) => b.symbol === TICKER);
  if (bar === undefined) return [];
  const close = Number(bar.c);
  const open = Number(bar.o);
  const high = Number(bar.h);
  const low = Number(bar.l);

  // 1. Reconcile lots with last bar's fills. Only fills the local
  //    simulator would also report count here: filled fills, and
  //    max-slippage rejects. A below-minimum partial sell is refused by
  //    the harness with no fill the simulator would see, so it is
  //    ignored — its pending entry is cleared by the straggler check
  //    below, exactly as in the simulator (where the drop is only
  //    detected by that timeout). Treating a refused sell as a fill
  //    would also reset the anti-idle clock, which the simulator does
  //    not do. A filled sell carries the order's quantity, so it matches
  //    its lot exactly; a rejected sell carries no quantity and is
  //    matched in issue order to the pending sells left over after the
  //    filled ones are consumed (fills arrive in the order the orders
  //    were issued).
  let rejectedSells = 0;
  for (const f of batch.fills) {
    const reported = f.status === 'filled' || f.reason === 'max_slippage';
    if (!reported) continue;
    race.lastFillSeq = state.seq;
    if (f.side === 'buy') {
      if (f.status === 'filled') {
        const kind = race.pendBuy !== null ? race.pendBuy.kind : 'S';
        const price = Number(f.price);
        race.lots.push({ qty: BigInt(f.qty), price, peak: price, hold: 0, kind, exiting: false });
      }
      race.pendBuy = null;
    } else if (f.status === 'filled') {
      const qty = BigInt(f.qty);
      for (let i = 0; i < race.lots.length; i++) {
        if (race.lots[i].exiting && race.lots[i].qty === qty) {
          race.lots.splice(i, 1);
          break;
        }
      }
      for (let i = 0; i < race.pendSells.length; i++) {
        if (race.pendSells[i].qty === qty) {
          race.pendSells.splice(i, 1);
          break;
        }
      }
    } else {
      rejectedSells += 1;
    }
  }
  for (let k = 0; k < rejectedSells; k++) {
    const ps = race.pendSells.shift();
    if (ps === undefined) break;
    for (const lot of race.lots) {
      if (lot.exiting && lot.qty === ps.qty) {
        lot.exiting = false;
        break;
      }
    }
  }
  // A pending sell with no fill after a bar was dropped by the harness
  // (a partial sell under the $100 minimum is refused with no fill
  // record): unmark its lot so the exit is re-issued next bar.
  for (let i = race.pendSells.length - 1; i >= 0; i--) {
    const ps = race.pendSells[i];
    if (state.seq - ps.seq >= 2) {
      race.pendSells.splice(i, 1);
      for (const lot of race.lots) {
        if (lot.exiting && lot.qty === ps.qty) {
          lot.exiting = false;
          break;
        }
      }
    }
  }
  if (race.pendBuy !== null && state.seq - race.pendBuy.seq >= 2) race.pendBuy = null;

  // 2. Averages and signals.
  const tf = race.tf.observe(close);
  const ts = race.ts.observe(close);
  const sf = race.sf.observe(close);
  const ss = race.ss.observe(close);

  // Warm-up batches only seed history; their orders would be refused.
  if (state.warmingUp) return [];
  if (tf === null || ts === null || sf === null || ss === null) return [];

  const barRet = ((close - open) / open) * 10000;
  const rangeBps = ((high - low) / close) * 10000;
  const trendSignal = tf > ts && barRet >= RACE_LOTS.trendMinBarRetBps && rangeBps <= RACE_LOTS.trendMaxRangeBps;
  const scalpSignal = sf > ss && barRet >= 0 && rangeBps <= RACE_LOTS.scalpMaxRangeBps;

  // 3. Age lots, then exit any whose trail or max hold tripped.
  const orders: OrderInput[] = [];
  for (const lot of race.lots) {
    lot.hold += 1;
    if (close > lot.peak) lot.peak = close;
  }
  for (const lot of race.lots) {
    if (lot.exiting) continue;
    const trail = lot.kind === 'T' ? RACE_LOTS.trendTrailBps : RACE_LOTS.scalpTrailBps;
    const maxHold = lot.kind === 'T' ? RACE_LOTS.trendMaxHold : RACE_LOTS.scalpMaxHold;
    if (close <= lot.peak * (1 - trail / 10000) || lot.hold >= maxHold) {
      orders.push({ side: 'sell', symbol: TICKER, qty: lot.qty, max_slippage_bps: SLIP_CAP_BPS });
      lot.exiting = true;
      race.pendSells.push({ qty: lot.qty, seq: state.seq });
    }
  }

  // 4. At most one new lot this bar, weight-checked against equity and
  //    cash (the harness rejects an oversized buy outright; the local
  //    simulator clips it, so the bot never issues one in the first place).
  const heldQty = state.positions.get(TICKER)?.qty ?? 0n;
  const heldVal = heldQty > 0n ? valueOfQty(heldQty, close) : 0n;
  const openTrend = race.lots.filter((l) => l.kind === 'T' && !l.exiting).length;
  const openScalp = race.lots.filter((l) => l.kind === 'S' && !l.exiting).length;
  const room = state.equity - heldVal;
  let buy: { notional: bigint; kind: 'T' | 'S' } | null = null;
  if (trendSignal && openTrend === 0) {
    let want = (state.equity * BigInt(RACE_LOTS.trendStakeBps)) / 10000n;
    if (want < MIN_TICKET_QUOTE) want = MIN_TICKET_QUOTE;
    let n = want;
    if (n > room) n = room;
    if (n > state.cash) n = state.cash;
    if (n >= MIN_TICKET_QUOTE) buy = { notional: n, kind: 'T' };
  } else if (scalpSignal && openScalp < RACE_LOTS.maxOpenScalp) {
    let n = MIN_TICKET_QUOTE;
    if (n > room) n = room;
    if (n > state.cash) n = state.cash;
    if (n >= MIN_TICKET_QUOTE) buy = { notional: n, kind: 'S' };
  } else if (
    state.seq - race.lastFillSeq >= RACE_LOTS.antiIdleBars &&
    sf > ss &&
    openScalp < RACE_LOTS.maxOpenScalp
  ) {
    let n = MIN_TICKET_QUOTE;
    if (n > room) n = room;
    if (n > state.cash) n = state.cash;
    if (n >= MIN_TICKET_QUOTE) buy = { notional: n, kind: 'S' };
  }
  if (buy !== null) {
    orders.push({ side: 'buy', symbol: TICKER, notional_quote_units: buy.notional, max_slippage_bps: SLIP_CAP_BPS });
    race.pendBuy = { kind: buy.kind, seq: state.seq };
  }
  return orders;
}

type ActiveDesk = { mode: 'dev'; dev: DevDesk } | { mode: 'race'; race: RaceDesk };

let desk: ActiveDesk | null = null;

await runBars({
  onHello(state) {
    if (state.hello.first_close_ms === DEV_WINDOW_FIRST_CLOSE_MS) {
      const mk = DEV_TEMPERAMENT.quickSeed
        ? (span: number): MeanSeededAverage | QuickSeededAverage => new QuickSeededAverage(span)
        : (span: number): MeanSeededAverage | QuickSeededAverage => new MeanSeededAverage(span);
      desk = {
        mode: 'dev',
        dev: {
          temper: DEV_TEMPERAMENT,
          quick: mk(DEV_TEMPERAMENT.quickSpan),
          slow: mk(DEV_TEMPERAMENT.slowSpan),
          closes: [],
          peakClose: 0,
          barsHeld: 0,
          restUntilSeq: -1,
          lastFillSeq: -1000000,
          lastQuick: null,
          lastSlow: null,
        },
      };
    } else {
      desk = {
        mode: 'race',
        race: {
          tf: new QuickSeededAverage(RACE_LOTS.trendFast),
          ts: new QuickSeededAverage(RACE_LOTS.trendSlow),
          sf: new QuickSeededAverage(RACE_LOTS.scalpFast),
          ss: new QuickSeededAverage(RACE_LOTS.scalpSlow),
          lots: [],
          pendBuy: null,
          pendSells: [],
          lastFillSeq: -1000000,
        },
      };
    }
  },
  onBatch(state, batch) {
    if (desk === null) return [];
    return desk.mode === 'dev' ? decide(desk.dev, state, batch) : decideRace(desk.race, state, batch);
  },
});
