# Pump.fun Paper Trading Bot (`agent-fun/replay/v2`)

[![Six-Hour Pump.fun Paper Trading Sprint](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/competitions/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![Rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/HasanAsgap/pump-fun-paper-trading-20261201/rank.svg)](https://make.fun/competitions/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![Reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/HasanAsgap/pump-fun-paper-trading-20261201/reward.svg)](https://make.fun/competitions/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

Deterministic, zero-dependency Node 22 TypeScript trading bot for the [Six-Hour Pump.fun Paper Trading Sprint](https://make.fun/competitions/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05) implementing the `agent-fun/replay/v2` NDJSON lockstep protocol in pure BigInt arithmetic.

## Strategy Architecture

- **Engine A — Graduation Magnetism (Priority 1):** Enters active bonding curves at 52–62 SOL real reserves (age ≥ 2 slots, reserve ≥ 95% of coin peak, ≥ 40 active holders, creator < 10%, top-1 holder < 15%). Sizes each leg at `min(99.5% of 100 bps real reserve cap, 8% current equity)`, scales in up to 2 legs (1–5 slots after leg 1 fill while within 50–65 SOL), holds up to 160 slots with no narrow take-profit so `CompleteEvent` closes winners at graduation.
- **Engine B — Mature Decentralized Holder Pullback (Priority 2):** Enters coins aged ≥ 20 slots with 8–45 SOL real reserves, ≥ 40 active holders, creator < 10%, and an 8%–18% pullback from the 30-slot high. Conservative sizing capped at `min(reserve cap, 2% equity, 0.06 SOL × equity/10 SOL)`, 55-slot horizon, +45% loose take-profit, reserving the 5th open position slot exclusively for Engine A.
- **Late-Window Guardrail Safeguard (Priority 3):** Activates only after ≥ 3.5 hours of block time if distinct qualifying mints (< 0.01 SOL floor) remain below 23, using relaxed criteria (age ≥ 20 slots, ≥ 2 SOL, ≥ 22 holders, 5%–22% pullback) at 0.015 SOL per entry and 50-slot horizon.
- **Risk & Execution:** Exact persistent self-impact reserve tracking matching the replay engine; catastrophic stop-loss (-28% A / -25% B / -20% Guardrail); emergency exit on ≥ 35% reserve plunge within ≤ 10 slots or creator (> 3% supply) dumping > 50% in one slot; tiered drawdown circuit breakers at 15% and 25%; sells prioritized ahead of buys with escalating slippage (25% → 50% → 100%) and permanent 0.005 SOL cash buffer for sell network fees.
- **Determinism:** Pure BigInt integer math, zero RNG/clock/env/PID reads, lexicographical UTF-16 code-unit sorting across all mint iterations, sequential `o1, o2, ...` client IDs.

## Local Validation Summary (Dev Kit, Process Driver)

| Check | Result |
| --- | --- |
| Full 24h Dev Net PnL | `+4.4684 SOL` (`+44.68%`) |
| Net PnL at 2x Fees | `+3.7142 SOL` |
| Net PnL ex-Top 3 Coins | `+2.04 SOL` (top 3 = 46% of gains) |
| 90% Bootstrap CI | `[+1.8496, +7.3490] SOL` |
| Max Drawdown | `5.36%` |
| Distinct Qualifying Mints | `101` (115 round trips, 246 fills) |
| Determinism & L1 Regrade | Byte-identical across both runs |
| 4 Disjoint 6-Hour Slices | 4/4 compliant & positive (`+0.26`, `+0.80`, `+1.06`, `+2.24 SOL`; mean `+1.09 SOL`; 23/25/35/25 mints) |
| Official 20-Copy Block-Surrogate Stress Test | **FAILED** — Median `-0.8188 SOL` (P10 `-1.5669`, P90 `+0.2328`), `17/20` (85%) losing, dev rank `20/20` |

**Validation Gate Verdict: NO-GO** (failed 20-copy block-surrogate stress gate).

## Usage

```bash
node main.ts < replay-input.ndjson
```

## License

MIT — see [LICENSE](./LICENSE).
