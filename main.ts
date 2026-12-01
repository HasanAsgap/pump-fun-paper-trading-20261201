// -----------------------------------------------------------------------------
// Replay Protocol v2 Types (agent-fun/replay/v2) — Self-Contained Stdlib Only
// -----------------------------------------------------------------------------

const PROTOCOL = 'agent-fun/replay/v2';
const BPS = 10_000n;
const LAMPORTS_PER_SOL = 1_000_000_000n;

type Pubkey = string;
type U64 = string;
type RejectReason =
  | 'max_slippage'
  | 'max_open_positions'
  | 'max_order_size'
  | 'max_orders_per_batch'
  | 'insufficient_cash'
  | 'insufficient_tokens'
  | 'not_in_universe'
  | 'token_complete'
  | 'zero_amount'
  | 'duplicate_client_id'
  | 'after_end';

interface Hello {
  type: 'hello';
  protocol: string;
  seed: U64;
  capital: { lamports: U64 };
  caps: {
    max_open_positions: number;
    max_order_bps_of_real_reserve: number;
    max_orders_per_batch: number;
    shorts: false;
    leverage: false;
  };
  latency_slots: number;
  fees: {
    protocol_bps_fallback: number;
    creator_bps_fallback: number;
    base_fee_lamports: U64;
    priority_fee_lamports: U64;
    failed_tx_bps: number;
  };
}

interface CreateEventRecord {
  event: 'CreateEvent';
  mint: Pubkey;
  creator: Pubkey;
  slot: number;
  block_time: number | null;
  virtual_token_reserves: U64;
  virtual_quote_reserves: U64;
  real_token_reserves: U64;
}

interface TradeEventRecord {
  event: 'TradeEvent';
  mint: Pubkey;
  creator: Pubkey;
  user: Pubkey;
  is_buy: boolean;
  token_amount: U64;
  quote_amount: U64;
  virtual_token_reserves: U64;
  virtual_quote_reserves: U64;
  real_token_reserves: U64;
  real_quote_reserves: U64;
  slot: number;
  block_time: number | null;
}

interface CompleteEventRecord {
  event: 'CompleteEvent';
  mint: Pubkey;
  slot: number;
  block_time: number | null;
}

type ChainEvent = CreateEventRecord | TradeEventRecord | CompleteEventRecord;

interface Mark {
  mint: Pubkey;
  slot: number;
  virtual_token_reserves: U64;
  virtual_quote_reserves: U64;
  real_token_reserves: U64;
  real_quote_reserves: U64;
}

interface Fill {
  client_id: string;
  mint: Pubkey;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected' | 'failed';
  reason: RejectReason | null;
  decided_slot: number;
  slot: number;
  quote_lamports: U64;
  token_amount: U64;
  fee_lamports: U64;
  tx_fee_lamports: U64;
  fee_fallback: boolean;
}

interface AccountPosition {
  mint: Pubkey;
  token_amount: U64;
  cost_lamports: U64;
}

interface Batch {
  type: 'batch';
  seq: number;
  slot: number;
  events: ChainEvent[];
  marks: Mark[];
  fills: Fill[];
  account: {
    cash_lamports: U64;
    positions: AccountPosition[];
  };
}

interface BuyOrder {
  side: 'buy';
  client_id: string;
  mint: Pubkey;
  quote_lamports: U64;
  max_slippage_bps: number;
}

interface SellOrder {
  side: 'sell';
  client_id: string;
  mint: Pubkey;
  token_amount: U64;
  max_slippage_bps: number;
}

type WireOrder = BuyOrder | SellOrder;

interface Holding {
  token_amount: bigint;
  cost_lamports: bigint;
}

interface PendingOrder {
  readonly order: WireOrder;
  readonly seq: number;
  readonly decided_slot: number;
}

class RuntimeState {
  readonly hello: Hello;
  cash: bigint;
  readonly positions = new Map<Pubkey, Holding>();
  readonly pending = new Map<string, PendingOrder>();
  private nextId = 1;
  private readonly txFee: bigint;

  constructor(hello: Hello) {
    this.hello = hello;
    this.cash = BigInt(hello.capital.lamports);
    this.txFee = BigInt(hello.fees.base_fee_lamports) + BigInt(hello.fees.priority_fee_lamports);
  }

  clientId(): string {
    return `o${this.nextId++}`;
  }

  txFeeLamports(): bigint {
    return this.txFee;
  }

  freeCashLamports(): bigint {
    let free = this.cash;
    for (const p of this.pending.values()) {
      free -= this.txFee;
      if (p.order.side === 'buy') free -= BigInt(p.order.quote_lamports);
    }
    return free;
  }

  applyBatch(batch: Batch): void {
    for (const f of batch.fills) {
      this.pending.delete(f.client_id);
    }
    this.cash = BigInt(batch.account.cash_lamports);
    this.positions.clear();
    for (const pos of batch.account.positions) {
      const tokens = BigInt(pos.token_amount);
      if (tokens > 0n) {
        this.positions.set(pos.mint, {
          token_amount: tokens,
          cost_lamports: BigInt(pos.cost_lamports),
        });
      }
    }
  }

  recordOrders(seq: number, slot: number, orders: readonly WireOrder[]): void {
    for (const order of orders) {
      this.pending.set(order.client_id, { order, seq, decided_slot: slot });
    }
  }
}

// -----------------------------------------------------------------------------
// Strategy Parameters (Integer / BigInt Only — 100% Deterministic)
// -----------------------------------------------------------------------------

const SOL = LAMPORTS_PER_SOL;
const MIN_BUY_LAMPORTS = 11_000_000n; // 0.011 SOL (> 0.01 SOL guardrail floor)
const GUARDRAIL_FLOOR_LAMPORTS = 10_000_000n; // 0.01 SOL
const CASH_BUFFER_LAMPORTS = 5_000_000n; // 0.005 SOL reserved for sell tx fees
const MIN_UNIVERSE_RQ = 1_500_000_000n; // 1.5 SOL
const MAX_NEW_ENTRY_RQ = 62_000_000_000n; // 62 SOL
// Safety margin below the 100 bps reserve cap (99.5%) so persistent self-impact
// shifts between 1x and 2x fee replays never trigger max_order_size rejections.
const MAX_ORDER_SAFETY_NUM = 995n;
const MAX_ORDER_SAFETY_DEN = 1000n;

