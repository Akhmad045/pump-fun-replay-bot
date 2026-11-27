# Pump.fun Replay Sniper

[![make.fun](https://make.fun/badge/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122/Akhmad045/pump-fun-replay-bot/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122/Akhmad045/pump-fun-replay-bot/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122)

A paper-trading bot for the [Pump.fun Replay Sprint — Paper Bot, Real Ranking](https://make.fun/bounty/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122) on make.fun. It trades 10 SOL of paper money on a replay of recorded pump.fun bonding-curve activity. Nothing is traded for real.

Referral: `4g7knchf`

## Idea

Most new pump.fun coins go to zero within minutes, so the edge is not picking winners — it is buying many tiny, filtered launches, cutting losers fast, and letting the rare runner pay for the rest.

- **Entry (launch sniper):** every coin is watched from its `CreateEvent` and may only be bought in its first 6 slots, while it is still cheap and its creator has not sold. Filters: creator buys ≤ 2.5 SOL, at least 2 distinct non-creator buyers, at least 2 trades, real SOL reserve in [7, 30] — the 7 SOL floor keeps the 1%-of-reserve size cap large enough that transaction fees stop eating the position, while still clearing the 20-coin guardrail. One small buy per coin (0.3 SOL target, 0.01 SOL minimum), never split across orders — splitting only bleeds transaction fees.
- **Exits:** take-profit +25%, stop-loss −8%, trailing stop −20% once up +10%, a 20-slot time limit, and an immediate exit if the creator sells while held.
- **Risk:** no leverage, no shorts, at most 5 open positions, fully deterministic (no clock, no randomness, no network), so the two grading executions agree byte for byte.

## Results (kit dev window, 24h, 1,222 mints)

Local backtest with the kit's engine port on the full dev window: **net −0.10 SOL, 26 coins, 52 fills, 6/26 winning trips, max drawdown 1.6%**. For comparison the kit's pilot momentum bot loses about −9 SOL on a third of the same window with a 95% drawdown. The final window is fresh data, so dev numbers are indicative only — the design goal is survival first: tiny drawdown, enough diversified coins, tight stops. A placement needs net PnL above holding cash (above 0 after every fee); on this window the bot does not clear that bar, and the README says so plainly.

## Layout

- `main.ts` — entrypoint (`node /bot/main.ts`), wires the strategy into the SDK shim.
- `strategy.ts` — the strategy (entry filters, exits, position tracking).
- `vendor/makefun-bot.ts` — the kit's `sdk/ts/makefun-bot.ts`, byte for byte.

## License

MIT — see [LICENSE](LICENSE).
