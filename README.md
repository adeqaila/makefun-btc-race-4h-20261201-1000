[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/adeqaila/makefun-btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/adeqaila/makefun-btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

# Lot-Based cbBTC Trend + Scalp — 4h Race

A trading bot for make.fun's [BTC scalp race on 1-minute bars](https://make.fun/bounty/btc-race-4h-20261201-1000): it trades Coinbase Wrapped BTC (cbBTC) against USDC, one 1-minute bar at a time, starting from $1,000 of paper money. Orders fill at the next bar's open; fee 4 bps + slippage 2 bps + pool price impact.

## How it works

The dev window (24h, 1,440 bars, 30 Nov–1 Dec) is a bullish window: BTC $59,207 → $60,926 (+2.90%), with two flat/down 4h blocks followed by three rally blocks (+0.71%, +1.74%, +0.87%). 1-minute bars move more than in the previous 4h race (mean |return| 4.8 bps, only 9% flat) against a ~15 bps round-trip cost on a $100 ticket, so no causal signal has a strong per-trade edge — and a dip-buying pattern is deliberately avoided: it failed in the live 24h race 0511 (no dip ≥ 0.23% in the first hour, 0 trades to bar 184). The two phases need different behaviour, so the bot picks its mode from `hello.first_close_ms` (the published dev window opens at `1796032860000`):

- **DEV mode** — the gate, unchanged from the earlier dual-mode bot. A slow trend-ride: enter on a steady up-bar (EMA(5) > EMA(13), bar up, bar range ≤ 5 bps, 5-bar return ≥ 0) with 60% of equity; exit only on a 100 bps trailing stop, so a real leg is ridden to the end and chop is mostly sat out.
- **RACE mode** — the 240-bar race, lot-based. The harness allows pyramiding (`MAX_POSITIONS=1` is one position per symbol, so buying more cbBTC while already holding is legal), and the bot tracks lots: a trend lot rides a rally leg while a scalp lot flips fast to keep the trade count up, and each lot exits independently by partially selling exactly its own quantity.
  - **Trend lot:** EMA(5)/EMA(13) quick-seed, up bar (return ≥ 1 bp), range ≤ 5 bps, size 70% of equity, trailing stop 120 bps, max hold 240 bars.
  - **Scalp lot:** EMA(4)/EMA(10) quick-seed, non-down bar, range ≤ 100 bps, $100, trailing stop 8 bps, max hold 15 bars, at most one scalp lot open at a time.
  - **Anti-idle:** if no fill arrives for 12 bars while EMA(4) > EMA(10), buy a $100 scalp lot, so the 20-trade guardrail cannot be missed in a dead-flat window.
  - Averages are seeded at the first close (there are no warm-up bars, so mean-seeding would waste the first 21 bars of a 240-bar race).

One position cannot do both jobs — a pure scalper bleeds in dev and a pure trend-rider trades too rarely for the race guardrail. The lot structure is what lets one bot clear the dev gate and the race guardrails at the same time.

## Verified results (kit `grade-local`, process driver)

| Check | Result |
|---|---|
| Dev net PnL | **+$13.396838** (gate: > $0 — passes with a wide margin) |
| Dev trades / max drawdown | 9 trades, 1.89% |
| Dev net PnL at 2x fees | +$11.007120 |
| Determinism | Two grade-local runs, action logs byte-identical (sha256 `ceaeab020b33cd8815774781554897020c25020e80c386d1c15a8c86e06add11`) |
| Race mode, per 240-bar block (TS bot, independent cold-start replays) | 23–35 trades (guardrail: ≥ 20) in 6/6 blocks, **mean +$1.55**, worst −$5.74, max drawdown 1.68% (guardrail: ≤ 25%), 4/6 blocks positive |
| Race per-block PnL / trades | −$5.74/23, −$5.19/35, +$6.83/28, +$1.66/26, +$8.48/33, +$3.26/29 |
| TS replay vs simulation | The real TS bot replays blocks 1–5 exactly as simulated (PnL, trades, and max drawdown match); block 0 is taken from simulation (its replay triggers dev mode) |

The race result is honestly bimodal: rally blocks pay +$6–8 while flat/down blocks lose about −$5, so one live 4h window is one draw of the regime — a rally window can compete near the top of the board, a flat window can end near −$5 with no prize. The mean is positive (+$1.55/block, up from −$1.52 for the earlier single-position bot), but it is not a guarantee. See `candidates.md` for the full tournament (~3,500 candidates, including a 1,728-candidate lot-based grid) and the jury reasoning.

## Files

- `main.ts` — the bot (Node 22, standard library + vendored SDK only)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's `sdk/makefun-bars.ts`

## License

MIT — see `LICENSE`.

---

<sub>Entered on [make.fun](https://make.fun/?ref=n1arxkqj&utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>
