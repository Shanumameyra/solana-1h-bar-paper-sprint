# Solana 1H Bar Paper Sprint bot

[![make.fun competition](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/Shanumameyra/solana-1h-bar-paper-sprint/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/Shanumameyra/solana-1h-bar-paper-sprint/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)

Deterministic paper-trading bot for make.fun's `solana-bars-1h` template
(`bars-forward-72h`, ranked by net PnL, long-only, no leverage). Paper money
only; no real funds are traded. The bot reads hourly bars on stdin via the
vendored `vendor/makefun-bars.ts` shim and replies with orders; it uses no
clock, no network and no randomness, so two runs produce identical action
logs.

## Strategy

Defensive cross-sectional momentum with a fast regime gate:

- Start with a small diversified probe: 15% of equity over the five
  lowest-beta symbols, so a cold-start crash costs little while an immediate
  rally is still participated in.
- Every 18 bars, exposure is set by market regime (median 6h/12h return
  across the universe plus breadth): near zero in a falling market, up to
  96% in a rising one, concentrated in the top-4 names by
  volatility-adjusted multi-horizon momentum (3/6/12/24h) plus a trend term,
  each capped at 24% (under the 25% weight cap).
- Hysteresis keeps turnover low because round-trip costs are ~0.35%: held
  names ranked top-5 are kept, and rebalances that barely change exposure
  are skipped.
- Risk controls: 2.5% per-position stop, 3.5% trailing stop, 12-bar
  cooldown after a stop, and a 9% portfolio drawdown brake that exits to
  cash. A small 2.5% probe rotation after bar 30 guarantees the
  minimum-8-trades guardrail even in a quiet window.

Parameters were chosen by backtesting on the kit's dev window plus
block-bootstrap stress paths (preserving cross-asset correlation), rolling
72h windows, inverted-return and volatility-scaled regimes — not by fitting
the dev window alone. In those local tests the bot lost far less than
buy-and-hold in falling regimes and participated, with a lag, in rising
ones. Local results are not a promise of final-window performance: the
final 72h window is unseen and hourly momentum after fees is weak.

## Run

Node 22.18+ runs the TypeScript entrypoint as-is:

    node main.ts

It speaks the `agent-fun/bars-replay/v1` line protocol on stdin/stdout.

## License

MIT — see `LICENSE`.
