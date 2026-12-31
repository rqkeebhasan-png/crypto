// Automated 24/7 Crypto Signal Dashboard
// Reads live data directly from Supabase Postgres (populated 24/7 by pg_cron + pg_net)

const SUPABASE_URL = "https://fexmblxilqthhpoewaej.supabase.co";
const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_DRKj7sROCk9fXsgULRlhDw_FvvReMob";
const REFRESH_INTERVAL_SEC = 15;
const PEAK_GAIN_ALERT_THRESHOLD_PCT = 3.0;
const NOTIFIED_STORAGE_KEY = "signalpulse_peak3_notified_ids";

const HEADERS = {
  apikey: SUPABASE_PUBLISHABLE_KEY,
  Authorization: `Bearer ${SUPABASE_PUBLISHABLE_KEY}`,
  "Content-Type": "application/json",
};

const STRATEGY_META = {
  CRT_SCALP: { label: "CRT Scalp", cls: "badge-violet" },
  SESSION_FVG: { label: "Session FVG", cls: "badge-blue" },
  SWING_FIB_FVG: { label: "Swing Fib+FVG", cls: "badge-amber" },
  PUMP_INTEL: { label: "Pump Intel", cls: "badge-emerald" },
};

const state = {
  tab: "active",
  signals: [],
  snapshot: null,
  stats: null,
  equityCurve: null,
  logs: [],
  screener: [],
  search: "",
  strategyFilter: "ALL",
  outcomeFilter: "ALL",
  simSizeUsd: 100,
  countdown: REFRESH_INTERVAL_SEC,
  loading: false,
  error: null,
  openReasons: new Set(),
  closingIds: new Set(),
  closingAll: false,
};

function fmtPrice(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return "-";
  if (n >= 1000) return n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (n >= 10) return n.toFixed(4);
  if (n >= 1) return n.toFixed(5);
  if (n >= 0.01) return n.toFixed(6);
  if (n >= 0.0001) return n.toFixed(7);
  return n.toFixed(8);
}

