// BTC Trend Monitor Dashboard (Strictly Read-Only, BTC-Only)
// Reads live data directly from Supabase Postgres (populated by pg_cron + pg_net)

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
  tab: "matrix",
  trendState: null,
  timeframes: [],
  snapshots: [],
  events: [],
  logs: [],
  config: null,
  countdown: REFRESH_INTERVAL_SEC,
  loading: false,
  error: null,
};

function fmtPrice(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n === 0) return "—";
  return n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function fmtUsd(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return "—";
  if (n >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
  return `$${n.toFixed(0)}`;
}

function fmtPct(val, sign = true, digits = 2) {
  if (val === null || val === undefined || val === "") return "—";
  const n = Number(val);
  if (!Number.isFinite(n)) return "—";
  const prefix = sign && n > 0 ? "+" : "";
  return `${prefix}${n.toFixed(digits)}%`;
}

function fmtFunding(val) {
  if (val === null || val === undefined) return "—";
  const n = Number(val) * 100;
  if (!Number.isFinite(n)) return "—";
  return `${n >= 0 ? "+" : ""}${n.toFixed(4)}%`;
}

function fmtDateTime(iso) {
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
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const m = Math.floor(diffSec / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m ago`;
  return `${Math.floor(h / 24)}d ${h % 24}h ago`;
}

function escapeHtml(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function modeBadge(mode) {
  const m = mode || "SIDEWAYS";
  const cls = m === "BULLISH" ? "badge-emerald" : m === "BEARISH" ? "badge-rose" : "badge-amber";
  return `<span class="badge ${cls}">${escapeHtml(m)}</span>`;
}

function pctCell(val) {
  if (val === null || val === undefined || val === "") return `<span style="color:var(--text-muted)">—</span>`;
  const n = Number(val);
  const color = n > 0 ? "var(--emerald)" : n < 0 ? "var(--rose)" : "var(--text-muted)";
  return `<span style="color:${color};font-family:var(--mono);font-weight:600;">${fmtPct(n, true, 2)}</span>`;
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
    const [trendRows, tfRows, snapshots, events, logs, configRows] = await Promise.all([
      sbGet("/rest/v1/btc_trend_state?select=*&limit=1"),
      sbGet("/rest/v1/btc_timeframe_state?select=*"),
      sbGet("/rest/v1/btc_trend_snapshots?select=*&order=created_at.desc&limit=120"),
      sbGet("/rest/v1/btc_regime_events?select=*&order=created_at.desc&limit=100"),
      sbGet("/rest/v1/btc_monitor_logs?select=*&order=created_at.desc&limit=40"),
      sbGet("/rest/v1/btc_config?select=*&limit=1"),
    ]);

    state.trendState = trendRows?.[0] || null;
    state.timeframes = (tfRows || []).sort((a, b) => TF_ORDER.indexOf(a.timeframe) - TF_ORDER.indexOf(b.timeframe));
    state.snapshots = snapshots || [];
    state.events = events || [];
    state.logs = logs || [];
    state.config = configRows?.[0] || null;
  } catch (err) {
    state.error = err.message || String(err);
  } finally {
    state.loading = false;
    state.countdown = REFRESH_INTERVAL_SEC;
    render();
  }
}

function renderTelemetry() {
  const ts = state.trendState;
  const errEl = document.getElementById("errorBanner");
  if (errEl) {
    if (state.error) {
      errEl.textContent = `Connection issue: ${state.error} — retrying automatically…`;
      errEl.classList.remove("hidden");
    } else {
      errEl.classList.add("hidden");
    }
  }

  const hbEl = document.getElementById("heartbeatText");
  if (hbEl) {
    hbEl.textContent = ts
      ? `Updated ${fmtRelative(ts.updated_at)} • ${String(ts.exchange_source || "binance").toUpperCase()} • Next refresh in ${state.countdown}s`
      : `Connecting… (${state.countdown}s)`;
  }

  if (!ts) return;

  document.getElementById("modelBadge").textContent = `BTC-Only • ${ts.model_version || "v1.0-backtested"}`;

  const chg = Number(ts.btc_change_24h || 0);
  document.getElementById("btcPriceVal").innerHTML = `
    $${fmtPrice(ts.btc_price)}
    <span class="badge ${chg >= 0 ? "badge-emerald" : "badge-rose"}">${fmtPct(chg)}</span>
  `;

  document.getElementById("overallModeVal").innerHTML = `
    ${modeBadge(ts.overall_mode)}
    <span style="font-size:11px;color:rgba(255,255,255,0.78);font-weight:500;">
      since ${fmtRelative(ts.mode_since)}
    </span>
  `;

  document.getElementById("btcMtfVal").innerHTML = state.timeframes
    .map((tf) => {
      const cls = tf.trend_label === "BULLISH" ? "pill-bull" : tf.trend_label === "BEARISH" ? "pill-bear" : "pill-neut";
      const arrow = tf.trend_label === "BULLISH" ? "▲" : tf.trend_label === "BEARISH" ? "▼" : "●";
      return `<span class="mtf-pill ${cls}">${escapeHtml(tf.timeframe)} ${arrow}</span>`;
    })
    .join("") || "—";

  document.getElementById("volFundingVal").innerHTML = `
    <span style="font-family:var(--mono)">${fmtUsd(ts.btc_volume_24h_usd)}</span>
    <span style="font-size:11px;color:rgba(255,255,255,0.78);">FR ${fmtFunding(ts.funding_rate)}</span>
  `;

  document.getElementById("sessionVal").innerHTML = `
    <span>${escapeHtml(ts.session_name || "OFF_HOURS")}</span>
    <span class="badge ${ts.is_weekend ? "badge-amber" : "badge-blue"}">${ts.is_weekend ? "Weekend" : "Weekday"}</span>
  `;

  // KPI cards
  const score = Number(ts.overall_score || 0);
  document.getElementById("kpiScore").textContent = `${score > 0 ? "+" : ""}${score.toFixed(1)}`;
  document.getElementById("kpiScoreSub").textContent =
    score >= 30 ? "Bullish zone (≥ +30)" : score <= -30 ? "Bearish zone (≤ -30)" : "Neutral / deadband zone";

  const str = Number(ts.strength_score || 0);
  document.getElementById("kpiStrength").textContent = `${str.toFixed(1)}`;
  document.getElementById("kpiStrengthSub").textContent =
    str >= 75 ? "Strong conviction" : str >= 50 ? "Moderate trend" : str >= 25 ? "Weak / developing" : "Choppy / range";

  const shortTag = (ts.short_term_trend || "SIDEWAYS").slice(0, 4);
  const medTag = (ts.medium_term_trend || "SIDEWAYS").slice(0, 4);
  const longTag = (ts.long_term_trend || "SIDEWAYS").slice(0, 4);
  document.getElementById("kpiHorizons").textContent = `${shortTag} / ${medTag} / ${longTag}`;
  document.getElementById("kpiPendingSub").textContent = ts.pending_mode
    ? `Confirming ${ts.pending_mode} (${ts.pending_confirm_count || 0}/${state.config?.confirm_bars_overall || 2})`
    : "No pending regime change";

  const shiftLabel = ts.early_shift === "EARLY_BULLISH_SHIFT"
    ? "EARLY BULL"
    : ts.early_shift === "EARLY_BEARISH_SHIFT"
      ? "EARLY BEAR"
      : "NONE";
  document.getElementById("kpiEarlyShift").textContent = shiftLabel;
  document.getElementById("kpiReversalSub").textContent = `Reversal risk: ${Number(ts.reversal_risk || 0).toFixed(0)}%`;

  document.getElementById("kpiDataStatus").textContent = ts.data_status || "OK";
  document.getElementById("kpiSourceSub").textContent = `Source: ${ts.exchange_source || "binance"} • Live`;

  document.getElementById("reasonSummaryChip").textContent = ts.reason_summary || "—";
  document.getElementById("tabSnapCount").textContent = state.snapshots.length;
  document.getElementById("tabEventCount").textContent = state.events.length;
}

function renderMatrix() {
  const body = document.getElementById("matrixBody");
  if (!body) return;
  if (state.timeframes.length === 0) {
    body.innerHTML = `<tr><td colspan="15" style="text-align:center;color:var(--text-muted);padding:24px;">Waiting for BTC timeframe data…</td></tr>`;
    return;
  }

  body.innerHTML = state.timeframes
    .map((tf) => {
      const score = Number(tf.direction_score || 0);
      const scoreColor = score > 0 ? "var(--emerald)" : score < 0 ? "var(--rose)" : "var(--text-muted)";
      const str = Math.max(0, Math.min(100, Number(tf.strength_score || 0)));
      const strColor = str >= 70 ? "var(--emerald)" : str >= 45 ? "var(--blue)" : "var(--amber)";
      return `
        <tr>
          <td><strong style="font-family:var(--mono);font-size:13px;">${escapeHtml(tf.timeframe)}</strong></td>
          <td><span class="badge badge-blue">${escapeHtml(tf.horizon_group)}</span></td>
          <td>${modeBadge(tf.trend_label)}</td>
          <td>${modeBadge(tf.raw_label)}</td>
          <td style="font-family:var(--mono);font-weight:700;color:${scoreColor};">${score > 0 ? "+" : ""}${score.toFixed(1)}</td>
          <td>
            <div class="btc-str-wrap">
              <span style="font-family:var(--mono);font-weight:600;min-width:34px;">${str.toFixed(0)}</span>
              <div class="btc-str-bar"><div class="btc-str-fill" style="width:${str}%;background:${strColor};"></div></div>
            </div>
          </td>
          <td style="font-family:var(--mono);font-size:12px;">${fmtPrice(tf.ma_fast)} / ${fmtPrice(tf.ma_slow)}</td>
          <td style="font-family:var(--mono);">${Number(tf.rsi_14 || 0).toFixed(1)}</td>
          <td style="font-family:var(--mono);">${Number(tf.adx_14 || 0).toFixed(1)}</td>
          <td style="font-family:var(--mono);font-size:12px;">${Number(tf.plus_di || 0).toFixed(1)} / ${Number(tf.minus_di || 0).toFixed(1)}</td>
          <td>${pctCell(tf.roc_10)}</td>
          <td style="font-family:var(--mono);font-size:12px;">${Number(tf.atr_pct || 0).toFixed(2)}% / ${Number(tf.rvol || 0).toFixed(2)}x</td>
          <td><span style="font-size:11.5px;font-weight:600;">${escapeHtml(tf.structure_label)}</span></td>
          <td>${modeBadge(tf.momentum_state === "NEUTRAL" ? "SIDEWAYS" : tf.momentum_state)}</td>
          <td style="font-size:12px;color:var(--text-dim);">${fmtDateTime(tf.last_candle_time)}</td>
        </tr>
      `;
    })
    .join("");
}

function renderTimeline() {
  const chartEl = document.getElementById("timelineChart");
  const body = document.getElementById("snapshotsBody");
  const snaps = [...state.snapshots].reverse();

  if (chartEl) {
    if (snaps.length < 2) {
      chartEl.innerHTML = `<div style="padding:28px;text-align:center;color:var(--text-muted);">Collecting snapshots… (${snaps.length} recorded so far)</div>`;
    } else {
      const w = 960;
      const h = 210;
      const pad = 28;
      const prices = snaps.map((s) => Number(s.btc_price));
      const minP = Math.min(...prices);
      const maxP = Math.max(...prices);
      const rangeP = maxP - minP || 1;
      const pts = snaps
        .map((s, i) => {
          const x = pad + (i / (snaps.length - 1)) * (w - pad * 2);
          const y = h - pad - ((Number(s.btc_price) - minP) / rangeP) * (h - pad * 2);
          return `${x.toFixed(1)},${y.toFixed(1)}`;
        })
        .join(" ");
      const dots = snaps
        .map((s, i) => {
          const x = pad + (i / (snaps.length - 1)) * (w - pad * 2);
          const y = h - pad - ((Number(s.btc_price) - minP) / rangeP) * (h - pad * 2);
          const color = s.overall_mode === "BULLISH" ? "#059669" : s.overall_mode === "BEARISH" ? "#e11d48" : "#d97706";
          return `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3" fill="${color}" />`;
        })
        .join("");

      chartEl.innerHTML = `
        <svg viewBox="0 0 ${w} ${h}" style="width:100%;height:auto;display:block;">
          <line x1="${pad}" y1="${pad}" x2="${w - pad}" y2="${pad}" stroke="#cfd8e4" stroke-dasharray="4 4" />
          <line x1="${pad}" y1="${h - pad}" x2="${w - pad}" y2="${h - pad}" stroke="#cfd8e4" stroke-dasharray="4 4" />
          <text x="${pad}" y="${pad - 8}" fill="#66758c" font-size="11" font-family="monospace">$${fmtPrice(maxP)}</text>
          <text x="${pad}" y="${h - 8}" fill="#66758c" font-size="11" font-family="monospace">$${fmtPrice(minP)}</text>
          <polyline fill="none" stroke="#0c6eb4" stroke-width="2.2" points="${pts}" />
          ${dots}
        </svg>
      `;
    }
  }

  if (body) {
    body.innerHTML = state.snapshots.length
      ? state.snapshots
          .map(
            (s) => `
        <tr>
          <td style="font-size:12px;">${fmtDateTime(s.created_at)}</td>
          <td style="font-family:var(--mono);font-weight:600;">$${fmtPrice(s.btc_price)}</td>
          <td>${modeBadge(s.overall_mode)}</td>
          <td style="font-family:var(--mono);">${Number(s.overall_score || 0).toFixed(1)}</td>
          <td style="font-family:var(--mono);">${Number(s.strength_score || 0).toFixed(1)}</td>
          <td style="font-size:12px;">${escapeHtml(s.short_term_trend)} / ${escapeHtml(s.medium_term_trend)} / ${escapeHtml(s.long_term_trend)}</td>
          <td style="font-size:12px;">${escapeHtml(s.early_shift || "NONE")}</td>
          <td style="font-family:var(--mono);">${Number(s.reversal_risk || 0).toFixed(0)}%</td>
          <td style="font-size:12px;">${escapeHtml(s.session_name)}${s.is_weekend ? " (Wknd)" : ""}</td>
        </tr>`
          )
          .join("")
      : `<tr><td colspan="9" style="text-align:center;color:var(--text-muted);padding:24px;">No snapshots yet.</td></tr>`;
  }
}

