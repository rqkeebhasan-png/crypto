import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};

const BINANCE_DATA_BASE = "https://data-api.binance.vision";
const BINANCE_FUTURES_BASE = "https://fapi.binance.com";
const OKX_BASE = "https://www.okx.com";

const STABLE_OR_EXCLUDED = new Set([
  "USDC",
  "FDUSD",
  "TUSD",
  "USDP",
  "DAI",
  "BUSD",
  "EUR",
  "EURI",
  "AEUR",
  "RLUSD",
  "USD1",
  "USDE",
  "BFUSD",
  "XUSD",
  "PAXG",
  "WBTC",
  "WBETH",
  "STETH",
  "USTC",
  "TRIBE",
]);

interface Candle {
  openTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

interface Ticker24h {
  symbol: string;
  baseAsset: string;
  lastPrice: number;
  priceChangePct: number;
  quoteVolume: number;
  highPrice: number;
  lowPrice: number;
  volatilityPct: number;
  fundingRate: number | null;
}

interface StrategyConfig {
  min_24h_volume_usd: number;
  min_price_change_abs_pct: number;
  min_score_to_signal: number;
  pro_score_threshold: number;
  min_rr_ratio: number;
  max_sl_pct: number;
  max_active_signals: number;
  default_portfolio_risk_pct: number;
  scalp_expiry_hours: number;
  swing_expiry_hours: number;
  allow_weekend_signals: boolean;
  allow_defensive_signals: boolean;
  enabled_strategies: string[];
}

interface ActiveSignalRow {
  id: string;
  symbol: string;
  entry_price: number;
  take_profit_price: number;
  stop_loss_price: number;
  high_price_seen: number;
  low_price_seen: number;
  target_pct: number;
  risk_pct: number;
  expires_at: string;
}

interface CandidateSetup {
  symbol: string;
  base_asset: string;
  strategy: "CRT_SCALP" | "SESSION_FVG" | "SWING_FIB_FVG" | "PUMP_INTEL";
  timeframe: string;
  entry_price: number;
  take_profit_price: number;
  stop_loss_price: number;
  target_pct: number;
  risk_pct: number;
  rr_ratio: number;
  score: number;
  reasons: Record<string, unknown>;
}

const DEFAULT_CONFIG: StrategyConfig = {
  min_24h_volume_usd: 1_000_000,
  min_price_change_abs_pct: 3.0,
  min_score_to_signal: 68,
  pro_score_threshold: 75,
  min_rr_ratio: 1.4,
  max_sl_pct: 8.0,
  max_active_signals: 12,
  default_portfolio_risk_pct: 2.0,
  scalp_expiry_hours: 24,
  swing_expiry_hours: 120,
  allow_weekend_signals: true,
  allow_defensive_signals: false,
  enabled_strategies: [
    "CRT_SCALP",
    "SESSION_FVG",
    "SWING_FIB_FVG",
    "PUMP_INTEL",
  ],
};

function roundPrice(p: number): number {
  if (p >= 1000) return Number(p.toFixed(2));
  if (p >= 10) return Number(p.toFixed(4));
  if (p >= 1) return Number(p.toFixed(5));
  if (p >= 0.01) return Number(p.toFixed(6));
  if (p >= 0.0001) return Number(p.toFixed(7));
  return Number(p.toFixed(8));
}

function getSessionInfo(now = new Date()): {
  sessionName: string;
  isWeekend: boolean;
  isSunday: boolean;
  bdtHour: number;
} {
  // BDT = UTC + 6
  const bdtMs = now.getTime() + 6 * 60 * 60 * 1000;
  const bdtDate = new Date(bdtMs);
  const bdtHour = bdtDate.getUTCHours() + bdtDate.getUTCMinutes() / 60;
  const day = bdtDate.getUTCDay(); // 0 = Sun, 6 = Sat

  let sessionName = "OFF_HOURS";
  if (bdtHour >= 7 && bdtHour < 16) {
    sessionName = "ASIA";
  } else if (bdtHour >= 17.5 && bdtHour <= 23.5) {
    sessionName = "NEW_YORK";
  }
  return {
    sessionName,
    isWeekend: day === 0 || day === 6,
    isSunday: day === 0,
    bdtHour: Number(bdtHour.toFixed(2)),
  };
}

async function fetchJson(url: string, timeoutMs = 8000): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { "User-Agent": "CryptoSignalBot/1.0" },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} for ${url}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function isExcludedBase(base: string): boolean {
  if (STABLE_OR_EXCLUDED.has(base)) return true;
  if (
    base.endsWith("UP") ||
    base.endsWith("DOWN") ||
    base.endsWith("BULL") ||
    base.endsWith("BEAR")
  ) {
    return true;
  }
  return false;
}