function fmtUsd(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return "-";
  if (n >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `$${(n / 1e3).toFixed(0)}K`;
  return `$${n.toFixed(0)}`;
}

function fmtPct(val, sign = true) {
  const n = Number(val);
  if (!Number.isFinite(n)) return "-";
  const prefix = sign && n > 0 ? "+" : "";
  return `${prefix}${n.toFixed(2)}%`;
}

function fmtDateTime(iso) {
  if (!iso) return "-";
  const d = new Date(iso);
  return d.toLocaleString("en-GB", {
    timeZone: "Asia/Dhaka",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  }) + " BDT";
}

function fmtRelative(iso) {
  if (!iso) return "-";
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const m = Math.floor(diffSec / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m ago`;
  return `${Math.floor(h / 24)}d ${h % 24}h ago`;
}

function fmtRemaining(iso) {
  if (!iso) return "-";
  const diffMs = new Date(iso).getTime() - Date.now();
  if (diffMs <= 0) return "Expiring…";
  const m = Math.floor(diffMs / 60000);
  const h = Math.floor(m / 60);
  if (h >= 24) return `${Math.floor(h / 24)}d ${h % 24}h left`;
  return `${h}h ${m % 60}m left`;
}

function fmtDuration(startIso, endIso) {
  if (!startIso || !endIso) return "-";
  const mins = Math.max(1, Math.round((new Date(endIso) - new Date(startIso)) / 60000));
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  if (h < 24) return `${h}h ${mins % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

function escapeHtml(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

async function sbGet(path) {
  const res = await fetch(`${SUPABASE_URL}${path}`, { headers: HEADERS });
  if (!res.ok) throw new Error(`Supabase HTTP ${res.status}`);
  return res.json();
}

async function sbRpc(fnName, params = {}) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fnName}`, {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify(params),
  });
  if (!res.ok) throw new Error(`RPC ${fnName} HTTP ${res.status}`);
  return res.json();
}

let toastTimer = null;
function showToast(message, isError = false) {
  const el = document.getElementById("toastBanner");
  if (!el) return;
  el.textContent = message;
  el.classList.toggle("is-error", isError);
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.add("hidden");
  }, 5500);
}

async function handleManualTakeProfit(sig) {
  if (!sig || state.closingIds.has(sig.id)) return;
  const pnl = Number(sig.pnl_pct || 0);
  const usdPnl = (state.simSizeUsd * pnl) / 100;
  const usdStr = `${usdPnl >= 0 ? "+" : "-"}$${Math.abs(usdPnl).toFixed(2)}`;
  const confirmed = window.confirm(
    `Manually close ${sig.symbol} as TP_HIT at the current market price (~$${fmtPrice(sig.current_price)}, ${fmtPct(pnl)} / ${usdStr})?`
  );
  if (!confirmed) return;

  state.closingIds.add(sig.id);
  renderActiveSignals();

  try {
    const result = await sbRpc("manual_take_profit", { p_signal_id: sig.id });
    if (!result || result.ok !== true) {
      throw new Error(result?.error || "Could not close signal as TP_HIT");
    }
    showToast(
      `Manually closed ${result.symbol || sig.symbol} as TP_HIT at $${fmtPrice(result.exit_price)} (${fmtPct(result.pnl_pct)}).`
    );
    await fetchAllData();
  } catch (err) {
    showToast(`Take Profit failed for ${sig.symbol}: ${err.message || err}`, true);
  } finally {
    state.closingIds.delete(sig.id);
    if (state.tab === "active") renderActiveSignals();
  }
}

async function handleCloseAllActive() {
  const activeCount = Number(state.stats?.active_count || state.signals.filter((s) => s.status === "ACTIVE").length || 0);
  if (state.closingAll || activeCount === 0) return;

  const confirmed = window.confirm(
    `Close all ${activeCount} currently active signal${activeCount === 1 ? "" : "s"} as EXPIRED at their current market prices?`
  );
  if (!confirmed) return;

  state.closingAll = true;
  updateCloseAllButton();

  try {
    const result = await sbRpc("close_all_active_signals", { p_reset_seq: false });
    if (!result || result.ok !== true) {
      throw new Error(result?.error || "Could not close active signals");
    }
    showToast(`Closed ${result.closed_count ?? activeCount} active signal(s) as EXPIRED.`);
    await fetchAllData();
  } catch (err) {
    showToast(`Close All failed: ${err.message || err}`, true);
  } finally {
    state.closingAll = false;
    updateCloseAllButton();
  }
}

function updateCloseAllButton() {
  const btn = document.getElementById("closeAllBtn");
  if (!btn) return;
  const activeCount = state.signals.filter((s) => s.status === "ACTIVE").length;
  btn.disabled = state.closingAll || activeCount === 0;
  btn.textContent = state.closingAll ? "Closing…" : activeCount > 0 ? `Close All (${activeCount})` : "Close All";
}

async function fetchAllData() {
  if (state.loading) return;
  state.loading = true;
  state.error = null;
  try {
    const [signals, snapshots, stats, equityCurve, logs, screener] = await Promise.all([
      sbGet("/rest/v1/signals?select=*&order=generated_at.desc&limit=500"),
      sbGet("/rest/v1/market_snapshots?select=*&order=created_at.desc&limit=1"),
      sbRpc("get_signal_stats"),
      sbRpc("get_equity_curve"),
      sbGet("/rest/v1/scan_logs?select=*&order=created_at.desc&limit=30"),
      sbGet(
        "/rest/v1/market_universe_cache?select=*&quote_volume_usd=gte.1000000&order=last_scanned_at.desc.nullslast,volatility_pct.desc&limit=80"
      ),
    ]);
    state.signals = signals || [];
    state.snapshot = snapshots?.[0] || null;
    state.stats = stats || null;
    state.equityCurve = equityCurve || null;
    state.logs = logs || [];
    state.screener = screener || [];
    checkPeakGainNotifications(state.signals);
  } catch (err) {
    state.error = err.message || String(err);
  } finally {
    state.loading = false;
    state.countdown = REFRESH_INTERVAL_SEC;
    render();
  }
}

function renderTelemetry() {
  const snap = state.snapshot;
  const latestLog = state.logs[0];
  const hbEl = document.getElementById("heartbeatText");
  if (hbEl) {
    hbEl.textContent = latestLog
      ? `Last scan ${fmtRelative(latestLog.created_at)} • ${latestLog.coins_scanned} pairs • Next in ${state.countdown}s`
      : `Connecting… (${state.countdown}s)`;
  }

  const errEl = document.getElementById("errorBanner");
  if (errEl) {
    if (state.error) {
      errEl.textContent = `Connection issue: ${state.error} — retrying automatically…`;
      errEl.classList.remove("hidden");
    } else {
      errEl.classList.add("hidden");
    }
  }

  if (!snap) return;

  const btcChg = Number(snap.btc_change_24h || 0);
  document.getElementById("btcPriceVal").innerHTML = `
    $${fmtPrice(snap.btc_price)}
    <span class="badge ${btcChg >= 0 ? "badge-emerald" : "badge-rose"}">${fmtPct(btcChg)}</span>
  `;

  const mode = snap.market_mode || "SIDEWAYS";
  const modeCls = mode === "ATTACKING" ? "badge-emerald" : mode === "DEFENSIVE" ? "badge-rose" : "badge-amber";
  document.getElementById("marketModeVal").innerHTML = `
    <span class="badge ${modeCls}">${escapeHtml(mode)}</span>
    <span style="font-size:11px;color:var(--text-muted);font-family:var(--sans);font-weight:500;">
      ${mode === "ATTACKING" ? "Bullish bias" : mode === "DEFENSIVE" ? "Caution mode" : "Selective range"}
    </span>
  `;

  const order = ["1M", "1w", "1d", "4h", "1h", "15m"];
  const trends = snap.btc_trends || {};
  document.getElementById("btcMtfVal").innerHTML = order
    .map((tf) => {
      const t = trends[tf] || "NEUTRAL";
      return `<span class="tf-pill ${t}" title="${tf}: ${t}">${tf} ${t === "BULLISH" ? "▲" : t === "BEARISH" ? "▼" : "●"}</span>`;
    })
    .join("");

  const sess = snap.session_name || "OFF_HOURS";
  const sessLabel = sess === "NEW_YORK" ? "NEW YORK (PRIME)" : sess === "ASIA" ? "ASIA (FILTER)" : "OFF HOURS";
  const sessCls = sess === "NEW_YORK" ? "badge-emerald" : sess === "ASIA" ? "badge-blue" : "badge-neutral";
  document.getElementById("sessionVal").innerHTML = `
    <span class="badge ${sessCls}">${sessLabel}</span>
    ${snap.is_weekend ? `<span class="badge badge-amber">WEEKEND</span>` : ""}
  `;

  document.getElementById("universeVal").innerHTML = `
    <span>${snap.total_coins_scanned || 0}</span>
    <span style="font-size:11px;color:var(--text-muted);font-family:var(--sans);font-weight:500;">
      ${snap.volatile_candidates || 0} volatile • ${snap.negative_funding_count || 0} neg funding
    </span>
  `;
}

function renderKPIs() {
  const s = state.stats || {};
  const activeCount = Number(s.active_count || 0);
  const unreal = Number(s.active_unrealized_pnl_pct || 0);
  const completed = Number(s.completed_count || 0);
  const winRate = Number(s.win_rate_pct || 0);
  const cumPnl = Number(s.cumulative_pnl_pct || 0);
  const avgPnl = Number(s.avg_pnl_pct || 0);
  const pf = Number(s.profit_factor || 0);
  const avgRr = Number(s.avg_rr || 0);

  document.getElementById("kpiActive").textContent = activeCount;
  document.getElementById("kpiActiveSub").innerHTML = `Live sum: <span class="${unreal >= 0 ? "pos" : "neg"} mono">${fmtPct(unreal)}</span>`;

  document.getElementById("kpiWinRate").textContent = `${winRate.toFixed(1)}%`;
  document.getElementById("kpiWinRate").className = `kpi-value ${winRate >= 55 ? "pos" : winRate > 0 ? "warn" : ""}`;
  document.getElementById("kpiWinSub").textContent = `${s.tp_count || 0} wins vs ${s.sl_count || 0} losses`;

  document.getElementById("kpiCompleted").textContent = completed;
  document.getElementById("kpiCompletedSub").innerHTML = `
    <span class="pos">${s.tp_count || 0} TP</span> •
    <span class="neg">${s.sl_count || 0} SL</span> •
    <span>${s.expired_count || 0} Exp</span>
  `;

  document.getElementById("kpiCumPnl").textContent = fmtPct(cumPnl);
  document.getElementById("kpiCumPnl").className = `kpi-value ${cumPnl >= 0 ? "pos" : "neg"}`;
  document.getElementById("kpiAvgPnl").textContent = `Avg per trade: ${fmtPct(avgPnl)}`;

  document.getElementById("kpiPf").textContent = pf >= 99 ? "∞" : pf.toFixed(2);
  document.getElementById("kpiRr").textContent = `Avg R:R ${avgRr.toFixed(2)}:1`;

  document.getElementById("tabActiveCount").textContent = activeCount;
  document.getElementById("tabHistoryCount").textContent = completed;
  document.getElementById("tabScreenerCount").textContent = state.screener.length;
  updateCloseAllButton();
}

function calcHighestProfitPct(sig) {
  const entry = Number(sig.entry_price);
  const highSeen = Number(sig.high_price_seen);
  if (!Number.isFinite(entry) || entry <= 0 || !Number.isFinite(highSeen)) return 0;
  return Math.max(0, ((highSeen - entry) / entry) * 100);
}

function loadNotifiedPeakIds() {
  try {
    const raw = localStorage.getItem(NOTIFIED_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(parsed) ? parsed : []);
  } catch {
    return new Set();
  }
}

const notifiedPeakIds = loadNotifiedPeakIds();

function saveNotifiedPeakIds() {
  try {
    localStorage.setItem(NOTIFIED_STORAGE_KEY, JSON.stringify(Array.from(notifiedPeakIds)));
  } catch {
    // Ignore storage quota/privacy mode errors
  }
}

function updateNotifyButton() {
  const btn = document.getElementById("notifyBtn");
  if (!btn) return;
  if (!("Notification" in window)) {
    btn.textContent = "Alerts Unsupported";
    btn.disabled = true;
    return;
  }
  const perm = Notification.permission;
  if (perm === "granted") {
    btn.textContent = "Alerts On";
    btn.title = "Browser notifications active for signals reaching +3% peak gain";
  } else if (perm === "denied") {
    btn.textContent = "Alerts Blocked";
    btn.title = "Notifications are blocked in your browser site settings";
  } else {
    btn.textContent = "Enable Alerts";
    btn.title = "Click to enable browser notifications for +3% peak gain signals";
  }
}

async function requestNotificationPermission(fromUserClick = false) {
  if (!("Notification" in window)) return "unsupported";
  if (Notification.permission === "granted") {
    updateNotifyButton();
    if (fromUserClick) {
      showToast("Browser notifications are already enabled (+3% peak gain alerts).");
      checkPeakGainNotifications(state.signals);
    }
    return "granted";
  }
  if (Notification.permission === "denied") {
    updateNotifyButton();
    if (fromUserClick) {
      showToast("Notifications are blocked. Enable them in your browser site settings.", true);
    }
    return "denied";
  }
  try {
    const result = await Notification.requestPermission();
    updateNotifyButton();
    if (result === "granted") {
      showToast("Browser notifications enabled for +3% peak gain signals.");
      checkPeakGainNotifications(state.signals);
    } else if (fromUserClick && result === "denied") {
      showToast("Notifications were blocked. You can re-enable them in browser settings.", true);
    }
    return result;
  } catch {
    updateNotifyButton();
    return Notification.permission;
  }
}

function checkPeakGainNotifications(signals) {
  if (!Array.isArray(signals) || signals.length === 0) return;

  let changed = false;
  // Prune IDs that are no longer present in the loaded signal list
  const liveIds = new Set(signals.map((s) => s.id).filter(Boolean));
  for (const id of Array.from(notifiedPeakIds)) {
    if (!liveIds.has(id)) {
      notifiedPeakIds.delete(id);
      changed = true;
    }
  }

  const canBrowserNotify = "Notification" in window && Notification.permission === "granted";
  if (!canBrowserNotify) {
    if (changed) saveNotifiedPeakIds();
    return;
  }

  for (const sig of signals) {
    if (sig.status !== "ACTIVE" || !sig.id) continue;
    if (notifiedPeakIds.has(sig.id)) continue;

    const highestGain = calcHighestProfitPct(sig);
    if (highestGain < PEAK_GAIN_ALERT_THRESHOLD_PCT) continue;

    const currentGain = Number(sig.pnl_pct || 0);
    notifiedPeakIds.add(sig.id);
    changed = true;

    const title = `${sig.symbol} reached +${highestGain.toFixed(2)}% peak gain`;
    const body = `Current gain: ${fmtPct(currentGain)} • Peak: +${highestGain.toFixed(2)}% • Score: ${sig.score}`;

    try {
      const n = new Notification(title, {
        body,
        icon: "./favicon.svg?v=2",
        tag: `peak-gain-${sig.id}`,
      });
      n.onclick = () => {
        window.focus();
        n.close();
      };
    } catch {
      // Fallback safely if browser rejects Notification constructor
    }

    showToast(`${sig.symbol} hit +${highestGain.toFixed(2)}% peak (Current: ${fmtPct(currentGain)})`);
  }

  if (changed) saveNotifiedPeakIds();
}

function getFilteredSignals(isActive) {
  const q = state.search.trim().toUpperCase();
  return state.signals.filter((sig) => {
    if (isActive && sig.status !== "ACTIVE") return false;
    if (!isActive && sig.status === "ACTIVE") return false;
    if (!isActive && state.outcomeFilter !== "ALL" && sig.status !== state.outcomeFilter) return false;
    if (state.strategyFilter !== "ALL" && sig.strategy !== state.strategyFilter) return false;
    if (q && !(sig.symbol || "").includes(q) && !(sig.base_asset || "").includes(q)) return false;
    return true;
  });
}

function compareSignalsChronologicalDesc(a, b) {
  const seqA = a.signal_seq != null ? Number(a.signal_seq) : null;
  const seqB = b.signal_seq != null ? Number(b.signal_seq) : null;
  if (seqA !== null && seqB !== null && seqA !== seqB) return seqB - seqA;
  if (seqA !== null && seqB === null) return -1;
  if (seqA === null && seqB !== null) return 1;
  return new Date(b.generated_at || 0).getTime() - new Date(a.generated_at || 0).getTime();
}

function renderActiveSignals() {
  const container = document.getElementById("activeGrid");
  const rows = getFilteredSignals(true).sort(compareSignalsChronologicalDesc);

  if (rows.length === 0) {
    container.innerHTML = `
      <div class="empty" style="grid-column:1/-1;">
        <h3>No matching active signals</h3>
        <p>The 24/7 cloud scanner runs every 1 minute and automatically opens signals whenever strategy rules align.</p>
      </div>`;
    return;
  }

  container.innerHTML = rows
    .map((sig) => {
      const sm = STRATEGY_META[sig.strategy] || { label: sig.strategy, cls: "badge-neutral" };
      const pnl = Number(sig.pnl_pct || 0);
      const usdPnl = (state.simSizeUsd * pnl) / 100;
      const entry = Number(sig.entry_price);
      const tp = Number(sig.take_profit_price);
      const sl = Number(sig.stop_loss_price);
      const cur = Number(sig.current_price);
      const totalSpan = tp - sl;
      const entryPos = totalSpan > 0 ? Math.min(100, Math.max(0, ((entry - sl) / totalSpan) * 100)) : 35;
      const curPos = totalSpan > 0 ? Math.min(100, Math.max(0, ((cur - sl) / totalSpan) * 100)) : entryPos;
      const highestProfit = calcHighestProfitPct(sig);
      const r = sig.reasons || {};
      const isOpen = state.openReasons.has(sig.id);
      const isClosing = state.closingIds.has(sig.id);

      return `
      <div class="signal-card">
        <div class="signal-head">
          <div class="coin-title">
            <div class="coin-avatar">${escapeHtml((sig.base_asset || sig.symbol || "?").slice(0, 4))}</div>
            <div>
              <div class="coin-name">${sig.signal_seq != null ? `<span class="seq-badge" title="Signal #${sig.signal_seq}">#${sig.signal_seq}</span>` : ""}${escapeHtml(sig.symbol)}</div>
              <div class="coin-meta">
                <span class="badge ${sm.cls}">${escapeHtml(sm.label)}</span>
                <span class="badge ${sig.tier === "PRO" ? "badge-emerald" : "badge-neutral"}">${escapeHtml(sig.tier)} ${sig.score}</span>
                <span class="badge badge-neutral">${escapeHtml(sig.timeframe)}</span>
              </div>
            </div>
          </div>
          <div class="pnl-block">
            <div class="pnl-pct ${pnl >= 0 ? "pos" : "neg"}">${fmtPct(pnl)}</div>
            <div class="pnl-usd ${pnl >= 0 ? "pos" : "neg"}">${usdPnl >= 0 ? "+" : "-"}$${Math.abs(usdPnl).toFixed(2)}</div>
          </div>
        </div>

        <div class="price-grid">
          <div class="price-cell">
            <span class="lbl">Entry</span>
            <span class="val">$${fmtPrice(entry)}</span>
            <span class="sub" style="color:var(--text-muted);">SPOT LONG</span>
          </div>
          <div class="price-cell">
            <span class="lbl">Current</span>
            <span class="val ${pnl >= 0 ? "pos" : "neg"}">$${fmtPrice(cur)}</span>
            <span class="sub" style="color:var(--text-muted);">Live 1m</span>
          </div>
          <div class="price-cell">
            <span class="lbl">Take Profit</span>
            <span class="val pos">$${fmtPrice(tp)}</span>
            <span class="sub pos">+${Number(sig.target_pct || 0).toFixed(2)}%</span>
          </div>
          <div class="price-cell">
            <span class="lbl">Stop Loss</span>
            <span class="val neg">$${fmtPrice(sl)}</span>
            <span class="sub neg">-${Number(sig.risk_pct || 0).toFixed(2)}%</span>
          </div>
        </div>

        <div class="highest-profit-bar">
          <span class="hp-label">Highest Profit</span>
          <span class="hp-right">
            <span class="hp-value mono ${highestProfit > 0 ? "pos" : ""}">+${highestProfit.toFixed(2)}%</span>
            <span class="hp-peak mono">Peak $${fmtPrice(sig.high_price_seen)}</span>
          </span>
        </div>

        <div class="progress-wrap">
          <div class="progress-labels">
            <span class="neg">SL $${fmtPrice(sl)}</span>
            <span style="color:var(--text-dim);">R:R ${Number(sig.rr_ratio || 0).toFixed(2)}:1 • Size ~${Number(sig.recommended_size_pct || 0).toFixed(0)}%</span>
            <span class="pos">TP $${fmtPrice(tp)}</span>
          </div>
          <div class="progress-track">
            <div class="progress-entry-tick" style="left:${entryPos.toFixed(1)}%;" title="Entry"></div>
            <div class="progress-marker" style="left:${curPos.toFixed(1)}%; background:${pnl >= 0 ? "var(--emerald)" : "var(--rose)"};" title="Current price"></div>
          </div>
        </div>

        <div class="signal-foot">
          <span title="${fmtDateTime(sig.generated_at)}">Generated: ${fmtDateTime(sig.generated_at)}</span>
          <span>${fmtRelative(sig.generated_at)} • ${fmtRemaining(sig.expires_at)}</span>
          <div class="signal-foot-actions">
            <button class="manual-tp-btn" type="button" data-manual-tp="${sig.id}" ${isClosing ? "disabled" : ""} title="Manually close this signal as TP_HIT at the current market price">${isClosing ? "Closing…" : "Take Profit"}</button>
            <button class="reasons-toggle" type="button" data-toggle-reason="${sig.id}">${isOpen ? "Hide" : "Confluences"} ▾</button>
          </div>
        </div>

        <div class="reasons-box ${isOpen ? "open" : ""}" id="reason-${sig.id}">
          <div style="color:var(--text);font-weight:600;">${escapeHtml(r.summary || "Automated strategy setup")}</div>
          <div class="chip-row">
            ${r.liquidity_sweep ? `<span class="badge badge-violet">Liquidity Sweep</span>` : ""}
            ${r.mss_confirmed ? `<span class="badge badge-emerald">MSS Confirmed</span>` : ""}
            ${r.fvg_15m_present ? `<span class="badge badge-blue">15m FVG${r.fvg_15m_unmitigated ? " (Valid)" : ""}${r.fvg_15m_tapped ? " • Tapped" : ""}</span>` : ""}
            ${r.fvg_1d_present ? `<span class="badge badge-amber">Daily FVG${r.fvg_1d_unmitigated ? " (Valid)" : ""}</span>` : ""}
            ${r.trend_4h ? `<span class="badge ${r.trend_4h === "BULLISH" ? "badge-emerald" : r.trend_4h === "BEARISH" ? "badge-rose" : "badge-neutral"}">4H ${escapeHtml(r.trend_4h)}</span>` : ""}
            ${r.rsi_15m != null ? `<span class="badge badge-neutral">RSI ${r.rsi_15m}</span>` : ""}
            ${r.in_discount ? `<span class="badge badge-emerald">Fib Discount</span>` : ""}
            <span class="badge badge-neutral">Vol ${r.volume_ratio ?? "-"}x</span>
            <span class="badge badge-neutral">Fib15m ${r.fib_15m ?? "-"}</span>
            ${r.fib_4h != null ? `<span class="badge badge-neutral">Fib4H ${r.fib_4h}</span>` : ""}
            <span class="badge badge-neutral">24h Vol ${fmtUsd(r.volume_24h_usd)}</span>
            ${r.funding_rate != null && Number.isFinite(Number(r.funding_rate)) ? `<span class="badge ${Number(r.funding_rate) < 0 ? "badge-emerald" : "badge-neutral"}">Funding ${(Number(r.funding_rate) * 100).toFixed(4)}%</span>` : ""}
            <span class="badge badge-neutral">High $${fmtPrice(sig.high_price_seen)} / Low $${fmtPrice(sig.low_price_seen)}</span>
          </div>
        </div>
      </div>`;
    })
    .join("");

  container.querySelectorAll("[data-toggle-reason]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-toggle-reason");
      if (state.openReasons.has(id)) state.openReasons.delete(id);
      else state.openReasons.add(id);
      renderActiveSignals();
    });
  });

  container.querySelectorAll("[data-manual-tp]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-manual-tp");
      const sig = state.signals.find((s) => String(s.id) === String(id));
      handleManualTakeProfit(sig);
    });
  });
}

function renderHistory() {
  const tbody = document.getElementById("historyBody");
  const rows = getFilteredSignals(false).sort(compareSignalsChronologicalDesc);
  if (rows.length === 0) {
    tbody.innerHTML = `<tr><td colspan="12" style="text-align:center;padding:34px;color:var(--text-muted);">No completed signals yet. Active signals are automatically moved here the moment they hit TP, SL, or expire.</td></tr>`;
    return;
  }

  tbody.innerHTML = rows
    .map((sig) => {
      const sm = STRATEGY_META[sig.strategy] || { label: sig.strategy, cls: "badge-neutral" };
      const stCls = sig.status === "TP_HIT" ? "badge-emerald" : sig.status === "SL_HIT" ? "badge-rose" : "badge-neutral";
      const stLabel = sig.status === "TP_HIT" ? "TP HIT" : sig.status === "SL_HIT" ? "SL HIT" : "EXPIRED";
      const isManualTp = sig.status === "TP_HIT" && sig.reasons?.manual_tp === true;
      const isManualCloseAll = sig.status === "EXPIRED" && sig.reasons?.manual_close_all === true;
      const pnl = Number(sig.pnl_pct || 0);
      const highestProfit = calcHighestProfitPct(sig);
      const seqLabel = sig.signal_seq != null ? `#${sig.signal_seq}` : "—";
      return `
      <tr>
        <td class="mono" style="color:var(--text-muted);font-weight:700;">${seqLabel}</td>
        <td class="mono" style="font-weight:700;">${escapeHtml(sig.symbol)}</td>
        <td><span class="badge ${sm.cls}">${escapeHtml(sm.label)}</span></td>
        <td><span class="badge ${stCls}">${stLabel}</span>${isManualTp ? `<span class="badge badge-blue badge-manual" title="Manually closed via Take Profit button">Manual</span>` : ""}${isManualCloseAll ? `<span class="badge badge-neutral badge-manual" title="Closed via Close All">Closed All</span>` : ""}</td>
        <td class="mono">$${fmtPrice(sig.entry_price)}</td>
        <td class="mono pos">$${fmtPrice(sig.take_profit_price)}</td>
        <td class="mono neg">$${fmtPrice(sig.stop_loss_price)}</td>
        <td class="mono">$${fmtPrice(sig.exit_price || sig.current_price)}</td>
        <td class="mono ${pnl >= 0 ? "pos" : "neg"}" style="font-weight:700;">${fmtPct(pnl)}</td>
        <td class="mono ${highestProfit > 0 ? "pos" : ""}" style="font-weight:700;" title="Peak price: $${fmtPrice(sig.high_price_seen)}">+${highestProfit.toFixed(2)}%</td>
        <td>${fmtDuration(sig.generated_at, sig.closed_at)}</td>
        <td style="color:var(--text-dim);font-size:11.5px;">${fmtDateTime(sig.closed_at)}</td>
      </tr>`;
    })
    .join("");
}

function renderAnalytics() {
  const ec = state.equityCurve;
  const chartBox = document.getElementById("equityChart");
  const serverPts = Array.isArray(ec?.points) ? ec.points.map(Number) : null;
  let pts = null;
  let cum = 0;
  let minY = 0;
  let maxY = 5;

  if (serverPts && serverPts.length >= 2) {
    pts = [{ x: 0, y: 0 }, ...serverPts.map((y, i) => ({ x: i + 1, y }))];
    cum = Number(ec.net || 0);
    minY = Math.min(0, Number(ec.min || 0), ...serverPts);
    maxY = Math.max(5, Number(ec.max || 5), ...serverPts);
  } else {
    const completed = state.signals
      .filter((s) => s.status !== "ACTIVE" && s.closed_at)
      .sort((a, b) => new Date(a.closed_at) - new Date(b.closed_at));
    if (completed.length >= 2) {
      pts = [{ x: 0, y: 0 }];
      completed.forEach((c, i) => {
        cum += Number(c.pnl_pct || 0);
        pts.push({ x: i + 1, y: cum });
      });
      const ys = pts.map((p) => p.y);
      minY = Math.min(0, ...ys);
      maxY = Math.max(5, ...ys);
    }
  }

  if (!pts || pts.length < 3) {
    chartBox.innerHTML = `<div class="empty" style="padding:36px;"><h3>Waiting for completed trades</h3><p>The cumulative P&L equity curve will populate automatically as signals hit TP, SL, or expire.</p></div>`;
  } else {
    const spanY = maxY - minY || 1;
    const w = 680;
    const h = 220;
    const pad = 28;
    const mapX = (x) => pad + (x / (pts.length - 1)) * (w - pad * 2);
    const mapY = (y) => h - pad - ((y - minY) / spanY) * (h - pad * 2);
    const lineD = pts.map((p, i) => `${i === 0 ? "M" : "L"}${mapX(p.x).toFixed(1)},${mapY(p.y).toFixed(1)}`).join(" ");
    const zeroY = mapY(0).toFixed(1);
    const finalColor = cum >= 0 ? "#10d98e" : "#f45873";
    const areaD = `${lineD} L${mapX(pts.length - 1).toFixed(1)},${zeroY} L${mapX(0).toFixed(1)},${zeroY} Z`;

    chartBox.innerHTML = `
      <svg viewBox="0 0 ${w} ${h}" style="width:100%;height:auto;">
        <line x1="${pad}" y1="${zeroY}" x2="${w - pad}" y2="${zeroY}" stroke="#b6c3d4" stroke-dasharray="4 4"/>
        <path d="${areaD}" fill="${cum >= 0 ? "rgba(16,217,142,0.14)" : "rgba(244,88,115,0.14)"}"/>
        <path d="${lineD}" fill="none" stroke="${finalColor}" stroke-width="2.5" stroke-linejoin="round"/>
        <text x="${pad}" y="18" fill="#46556b" font-size="11" font-family="monospace">Max: ${fmtPct(maxY)}</text>
        <text x="${w - pad}" y="18" fill="${finalColor}" font-size="12" font-weight="700" text-anchor="end" font-family="monospace">Net: ${fmtPct(cum)}</text>
      </svg>`;
  }

  const byStrat = state.stats?.by_strategy || [];
  const stratBox = document.getElementById("strategyBreakdown");
  if (byStrat.length === 0) {
    stratBox.innerHTML = `<p style="color:var(--text-muted);font-size:12px;">No completed strategy results yet. Once active trades close, win rate and total P&L per strategy will appear here.</p>`;
  } else {
    stratBox.innerHTML = byStrat
      .map((st) => {
        const meta = STRATEGY_META[st.strategy] || { label: st.strategy, cls: "badge-neutral" };
        const denom = Number(st.wins) + Number(st.losses);
        const wr = denom > 0 ? (Number(st.wins) * 100) / denom : 0;
        const pnl = Number(st.total_pnl_pct || 0);
        return `
        <div class="strat-bar-row">
          <div class="strat-bar-head">
            <span><span class="badge ${meta.cls}">${escapeHtml(meta.label)}</span> <small style="color:var(--text-muted);">${st.wins}W / ${st.losses}L / ${st.expired}E</small></span>
            <span class="mono ${pnl >= 0 ? "pos" : "neg"}" style="font-weight:700;">${wr.toFixed(0)}% • ${fmtPct(pnl)}</span>
          </div>
          <div class="bar-bg"><div class="bar-fill" style="width:${wr.toFixed(1)}%;background:${wr >= 50 ? "var(--emerald)" : "var(--rose)"};"></div></div>
        </div>`;
      })
      .join("");
  }
}

function renderScreener() {
  const tbody = document.getElementById("screenerBody");
  const q = state.search.trim().toUpperCase();
  const rows = state.screener.filter((c) => !q || c.symbol.includes(q));
  if (rows.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" style="text-align:center;padding:28px;color:var(--text-muted);">No matching pairs in screener cache.</td></tr>`;
    return;
  }
  tbody.innerHTML = rows
    .map((c) => {
      const chg = Number(c.price_change_pct || 0);
      const fr = c.funding_rate != null ? Number(c.funding_rate) * 100 : null;
      const scanned = c.last_scanned_at ? fmtRelative(c.last_scanned_at) : "Queued";
      return `
      <tr>
        <td class="mono" style="font-weight:700;">${escapeHtml(c.symbol)}</td>
        <td class="mono">$${fmtPrice(c.last_price)}</td>
        <td class="mono ${chg >= 0 ? "pos" : "neg"}">${fmtPct(chg)}</td>
        <td class="mono warn">${Number(c.volatility_pct || 0).toFixed(2)}%</td>
        <td class="mono">${fmtUsd(c.quote_volume_usd)}</td>
        <td class="mono ${fr != null && fr < 0 ? "pos" : ""}">${fr != null ? `${fr.toFixed(4)}%` : "—"}</td>
        <td class="mono" style="color:${c.last_scanned_at ? "var(--emerald)" : "var(--text-muted)"};font-size:11.5px;">${scanned}</td>
      </tr>`;
    })
    .join("");
}

function renderLogs() {
  const tbody = document.getElementById("logsBody");
  if (state.logs.length === 0) {
    tbody.innerHTML = `<tr><td colspan="8" style="text-align:center;padding:28px;color:var(--text-muted);">No scan logs recorded yet.</td></tr>`;
    return;
  }
  tbody.innerHTML = state.logs
    .map((l) => `
      <tr>
        <td class="mono" style="font-size:11.5px;">${fmtDateTime(l.created_at)}</td>
        <td><span class="badge ${l.mode === "full_scan" ? "badge-blue" : "badge-neutral"}">${escapeHtml(l.mode)}</span></td>
        <td><span class="badge ${l.status === "OK" ? "badge-emerald" : "badge-rose"}">${escapeHtml(l.status)}</span></td>
        <td class="mono">${l.coins_scanned}</td>
        <td class="mono pos">+${l.signals_generated}</td>
        <td class="mono">${l.signals_updated}</td>
        <td class="mono">${l.tp_hit_count} / ${l.sl_hit_count} / ${l.expired_count}</td>
        <td class="mono" style="color:var(--text-dim);">${l.duration_ms}ms</td>
      </tr>`)
    .join("");
}

function render() {
  renderTelemetry();
  renderKPIs();

  document.querySelectorAll(".tab-btn").forEach((b) => {
    b.classList.toggle("active", b.getAttribute("data-tab") === state.tab);
  });
  ["active", "history", "analytics", "screener", "logs"].forEach((t) => {
    document.getElementById(`panel-${t}`).classList.toggle("hidden", state.tab !== t);
  });

  if (state.tab === "active") renderActiveSignals();
  else if (state.tab === "history") renderHistory();
  else if (state.tab === "analytics") renderAnalytics();
  else if (state.tab === "screener") renderScreener();
  else if (state.tab === "logs") renderLogs();
}

function exportCsv() {
  const rows = state.signals;
  const cols = [
    "signal_seq", "symbol", "strategy", "timeframe", "status", "score", "tier",
    "entry_price", "take_profit_price", "stop_loss_price", "current_price",
    "high_price_seen", "highest_profit_pct",
    "exit_price", "pnl_pct", "rr_ratio", "generated_at", "closed_at", "expires_at"
  ];
  const csv = [
    cols.join(","),
    ...rows.map((r) => {
      const row = { ...r, highest_profit_pct: calcHighestProfitPct(r).toFixed(2) };
      return cols.map((c) => JSON.stringify(row[c] ?? "")).join(",");
    })
  ].join("\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `crypto-signals-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Event bindings
document.querySelectorAll(".tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    state.tab = btn.getAttribute("data-tab");
    render();
  });
});

