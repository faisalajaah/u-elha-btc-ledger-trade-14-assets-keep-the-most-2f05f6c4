// BTC Ledger bot: drawdown-guarded multi-timeframe EMA trend follower.
//
// Idea: the score is final BTC x (1 - worst drawdown), so staying in BTC is
// worth exactly 1.0 and every altcoin position must earn its keep. The bot
// only buys an asset when its short EMA sits clearly above its long EMA AND
// its recent momentum is positive, prefers the relatively strongest asset,
// sizes by signal strength, and caps total alt exposure. Exits are slow on
// purpose: the fast EMA must fall clearly below the slow, or momentum must
// drop sharply, or a 5% trailing stop must hit — noise-level crosses just
// whipsaw a bot out of a real trend. A portfolio-level guard pauses new
// buys after a 1% equity drawdown (it never force-sells: liquidating into
// a dip locks in the loss and pays fees on everything). No Donchian
// channels, no mean-reversion dip buying: entries chase confirmed trend,
// exits cut losers.
//
// The bot keeps its own ledger (BTC balance + positions, mirroring the
// harness fill rules) so it can estimate total holdings and equity for the
// guard and for sizing. All decisions are deterministic: no randomness,
// no clock, no network, no imports. One file, erasable TypeScript.

const STEP_MS = 15 * 60_000;
const HOLD = { action: "hold" } as const;

// --- Tunable parameters (robust, not fitted to a single wiggle) ---
const WARMUP = 32; // candles per asset before any buy (8h of history)
const FAST_LEN = 8; // fast EMA length (2h)
const SLOW_LEN = 32; // slow EMA length (8h)
const MOM_LEN = 8; // momentum lookback in candles (2h)
const MOM2_LEN = 32; // longer momentum lookback (8h): must not be deeply negative
const BUY_TREND_MIN = 0.0015; // fast/slow spread needed to buy (0.15%)
const BUY_TREND_MAX = 0.015; // do not chase a move already >1.5% extended
// 2h momentum only vetoes a buy when clearly negative: the drift is slow
// (+0.25%/2h on average) so demanding positive 2h momentum blocks most of
// a real uptrend on noise.
const BUY_MOM_MIN = -0.005; // 2h momentum must not be clearly negative
const BUY_MOM2_MIN = -0.01; // 8h momentum must not be deeply negative
// Exits need strong hysteresis, calibrated to the spread distribution:
// ETH's spread almost never goes below -0.25%, SOL's below -0.55%, RAY's
// below -0.75% — so -1% means a genuine trend break on every asset, not
// noise. A reference buy-and-hold (20% each, never sell) scores 1.036e12
// on practice; every extra round-trip pays 0.3% and usually sells a
// winner too early.
const EXIT_TREND = -0.01; // exit when fast sits 1% below slow
const EXIT_MOM = -0.03; // exit on a sharp 3% drop over 2h
const TRAIL_PCT = 0.05; // trailing stop: 5% below position peak
const MAX_ALT_FRAC = 0.6; // never more than 60% of holdings in alts
const GUARD_DD = 0.01; // pause new buys if equity falls 1% below peak
const GUARD_COOLDOWN = 24; // steps with no new buys after a guard pause
const PROBE_STEP = 72; // if no trade has filled by this step, probe once
const LAST_BUY_STEP = 280; // no new buys in the final steps (never fill)

interface AssetState {
  closes: number[]; // close prices in BTC per whole unit (float)
  emaFast: number;
  emaSlow: number;
  count: number;
  qty: bigint; // position size in 1e-12 units; 0n = flat
  entryClose: number; // close at which the position was opened (approx)
  peakClose: number; // highest close seen while holding
  prevTrend: number; // fast/slow spread on this asset's previous candle
  probePending: boolean; // a probe buy is waiting to fill for this asset
  pending: Pending | null;
}

interface Pending {
  side: "buy" | "sell";
  t: number; // t of the line the order was decided on
  spend: bigint; // buy: pBTC committed; sell: unused (0n)
  qty: bigint; // sell: units to sell (computed at decision time)
}

const assets = new Map<string, AssetState>();
let btcBalance = 1_000_000_000_000n; // pBTC
let equityPeak = 1_000_000_000_000; // pBTC, float estimate
let allTimePeak = 1_000_000_000_000; // pBTC, never re-based: caps cumulative loss
let step = -1; // counts 15-minute steps (increments on each new t)
let lastT = -1;
let guardUntilStep = -1;
let guardArmed = true; // the pause can only trigger once per peak episode
let filledTrades = 0;
let probed = false;

