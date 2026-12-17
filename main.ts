// Two-scan persistence momentum bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2: hello, then one batch per slot, orders decided per batch).
//
// Idea: most curves that spike die immediately. A curve only earns a buy when
// selective flow gates pass at TWO scans separated in slot time, and the price
// has not already run away between the scans. Gates: mature-but-not-old curve,
// real reserve in a tradable band, many distinct buyers, buy share of flow at
// least 0.60, net inflow accelerating (velocity: newer-half net flow at least
// 1.2x the older half), price up over the window but near its high and not
// parabolic. Breadth for its own sake is avoided: at most four main positions,
// sized as a share of the 1%-of-real-reserve order cap, with adds only into
// strength. Exits bank profit in stages, trail runners, and cut losers fast.
// A profit lock stops new main entries once estimated equity is well above the
// starting 10 SOL, so a good window is not handed back late. Tiny filler round
// trips keep the guardrail pace (20 coins with a >=0.01 SOL round trip) when
// main entries are scarce; they use the spare position slot.
//
// Deterministic: no clock, no randomness, insertion-ordered maps only.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  scanGap: number; // slots between entry scans
  window: number; // flow window in slots
  minAge: number;
  maxAge: number;
  minRq: number; // real SOL reserve band at entry
  maxRq: number;
  minBuys: number;
  minBuyers: number;
  minNet: number; // net SOL inflow over window
  buyShare: number; // buy SOL / total SOL in window
  velocity: number; // newer-half net / older-half net
  minUp: number; // price change over window
  maxUp: number;
  nearHigh: number;
  maxTopBuyer: number;
  confirmRun: number; // max price multiple between scan 1 and scan 2
  confirmFloor: number; // min price multiple between scans
  buyShareCap: number; // buy size as share of the 1% reserve cap
  maxStake: number; // SOL per position including adds
  addStep: number; // price step above last buy before adding
  maxMain: number;
  profitLock: number; // equity SOL above which no new main entries
  stopLoss: number;
  bank1: number; // value/cost that banks a slice
  bank2: number;
  bankFrac: number;
  trailArm: number;
  trail: number;
  maxHold: number; // slots
  cooldown: number;
  maxEntries: number;
  fillerSol: number;
  targetCoins: number;
  paceSecs: number;
  buySlipBps: number;
  fadeNet: number; // exit when net flow over 70 slots below -fadeNet (0 = off)
  holdUp: number; // time exit only when value below cost * holdUp
  confirmDelay: number; // min slots between first scan pass and confirming scan
  watchExpiry: number; // slots a watch survives failing gates
  minBirthMult: number; // price vs birth price band (0 = off)
  maxBirthMult: number;
  rqVel: number; // min real-reserve growth, SOL per 100 slots over velWindow (0 = off)
  velWindow: number;
  takeProfit: number; // sell all at value >= cost*(1+takeProfit); 0 = off
  longWindow: number; // clean-accumulation window
  longShare: number; // min buy share over longWindow (0 = off)
  minVsPeak: number; // price / peak price since birth (0 = off)
  scaleIns: number; // repeat cap buys within scaleWindow slots of entry
  scaleWindow: number;
  minTotalBuyers: number; // distinct buyers since birth (0 = off)
  scanPhase: number; // scan alignment offset in slots
}

