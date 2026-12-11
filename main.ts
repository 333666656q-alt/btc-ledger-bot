// BTC Ledger bot: concentrated momentum with drawdown control.
//
// The score is final BTC x (1 - worst drawdown) over a 3-day, 288-step replay
// of ETH/SOL/RAY quoted in BTC, with a 0.3% fee per trade and a 20% minimum
// trade size. With thousands of entries and only three paid places, the bot
// is built for the right tail: it starts fully invested in RAY, the most
// volatile of the three assets, protected by a trailing stop, and after any
// exit it re-enters only the strongest asset on a confirmed momentum signal.
// If nothing ever trades, a minimal round trip near the end keeps the entry
// prize-eligible. See STRATEGY.md for the full description and backtest.
//
// Protocol (agent-fun/btc-ledger/v1), one JSON object per line each way:
//   In:  {"asset":"ETH","t":<close ms>,"open":"...","high":"...","low":"...",
//         "close":"...","volume":"0"}  (prices are pBTC per whole unit)
//   Out: {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
// Orders decided on a candle fill at the next candle's open of the same asset,
// and are rejected when that asset has no candle at the next step. The bot
// mirrors that rule to track its own position: a pending order is known to
// have filled when the asset's next line is exactly one step later.
//
// Deterministic: no randomness, no clock, no network. Prices are read as
// floats for ratio comparisons only; the same input always answers the same.

const STEP_MS = 15 * 60_000;
const ASSETS = ["ETH", "SOL", "RAY"];

// Initial position: all-in on the highest-beta asset, trailing-stop protected.
const START_ASSET = "RAY";
const START_PCT = 100;
const START_TRAIL = 0.05; // exit 5% below the peak close since entry
const START_TRAIL_TIGHT = 0.035; // tighter trail once a big move is banked
const START_LOCK_GAIN = 0.10; // peak gain over entry that engages the tight trail
const START_STOP = 0.06; // exit 6% below the entry fill price

// Trend mode after any exit: hold only the strongest asset, and only while
// its trailing momentum is clearly positive.
const TREND_LOOKBACK = 24; // steps (6 hours)
const TREND_THRESHOLD = 0.03; // trailing return needed to enter
const TREND_MARGIN = 0.03; // challenger must beat incumbent by this to switch
const TREND_TRAIL: Record<string, number> = { ETH: 0.03, SOL: 0.045, RAY: 0.07 };
const TREND_STOP = 0.08;
const COOLDOWN = 4; // steps to wait after an exit before re-entering

// Late in the window, protect what is banked: halve trailing stops and stop
// opening new positions that cannot recover their fees.
const LATE_STEP = 240;
const LATE_FACTOR = 0.5;
const NO_ENTRY_AFTER = 264;
const FALLBACK_STEP = 270; // minimal eligibility trade if nothing traded yet

type Decision = { action: "hold" } | { action: "buy" | "sell"; pct: number };
const HOLD: Decision = { action: "hold" };

interface Candle {
  asset: string;
  step: number;
  open: number;
  close: number;
}

let firstT: number | null = null;
const history = new Map<string, { step: number; close: number }[]>(
  ASSETS.map((a) => [a, []]),
);

let phase: "start" | "initial" | "trend" = "start";
let holding: string | null = null;
let pending: { asset: string; side: "buy" | "sell"; step: number } | null = null;
let traded = false;
let entryClose = 0;
let peakClose = 0;
let lastExitStep = -1_000_000_000;
let fallbackStage = 0;

function buy(c: Candle, pct: number): Decision {
  pending = { asset: c.asset, side: "buy", step: c.step };
  return { action: "buy", pct };
}

function sell(c: Candle): Decision {
  pending = { asset: c.asset, side: "sell", step: c.step };
  return { action: "sell", pct: 100 };
}

/** Settle the pending order against this line: it filled at this candle's
 * open only when this is the asset's very next step; a later line means the
 * asset had no candle at the next step and the order was rejected. */
function updateFills(c: Candle): void {
  if (pending === null || c.asset !== pending.asset) return;
  if (c.step === pending.step + 1) {
    traded = true;
    if (pending.side === "buy") {
      holding = c.asset;
      entryClose = c.open;
      peakClose = c.close;
    } else {
      holding = null;
      lastExitStep = c.step;
    }
    pending = null;
  } else if (c.step > pending.step + 1) {
    pending = null;
  }
}

/** Trailing return of an asset over TREND_LOOKBACK steps. Early in the window
 * the lookback shrinks to the history available (warm start, at least 8
 * steps) and the return is scaled by sqrt(lookback ratio) so the entry
 * threshold means roughly the same thing. Null when history is too short. */