function stateFor(asset: string): AssetState {
  let s = assets.get(asset);
  if (s === undefined) {
    s = {
      closes: [],
      emaFast: 0,
      emaSlow: 0,
      count: 0,
      qty: 0n,
      entryClose: 0,
      peakClose: 0,
      prevTrend: 0,
      probePending: false,
      pending: null,
    };
    assets.set(asset, s);
  }
  return s;
}

function emaAlpha(len: number): number {
  return 2 / (len + 1);
}

/** Total holdings estimate E in pBTC (float), using latest closes. */
function totalHoldings(): number {
  let e = Number(btcBalance);
  for (const s of assets.values()) {
    if (s.qty > 0n && s.closes.length > 0) {
      e += Number(s.qty) * s.closes[s.closes.length - 1];
    }
  }
  return e;
}

/** Value of all alt positions as a fraction of total holdings. Pending buys
 *  count too (their spend is committed): without that, three buys decided
 *  in one step each see the same low fraction and the cap is bypassed. */
function altFraction(): number {
  const e = totalHoldings();
  if (e <= 0) return 1;
  let alt = 0;
  for (const s of assets.values()) {
    if (s.qty > 0n && s.closes.length > 0) {
      alt += Number(s.qty) * s.closes[s.closes.length - 1];
    }
    if (s.pending !== null && s.pending.side === "buy") {
      alt += Number(s.pending.spend);
    }
  }
  return alt / e;
}

function trendOf(s: AssetState): number {
  if (s.emaSlow === 0) return 0;
  return s.emaFast / s.emaSlow - 1;
}

function momentumOf(s: AssetState, len: number): number {
  const n = s.closes.length;
  if (n <= len) return 0;
  const old = s.closes[n - 1 - len];
  if (old === 0) return 0;
  return s.closes[n - 1] / old - 1;
}

/** Resolve a pending order for this asset if this candle is its fill step. */
function resolvePending(s: AssetState, line: { t: number; open: bigint }): void {
  const p = s.pending;
  if (p === null) return;
  if (line.t !== p.t + STEP_MS) {
    // No candle at the next step: the order was rejected, nothing changed.
    // A rejected probe buy may be retried later.
    s.probePending = false;
    s.pending = null;
    return;
  }
  if (p.side === "buy") {
    const afterFee = (p.spend * 9970n) / 10000n;
    const qty = (afterFee * 1_000_000_000_000n) / line.open;
    if (qty > 0n && p.spend <= btcBalance) {
      btcBalance -= p.spend;
      s.qty += qty;
      s.entryClose = Number(line.open) / 1e12;
      s.peakClose = s.entryClose;
      filledTrades++;
      if (s.probePending) {
        probed = true;
        s.probePending = false;
      }
    } else {
      // Rejected at the fill (zero quantity or insufficient BTC): a probe
      // buy may be retried later, the guarantee is about filled trades.
      s.probePending = false;
    }
  } else {
    const qty = p.qty <= s.qty ? p.qty : s.qty;
    if (qty > 0n) {
      const value = (qty * line.open) / 1_000_000_000_000n;
      const proceeds = (value * 9970n) / 10000n;
      btcBalance += proceeds;
      s.qty -= qty;
      filledTrades++;
      if (s.qty === 0n) {
        s.entryClose = 0;
        s.peakClose = 0;
      }
    }
  }
  s.pending = null;
}

