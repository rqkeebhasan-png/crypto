// BTC Radar — Pure Defensive Probability & Trend Insight Dashboard
// Reads live BTC telemetry directly from Supabase Postgres (no trading signals).

const SUPABASE_URL = "https://fexmblxilqthhpoewaej.supabase.co";
const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_DRKj7sROCk9fXsgULRlhDw_FvvReMob";
const REFRESH_INTERVAL_SEC = 15;

const HEADERS = {
  apikey: SUPABASE_PUBLISHABLE_KEY,
  Authorization: `Bearer ${SUPABASE_PUBLISHABLE_KEY}`,
  "Content-Type": "application/json",
};

const TF_ORDER = ["5m", "15m", "1h", "4h", "1d"];

const state = {
  trend: null,
  tfs: [],
  events: [],
  snapshots: [],
  parallel: [],
  accuracy: null,
  loading: false,
  error: null,
  countdown: REFRESH_INTERVAL_SEC,
};

function fmtPrice(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return "—";
  return "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function fmtPct(val, decimals = 2) {
  const n = Number(val);
  if (!Number.isFinite(n)) return "—";
  const prefix = n > 0 ? "+" : "";
  return `${prefix}${n.toFixed(decimals)}%`;
}

function fmtNum(val, decimals = 1) {
  const n = Number(val);
  if (!Number.isFinite(n)) return "—";
  return n.toFixed(decimals);
}

function fmtTimeBDT(iso) {
  if (!iso) return "—";
  return (
    new Date(iso).toLocaleString("en-GB", {
      timeZone: "Asia/Dhaka",
      month: "short",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    }) + " BDT"
  );
}