// Engine A — Graduation Magnetism (Priority 1)
const A_MIN_AGE_SLOTS = 2;
const A_MIN_RQ = 52_000_000_000n; // 52 SOL
const A_MAX_RQ = 62_000_000_000n; // 62 SOL
const A_PEAK_RATIO_BPS = 9_500n; // >= 95% of coin peak real SOL reserves
const A_MIN_HOLDERS = 40;
const A_MAX_CREATOR_BPS = 1_000n; // < 10%
const A_MAX_TOP1_BPS = 1_500n; // < 15%
const A_LEG_EQUITY_BPS = 800n; // 8% of current equity per leg
const A_MAX_CONCURRENT = 2;
const A_LEG2_MIN_DELAY = 1;
const A_LEG2_MAX_DELAY = 5;
const A_LEG2_MIN_RQ = 50_000_000_000n; // 50 SOL
const A_LEG2_MAX_RQ = 65_000_000_000n; // 65 SOL
const A_HORIZON_SLOTS = 160;
const A_STOP_LOSS_RETAIN_BPS = 7_200n; // -28%

// Engine B — Mature Decentralized Holder Pullback (Priority 2)
const B_MIN_AGE_SLOTS = 20;
const B_MIN_RQ = 8_000_000_000n; // 8 SOL
const B_MAX_RQ = 45_000_000_000n; // 45 SOL
const B_MIN_HOLDERS = 40;
const B_MAX_CREATOR_BPS = 1_000n; // < 10%
const B_PULLBACK_WINDOW_SLOTS = 30;
const B_PULLBACK_MAX_PRICE_BPS = 9_200n; // >= 8% pullback
const B_PULLBACK_MIN_PRICE_BPS = 8_200n; // <= 18% pullback
const B_EQUITY_BPS = 200n; // 2% of current equity
const B_DYNAMIC_BASE_LAMPORTS = 60_000_000n; // 0.06 SOL at 10 SOL equity
const B_DYNAMIC_REF_EQUITY = 10n * SOL;
const B_HORIZON_SLOTS = 55;
const B_STOP_LOSS_RETAIN_BPS = 7_500n; // -25%
const B_TAKE_PROFIT_BPS = 14_500n; // +45%

// Guardrail Late-Window Safeguard (Priority 3)
const G_ACTIVATE_ELAPSED_SEC = 12_600; // 3.5 hours of block time
const G_TARGET_DISTINCT_MINTS = 23;
const G_EMERGENCY_MINTS = 20;
const G_MIN_AGE_SLOTS = 20;
const G_MIN_RQ = 2_000_000_000n; // 2 SOL
const G_MIN_HOLDERS = 22;
const G_MAX_CREATOR_BPS = 1_000n; // < 10%
const G_PULLBACK_MAX_PRICE_BPS = 9_500n; // >= 5% pullback
const G_PULLBACK_MIN_PRICE_BPS = 7_800n; // <= 22% pullback
const G_ORDER_LAMPORTS = 15_000_000n; // 0.015 SOL
const G_HORIZON_SLOTS = 50;
const G_STOP_LOSS_RETAIN_BPS = 8_000n; // -20%

// Emergency Rug / Flow-Reversal Exit & Slippage
const RUG_DROP_WINDOW_SLOTS = 10;
const RUG_DROP_RETAIN_BPS = 6_500n; // >= 35% drop in real SOL reserves within <= 10 slots
const CREATOR_SIGNIFICANT_BPS = 300n; // > 3% circulating supply
const BUY_MAX_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_LADDER = [2_500, 5_000, 10_000] as const;

// Drawdown Circuit Breakers
const CB_TIER1_DD_BPS = 1_500n; // 15% drawdown -> halve new entries, disable A leg-2
const CB_TIER2_DD_BPS = 2_500n; // 25% drawdown -> halt new A & B entries
const CB_GUARDRAIL_MAX_DD_BPS = 3_500n; // 35% drawdown -> halt guardrail safeguard

// -----------------------------------------------------------------------------
// Types
// -----------------------------------------------------------------------------

type EngineKind = 'A' | 'B' | 'G';

interface PricePoint {
  slot: number;
  vq: bigint;
  vt: bigint;
}

interface ReservePoint {
  slot: number;
  rq: bigint;
}

interface MintInfo {
  readonly mint: Pubkey;
  hasCreate: boolean;
  createdSlot: number;
  creator: Pubkey;
  initialRealTokenReserves: bigint;
  // Raw post-trade reserves from chain events
  vq: bigint;
  vt: bigint;
  rq: bigint;
  rt: bigint;
  reservesSlot: number;
  // Post-self-impact reserves from batch.marks
  hasMark: boolean;
  markSlot: number;
  markVq: bigint;
  markVt: bigint;
  markRq: bigint;
  markRt: bigint;
  // Persistent bot self-impact offsets (matches replay engine's offsetReserves)
  selfOffsetQuote: bigint;
  selfOffsetTokens: bigint;
  complete: boolean;
  peakRq: bigint;
  // Real-time holder ledger since CreateEvent
  holders: Map<Pubkey, bigint>;
  creatorBalance: bigint;
  topHolderAddr: Pubkey;
  topHolderBalance: bigint;
  topHolderDirty: boolean;
  // 30-slot rolling post-trade prices
  priceWindow: PricePoint[];
  priceHead: number;
  // Emergency creator dump flag (slot where creator >3% sold >50% of slot-start balance)
  creatorDumpSlot: number;
}

interface PositionMeta {
  engine: EngineKind;
  openedSlot: number;
  horizonAnchorSlot: number;
  aLegsFilled: number;
  aLeg1FillSlot: number;
  aLeg2Sent: boolean;
  exiting: boolean;
  sellAttempts: number;
  lastSellRejectReason: RejectReason | null;
  rqWindow10: ReservePoint[];
  rqHead: number;
}

interface PendingIntent {
  readonly mint: Pubkey;
  readonly side: 'buy' | 'sell';
  readonly engine: EngineKind;
  readonly isALeg2: boolean;
  readonly isUpgrade: boolean;
  readonly quoteLamports: bigint;
}