function renderEvents() {
  const body = document.getElementById("eventsBody");
  if (!body) return;
  if (!state.events.length) {
    body.innerHTML = `<tr><td colspan="11" style="text-align:center;color:var(--text-muted);padding:28px;">No confirmed regime transitions recorded yet. Hysteresis &amp; 2-bar confirmation prevent noisy flips.</td></tr>`;
    return;
  }

  body.innerHTML = state.events
    .map(
      (e) => `
      <tr>
        <td style="font-size:12px;">${fmtDateTime(e.created_at)}</td>
        <td>${modeBadge(e.previous_mode)} → ${modeBadge(e.new_mode)}</td>
        <td style="font-family:var(--mono);font-weight:600;">$${fmtPrice(e.btc_price)}</td>
        <td style="font-family:var(--mono);">${Number(e.overall_score || 0).toFixed(1)} / ${Number(e.strength_score || 0).toFixed(0)}</td>
        <td>${pctCell(e.pre_1h_pct)}</td>
        <td>${pctCell(e.post_15m_pct)}</td>
        <td>${pctCell(e.post_30m_pct)}</td>
        <td>${pctCell(e.post_1h_pct)}</td>
        <td>${pctCell(e.post_4h_pct)}</td>
        <td>${pctCell(e.post_24h_pct)}</td>
        <td style="font-size:11.5px;color:var(--text-dim);">${escapeHtml(e.trigger_summary || "")}</td>
      </tr>`
    )
    .join("");
}