function fmtRelative(iso) {
  if (!iso) return "—";
  const s = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m ago`;
}

function escapeHtml(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function trendBadge(label) {
  const t = String(label || "SIDEWAYS").toUpperCase();
  if (t === "BULLISH") return `<span class="badge badge-bull">BULLISH</span>`;
  if (t === "BEARISH") return `<span class="badge badge-bear">BEARISH</span>`;
  return `<span class="badge badge-side">${escapeHtml(t)}</span>`;
}

function horizonPill(prefix, label) {
  const t = String(label || "SIDEWAYS").toUpperCase();
  const cls = t === "BULLISH" ? "bull" : t === "BEARISH" ? "bear" : "side";
  return `<span class="h-pill ${cls}">${prefix}: ${escapeHtml(t)}</span>`;
}

function pctSpan(val) {
  if (val === null || val === undefined || val === "") return `<span class="muted">—</span>`;
  const n = Number(val);
  if (!Number.isFinite(n)) return `<span class="muted">—</span>`;
  const cls = n > 0 ? "pos" : n < 0 ? "neg" : "";
  return `<span class="${cls}">${fmtPct(n, 2)}</span>`;
}

async function sbGet(path) {
  const res = await fetch(`${SUPABASE_URL}${path}`, { headers: HEADERS });
  if (!res.ok) throw new Error(`Supabase HTTP ${res.status}`);
  return res.json();
}

async function fetchAllData() {
  if (state.loading) return;
  state.loading = true;
  state.error = null;
  try {
    const [trendRows, tfRows, eventRows, snapRows, parallelRows, accRows] = await Promise.all([
      sbGet("/rest/v1/btc_trend_state?select=*&id=eq.1"),
      sbGet("/rest/v1/btc_timeframe_state?select=*"),
      sbGet("/rest/v1/btc_regime_events?select=*&order=created_at.desc&limit=20"),
      sbGet("/rest/v1/btc_trend_snapshots?select=*&order=created_at.desc&limit=24"),
      sbGet("/rest/v1/v_btc_parallel_latest?select=*&order=snapshot_ts.desc&limit=20"),
      sbGet("/rest/v1/v_btc_model_accuracy?select=*"),
    ]);
    state.trend = trendRows?.[0] || null;
    state.tfs = (tfRows || []).sort(
      (a, b) => TF_ORDER.indexOf(a.timeframe) - TF_ORDER.indexOf(b.timeframe)
    );
    state.events = eventRows || [];
    state.snapshots = snapRows || [];
    state.parallel = parallelRows || [];
    state.accuracy = accRows?.[0] || null;
  } catch (err) {
    state.error = err.message || String(err);
  } finally {
    state.loading = false;
    state.countdown = REFRESH_INTERVAL_SEC;
    render();
  }
}

function setText(id, text) {
  const el = document.getElementById(id);
  if (el) el.textContent = text;
}

function setHtml(id, html) {
  const el = document.getElementById(id);
  if (el) el.innerHTML = html;
}

function renderHero() {
  const t = state.trend;
  const hb = document.getElementById("heartbeatText");
  if (!t) {
    if (hb) hb.textContent = state.error ? "Connection error — retrying…" : "No BTC state found";
    return;
  }

  const pct = Number(t.defensive_prob_pct ?? 0);
  const risk = String(t.risk_level || "LOW").toUpperCase();
  const bd = t.prob_breakdown || {};

  if (hb) {
    hb.textContent = state.error
      ? `Refresh failed • Retrying in ${state.countdown}s`
      : `Updated ${fmtRelative(t.updated_at)} • Next refresh in ${state.countdown}s`;
  }

  setText("dataStatusPill", t.data_status === "STALE" ? "DATA STALE" : "LIVE 24/7");

  const riskBadge = document.getElementById("riskBadge");
  if (riskBadge) {
    riskBadge.textContent = `${risk} RISK`;
    riskBadge.className = `risk-badge risk-${risk}`;
  }

  setText("probPctVal", `${Math.round(pct)}%`);
  const fill = document.getElementById("probBarFill");
  if (fill) {
    fill.style.width = `${Math.max(0, Math.min(100, pct))}%`;
    fill.className = `prob-bar-fill risk-${risk}`;
  }

  // Alerts
  const alerts = [];
  if (t.early_shift && t.early_shift !== "NONE") {
    const isBear = t.early_shift.includes("BEAR");
    alerts.push(
      `<span class="alert-pill ${isBear ? "danger" : ""}">${escapeHtml(
        t.early_shift.replaceAll("_", " ")
      )}</span>`
    );
  }
  if (bd.oversold_bounce_risk) {
    alerts.push(
      `<span class="alert-pill warn">Oversold Bounce Risk (5m/15m RSI ≤ 25)</span>`
    );
  }
  if (pct >= 70) {
    alerts.push(`<span class="alert-pill danger">High Defensive Pressure</span>`);
  } else if (pct >= 50) {
    alerts.push(`<span class="alert-pill warn">Early Bearish Zone (50–69%)</span>`);
  } else {
    alerts.push(`<span class="alert-pill">No Strong Defensive Trigger</span>`);
  }
  setHtml("probAlerts", alerts.join(""));

  // Telemetry cards
  setText("btcPriceVal", fmtPrice(t.btc_price));
  const c24 = Number(t.btc_change_24h || 0);
  setText("btc24hVal", `24h: ${fmtPct(c24, 2)}`);

  setText("velocityVal", `${fmtPct(t.drop_1h_pct, 2)} / ${fmtPct(t.drop_4h_pct, 2)}`);
  const fr = t.funding_rate !== null && t.funding_rate !== undefined && Number.isFinite(Number(t.funding_rate))
    ? `${(Number(t.funding_rate) * 100).toFixed(4)}%`
    : "—";
  setText("fundingVal", `Funding: ${fr}`);

  setHtml(
    "horizonRow",
    [
      horizonPill("S", t.short_term_trend),
      horizonPill("M", t.medium_term_trend),
      horizonPill("L", t.long_term_trend),
    ].join("")
  );
  setText("earlyShiftVal", `Overall Score: ${fmtNum(t.overall_score, 1)} (${t.overall_mode || "—"})`);

  setText("sessionVal", String(t.session_name || "OFF_HOURS").replaceAll("_", " "));
  setText(
    "sourceVal",
    `Feed: ${String(t.exchange_source || "binance").toUpperCase()}${t.is_weekend ? " • Weekend" : ""}`
  );
}

function barClass(score, max) {
  const ratio = max > 0 ? score / max : 0;
  if (ratio >= 0.7) return "high";
  if (ratio >= 0.45) return "elev";
  return "low";
}

function renderBreakdown() {
  const t = state.trend;
  const listEl = document.getElementById("factorsList");
  if (!t || !t.prob_breakdown) {
    listEl.innerHTML = `<div class="muted">Breakdown unavailable.</div>`;
    return;
  }
  const bd = t.prob_breakdown;
  document.getElementById("breakdownPctInline").textContent = `${Math.round(
    Number(t.defensive_prob_pct || 0)
  )}%`;
  document.getElementById("modelVersionTag").textContent = t.model_version || "v1.0-prob";

  const items = [
    {
      name: "Short-Term Breakdown (5m & 15m)",
      score: bd.short_term?.score ?? 0,
      max: bd.short_term?.max ?? 25,
      detail: `15m ${bd.short_term?.tf_15m_structure || "—"} • 15m RSI ${fmtNum(
        bd.short_term?.tf_15m_rsi,
        1
      )} • 5m RSI ${fmtNum(bd.short_term?.tf_5m_rsi, 1)}`,
    },
    {
      name: "Medium-Term Pressure (1h)",
      score: bd.medium_1h?.score ?? 0,
      max: bd.medium_1h?.max ?? 30,
      detail: `RSI ${fmtNum(bd.medium_1h?.rsi, 1)} • ADX ${fmtNum(
        bd.medium_1h?.adx,
        1
      )} • +DI ${fmtNum(bd.medium_1h?.plus_di, 1)} / -DI ${fmtNum(
        bd.medium_1h?.minus_di,
        1
      )} • RVOL ${fmtNum(bd.medium_1h?.rvol, 2)}`,
    },
    {
      name: "4H Trend Context (4h)",
      score: bd.context_4h?.score ?? 0,
      max: bd.context_4h?.max ?? 20,
      detail: `RSI ${fmtNum(bd.context_4h?.rsi, 1)} • ADX ${fmtNum(
        bd.context_4h?.adx,
        1
      )} • +DI ${fmtNum(bd.context_4h?.plus_di, 1)} / -DI ${fmtNum(
        bd.context_4h?.minus_di,
        1
      )}`,
    },
    {
      name: "Daily Overextension (1d)",
      score: bd.daily_1d?.score ?? 0,
      max: bd.daily_1d?.max ?? 10,
      detail: `Trend ${bd.daily_1d?.trend || "—"} • RSI ${fmtNum(bd.daily_1d?.rsi, 1)}`,
    },
    {
      name: "Live Drop Velocity & Funding",
      score: bd.velocity?.score ?? 0,
      max: bd.velocity?.max ?? 15,
      detail: `1h ${fmtPct(bd.velocity?.drop_1h_pct, 2)} • 4h ${fmtPct(
        bd.velocity?.drop_4h_pct,
        2
      )} • Funding ${
        bd.velocity?.funding_rate !== null && bd.velocity?.funding_rate !== undefined
          ? (Number(bd.velocity.funding_rate) * 100).toFixed(4) + "%"
          : "—"
      }`,
    },
  ];

  listEl.innerHTML = items
    .map((it) => {
      const w = it.max > 0 ? Math.min(100, (Number(it.score) / Number(it.max)) * 100) : 0;
      const cls = barClass(Number(it.score), Number(it.max));
      return `
        <div class="factor-item">
          <div class="factor-top">
            <span class="factor-name">${escapeHtml(it.name)}</span>
            <span class="factor-score">${it.score} / ${it.max} pts</span>
          </div>
          <div class="factor-track">
            <div class="factor-fill ${cls}" style="width:${w.toFixed(1)}%"></div>
          </div>
          <div class="factor-detail">${escapeHtml(it.detail)}</div>
        </div>
      `;
    })
    .join("");

  // Backtest stats panel
  const bt = bd.backtest_1h_stats;
  if (bt) {
    setText("btBucketLabel", `${bt.bucket}%`);
    const avgRet = Number(bt.avg_ret_12h || 0);
    setHtml("btGrid", `
      <div class="bt-card">
        <div class="bt-label">Chance of -1.5%+ Drop (12h)</div>
        <div class="bt-value neg">${fmtNum(bt.prob_drop_1_5pct_12h, 1)}%</div>
      </div>
      <div class="bt-card">
        <div class="bt-label">Closed Lower 12h Later</div>
        <div class="bt-value">${fmtNum(bt.pct_closed_lower_12h, 1)}%</div>
      </div>
      <div class="bt-card">
        <div class="bt-label">Avg 12h Drawdown</div>
        <div class="bt-value neg">${fmtPct(bt.avg_dd_12h, 2)}</div>
      </div>
      <div class="bt-card">
        <div class="bt-label">Avg 12h Return</div>
        <div class="bt-value ${avgRet >= 0 ? "pos" : "neg"}">${fmtPct(avgRet, 2)}</div>
      </div>
    `);
    setText("btFoot",
      `Based on ${bt.bars_tested} historical closed 1h BTC candles in the ${bt.bucket}% zone ` +
      `(Chance of -2.5%+ drop in 12h: ${fmtNum(bt.prob_drop_2_5pct_12h, 1)}%).`
    );
  } else {
    setText("btBucketLabel", "—");
    setHtml("btGrid", `<div class="muted">Backtest stats unavailable.</div>`);
    setText("btFoot", "");
  }
}

function renderMtfTable() {
  const tbody = document.getElementById("mtfTableBody");
  if (!state.tfs.length) {
    tbody.innerHTML = `<tr><td colspan="10" class="muted center">No timeframe data yet.</td></tr>`;
    return;
  }
  const latestUpdate = state.tfs.reduce(
    (max, r) => (r.updated_at && r.updated_at > max ? r.updated_at : max),
    ""
  );
  document.getElementById("mtfUpdatedText").textContent = `Updated: ${fmtRelative(latestUpdate)}`;

  tbody.innerHTML = state.tfs
    .map(
      (r) => `
      <tr>
        <td><strong>${escapeHtml(r.timeframe)}</strong></td>
        <td>${trendBadge(r.trend_label)}</td>
        <td>${escapeHtml(String(r.structure_label || "—").replaceAll("_", " "))}</td>
        <td>${trendBadge(r.momentum_state)}</td>
        <td class="num">${fmtNum(r.rsi_14, 1)}</td>
        <td class="num">${fmtNum(r.adx_14, 1)}</td>
        <td class="num">${fmtNum(r.plus_di, 1)} / ${fmtNum(r.minus_di, 1)}</td>
        <td class="num">${pctSpan(r.roc_10)}</td>
        <td class="num">${fmtNum(r.rvol, 2)}x</td>
        <td class="num muted">${fmtTimeBDT(r.last_candle_time)}</td>
      </tr>
    `
    )
    .join("");
}

function renderEvents() {
  const tbody = document.getElementById("eventsTableBody");
  if (!state.events.length) {
    tbody.innerHTML = `<tr><td colspan="9" class="muted center">No regime shift events recorded yet.</td></tr>`;
    return;
  }
  tbody.innerHTML = state.events
    .map(
      (e) => `
      <tr>
        <td class="muted">${fmtTimeBDT(e.created_at)}</td>
        <td>${trendBadge(e.previous_mode)} → ${trendBadge(e.new_mode)}</td>
        <td class="num">${fmtPrice(e.btc_price)}</td>
        <td class="num">${pctSpan(e.pre_1h_pct)}</td>
        <td class="num">${pctSpan(e.post_15m_pct)}</td>
        <td class="num">${pctSpan(e.post_1h_pct)}</td>
        <td class="num">${pctSpan(e.post_4h_pct)}</td>
        <td class="num">${pctSpan(e.post_24h_pct)}</td>
        <td class="muted">${escapeHtml(e.trigger_summary || "—")}</td>
      </tr>
    `
    )
    .join("");
}

function renderSnapshots() {
  const tbody = document.getElementById("snapshotsTableBody");
  if (!state.snapshots.length) {
    tbody.innerHTML = `<tr><td colspan="7" class="muted center">No snapshots yet.</td></tr>`;
    return;
  }
  tbody.innerHTML = state.snapshots
    .map((s) => {
      const p = s.defensive_prob_pct;
      const risk = s.risk_level || "—";
      const riskCls =
        risk === "HIGH" ? "badge-bear" : risk === "ELEVATED" ? "badge-side" : risk === "MODERATE" ? "badge-blue" : "badge-bull";
      return `
        <tr>
          <td class="muted">${fmtTimeBDT(s.created_at)}</td>
          <td class="num">${fmtPrice(s.btc_price)}</td>
          <td class="num"><strong>${p !== null && p !== undefined ? Math.round(Number(p)) + "%" : "—"}</strong></td>
          <td>${p !== null && p !== undefined ? `<span class="badge ${riskCls}">${escapeHtml(risk)}</span>` : "—"}</td>
          <td>${trendBadge(s.overall_mode)}</td>
          <td class="muted">${escapeHtml(s.short_term_trend)} / ${escapeHtml(s.medium_term_trend)} / ${escapeHtml(s.long_term_trend)}</td>
          <td class="muted">${escapeHtml(String(s.early_shift || "NONE").replaceAll("_", " "))}</td>
        </tr>
      `;
    })
    .join("");
}

function renderParallel() {
  const latest = state.parallel[0];
  const tsTag = document.getElementById("parallelTsTag");
  const modelEl = document.getElementById("modelPredStream");
  const liveEl = document.getElementById("liveMarketStream");
  const concEl = document.getElementById("parallelConclusion");
  const accEl = document.getElementById("accuracyStrip");
  const tbody = document.getElementById("parallelHistoryBody");

  if (!latest) {
    if (tsTag) tsTag.textContent = "Snapshot: —";
    if (modelEl) modelEl.innerHTML = `<div class="muted">No parallel snapshot recorded yet.</div>`;
    if (liveEl) liveEl.innerHTML = `<div class="muted">Waiting for first 15m snapshot…</div>`;
    if (concEl) concEl.innerHTML = `<div class="muted">Comparison will appear once recorded.</div>`;
    if (tbody) tbody.innerHTML = `<tr><td colspan="10" class="muted center">No comparison records yet.</td></tr>`;
    return;
  }

  if (tsTag) tsTag.textContent = `Snapshot: ${fmtTimeBDT(latest.snapshot_ts)} (12h horizon)`;

  // Stream 1: Model Prediction
  modelEl.innerHTML = `
    <div class="kv-item">
      <span class="kv-label">Defensive Prob</span>
      <span class="kv-val">${Math.round(Number(latest.defensive_prob_pct || 0))}%</span>
    </div>
    <div class="kv-item">
      <span class="kv-label">Risk Level</span>
      <span class="kv-val">${escapeHtml(latest.risk_level)}</span>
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
      <span class="kv-val">${escapeHtml(String(latest.early_warning || "NONE").replaceAll("_", " "))}</span>
    </div>
    <div class="kv-item">
      <span class="kv-label">Reversal Risk</span>
      <span class="kv-val">${fmtNum(latest.reversal_risk, 1)}%</span>
    </div>
  `;

  // Stream 2: Live Market Reality
  const tfsObj = latest.tf_trends || {};
  const tfLine = TF_ORDER.map((tf) => {
    const tr = tfsObj[tf]?.trend;
    const short = tr === "BULLISH" ? "BULL" : tr === "BEARISH" ? "BEAR" : tr === "SIDEWAYS" ? "SIDE" : "—";
    return `${tf}:${short}`;
  }).join("  •  ");
  const hasVol =
    latest.actual_volatility_pct !== null &&
    latest.actual_volatility_pct !== undefined &&
    Number.isFinite(Number(latest.actual_volatility_pct));

  liveEl.innerHTML = `
    <div class="kv-item">
      <span class="kv-label">Live BTC Price</span>
      <span class="kv-val">${fmtPrice(latest.live_btc_price)}</span>
    </div>
    <div class="kv-item">
      <span class="kv-label">Actual Direction (Now)</span>
      <span class="kv-val">${trendBadge(latest.actual_direction_now)}</span>
    </div>
    <div class="kv-item">
      <span class="kv-label">Actual Momentum</span>
      <span class="kv-val">${trendBadge(latest.actual_momentum)}</span>
    </div>
    <div class="kv-item">
      <span class="kv-label">Volatility (1h ATR%)</span>
      <span class="kv-val">${hasVol ? fmtNum(latest.actual_volatility_pct, 2) + "%" : "—"}</span>
    </div>
    <div class="kv-item">
      <span class="kv-label">Market Structure</span>
      <span class="kv-val">${escapeHtml(String(latest.market_structure || "RANGING").replaceAll("_", " "))}</span>
    </div>
    <div class="kv-item">
      <span class="kv-label">Move 1h / 4h / 24h</span>
      <span class="kv-val">${fmtPct(latest.move_1h_pct, 1)} / ${fmtPct(latest.move_4h_pct, 1)} / ${fmtPct(latest.move_24h_pct, 1)}</span>
    </div>
    <div class="kv-item kv-wide">
      <span class="kv-label">TF Trends (5m → 1d)</span>
      <span class="kv-val muted">${escapeHtml(tfLine)}</span>
    </div>
  `;

  // Conclusion bar
  const cState = latest.live_comparison_state || "ALIGNED";
  const dueText = latest.outcome_status === "EVALUATED"
    ? `12h Outcome Evaluated: ${latest.actual_12h_direction} (${fmtPct(latest.actual_12h_return_pct, 2)})`
    : `12h Outcome: PENDING (due ${fmtTimeBDT(latest.evaluation_due_at)})`;
  concEl.innerHTML = `
    <div class="conc-left">
      <span class="conc-state state-${escapeHtml(cState)}">${escapeHtml(cState.replaceAll("_", " "))}</span>
      <span class="conc-reason">${escapeHtml(latest.comparison_reason || "—")}</span>
    </div>
    <div class="conc-right">${escapeHtml(dueText)} • Div: ${latest.divergence_duration_min || 0}m</div>
  `;

  // Accuracy summary (only EVALUATED 12h outcomes)
  const acc = state.accuracy || {};
  accEl.innerHTML = `
    <div class="acc-card">
      <div class="acc-label">Evaluated (12h)</div>
      <div class="acc-val">${acc.evaluated_count ?? 0}</div>
    </div>
    <div class="acc-card">
      <div class="acc-label">Pending (12h)</div>
      <div class="acc-val">${acc.pending_count ?? 0}</div>
    </div>
    <div class="acc-card">
      <div class="acc-label">Direction Accuracy</div>
      <div class="acc-val">${acc.direction_accuracy_pct !== null && acc.direction_accuracy_pct !== undefined ? fmtNum(acc.direction_accuracy_pct, 1) + "%" : "—"}</div>
    </div>
    <div class="acc-card">
      <div class="acc-label">Early Warn Hit Rate</div>
      <div class="acc-val">${acc.ew_hit_rate_pct !== null && acc.ew_hit_rate_pct !== undefined ? fmtNum(acc.ew_hit_rate_pct, 1) + "%" : "—"}</div>
    </div>
    <div class="acc-card">
      <div class="acc-label">Avg Lead Time</div>
      <div class="acc-val">${acc.avg_lead_minutes !== null && acc.avg_lead_minutes !== undefined ? acc.avg_lead_minutes + "m" : "—"}</div>
    </div>
    <div class="acc-card">
      <div class="acc-label">Avg Divergence</div>
      <div class="acc-val">${acc.avg_divergence_min !== null && acc.avg_divergence_min !== undefined ? acc.avg_divergence_min + "m" : "—"}</div>
    </div>
  `;

  // Risk zone accuracy strip
  const rz = acc.by_risk_level || {};
  const rzEl = document.getElementById("riskZoneStrip");
  if (rzEl) {
    rzEl.innerHTML = ["LOW", "MODERATE", "ELEVATED", "HIGH"]
      .map((zone) => {
        const z = rz[zone] || { total: 0, correct: 0 };
        const pct = z.total > 0 ? `${Math.round((z.correct / z.total) * 100)}% (${z.correct}/${z.total})` : `— (0)`;
        return `<div class="rz-card"><span class="muted">${zone} Zone</span><strong>${pct}</strong></div>`;
      })
      .join("");
  }

  // History table
  tbody.innerHTML = state.parallel
    .map((r) => {
      const outcomeCell = r.outcome_status === "EVALUATED"
        ? trendBadge(r.actual_12h_direction)
        : `<span class="badge badge-blue">PENDING</span>`;
      const correctCell = r.direction_correct === true
        ? `<span class="pos">YES</span>`
        : r.direction_correct === false
          ? `<span class="neg">NO</span>`
          : `<span class="muted">—</span>`;
      return `
        <tr>
          <td class="muted">${fmtTimeBDT(r.snapshot_ts)}</td>
          <td>${trendBadge(r.predicted_direction)}</td>
          <td>${trendBadge(r.actual_direction_now)}</td>
          <td><span class="conc-state state-${escapeHtml(r.live_comparison_state)}" style="font-size:10px;padding:2px 8px;">${escapeHtml(String(r.live_comparison_state).replaceAll("_", " "))}</span></td>
          <td class="num">${Math.round(Number(r.defensive_prob_pct || 0))}%</td>
          <td class="num">${fmtPrice(r.base_btc_price)}</td>
          <td>${outcomeCell}</td>
          <td class="num">${pctSpan(r.actual_12h_return_pct)}</td>
          <td class="num">${pctSpan(r.actual_12h_max_drawdown_pct)}</td>
          <td>${correctCell}</td>
        </tr>
      `;
    })
    .join("");
}

function render() {
  const errEl = document.getElementById("errorBanner");
  if (state.error) {
    errEl.textContent = `Could not load BTC data: ${state.error}`;
    errEl.classList.remove("hidden");
  } else {
    errEl.classList.add("hidden");
  }
  renderHero();
  renderBreakdown();
  renderParallel();
  renderMtfTable();
  renderEvents();
  renderSnapshots();
}

document.getElementById("refreshBtn")?.addEventListener("click", () => fetchAllData());

setInterval(() => {
  if (state.loading) return;
  state.countdown -= 1;
  if (state.countdown <= 0) {
    fetchAllData();
  } else {
    const hb = document.getElementById("heartbeatText");
    if (hb && state.trend) {
      hb.textContent = state.error
        ? `Refresh failed • Retrying in ${state.countdown}s`
        : `Updated ${fmtRelative(state.trend.updated_at)} • Next refresh in ${state.countdown}s`;
    }
  }
}, 1000);

fetchAllData();
