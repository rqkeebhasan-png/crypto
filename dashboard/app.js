// BTC Radar — Pure Defensive Risk & Parallel Trend Insight Dashboard
// Reads live BTC telemetry directly from Supabase Postgres (read-only, no trading signals).

const SUPABASE_URL = "https://fexmblxilqthhpoewaej.supabase.co";
const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_DRKj7sROCk9fXsgULRlhDw_FvvReMob";
const REFRESH_INTERVAL_SEC = 15;
const REQUEST_TIMEOUT_MS = 10000;
const STALE_CLIENT_MS = 5 * 60 * 1000;
const STALE_1H_BAR_MS = 135 * 60 * 1000;

// Send sb_publishable_ key ONLY in apikey header (not as Bearer JWT) and omit Content-Type on GET
const HEADERS = {
  apikey: SUPABASE_PUBLISHABLE_KEY,
};

const TF_ORDER = ["5m", "15m", "1h", "4h", "1d"];
const VALID_RISKS = new Set(["LOW", "MODERATE", "ELEVATED", "HIGH"]);
const VALID_PD_RISKS = new Set(["LOW", "WATCH", "ELEVATED", "HIGH"]);
const VALID_COMP_STATES = new Set(["ALIGNED", "DIVERGING", "EARLY_WARNING", "LAGGING"]);

const state = {
  trend: null,
  tfs: [],
  events: [],
  snapshots: [],
  parallel: [],
  accuracy: null,
  predumpState: null,
  predumpEvents: [],
  predumpAccuracy: null,
  loading: false,
  error: null,
  lastFetchedMs: null,
  countdown: REFRESH_INTERVAL_SEC,
};

let refreshTimer = null;

