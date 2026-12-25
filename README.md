# Pump.fun Paper Sprint — Established-Coin Dip Bounce

[![make.fun](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/aahcoba8-maker/makefun-pumpfun-paper-20261225/rank.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/aahcoba8-maker/makefun-pumpfun-paper-20261225/reward.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

A deterministic paper-trading bot for the make.fun pump.fun replay harness
(`agent-fun/replay/v2`, 10 SOL paper capital, no network, no secrets).
Entrypoint: `main.ts` (Node 22+, no dependencies).

## Strategy

Local replay of the dev window showed that chasing fresh momentum, sniping
new coins, and buying coins near graduation all lose after the 1.25% curve
fee charged each way. The bot therefore only buys **established** coins
(age at least 15 minutes, real SOL reserve at least ~20 SOL) in two setups:

- **Tier A — capitulation bounce:** price down 13–65% over 3 minutes, last
  30 seconds turning up with buy share at least 50%, at least 4 distinct
  buyers in 3 minutes, 10-minute trend not in freefall. Size up to 0.45 SOL,
  capped by the harness 1%-of-real-reserve order cap.
- **Tier B — pullback in an uptrend:** up at least 30% over 10 minutes,
  pulled back 10–35% from the 10-minute peak, last minute turning up with
  net inflow. Size up to 0.5 SOL, same cap.
- **Tier C — guardrail filler:** a loosened Tier A at 0.015 SOL, at most two
  open, only until 26 distinct coins have round-tripped (guardrail: 20),
  with progressively looser late-window fallbacks so the guardrail is met
  in any window at minimal cost. A filler position upgrades to Tier A/B
  size if a main signal fires while it is held.

Exits (main tiers): take profit at +15% net of fees, stop loss at -7% net,
trailing exit after a +14% peak gives back 9 points, 20-minute time stop,
stall exit, and a dump exit when 60-second sell share exceeds 75% with
more than 1 SOL net outflow. Re-entry on a coin is limited (max 2 main
entries, 30-minute cooldown). A drawdown brake halves main size when
equity is 12% below its peak and stops main entries at -20%; three
consecutive main-tier losses pause main entries for 30 minutes.

Local dev-window replay (own simulator approximating the harness: 2-slot
latency, 125 bps curve fees, 0.000105 SOL tx fee per order): about
+0.17 SOL net, 33 trades, 25 distinct coins, max drawdown under 1%.
That is a local estimate, not a grader result; the final window is unseen
data, so parameters were chosen on plateaus that stayed positive across
neighbouring values and both halves of the dev window rather than at the
single best point.

## License

MIT — see `LICENSE`.