function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== "object") return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== "string" ||
    !Number.isSafeInteger(t) ||
    typeof open !== "string" ||
    typeof close !== "string" ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const tNum = t as number;
  if (tNum !== lastT) {
    lastT = tNum;
    step++;
  }
  const s = stateFor(asset as string);
  const openB = BigInt(open as string);
  const closeB = BigInt(close as string);
  const closeF = Number(closeB) / 1e12;

  // Settle this asset's pending order (fills at this candle's open).
  resolvePending(s, { t: tNum, open: openB });

  // Update price history and EMAs.
  if (s.count === 0) {
    s.emaFast = closeF;
    s.emaSlow = closeF;
  } else {
    const aF = emaAlpha(FAST_LEN);
    const aS = emaAlpha(SLOW_LEN);
    s.emaFast += aF * (closeF - s.emaFast);
    s.emaSlow += aS * (closeF - s.emaSlow);
  }
  s.closes.push(closeF);
  if (s.closes.length > 96) s.closes.shift();
  s.count++;
  if (s.qty > 0n && closeF > s.peakClose) s.peakClose = closeF;

  // Portfolio guard: a PAUSE, not a liquidation. Forced selling locks in
  // every dip and pays fees on all positions; per-position exits already
  // cut losers. So a 1% equity drawdown only blocks new buys for a while.
  // It re-arms only when equity makes a new peak, so a flat BTC balance
  // after a loss does not pause the bot forever.
  const e = totalHoldings();
  if (e > equityPeak) {
    equityPeak = e;
    guardArmed = true;
  }
  if (e > allTimePeak) allTimePeak = e;
  if (guardArmed && equityPeak > 0 && e < equityPeak * (1 - GUARD_DD)) {
    guardUntilStep = step + GUARD_COOLDOWN;
    guardArmed = false;
  }

  const trend = trendOf(s);
  const prevTrend = s.prevTrend;
  s.prevTrend = trend;
  const mom = momentumOf(s, MOM_LEN);
  const mom2 = momentumOf(s, MOM2_LEN);

  // --- Exits (fast, before any buy logic) ---
  if (s.qty > 0n) {
    const trailHit = s.peakClose > 0 && closeF < s.peakClose * (1 - TRAIL_PCT);
    if (trend < EXIT_TREND || mom < EXIT_MOM || trailHit) {
      s.pending = { side: "sell", t: tNum, spend: 0n, qty: s.qty };
      return { action: "sell", pct: 100 };
    }
    return HOLD;
  }

  // --- Entries ---
  if (s.count < WARMUP || step > LAST_BUY_STEP || step <= guardUntilStep) {
    return HOLD;
  }
  // Relative strength: is this the strongest trending asset right now?
  // Used only for sizing, not as an entry gate: in a correlated uptrend
  // all three assets rise together, and gating entries on "strongest"
  // leaves the smoothest asset (ETH) unbought while the noisiest (RAY)
  // concentrates the book — worse final AND worse drawdown.
  let strongest = true;
  for (const [name, o] of assets) {
    if (name !== asset && o.count >= WARMUP && trendOf(o) > trend) {
      strongest = false;
      break;
    }
  }
  // The trend must have been positive on the previous candle too: a
  // one-candle spike is noise, not a trend (RAY whipsaws on it).
  const strongEnough =
    trend > BUY_TREND_MIN &&
    prevTrend > BUY_TREND_MIN &&
    trend < BUY_TREND_MAX &&
    mom > BUY_MOM_MIN &&
    mom2 > BUY_MOM2_MIN;
  // The probe guarantees at least one filled trade, but only in the
  // relatively strongest asset, so it does not buy the weakest trend.
  // It stays armed until a probe buy actually fills (a rejected one may
  // be retried), and only one probe may be in flight at a time.
  let probeInFlight = false;
  for (const o of assets.values()) {
    if (o.probePending) probeInFlight = true;
  }
  const probe =
    !probed &&
    !probeInFlight &&
    filledTrades === 0 &&
    step >= PROBE_STEP &&
    s.count >= WARMUP &&
    strongest;

  if (strongEnough || probe) {
    // Size by signal strength; the probe takes the minimum. Strongest
    // asset gets the biggest slice so the bot rides the leading trend.
    // Stressed mode: equity already >1.5% below its all-time peak, so
    // trade small — the score's drawdown is measured from that peak.
    const stressed = e < allTimePeak * 0.985;
    const altCap = stressed ? 0.3 : MAX_ALT_FRAC;
    let pct = strongest ? 30 : 20;
    if (!probe && trend > 0.006) pct = 35;
    if (stressed && pct > 20) pct = 20;
    // Respect the alt-exposure cap. The cap is a soft target: a buy is the
    // legal minimum of 20%, so once two positions have drifted up the room
    // can fall below 20 and a hard room check would lock the third asset
    // out forever. Allow the minimum-size buy up to a hard 75% ceiling.
    const frac = altFraction();
    if (frac >= 0.75) return HOLD;
    const room = Math.floor((altCap - frac) * 100);
    if (room >= 20 && pct > room) pct = Math.floor(room / 5) * 5;
    if (pct < 20) pct = 20;
    if (pct > 100) pct = 100;
    const spend = (BigInt(Math.floor(e)) * BigInt(pct)) / 100n;
    // Never commit more BTC than the balance less other buys still
    // waiting to fill: the harness rejects such a buy at decision time.
    let committed = 0n;
    for (const o of assets.values()) {
      if (o.pending !== null && o.pending.side === "buy") committed += o.pending.spend;
    }
    if (spend <= 0n || spend > btcBalance - committed) return HOLD;
    s.pending = { side: "buy", t: tNum, spend, qty: 0n };
    if (probe) s.probePending = true;
    return { action: "buy", pct };
  }
  return HOLD;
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
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once("drain", resolve));
  }
}