async function fetchAllTickers(): Promise<{
  tickers: Ticker24h[];
  source: "binance" | "okx";
}> {
  // Primary: Binance public data mirror (globally accessible)
  try {
    const raw = (await fetchJson(`${BINANCE_DATA_BASE}/api/v3/ticker/24hr`, 10000)) as Array<
      Record<string, string>
    >;
    const tickers: Ticker24h[] = [];
    for (const row of raw) {
      const symbol = row.symbol || "";
      if (!symbol.endsWith("USDT")) continue;
      const baseAsset = symbol.slice(0, -4);
      if (!baseAsset || isExcludedBase(baseAsset)) continue;

      const lastPrice = parseFloat(row.lastPrice);
      const quoteVolume = parseFloat(row.quoteVolume);
      const highPrice = parseFloat(row.highPrice);
      const lowPrice = parseFloat(row.lowPrice);
      const priceChangePct = parseFloat(row.priceChangePercent);

      if (
        !Number.isFinite(lastPrice) ||
        lastPrice <= 0 ||
        !Number.isFinite(quoteVolume) ||
        lowPrice <= 0
      ) {
        continue;
      }

      const volatilityPct = ((highPrice - lowPrice) / lowPrice) * 100;
      tickers.push({
        symbol,
        baseAsset,
        lastPrice,
        priceChangePct,
        quoteVolume,
        highPrice,
        lowPrice,
        volatilityPct,
        fundingRate: null,
      });
    }
    if (tickers.length > 50) {
      // Optionally enrich funding rates from Binance futures API (non-blocking)
      try {
        const fundingRaw = (await fetchJson(
          `${BINANCE_FUTURES_BASE}/fapi/v1/premiumIndex`,
          5000,
        )) as Array<Record<string, string>>;
        const fundingMap = new Map<string, number>();
        for (const f of fundingRaw) {
          if (f.symbol && f.lastFundingRate !== undefined) {
            const val = parseFloat(f.lastFundingRate);
            if (Number.isFinite(val)) fundingMap.set(f.symbol, val);
          }
        }
        for (const t of tickers) {
          const fr = fundingMap.get(t.symbol);
          if (fr !== undefined) t.fundingRate = fr;
        }
      } catch {
        // Funding rate is optional enrichment; ignore if unavailable
      }
      return { tickers, source: "binance" };
    }
  } catch {
    // Fallback to OKX
  }

  const okxRaw = (await fetchJson(
    `${OKX_BASE}/api/v5/market/tickers?instType=SPOT`,
    10000,
  )) as { data?: Array<Record<string, string>> };

  const tickers: Ticker24h[] = [];
  for (const row of okxRaw.data || []) {
    const instId = row.instId || "";
    if (!instId.endsWith("-USDT")) continue;
    const baseAsset = instId.slice(0, -5);
    if (!baseAsset || isExcludedBase(baseAsset)) continue;
    const symbol = `${baseAsset}USDT`;

    const lastPrice = parseFloat(row.last);
    const open24h = parseFloat(row.open24h);
    const highPrice = parseFloat(row.high24h);
    const lowPrice = parseFloat(row.low24h);
    const quoteVolume = parseFloat(row.volCcy24h);
    if (!lastPrice || !open24h || !lowPrice || !quoteVolume) continue;

    const priceChangePct = ((lastPrice - open24h) / open24h) * 100;
    const volatilityPct = ((highPrice - lowPrice) / lowPrice) * 100;
    tickers.push({
      symbol,
      baseAsset,
      lastPrice,
      priceChangePct,
      quoteVolume,
      highPrice,
      lowPrice,
      volatilityPct,
      fundingRate: null,
    });
  }
  return { tickers, source: "okx" };
}

async function fetchLivePrices(
  symbols: string[],
  source: "binance" | "okx",
): Promise<Map<string, number>> {
  const prices = new Map<string, number>();
  if (symbols.length === 0) return prices;

  if (source === "binance") {
    try {
      const encoded = encodeURIComponent(JSON.stringify(symbols));
      const raw = (await fetchJson(
        `${BINANCE_DATA_BASE}/api/v3/ticker/price?symbols=${encoded}`,
        8000,
      )) as Array<{ symbol: string; price: string }>;
      for (const row of raw) {
        const p = parseFloat(row.price);
        if (Number.isFinite(p) && p > 0) prices.set(row.symbol, p);
      }
      if (prices.size > 0) return prices;
    } catch {
      // fall through to all tickers
    }
  }

  // Fallback: fetch all tickers once
  const { tickers } = await fetchAllTickers();
  const wanted = new Set(symbols);
  for (const t of tickers) {
    if (wanted.has(t.symbol)) prices.set(t.symbol, t.lastPrice);
  }
  return prices;
}

const OKX_BAR_MAP: Record<string, string> = {
  "15m": "15m",
  "1h": "1H",
  "4h": "4H",
  "1d": "1D",
  "1w": "1W",
  "1M": "1M",
};

async function fetchKlines(
  symbol: string,
  interval: string,
  limit: number,
  source: "binance" | "okx",
): Promise<Candle[]> {
  if (source === "binance") {
    const raw = (await fetchJson(
      `${BINANCE_DATA_BASE}/api/v3/klines?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&limit=${encodeURIComponent(String(limit))}`,
      8000,
    )) as Array<Array<string | number>>;
    return raw.map((c) => ({
      openTime: Number(c[0]),
      open: parseFloat(String(c[1])),
      high: parseFloat(String(c[2])),
      low: parseFloat(String(c[3])),
      close: parseFloat(String(c[4])),
      volume: parseFloat(String(c[5])),
    }));
  }

  const base = symbol.slice(0, -4);
  const instId = `${base}-USDT`;
  const bar = OKX_BAR_MAP[interval] || "1H";
  const raw = (await fetchJson(
    `${OKX_BASE}/api/v5/market/candles?instId=${encodeURIComponent(instId)}&bar=${encodeURIComponent(bar)}&limit=${encodeURIComponent(String(limit))}`,
    8000,
  )) as { data?: Array<Array<string>> };
  return (raw.data || [])
    .map((c) => ({
      openTime: Number(c[0]),
      open: parseFloat(c[1]),
      high: parseFloat(c[2]),
      low: parseFloat(c[3]),
      close: parseFloat(c[4]),
      volume: parseFloat(c[5]),
    }))
    .reverse();
}

function calcEMA(values: number[], period: number): number[] {
  if (values.length === 0) return [];
  const k = 2 / (period + 1);
  const ema: number[] = [values[0]];
  for (let i = 1; i < values.length; i++) {
    ema.push(values[i] * k + ema[i - 1] * (1 - k));
  }
  return ema;
}

function calcRSI(values: number[], period = 14): number {
  if (values.length <= period) return 50;
  let gains = 0;
  let losses = 0;
  for (let i = values.length - period; i < values.length; i++) {
    const diff = values[i] - values[i - 1];
    if (diff >= 0) gains += diff;
    else losses += Math.abs(diff);
  }
  if (losses === 0) return 100;
  const rs = gains / losses;
  return 100 - 100 / (1 + rs);
}