document.getElementById("strategyFilter").addEventListener("change", (e) => {
  state.strategyFilter = e.target.value;
  if (state.tab !== "active" && state.tab !== "history") {
    state.tab = "active";
  }
  render();
});

document.getElementById("outcomeFilter").addEventListener("change", (e) => {
  state.outcomeFilter = e.target.value;
  if (state.outcomeFilter !== "ALL" && state.tab !== "history") {
    state.tab = "history";
  }
  render();
});

document.getElementById("simSizeInput").addEventListener("input", (e) => {
  const v = parseFloat(e.target.value);
  state.simSizeUsd = Number.isFinite(v) && v > 0 ? v : 100;
  render();
});

const refreshBtn = document.getElementById("refreshBtn");
const refreshLabel = refreshBtn.querySelector(".refresh-label");
let refreshUiTimer = null;

refreshBtn.addEventListener("click", async () => {
  if (state.loading) return;
  refreshBtn.classList.add("is-refreshing");
  if (refreshLabel) refreshLabel.textContent = "Refreshing…";
  clearTimeout(refreshUiTimer);
  const started = Date.now();
  await fetchAllData();
  const waitMs = Math.max(0, 650 - (Date.now() - started));
  refreshUiTimer = setTimeout(() => {
    refreshBtn.classList.remove("is-refreshing");
    if (refreshLabel) refreshLabel.textContent = "Refresh";
  }, waitMs);
});
document.getElementById("exportCsvBtn").addEventListener("click", exportCsv);
const closeAllBtn = document.getElementById("closeAllBtn");
if (closeAllBtn) {
  closeAllBtn.addEventListener("click", handleCloseAllActive);
}
const notifyBtn = document.getElementById("notifyBtn");
if (notifyBtn) {
  notifyBtn.addEventListener("click", () => requestNotificationPermission(true));
}
updateNotifyButton();
if ("Notification" in window && Notification.permission === "default") {
  requestNotificationPermission(false);
}

const guideModal = document.getElementById("guideModal");
document.getElementById("openGuideBtn").addEventListener("click", () => guideModal.classList.add("open"));
document.getElementById("closeGuideBtn").addEventListener("click", () => guideModal.classList.remove("open"));
guideModal.addEventListener("click", (e) => {
  if (e.target === guideModal) guideModal.classList.remove("open");
});

// Auto-refresh ticker every 1s countdown, fetch every 15s
setInterval(() => {
  state.countdown -= 1;
  if (state.countdown <= 0) {
    state.countdown = REFRESH_INTERVAL_SEC;
    fetchAllData();
  } else {
    renderTelemetry();
  }
}, 1000);

// Initial load
fetchAllData();
