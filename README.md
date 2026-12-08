# Pump.fun 6H Paper Bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/exc-ana/pumpfun-paper-bot-20261209/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/exc-ana/pumpfun-paper-bot-20261209/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A deterministic paper-trading bot for the [Pump.fun 6H Paper Bot Sprint](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) on make.fun. It trades 10 SOL of paper money on a 6-hour replay of pump.fun bonding-curve events, ranked by net PnL.

## Strategy

Buy early near the floor, sell into the spike. A new pump.fun coin's price cannot fall below its creation price (the bonding curve's floor): it spikes in its first few trades, then bleeds back toward the floor. The bot buys once per coin, small, as soon as the size cap allows a qualifying order (price still near the floor, within the first few trades), sells half at +20% over its entry price, and sells the rest at +60% or on an age limit. No stop-loss or trailing stop — the floor itself caps the loss, and tight stops only fire on the chop. All decisions use exact integer (bigint) price ratios, so two runs answer byte for byte alike.

## Files

- `main.ts` — wires the strategy to the `agent-fun/replay/v2` harness.
- `strategy.ts` — the strategy (buy early, sell the spike, partial take-profits).
- `vendor/makefun-bot.ts` — the kit's TypeScript bot shim (unchanged from the official kit).

## Local grade (dev window)

```
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

Dev-window result (24 h, 128.058 events): net PnL −0,109 SOL, 141 coins with a
round trip of at least 0,01 SOL, max drawdown 1,5% — guardrails met, two
executions reproduce byte for byte. See `WORKING-NOTES.md` in the build folder
for the full verification log (the working notes live outside this repo).

## License

MIT. See `LICENSE`.