function evaluateTrend(candles: Candle[]): "BULLISH" | "BEARISH" | "NEUTRAL" {
  if (candles.length < 15) return "NEUTRAL";
  const closes = candles.map((c) => c.close);
  const fastPeriod = Math.min(9, Math.max(4, Math.floor(closes.length / 4)));
  const slowPeriod = Math.min(21, Math.max(8, Math.floor(closes.length / 2)));
  const fast = calcEMA(closes, fastPeriod);
  const slow = calcEMA(closes, slowPeriod);

  const lastFast = fast[fast.length - 1];
  const lastSlow = slow[slow.length - 1];
  const prevFast = fast[Math.max(0, fast.length - 4)];
  const lastClose = closes[closes.length - 1];

  const recentHigh = Math.max(...candles.slice(-10).map((c) => c.high));
  const recentLow = Math.min(...candles.slice(-10).map((c) => c.low));
  const mid = (recentHigh + recentLow) / 2;

  let points = 0;
  if (lastFast > lastSlow) points += 1;
  else if (lastFast < lastSlow) points -= 1;

  if (lastClose > mid) points += 1;
  else if (lastClose < mid) points -= 1;

  if (lastFast > prevFast) points += 1;
  else if (lastFast < prevFast) points -= 1;

  if (points >= 2) return "BULLISH";
  if (points <= -2) return "BEARISH";
  return "NEUTRAL";
}

async function analyzeBtcMtf(source: "binance" | "okx"): Promise<{
  trends: Record<string, "BULLISH" | "BEARISH" | "NEUTRAL">;
  mode: "ATTACKING" | "SIDEWAYS" | "DEFENSIVE";
}> {
  const intervals = ["15m", "1h", "4h", "1d", "1w", "1M"];
  const weights: Record<string, number> = {
    "15m": 1,
    "1h": 1.5,
    "4h": 2,
    "1d": 2.5,
    "1w": 2,
    "1M": 1,
  };
  const trends: Record<string, "BULLISH" | "BEARISH" | "NEUTRAL"> = {};

  const results = await Promise.allSettled(
    intervals.map((tf) => fetchKlines("BTCUSDT", tf, 45, source)),
  );

  let weightedScore = 0;
  let totalWeight = 0;
  for (let i = 0; i < intervals.length; i++) {
    const tf = intervals[i];
    const r = results[i];
    const trend = r.status === "fulfilled" ? evaluateTrend(r.value) : "NEUTRAL";
    trends[tf] = trend;
    const w = weights[tf];
    totalWeight += w;
    if (trend === "BULLISH") weightedScore += w;
    else if (trend === "BEARISH") weightedScore -= w;
  }

  const ratio = totalWeight > 0 ? weightedScore / totalWeight : 0;
  let mode: "ATTACKING" | "SIDEWAYS" | "DEFENSIVE" = "SIDEWAYS";
  if (ratio >= 0.25) mode = "ATTACKING";
  else if (ratio <= -0.3) mode = "DEFENSIVE";

  return { trends, mode };
}

interface SwingInfo {
  swingHigh: number;
  swingLow: number;
  fibRetrace: number; // 0 = at high, 1 = at low, >=0.5 = discount zone
  inDiscount: boolean;
  inDeepDiscount: boolean;
}

function getSwingInfo(candles: Candle[], lookback = 36): SwingInfo {
  const slice = candles.slice(-lookback);
  const swingHigh = Math.max(...slice.map((c) => c.high));
  const swingLow = Math.min(...slice.map((c) => c.low));
  const lastClose = slice[slice.length - 1].close;
  const range = swingHigh - swingLow;
  const fibRetrace = range > 0 ? (swingHigh - lastClose) / range : 0.5;
  return {
    swingHigh,
    swingLow,
    fibRetrace,
    inDiscount: fibRetrace >= 0.5,
    inDeepDiscount: fibRetrace >= 0.72,
  };
}

interface FvgZone {
  bottom: number;
  top: number;
  mid: number;
  index: number;
  tapped: boolean;
  valid: boolean;
}

function findBullishFVGs(candles: Candle[]): FvgZone[] {
  const zones: FvgZone[] = [];
  if (candles.length < 5) return zones;
  const current = candles[candles.length - 1].close;

  for (let i = 2; i < candles.length - 1; i++) {
    const c1 = candles[i - 2];
    const c2 = candles[i - 1];
    const c3 = candles[i];

    // Bullish Fair Value Gap: 1st candle high < 3rd candle low
    if (c3.low > c1.high && c2.close > c2.open) {
      const gapPct = ((c3.low - c1.high) / c2.close) * 100;
      if (gapPct < 0.25) continue;

      let invalidated = false;
      for (let j = i + 1; j < candles.length; j++) {
        if (candles[j].close < c1.high * 0.995) {
          invalidated = true;
          break;
        }
      }
      if (!invalidated) {
        const tapped = current >= c1.high * 0.99 && current <= c3.low * 1.02;
        zones.push({
          bottom: c1.high,
          top: c3.low,
          mid: (c1.high + c3.low) / 2,
          index: i,
          tapped,
          valid: true,
        });
      }
    }
  }
  return zones.slice(-4);
}

function detectLiquiditySweep(candles: Candle[], lookback = 24): {
  swept: boolean;
  sweepLow: number;
  priorLow: number;
} {
  if (candles.length < lookback + 4) {
    return { swept: false, sweepLow: 0, priorLow: 0 };
  }
  const ref = candles.slice(-lookback - 3, -3);
  const recent = candles.slice(-3);
  const priorLow = Math.min(...ref.map((c) => c.low));
  const lastClose = candles[candles.length - 1].close;

  for (const c of recent) {
    // Wick dipped below prior low, price closed back above = SSL sweep
    if (c.low < priorLow && lastClose > priorLow) {
      return {
        swept: true,
        sweepLow: Math.min(...recent.map((r) => r.low)),
        priorLow,
      };
    }
  }
  return { swept: false, sweepLow: 0, priorLow };
}

