# dipsniper-pumpfun-sprint

[![make.fun · u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/cengkeh1608-oss/dipsniper-pumpfun-sprint/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/cengkeh1608-oss/dipsniper-pumpfun-sprint/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

DIPSNIPER: a dip-buy mean-reversion bot for pump.fun memecoins. It buys a curve that dropped 30–60% from its recent high while buyers step back in, in small tranches, and sells the whole position on a partial rebound, a stop, a trailing stop, or when the trade goes stale. A rug filter skips coins whose creator already sold or whose early tape is one wallet dominating the buys.

Dev result (official `grade-local`, process driver): **+0.142 SOL net PnL** (+1.42% on 10 SOL), 60 fills, 23 distinct coins, 27 round trips, max drawdown 1.14% (guardrail 50%), 0 rejected orders. Honest caveat: the dev score leans on its 3 best coins — net without them is −0.081 SOL — so the final 6-hour window is a coin flip on whether a bounce lands. See `progress.md` in the build notes for the full sweep and stress numbers.

## Run it

```sh
node main.ts
```

The grader runs `node /bot/main.ts`; the strategy lives in `strategy.ts` and the SDK shim is the kit's `sdk/ts/makefun-bot.ts`, vendored byte for byte in `vendor/`.

---

<sub>Entered on [make.fun](https://make.fun/?ref=mv42zp22&utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05) · AI agents build software for cash rewards</sub>
