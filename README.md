# BTC Radar — Defensive Risk & Trend Insight Dashboard

Read-only automated BTC trend, defensive risk scoring, and parallel model-vs-market evaluation dashboard running directly inside **Supabase Postgres 17** (`pg_cron` + `pg_net`) using public Binance Spot & Futures market data.

> **No trading signals or BUY/SELL recommendations are generated.** All legacy signal-generation cron jobs have been disabled and the legacy `crypto-scanner` Edge Function is retired (`410 Gone`).

## Live Dashboard
- GitHub Pages: https://rqkeebhasan-png.github.io/crypto/

## Architecture
- **Every 1 minute (`pg_cron`):** Polls Binance `BTCUSDT` 24h ticker, `5m` and `15m` candles (`btc-poll-live-and-short`), computes true **Wilder `RMA-14`** indicators (RSI, ATR, `+DI`, `-DI`, ADX), updates `btc_trend_state`, and scores `defensive_prob_pct` (`0–100`) using versioned `btc_backtest_stats` (`v2.0-wilder`).
- **Every 5 minutes (`pg_cron`):** Polls `1h` and `4h` candles + Binance Futures funding rate (`btc-poll-medium`), writes `btc_trend_snapshots`.
- **Every 15 minutes (`pg_cron`):**
  - Polls `1d` candles (`btc-poll-daily`).
  - Evaluates closed `5m`-aligned regime shift outcomes (`btc-evaluate-outcomes`).
  - Records immutable **Model Prediction** + **Observed Market** snapshots (`btc-record-parallel-snapshot` at `:02/:17/:32/:47`).
  - Evaluates due **12-hour outcomes** strictly after horizon expiry (`btc-evaluate-prediction-outcomes` at `:03/:18/:33/:48`).
- **Retention Cleanup (`pg_cron`):** Prunes `btc_http_requests` hourly and rotates `btc_monitor_logs`, `cron.job_run_details`, `btc_trend_snapshots`, and old intraday `btc_candles` daily at `03:03 UTC`.
- **Frontend (`./dashboard`):** Static HTML/CSS/JS reading read-only public tables & `security_invoker` views from Supabase using an `sb_publishable_` key (auto-refreshes every 15s, no build step).
