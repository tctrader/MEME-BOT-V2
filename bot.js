// ═══════════════════════════════════════════════
//  AUTOPILOT SCALPER BOT v2.0 — bot.js
//  UPGRADED ALGO: Momentum confirmation,
//  adaptive trailing stop, stricter entry,
//  dynamic exit ladder, cooldown system
// ═══════════════════════════════════════════════

import fetch from "node-fetch";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ─── CONFIG ───────────────────────────────────
const CONFIG = {
  TELEGRAM_BOT_TOKEN:  process.env.TELEGRAM_BOT_TOKEN  || "",
  TELEGRAM_CHAT_IDS:   (process.env.TELEGRAM_CHAT_IDS  || process.env.TELEGRAM_CHAT_ID || "").split(",").map(s => s.trim()).filter(Boolean),
  PAPER_MODE:          process.env.PAPER_MODE !== "false",
  POSITION_SIZE_USD:   parseFloat(process.env.POSITION_SIZE_USD  || "100"),
  STARTING_BALANCE:    parseFloat(process.env.STARTING_BALANCE   || "1000"),
  SCAN_INTERVAL_MS:    parseInt(process.env.SCAN_INTERVAL_MS     || "120000"),
  MAX_POSITIONS:       parseInt(process.env.MAX_POSITIONS        || "3"),   // reduced: quality > quantity
  STATE_FILE:          path.join(__dirname, "state.json"),

  // ── v2 ENTRY THRESHOLDS ──────────────────────
  MIN_SCORE:           75,    // was 55 — much stricter now
  MIN_LIQUIDITY:       50000, // was 30K
  MIN_VOL_LIQ_RATIO:   5,     // was 3× — needs stronger vol spike
  MAX_CH24:            300,   // was 400 — avoid more topped-out coins
  MIN_CH24:            30,    // was 20
  MIN_CH1:             5,     // NEW: must be pumping RIGHT NOW (1h > +5%)
  MIN_CH5M:            2,     // NEW: 5min must be positive
  MAX_AGE_H:           36,    // was 48h — fresher tokens only
  MIN_MCAP:            150000,// was 100K
  MAX_MCAP:            4000000,// was 5M
  MOMENTUM_CONFIRM_SCANS: 2,  // NEW: coin must score BUY on 2 consecutive scans

  // ── v2 EXIT RULES ────────────────────────────
  STOP_LOSS_PCT:       20,    // was 25 — tighter hard stop
  TRAIL_INITIAL_PCT:   35,    // wide at first — let it breathe
  TRAIL_2X_PCT:        25,    // tighten at 2×
  TRAIL_3X_PCT:        18,    // tighten more at 3×
  TRAIL_5X_PCT:        12,    // very tight at 5×+
  MAX_HOLD_MS:         20 * 60 * 1000,  // 20 min (was 30)
  FLAT_HOLD_MS:        8 * 60 * 1000,   // NEW: exit if flat for 8 min
  FLAT_THRESHOLD_PCT:  8,     // "flat" = within ±8% for 8 min

  // ── COOLDOWN SYSTEM ──────────────────────────
  COOLDOWN_AFTER_LOSS_MS: 10 * 60 * 1000, // NEW: 10 min cooldown per symbol after loss
};

// ─── STATE ────────────────────────────────────
let STATE = {
  balance:        CONFIG.STARTING_BALANCE,
  positions:      [],
  tradeLog:       [],
  scanCount:      0,
  totalPnl:       0,
  wins:           0,
  losses:         0,
  rugsBlocked:    0,
  startedAt:      Date.now(),
  // v2 additions
  momentumWatch:  {},   // symbol → { count, firstSeen, lastScore }
  cooldowns:      {},   // symbol → timestamp when cooldown expires
  peakBalance:    CONFIG.STARTING_BALANCE,
};

function loadState() {
  try {
    if (fs.existsSync(CONFIG.STATE_FILE)) {
      const raw = fs.readFileSync(CONFIG.STATE_FILE, "utf8");
      const saved = JSON.parse(raw);
      STATE = { ...STATE, ...saved };
      // Re-hydrate v2 fields if upgrading from v1
      if (!STATE.momentumWatch) STATE.momentumWatch = {};
      if (!STATE.cooldowns)     STATE.cooldowns     = {};
      if (!STATE.peakBalance)   STATE.peakBalance   = STATE.balance;
      log("✅ State loaded");
    }
  } catch (e) { log("⚠️  State load failed: " + e.message); }
}