function trailingReturn(asset: string, step: number): number | null {
  const h = history.get(asset);
  if (h === undefined || h.length < 2) return null;
  const cur = h[h.length - 1];
  const lookback = Math.min(TREND_LOOKBACK, step);
  if (lookback < 8) return null;
  const target = step - lookback;
  let base: number | null = null;
  for (let i = h.length - 1; i >= 0; i--) {
    if (h[i].step <= target) {
      base = h[i].close;
      break;
    }
  }
  if (base === null || base <= 0) return null;
  let r = cur.close / base - 1;
  if (lookback < TREND_LOOKBACK) r *= Math.sqrt(TREND_LOOKBACK / lookback);
  return r;
}

function decide(c: Candle): Decision {
  updateFills(c);
  const { asset, step } = c;
  if (pending !== null) return HOLD;

  // Prize eligibility needs at least one filled trade. If nothing has traded
  // and we are flat near the end, do one minimal ETH round trip.
  if (fallbackStage === 1) {
    if (asset === "ETH" && holding === "ETH") {
      fallbackStage = 2;
      return sell(c);
    }
    return HOLD;
  }
  if (
    !traded &&
    holding === null &&
    phase !== "start" &&
    step >= FALLBACK_STEP &&
    asset === "ETH"
  ) {
    fallbackStage = 1;
    return buy(c, 20);
  }

  if (phase === "start") {
    if (asset === START_ASSET) {
      phase = "initial";
      return buy(c, START_PCT);
    }
    if (step > 4) phase = "trend";
    return HOLD;
  }

  if (phase === "initial") {
    if (holding === null) {
      // The opening buy was rejected; fall through to trend mode.
      phase = "trend";
      return HOLD;
    }
    if (asset !== holding) return HOLD;
    peakClose = Math.max(peakClose, c.close);
    // The score multiplies final BTC by (1 - worst drawdown), so once the
    // opening move is up double digits, protect it with a tighter trail
    // instead of giving back the full 5% before exiting.
    const banked =
      entryClose > 0 && peakClose >= entryClose * (1 + START_LOCK_GAIN);
    const baseTrail = banked ? START_TRAIL_TIGHT : START_TRAIL;
    const trail = step >= LATE_STEP ? baseTrail * LATE_FACTOR : baseTrail;
    const stopHit =
      (peakClose > 0 && c.close < peakClose * (1 - trail)) ||
      (entryClose > 0 && c.close < entryClose * (1 - START_STOP));
    if (stopHit) {
      phase = "trend";
      return sell(c);
    }
    return HOLD;
  }

  // Trend phase.
  if (holding !== null) {
    if (asset !== holding) return HOLD;
    peakClose = Math.max(peakClose, c.close);
    const baseTrail = TREND_TRAIL[holding] ?? 0.05;
    const trail = step >= LATE_STEP ? baseTrail * LATE_FACTOR : baseTrail;
    if (peakClose > 0 && c.close < peakClose * (1 - trail)) return sell(c);
    if (entryClose > 0 && c.close < entryClose * (1 - TREND_STOP)) return sell(c);
    if (step < NO_ENTRY_AFTER) {
      const mine = trailingReturn(holding, step);
      let bestOther: number | null = null;
      for (const a of ASSETS) {
        if (a === holding) continue;
        const r = trailingReturn(a, step);
        if (r !== null && (bestOther === null || r > bestOther)) bestOther = r;
      }
      if (
        mine !== null &&
        bestOther !== null &&
        bestOther > mine + TREND_MARGIN &&
        bestOther > TREND_THRESHOLD
      ) {
        return sell(c);
      }
    }
    return HOLD;
  }

  if (step >= NO_ENTRY_AFTER) return HOLD;
  if (step - lastExitStep < COOLDOWN) return HOLD;
  const mine = trailingReturn(asset, step);
  if (mine === null || mine < TREND_THRESHOLD) return HOLD;
  for (const a of ASSETS) {
    if (a === asset) continue;
    const r = trailingReturn(a, step);
    if (r !== null && r > mine) return HOLD; // only the strongest asset
  }
  return buy(c, 100);
}

function parseLine(line: string): Candle | null {
  let v: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    v = JSON.parse(line);
  } catch {
    return null;
  }
  if (v === null || typeof v !== "object") return null;
  const { asset, t, open, close } = v;
  if (typeof asset !== "string" || !ASSETS.includes(asset)) return null;
  if (!Number.isSafeInteger(t)) return null;
  if (typeof open !== "string" || typeof close !== "string") return null;
  if (!/^[0-9]{1,20}$/.test(open) || !/^[0-9]{1,20}$/.test(close)) return null;
  if (firstT === null) firstT = t as number;
  const step = Math.round(((t as number) - firstT) / STEP_MS);
  return { asset, step, open: Number(open), close: Number(close) };
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString("utf8");
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString("utf8");
}

for await (const line of stdinLines()) {
  const candle = parseLine(line);
  let decision: Decision = HOLD;
  if (candle !== null) {
    history.get(candle.asset)!.push({ step: candle.step, close: candle.close });
    decision = decide(candle);
  }
  if (!process.stdout.write(`${JSON.stringify(decision)}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once("drain", resolve));
  }
}