function toFiniteNum(val) {
  if (val === null || val === undefined || typeof val === "boolean" || typeof val === "object") {
    return null;
  }
  if (typeof val === "string" && val.trim() === "") return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function fmtPrice(val) {
  const n = toFiniteNum(val);
  if (n === null) return "—";
  return "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function fmtPct(val, decimals = 2) {
  const n = toFiniteNum(val);
  if (n === null) return "—";
  const rounded = Object.is(Number(n.toFixed(decimals)), -0) ? 0 : Number(n.toFixed(decimals));
  const prefix = rounded > 0 ? "+" : "";
  return `${prefix}${rounded.toFixed(decimals)}%`;
}

function fmtNum(val, decimals = 1, suffix = "") {
  const n = toFiniteNum(val);
  if (n === null) return "—";
  return `${n.toFixed(decimals)}${suffix}`;
}

function fmtInt(val, fallback = "—") {
  const n = toFiniteNum(val);
  if (n === null) return fallback;
  return String(Math.round(n));
}

function fmtTimeBDT(iso) {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "—";
  return (
    new Date(ms).toLocaleString("en-GB", {
      timeZone: "Asia/Dhaka",
      month: "short",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
      hourCycle: "h12",
    }) + " BDT"
  );
}

function fmtRelativeFromMs(ms) {
  if (!Number.isFinite(ms)) return "—";
  const diffSec = Math.floor((Date.now() - ms) / 1000);
  if (diffSec < -5) return `in ${Math.abs(diffSec)}s`;
  const s = Math.max(0, diffSec);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m ago`;
  return `${Math.floor(h / 24)}d ${h % 24}h ago`;
}

function fmtRelative(iso) {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? fmtRelativeFromMs(ms) : "—";
}

function escapeHtml(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function setText(id, text) {
  const el = document.getElementById(id);
  if (el) el.textContent = text;
}

function setHtml(id, html) {
  const el = document.getElementById(id);
  if (el) el.innerHTML = html;
}

function tfRank(tf) {
  const idx = TF_ORDER.indexOf(String(tf || ""));
  return idx === -1 ? TF_ORDER.length : idx;
}

function normalizeRiskLevel(raw, pctNum) {
  const upper = raw !== null && raw !== undefined ? String(raw).toUpperCase().trim() : "";
  if (VALID_RISKS.has(upper)) return upper;
  if (pctNum !== null) {
    if (pctNum >= 70) return "HIGH";
    if (pctNum >= 50) return "ELEVATED";
    if (pctNum >= 25) return "MODERATE";
    return "LOW";
  }
  return "UNKNOWN";
}

function normalizeCompState(raw) {
  const upper = raw !== null && raw !== undefined ? String(raw).toUpperCase().trim() : "";
  return VALID_COMP_STATES.has(upper) ? upper : "UNKNOWN";
}

function humanizeEnum(val, fallback = "—") {
  if (val === null || val === undefined || String(val).trim() === "") return fallback;
  return String(val).replaceAll("_", " ");
}

function trendBadge(label) {
  if (label === null || label === undefined || String(label).trim() === "") {
    return `<span class="muted">—</span>`;
  }
  const t = String(label).toUpperCase().trim();
  if (t === "BULLISH") return `<span class="badge badge-bull">BULLISH</span>`;
  if (t === "BEARISH") return `<span class="badge badge-bear">BEARISH</span>`;
  if (t === "SIDEWAYS") return `<span class="badge badge-side">SIDEWAYS</span>`;
  if (t === "NEUTRAL") return `<span class="badge badge-neutral">NEUTRAL</span>`;
  return `<span class="badge badge-neutral">${escapeHtml(humanizeEnum(t))}</span>`;
}

function horizonPill(prefix, label) {
  const t = label !== null && label !== undefined ? String(label).toUpperCase().trim() : "";
  const cls = t === "BULLISH" ? "bull" : t === "BEARISH" ? "bear" : t === "SIDEWAYS" ? "side" : "";
  return `<span class="h-pill ${cls}">${escapeHtml(prefix)}: ${escapeHtml(t || "—")}</span>`;
}

function pctSpan(val) {
  const n = toFiniteNum(val);
  if (n === null) return `<span class="muted">—</span>`;
  const cls = n > 0 ? "pos" : n < 0 ? "neg" : "";
  return `<span class="${cls}">${escapeHtml(fmtPct(n, 2))}</span>`;
}

function updateRefreshUi() {
  const btn = document.getElementById("refreshBtn");
  if (btn) {
    btn.disabled = state.loading;
    btn.setAttribute("aria-busy", state.loading ? "true" : "false");
    btn.textContent = state.loading ? "Refreshing…" : "Refresh";
  }
  updateHeartbeatText();
}

function updateHeartbeatText() {
  const hb = document.getElementById("heartbeatText");
  if (!hb) return;
  if (state.loading) {
    hb.textContent = "Refreshing live data…";
    return;
  }
  if (state.error && !state.lastFetchedMs) {
    hb.textContent = `Connection error • Retry in ${state.countdown}s`;
    return;
  }
  if (state.error) {
    hb.textContent = `Partial/stale (${fmtRelativeFromMs(state.lastFetchedMs)}) • Retry in ${state.countdown}s`;
    return;
  }
  const dbAge = state.trend?.updated_at ? `DB ${fmtRelative(state.trend.updated_at)}` : "DB —";
  const fetchAge = state.lastFetchedMs ? `Fetched ${fmtRelativeFromMs(state.lastFetchedMs)}` : "Connecting…";
  hb.textContent = `${fetchAge} (${dbAge}) • Next ${state.countdown}s`;
}

async function sbGet(path) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(`${SUPABASE_URL}${path}`, {
      headers: HEADERS,
      cache: "no-store",
      signal: controller.signal,
    });
    if (!res.ok) {
      const label = path.split("?")[0].replace("/rest/v1/", "");
      throw new Error(`${label} HTTP ${res.status}`);
    }
    const json = await res.json();
    if (!Array.isArray(json)) {
      const label = path.split("?")[0].replace("/rest/v1/", "");
      throw new Error(`${label} returned unexpected payload`);
    }
    return json;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchAllData() {
  if (state.loading) return;
  state.loading = true;
  updateRefreshUi();

  const endpoints = [
    ["btc_trend_state", "/rest/v1/btc_trend_state?select=*&id=eq.1"],
    ["btc_timeframe_state", "/rest/v1/btc_timeframe_state?select=*"],
    ["btc_regime_events", "/rest/v1/btc_regime_events?select=*&order=created_at.desc.nullslast&limit=20"],
    ["btc_trend_snapshots", "/rest/v1/btc_trend_snapshots?select=*&order=created_at.desc.nullslast&limit=24"],
    ["v_btc_parallel_latest", "/rest/v1/v_btc_parallel_latest?select=*&order=snapshot_ts.desc.nullslast&limit=20"],
    ["v_btc_model_accuracy", "/rest/v1/v_btc_model_accuracy?select=*"],
    ["btc_predump_state", "/rest/v1/btc_predump_state?select=*&id=eq.1"],
    ["btc_predump_events", "/rest/v1/btc_predump_events?select=*&order=bar_time.desc.nullslast&limit=20"],
    ["v_btc_predump_accuracy", "/rest/v1/v_btc_predump_accuracy?select=*"],
  ];

  const failures = [];
  let anySuccess = false;

  try {
    const results = await Promise.allSettled(endpoints.map(([, path]) => sbGet(path)));

    results.forEach((res, idx) => {
      const [name] = endpoints[idx];
      if (res.status === "fulfilled") {
        anySuccess = true;
        const rows = res.value;
        if (name === "btc_trend_state") state.trend = rows[0] || null;
        else if (name === "btc_timeframe_state") {
          state.tfs = [...rows].sort((a, b) => tfRank(a.timeframe) - tfRank(b.timeframe));
        } else if (name === "btc_regime_events") state.events = rows;
        else if (name === "btc_trend_snapshots") state.snapshots = rows;
        else if (name === "v_btc_parallel_latest") state.parallel = rows;
        else if (name === "v_btc_model_accuracy") state.accuracy = rows[0] || null;
        else if (name === "btc_predump_state") state.predumpState = rows[0] || null;
        else if (name === "btc_predump_events") state.predumpEvents = rows;
        else if (name === "v_btc_predump_accuracy") state.predumpAccuracy = rows[0] || null;
      } else {
        const msg = res.reason?.name === "AbortError"
          ? `${name} timed out`
          : (res.reason?.message || `${name} failed`);
        failures.push(msg);
      }
    });

    if (anySuccess) state.lastFetchedMs = Date.now();
    state.error = failures.length > 0 ? failures.join(" • ") : null;
  } catch (err) {
    state.error = err?.message || String(err);
  } finally {
    state.loading = false;
    state.countdown = REFRESH_INTERVAL_SEC;
    updateRefreshUi();
    render();
  }
}

function renderHero() {
  const t = state.trend;
  const dot = document.getElementById("pulseDot");

  if (!t) {
    setText("dataStatusPill", state.error ? "ERROR" : "NO DATA");
    if (dot) dot.className = state.error ? "pulse-dot err" : "pulse-dot stale";
    setText("riskBadge", "—");
    setText("probPctVal", "—%");
    setHtml("probAlerts", "");
    return;
  }

  const pct = toFiniteNum(t.defensive_prob_pct);
  const pctRounded = pct !== null ? Math.round(Math.max(0, Math.min(100, pct))) : null;
  const risk = normalizeRiskLevel(t.risk_level, pctRounded);
  const bd = t.prob_breakdown && typeof t.prob_breakdown === "object" ? t.prob_breakdown : {};
  const dbMs = Date.parse(t.updated_at);
  const isClientStale = Number.isFinite(dbMs) && Date.now() - dbMs > STALE_CLIENT_MS;
  const isStale = String(t.data_status || "").toUpperCase() === "STALE" || isClientStale;

  if (state.error) {
    setText("dataStatusPill", "PARTIAL ERROR");
    if (dot) dot.className = "pulse-dot err";
  } else if (isStale) {
    setText("dataStatusPill", "DATA STALE");
    if (dot) dot.className = "pulse-dot stale";
  } else {
    setText("dataStatusPill", "LIVE 24/7");
    if (dot) dot.className = "pulse-dot";
  }

  const riskBadge = document.getElementById("riskBadge");
  if (riskBadge) {
    riskBadge.textContent = risk === "UNKNOWN" ? "RISK —" : `${risk} RISK`;
    riskBadge.className = `risk-badge${VALID_RISKS.has(risk) ? ` risk-${risk}` : ""}`;
  }

  setText("probPctVal", pctRounded !== null ? `${pctRounded}%` : "—%");
  const track = document.getElementById("probBarTrack");
  const fill = document.getElementById("probBarFill");
  const widthPct = pctRounded !== null ? pctRounded : 0;
  if (track) track.setAttribute("aria-valuenow", String(widthPct));
  if (fill) {
    fill.style.width = `${widthPct}%`;
    fill.className = `prob-bar-fill${VALID_RISKS.has(risk) ? ` risk-${risk}` : ""}`;
  }

  const alerts = [];
  const shiftStr = t.early_shift ? String(t.early_shift).toUpperCase().trim() : "NONE";
  if (shiftStr !== "NONE") {
    const isBear = shiftStr === "EARLY_BEARISH_SHIFT";
    const isBull = shiftStr === "EARLY_BULLISH_SHIFT";
    const cls = isBear ? "danger" : isBull ? "bull" : "";
    alerts.push(`<span class="alert-pill ${cls}">${escapeHtml(humanizeEnum(shiftStr))}</span>`);
  }
  if (bd.oversold_bounce_risk === true) {
    alerts.push(`<span class="alert-pill warn">Oversold Bounce Risk (5m/15m RSI ≤ 25)</span>`);
  }
  if (pctRounded === null) {
    alerts.push(`<span class="alert-pill">Risk score unavailable</span>`);
  } else if (pctRounded >= 70) {
    alerts.push(`<span class="alert-pill danger">High Defensive Zone (≥ 70%)</span>`);
  } else if (pctRounded >= 50) {
    alerts.push(`<span class="alert-pill warn">Elevated Defensive Zone (50–69%)</span>`);
  } else {
    alerts.push(`<span class="alert-pill">No Strong Defensive Trigger (&lt; 50%)</span>`);
  }
  setHtml("probAlerts", alerts.join(""));

  setText("btcPriceVal", fmtPrice(t.btc_price));
  setText("btc24hVal", `24h: ${fmtPct(t.btc_change_24h, 2)}`);
  setText("velocityVal", `${fmtPct(t.drop_1h_pct, 2)} / ${fmtPct(t.drop_4h_pct, 2)}`);

  const frNum = toFiniteNum(t.funding_rate);
  const frText = frNum !== null ? `${(frNum * 100).toFixed(4)}%` : "—";
  setText("fundingVal", `Funding: ${frText}${bd.velocity?.funding_stale === true ? " (stale)" : ""}`);

  setHtml(
    "horizonRow",
    [
      horizonPill("S", t.short_term_trend),
      horizonPill("M", t.medium_term_trend),
      horizonPill("L", t.long_term_trend),
    ].join("")
  );
  setText("earlyShiftVal", `Overall Score: ${fmtNum(t.overall_score, 1)} (${humanizeEnum(t.overall_mode)})`);
  setText("sessionVal", humanizeEnum(t.session_name));
  const feedName = t.exchange_source ? String(t.exchange_source).toUpperCase() : "—";
  setText("sourceVal", `Feed: ${feedName}${t.is_weekend === true ? " • Weekend" : ""}`);
}

function barClass(score, max) {
  const s = toFiniteNum(score);
  const m = toFiniteNum(max);
  if (s === null || m === null || m <= 0) return "low";
  const ratio = s / m;
  if (ratio >= 0.7) return "high";
  if (ratio >= 0.5) return "elev";
  return "low";
}

function renderBreakdown() {
  const t = state.trend;
  if (!t || !t.prob_breakdown || typeof t.prob_breakdown !== "object") {
    setText("breakdownPctInline", "—%");
    setText("modelVersionTag", "—");
    setHtml("factorsList", `<div class="muted">Breakdown unavailable.</div>`);
    setText("btBucketLabel", "—");
    setHtml("btGrid", `<div class="muted">Backtest stats unavailable.</div>`);
    setText("btFoot", "");
    return;
  }

  const bd = t.prob_breakdown;
  const pct = toFiniteNum(t.defensive_prob_pct);
  setText("breakdownPctInline", pct !== null ? `${Math.round(pct)}%` : "—%");
  setText("modelVersionTag", bd.prob_model_version || t.prob_model_version || t.model_version || "—");

  const frNum = toFiniteNum(bd.velocity?.funding_rate);
  const frStr = frNum !== null ? `${(frNum * 100).toFixed(4)}%` : "—";

  const items = [
    {
      name: "Short-Term Breakdown (5m & 15m)",
      score: bd.short_term?.score,
      max: bd.short_term?.max ?? 25,
      detail: `15m ${humanizeEnum(bd.short_term?.tf_15m_structure)} • 15m RSI ${fmtNum(bd.short_term?.tf_15m_rsi, 1)} • 5m RSI ${fmtNum(bd.short_term?.tf_5m_rsi, 1)}`,
    },
    {
      name: "Medium-Term Pressure (1h)",
      score: bd.medium_1h?.score,
      max: bd.medium_1h?.max ?? 30,
      detail: `RSI ${fmtNum(bd.medium_1h?.rsi, 1)} • ADX ${fmtNum(bd.medium_1h?.adx, 1)} • +DI ${fmtNum(bd.medium_1h?.plus_di, 1)} / -DI ${fmtNum(bd.medium_1h?.minus_di, 1)} • RVOL ${fmtNum(bd.medium_1h?.rvol, 2, "x")}`,
    },
    {
      name: "4H Trend Context",
      score: bd.context_4h?.score,
      max: bd.context_4h?.max ?? 20,
      detail: `RSI ${fmtNum(bd.context_4h?.rsi, 1)} • ADX ${fmtNum(bd.context_4h?.adx, 1)} • +DI ${fmtNum(bd.context_4h?.plus_di, 1)} / -DI ${fmtNum(bd.context_4h?.minus_di, 1)}`,
    },
    {
      name: "Daily Overextension (1d)",
      score: bd.daily_1d?.score,
      max: bd.daily_1d?.max ?? 10,
      detail: `Trend ${humanizeEnum(bd.daily_1d?.trend)} • RSI ${fmtNum(bd.daily_1d?.rsi, 1)}${bd.daily_1d?.di_bearish ? " • -DI > +DI" : ""}`,
    },
    {
      name: "Live Drop Velocity & Funding",
      score: bd.velocity?.score,
      max: bd.velocity?.max ?? 15,
      detail: `1h ${fmtPct(bd.velocity?.drop_1h_pct, 2)} • 4h ${fmtPct(bd.velocity?.drop_4h_pct, 2)} • Funding ${frStr}${bd.velocity?.funding_stale === true ? " (stale)" : ""}`,
    },
  ];

  setHtml(
    "factorsList",
    items
      .map((it) => {
        const s = toFiniteNum(it.score);
        const m = toFiniteNum(it.max);
        const rawW = s !== null && m !== null && m > 0 ? (s / m) * 100 : 0;
        const w = Number.isFinite(rawW) ? Math.max(0, Math.min(100, rawW)) : 0;
        const cls = barClass(s, m);
        return `
          <div class="factor-item">
            <div class="factor-top">
              <span class="factor-name">${escapeHtml(it.name)}</span>
              <span class="factor-score">${escapeHtml(fmtInt(s, "—"))} / ${escapeHtml(fmtInt(m, "—"))} pts</span>
            </div>
            <div class="factor-track">
              <div class="factor-fill ${cls}" data-w="${w.toFixed(1)}"></div>
            </div>
            <div class="factor-detail">${escapeHtml(it.detail)}</div>
          </div>
        `;
      })
      .join("")
  );
  document.querySelectorAll("#factorsList .factor-fill[data-w]").forEach((el) => {
    const val = toFiniteNum(el.dataset.w);
    el.style.width = `${val !== null ? Math.max(0, Math.min(100, val)) : 0}%`;
  });

  const bt = bd.backtest_1h_stats;
  const barsNum = toFiniteNum(bt?.bars_tested);
  if (bt && barsNum !== null && barsNum > 0) {
    const bucketTxt = bt.bucket ? String(bt.bucket).replace("-", "–") + "%" : "—";
    setText("btBucketLabel", bucketTxt);
    const avgRetNum = toFiniteNum(bt.avg_ret_12h);
    const retCls = avgRetNum === null ? "" : avgRetNum >= 0 ? "pos" : "neg";
    setHtml(
      "btGrid",
      `
        <div class="bt-card">
          <div class="bt-label">Chance of -1.5%+ Drop (12h)</div>
          <div class="bt-value neg">${escapeHtml(fmtNum(bt.prob_drop_1_5pct_12h, 1, "%"))}</div>
        </div>
        <div class="bt-card">
          <div class="bt-label">Closed Lower 12h Later</div>
          <div class="bt-value">${escapeHtml(fmtNum(bt.pct_closed_lower_12h, 1, "%"))}</div>
        </div>
        <div class="bt-card">
          <div class="bt-label">Avg 12h Drawdown</div>
          <div class="bt-value neg">${escapeHtml(fmtPct(bt.avg_dd_12h, 2))}</div>
        </div>
        <div class="bt-card">
          <div class="bt-label">Avg 12h Return</div>
          <div class="bt-value ${retCls}">${escapeHtml(fmtPct(bt.avg_ret_12h, 2))}</div>
        </div>
      `
    );
    setText(
      "btFoot",
      `Based on ${fmtInt(barsNum)} historical closed 1h BTC candles in the ${bucketTxt} zone ` +
      `(Chance of -2.5%+ drop in 12h: ${fmtNum(bt.prob_drop_2_5pct_12h, 1, "%")}). ` +
      (bt.methodology_note ? String(bt.methodology_note) : "")
    );
  } else {
    setText("btBucketLabel", "—");
    setHtml("btGrid", `<div class="muted">Backtest stats unavailable.</div>`);
    setText("btFoot", "");
  }
}

function fmtAccuracyStatus(status) {
  const s = String(status || "INSUFFICIENT_DATA").toUpperCase();
  if (s === "OK") return { label: "Sufficient Sample", cls: "badge-bull" };
  if (s === "PRELIMINARY") return { label: "Preliminary", cls: "badge-blue" };
  return { label: "Insufficient Data", cls: "badge-side" };
}

function renderAccuracyStrip() {
  const acc = state.accuracy || {};
  const statusMeta = fmtAccuracyStatus(acc.accuracy_status);
  const indepEval = toFiniteNum(acc.indep_evaluated_count) ?? 0;
  const indepOk = toFiniteNum(acc.indep_correct_count) ?? 0;
  const indepBad = toFiniteNum(acc.indep_wrong_count) ?? 0;
  const minIndep = toFiniteNum(acc.min_indep_sample) ?? 10;
  const epEval = toFiniteNum(acc.episode_evaluated_count) ?? 0;
  const epTot = toFiniteNum(acc.episode_total_count) ?? 0;
  const epOk = toFiniteNum(acc.episode_correct_count) ?? 0;
  const epBad = toFiniteNum(acc.episode_wrong_count) ?? 0;
  const ewEff = toFiniteNum(acc.ew_effective_count) ?? 0;
  const ewTot = toFiniteNum(acc.ew_total_count) ?? 0;
  const ewPreEff = toFiniteNum(acc.ew_pre_move_effective_count) ?? 0;
  const ewPreTot = toFiniteNum(acc.ew_pre_move_total_count) ?? 0;

  const isInsufficient = String(acc.accuracy_status || "INSUFFICIENT_DATA").toUpperCase() === "INSUFFICIENT_DATA";
  const dirAccVal = !isInsufficient && toFiniteNum(acc.indep_accuracy_pct) !== null
    ? fmtNum(acc.indep_accuracy_pct, 1, "%")
    : "N/A";
  const dirAccSub = isInsufficient
    ? `Need ${Math.round(minIndep)} indep 12h evals (now ${Math.round(indepEval)})`
    : `${Math.round(indepOk)}/${Math.round(indepEval)} indep 12h`;

  const ewRateVal = !isInsufficient && toFiniteNum(acc.ew_hit_rate_pct) !== null
    ? fmtNum(acc.ew_hit_rate_pct, 1, "%")
    : "N/A";

  const epAccVal = epEval >= minIndep && toFiniteNum(acc.episode_accuracy_pct) !== null
    ? fmtNum(acc.episode_accuracy_pct, 1, "%")
    : "N/A";

  setHtml(
    "accuracyStrip",
    `
      <div class="acc-card">
        <div class="acc-label">Pending (12h)</div>
        <div class="acc-val">${escapeHtml(fmtInt(acc.pending_count, "0"))}</div>
        <div class="acc-sub muted">Rolling 15m queue</div>
      </div>
      <div class="acc-card">
        <div class="acc-label">Evaluated (v2)</div>
        <div class="acc-val">${escapeHtml(fmtInt(acc.evaluated_count, "0"))}</div>
        <div class="acc-sub muted">Unavail: ${escapeHtml(fmtInt(acc.unavailable_count, "0"))}</div>
      </div>
      <div class="acc-card">
        <div class="acc-label">Correct (Rolling)</div>
        <div class="acc-val pos">${escapeHtml(fmtInt(acc.correct_count, "0"))}</div>
        <div class="acc-sub muted">Overlapping 15m</div>
      </div>
      <div class="acc-card">
        <div class="acc-label">Incorrect (Rolling)</div>
        <div class="acc-val neg">${escapeHtml(fmtInt(acc.wrong_count, "0"))}</div>
        <div class="acc-sub muted">Overlapping 15m</div>
      </div>
      <div class="acc-card">
        <div class="acc-label">Independent (12h)</div>
        <div class="acc-val">${escapeHtml(fmtInt(indepEval, "0"))} / ${escapeHtml(fmtInt(minIndep, "10"))}</div>
        <div class="acc-sub muted">${Math.round(indepOk)} ok • ${Math.round(indepBad)} wrong</div>
      </div>
      <div class="acc-card">
        <div class="acc-label">Episodes (${Math.round(epEval)}/${Math.round(epTot)})</div>
        <div class="acc-val">${escapeHtml(epAccVal)}</div>
        <div class="acc-sub muted">${Math.round(epOk)} ok • ${Math.round(epBad)} wrong</div>
      </div>
      <div class="acc-card acc-card-wide">
        <div class="acc-label">Live Accuracy (Gated)</div>
        <div class="acc-val-row">
          <span class="acc-val">${escapeHtml(dirAccVal)}</span>
          <span class="badge ${statusMeta.cls}">${escapeHtml(statusMeta.label)}</span>
        </div>
        <div class="acc-sub muted">${escapeHtml(dirAccSub)}</div>
      </div>
      <div class="acc-card acc-card-wide">
        <div class="acc-label">Early Warn Hit Rate</div>
        <div class="acc-val">${escapeHtml(ewRateVal)}</div>
        <div class="acc-sub muted">${Math.round(ewEff)}/${Math.round(ewTot)} all • ${Math.round(ewPreEff)}/${Math.round(ewPreTot)} pre-move</div>
      </div>
    `
  );

  const legEval = toFiniteNum(acc.legacy_v1_evaluated_count) ?? 0;
  const legOk = toFiniteNum(acc.legacy_v1_correct_count) ?? 0;
  const legBad = toFiniteNum(acc.legacy_v1_wrong_count) ?? 0;
  setText(
    "accuracyMetaLine",
    `Model Filter: ${acc.model_version_filter || "v2.0-wilder"} (rolling 15m rows overlap up to 48× on a 12h horizon; headline accuracy requires ≥${Math.round(minIndep)} independent 12h-spaced evaluations). ` +
    `Excluded legacy v1 rows: ${Math.round(legEval)} eval (${Math.round(legOk)} ok / ${Math.round(legBad)} wrong). ` +
    `Avg time to ±1%: ${fmtNum(acc.avg_lead_minutes, 0, "m")} • Avg div episode: ${fmtNum(acc.avg_divergence_min, 0, "m")}.`
  );

  const rz = acc.by_risk_level && typeof acc.by_risk_level === "object" ? acc.by_risk_level : {};
  setHtml(
    "riskZoneStrip",
    ["LOW", "MODERATE", "ELEVATED", "HIGH"]
      .map((zone) => {
        const z = rz[zone] || {};
        const tot = toFiniteNum(z.total) ?? 0;
        const cor = toFiniteNum(z.correct) ?? 0;
        const wrg = toFiniteNum(z.wrong) ?? 0;
        const pend = toFiniteNum(z.pending) ?? 0;
        const indepT = toFiniteNum(z.indep_total) ?? 0;
        const accPct = toFiniteNum(z.accuracy_pct);
        const pctLabel = accPct !== null ? `${accPct.toFixed(1)}%` : "N/A";
        return `
          <div class="rz-card">
            <span class="muted">${escapeHtml(zone)}</span>
            <strong>${escapeHtml(pctLabel)} <span class="muted">(${Math.round(cor)}✓/${Math.round(wrg)}✗ • ${Math.round(tot)}ev/${Math.round(pend)}p • ${Math.round(indepT)}ind)</span></strong>
          </div>
        `;
      })
      .join("")
  );

  const cs = acc.by_comparison_state && typeof acc.by_comparison_state === "object" ? acc.by_comparison_state : {};
  setHtml(
    "compStateStrip",
    ["ALIGNED", "EARLY_WARNING", "LAGGING", "DIVERGING"]
      .map((key) => {
        const item = cs[key] || {};
        const tot = toFiniteNum(item.total) ?? 0;
        const ev = toFiniteNum(item.evaluated) ?? 0;
        const cor = toFiniteNum(item.correct) ?? 0;
        return `
          <div class="rz-card">
            <span class="muted">${escapeHtml(humanizeEnum(key))}</span>
            <strong>${Math.round(tot)} <span class="muted">(${Math.round(cor)}/${Math.round(ev)} eval)</span></strong>
          </div>
        `;
      })
      .join("")
  );
}

function renderParallel() {
  renderAccuracyStrip();

  const latest = state.parallel[0];
  if (!latest) {
    setText("parallelTsTag", "Snapshot: —");
    setHtml("modelPredStream", `<div class="muted">No parallel snapshot recorded yet.</div>`);
    setHtml("liveMarketStream", `<div class="muted">Waiting for first 15m snapshot…</div>`);
    setHtml("parallelConclusion", `<div class="muted">Comparison will appear once recorded.</div>`);
    setHtml("parallelHistoryBody", `<tr><td colspan="10" class="muted center">No comparison records yet.</td></tr>`);
    return;
  }

  setText("parallelTsTag", `Snapshot: ${fmtTimeBDT(latest.snapshot_ts)} (12h horizon)`);

  const predProb = toFiniteNum(latest.defensive_prob_pct);
  setHtml(
    "modelPredStream",
    `
      <div class="kv-item">
        <span class="kv-label">Defensive Risk</span>
        <span class="kv-val">${escapeHtml(predProb !== null ? Math.round(predProb) + "%" : "—")}</span>
      </div>
      <div class="kv-item">
        <span class="kv-label">Risk Level</span>
        <span class="kv-val">${escapeHtml(normalizeRiskLevel(latest.risk_level, predProb))}</span>
      </div>
      <div class="kv-item">
        <span class="kv-label">Predicted Direction</span>
        <span class="kv-val">${trendBadge(latest.predicted_direction)}</span>
      </div>
      <div class="kv-item">
        <span class="kv-label">Predicted Momentum</span>
        <span class="kv-val">${trendBadge(latest.predicted_momentum)}</span>
      </div>
      <div class="kv-item">
        <span class="kv-label">Early Warning</span>
        <span class="kv-val">${escapeHtml(humanizeEnum(latest.early_warning, "NONE"))}</span>
      </div>
      <div class="kv-item">
        <span class="kv-label">Reversal Risk</span>
        <span class="kv-val">${escapeHtml(fmtNum(latest.reversal_risk, 1, "%"))}</span>
      </div>
    `
  );

  const tfsObj = latest.tf_trends && typeof latest.tf_trends === "object" ? latest.tf_trends : {};
  const tfLine = TF_ORDER.map((tf) => {
    const rawEntry = tfsObj[tf];
    const trRaw = typeof rawEntry === "string" ? rawEntry : rawEntry?.trend;
    const tr = trRaw ? String(trRaw).toUpperCase().trim() : "";
    const short = tr === "BULLISH" ? "BULL" : tr === "BEARISH" ? "BEAR" : tr === "SIDEWAYS" ? "SIDE" : "—";
    return `${tf}:${short}`;
  }).join(" • ");

  setHtml(
    "liveMarketStream",
    `
      <div class="kv-item">
        <span class="kv-label">Snapshot Price</span>
        <span class="kv-val">${escapeHtml(fmtPrice(latest.live_btc_price))}</span>
      </div>
      <div class="kv-item">
        <span class="kv-label">Observed Direction</span>
        <span class="kv-val">${trendBadge(latest.actual_direction_now)}</span>
      </div>
      <div class="kv-item">
        <span class="kv-label">Observed Momentum</span>
        <span class="kv-val">${trendBadge(latest.actual_momentum)}</span>
      </div>
      <div class="kv-item">
        <span class="kv-label">Volatility (1h ATR%)</span>
        <span class="kv-val">${escapeHtml(fmtNum(latest.actual_volatility_pct, 2, "%"))}</span>
      </div>
      <div class="kv-item">
        <span class="kv-label">Market Structure</span>
        <span class="kv-val">${escapeHtml(humanizeEnum(latest.market_structure))}</span>
      </div>
      <div class="kv-item">
        <span class="kv-label">Move 1h / 4h / 24h</span>
        <span class="kv-val">${escapeHtml(fmtPct(latest.move_1h_pct, 1))} / ${escapeHtml(fmtPct(latest.move_4h_pct, 1))} / ${escapeHtml(fmtPct(latest.move_24h_pct, 1))}</span>
      </div>
      <div class="kv-item kv-wide">
        <span class="kv-label">TF Trends (5m → 1d)</span>
        <span class="kv-val muted">${escapeHtml(tfLine)}</span>
      </div>
    `
  );

  const cState = normalizeCompState(latest.live_comparison_state);
  let dueText = `12h Outcome: PENDING (due ${fmtTimeBDT(latest.evaluation_due_at)})`;
  if (latest.outcome_status === "EVALUATED") {
    dueText = `12h Evaluated: ${humanizeEnum(latest.actual_12h_direction)} (${fmtPct(latest.actual_12h_return_pct, 2)})`;
  } else if (latest.outcome_status === "UNAVAILABLE") {
    dueText = `12h Outcome: UNAVAILABLE (${latest.outcome_reason || "gap"})`;
  }

  setHtml(
    "parallelConclusion",
    `
      <div class="conc-left">
        <span class="conc-state state-${cState}">${escapeHtml(humanizeEnum(cState))}</span>
        <span class="conc-reason">${escapeHtml(latest.comparison_reason || "—")}</span>
      </div>
      <div class="conc-right">${escapeHtml(dueText)} • Div: ${escapeHtml(fmtInt(latest.divergence_duration_min, "0"))}m</div>
    `
  );

  setHtml(
    "parallelHistoryBody",
    state.parallel
      .map((r) => {
        const cs = normalizeCompState(r.live_comparison_state);
        const rp = toFiniteNum(r.defensive_prob_pct);
        const outcomeCell = r.outcome_status === "EVALUATED"
          ? trendBadge(r.actual_12h_direction)
          : r.outcome_status === "UNAVAILABLE"
            ? `<span class="badge badge-neutral">UNAVAILABLE</span>`
            : `<span class="badge badge-blue">PENDING</span>`;
        const correctCell = r.direction_correct === true
          ? `<span class="pos">YES</span>`
          : r.direction_correct === false
            ? `<span class="neg">NO</span>`
            : `<span class="muted">—</span>`;
        return `
          <tr>
            <td class="muted">${escapeHtml(fmtTimeBDT(r.snapshot_ts))}</td>
            <td>${trendBadge(r.predicted_direction)}</td>
            <td>${trendBadge(r.actual_direction_now)}</td>
            <td><span class="conc-state conc-state-sm state-${cs}">${escapeHtml(humanizeEnum(cs))}</span></td>
            <td class="num">${escapeHtml(rp !== null ? Math.round(rp) + "%" : "—")}</td>
            <td class="num">${escapeHtml(fmtPrice(r.base_btc_price))}</td>
            <td>${outcomeCell}</td>
            <td class="num">${pctSpan(r.actual_12h_return_pct)}</td>
            <td class="num">${pctSpan(r.actual_12h_max_drawdown_pct)}</td>
            <td>${correctCell}</td>
          </tr>
        `;
      })
      .join("")
  );
}

function renderMtfTable() {
  if (!state.tfs.length) {
    setText("mtfUpdatedText", "Updated: —");
    setHtml("mtfTableBody", `<tr><td colspan="10" class="muted center">No timeframe data yet.</td></tr>`);
    return;
  }
  const latestMs = state.tfs.reduce((max, r) => {
    const ms = Date.parse(r.updated_at);
    return Number.isFinite(ms) && ms > max ? ms : max;
  }, -Infinity);
  setText("mtfUpdatedText", `Updated: ${Number.isFinite(latestMs) ? fmtRelativeFromMs(latestMs) : "—"}`);

  setHtml(
    "mtfTableBody",
    state.tfs
      .map(
        (r) => `
          <tr>
            <td><strong>${escapeHtml(r.timeframe || "—")}</strong></td>
            <td>${trendBadge(r.trend_label)}</td>
            <td>${escapeHtml(humanizeEnum(r.structure_label))}</td>
            <td>${trendBadge(r.momentum_state)}</td>
            <td class="num">${escapeHtml(fmtNum(r.rsi_14, 1))}</td>
            <td class="num">${escapeHtml(fmtNum(r.adx_14, 1))}</td>
            <td class="num">${escapeHtml(fmtNum(r.plus_di, 1))} / ${escapeHtml(fmtNum(r.minus_di, 1))}</td>
            <td class="num">${pctSpan(r.roc_10)}</td>
            <td class="num">${escapeHtml(fmtNum(r.rvol, 2, "x"))}</td>
            <td class="num muted">${escapeHtml(fmtTimeBDT(r.last_candle_time))}</td>
          </tr>
        `
      )
      .join("")
  );
}

function renderEvents() {
  if (!state.events.length) {
    setHtml("eventsTableBody", `<tr><td colspan="10" class="muted center">No regime shift events recorded yet.</td></tr>`);
    return;
  }
  setHtml(
    "eventsTableBody",
    state.events
      .map(
        (e) => `
          <tr>
            <td class="muted">${escapeHtml(fmtTimeBDT(e.created_at))}</td>
            <td>${trendBadge(e.previous_mode)} → ${trendBadge(e.new_mode)}</td>
            <td class="num">${escapeHtml(fmtPrice(e.btc_price))}</td>
            <td class="num">${pctSpan(e.pre_1h_pct)}</td>
            <td class="num">${pctSpan(e.post_15m_pct)}</td>
            <td class="num">${pctSpan(e.post_30m_pct)}</td>
            <td class="num">${pctSpan(e.post_1h_pct)}</td>
            <td class="num">${pctSpan(e.post_4h_pct)}</td>
            <td class="num">${pctSpan(e.post_24h_pct)}</td>
            <td class="muted wrap-cell">${escapeHtml(e.trigger_summary || "—")}</td>
          </tr>
        `
      )
      .join("")
  );
}

function renderSnapshots() {
  if (!state.snapshots.length) {
    setHtml("snapshotsTableBody", `<tr><td colspan="7" class="muted center">No snapshots yet.</td></tr>`);
    return;
  }
  setHtml(
    "snapshotsTableBody",
    state.snapshots
      .map((s) => {
        const p = toFiniteNum(s.defensive_prob_pct);
        const risk = s.risk_level ? normalizeRiskLevel(s.risk_level, p) : "UNKNOWN";
        const riskCls =
          risk === "HIGH" ? "badge-bear"
            : risk === "ELEVATED" ? "badge-side"
              : risk === "MODERATE" ? "badge-blue"
                : risk === "LOW" ? "badge-bull"
                  : "badge-neutral";
        const sTr = [s.short_term_trend, s.medium_term_trend, s.long_term_trend]
          .map((x) => (x ? String(x) : "—"))
          .join(" / ");
        return `
          <tr>
            <td class="muted">${escapeHtml(fmtTimeBDT(s.created_at))}</td>
            <td class="num">${escapeHtml(fmtPrice(s.btc_price))}</td>
            <td class="num"><strong>${escapeHtml(p !== null ? Math.round(p) + "%" : "—")}</strong></td>
            <td>${risk !== "UNKNOWN" ? `<span class="badge ${riskCls}">${escapeHtml(risk)}</span>` : `<span class="muted">—</span>`}</td>
            <td>${trendBadge(s.overall_mode)}</td>
            <td class="muted">${escapeHtml(sTr)}</td>
            <td class="muted">${escapeHtml(humanizeEnum(s.early_shift, "NONE"))}</td>
          </tr>
        `;
      })
      .join("")
  );
}

function pdRiskBadge(riskRaw) {
  const r = riskRaw ? String(riskRaw).toUpperCase().trim() : "LOW";
  const safe = VALID_PD_RISKS.has(r) ? r : "LOW";
  const cls =
    safe === "HIGH" ? "badge-bear"
      : safe === "ELEVATED" ? "badge-side"
        : safe === "WATCH" ? "badge-blue"
          : "badge-bull";
  return { label: safe, cls };
}

function renderPredump() {
  const ps = state.predumpState;
  const pa = state.predumpAccuracy || {};
  const det = ps?.details && typeof ps.details === "object" ? ps.details : {};
  const bt = det.backtest_ref && typeof det.backtest_ref === "object" ? det.backtest_ref : null;
  const pdStatusMeta = fmtAccuracyStatus(pa.accuracy_status);
  const pdInsufficient = String(pa.accuracy_status || "INSUFFICIENT_DATA").toUpperCase() === "INSUFFICIENT_DATA";
  const pdEval = toFiniteNum(pa.evaluated_count) ?? 0;
  const pdMin = toFiniteNum(pa.min_eval_sample) ?? 10;
  const prec3 = !pdInsufficient && toFiniteNum(pa.precision_3pct_24h) !== null
    ? fmtNum(pa.precision_3pct_24h, 1, "%")
    : "N/A";
  const prec5 = !pdInsufficient && toFiniteNum(pa.precision_5pct_24h) !== null
    ? fmtNum(pa.precision_5pct_24h, 1, "%")
    : "N/A";

  setHtml(
    "predumpAccStrip",
    `
      <div class="acc-card">
        <div class="acc-label">Live Pending (24h)</div>
        <div class="acc-val">${escapeHtml(fmtInt(pa.pending_count, "0"))}</div>
      </div>
      <div class="acc-card">
        <div class="acc-label">Live Evaluated (24h)</div>
        <div class="acc-val">${escapeHtml(fmtInt(pdEval, "0"))}</div>
        <div class="acc-sub muted">Unavail: ${escapeHtml(fmtInt(pa.unavailable_count, "0"))}</div>
      </div>
      <div class="acc-card">
        <div class="acc-label">Correct / Incorrect (-3%)</div>
        <div class="acc-val"><span class="pos">${escapeHtml(fmtInt(pa.correct_3pct_count, "0"))}</span> / <span class="neg">${escapeHtml(fmtInt(pa.incorrect_3pct_count, "0"))}</span></div>
      </div>
      <div class="acc-card">
        <div class="acc-label">Live -3% Precision</div>
        <div class="acc-val-row">
          <span class="acc-val">${escapeHtml(prec3)}</span>
          <span class="badge ${pdStatusMeta.cls}">${escapeHtml(pdStatusMeta.label)}</span>
        </div>
        <div class="acc-sub muted">-5%: ${escapeHtml(prec5)} • Need ≥${Math.round(pdMin)} eval</div>
      </div>
      <div class="acc-card">
        <div class="acc-label">Live Avg 24h Max DD</div>
        <div class="acc-val">${escapeHtml(pdEval > 0 ? fmtPct(pa.avg_dd_24h, 2) : "N/A")}</div>
        <div class="acc-sub muted">Ret 24h: ${escapeHtml(pdEval > 0 ? fmtPct(pa.avg_ret_24h, 2) : "N/A")}</div>
      </div>
    `
  );

  if (bt && toFiniteNum(bt.bars) !== null) {
    const s45 = bt.score_ge_45 || {};
    const s20 = bt.score_ge_20 || {};
    setText(
      "predumpBacktestNote",
      `DB Pre-Live Backtest (${fmtInt(bt.days)}d, n=${fmtInt(bt.bars)} finalized closed 1h bars, strictly separate from live): ` +
      `Baseline -3% 24h ${fmtNum(bt.baseline_3pct_24h, 1, "%")} | ` +
      `score ≥20: ${fmtNum(s20.prec_3pct_24h, 1, "%")} (${fmtInt(s20.hits_3pct)}/${fmtInt(s20.n)}) | ` +
      `score ≥45: ${fmtNum(s45.prec_3pct_24h, 1, "%")} (${fmtInt(s45.hits_3pct)}/${fmtInt(s45.n)}). ` +
      `${bt.note || ""}`
    );
  } else {
    setText("predumpBacktestNote", "Pre-live backtest reference unavailable.");
  }

  if (!ps) {
    setText("predumpBarTag", "1h Bar: —");
    setText("predumpScoreVal", "—");
    const rb = document.getElementById("predumpRiskBadge");
    if (rb) { rb.textContent = "—"; rb.className = "badge badge-neutral"; }
    setHtml("predumpIndicators", `<div class="muted">Pre-dump state unavailable.</div>`);
    setHtml("predumpEventsBody", `<tr><td colspan="10" class="muted center">No pre-dump events yet.</td></tr>`);
    return;
  }

  const scoreNum = toFiniteNum(ps.pre_dump_score);
  const clamped = scoreNum !== null ? Math.max(0, Math.min(100, scoreNum)) : 0;
  const rbMeta = pdRiskBadge(ps.risk_level);
  const barMs = Date.parse(ps.last_1h_bar_time);
  const isBarStale = (Number.isFinite(barMs) && Date.now() - barMs > STALE_1H_BAR_MS) || det.data_stale === true;
  const finTag = det.ingest_finalized === true ? " • finalized" : "";
  const staleTag = isBarStale ? " • STALE" : "";

  setText("predumpBarTag", `1h Bar: ${fmtTimeBDT(ps.last_1h_bar_time)} (${ps.model_version || "v1.0-predump"}${finTag}${staleTag})`);
  setText("predumpScoreVal", scoreNum !== null ? String(Math.round(clamped)) : "—");
  const rb = document.getElementById("predumpRiskBadge");
  if (rb) {
    rb.textContent = rbMeta.label;
    rb.className = `badge ${rbMeta.cls}`;
  }
  const fill = document.getElementById("predumpBarFill");
  if (fill) {
    fill.className = `factor-fill ${clamped >= 55 ? "high" : clamped >= 35 ? "elev" : "low"}`;
    fill.style.width = `${clamped}%`;
  }

  const vRef = bt?.vol_climax || null;
  const dRef = bt?.rsi_div || null;
  const wRef = bt?.wick_rej || null;
  const fmtBtRef = (r) => {
    if (!r || toFiniteNum(r.n) === null) return "Pre-live backtest: —";
    return `Pre-live: ${fmtNum(r.prec_3pct_24h, 1, "%")} (${fmtInt(r.hits_3pct)}/${fmtInt(r.n)}) • ${fmtNum(r.avg_hrs_to_peak, 1, "h")} to peak / ${fmtNum(r.avg_hrs_to_3pct, 1, "h")} to -3%`;
  };

  const inds = [
    {
      name: "Volume Climax",
      pts: "+45",
      active: ps.vol_climax === true,
      meta: `RVOL ${fmtNum(det.rvol_20, 2, "x")} • RSI ${fmtNum(det.wilder_rsi_14, 1)}`,
      ref: fmtBtRef(vRef),
    },
    {
      name: "RSI Bearish Div",
      pts: "+35",
      active: ps.rsi_bear_div === true,
      meta: `RSI ${fmtNum(det.wilder_rsi_14, 1)} vs ${fmtNum(det.div_prior_rsi, 1)} (hi ${fmtPrice(det.div_prior_high)})`,
      ref: fmtBtRef(dRef),
    },
    {
      name: "Upper-Wick Rej",
      pts: "+20",
      active: ps.upper_wick_rej === true,
      meta: `Wick ${fmtNum(det.upper_wick_pct, 1, "%")} • Close pos ${fmtNum(det.close_pos_pct, 1, "%")}`,
      ref: fmtBtRef(wRef),
    },
  ];

  setHtml(
    "predumpIndicators",
    inds
      .map(
        (it) => `
          <div class="pd-ind-card${it.active ? " active" : ""}">
            <div class="pd-ind-head">
              <span class="pd-ind-name">${escapeHtml(it.name)}</span>
              <span class="pd-ind-pts">${it.active ? `ACTIVE (${escapeHtml(it.pts)})` : `OFF (${escapeHtml(it.pts)})`}</span>
            </div>
            <div class="pd-ind-meta">${escapeHtml(it.meta)}</div>
            <div class="muted">${escapeHtml(it.ref)}</div>
          </div>
        `
      )
      .join("")
  );

  if (!state.predumpEvents.length) {
    setHtml(
      "predumpEventsBody",
      `<tr><td colspan="10" class="muted center">No finalized closed 1h bars have scored ≥ 20 since deployment (forward-only tracking).</td></tr>`
    );
    return;
  }

  setHtml(
    "predumpEventsBody",
    state.predumpEvents
      .map((ev) => {
        const m = pdRiskBadge(ev.risk_level);
        const tags = [
          ev.vol_climax ? "Vol" : null,
          ev.rsi_bear_div ? "Div" : null,
          ev.upper_wick_rej ? "Wick" : null,
        ].filter(Boolean).join(" + ") || "—";
        const outCell =
          ev.outcome_status === "EVALUATED"
            ? ev.hit_3pct_drop_24h === true
              ? `<span class="badge badge-bear">DROP ≥3%</span>`
              : `<span class="badge badge-bull">NO -3%</span>`
            : ev.outcome_status === "UNAVAILABLE"
              ? `<span class="badge badge-neutral">UNAVAILABLE</span>`
              : `<span class="badge badge-blue">PENDING</span>`;
        return `
          <tr>
            <td class="muted">${escapeHtml(fmtTimeBDT(ev.bar_time))}</td>
            <td class="num"><strong>${escapeHtml(fmtInt(ev.pre_dump_score, "—"))}</strong></td>
            <td><span class="badge ${m.cls}">${escapeHtml(m.label)}</span></td>
            <td class="muted">${escapeHtml(tags)}</td>
            <td class="num">${escapeHtml(fmtPrice(ev.base_btc_price))}</td>
            <td>${outCell}</td>
            <td class="num">${pctSpan(ev.max_dd_6h_pct)}</td>
            <td class="num">${pctSpan(ev.max_dd_12h_pct)}</td>
            <td class="num">${pctSpan(ev.max_dd_24h_pct)}</td>
            <td class="num">${pctSpan(ev.ret_24h_pct)}</td>
          </tr>
        `;
      })
      .join("")
  );
}

function render() {
  const errEl = document.getElementById("errorBanner");
  if (errEl) {
    if (state.error) {
      errEl.textContent = `Could not load BTC data: ${state.error}`;
      errEl.classList.remove("hidden");
    } else {
      errEl.classList.add("hidden");
    }
  }
  [renderHero, renderBreakdown, renderPredump, renderParallel, renderMtfTable, renderEvents, renderSnapshots].forEach((fn) => {
    try {
      fn();
    } catch (err) {
      console.error(`Render error in ${fn.name}:`, err);
    }
  });
}

function startPolling() {
  if (refreshTimer) return;
  refreshTimer = setInterval(() => {
    if (document.hidden || state.loading) return;
    state.countdown -= 1;
    if (state.countdown <= 0) {
      fetchAllData();
    } else {
      updateHeartbeatText();
    }
  }, 1000);
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) {
    fetchAllData();
  }
});

const refreshBtn = document.getElementById("refreshBtn");
if (refreshBtn) refreshBtn.addEventListener("click", () => fetchAllData());

startPolling();
fetchAllData();
