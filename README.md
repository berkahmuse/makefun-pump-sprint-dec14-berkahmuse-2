# Launch-shape scalp bot — Pump.fun 6H Paper Sprint (Dec 14)


[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/berkahmuse/makefun-pump-sprint-dec14-berkahmuse-2/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/berkahmuse/makefun-pump-sprint-dec14-berkahmuse-2/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

Deterministic paper-trading bot for make.fun's `pumpfun-replay/v2`
(competition `u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2`, ranked by net PnL,
10 SOL paper capital, top 10 beating the hold-cash baseline paid).

## Strategy

Forward-return analysis of the dev window (128,058 events) showed the only reliably
positive entry zone is the first 0–1 slots after creation, for one launch shape:

- creator bought 0.35–2 SOL in the create slot (skin in the game, not a whale bundle),
- at most 3 non-creator buyers so far, and **nobody has sold yet**,
- real SOL reserve 2.5–12 SOL (the 1%-of-reserve order cap then allows 0.025–0.12 SOL),
- creator has not sold.

Later entries, dev buys above ~2.5 SOL, crowded launches (>3 buyers), and any early
selling all had negative forward returns on dev. Buy slippage is capped at 800 bps so
fills that already ran away during the 2-slot latency are refused. Up to 6 add-on
tranches are bought only while price steps up ≥10% per tranche with positive flow.

Exits are fast (average forward return decays within a few hundred slots): +80%
take-profit, −8% stop, 15-slot time limit, creator-sell exit, trailing stop.
A pacing probe (0.02 SOL round trips on liquid curves) keeps the distinct-coin count
on schedule for the 20-coin / 0.01 SOL round-trip guardrail.

Parameters were chosen from flat regions of small grids on the dev window, not the
single best cell (neighbouring dev-buy / reserve / slippage / stop settings all stayed
positive). No clock, no randomness: the bot is a pure function of the batch stream.

## Layout

- `main.ts` — entrypoint (`node main.ts`, Node ≥ 22.18)
- `strategy.ts` — the strategy and its parameters
- `vendor/makefun-bot.ts` — vendored make.fun replay SDK shim (byte-identical to the kit)

Paper money only; no real funds are traded.