function renderHealth() {
  const cfgBox = document.getElementById("configBox");
  if (cfgBox && state.config) {
    const c = state.config;
    const rows = [
      ["Model Version", c.model_version],
      ["ADX Trend Gate (4h/1d)", `>= ${c.adx_trend_threshold}`],
      ["RSI Band (4h/1d)", `${c.rsi_bear_threshold} / ${c.rsi_bull_threshold}`],
      ["RSI Band (5m/15m/1h)", `${c.short_rsi_bear} / ${c.short_rsi_bull}`],
      ["Hysteresis Enter / Exit", `±${c.composite_enter_score} / ±${c.composite_exit_score}`],
      ["Closed-Bar Confirmation (4h/1d)", `${c.confirm_bars_medium_long} bars`],
      ["Overall Mode Confirmation", `${c.confirm_bars_overall} ticks`],
      ["Min Hold Cooldown", `${c.min_hold_minutes} min`],
      ["Stale Data Guard", `${c.max_stale_minutes} min`],
      ["Primary / Fallback", `${c.primary_source} / ${c.fallback_source}`],
    ];
    cfgBox.innerHTML = `<div class="btc-cfg-grid">${rows
      .map(
        ([k, v]) =>
          `<div class="btc-cfg-row"><span>${escapeHtml(k)}</span><strong>${escapeHtml(v)}</strong></div>`
      )
      .join("")}</div>`;
  }

  const logsBody = document.getElementById("logsBody");
  if (logsBody) {
    logsBody.innerHTML = state.logs.length
      ? state.logs
          .map((l) => {
            const cls = l.status === "OK" ? "badge-emerald" : l.status === "FALLBACK" ? "badge-amber" : "badge-rose";
            return `
              <tr>
                <td style="font-size:11.5px;">${fmtDateTime(l.created_at)}</td>
                <td style="font-family:var(--mono);font-size:11.5px;">${escapeHtml(l.job_name)}</td>
                <td>${escapeHtml(l.source)}</td>
                <td><span class="badge ${cls}">${escapeHtml(l.status)}</span></td>
                <td style="font-family:var(--mono);">${l.records_processed ?? 0}</td>
                <td style="font-size:11.5px;color:var(--text-dim);">${escapeHtml(l.error_message || "—")}</td>
              </tr>`;
          })
          .join("")
      : `<tr><td colspan="6" style="text-align:center;color:var(--text-muted);padding:20px;">No monitor logs yet.</td></tr>`;
  }
}