function detectBullishMSS(candles: Candle[]): {
  shifted: boolean;
  volumeRatio: number;
  bodyRatio: number;
} {
  if (candles.length < 18) {
    return { shifted: false, volumeRatio: 1, bodyRatio: 0.5 };
  }
  const last = candles[candles.length - 1];
  const prev = candles[candles.length - 2];
  const avgVol =
    candles.slice(-17, -2).reduce((sum, c) => sum + c.volume, 0) / 15;
  const volRatio = avgVol > 0 ? Math.max(last.volume, prev.volume) / avgVol : 1;

  const candleRange = last.high - last.low;
  const body = last.close - last.open;
  const bodyRatio = candleRange > 0 ? body / candleRange : 0;

  const priorMinorHigh = Math.max(...candles.slice(-8, -2).map((c) => c.high));
  const brokeStructure = last.close > priorMinorHigh && body > 0;
  const strongDisplacement = body > 0 && bodyRatio >= 0.52 && volRatio >= 1.2;

  return {
    shifted: brokeStructure || strongDisplacement,
    volumeRatio: Number(volRatio.toFixed(2)),
    bodyRatio: Number(bodyRatio.toFixed(2)),
  };
}

function analyzeCandidate(
  ticker: Ticker24h,
  klines15m: Candle[],
  klines1h: Candle[],
  klines1d: Candle[],
  btcMode: "ATTACKING" | "SIDEWAYS" | "DEFENSIVE",
  sessionName: string,
  config: StrategyConfig,
): CandidateSetup | null {
  if (klines15m.length < 30 || klines1h.length < 24 || klines1d.length < 15) {
    return null;
  }

  const price = ticker.lastPrice;
  const enabled = new Set(config.enabled_strategies);

  const swing15m = getSwingInfo(klines15m, 36);
  const swing1h = getSwingInfo(klines1h, 30);
  const swing1d = getSwingInfo(klines1d, 25);

  const fvgs15m = findBullishFVGs(klines15m);
  const fvgs1d = findBullishFVGs(klines1d);

  const sweep15m = detectLiquiditySweep(klines15m, 24);
  const sweep1h = detectLiquiditySweep(klines1h, 20);
  const mss15m = detectBullishMSS(klines15m);
  const mss1h = detectBullishMSS(klines1h);
  const rsi15m = calcRSI(klines15m.map((c) => c.close), 14);
  const rsi1h = calcRSI(klines1h.map((c) => c.close), 14);

  const negativeFunding = ticker.fundingRate !== null && ticker.fundingRate < 0;
  const strongNegFunding = ticker.fundingRate !== null && ticker.fundingRate <= -0.001;

  // Common score bonuses
  const liquidityBonus = ticker.quoteVolume >= 10_000_000 ? 12 : ticker.quoteVolume >= 3_000_000 ? 8 : 5;
  const volatilityBonus = ticker.volatilityPct >= 10 ? 8 : ticker.volatilityPct >= 5 ? 6 : 3;
  const fundingBonus = strongNegFunding ? 8 : negativeFunding ? 4 : 0;
  const btcBonus = btcMode === "ATTACKING" ? 6 : btcMode === "SIDEWAYS" ? 2 : 0;
  const sessionBonus = sessionName === "NEW_YORK" ? 4 : sessionName === "ASIA" ? 1 : 0;

  const candidates: CandidateSetup[] = [];

  // Avoid chasing overbought coins (RSI > 74 on 15m)
  const notOverbought = rsi15m < 74 && rsi1h < 76;

  // Strategy A: CRT Scalp (SSL sweep + reclaim + MSS)
  if (enabled.has("CRT_SCALP") && (sweep15m.swept || sweep1h.swept) && notOverbought) {
    const use1h = !sweep15m.swept && sweep1h.swept;
    const sweep = use1h ? sweep1h : sweep15m;
    const mss = use1h ? mss1h : mss15m;
    const swing = use1h ? swing1h : swing15m;

    let score = 38 + liquidityBonus + volatilityBonus + fundingBonus + btcBonus + sessionBonus;
    if (sweep.swept) score += 16;
    if (mss.shifted) score += 12;
    if (swing.inDiscount) score += 8;
    if (fvgs15m.some((f) => f.tapped)) score += 6;
    score = Math.min(99, Math.round(score));

    const slRaw = sweep.sweepLow * 0.994;
    const riskPct = ((price - slRaw) / price) * 100;
    const clampedSlPct = Math.min(Math.max(riskPct, 1.5), config.max_sl_pct);
    const stopLoss = roundPrice(price * (1 - clampedSlPct / 100));

    const rangeTarget = swing.swingHigh > price * 1.025 ? swing.swingHigh * 0.995 : price * 1.055;
    const rawTargetPct = ((rangeTarget - price) / price) * 100;
    const targetPct = Math.max(clampedSlPct * config.min_rr_ratio, Math.min(rawTargetPct, 14));
    const takeProfit = roundPrice(price * (1 + targetPct / 100));
    const rrRatio = targetPct / clampedSlPct;

    if (score >= config.min_score_to_signal && riskPct <= config.max_sl_pct * 1.25 && rrRatio >= config.min_rr_ratio) {
      candidates.push({
        symbol: ticker.symbol,
        base_asset: ticker.baseAsset,
        strategy: "CRT_SCALP",
        timeframe: use1h ? "1h" : "15m",
        entry_price: roundPrice(price),
        take_profit_price: takeProfit,
        stop_loss_price: stopLoss,
        target_pct: Number(targetPct.toFixed(2)),
        risk_pct: Number(clampedSlPct.toFixed(2)),
        rr_ratio: Number(rrRatio.toFixed(2)),
        score,
        reasons: {
          summary: "CRT liquidity sweep & reclaim inside range",
          liquidity_sweep: true,
          sweep_low: roundPrice(sweep.sweepLow),
          mss_confirmed: mss.shifted,
          volume_ratio: mss.volumeRatio,
          fib_retrace: Number(swing.fibRetrace.toFixed(2)),
          in_discount: swing.inDiscount,
          fvg_present: fvgs15m.length > 0,
          rsi_15m: Number(rsi15m.toFixed(1)),
          funding_rate: ticker.fundingRate,
          volatility_24h_pct: Number(ticker.volatilityPct.toFixed(2)),
          volume_24h_usd: Math.round(ticker.quoteVolume),
          btc_mode: btcMode,
          session: sessionName,
        },
      });
    }
  }

  // Strategy B: Session-Based FVG + Fib Retracement (0.50–0.75 discount)
  if (enabled.has("SESSION_FVG") && fvgs15m.length > 0 && swing15m.inDiscount && notOverbought) {
    const activeFvg = fvgs15m.find((f) => f.tapped) || fvgs15m[fvgs15m.length - 1];
    let score = 35 + liquidityBonus + volatilityBonus + fundingBonus + btcBonus + sessionBonus;
    score += activeFvg.tapped ? 18 : 10;
    score += swing15m.inDeepDiscount ? 14 : 9;
    if (mss15m.shifted) score += 10;
    score = Math.min(99, Math.round(score));

    const slRaw = Math.min(activeFvg.bottom, swing15m.swingLow) * 0.992;
    const riskPct = ((price - slRaw) / price) * 100;
    const clampedSlPct = Math.min(Math.max(riskPct, 1.8), config.max_sl_pct);
    const stopLoss = roundPrice(price * (1 - clampedSlPct / 100));

    const rawTargetPct = ((swing15m.swingHigh - price) / price) * 100;
    const targetPct = Math.max(clampedSlPct * config.min_rr_ratio, Math.min(rawTargetPct, 12));
    const takeProfit = roundPrice(price * (1 + targetPct / 100));
    const rrRatio = targetPct / clampedSlPct;

    if (score >= config.min_score_to_signal && riskPct <= config.max_sl_pct * 1.2 && rrRatio >= config.min_rr_ratio) {
      candidates.push({
        symbol: ticker.symbol,
        base_asset: ticker.baseAsset,
        strategy: "SESSION_FVG",
        timeframe: "15m",
        entry_price: roundPrice(price),
        take_profit_price: takeProfit,
        stop_loss_price: stopLoss,
        target_pct: Number(targetPct.toFixed(2)),
        risk_pct: Number(clampedSlPct.toFixed(2)),
        rr_ratio: Number(rrRatio.toFixed(2)),
        score,
        reasons: {
          summary: "Bullish FVG imbalance inside Fib discount zone",
          fvg_bottom: roundPrice(activeFvg.bottom),
          fvg_top: roundPrice(activeFvg.top),
          fvg_tapped: activeFvg.tapped,
          fib_retrace: Number(swing15m.fibRetrace.toFixed(2)),
          in_discount: true,
          in_deep_discount: swing15m.inDeepDiscount,
          mss_confirmed: mss15m.shifted,
          volume_ratio: mss15m.volumeRatio,
          rsi_15m: Number(rsi15m.toFixed(1)),
          funding_rate: ticker.fundingRate,
          volatility_24h_pct: Number(ticker.volatilityPct.toFixed(2)),
          volume_24h_usd: Math.round(ticker.quoteVolume),
          btc_mode: btcMode,
          session: sessionName,
        },
      });
    }
  }

  // Strategy C: Daily Screener + Fib + Imbalance (Swing)
  if (enabled.has("SWING_FIB_FVG") && swing1d.inDiscount && fvgs1d.length > 0 && rsi1h < 68) {
    const fvg1d = fvgs1d[fvgs1d.length - 1];
    let score = 36 + liquidityBonus + volatilityBonus + fundingBonus + btcBonus;
    score += swing1d.inDeepDiscount ? 16 : 10;
    score += fvg1d.tapped ? 15 : 8;
    if (mss1h.shifted) score += 8;
    score = Math.min(99, Math.round(score));

    const slRaw = Math.min(fvg1d.bottom, swing1h.swingLow) * 0.99;
    const riskPct = ((price - slRaw) / price) * 100;
    const clampedSlPct = Math.min(Math.max(riskPct, 2.5), config.max_sl_pct);
    const stopLoss = roundPrice(price * (1 - clampedSlPct / 100));

    const rawTargetPct = ((swing1d.swingHigh - price) / price) * 100;
    const targetPct = Math.max(clampedSlPct * 1.6, Math.min(rawTargetPct, 22));
    const takeProfit = roundPrice(price * (1 + targetPct / 100));
    const rrRatio = targetPct / clampedSlPct;

    if (score >= config.min_score_to_signal && riskPct <= config.max_sl_pct * 1.3 && rrRatio >= config.min_rr_ratio) {
      candidates.push({
        symbol: ticker.symbol,
        base_asset: ticker.baseAsset,
        strategy: "SWING_FIB_FVG",
        timeframe: "1d",
        entry_price: roundPrice(price),
        take_profit_price: takeProfit,
        stop_loss_price: stopLoss,
        target_pct: Number(targetPct.toFixed(2)),
        risk_pct: Number(clampedSlPct.toFixed(2)),
        rr_ratio: Number(rrRatio.toFixed(2)),
        score,
        reasons: {
          summary: "Daily Fib discount zone + Daily FVG confluence",
          daily_fib_retrace: Number(swing1d.fibRetrace.toFixed(2)),
          in_deep_discount: swing1d.inDeepDiscount,
          daily_fvg_bottom: roundPrice(fvg1d.bottom),
          daily_fvg_top: roundPrice(fvg1d.top),
          mss_1h: mss1h.shifted,
          rsi_1h: Number(rsi1h.toFixed(1)),
          funding_rate: ticker.fundingRate,
          volatility_24h_pct: Number(ticker.volatilityPct.toFixed(2)),
          volume_24h_usd: Math.round(ticker.quoteVolume),
          btc_mode: btcMode,
          session: sessionName,
        },
      });
    }
  }

  // Strategy P: Pump Intelligence (Volume surge + volatility + structure / negative funding)
  if (
    enabled.has("PUMP_INTEL") &&
    ticker.volatilityPct >= 6 &&
    mss15m.volumeRatio >= 1.35 &&
    notOverbought &&
    (ticker.priceChangePct > -8 && ticker.priceChangePct < 18)
  ) {
    let score = 34 + liquidityBonus + volatilityBonus + fundingBonus + btcBonus + sessionBonus;
    if (mss15m.volumeRatio >= 2.0) score += 16;
    else score += 10;
    if (mss15m.shifted) score += 10;
    if (fvgs15m.length > 0) score += 6;
    if (swing15m.inDiscount) score += 6;
    score = Math.min(99, Math.round(score));

    const clampedSlPct = Math.min(Math.max(ticker.volatilityPct * 0.38, 2.5), config.max_sl_pct);
    const stopLoss = roundPrice(price * (1 - clampedSlPct / 100));
    const targetPct = Math.max(clampedSlPct * 1.65, Math.min(ticker.volatilityPct * 0.85, 16));
    const takeProfit = roundPrice(price * (1 + targetPct / 100));
    const rrRatio = targetPct / clampedSlPct;

    if (score >= config.min_score_to_signal && rrRatio >= config.min_rr_ratio) {
      candidates.push({
        symbol: ticker.symbol,
        base_asset: ticker.baseAsset,
        strategy: "PUMP_INTEL",
        timeframe: "15m",
        entry_price: roundPrice(price),
        take_profit_price: takeProfit,
        stop_loss_price: stopLoss,
        target_pct: Number(targetPct.toFixed(2)),
        risk_pct: Number(clampedSlPct.toFixed(2)),
        rr_ratio: Number(rrRatio.toFixed(2)),
        score,
        reasons: {
          summary: "High volume surge + volatility momentum setup",
          volume_ratio: mss15m.volumeRatio,
          price_change_24h_pct: Number(ticker.priceChangePct.toFixed(2)),
          volatility_24h_pct: Number(ticker.volatilityPct.toFixed(2)),
          mss_confirmed: mss15m.shifted,
          fvg_present: fvgs15m.length > 0,
          in_discount: swing15m.inDiscount,
          rsi_15m: Number(rsi15m.toFixed(1)),
          funding_rate: ticker.fundingRate,
          volume_24h_usd: Math.round(ticker.quoteVolume),
          btc_mode: btcMode,
          session: sessionName,
        },
      });
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0];
}

async function trackActiveSignals(
  supabase: ReturnType<typeof createClient>,
  source: "binance" | "okx",
): Promise<{
  updated: number;
  tpHit: number;
  slHit: number;
  expired: number;
  activeSymbols: Set<string>;
  activeCountAfter: number;
}> {
  const { data: activeRows, error } = await supabase
    .from("signals")
    .select(
      "id, symbol, entry_price, take_profit_price, stop_loss_price, high_price_seen, low_price_seen, target_pct, risk_pct, expires_at",
    )
    .eq("status", "ACTIVE");

  if (error || !activeRows || activeRows.length === 0) {
    return {
      updated: 0,
      tpHit: 0,
      slHit: 0,
      expired: 0,
      activeSymbols: new Set(),
      activeCountAfter: 0,
    };
  }

  const rows = activeRows as ActiveSignalRow[];
  const uniqueSymbols = [...new Set(rows.map((r) => r.symbol))];
  const livePrices = await fetchLivePrices(uniqueSymbols, source);
  const nowIso = new Date().toISOString();
  const nowMs = Date.now();

  let updated = 0;
  let tpHit = 0;
  let slHit = 0;
  let expired = 0;
  const remainingSymbols = new Set<string>();

  for (const row of rows) {
    const livePrice = livePrices.get(row.symbol);
    if (!livePrice) {
      remainingSymbols.add(row.symbol);
      continue;
    }

    const entry = Number(row.entry_price);
    const tp = Number(row.take_profit_price);
    const sl = Number(row.stop_loss_price);
    const highSeen = Math.max(Number(row.high_price_seen), livePrice);
    const lowSeen = Math.min(Number(row.low_price_seen), livePrice);
    const livePnlPct = ((livePrice - entry) / entry) * 100;
    const isExpired = nowMs >= new Date(row.expires_at).getTime();

    if (livePrice >= tp) {
      await supabase
        .from("signals")
        .update({
          status: "TP_HIT",
          current_price: roundPrice(livePrice),
          exit_price: roundPrice(tp),
          high_price_seen: roundPrice(highSeen),
          low_price_seen: roundPrice(lowSeen),
          pnl_pct: Number(Number(row.target_pct).toFixed(2)),
          closed_at: nowIso,
          updated_at: nowIso,
        })
        .eq("id", row.id);
      tpHit += 1;
      updated += 1;
    } else if (livePrice <= sl) {
      await supabase
        .from("signals")
        .update({
          status: "SL_HIT",
          current_price: roundPrice(livePrice),
          exit_price: roundPrice(sl),
          high_price_seen: roundPrice(highSeen),
          low_price_seen: roundPrice(lowSeen),
          pnl_pct: Number((-Number(row.risk_pct)).toFixed(2)),
          closed_at: nowIso,
          updated_at: nowIso,
        })
        .eq("id", row.id);
      slHit += 1;
      updated += 1;
    } else if (isExpired) {
      await supabase
        .from("signals")
        .update({
          status: "EXPIRED",
          current_price: roundPrice(livePrice),
          exit_price: roundPrice(livePrice),
          high_price_seen: roundPrice(highSeen),
          low_price_seen: roundPrice(lowSeen),
          pnl_pct: Number(livePnlPct.toFixed(2)),
          closed_at: nowIso,
          updated_at: nowIso,
        })
        .eq("id", row.id);
      expired += 1;
      updated += 1;
    } else {
      await supabase
        .from("signals")
        .update({
          current_price: roundPrice(livePrice),
          high_price_seen: roundPrice(highSeen),
          low_price_seen: roundPrice(lowSeen),
          pnl_pct: Number(livePnlPct.toFixed(2)),
          updated_at: nowIso,
        })
        .eq("id", row.id);
      updated += 1;
      remainingSymbols.add(row.symbol);
    }
  }

  return {
    updated,
    tpHit,
    slHit,
    expired,
    activeSymbols: remainingSymbols,
    activeCountAfter: rows.length - tpHit - slHit - expired,
  };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: CORS_HEADERS });
  }

  // Legacy signal scanner is retired. Refuse unauthenticated invocations by default.
  const scannerEnabled = Deno.env.get("SCANNER_ENABLED") === "true";
  if (!scannerEnabled) {
    return new Response(
      JSON.stringify({ ok: false, error: "Signal scanner is retired and disabled." }),
      { status: 410, headers: { "Content-Type": "application/json" } },
    );
  }
  const expectedSecret = Deno.env.get("SCANNER_SECRET") || "";
  const providedSecret = req.headers.get("x-scanner-secret") || "";
  if (!expectedSecret || providedSecret.length !== expectedSecret.length) {
    return new Response(
      JSON.stringify({ ok: false, error: "Unauthorized" }),
      { status: 401, headers: { "Content-Type": "application/json" } },
    );
  }
  let mismatch = 0;
  for (let i = 0; i < expectedSecret.length; i++) {
    mismatch |= providedSecret.charCodeAt(i) ^ expectedSecret.charCodeAt(i);
  }
  if (mismatch !== 0) {
    return new Response(
      JSON.stringify({ ok: false, error: "Unauthorized" }),
      { status: 401, headers: { "Content-Type": "application/json" } },
    );
  }

  const startedAt = Date.now();
  const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  const supabase = createClient(supabaseUrl, serviceKey);

  let mode: "full_scan" | "track_only" | "manual" = "full_scan";
  try {
    if (req.method === "POST") {
      const body = await req.json().catch(() => ({}));
      if (body?.mode === "track_only" || body?.mode === "manual") {
        mode = body.mode;
      }
    }
  } catch {
    // default full_scan
  }

  try {
    // Load strategy config from database
    const { data: cfgRow } = await supabase
      .from("strategy_config")
      .select("*")
      .eq("id", 1)
      .single();

    const config: StrategyConfig = {
      ...DEFAULT_CONFIG,
      ...(cfgRow || {}),
      enabled_strategies: Array.isArray(cfgRow?.enabled_strategies)
        ? cfgRow.enabled_strategies
        : DEFAULT_CONFIG.enabled_strategies,
    };

    const { tickers, source } = await fetchAllTickers();

    // 1. Always track and update all active signals first
    const tracking = await trackActiveSignals(supabase, source);

    if (mode === "track_only") {
      const durationMs = Date.now() - startedAt;
      await supabase.from("scan_logs").insert({
        mode: "track_only",
        status: "OK",
        exchange_source: source,
        coins_scanned: tracking.updated,
        signals_generated: 0,
        signals_updated: tracking.updated,
        tp_hit_count: tracking.tpHit,
        sl_hit_count: tracking.slHit,
        expired_count: tracking.expired,
        duration_ms: durationMs,
      });

      return new Response(
        JSON.stringify({
          ok: true,
          mode,
          exchange_source: source,
          tracking,
          duration_ms: durationMs,
        }),
        { headers: { ...CORS_HEADERS, "Content-Type": "application/json" } },
      );
    }

    // 2. Analyze BTC multi-timeframe trend & market mode
    const btcTicker = tickers.find((t) => t.symbol === "BTCUSDT");
    const btcAnalysis = await analyzeBtcMtf(source);
    const session = getSessionInfo();

    // 3. Filter universe by volume, volatility, and funding rate (PDF Section 1 & 2)
    const eligible = tickers.filter(
      (t) =>
        t.quoteVolume >= config.min_24h_volume_usd &&
        t.symbol !== "USDCUSDT" &&
        (Math.abs(t.priceChangePct) >= config.min_price_change_abs_pct ||
          t.volatilityPct >= 5.0 ||
          (t.fundingRate !== null && t.fundingRate <= -0.0005)),
    );

    const negativeFundingCount = eligible.filter(
      (t) => t.fundingRate !== null && t.fundingRate < 0,
    ).length;

    // Sort candidates by combined activity score (volatility + volume + neg funding bonus)
    const ranked = [...eligible].sort((a, b) => {
      const aScore =
        a.volatilityPct * 1.4 +
        Math.log10(Math.max(a.quoteVolume, 1)) * 2 +
        (a.fundingRate !== null && a.fundingRate < 0 ? 6 : 0);
      const bScore =
        b.volatilityPct * 1.4 +
        Math.log10(Math.max(b.quoteVolume, 1)) * 2 +
        (b.fundingRate !== null && b.fundingRate < 0 ? 6 : 0);
      return bScore - aScore;
    });

    const scanPool = ranked.slice(0, 24);
    const topCandidates = ranked.slice(0, 12).map((t) => ({
      symbol: t.symbol,
      price: roundPrice(t.lastPrice),
      change_24h: Number(t.priceChangePct.toFixed(2)),
      volatility_24h: Number(t.volatilityPct.toFixed(2)),
      volume_usd: Math.round(t.quoteVolume),
      funding_rate: t.fundingRate,
    }));

    // 4. Generate new signals if market mode & active slots allow
    const generated: CandidateSetup[] = [];
    const allowNewSignals =
      (btcAnalysis.mode !== "DEFENSIVE" || config.allow_defensive_signals) &&
      (!session.isSunday || config.allow_weekend_signals);

    const availableSlots = Math.max(
      0,
      config.max_active_signals - tracking.activeCountAfter,
    );

    if (allowNewSignals && availableSlots > 0) {
      // Analyze in small concurrent batches to respect rate limits & CPU budget
      const batchSize = 6;
      const toEvaluate = scanPool.filter(
        (t) => !tracking.activeSymbols.has(t.symbol),
      );
      const foundSetups: CandidateSetup[] = [];

      for (let i = 0; i < toEvaluate.length; i += batchSize) {
        const batch = toEvaluate.slice(i, i + batchSize);
        const batchResults = await Promise.allSettled(
          batch.map(async (ticker) => {
            const [k15m, k1h, k1d] = await Promise.all([
              fetchKlines(ticker.symbol, "15m", 50, source),
              fetchKlines(ticker.symbol, "1h", 40, source),
              fetchKlines(ticker.symbol, "1d", 30, source),
            ]);
            return analyzeCandidate(
              ticker,
              k15m,
              k1h,
              k1d,
              btcAnalysis.mode,
              session.sessionName,
              config,
            );
          }),
        );

        for (const r of batchResults) {
          if (r.status === "fulfilled" && r.value) {
            foundSetups.push(r.value);
          }
        }
      }

      foundSetups.sort((a, b) => b.score - a.score);
      // Add up to 4 top signals per cycle (and never exceed availableSlots)
      const maxPerCycle = Math.min(4, availableSlots);
      const chosen = foundSetups.slice(0, maxPerCycle);

      const now = Date.now();
      for (const s of chosen) {
        const expiryHours =
          s.strategy === "SWING_FIB_FVG"
            ? config.swing_expiry_hours
            : config.scalp_expiry_hours;
        const expiresAt = new Date(now + expiryHours * 3600 * 1000).toISOString();
        const recommendedSizePct = Math.min(
          25,
          Number(((config.default_portfolio_risk_pct / s.risk_pct) * 100).toFixed(1)),
        );

        const { error: insertErr } = await supabase.from("signals").insert({
          symbol: s.symbol,
          base_asset: s.base_asset,
          strategy: s.strategy,
          timeframe: s.timeframe,
          direction: "LONG",
          status: "ACTIVE",
          entry_price: s.entry_price,
          take_profit_price: s.take_profit_price,
          stop_loss_price: s.stop_loss_price,
          current_price: s.entry_price,
          high_price_seen: s.entry_price,
          low_price_seen: s.entry_price,
          pnl_pct: 0,
          target_pct: s.target_pct,
          risk_pct: s.risk_pct,
          rr_ratio: s.rr_ratio,
          recommended_size_pct: recommendedSizePct,
          score: s.score,
          tier: s.score >= config.pro_score_threshold ? "PRO" : "BASIC",
          market_mode: btcAnalysis.mode,
          session_name: session.sessionName,
          exchange_source: source,
          reasons: s.reasons,
          expires_at: expiresAt,
        });

        if (!insertErr) {
          generated.push(s);
        }
      }
    }

    // 5. Save market snapshot & scan log
    await supabase.from("market_snapshots").insert({
      btc_price: roundPrice(btcTicker?.lastPrice || 0),
      btc_change_24h: Number((btcTicker?.priceChangePct || 0).toFixed(2)),
      btc_trends: btcAnalysis.trends,
      market_mode: btcAnalysis.mode,
      session_name: session.sessionName,
      is_weekend: session.isWeekend,
      total_coins_scanned: tickers.length,
      volatile_candidates: eligible.length,
      negative_funding_count: negativeFundingCount,
      exchange_source: source,
      top_candidates: topCandidates,
    });

    const durationMs = Date.now() - startedAt;
    await supabase.from("scan_logs").insert({
      mode,
      status: "OK",
      exchange_source: source,
      market_mode: btcAnalysis.mode,
      coins_scanned: scanPool.length,
      signals_generated: generated.length,
      signals_updated: tracking.updated,
      tp_hit_count: tracking.tpHit,
      sl_hit_count: tracking.slHit,
      expired_count: tracking.expired,
      duration_ms: durationMs,
    });

    return new Response(
      JSON.stringify({
        ok: true,
        mode,
        exchange_source: source,
        market_mode: btcAnalysis.mode,
        btc_price: roundPrice(btcTicker?.lastPrice || 0),
        btc_trends: btcAnalysis.trends,
        session: session.sessionName,
        total_pairs: tickers.length,
        eligible_candidates: eligible.length,
        scanned_deep: scanPool.length,
        signals_generated: generated.length,
        generated_symbols: generated.map((g) => ({
          symbol: g.symbol,
          strategy: g.strategy,
          score: g.score,
          entry: g.entry_price,
          tp: g.take_profit_price,
          sl: g.stop_loss_price,
        })),
        tracking,
        duration_ms: durationMs,
      }),
      { headers: { ...CORS_HEADERS, "Content-Type": "application/json" } },
    );
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    const message = err instanceof Error ? err.message : String(err);
    await supabase.from("scan_logs").insert({
      mode,
      status: "ERROR",
      duration_ms: durationMs,
      error_message: message.slice(0, 500),
    });

    return new Response(
      JSON.stringify({ ok: false, error: "Internal scanner error", duration_ms: durationMs }),
      {
        status: 500,
        headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
      },
    );
  }
});
