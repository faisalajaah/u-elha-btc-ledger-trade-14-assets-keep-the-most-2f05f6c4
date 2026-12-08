# Strategy

## Goal

Score = final BTC × (1 − worst drawdown). Staying entirely in BTC scores
exactly 1.0, so every altcoin position must earn its keep — and a position
that whipsaws in and out pays the 0.3% fee each way and usually sells a
winner too early. The bot is therefore a slow, patient trend follower: it
buys rarely, holds through noise, and only exits on a genuine trend break.

## What it is not

- Not a Donchian channel breakout (no price-channel entries at all).
- Not a mean-reversion dip bot (it never buys because something fell; it
  only buys strength, and a trigger that never fires would fail the
  one-trade minimum — see the probe below).

## Signals (per asset: ETH, SOL, RAY quoted in BTC)

All prices are handled as exact integers where the rules need them; the
signal math uses floating-point closes, which is fine for ratios.

- **Trend:** fast EMA (8 candles = 2h) vs slow EMA (32 candles = 8h) of
  the close. A buy needs the fast EMA at least 0.15% above the slow EMA,
  on this candle *and* the previous one (a one-candle spike is noise),
  and the move must not already be more than 1.5% extended above the
  slow EMA (no chasing).
- **Momentum:** the 2h momentum only vetoes a buy when clearly negative
  (below −0.5%). The drift on this market is slow (+0.25% per 2h on
  average), so demanding positive 2h momentum would block most of a real
  uptrend. The 8h momentum must not be deeply negative (above −1%).
- **Warmup:** no buys before 32 candles of history per asset (8h).
- **Relative strength** is used for sizing only, not as an entry gate:
  in a correlated uptrend all three assets rise together, and gating on
  "strongest" left the smoothest asset (ETH) unbought while the noisiest
  (RAY) concentrated the book — worse final *and* worse drawdown.

## Entries

- Strongest asset: 30% of total holdings; others: 20%; a very strong
  trend (spread > 0.6%) sizes up to 35%.
- Total alt exposure is capped at 60% soft / 75% hard, counting pending
  buys (their spend is committed) — without that, three buys decided in
  one step each see the same low fraction and the cap is bypassed. The
  cap is soft because a buy is legally at least 20%: once two positions
  have drifted up, the room can fall below 20% and a hard room check
  would lock the third asset out forever.
- No new buys in the final steps (an order decided on the last step
  never fills).
- **Probe (minimum-trade guarantee):** if no trade has filled by step 72
  (18h in), the bot buys 20% of the relatively strongest asset once. An
  entry with no filled trade takes no prize even if it would otherwise
  rank, so the probe is the backstop. It stays armed until a probe buy
  actually fills — a rejected one may be retried.

## Exits

Exits are deliberately slow, with hysteresis calibrated to the practice
window's spread distribution (ETH's fast/slow spread almost never goes
below −0.25%, SOL's below −0.55%, RAY's below −0.75%):

- fast EMA falls 1% below the slow EMA, or
- 2h momentum drops 3%, or
- a 5% trailing stop from the position's peak close.

Any of these sells the whole position (100%). A reference buy-and-hold
(20% of each asset, never sell) scores 1.036e12 on the practice window;
the extra round-trips of eager exits cost more than they save.

## Drawdown guard

The bot keeps its own ledger (BTC balance + positions, mirroring the
harness fill rules: fills at the next candle's open, 0.3% fee) so it can
estimate total holdings and equity. If estimated equity falls 1% below
its peak, new buys pause for 24 steps (6h). The guard is a **pause, not
a liquidation**: forced selling locks in every dip and pays fees on all
positions, while per-position exits already cut losers. It re-arms only
when equity makes a new peak, so a flat BTC balance after a loss does
not pause the bot forever. While equity sits more than 1.5% below its
all-time peak, new buys are also shrunk to 20% and the alt cap to 30%
("stressed mode"), because the score's drawdown is measured from that
all-time peak.

## Determinism

No randomness, no clock, no network, no imports, no environment reads.
The same candle lines always produce the same decisions; the kit grader
runs the bot twice and the action logs match.

## Practice result (kit `grade-local`, `--driver process`)

- Score **1,042,198,186,720 pBTC** (hold baseline: 1,000,000,000,000;
  momentum baseline: 620,892,344,722)
- Final **1.0633 BTC**, worst drawdown **1.984%**, **3 trades**
  (RAY 30% @ step 47, SOL 20% @ step 77, ETH 20% @ step 132), 0 rejected
- Deterministic across the grader's two runs.

The final window (Dec 11–14) is recorded after entries close and cannot
be seen, so nothing here is fitted to a single wiggle: thresholds are set
from the spread/momentum distributions, exits need a genuine break, and
the guard plus stressed mode limit how much a downtrend final can cost.
