# Automated 24/7 Crypto Signal Terminal

Live dashboard powered by a 24/7 cloud scanner running directly inside **Supabase Postgres 17** (`pg_cron` + `pg_net`) pulling real-time Binance Spot & Futures public market data.

## Live Website
- GitHub Pages: https://rqkeebhasan-png.github.io/crypto/

## Architecture
- **Every 1 minute (`pg_cron`):** Refreshes all 700+ Binance Spot USDT pairs, runs wick-accurate `1m` candle TP/SL checks on every active signal, and rotates deep `15m / 1h / 4h / 1d` analysis across 18 least-recently-scanned eligible coins (full eligible pool covered every ~3–4 minutes).
- **Every 5 minutes (`pg_cron`):** Updates futures funding rates and BTC multi-timeframe trend (`1M, 1w, 1d, 4h, 1h, 15m` → `ATTACKING` / `SIDEWAYS` / `DEFENSIVE`).
- **Strategies (Spot LONG only):** CRT Scalp, Session-Based Unmitigated FVG + Fib Discount, Daily Swing Fib + FVG, and Pump Intelligence with `RSI-14` overbought guard, `4H` trend confluence, 24h SL cooldown, and 3-min stale-price protection.
- **Dashboard (`./dashboard`):** Static HTML/CSS/JS reading read-only public views from Supabase via RLS (auto-refreshes every 15s, no build step needed).

> Disclaimer: Signals are generated strictly for automated analysis and tracking—not financial advice.