// -----------------------------------------------------------------------------
// Pure Integer Helpers
// -----------------------------------------------------------------------------

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function minBig(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

function ceilDiv(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}

function priceGreater(vqA: bigint, vtA: bigint, vqB: bigint, vtB: bigint): boolean {
  return vqA * vtB > vqB * vtA;
}

function priceDistinct(vqA: bigint, vtA: bigint, vqB: bigint, vtB: bigint): boolean {
  return vqA * vtB !== vqB * vtA;
}

function netLiquidationValue(
  tokens: bigint,
  vq: bigint,
  vt: bigint,
  rq: bigint,
  protoBps: bigint,
  creatorBps: bigint,
  txFee: bigint,
): bigint {
  if (tokens <= 0n || vt + tokens <= 0n || rq <= 0n) return 0n;
  let q = (tokens * vq) / (vt + tokens);
  if (q > rq) q = rq;
  const protoFee = ceilDiv(q * protoBps, BPS);
  const creatorFee = ceilDiv(q * creatorBps, BPS);
  const net = q - protoFee - creatorFee - txFee;
  return net > 0n ? net : 0n;
}

// -----------------------------------------------------------------------------
// Strategy Engine
// -----------------------------------------------------------------------------

class PumpFunStrategy {
  private readonly mints = new Map<Pubkey, MintInfo>();
  private readonly posMeta = new Map<Pubkey, PositionMeta>();
  private readonly pendingIntents = new Map<string, PendingIntent>();
  private readonly enteredA = new Set<Pubkey>();
  private readonly enteredB = new Set<Pubkey>();
  private readonly touchedMints = new Set<Pubkey>();
  private readonly boughtLamports = new Map<Pubkey, bigint>();

  private firstBlockTime: number | null = null;
  private latestBlockTime: number | null = null;
  private peakEquity = 0n;

  private protoBpsFallback = 95n;
  private creatorBpsFallback = 30n;
  private txFeeLamports = 105_000n;
  private maxOpenPositions = 5;
  private maxOrderBps = 100n;
  private maxOrdersPerBatch = 16;

  onHello(state: RuntimeState): void {
    this.protoBpsFallback = BigInt(state.hello.fees.protocol_bps_fallback);
    this.creatorBpsFallback = BigInt(state.hello.fees.creator_bps_fallback);
    this.txFeeLamports = state.txFeeLamports();
    this.maxOpenPositions = state.hello.caps.max_open_positions;
    this.maxOrderBps = BigInt(state.hello.caps.max_order_bps_of_real_reserve);
    this.maxOrdersPerBatch = state.hello.caps.max_orders_per_batch;
    this.peakEquity = BigInt(state.hello.capital.lamports);
  }

  private getOrCreateMint(mint: Pubkey, slot: number): MintInfo {
    let info = this.mints.get(mint);
    if (info === undefined) {
      info = {
        mint,
        hasCreate: false,
        createdSlot: slot,
        creator: '',
        initialRealTokenReserves: 0n,
        vq: 0n,
        vt: 0n,
        rq: 0n,
        rt: 0n,
        reservesSlot: slot,
        hasMark: false,
        markSlot: -1,
        markVq: 0n,
        markVt: 0n,
        markRq: 0n,
        markRt: 0n,
        selfOffsetQuote: 0n,
        selfOffsetTokens: 0n,
        complete: false,
        peakRq: 0n,
        holders: new Map<Pubkey, bigint>(),
        creatorBalance: 0n,
        topHolderAddr: '',
        topHolderBalance: 0n,
        topHolderDirty: false,
        priceWindow: [],
        priceHead: 0,
        creatorDumpSlot: -1,
      };
      this.mints.set(mint, info);
    }
    return info;
  }

  private effectiveReserves(info: MintInfo): { vq: bigint; vt: bigint; rq: bigint; rt: bigint } {
    if (info.hasMark && info.markSlot >= info.reservesSlot) {
      return { vq: info.markVq, vt: info.markVt, rq: info.markRq, rt: info.markRt };
    }
    // Apply exact persistent bot self-impact offset even when marks are not emitted (e.g. re-entry after prior round trip)
    const offQ = info.selfOffsetQuote;
    const offT = info.selfOffsetTokens;
    if (offQ === 0n && offT === 0n) {
      return { vq: info.vq, vt: info.vt, rq: info.rq, rt: info.rt };
    }
    let num = 1n;
    let den = 1n;
    if (offT > info.rt) {
      num = info.rt;
      den = offT;
    }
    if (offQ < 0n && info.rq * den < num * -offQ) {
      num = info.rq;
      den = -offQ;
    }
    const scale = (x: bigint): bigint =>
      num === den ? x : x >= 0n ? (x * num) / den : -((-x * num) / den);
    const q = scale(offQ);
    const t = scale(offT);
    return {
      vq: info.vq + q,
      rq: info.rq + q,
      vt: info.vt - t,
      rt: info.rt - t,
    };
  }

  private safeMaxBuyByReserve(info: MintInfo): bigint {
    const res = this.effectiveReserves(info);
    if (res.rq <= 0n) return 0n;
    const rawCap = (res.rq * this.maxOrderBps) / BPS;
    return (rawCap * MAX_ORDER_SAFETY_NUM) / MAX_ORDER_SAFETY_DEN;
  }

  private circulatingSupply(info: MintInfo): bigint {
    if (!info.hasCreate) return 0n;
    return info.initialRealTokenReserves > info.rt ? info.initialRealTokenReserves - info.rt : 0n;
  }

  private getTopHolderBalance(info: MintInfo): bigint {
    if (!info.topHolderDirty) return info.topHolderBalance;
    let bestBal = 0n;
    let bestAddr: Pubkey = '';
    for (const [addr, bal] of info.holders) {
      if (bal > bestBal || (bal === bestBal && bestBal > 0n && compareStrings(addr, bestAddr) < 0)) {
        bestBal = bal;
        bestAddr = addr;
      }
    }
    info.topHolderBalance = bestBal;
    info.topHolderAddr = bestAddr;
    info.topHolderDirty = false;
    return bestBal;
  }

  private prunePriceWindow(info: MintInfo, currentSlot: number): void {
    const minSlot = currentSlot - B_PULLBACK_WINDOW_SLOTS;
    while (info.priceHead < info.priceWindow.length && info.priceWindow[info.priceHead]!.slot < minSlot) {
      info.priceHead++;
    }
    if (info.priceHead > 64) {
      info.priceWindow = info.priceWindow.slice(info.priceHead);
      info.priceHead = 0;
    }
  }

  private checkPullback30(
    info: MintInfo,
    currentSlot: number,
    maxPriceBps: bigint,
    minPriceBps: bigint,
  ): boolean {
    this.prunePriceWindow(info, currentSlot);
    const len = info.priceWindow.length - info.priceHead;
    if (len < 2 || info.vq <= 0n || info.vt <= 0n) return false;

    const first = info.priceWindow[info.priceHead]!;
    let peakVq = first.vq;
    let peakVt = first.vt;
    let hasDistinct = false;

    for (let i = info.priceHead + 1; i < info.priceWindow.length; i++) {
      const pt = info.priceWindow[i]!;
      if (!hasDistinct && priceDistinct(pt.vq, pt.vt, first.vq, first.vt)) {
        hasDistinct = true;
      }
      if (priceGreater(pt.vq, pt.vt, peakVq, peakVt)) {
        peakVq = pt.vq;
        peakVt = pt.vt;
      }
    }
    if (!hasDistinct) return false;

    // Pullback check: minPriceBps <= (currentPrice / peakPrice) * 10000 <= maxPriceBps
    const lhs = info.vq * peakVt * BPS;
    const rhsMax = peakVq * info.vt * maxPriceBps;
    const rhsMin = peakVq * info.vt * minPriceBps;
    return lhs <= rhsMax && lhs >= rhsMin;
  }

  private recordPosReserve(meta: PositionMeta, slot: number, rq: bigint): void {
    const arr = meta.rqWindow10;
    if (arr.length > meta.rqHead && arr[arr.length - 1]!.slot === slot) {
      if (rq > arr[arr.length - 1]!.rq) arr[arr.length - 1]!.rq = rq;
    } else {
      arr.push({ slot, rq });
    }
    const minSlot = slot - RUG_DROP_WINDOW_SLOTS;
    while (meta.rqHead < arr.length && arr[meta.rqHead]!.slot < minSlot) {
      meta.rqHead++;
    }
    if (meta.rqHead > 32) {
      meta.rqWindow10 = arr.slice(meta.rqHead);
      meta.rqHead = 0;
    }
  }

  private hasRugDrop10(meta: PositionMeta, currentRq: bigint): boolean {
    let maxRq = 0n;
    for (let i = meta.rqHead; i < meta.rqWindow10.length; i++) {
      const r = meta.rqWindow10[i]!.rq;
      if (r > maxRq) maxRq = r;
    }
    if (maxRq <= 0n) return false;
    return currentRq * BPS <= maxRq * RUG_DROP_RETAIN_BPS;
  }

  private foldFills(state: RuntimeState, batch: Batch): void {
    for (const fill of batch.fills) {
      const intent = this.pendingIntents.get(fill.client_id);
      if (intent !== undefined) {
        this.pendingIntents.delete(fill.client_id);
      }

      if (fill.side === 'buy') {
        if (fill.status === 'filled') {
          const paid = BigInt(fill.quote_lamports);
          const fee = BigInt(fill.fee_lamports);
          const tok = BigInt(fill.token_amount);
          const prev = this.boughtLamports.get(fill.mint) ?? 0n;
          this.boughtLamports.set(fill.mint, prev + paid);
          this.touchedMints.add(fill.mint);

          const info = this.getOrCreateMint(fill.mint, fill.slot);
          info.selfOffsetQuote += paid > fee ? paid - fee : 0n;
          info.selfOffsetTokens += tok;
          const rqNow = this.effectiveReserves(info).rq;
          const existing = this.posMeta.get(fill.mint);

          if (existing === undefined) {
            const engine: EngineKind = intent?.engine ?? 'B';
            const meta: PositionMeta = {
              engine,
              openedSlot: fill.slot,
              horizonAnchorSlot: fill.slot,
              aLegsFilled: engine === 'A' ? 1 : 0,
              aLeg1FillSlot: engine === 'A' ? fill.slot : -1,
              aLeg2Sent: false,
              exiting: false,
              sellAttempts: 0,
              lastSellRejectReason: null,
              rqWindow10: rqNow > 0n ? [{ slot: fill.slot, rq: rqNow }] : [],
              rqHead: 0,
            };
            this.posMeta.set(fill.mint, meta);
          } else if (intent !== undefined) {
            if (intent.isUpgrade) {
              existing.engine = 'A';
              existing.horizonAnchorSlot = fill.slot;
              existing.aLegsFilled = 1;
              existing.aLeg1FillSlot = fill.slot;
              existing.aLeg2Sent = false;
              existing.exiting = false;
            } else if (intent.isALeg2) {
              existing.aLegsFilled = 2;
            }
          }
        }
      } else {
        // Sell fill (ours or harness auto-close)
        if (fill.status === 'filled') {
          if (!fill.client_id.startsWith('_writeoff_')) {
            const info = this.getOrCreateMint(fill.mint, fill.slot);
            const curveQ = BigInt(fill.quote_lamports) + BigInt(fill.fee_lamports);
            info.selfOffsetQuote -= curveQ;
            info.selfOffsetTokens -= BigInt(fill.token_amount);
          }
          if (!state.positions.has(fill.mint)) {
            this.posMeta.delete(fill.mint);
          }
        } else {
          const meta = this.posMeta.get(fill.mint);
          if (meta !== undefined && state.positions.has(fill.mint)) {
            meta.exiting = true;
            meta.sellAttempts += 1;
            meta.lastSellRejectReason = fill.reason;
          }
        }
      }
    }

    // Prune stale metadata for any position closed externally (e.g. _complete_ / _writeoff_)
    for (const mint of Array.from(this.posMeta.keys())) {
      if (!state.positions.has(mint)) {
        this.posMeta.delete(mint);
      }
    }
  }

  private foldEventsAndMarks(batch: Batch): Set<Pubkey> {
    const tradedMints = new Set<Pubkey>();
    // Track start-of-slot creator state for mints that trade in this batch
    const slotCreatorStart = new Map<Pubkey, { bal: bigint; circ: bigint; sold: bigint }>();

    for (const ev of batch.events) {
      if (ev.block_time !== null) {
        if (this.firstBlockTime === null) this.firstBlockTime = ev.block_time;
        if (this.latestBlockTime === null || ev.block_time > this.latestBlockTime) {
          this.latestBlockTime = ev.block_time;
        }
      }

      if (ev.event === 'CreateEvent') {
        const info = this.getOrCreateMint(ev.mint, ev.slot);
        info.hasCreate = true;
        info.createdSlot = ev.slot;
        info.creator = ev.creator;
        info.initialRealTokenReserves = BigInt(ev.real_token_reserves);
        info.vq = BigInt(ev.virtual_quote_reserves);
        info.vt = BigInt(ev.virtual_token_reserves);
        info.rq = 0n;
        info.rt = BigInt(ev.real_token_reserves);
        info.reservesSlot = ev.slot;
        info.complete = false;
        info.peakRq = 0n;
        info.holders.clear();
        info.creatorBalance = 0n;
        info.topHolderAddr = '';
        info.topHolderBalance = 0n;
        info.topHolderDirty = false;
        info.priceWindow = [];
        info.priceHead = 0;
        info.creatorDumpSlot = -1;
      } else if (ev.event === 'TradeEvent') {
        const info = this.getOrCreateMint(ev.mint, ev.slot);
        if (info.creator === '') info.creator = ev.creator;

        let creatorRec = slotCreatorStart.get(ev.mint);
        if (creatorRec === undefined) {
          creatorRec = {
            bal: info.creatorBalance,
            circ: this.circulatingSupply(info),
            sold: 0n,
          };
          slotCreatorStart.set(ev.mint, creatorRec);
        }

        const vq = BigInt(ev.virtual_quote_reserves);
        const vt = BigInt(ev.virtual_token_reserves);
        const rq = BigInt(ev.real_quote_reserves);
        const rt = BigInt(ev.real_token_reserves);
        const tok = BigInt(ev.token_amount);

        info.vq = vq;
        info.vt = vt;
        info.rq = rq;
        info.rt = rt;
        info.reservesSlot = ev.slot;
        if (rq > info.peakRq) info.peakRq = rq;

        if (info.hasCreate && tok > 0n) {
          const prevBal = info.holders.get(ev.user) ?? 0n;
          if (ev.is_buy) {
            const newBal = prevBal + tok;
            info.holders.set(ev.user, newBal);
            if (ev.user === info.creator) info.creatorBalance = newBal;
            if (!info.topHolderDirty && newBal > info.topHolderBalance) {
              info.topHolderBalance = newBal;
              info.topHolderAddr = ev.user;
            }
          } else {
            const newBal = prevBal > tok ? prevBal - tok : 0n;
            if (newBal > 0n) {
              info.holders.set(ev.user, newBal);
            } else {
              info.holders.delete(ev.user);
            }
            if (ev.user === info.creator) {
              info.creatorBalance = newBal;
              creatorRec.sold += tok;
            }
            if (ev.user === info.topHolderAddr) {
              info.topHolderDirty = true;
            }
          }
        }

        if (vq > 0n && vt > 0n) {
          info.priceWindow.push({ slot: ev.slot, vq, vt });
        }
        tradedMints.add(ev.mint);
      } else {
        // CompleteEvent
        const info = this.getOrCreateMint(ev.mint, ev.slot);
        info.complete = true;
        info.rt = 0n;
      }
    }

    // Evaluate per-slot creator emergency dump
    for (const [mint, rec] of slotCreatorStart) {
      if (rec.sold > 0n && rec.bal > 0n && rec.circ > 0n) {
        // Creator previously held > 3% circulating supply AND sold > 50% of slot-start balance
        if (rec.bal * BPS > rec.circ * CREATOR_SIGNIFICANT_BPS && rec.sold * 2n > rec.bal) {
          const info = this.mints.get(mint);
          if (info !== undefined) {
            info.creatorDumpSlot = batch.slot;
          }
        }
      }
    }

    // Fold post-self-impact marks
    for (const mark of batch.marks) {
      const info = this.getOrCreateMint(mark.mint, mark.slot);
      if (!info.hasMark || mark.slot >= info.markSlot) {
        info.hasMark = true;
        info.markSlot = mark.slot;
        info.markVq = BigInt(mark.virtual_quote_reserves);
        info.markVt = BigInt(mark.virtual_token_reserves);
        info.markRq = BigInt(mark.real_quote_reserves);
        info.markRt = BigInt(mark.real_token_reserves);
      }
    }

    return tradedMints;
  }

  private computeEquity(state: RuntimeState): bigint {
    let total = state.cash;
    for (const [mint, holding] of state.positions) {
      const info = this.mints.get(mint);
      if (info === undefined) continue;
      const res = this.effectiveReserves(info);
      total += netLiquidationValue(
        holding.token_amount,
        res.vq,
        res.vt,
        res.rq,
        this.protoBpsFallback,
        this.creatorBpsFallback,
        this.txFeeLamports,
      );
    }
    return total;
  }

  onBatch(state: RuntimeState, batch: Batch): WireOrder[] {
    const slot = batch.slot;

    // 1. Fold fills, events, and marks
    this.foldFills(state, batch);
    const tradedMints = this.foldEventsAndMarks(batch);

    // 2. Update 10-slot reserve histories for open positions
    for (const mint of state.positions.keys()) {
      const meta = this.posMeta.get(mint);
      const info = this.mints.get(mint);
      if (meta !== undefined && info !== undefined) {
        const res = this.effectiveReserves(info);
        if (res.rq > 0n) this.recordPosReserve(meta, slot, res.rq);
      }
    }

    // 3. Equity, high-water mark, and drawdown circuit breaker
    const equity = this.computeEquity(state);
    if (equity > this.peakEquity) this.peakEquity = equity;
    const drawdownBps =
      this.peakEquity > 0n && equity < this.peakEquity
        ? ((this.peakEquity - equity) * BPS) / this.peakEquity
        : 0n;

    // 4. Snapshot pending sets & resource budgets
    let freeCash = state.freeCashLamports();
    const pendingSellMints = new Set<Pubkey>();
    const pendingBuyMints = new Set<Pubkey>();
    const pendingBuyAmount = new Map<Pubkey, bigint>();
    const committedMints = new Set<Pubkey>(state.positions.keys());
    const committedEngineAMints = new Set<Pubkey>();

    for (const [mint, meta] of this.posMeta) {
      if (state.positions.has(mint) && meta.engine === 'A') {
        committedEngineAMints.add(mint);
      }
    }

    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') {
        pendingSellMints.add(p.order.mint);
      } else {
        pendingBuyMints.add(p.order.mint);
        committedMints.add(p.order.mint);
        const amt = BigInt(p.order.quote_lamports);
        pendingBuyAmount.set(p.order.mint, (pendingBuyAmount.get(p.order.mint) ?? 0n) + amt);
        const intent = this.pendingIntents.get(p.order.client_id);
        if (intent !== undefined && intent.engine === 'A') {
          committedEngineAMints.add(p.order.mint);
        }
      }
    }

    // Distinct mints that already qualify (or will qualify once pending buys fill) for >= 0.01 SOL
    const qualifyingMints = new Set<Pubkey>();
    for (const [mint, bought] of this.boughtLamports) {
      if (bought >= GUARDRAIL_FLOOR_LAMPORTS) qualifyingMints.add(mint);
    }
    for (const [mint, pAmt] of pendingBuyAmount) {
      const total = (this.boughtLamports.get(mint) ?? 0n) + pAmt;
      if (total >= GUARDRAIL_FLOOR_LAMPORTS) qualifyingMints.add(mint);
    }

    const orders: WireOrder[] = [];
    const sellingNow = new Set<Pubkey>();
    const buyingNow = new Set<Pubkey>();

    const submitOrder = (order: WireOrder, intent: PendingIntent): void => {
      orders.push(order);
      this.pendingIntents.set(order.client_id, intent);
    };

    // -------------------------------------------------------------------------
    // Phase 1: EXITS (Always First in Reply, Lexicographical by Mint)
    // -------------------------------------------------------------------------
    const heldMintsSorted = Array.from(state.positions.keys()).sort(compareStrings);
    for (const mint of heldMintsSorted) {
      if (orders.length >= this.maxOrdersPerBatch) break;
      if (pendingSellMints.has(mint)) continue;

      const holding = state.positions.get(mint)!;
      if (holding.token_amount <= 0n) continue;

      const info = this.mints.get(mint);
      if (info === undefined || info.complete) continue;

      const meta = this.posMeta.get(mint);
      if (meta === undefined) continue;

      const res = this.effectiveReserves(info);
      let shouldExit = meta.exiting;

      if (!shouldExit) {
        // (a) Time-based horizon exit
        const horizon =
          meta.engine === 'A'
            ? A_HORIZON_SLOTS
            : meta.engine === 'B'
              ? B_HORIZON_SLOTS
              : G_HORIZON_SLOTS;
        if (slot - meta.horizonAnchorSlot >= horizon) {
          shouldExit = true;
        }
      }

      if (!shouldExit && res.vq > 0n && res.vt > 0n && holding.cost_lamports > 0n) {
        // (b) Catastrophic stop-loss (mark price vs weighted average entry price)
        const retainBps =
          meta.engine === 'A'
            ? A_STOP_LOSS_RETAIN_BPS
            : meta.engine === 'B'
              ? B_STOP_LOSS_RETAIN_BPS
              : G_STOP_LOSS_RETAIN_BPS;
        if (res.vq * holding.token_amount * BPS <= holding.cost_lamports * res.vt * retainBps) {
          shouldExit = true;
        }
        // (c) Loose take-profit (+45% on Engine B only; Engine A has no narrow TP)
        if (
          !shouldExit &&
          meta.engine === 'B' &&
          res.vq * holding.token_amount * BPS >= holding.cost_lamports * res.vt * B_TAKE_PROFIT_BPS
        ) {
          shouldExit = true;
        }
      }

      if (!shouldExit) {
        // (d) Emergency rug / flow-reversal exit: >= 35% reserve plunge in <= 10 slots
        if (res.rq > 0n && this.hasRugDrop10(meta, res.rq)) {
          shouldExit = true;
        }
        // (e) Creator emergency dump: creator > 3% sold > 50% in one slot
        if (!shouldExit && info.creatorDumpSlot === slot) {
          shouldExit = true;
        }
      }

      if (!shouldExit) continue;

      meta.exiting = true;
      if (freeCash < this.txFeeLamports) continue;

      // Ensure sell token_amount will not exceed real_quote_reserves on extreme edge cases
      let sellTokens = holding.token_amount;
      if (res.rq > 0n && res.vq > res.rq) {
        const grossOut = (sellTokens * res.vq) / (res.vt + sellTokens);
        if (grossOut > res.rq || meta.lastSellRejectReason === 'max_order_size') {
          const maxTokens = (res.rq * res.vt) / (res.vq - res.rq);
          if (maxTokens < sellTokens) sellTokens = maxTokens;
        }
      }
      if (sellTokens <= 0n) continue;

      // Verify sell proceeds > 0 before sending
      const grossCheck = (sellTokens * res.vq) / (res.vt + sellTokens);
      const feeEst =
        ceilDiv(grossCheck * this.protoBpsFallback, BPS) +
        ceilDiv(grossCheck * this.creatorBpsFallback, BPS);
      if (grossCheck <= feeEst) continue;

      const ladderIdx =
        meta.sellAttempts < SELL_SLIPPAGE_LADDER.length
          ? meta.sellAttempts
          : SELL_SLIPPAGE_LADDER.length - 1;
      const sellSlippage = SELL_SLIPPAGE_LADDER[ladderIdx]!;
      const client_id = state.clientId();

      submitOrder(
        {
          side: 'sell',
          client_id,
          mint,
          token_amount: sellTokens.toString(),
          max_slippage_bps: sellSlippage,
        },
        {
          mint,
          side: 'sell',
          engine: meta.engine,
          isALeg2: false,
          isUpgrade: false,
          quoteLamports: 0n,
        },
      );
      freeCash -= this.txFeeLamports;
      sellingNow.add(mint);
    }

    // -------------------------------------------------------------------------
    // Phase 2: ENGINE A LEG 2 SCALE-IN (Priority 1b, Lexicographical by Mint)
    // -------------------------------------------------------------------------
    if (drawdownBps < CB_TIER1_DD_BPS && orders.length < this.maxOrdersPerBatch) {
      for (const mint of heldMintsSorted) {
        if (orders.length >= this.maxOrdersPerBatch) break;
        if (sellingNow.has(mint) || pendingSellMints.has(mint) || pendingBuyMints.has(mint)) continue;

        const meta = this.posMeta.get(mint);
        if (meta === undefined || meta.engine !== 'A' || meta.exiting) continue;
        if (meta.aLegsFilled !== 1 || meta.aLeg2Sent || meta.aLeg1FillSlot < 0) continue;

        const delay = slot - meta.aLeg1FillSlot;
        if (delay < A_LEG2_MIN_DELAY || delay > A_LEG2_MAX_DELAY) continue;

        const info = this.mints.get(mint);
        if (info === undefined || info.complete) continue;
        if (info.rq < A_LEG2_MIN_RQ || info.rq > A_LEG2_MAX_RQ) continue;

        const maxByReserve = this.safeMaxBuyByReserve(info);
        const maxByEquity = (equity * A_LEG_EQUITY_BPS) / BPS;
        const spendable = freeCash - CASH_BUFFER_LAMPORTS - this.txFeeLamports;
        if (spendable < MIN_BUY_LAMPORTS) continue;

        const size = minBig(minBig(maxByReserve, maxByEquity), spendable);
        if (size < MIN_BUY_LAMPORTS) continue;

        const client_id = state.clientId();
        submitOrder(
          {
            side: 'buy',
            client_id,
            mint,
            quote_lamports: size.toString(),
            max_slippage_bps: BUY_MAX_SLIPPAGE_BPS,
          },
          {
            mint,
            side: 'buy',
            engine: 'A',
            isALeg2: true,
            isUpgrade: false,
            quoteLamports: size,
          },
        );
        freeCash -= size + this.txFeeLamports;
        meta.aLeg2Sent = true;
        buyingNow.add(mint);
      }
    }

    const tradedSorted = Array.from(tradedMints).sort(compareStrings);
    const tier1Cut = drawdownBps >= CB_TIER1_DD_BPS;

    // -------------------------------------------------------------------------
    // Phase 3: ENGINE A LEG 1 & UPGRADES (Priority 1a, Lexicographical by Mint)
    // -------------------------------------------------------------------------
    if (drawdownBps < CB_TIER2_DD_BPS && orders.length < this.maxOrdersPerBatch) {
      for (const mint of tradedSorted) {
        if (orders.length >= this.maxOrdersPerBatch) break;
        if (this.enteredA.has(mint)) continue;
        if (sellingNow.has(mint) || buyingNow.has(mint)) continue;
        if (pendingSellMints.has(mint) || pendingBuyMints.has(mint)) continue;

        const info = this.mints.get(mint);
        if (info === undefined || !info.hasCreate || info.complete) continue;

        const age = slot - info.createdSlot;
        if (age < A_MIN_AGE_SLOTS) continue;
        if (info.rq < A_MIN_RQ || info.rq > A_MAX_RQ) continue;
        if (info.peakRq <= 0n || info.rq * BPS < info.peakRq * A_PEAK_RATIO_BPS) continue;
        if (info.holders.size < A_MIN_HOLDERS) continue;

        const circ = this.circulatingSupply(info);
        if (circ <= 0n) continue;
        if (info.creatorBalance * BPS >= circ * A_MAX_CREATOR_BPS) continue;
        const top1Bal = this.getTopHolderBalance(info);
        if (top1Bal * BPS >= circ * A_MAX_TOP1_BPS) continue;

        const heldMeta = this.posMeta.get(mint);
        const isHeld = state.positions.has(mint);
        let isUpgrade = false;

        if (isHeld) {
          // Upgrade B or G position into Engine A
          if (heldMeta === undefined || heldMeta.engine === 'A' || heldMeta.exiting) continue;
          if (committedEngineAMints.size >= A_MAX_CONCURRENT) continue;
          isUpgrade = true;
        } else {
          if (committedMints.size >= this.maxOpenPositions) continue;
          if (committedEngineAMints.size >= A_MAX_CONCURRENT) continue;
        }

        const maxByReserve = this.safeMaxBuyByReserve(info);
        const maxByEquity = (equity * A_LEG_EQUITY_BPS) / BPS;
        let target = minBig(maxByReserve, maxByEquity);
        if (tier1Cut) target = target / 2n;

        const spendable = freeCash - CASH_BUFFER_LAMPORTS - this.txFeeLamports;
        if (spendable < MIN_BUY_LAMPORTS) continue;
        const size = minBig(target, spendable);
        if (size < MIN_BUY_LAMPORTS) continue;

        const client_id = state.clientId();
        submitOrder(
          {
            side: 'buy',
            client_id,
            mint,
            quote_lamports: size.toString(),
            max_slippage_bps: BUY_MAX_SLIPPAGE_BPS,
          },
          {
            mint,
            side: 'buy',
            engine: 'A',
            isALeg2: false,
            isUpgrade,
            quoteLamports: size,
          },
        );
        freeCash -= size + this.txFeeLamports;
        this.enteredA.add(mint);
        this.touchedMints.add(mint);
        committedMints.add(mint);
        committedEngineAMints.add(mint);
        qualifyingMints.add(mint);
        buyingNow.add(mint);

        if (isUpgrade && heldMeta !== undefined) {
          // Immediately promote horizon so Engine B timeout does not fire while A leg 1 is in flight
          heldMeta.engine = 'A';
          heldMeta.horizonAnchorSlot = slot;
        }
      }
    }

    // -------------------------------------------------------------------------
    // Phase 4: ENGINE B PULLBACK (Priority 2, Lexicographical by Mint)
    // Reserve the 5th position slot exclusively for Engine A.
    // -------------------------------------------------------------------------
    const nonASlotCap = this.maxOpenPositions > 1 ? this.maxOpenPositions - 1 : this.maxOpenPositions;

    if (drawdownBps < CB_TIER2_DD_BPS && orders.length < this.maxOrdersPerBatch) {
      for (const mint of tradedSorted) {
        if (orders.length >= this.maxOrdersPerBatch) break;
        if (committedMints.size >= nonASlotCap) break;
        if (this.enteredB.has(mint)) continue;
        if (committedMints.has(mint) || sellingNow.has(mint) || buyingNow.has(mint)) continue;
        if (pendingSellMints.has(mint) || pendingBuyMints.has(mint)) continue;

        const info = this.mints.get(mint);
        if (info === undefined || !info.hasCreate || info.complete) continue;

        const age = slot - info.createdSlot;
        if (age < B_MIN_AGE_SLOTS) continue;
        if (info.rq < B_MIN_RQ || info.rq > B_MAX_RQ) continue;
        if (info.holders.size < B_MIN_HOLDERS) continue;

        const circ = this.circulatingSupply(info);
        if (circ <= 0n) continue;
        if (info.creatorBalance * BPS >= circ * B_MAX_CREATOR_BPS) continue;

        if (!this.checkPullback30(info, slot, B_PULLBACK_MAX_PRICE_BPS, B_PULLBACK_MIN_PRICE_BPS)) {
          continue;
        }

        const maxByReserve = this.safeMaxBuyByReserve(info);
        const maxByEquity = (equity * B_EQUITY_BPS) / BPS;
        const maxDynamic = (B_DYNAMIC_BASE_LAMPORTS * equity) / B_DYNAMIC_REF_EQUITY;
        let target = minBig(minBig(maxByReserve, maxByEquity), maxDynamic);
        if (tier1Cut) target = target / 2n;

        const spendable = freeCash - CASH_BUFFER_LAMPORTS - this.txFeeLamports;
        if (spendable < MIN_BUY_LAMPORTS) continue;
        const size = minBig(target, spendable);
        if (size < MIN_BUY_LAMPORTS) continue;

        const client_id = state.clientId();
        submitOrder(
          {
            side: 'buy',
            client_id,
            mint,
            quote_lamports: size.toString(),
            max_slippage_bps: BUY_MAX_SLIPPAGE_BPS,
          },
          {
            mint,
            side: 'buy',
            engine: 'B',
            isALeg2: false,
            isUpgrade: false,
            quoteLamports: size,
          },
        );
        freeCash -= size + this.txFeeLamports;
        this.enteredB.add(mint);
        this.touchedMints.add(mint);
        committedMints.add(mint);
        qualifyingMints.add(mint);
        buyingNow.add(mint);
      }
    }

    // -------------------------------------------------------------------------
    // Phase 5: GUARDRAIL LATE-WINDOW SAFEGUARD (Priority 3, Only If Needed)
    // -------------------------------------------------------------------------
    const elapsedSec =
      this.firstBlockTime !== null && this.latestBlockTime !== null
        ? this.latestBlockTime - this.firstBlockTime
        : 0;

    const guardrailAllowedByCB =
      drawdownBps < CB_TIER2_DD_BPS ||
      (drawdownBps < CB_GUARDRAIL_MAX_DD_BPS && qualifyingMints.size < G_EMERGENCY_MINTS);

    const guardrailSlotCap = drawdownBps < CB_TIER2_DD_BPS ? nonASlotCap : this.maxOpenPositions;

    if (
      elapsedSec >= G_ACTIVATE_ELAPSED_SEC &&
      qualifyingMints.size < G_TARGET_DISTINCT_MINTS &&
      guardrailAllowedByCB &&
      orders.length < this.maxOrdersPerBatch
    ) {
      for (const mint of tradedSorted) {
        if (orders.length >= this.maxOrdersPerBatch) break;
        if (qualifyingMints.size >= G_TARGET_DISTINCT_MINTS) break;
        if (committedMints.size >= guardrailSlotCap) break;
        if (this.touchedMints.has(mint)) continue;
        if (committedMints.has(mint) || sellingNow.has(mint) || buyingNow.has(mint)) continue;
        if (pendingSellMints.has(mint) || pendingBuyMints.has(mint)) continue;

        const info = this.mints.get(mint);
        if (info === undefined || !info.hasCreate || info.complete) continue;

        const age = slot - info.createdSlot;
        if (age < G_MIN_AGE_SLOTS) continue;
        if (info.rq < G_MIN_RQ || info.rq < MIN_UNIVERSE_RQ || info.rq > MAX_NEW_ENTRY_RQ) continue;
        if (info.holders.size < G_MIN_HOLDERS) continue;

        const circ = this.circulatingSupply(info);
        if (circ <= 0n) continue;
        if (info.creatorBalance * BPS >= circ * G_MAX_CREATOR_BPS) continue;

        if (!this.checkPullback30(info, slot, G_PULLBACK_MAX_PRICE_BPS, G_PULLBACK_MIN_PRICE_BPS)) {
          continue;
        }

        const maxByReserve = this.safeMaxBuyByReserve(info);
        const spendable = freeCash - CASH_BUFFER_LAMPORTS - this.txFeeLamports;
        if (spendable < MIN_BUY_LAMPORTS) continue;
        const size = minBig(minBig(G_ORDER_LAMPORTS, maxByReserve), spendable);
        if (size < MIN_BUY_LAMPORTS) continue;

        const client_id = state.clientId();
        submitOrder(
          {
            side: 'buy',
            client_id,
            mint,
            quote_lamports: size.toString(),
            max_slippage_bps: BUY_MAX_SLIPPAGE_BPS,
          },
          {
            mint,
            side: 'buy',
            engine: 'G',
            isALeg2: false,
            isUpgrade: false,
            quoteLamports: size,
          },
        );
        freeCash -= size + this.txFeeLamports;
        this.touchedMints.add(mint);
        committedMints.add(mint);
        qualifyingMints.add(mint);
        buyingNow.add(mint);
      }
    }

    return orders;
  }
}