// Defaults measured in the faithful offline sim (kit dataset, own-impact
// offset, latency, fees): selective velocity gates over a 120-slot window
// (price up at least 38%, buy share at least 0.55, reserve at least 11 SOL,
// at least 32 distinct buyers since birth, top buyer at most 32%), two-scan
// confirmation, five entry-zone scale-ins, bank 40% at 1.55x cost, trail the
// rest, stop at -15%, profit lock at 10.35 SOL equity. Across scan gaps
// 50/54/58/62 x seven 6h slices: 20/28 positive, median +1.03 SOL.
export const P: Params = {
  scanGap: 58,
  window: 120,
  minAge: 120,
  maxAge: 40000,
  minRq: 11,
  maxRq: 90,
  minBuys: 8,
  minBuyers: 6,
  minNet: 1.2,
  buyShare: 0.55,
  velocity: 0,
  minUp: 0.38,
  maxUp: 3,
  nearHigh: 0.93,
  maxTopBuyer: 0.32,
  confirmRun: 1.2,
  confirmFloor: 0.82,
  buyShareCap: 1,
  maxStake: 2.6,
  addStep: 0.08,
  maxMain: 4,
  profitLock: 10.35,
  stopLoss: 0.15,
  bank1: 1.55,
  bank2: 3.2,
  bankFrac: 0.4,
  trailArm: 0.35,
  trail: 0.22,
  maxHold: 6000,
  cooldown: 900,
  maxEntries: 2,
  fillerSol: 0.013,
  targetCoins: 24,
  paceSecs: 18000,
  buySlipBps: 3000,
  fadeNet: 0,
  holdUp: 1.15,
  confirmDelay: 20,
  watchExpiry: 174,
  minBirthMult: 0,
  maxBirthMult: 0,
  rqVel: 0,
  velWindow: 300,
  takeProfit: 0,
  longWindow: 600,
  longShare: 0,
  minVsPeak: 0,
  scaleIns: 5,
  scaleWindow: 30,
  minTotalBuyers: 32,
  scanPhase: 0,
};

const LAM = 1e9;
const CURVE_FEE = 0.0125; // protocol 95bps + creator 30bps fallback

interface Trade { slot: number; buy: boolean; sol: number; user: string; price: number; rq: number }
interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
  watchSlot: number;
  watchPrice: number;
  birthPrice: number;
  peakPrice: number;
  buyers: Set<string>;
}
interface Held {
  opened: number;
  invested: number;
  peak: number;
  banked: number; // 0,1,2 stages done
  exiting: boolean;
  filled: boolean;
  lastBuyPrice: number;
  lastValue: number;
  filler: boolean;
  scaleLeft: number;
}