function saveState() {
  try { fs.writeFileSync(CONFIG.STATE_FILE, JSON.stringify(STATE, null, 2)); }
  catch (e) { log("⚠️  State save failed: " + e.message); }
}

// ─── LOGGING ──────────────────────────────────
function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

// ─── TELEGRAM (multi-recipient) ───────────────
async function tg(message) {
  if (!CONFIG.TELEGRAM_BOT_TOKEN || CONFIG.TELEGRAM_CHAT_IDS.length === 0) {
    log("📵 TG not configured: " + message.slice(0, 60));
    return;
  }
  for (const chatId of CONFIG.TELEGRAM_CHAT_IDS) {
    try {
      await fetch(`https://api.telegram.org/bot${CONFIG.TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text: message, parse_mode: "HTML" }),
      });
    } catch (e) { log("⚠️  TG send failed to " + chatId + ": " + e.message); }
  }
}

// ═══════════════════════════════════════════════
//  v2 RULE ENGINE — STRICTER & SMARTER
// ═══════════════════════════════════════════════
function scoreEntry(c) {
  const liq   = c.liquidity?.usd    || 0;
  const vol   = c.volume?.h24        || 0;
  const vol5m = c.volume?.m5         || 0;
  const ch24  = c.priceChange?.h24   || 0;
  const ch6h  = c.priceChange?.h6    || 0;
  const ch1h  = c.priceChange?.h1    || 0;
  const ch5m  = c.priceChange?.m5    || 0;
  const mc    = c.marketCap          || 0;
  const ageMs = c.pairCreatedAt ? Date.now() - c.pairCreatedAt : Infinity;
  const txns  = c.txns?.h1?.buys     || 0;
  const sells = c.txns?.h1?.sells    || 0;
  const buyPressure = txns + sells > 0 ? txns / (txns + sells) : 0.5;

  const rules = [
    // FATAL rules — any failure = hard block
    {
      id: "liq", name: "Liquidity ≥ $50K", fatal: true, weight: 20,
      pass: liq >= CONFIG.MIN_LIQUIDITY,
      detail: `$${(liq/1000).toFixed(0)}K liq`
    },
    {
      id: "mcap", name: `MCap $${CONFIG.MIN_MCAP/1000}K–$${CONFIG.MAX_MCAP/1000000}M`, fatal: true, weight: 15,
      pass: mc >= CONFIG.MIN_MCAP && mc <= CONFIG.MAX_MCAP,
      detail: `$${(mc/1000).toFixed(0)}K mcap`
    },
    // Momentum rules — the core of v2
    {
      id: "vol_spike", name: `Vol ≥ ${CONFIG.MIN_VOL_LIQ_RATIO}× Liquidity`, fatal: false, weight: 20,
      pass: liq > 0 && vol / liq >= CONFIG.MIN_VOL_LIQ_RATIO,
      detail: `${liq > 0 ? (vol/liq).toFixed(1) : 0}× ratio`
    },
    {
      id: "ch24", name: `24h gain ${CONFIG.MIN_CH24}–${CONFIG.MAX_CH24}%`, fatal: false, weight: 10,
      pass: ch24 >= CONFIG.MIN_CH24 && ch24 <= CONFIG.MAX_CH24,
      detail: `${ch24.toFixed(1)}% 24h`
    },
    {
      id: "ch1h", name: "1h pumping > +5%", fatal: false, weight: 15,
      pass: ch1h >= CONFIG.MIN_CH1,
      detail: `${ch1h.toFixed(1)}% 1h`
    },
    {
      id: "ch5m", name: "5m momentum > +2%", fatal: false, weight: 10,
      pass: ch5m >= CONFIG.MIN_CH5M,
      detail: `${ch5m.toFixed(1)}% 5m`
    },
    {
      id: "age", name: `Fresh token < ${CONFIG.MAX_AGE_H}h`, fatal: false, weight: 10,
      pass: ageMs < CONFIG.MAX_AGE_H * 3600000,
      detail: `${(ageMs/3600000).toFixed(1)}h old`
    },
    {
      id: "buypressure", name: "Buy pressure > 55%", fatal: false, weight: 10,
      pass: buyPressure > 0.55,
      detail: `${(buyPressure*100).toFixed(0)}% buys`
    },
    {
      id: "vol5m", name: "5m vol spike active", fatal: false, weight: 10,
      pass: vol5m > 0 && liq > 0 && vol5m / liq > 0.05,
      detail: `$${(vol5m/1000).toFixed(1)}K 5m vol`
    },
  ];

  // Rug checks — any FATAL = block entry
  const rugs = [
    { id: "r1", name: "Thin liq < $15K",       severity: "FATAL",  flagged: liq < 15000 },
    { id: "r2", name: "Wash trading vol >80×",  severity: "FATAL",  flagged: liq > 0 && vol/liq > 80 },
    { id: "r3", name: "Ghost MCap < $50K",      severity: "FATAL",  flagged: mc < 50000 },
    { id: "r4", name: "Active dump -15% 1h",    severity: "HIGH",   flagged: ch1h < -15 },
    { id: "r5", name: "Parabolic >300% 24h",    severity: "HIGH",   flagged: ch24 > 300 && ch1h < 5 }, // pumped but cooling
    { id: "r6", name: "Old token sudden pump",  severity: "MEDIUM", flagged: ageMs > 5*86400000 && ch24 > 100 },
    { id: "r7", name: "Sell pressure > 70%",    severity: "HIGH",   flagged: buyPressure < 0.30 },
    { id: "r8", name: "5m dumping < -5%",       severity: "HIGH",   flagged: ch5m < -5 },
  ];

  const fatalRug  = rugs.some(r => r.flagged && r.severity === "FATAL");
  const highRugs  = rugs.filter(r => r.flagged && (r.severity === "FATAL" || r.severity === "HIGH")).length;
  const fatalRule = rules.some(r => r.fatal && !r.pass);
  const blocked   = fatalRug || fatalRule || highRugs >= 2; // 2+ HIGH flags also blocks

  const score     = rules.reduce((s, r) => s + (r.pass ? r.weight : 0), 0);
  const maxScore  = rules.reduce((s, r) => s + r.weight, 0);
  const pct       = Math.round((score / maxScore) * 100);
  const rugCount  = rugs.filter(r => r.flagged).length;

  const signal = blocked ? "BLOCK"
    : pct >= 80 ? "STRONG BUY"
    : pct >= CONFIG.MIN_SCORE ? "BUY"
    : pct >= 45 ? "WATCH"
    : "SKIP";

  return { score: pct, signal, blocked, rules, rugs, rugCount, highRugs,
           momentum: { ch5m, ch1h, ch6h, ch24, buyPressure, vol5m } };
}

// ═══════════════════════════════════════════════
//  v2 ADAPTIVE TRAILING STOP
// ═══════════════════════════════════════════════
function getTrailPct(mult) {
  if (mult >= 5)  return CONFIG.TRAIL_5X_PCT;
  if (mult >= 3)  return CONFIG.TRAIL_3X_PCT;
  if (mult >= 2)  return CONFIG.TRAIL_2X_PCT;
  return CONFIG.TRAIL_INITIAL_PCT;
}

// ═══════════════════════════════════════════════
//  MOMENTUM WATCH (confirmation system)
// ═══════════════════════════════════════════════
function updateMomentumWatch(coin, analysis) {
  const sym = coin.baseToken?.symbol;
  if (!sym) return false;

  const now = Date.now();

  // Clean stale entries (> 10 min)
  for (const s of Object.keys(STATE.momentumWatch)) {
    if (now - STATE.momentumWatch[s].lastSeen > 10 * 60000) {
      delete STATE.momentumWatch[s];
    }
  }

  if (analysis.signal === "STRONG BUY" || analysis.signal === "BUY") {
    if (!STATE.momentumWatch[sym]) {
      STATE.momentumWatch[sym] = { count: 1, firstSeen: now, lastSeen: now, lastScore: analysis.score };
    } else {
      STATE.momentumWatch[sym].count++;
      STATE.momentumWatch[sym].lastSeen = now;
      STATE.momentumWatch[sym].lastScore = analysis.score;
    }
    return STATE.momentumWatch[sym].count >= CONFIG.MOMENTUM_CONFIRM_SCANS;
  } else {
    // Signal lost — reset
    delete STATE.momentumWatch[sym];
    return false;
  }
}

function inCooldown(sym) {
  const expiry = STATE.cooldowns[sym];
  if (!expiry) return false;
  if (Date.now() > expiry) {
    delete STATE.cooldowns[sym];
    return false;
  }
  return true;
}

function setCooldown(sym) {
  STATE.cooldowns[sym] = Date.now() + CONFIG.COOLDOWN_AFTER_LOSS_MS;
}

// ═══════════════════════════════════════════════
//  DATA FETCH
// ═══════════════════════════════════════════════
async function fetchSolanaCoins() {
  try {
    const profileRes = await fetch(
      "https://api.dexscreener.com/token-profiles/latest/v1",
      { headers: { accept: "application/json" } }
    );
    const profiles = await profileRes.json();
    if (!Array.isArray(profiles)) throw new Error("Bad profiles");

    const addrs = profiles
      .filter(p => p.chainId === "solana")
      .slice(0, 40)
      .map(p => p.tokenAddress);

    if (!addrs.length) throw new Error("No tokens");

    const pairRes = await fetch(
      `https://api.dexscreener.com/tokens/v1/solana/${addrs.slice(0, 30).join(",")}`,
      { headers: { accept: "application/json" } }
    );
    const pairs = await pairRes.json();
    if (!Array.isArray(pairs)) throw new Error("Bad pairs");

    // Deduplicate by address, keep best liquidity
    const seen = {};
    for (const p of pairs) {
      const a = p.baseToken?.address;
      if (!a) continue;
      if (!seen[a] || (p.liquidity?.usd || 0) > (seen[a].liquidity?.usd || 0)) seen[a] = p;
    }
    return Object.values(seen);
  } catch (e) {
    log("⚠️  Fetch error: " + e.message);
    return [];
  }
}

// ═══════════════════════════════════════════════
//  EXIT MANAGER — v2
// ═══════════════════════════════════════════════
async function checkExits(coins) {
  const now = Date.now();
  const toRemove = [];

  for (let i = 0; i < STATE.positions.length; i++) {
    const pos = STATE.positions[i];
    const coin = coins.find(c =>
      c.baseToken?.address === pos.address ||
      c.baseToken?.symbol  === pos.symbol
    );

    // Coin vanished from feed = likely rug — exit immediately
    const currentPrice = coin
      ? parseFloat(coin.priceUsd)
      : pos.entryPrice * 0.4; // assume -60% if disappeared

    const pct      = ((currentPrice - pos.entryPrice) / pos.entryPrice) * 100;
    const mult     = currentPrice / pos.entryPrice;
    const heldMs   = now - pos.entryTime;
    const peak     = Math.max(pos.peakPrice || pos.entryPrice, currentPrice);
    const trailPct = getTrailPct(mult);
    const trail    = peak * (1 - trailPct / 100);
    const ch5m     = coin?.priceChange?.m5 || 0;

    STATE.positions[i].peakPrice   = peak;
    STATE.positions[i].currentPct  = parseFloat(pct.toFixed(2));
    STATE.positions[i].currentMult = parseFloat(mult.toFixed(3));

    // Track flat duration
    if (!pos.flatSince) {
      STATE.positions[i].flatSince     = now;
      STATE.positions[i].flatBasePrice = currentPrice;
    } else {
      const flatPct = Math.abs((currentPrice - pos.flatBasePrice) / pos.flatBasePrice * 100);
      if (flatPct > CONFIG.FLAT_THRESHOLD_PCT) {
        // Price moved — reset flat timer
        STATE.positions[i].flatSince     = now;
        STATE.positions[i].flatBasePrice = currentPrice;
      }
    }
    const flatDuration = now - (STATE.positions[i].flatSince || now);

    let exitReason   = null;
    let exitFraction = 1;
    let isLoss       = false;

    // ── EXIT CONDITIONS (priority order) ────────
    if (!coin) {
      exitReason = "🚨 Token vanished from feed (likely rug)";
      exitFraction = 1; isLoss = true;

    } else if (pct <= -CONFIG.STOP_LOSS_PCT) {
      exitReason = `🛑 Hard stop-loss at ${pct.toFixed(1)}%`;
      exitFraction = 1; isLoss = true;

    } else if (ch5m < -8 && mult < 1.5) {
      // NEW: early exit if dumping fast before we're even up
      exitReason = `⚡ Early dump detected (5m: ${ch5m.toFixed(1)}%) before breakeven`;
      exitFraction = 1; isLoss = true;

    } else if (flatDuration >= CONFIG.FLAT_HOLD_MS && Math.abs(pct) < CONFIG.FLAT_THRESHOLD_PCT) {
      exitReason = `⏸ Flat for ${Math.round(flatDuration/60000)}min — no momentum, exiting`;
      exitFraction = 1; isLoss = pct < 0;

    } else if (heldMs > CONFIG.MAX_HOLD_MS) {
      exitReason = `⏱ Max hold ${Math.round(heldMs/60000)}min reached`;
      exitFraction = 1; isLoss = pct < 0;

    } else if (currentPrice <= trail && mult > 1.3) {
      // Adaptive trail stop
      exitReason = `📉 Adaptive trail stop (${trailPct}% from ${(peak/pos.entryPrice).toFixed(2)}× peak)`;
      exitFraction = 1; isLoss = false;

    // ── PARTIAL EXITS (ladder) ───────────────────
    } else if (mult >= 10 && !pos.sold10x) {
      exitReason = `🏆 10× HIT — full exit`;
      exitFraction = 1;
      STATE.positions[i].sold10x = true;

    } else if (mult >= 5 && !pos.sold5x) {
      exitReason = `🎯 5× hit — selling 50%, trailing rest`;
      exitFraction = 0.5;
      STATE.positions[i].sold5x = true;

    } else if (mult >= 3 && !pos.sold3x) {
      // v2: sell 33% at 3× (was 25%)
      exitReason = `✅ 3× hit — selling 33%, trailing rest`;
      exitFraction = 0.33;
      STATE.positions[i].sold3x = true;
    }

    if (exitReason) {
      const sizeOut  = pos.size * exitFraction;
      const exitVal  = sizeOut * mult;
      const pnl      = exitVal - sizeOut;

      STATE.balance   += exitVal;
      STATE.totalPnl  += pnl;
      STATE.peakBalance = Math.max(STATE.peakBalance, STATE.balance);

      if (exitFraction === 1) {
        if (pnl >= 0) STATE.wins++; else STATE.losses++;
        if (isLoss) setCooldown(pos.symbol);
        if (exitFraction === 1) toRemove.push(i);
      }

      const logEntry = {
        type: "EXIT", symbol: pos.symbol,
        entryPrice: pos.entryPrice, exitPrice: currentPrice,
        size: sizeOut, pnl: parseFloat(pnl.toFixed(2)),
        pnlPct: parseFloat(pct.toFixed(1)),
        mult: parseFloat(mult.toFixed(2)),
        reason: exitReason,
        holdMin: Math.round(heldMs / 60000),
        time: now, entryScore: pos.entryScore,
        trailPctUsed: trailPct,
      };
      STATE.tradeLog.unshift(logEntry);
      if (STATE.tradeLog.length > 200) STATE.tradeLog.length = 200;

      const emoji = pnl >= 0 ? "🟢" : "🔴";
      const wr    = STATE.wins + STATE.losses > 0
        ? Math.round(STATE.wins / (STATE.wins + STATE.losses) * 100) : 0;

      await tg(
`${emoji} <b>EXIT — ${pos.symbol}</b>  ${CONFIG.PAPER_MODE ? "📝 SIM" : "💰 LIVE"}

💵 P&amp;L: ${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)} (${pct.toFixed(1)}%)
📈 Peak: ${(peak/pos.entryPrice).toFixed(2)}× | Exit: ${mult.toFixed(2)}×
⏱ Held: ${Math.round(heldMs/60000)}min
🎯 Trail stop used: ${trailPct}%
📌 Reason: ${exitReason}

💰 Balance: $${STATE.balance.toFixed(2)}
📊 Win rate: ${wr}% (${STATE.wins}W / ${STATE.losses}L)
📈 Total P&amp;L: ${STATE.totalPnl >= 0 ? "+" : ""}$${STATE.totalPnl.toFixed(2)}`
      );

      log(`EXIT ${pos.symbol} | ${pct.toFixed(1)}% | ${mult.toFixed(2)}× | held ${Math.round(heldMs/60000)}m | ${exitReason}`);
    }
  }

  for (const i of toRemove.reverse()) STATE.positions.splice(i, 1);
}

// ═══════════════════════════════════════════════
//  ENTRY MANAGER — v2
// ═══════════════════════════════════════════════
async function checkEntries(coins) {
  if (STATE.positions.length >= CONFIG.MAX_POSITIONS) return;
  if (STATE.balance < CONFIG.POSITION_SIZE_USD) return;

  // Sort by score descending — take best opportunity first
  const scored = coins
    .map(c => ({ coin: c, analysis: scoreEntry(c) }))
    .filter(({ analysis }) => !analysis.blocked && (analysis.signal === "STRONG BUY" || analysis.signal === "BUY"))
    .sort((a, b) => b.analysis.score - a.analysis.score);

  for (const { coin, analysis } of scored) {
    if (STATE.positions.length >= CONFIG.MAX_POSITIONS) break;
    if (STATE.balance < CONFIG.POSITION_SIZE_USD) break;

    const sym  = coin.baseToken?.symbol;
    const addr = coin.baseToken?.address;
    if (!sym || !addr) continue;

    // Skip if already in position
    if (STATE.positions.some(p => p.address === addr || p.symbol === sym)) continue;

    // Skip if in cooldown (lost on this symbol recently)
    if (inCooldown(sym)) {
      log(`⏳ Cooldown active for ${sym}, skipping`);
      continue;
    }

    // MOMENTUM CONFIRMATION — must appear on 2 consecutive scans
    const confirmed = updateMomentumWatch(coin, analysis);
    if (!confirmed) {
      log(`👁 Watching ${sym} (score ${analysis.score}) — needs ${CONFIG.MOMENTUM_CONFIRM_SCANS} confirmations`);
      continue;
    }

    // All checks passed — ENTER
    const price = parseFloat(coin.priceUsd);
    if (!price || isNaN(price)) continue;

    STATE.balance -= CONFIG.POSITION_SIZE_USD;
    delete STATE.momentumWatch[sym]; // clear watch after entry

    const pos = {
      symbol:     sym,
      name:       coin.baseToken?.name || sym,
      address:    addr,
      entryPrice: price,
      peakPrice:  price,
      currentPct: 0,
      currentMult:1,
      size:       CONFIG.POSITION_SIZE_USD,
      entryTime:  Date.now(),
      entryScore: analysis.score,
      sold3x: false, sold5x: false, sold10x: false,
      flatSince:     Date.now(),
      flatBasePrice: price,
    };
    STATE.positions.push(pos);

    const logEntry = {
      type: "ENTRY", symbol: sym,
      entryPrice: price,
      size: CONFIG.POSITION_SIZE_USD,
      pnl: null, reason: `${analysis.signal} | Score ${analysis.score}/100 | Confirmed ${CONFIG.MOMENTUM_CONFIRM_SCANS} scans`,
      time: Date.now(), entryScore: analysis.score,
      momentum: analysis.momentum,
    };
    STATE.tradeLog.unshift(logEntry);

    const m = analysis.momentum;
    await tg(
`⚡ <b>ENTRY — ${sym}</b>  ${CONFIG.PAPER_MODE ? "📝 SIM" : "💰 LIVE"}

🎯 Signal: ${analysis.signal} (${analysis.score}/100)
💲 Entry: $${price.toExponential(3)}
💵 Size: $${CONFIG.POSITION_SIZE_USD}

📊 Momentum:
  • 5m: ${m.ch5m >= 0 ? "+" : ""}${m.ch5m?.toFixed(1)}%
  • 1h: ${m.ch1h >= 0 ? "+" : ""}${m.ch1h?.toFixed(1)}%
  • 24h: ${m.ch24 >= 0 ? "+" : ""}${m.ch24?.toFixed(1)}%
  • Buy pressure: ${(m.buyPressure*100).toFixed(0)}%

🛡 Rug flags: ${analysis.rugCount}/8
🎯 Trail stop: ${CONFIG.TRAIL_INITIAL_PCT}% (adaptive)
💰 Balance: $${STATE.balance.toFixed(2)}`
    );

    if (!CONFIG.PAPER_MODE) {
      await executeJupiterSwap(addr, CONFIG.POSITION_SIZE_USD, "BUY");
    }

    log(`ENTRY ${sym} | score=${analysis.score} | 5m=${m.ch5m?.toFixed(1)}% | 1h=${m.ch1h?.toFixed(1)}% | price=${price}`);
  }
}

// ─── JUPITER SWAP PLACEHOLDER ─────────────────
async function executeJupiterSwap(tokenAddress, amountUSD, action = "BUY") {
  log(`🔴 LIVE SWAP: ${action} ${tokenAddress} $${amountUSD} — integrate Jupiter SDK`);
  return { success: false };
}

// ═══════════════════════════════════════════════
//  MAIN SCAN LOOP
// ═══════════════════════════════════════════════
async function scan() {
  STATE.scanCount++;
  log(`\n🔍 SCAN #${STATE.scanCount} | Positions: ${STATE.positions.length}/${CONFIG.MAX_POSITIONS} | Balance: $${STATE.balance.toFixed(2)}`);

  const coins = await fetchSolanaCoins();
  log(`   Fetched ${coins.length} pairs`);

  if (coins.length > 0) {
    await checkExits(coins);
    await checkEntries(coins);
  }

  // Log open positions
  for (const p of STATE.positions) {
    log(`   📂 ${p.symbol} | ${p.currentPct >= 0 ? "+" : ""}${p.currentPct?.toFixed(1)}% | ${p.currentMult?.toFixed(2)}× | ${Math.round((Date.now()-p.entryTime)/60000)}min`);
  }

  // Every 10 scans — send summary
  if (STATE.scanCount % 10 === 0) {
    const wr = STATE.wins + STATE.losses > 0
      ? Math.round(STATE.wins / (STATE.wins + STATE.losses) * 100) : 0;
    const watching = Object.keys(STATE.momentumWatch).length;
    await tg(
`📊 <b>SCAN #${STATE.scanCount} SUMMARY</b>

💰 Balance: $${STATE.balance.toFixed(2)}
📈 Total P&amp;L: ${STATE.totalPnl >= 0 ? "+" : ""}$${STATE.totalPnl.toFixed(2)}
🏆 Win rate: ${wr}% (${STATE.wins}W / ${STATE.losses}L)
📂 Open: ${STATE.positions.length} | 👁 Watching: ${watching}
🛡 Rugs blocked: ${STATE.rugsBlocked}
⏰ Running: ${Math.round((Date.now()-STATE.startedAt)/3600000)}h`
    );
  }

  saveState();
}

// ─── BOOT ─────────────────────────────────────
async function main() {
  console.log(`
╔══════════════════════════════════════════╗
║    AUTOPILOT SCALPER BOT v2.0            ║
║    Upgraded Algo — Momentum Confirmed    ║
╚══════════════════════════════════════════╝
Mode:            ${CONFIG.PAPER_MODE ? "📝 PAPER" : "💰 LIVE"}
Min score:       ${CONFIG.MIN_SCORE}/100 (was 55)
Momentum scans:  ${CONFIG.MOMENTUM_CONFIRM_SCANS} confirmations required
Trail stop:      Adaptive ${CONFIG.TRAIL_INITIAL_PCT}%→${CONFIG.TRAIL_2X_PCT}%→${CONFIG.TRAIL_3X_PCT}%→${CONFIG.TRAIL_5X_PCT}%
Hard stop:       ${CONFIG.STOP_LOSS_PCT}% (was 25%)
Flat exit:       ${CONFIG.FLAT_HOLD_MS/60000}min flat = exit
Max hold:        ${CONFIG.MAX_HOLD_MS/60000}min
Cooldown:        ${CONFIG.COOLDOWN_AFTER_LOSS_MS/60000}min after loss
  `);

  loadState();

  await tg(
`🚀 <b>AUTOPILOT v2.0 STARTED</b>
Mode: ${CONFIG.PAPER_MODE ? "📝 Paper" : "💰 LIVE"}

What's new in v2:
• Min score raised to ${CONFIG.MIN_SCORE}/100
• Momentum confirmation (${CONFIG.MOMENTUM_CONFIRM_SCANS} scans)
• Adaptive trailing stop
• Early dump detector
• Flat position detector
• 10-min cooldown after losses
• Buy pressure filter

Balance: $${STATE.balance.toFixed(2)}`
  );

  await scan();
  setInterval(scan, CONFIG.SCAN_INTERVAL_MS);
}

main().catch(e => {
  log("💥 Fatal: " + e.message);
  process.exit(1);
});