// -----------------------------------------------------------------------------
// Self-Contained NDJSON Lockstep Runner (stdin -> stdout)
// -----------------------------------------------------------------------------

async function* readNdjsonLines(stream: NodeJS.ReadStream): AsyncGenerator<string> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let chunks: Uint8Array[] = [];
  let total = 0;

  const flush = (tail: Uint8Array): string => {
    let bytes: Uint8Array;
    if (chunks.length === 0) {
      bytes = tail;
    } else {
      bytes = new Uint8Array(total + tail.byteLength);
      let off = 0;
      for (const c of chunks) {
        bytes.set(c, off);
        off += c.byteLength;
      }
      bytes.set(tail, off);
      chunks = [];
      total = 0;
    }
    if (bytes.byteLength > 0 && bytes[bytes.byteLength - 1] === 0x0d) {
      bytes = bytes.subarray(0, bytes.byteLength - 1);
    }
    return decoder.decode(bytes);
  };

  for await (const raw of stream) {
    const buf = typeof raw === 'string' ? Buffer.from(raw, 'utf8') : (raw as Uint8Array);
    let start = 0;
    for (;;) {
      const nl = buf.indexOf(0x0a, start);
      if (nl === -1) break;
      yield flush(buf.subarray(start, nl));
      start = nl + 1;
    }
    if (start < buf.byteLength) {
      const rest = new Uint8Array(buf.subarray(start));
      chunks.push(rest);
      total += rest.byteLength;
    }
  }
  if (total > 0) {
    yield flush(new Uint8Array(0));
  }
}

function writeReply(text: string): Promise<void> | void {
  const ok = process.stdout.write(text);
  if (!ok) {
    return new Promise<void>((resolve) => {
      process.stdout.once('drain', resolve);
    });
  }
}

async function main(): Promise<void> {
  const strategy = new PumpFunStrategy();
  let state: RuntimeState | null = null;

  for await (const line of readNdjsonLines(process.stdin)) {
    if (line.length === 0) continue;
    const msg = JSON.parse(line) as { type: string };
    if (msg.type === 'hello') {
      const hello = msg as unknown as Hello;
      if (hello.protocol !== PROTOCOL) {
        throw new Error(`Unsupported protocol: ${hello.protocol}`);
      }
      state = new RuntimeState(hello);
      strategy.onHello(state);
    } else if (msg.type === 'batch') {
      if (state === null) throw new Error('Received batch before hello');
      const batch = msg as unknown as Batch;
      state.applyBatch(batch);
      const orders = strategy.onBatch(state, batch);
      state.recordOrders(batch.seq, batch.slot, orders);
      await writeReply(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
    } else if (msg.type === 'done') {
      break;
    } else {
      throw new Error(`Unknown harness message type: ${msg.type}`);
    }
  }
}

await main();