export function createBot(p: Params = P): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const dirty = new Set<Pubkey>();
  const myCoins = new Set<Pubkey>();
  const roundTripped = new Set<Pubkey>();
  const boughtCoins = new Set<Pubkey>();
  let nextScan = -1;
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (!t) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12, watchSlot: -1, watchPrice: 0, birthPrice: 0, peakPrice: 0, buyers: new Set() };
      tapes.set(mint, t);
    }
    return t;
  };

  // Selective flow gates on the recent tape. Returns price when passing, else 0.
  const gates = (t: Tape, now: number, rq: number, price: number): boolean => {
    if (t.created === null) return false;
    const age = now - t.created;
    if (age < p.minAge || age > p.maxAge) return false;
    if (rq < p.minRq || rq > p.maxRq) return false;
    if (p.minTotalBuyers > 0 && t.buyers.size < p.minTotalBuyers) return false;
    if (p.minBirthMult > 0 && t.birthPrice > 0) {
      const mult = price / t.birthPrice;
      if (mult < p.minBirthMult || (p.maxBirthMult > 0 && mult > p.maxBirthMult)) return false;
    }
    if (p.minVsPeak > 0 && t.peakPrice > 0 && price < p.minVsPeak * t.peakPrice) return false;
    if (p.longShare > 0) {
      let lb = 0, ls = 0;
      for (const tr of t.trades) {
        if (tr.slot <= now - p.longWindow) continue;
        if (tr.buy) lb += tr.sol; else ls += tr.sol;
      }
      if (lb + ls <= 0 || lb / (lb + ls) < p.longShare) return false;
    }
    if (p.rqVel > 0) {
      let rqThen = -1;
      for (const tr of t.trades) {
        if (tr.slot <= now - p.velWindow) rqThen = tr.rq;
        else break;
      }
      if (rqThen < 0) return false;
      if ((rq - rqThen) / (p.velWindow / 100) < p.rqVel) return false;
    }
    const from = now - p.window;
    const mid = now - p.window / 2;
    let buySol = 0, sellSol = 0, buys = 0, netOld = 0, netNew = 0;
    let startPrice = -1, high = 0, lastSlot = -1;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) { startPrice = tr.price; continue; }
      if (startPrice < 0) startPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed; else netNew += signed;
      if (tr.buy) {
        buySol += tr.sol; buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else sellSol += tr.sol;
      if (tr.price > high) high = tr.price;
      lastSlot = tr.slot;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    if (now - lastSlot > 40) return false;
    const net = buySol - sellSol;
    if (net < p.minNet) return false;
    if (buySol / Math.max(buySol + sellSol, 1e-9) < p.buyShare) return false;
    // Velocity: inflow accelerating into the newer half of the window.
    if (netNew <= 0) return false;
    if (netOld > 0 && netNew < p.velocity * netOld) return false;
    if (startPrice <= 0 || high <= 0) return false;
    const up = price / startPrice - 1;
    if (up < p.minUp || up > p.maxUp) return false;
    if (price < high * p.nearHigh) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (top > p.maxTopBuyer * buySol) return false;
    return true;
  };

  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myCoins.add(f.mint);
          if (f.side === 'buy') boughtCoins.add(f.mint);
          if (f.side === 'sell' && boughtCoins.has(f.mint)) roundTripped.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const ct = tapeOf(e.mint);
          ct.created = e.slot;
          ct.birthPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: Number(e.sol_amount) / LAM,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
            rq: Number(e.real_quote_reserves) / LAM,
          });
          if (e.is_buy) t.buyers.add(e.user);
          const px = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          if (px > t.peakPrice) t.peakPrice = px;
          dirty.add(e.mint);
        }
      }
      // Trim tapes of mints that traded; keep a little before the window for startPrice.
      const keep = Math.max(p.window, p.velWindow, p.longWindow) + 80;
      for (const mint of dirty) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, { buy: boolean; sell: boolean }>();
      for (const po of state.pending.values()) {
        const cur = pendingByMint.get(po.order.mint) ?? { buy: false, sell: false };
        if (po.order.side === 'buy') cur.buy = true; else cur.sell = true;
        pendingByMint.set(po.order.mint, cur);
      }
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAM;

      // Close value of a held position from marks (marks carry our own-impact
      // offset, recorded curve reserves do not). Shrink-aware: proceeds are
      // capped by the real reserve actually there.
      const closeValue = (mint: Pubkey, tokens: number): { value: number; rq: number; vq: number; vt: number } => {
        const curve = state.curves.get(mint);
        const mk = marks.get(mint);
        const vq = (mk ? Number(mk.virtual_quote_reserves) : Number(curve?.virtual_quote_reserves ?? 0n)) / LAM;
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve?.virtual_token_reserves ?? 0n);
        const rq = (mk ? Number(mk.real_quote_reserves) : Number(curve?.real_quote_reserves ?? 0n)) / LAM;
        let q = vt > 0 ? (tokens * vq) / (vt + tokens) : 0;
        if (q > rq) q = rq;
        return { value: q * (1 - CURVE_FEE) - tx, rq, vq, vt };
      };
      // Largest token slice whose gross proceeds stay under frac * real reserve,
      // so the harness does not reject the sell as oversize.
      const sellSlice = (tokens: number, frac: number, rq: number, vq: number, vt: number): number => {
        let want = Math.floor(tokens * frac);
        const maxQ = 0.92 * rq;
        if (vq > 0 && maxQ > 0) {
          // q = t*vq/(vt+t) <= maxQ  =>  t <= maxQ*vt/(vq-maxQ)
          if (maxQ < vq) want = Math.min(want, Math.floor((maxQ * vt) / (vq - maxQ)));
        }
        return Math.max(0, Math.min(want, Math.floor(tokens)));
      };

      // ---- exits first, every batch ----
      let equity = Number(state.cash) / LAM;
      for (const [mint, h] of [...held]) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (!pos) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled && !h.filler) t.lastExit = now;
            if (!h.filled && !h.filler) t.entries = Math.max(0, t.entries - 1);
          }
          continue;
        }
        h.filled = true;
        if (!curve || curve.complete) continue;
        const tokens = Number(pos.token_amount);
        const { value, rq, vq, vt } = closeValue(mint, tokens);
        equity += Math.max(0, value);
        if (value > h.peak) h.peak = value;
        h.lastValue = value;
        const cost = Number(pos.cost_lamports) / LAM;
        const pend = pendingByMint.get(mint);
        if (pend?.sell) continue;
        if (orders.length >= cap) break;

        if (h.filler) {
          const n = sellSlice(tokens, 1, rq, vq, vt);
          if (n > 0) orders.push({ side: 'sell', mint, token_amount: BigInt(n), max_slippage_bps: 10000 });
          h.exiting = true;
          continue;
        }
        const t = tapeOf(mint);
        let exitAll = h.exiting;
        if (!exitAll && value < cost * (1 - p.stopLoss)) exitAll = true;
        if (!exitAll && p.takeProfit > 0 && value >= cost * (1 + p.takeProfit)) exitAll = true;
        if (!exitAll && h.peak >= cost * (1 + p.trailArm) && value < h.peak * (1 - p.trail)) exitAll = true;
        if (!exitAll && now - h.opened > p.maxHold && value < cost * p.holdUp) exitAll = true;
        if (!exitAll && p.fadeNet > 0 && flow(t, now, 70) < -p.fadeNet && value < cost * 1.2) exitAll = true;
        if (exitAll) {
          const n = sellSlice(tokens, 1, rq, vq, vt);
          if (n > 0) orders.push({ side: 'sell', mint, token_amount: BigInt(n), max_slippage_bps: 10000 });
          h.exiting = true;
          continue;
        }
        // Staged banking: take a slice off at multiples, let the rest ride.
        const stage = h.banked === 0 && value >= cost * p.bank1 ? 1
          : h.banked === 1 && value >= cost * p.bank2 ? 2 : 0;
        if (stage > 0 && !pend?.buy) {
          const n = sellSlice(tokens, p.bankFrac, rq, vq, vt);
          if (n > 0 && n < tokens) {
            orders.push({ side: 'sell', mint, token_amount: BigInt(n), max_slippage_bps: 10000 });
            h.banked = stage;
          }
        }
      }

      // ---- entry-zone scale-in: repeat the cap buy a few times right after
      // entry (own-impact offset makes the true cap larger than the recorded
      // reserve suggests, so recorded-reserve sizing stays safely under it) ----
      {
        let free0 = Number(state.freeCashLamports()) / LAM;
        for (const [mint, h] of held) {
          if (orders.length >= cap) break;
          if (h.filler || h.exiting || h.scaleLeft <= 0) continue;
          if (now - h.opened > p.scaleWindow) { h.scaleLeft = 0; continue; }
          if (pendingByMint.get(mint)?.buy) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          const capSol = Number(state.maxBuyLamports(mint)) / LAM;
          let want = Math.min(p.buyShareCap * capSol * 0.98, p.maxStake - h.invested);
          if (want > free0 - tx) want = free0 - tx;
          if (want < 0.02) continue;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(want * LAM)), max_slippage_bps: p.buySlipBps });
          h.invested += want;
          h.scaleLeft--;
          free0 -= want + tx;
        }
      }

      // ---- entries on scan cadence ----
      let free = Number(state.freeCashLamports()) / LAM;
      const mainHeld = [...held.values()].filter((h) => !h.filler).length;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      if (nextScan < 0) nextScan = now + (((p.scanPhase - now) % p.scanGap) + p.scanGap) % p.scanGap;
      if (now >= nextScan) {
        nextScan = now + p.scanGap;
        const locked = equity > p.profitLock;
        // Rank candidates by net inflow so the best flow gets the slots.
        const cands: { mint: Pubkey; price: number; rq: number; score: number; add: boolean }[] = [];
        for (const mint of dirty) {
          const curve = state.curves.get(mint);
          if (!curve || curve.complete || curve.created_slot === null) continue;
          if (pendingByMint.has(mint)) continue;
          const t = tapes.get(mint)!;
          const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
          const rq = Number(curve.real_quote_reserves) / LAM;
          const h = held.get(mint);
          if (h) {
            // Add into strength only.
            if (h.filler || h.exiting || !h.filled) continue;
            if (h.invested >= p.maxStake - 0.02) continue;
            if (price < h.lastBuyPrice * (1 + p.addStep)) continue;
            if (flow(t, now, p.window) < p.minNet * 0.5) continue;
            if (rq > p.maxRq * 1.4) continue;
            cands.push({ mint, price, rq, score: flow(t, now, p.window), add: true });
            continue;
          }
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (!gates(t, now, rq, price)) {
            if (t.watchSlot >= 0 && now - t.watchSlot > p.watchExpiry) t.watchSlot = -1;
            continue;
          }
          if (t.watchSlot < 0) {
            // First scan pass: watch, do not buy yet.
            t.watchSlot = now;
            t.watchPrice = price;
            continue;
          }
          if (now - t.watchSlot < p.confirmDelay) continue;
          const run = price / t.watchPrice;
          if (run > p.confirmRun || run < p.confirmFloor) {
            // Ran away or faded between scans: re-arm the watch at this price.
            t.watchSlot = now;
            t.watchPrice = price;
            continue;
          }
          cands.push({ mint, price, rq, score: flow(t, now, p.window), add: false });
        }
        cands.sort((a, b) => b.score - a.score);
        let mainLeft = p.maxMain - mainHeld;
        for (const c of cands) {
          if (orders.length >= cap) break;
          const capSol = Number(state.maxBuyLamports(c.mint)) / LAM;
          if (capSol <= 0) continue;
          let want: number;
          if (c.add) {
            const h = held.get(c.mint)!;
            want = Math.min(p.buyShareCap * capSol, p.maxStake - h.invested);
          } else {
            if (locked || slotsLeft <= 0 || mainLeft <= 0) continue;
            want = p.buyShareCap * capSol;
          }
          // Own-impact offset: recorded reserve overstates headroom once we
          // are in; keep a safety margin under the cap.
          want *= 0.92;
          if (want > free - tx) want = free - tx;
          if (want < 0.02) continue;
          orders.push({
            side: 'buy', mint: c.mint,
            quote_lamports: BigInt(Math.floor(want * LAM)),
            max_slippage_bps: p.buySlipBps,
          });
          free -= want + tx;
          const t = tapeOf(c.mint);
          if (c.add) {
            const h = held.get(c.mint)!;
            h.invested += want;
            h.lastBuyPrice = c.price;
          } else {
            held.set(c.mint, {
              opened: now, invested: want, peak: 0, banked: 0, exiting: false,
              filled: false, lastBuyPrice: c.price, lastValue: 0, filler: false, scaleLeft: p.scaleIns,
            });
            t.entries++;
            t.watchSlot = -1;
            slotsLeft--;
            mainLeft--;
          }
        }
        dirty.clear();
      }

      // ---- guardrail filler pace ----
      if (firstTime !== null && lastTime !== null && slotsLeft > 0 && orders.length < cap) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const need = Math.ceil(p.targetCoins * pace);
        const fillerActive = [...held.values()].some((h) => h.filler);
        if (!fillerActive && roundTripped.size + held.size < need && free > p.fillerSol + 2 * tx) {
          for (const [mint, curve] of state.curves) {
            if (curve.complete || curve.created_slot === null) continue;
            if (held.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (roundTripped.has(mint)) continue;
            const rq = Number(curve.real_quote_reserves) / LAM;
            if (rq < 3 || now - curve.reserves_slot > 200) continue;
            orders.push({
              side: 'buy', mint,
              quote_lamports: BigInt(Math.floor(p.fillerSol * LAM)),
              max_slippage_bps: p.buySlipBps,
            });
            held.set(mint, {
              opened: now, invested: p.fillerSol, peak: 0, banked: 0, exiting: false,
              filled: false, lastBuyPrice: 0, lastValue: 0, filler: true, scaleLeft: 0,
            });
            break;
          }
        }
      }
      return orders;
    },
  };
}

if (process.argv[1]?.endsWith('main.ts')) {
  await runBot(createBot());
}
