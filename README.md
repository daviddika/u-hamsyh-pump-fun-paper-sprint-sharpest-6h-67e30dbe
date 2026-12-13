# u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe

[![u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![Rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/daviddika/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![Reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/daviddika/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A patient paper-trading bot for [Pump.fun Paper Sprint: Sharpest 6h Trader Wins](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe) on make.fun. It starts with 10 SOL of paper money, never snipes a launch, and only risks a small ticket once a crowd, real reserves, and fresh buy flow have all shown up — then exits mechanically and protects the bankroll first.

## How it trades

The bot speaks the house replay protocol: the harness sends a `hello`, then one `batch` of chain events per slot, and the bot answers each batch with its `orders`. The vendored shim in `vendor/makefun-bot.ts` owns that wire; `strategy.ts` holds every trading decision.

Entry is confirmation, not prediction. A coin must be 40–1,200 slots old, have at least 50 distinct non-creator buyers and 80 trades, keep sells at or below 22% of buys, hold at least 10 SOL of real reserves, trade at 1.2–2.0 times its creation price, and show at least 2 SOL of fresh buys from 15 or more wallets inside the last 120 slots. If the creator has sold, or bought more than 3 SOL of their own coin, the coin is skipped outright. Tickets are small — 0.018 SOL, or 0.028 SOL when every signal is loud — with at most five positions open.

Exits are mechanical: cut at 22% below cost, bank half at double, trail the rest once up 60% (out if value falls to 65% of the peak), leave a stale position after 500 slots without progress, cap any hold at 1,800 slots, and walk away immediately if the creator sells or a single sell eats 15% of real reserves. A pace guard watches the 20-coin minimum bar: if distinct traded coins fall behind the clock it relaxes the gates (halved crowd, reserve, and flow thresholds, a wider 1.05–3.0 price band) and trades minimum-size 0.012 SOL tickets until the bar is safely covered. If paper equity slips under 9.85 SOL tickets halve; under 9.55 SOL no new trades open.

## Determinism

No clock, no randomness, no network, no environment reads: the orders are a pure function of the `hello`, `batch`, and fills stream, so two runs over the same replay produce identical action logs.

## Run it

```sh
node main.ts
```

It reads the replay protocol from stdin and writes one reply line per batch to stdout, as the harness expects.

## License

MIT — see [LICENSE](LICENSE).