function render() {
  renderTelemetry();
  document.querySelectorAll(".tab-btn").forEach((b) => b.classList.toggle("active", b.dataset.tab === state.tab));
  ["matrix", "timeline", "events", "health"].forEach((t) => {
    const p = document.getElementById(`panel-${t}`);
    if (p) p.classList.toggle("hidden", t !== state.tab);
  });

  if (state.tab === "matrix") renderMatrix();
  else if (state.tab === "timeline") renderTimeline();
  else if (state.tab === "events") renderEvents();
  else if (state.tab === "health") renderHealth();
}

function exportEventsCsv() {
  const headers = ["created_at", "previous_mode", "new_mode", "btc_price", "overall_score", "strength_score", "pre_1h_pct", "post_15m_pct", "post_30m_pct", "post_1h_pct", "post_4h_pct", "post_24h_pct", "trigger_summary"];
  const lines = [headers.join(",")];
  for (const e of state.events) {
    lines.push(headers.map((h) => JSON.stringify(e[h] ?? "")).join(","));
  }
  const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `btc_regime_events_${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
}

document.querySelectorAll(".tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    state.tab = btn.dataset.tab;
    render();
  });
});

document.getElementById("refreshBtn")?.addEventListener("click", () => fetchAllData());
document.getElementById("exportCsvBtn")?.addEventListener("click", exportEventsCsv);

const guideModal = document.getElementById("guideModal");
document.getElementById("openGuideBtn")?.addEventListener("click", () => guideModal?.classList.remove("hidden"));
document.getElementById("closeGuideBtn")?.addEventListener("click", () => guideModal?.classList.add("hidden"));
guideModal?.addEventListener("click", (e) => {
  if (e.target === guideModal) guideModal.classList.add("hidden");
});

fetchAllData();
setInterval(() => {
  if (state.countdown <= 1) {
    fetchAllData();
  } else {
    state.countdown -= 1;
    const hbEl = document.getElementById("heartbeatText");
    if (hbEl && state.trendState) {
      hbEl.textContent = `Updated ${fmtRelative(state.trendState.updated_at)} • ${String(state.trendState.exchange_source || "binance").toUpperCase()} • Next refresh in ${state.countdown}s`;
    }
  }
}, 1000);
