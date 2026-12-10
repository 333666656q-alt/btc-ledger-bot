# Strategy

## The game

The bot starts with 1 BTC of paper money and trades ETH, SOL and RAY quoted
in BTC over 288 fifteen-minute steps (3 days). Every trade pays a 0.3% fee,
every order is at least 20% of total holdings, orders fill at the next
candle's open, and any position left at the end is sold at the last close
with the same fee. The score is

    score = final BTC x (1 - worst drawdown)

where the drawdown is measured on the equity curve at step closes. An entry
with no filled trade ranks below every entry that traded and takes no prize.
Only the top three of several thousand entries are paid.

## Why this shape

A defensive bot (one minimal trade, otherwise hold BTC) scores about 0.9976
almost regardless of the market: it can only place if nearly the whole field
loses money, and even then it must beat thousands of similar minimal bots.
The paid places are decided in the right tail, so the bot is built to capture
a large move in the most volatile asset while keeping the drawdown term from
giving the gains back:

1. **Start all-in on RAY.** RAY/BTC is by far the most volatile of the three
   pairs, so a concentrated RAY position has the fattest right tail. The bot
   buys 100% on RAY's first candle. Waiting for a trend signal first would
   miss the opening leg of exactly the rallies that win.
2. **Trailing stop, not a target.** The position exits when the close falls
   5% below the peak close since entry, or 6% below the entry price. There
   is no take-profit: in a tournament the upside must be allowed to run.
3. **Trend mode after any exit.** Flat, the bot buys 100% of the strongest
   asset only when its trailing 24-step (6h) return exceeds +3% and beats
   the other two; it switches only when a challenger leads the incumbent by
   more than 3 percentage points. Exits are per-asset trailing stops
   (ETH 3%, SOL 4.5%, RAY 7%, scaled to each pair's volatility) or an 8%
   hard stop, with a 4-step cooldown before re-entry. Early in the window
   the lookback shrinks to the history available (warm start, minimum 8
   steps) with the return scaled by the square root of the lookback ratio,
   so the bot is not blind for the first six hours.
4. **Late-window protection.** From step 240 the trailing stops halve, and
   no new position opens after step 264: a late entry cannot recover its
   fees and only adds drawdown risk against a banked score.
5. **Eligibility fallback.** If nothing has traded by step 270 and the bot
   is flat, it makes one minimal 20% ETH round trip so the entry counts.

The bot mirrors the ledger's fill rule to track its own position: an order
decided on a candle fills at the next candle's open of the same asset, and
is rejected when that asset has no candle at the next step. It is fully
deterministic — no randomness, no clock, no network.

## Backtest

Parameters were chosen on 400 days of 15-minute Coinbase candles
(BTC/ETH/SOL/RAY vs USD, quoted in BTC the same way the harness quotes them),
scored on 328 rolling 3-day windows with the exact fee, fill and drawdown
rules. Selected results (score = final BTC x (1 - worst drawdown)):

| strategy | median | P(score > 1.03) | P(score > 1.06) | P(score > 1.10) | max |
|---|---|---|---|---|---|
| minimal trade, hold BTC | 0.998 | 0.000 | 0.000 | 0.000 | 1.000 |
| buy & hold RAY 100% | 0.940 | 0.067 | 0.037 | 0.024 | 1.464 |
| momentum rotation (48-step) | 0.959 | 0.020 | 0.010 | 0.005 | 1.457 |
| dip-buy with trailing exit | 0.998 | 0.034 | 0.015 | 0.006 | 1.180 |
| **this bot** | 0.940 | 0.064 | 0.030 | 0.018 | 1.465 |

Frequent trading loses to the 0.3% fee and whipsaw (momentum rotation's
median is far below holding BTC), and dip-buying caps its own upside. The
chosen design keeps buy-and-hold RAY's right tail while the stops and trend
re-entries cut the worst paths and give second chances after a stop-out.
The median is deliberately sacrificed: with three paid places among
thousands of entries, only the tail matters.
