import { useState, useEffect, useRef } from "react";
import { db } from "./firebase";
import { ref, set, get, remove, onValue, off } from "firebase/database";
import { AdMob, RewardAdPluginEvents } from "@capacitor-community/admob";
import { StatusBar, Style } from "@capacitor/status-bar";
import { Capacitor } from "@capacitor/core";
import { App as CapacitorApp } from "@capacitor/app";
import { useChat, useVoice, ChatInline, VoiceMicButton, VoiceIndicator } from "./Chat";
import { Haptics, ImpactStyle } from "@capacitor/haptics";

// RevenueCat stub — replace with real @capgo/capacitor-purchases once RC key is set up
const CapacitorPurchases = { setup: async () => {}, getCustomerInfo: async () => { throw new Error("RC not configured"); }, getOfferings: async () => { throw new Error("RC not configured"); }, purchasePackage: async () => { throw new Error("RC not configured"); }, restorePurchases: async () => { throw new Error("RC not configured"); } };

const IS_NATIVE = Capacitor.isNativePlatform();

// ─── Sound Effects (Web Audio API — no deps) ─────────────────────────────────
const SFX = (() => {
  let ctx = null;
  const getCtx = () => { if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)(); return ctx; };
  const play = (notes) => {
    try {
      const c = getCtx();
      notes.forEach(([freq, start, dur, type = 'sine', gain = 0.22]) => {
        const o = c.createOscillator(), g = c.createGain();
        o.connect(g); g.connect(c.destination);
        o.frequency.value = freq; o.type = type;
        g.gain.setValueAtTime(gain, c.currentTime + start);
        g.gain.exponentialRampToValueAtTime(0.001, c.currentTime + start + dur);
        o.start(c.currentTime + start); o.stop(c.currentTime + start + dur + 0.01);
      });
    } catch {}
  };
  return {
    drop:      () => play([[320,0,0.08],[190,0.05,0.1]]),
    clash:     () => play([[600,0,0.05],[900,0.04,0.05],[1200,0.08,0.09]]),
    seven:     () => play([[80,0,0.35,'sawtooth',0.15],[130,0,0.35,'sawtooth',0.08]]),
    show:      () => play([[523,0,0.1],[659,0.11,0.1],[784,0.22,0.2]]),
    yourTurn:  () => play([[880,0,0.09],[1100,0.1,0.14]]),
    eliminate: () => play([[300,0,0.1,'square',0.18],[180,0.12,0.2,'square',0.12],[90,0.35,0.5,'square',0.08]]),
    draw:      () => play([[380,0,0.07],[300,0.06,0.09]]),
    reaction:  () => play([[660,0,0.07],[880,0.06,0.07]]),
  };
})();

async function haptic(style = 'Medium') {
  if (!IS_NATIVE) return;
  try { await Haptics.impact({ style: ImpactStyle[style] }); } catch {}
}

// ─── AdMob helpers ────────────────────────────────────────────────────────────
const AD_INTERSTITIAL = "ca-app-pub-6668442587084779/4821802598";
const AD_REWARDED     = "ca-app-pub-6668442587084779/6042020548";

// ─── RevenueCat (subscriptions) ───────────────────────────────────────────────
// Get this from app.revenuecat.com → your project → API keys → Public app-specific key
const REVENUECAT_API_KEY = "goog_REPLACE_WITH_YOUR_REVENUECAT_KEY";
const ENTITLEMENT_ID     = "ad_free"; // must match entitlement name in RevenueCat dashboard

async function initAdMob() {
  try {
    await AdMob.initialize({ testingDevices: [], initializeForTesting: false });
  } catch {}
}
async function initStatusBar() {
  try {
    await StatusBar.show();
    await StatusBar.setStyle({ style: Style.Dark });
  } catch {}
}
async function initPurchases() {
  try {
    await CapacitorPurchases.setup({ apiKey: REVENUECAT_API_KEY });
  } catch {}
}
async function checkSubscription() {
  try {
    const { customerInfo } = await CapacitorPurchases.getCustomerInfo();
    return customerInfo.entitlements.active[ENTITLEMENT_ID] !== undefined;
  } catch {
    return false;
  }
}
async function purchaseAdFree(onSuccess, onCancel, onError) {
  try {
    const { offerings } = await CapacitorPurchases.getOfferings();
    if (!offerings.current || offerings.current.availablePackages.length === 0) {
      onError("No subscription available right now. Try again later.");
      return;
    }
    const pkg = offerings.current.availablePackages[0];
    const { customerInfo } = await CapacitorPurchases.purchasePackage({ aPackage: pkg });
    const isPremium = customerInfo.entitlements.active[ENTITLEMENT_ID] !== undefined;
    if (isPremium) onSuccess();
    else onError("Purchase completed but subscription not active yet. Try restoring.");
  } catch (e) {
    if (e?.code === "1" || e?.message?.includes("cancel")) onCancel();
    else onError("Purchase failed. Please try again.");
  }
}
async function restoreAdFree(onSuccess, onFail) {
  try {
    const { customerInfo } = await CapacitorPurchases.restorePurchases();
    if (customerInfo.entitlements.active[ENTITLEMENT_ID] !== undefined) onSuccess();
    else onFail("No active subscription found for this account.");
  } catch {
    onFail("Restore failed. Please try again.");
  }
}

async function showInterstitial(isPremium) {
  if (isPremium) return; // skip ads for subscribers
  try {
    await AdMob.prepareInterstitial({ adId: AD_INTERSTITIAL });
    await AdMob.showInterstitial();
  } catch {}
}
async function showRewarded(onRewarded) {
  try {
    await AdMob.prepareRewardVideoAd({ adId: AD_REWARDED });
    AdMob.addListener(RewardAdPluginEvents.Rewarded, () => { onRewarded(); });
    await AdMob.showRewardVideoAd();
  } catch { onRewarded(); } // fallback: give reward even if ad fails
}

// ─── Card Engine ──────────────────────────────────────────────────────────────
const SUITS = ["♠","♥","♦","♣"];
const RANKS = ["A","2","3","4","5","6","7","8","9","10","J","Q","K"];

function cardValue(rank) {
  if (rank === "A") return 1;
  if (["J","Q","K"].includes(rank)) return 10;
  return parseInt(rank);
}
function buildDeck(sets = 1) {
  let d = [];
  for (let s = 0; s < sets; s++)
    for (const suit of SUITS)
      for (const rank of RANKS)
        d.push({ suit, rank, id: `${rank}${suit}_${s}` });
  return d;
}
function shuffle(a) {
  const b = [...a];
  for (let i = b.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [b[i], b[j]] = [b[j], b[i]];
  }
  return b;
}
function handScore(hand, jokerRank) {
  return (hand || []).reduce((s, c) => s + (c.rank === jokerRank ? 0 : cardValue(c.rank)), 0);
}
function isRed(suit) { return suit === "♥" || suit === "♦"; }
// Reshuffle discard (all except top card) into draw pile when draw pile is exhausted
function reshuffleIfNeeded(r) {
  if ((r.drawPile || []).length === 0 && (r.discardPile || []).length > 1) {
    const top = r.discardPile[0];                        // keep top card visible
    const toShuffle = r.discardPile.slice(1);            // rest go back into draw
    r.drawPile = shuffle(toShuffle);
    r.discardPile = [top];
    r.log = ["♻️ Draw pile empty — discard reshuffled!", ...(r.log || []).slice(0, 14)];
  }
}

// Compute next player after skipping N players (Jacks).
// The dropper is NEVER a skip target — only the other (totalPlayers-1) players cycle.
// skipCount=0 → normal next player; skipCount>0 → J-skip logic.
function computeNext(curIdx, skipCount, totalPlayers) {
  if (totalPlayers <= 1) return curIdx;
  if (skipCount === 0) return (curIdx + 1) % totalPlayers;
  const others = totalPlayers - 1;
  const lastSkipped = (curIdx + 1 + (skipCount - 1) % others) % totalPlayers;
  return (lastSkipped + 1) % totalPlayers;
}

function genRoomCode() {
  return Math.random().toString(36).substring(2, 7).toUpperCase();
}

// ─── Bot AI helpers ───────────────────────────────────────────────────────────
function getBotPersonality(botName) {
  const num = parseInt(botName.replace("Bot ", "")) || 1;
  return ["balanced", "aggressive", "conservative"][(num - 1) % 3];
}

// Chooses which card the bot should drop on a normal turn.
// Prioritises high-value singles; keeps pairs/triples for tackle defense; never drops the joker.
function botChooseDrop(hand, jokerRank, r, botName, personality) {
  const rankCounts = {};
  hand.forEach(c => { rankCounts[c.rank] = (rankCounts[c.rank] || 0) + 1; });

  const opponents = (r.players || []).filter(p => !p.eliminated && p.name !== botName);
  const minOpponentHandSize = opponents.length
    ? Math.min(...opponents.map(p => (r.hands[p.name] || []).length))
    : 99;
  const underPressure = minOpponentHandSize <= 2; // someone may Show soon
  const myScore = handScore(hand, jokerRank);

  let best = null;
  for (const card of hand) {
    if (card.rank === jokerRank) continue; // joker is worth 0 — never drop voluntarily

    const val = cardValue(card.rank);
    const cnt = rankCounts[card.rank] || 1;
    let priority = val;

    // Protect triples strongly — they're our tackle shield against 7-chains
    if (cnt >= 3) priority -= 20;
    // Lightly protect pairs — potential future tackle
    else if (cnt === 2) priority -= (personality === "conservative" ? 8 : 3);

    // Dump more urgently when an opponent is about to call Show
    if (underPressure) priority += 4;

    // 7: offensive when score is high (we need to dump fast), defensive when low
    if (card.rank === "7") priority += myScore >= 15 ? 2 : -6;

    // J (skip): aggressive bots love skipping threatening players
    if (card.rank === "J") priority += personality === "aggressive" ? 4 : 1;

    if (!best || priority > best.priority) best = { card, priority };
  }

  return best?.card || hand[0]; // fallback: first card (e.g., hand of all jokers)
}

// Returns true if the bot should call Show right now.
// Aggressive bots call Show at ≤3 if confirmed lowest; conservative bots only at 0.
function botShouldCallShow(hand, jokerRank, r, botName, personality) {
  const myScore = handScore(hand, jokerRank);
  if (myScore === 0) return true;
  if (myScore > 3) return false;

  // Verify we're definitely the lowest — look at all opponents' actual hands
  const opponents = (r.players || []).filter(p => !p.eliminated && p.name !== botName);
  if (!opponents.every(p => handScore(r.hands[p.name] || [], jokerRank) > myScore)) return false;

  if (personality === "aggressive") return myScore <= 3;
  if (personality === "balanced") return myScore <= 1;
  return false; // conservative: only 0, already handled above
}

// Variable think-time per personality so bots don't all respond identically
function botThinkTime(personality) {
  const ranges = { aggressive: [800, 1300], balanced: [1100, 1700], conservative: [1500, 2200] };
  const [lo, hi] = ranges[personality] || [1000, 1500];
  return lo + Math.random() * (hi - lo);
}

// ─── Firebase helpers ─────────────────────────────────────────────────────────
async function roomGet(roomId) {
  try {
    const snap = await get(ref(db, `rooms/${roomId}`));
    return snap.exists() ? snap.val() : null;
  } catch { return null; }
}
async function roomSet(roomId, state) {
  try { await set(ref(db, `rooms/${roomId}`), state); }
  catch (e) { console.error("roomSet error", e); }
}
async function roomDelete(roomId) {
  try { await remove(ref(db, `rooms/${roomId}`)); } catch {}
}
function roomListen(roomId, callback) {
  const r = ref(db, `rooms/${roomId}`);
  onValue(r, snap => { if (snap.exists()) callback(snap.val()); });
  return () => off(r);
}

// ─── Card Face ────────────────────────────────────────────────────────────────
function CardFace({ card, selected, onClick, small, faceDown, isJoker, isNew }) {
  const red = !faceDown && isRed(card.suit);
  return (
    <div
      className={["card", small ? "card-sm" : "card-md", red ? "red" : "blk",
        selected ? "sel" : "", onClick ? "tap" : "", faceDown ? "back" : "",
        isJoker ? "joker-glow" : "", isNew ? "card-deal" : ""].filter(Boolean).join(" ")}
      onClick={onClick}
    >
      {faceDown ? <div className="back-pat" /> : (
        <>
          <span className="corner tl"><b>{card.rank}</b><span>{card.suit}</span></span>
          <span className="mid-suit">{card.suit}</span>
          <span className="corner br"><b>{card.rank}</b><span>{card.suit}</span></span>
          {isJoker && <span className="joker-star">★</span>}
        </>
      )}
    </div>
  );
}

// ─── Lobby ────────────────────────────────────────────────────────────────────
// Tutorial steps — scripted flow matching the fixed tutorial hand
const TUT_GAME_STEPS = [
  // 0
  { msg: "Welcome to LowCard! 🃏", sub: "Your hand is fixed for this tutorial. Let's learn every feature step by step!", auto: 3000 },
  // 1
  { msg: "Your hand: 2 Jokers + A + 2 + 2 + 7 + Q", sub: "Jokers (10♠ 10♥) = 0 pts. Total = 22 pts. Goal: get it below 5!", auto: 3500, target: "hand" },
  // 2 — drop Q
  { msg: "Step 1 — Drop the Queen ♛", sub: "☝️ Tap the Q card to select it.", waitFor: "select", target: "hand" },
  // 3
  { msg: "Now tap DROP!", sub: "👆 Tap the DROP button to discard the Queen.", waitFor: "drop", target: "actions" },
  // 4
  { msg: "Now draw a card", sub: "👆 Tap DRAW PILE to draw your next card.", waitFor: "draw", target: "table" },
  // 5
  { msg: "You drew a Jack! 🃏", sub: "Dropping a J skips the next player's turn. No drawing needed after J!", auto: 3500 },
  // 6 — drop J
  { msg: "Step 2 — Drop the Jack!", sub: "☝️ Tap J to select it.", waitFor: "select", target: "hand" },
  // 7
  { msg: "Tap DROP!", sub: "👆 Drop the J — Bot's turn will be SKIPPED!", waitFor: "drop", target: "actions" },
  // 8
  { msg: "Bot's turn SKIPPED! ⏭️", sub: "No draw for J. Count = 12 pts. Now use the 7 to attack!", auto: 3500 },
  // 9 — drop 7
  { msg: "Step 3 — Drop the 7!", sub: "☝️ Tap the 7 card to select it.", waitFor: "select", target: "hand" },
  // 10
  { msg: "Tap DROP!", sub: "👆 Drop the 7 — Bot must draw 2 penalty cards!", waitFor: "drop", target: "actions" },
  // 11
  { msg: "7 Chain! Bot draws 2 cards 💀", sub: "Your count = 5 pts now! That's low enough to call SHOW!", auto: 4000, target: "opp" },
  // 12 — show
  { msg: "Hit SHOW! 🎯", sub: "Your count is 5 or less — tap HIT SHOW to end the round!", waitFor: "show", target: "actions" },
  // 13
  { msg: "Round over! Check the scoreboard 📊", sub: "You scored 0 pts for calling SHOW. Everyone else takes penalty points!", auto: 4000 },
  // 14
  { msg: "🏆 Tutorial Complete!", sub: "You know all the rules! Exit and create a real room to play with friends.", done: true },
];

const RULES = [
  { heading: "Objective", body: "Have the lowest hand score when SHOW is called. The SHOW caller adds 0 to their total; everyone else adds their current hand score. Players are eliminated when they reach the max score. Last one standing wins." },
  { heading: "Card Values", body: "Ace = 1 · 2–9 = face value · 10 / J / Q / K = 10 pts · Joker = 0 pts" },
  { heading: "Turn Order", body: "Players take turns clockwise. On your turn: select one or more same-rank cards and drop them, then draw one card from either the draw pile or the discard pile." },
  { heading: "Clash", body: "If the last dropped rank matches a card in your hand (not 7 or J), you may drop it as a CLASH — no draw required. Instant card dump!" },
  { heading: "7 Chain", body: "Dropping a 7 creates a chain penalty. The next player must: (a) drop their 7s to extend the chain, (b) tackle with 3+ same-rank non-7 cards to clear it, or (c) draw (chain count × 2) cards and end the chain." },
  { heading: "Jack Skip", body: "Each J dropped skips one player (not the dropper). Drop 2 Js = skip 2 players, etc. The dropper is never included in the skip count." },
  { heading: "SHOW", body: "When your hand score is ≤ 5, you may call SHOW instead of dropping. If you have the lowest score, you gain 0 pts. If someone else is lower, you receive a 50-point penalty." },
  { heading: "Drawing", body: "After dropping (non-clash, non-J, non-7 play), draw from: the face-down draw pile (random) OR the top card of the discard pile (if it's not a J or 7)." },
  { heading: "Empty Hand", body: "If dropping empties your hand and no draw is needed (clash, J, 7, or 3+ drop), you automatically draw one card to stay in the round." },
  { heading: "Bots", body: "Bot players are AI-controlled. The host can add bots to fill empty seats. Bots play automatically when it's their turn." },
  { heading: "AFK / Timeout", body: "Each player has 60 seconds per turn. Missing turns consumes a life (❤️). Lose all 5 lives and you're removed from the game." },
  { heading: "Rejoining", body: "If you disconnect, you can rejoin within 24 hours using the same name and room code. Your hand is preserved." },
];

function Lobby({ onJoin }) {
  const [name, setName] = useState("");
  const [mode, setMode] = useState("create");
  const [roomCode, setRoomCode] = useState("");
  const [numPlayers, setNumPlayers] = useState(4);
  const [numSets, setNumSets] = useState(1);
  const [maxScore, setMaxScore] = useState(200);
  const [err, setErr] = useState("");
  const [loading, setLoading] = useState(false);
  const [showRulebook, setShowRulebook] = useState(false);

  const handleCreate = async () => {
    if (!name.trim()) return setErr("Enter your name");
    setLoading(true); setErr("");
    const code = genRoomCode();
    const room = {
      code, host: name.trim(), maxPlayers: numPlayers, numSets, maxScore,
      players: [{ name: name.trim(), score: 0, eliminated: false }],
      phase: "lobby", log: ["Room created. Waiting for players…"],
    };
    await roomSet(code, room);
    onJoin(code, name.trim(), true);
    setLoading(false);
  };

  const handleStartTutorial = async () => {
    if (!name.trim()) return setErr("Enter your name first to start the tutorial");
    setLoading(true); setErr("");
    const code = genRoomCode();
    const playerName = name.trim();
    const botName = "Bot 1";
    const jokerRank = "10"; // 10s are the joker (0 pts) for tutorial

    // Fixed player hand: two 10s (jokers=0pts), A(1pt), 2+2(2pts each), 7(7pts), Q(10pts) → total 22
    const playerHand = [
      { suit: "♠", rank: "10", id: "10s_t" },
      { suit: "♥", rank: "10", id: "10h_t" },
      { suit: "♠", rank: "A",  id: "As_t"  },
      { suit: "♥", rank: "2",  id: "2h_t"  },
      { suit: "♦", rank: "2",  id: "2d_t"  },
      { suit: "♣", rank: "7",  id: "7c_t"  },
      { suit: "♠", rank: "Q",  id: "Qs_t"  },
    ];
    // Bot hand: harmless cards, no 7s, no Js
    const botHand = [
      { suit: "♥", rank: "5", id: "5h_t" },
      { suit: "♣", rank: "6", id: "6c_t" },
      { suit: "♦", rank: "8", id: "8d_t" },
      { suit: "♥", rank: "9", id: "9h_t" },
      { suit: "♣", rank: "K", id: "Kc_t" },
      { suit: "♦", rank: "3", id: "3d_t" },
      { suit: "♠", rank: "4", id: "4s_t" },
    ];
    // Draw pile: J on top so player draws it after dropping Q; filler cards below
    const drawPile = [
      { suit: "♠", rank: "J", id: "Js_t"  }, // ← player gets this after dropping Q
      { suit: "♦", rank: "5", id: "5d_t"  },
      { suit: "♣", rank: "9", id: "9c_t"  },
      { suit: "♥", rank: "K", id: "Kh_t"  },
      { suit: "♠", rank: "6", id: "6s_t"  },
      { suit: "♦", rank: "4", id: "4d_t"  },
      { suit: "♥", rank: "8", id: "8h_t"  },
    ];

    const gs = {
      code, host: playerName, maxPlayers: 2, numSets: 1, maxScore: 200,
      players: [
        { name: playerName, score: 0, eliminated: false },
        { name: botName,    score: 0, eliminated: false, isBot: true },
      ],
      phase: "playing",
      hands: { [playerName]: playerHand, [botName]: botHand },
      drawPile, discardPile: [],
      jokerRank, jokerSuit: "♠",
      currentPlayer: 0, currentPlayerName: playerName,
      roundStartPlayerIdx: 0, turnStartedAt: Date.now(),
      sevenPenalty: 0, lastDropRank: null,
      round: 1, showCaller: null, roundOver: false, gameOver: false, winner: null,
      roundHistory: [], log: [`Tutorial started! 10 = Joker (0 pts) this round.`],
      isTutorialGame: true, // flag for scripted bot behaviour
    };
    await roomSet(code, gs);
    onJoin(code, playerName, true, true);
    setLoading(false);
  };

  const handleJoin = async () => {
    if (!name.trim()) return setErr("Enter your name");
    if (!roomCode.trim()) return setErr("Enter room code");
    setLoading(true); setErr("");
    const room = await roomGet(roomCode.toUpperCase());
    if (!room) { setErr("Room not found"); setLoading(false); return; }
    if (room.phase !== "lobby") { setErr("Game already started"); setLoading(false); return; }
    if (room.players.length >= room.maxPlayers) { setErr("Room is full"); setLoading(false); return; }
    if (room.players.find(p => p.name === name.trim())) { setErr("Name taken"); setLoading(false); return; }
    room.players.push({ name: name.trim(), score: 0, eliminated: false });
    await roomSet(roomCode.toUpperCase(), room);
    onJoin(roomCode.toUpperCase(), name.trim(), false);
    setLoading(false);
  };

  return (
    <div className="lobby">
      <div className="lobby-card">
        <div className="brand">🃏 <span>LOW CARD</span></div>
        <p className="brand-sub">Online Multiplayer · Up to 12 Players</p>
        <div className="tab-row">
          <button className={`tab ${mode === "create" ? "on" : ""}`} onClick={() => { setMode("create"); setErr(""); }}>Create Room</button>
          <button className={`tab ${mode === "join" ? "on" : ""}`} onClick={() => { setMode("join"); setErr(""); }}>Join Room</button>
        </div>
        <div className="field">
          <label>YOUR NAME</label>
          <input value={name} onChange={e => setName(e.target.value)} placeholder="Enter name" maxLength={14}
            onKeyDown={e => e.key === "Enter" && (mode === "create" ? handleCreate() : handleJoin())} />
        </div>
        {mode === "create" ? (
          <>
            <div className="field-row">
              <div className="field">
                <label>MAX PLAYERS</label>
                <div className="mini-btns">
                  {[2,3,4,5,6,7,8,9,10,11,12].map(n => (
                    <button key={n} className={`nb ${numPlayers === n ? "on" : ""}`} onClick={() => setNumPlayers(n)}>{n}</button>
                  ))}
                </div>
              </div>
              <div className="field">
                <label>CARD SETS</label>
                <div className="mini-btns">
                  {[1,2,3,4].map(n => (
                    <button key={n} className={`nb ${numSets === n ? "on" : ""}`} onClick={() => setNumSets(n)}>{n}</button>
                  ))}
                </div>
              </div>
            </div>
            <div className="field">
              <label>ELIMINATION SCORE — <b style={{color:"var(--gold)"}}>{maxScore} pts</b></label>
              <div className="score-slider-row">
                <input type="range" min={50} max={500} step={50} value={maxScore}
                  onChange={e => setMaxScore(+e.target.value)} className="slider" />
                <span className="slider-val">{maxScore}</span>
              </div>
            </div>
            {err && <div className="err">{err}</div>}
            <button className="cta" onClick={handleCreate} disabled={loading}>{loading ? "Creating…" : "CREATE ROOM"}</button>
          </>
        ) : (
          <>
            <div className="field">
              <label>ROOM CODE</label>
              <input value={roomCode} onChange={e => setRoomCode(e.target.value.toUpperCase())}
                placeholder="e.g. AB3XY" maxLength={5} className="code-input" />
            </div>
            {err && <div className="err">{err}</div>}
            <button className="cta" onClick={handleJoin} disabled={loading}>{loading ? "Joining…" : "JOIN ROOM"}</button>
          </>
        )}
        <p className="lobby-hint">Share the room code with friends — works on any device!</p>
        <div className="lobby-extra-btns">
          <button className="lobby-extra-btn" onClick={handleStartTutorial} disabled={loading}>🎮 Start Tutorial</button>
          <button className="lobby-extra-btn" onClick={() => setShowRulebook(true)}>📋 Rulebook</button>
        </div>
      </div>

      {/* ── Rulebook popup ── */}
      {showRulebook && (
        <div className="tutorial-overlay" onClick={() => setShowRulebook(false)}>
          <div className="rulebook-box" onClick={e => e.stopPropagation()}>
            <div className="rulebook-header">
              <span className="rulebook-title">📋 Rulebook</span>
              <button className="tut-close" style={{position:"static"}} onClick={() => setShowRulebook(false)}>✕</button>
            </div>
            <div className="rulebook-scroll">
              {RULES.map((r, i) => (
                <div key={i} className="rule-item">
                  <div className="rule-heading">{r.heading}</div>
                  <div className="rule-body">{r.body}</div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ─── Waiting Room ─────────────────────────────────────────────────────────────
function WaitingRoom({ roomId, myName, isHost, onGameStart, isTutorial }) {
  const [room, setRoom] = useState(null);
  const [ready, setReady] = useState({});
  const [kickConfirmLobby, setKickConfirmLobby] = useState(null);
  const autoStartedRef = useRef(false);

  useEffect(() => {
    const unsub = roomListen(roomId, r => {
      if (r.phase === "playing") { onGameStart(r); return; }
      setRoom(r);
    });
    return unsub;
  }, [roomId, onGameStart]);

  useEffect(() => {
    if (!roomId) return;
    const readyRef = ref(db, `rooms/${roomId}/ready`);
    const unsub = onValue(readyRef, snap => setReady(snap.exists() ? snap.val() : {}));
    return unsub;
  }, [roomId]);

  // Auto-start for tutorial mode
  useEffect(() => {
    if (isTutorial && isHost && room && !autoStartedRef.current) {
      autoStartedRef.current = true;
      startGame();
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isTutorial, isHost, room]);

  const toggleReady = async () => {
    const isReady = ready[myName] !== true;
    await set(ref(db, `rooms/${roomId}/ready/${myName}`), isReady);
  };

  const addBot = async () => {
    const r = await roomGet(roomId);
    if (!r || r.players.length >= r.maxPlayers) return;
    const botNums = r.players.filter(p => p.isBot).map(p => parseInt(p.name.replace("Bot ", "")) || 0);
    const nextNum = botNums.length ? Math.max(...botNums) + 1 : 1;
    r.players.push({ name: `Bot ${nextNum}`, score: 0, eliminated: false, isBot: true });
    await roomSet(roomId, r);
  };

  const startGame = async () => {
    const r = await roomGet(roomId);
    if (!r || r.players.length < 2) return;
    // Ensure enough cards: each player gets 7 + need at least 10 extra for draw pile + joker
    const minCards = r.players.length * 7 + 10;
    const setsNeeded = Math.max(r.numSets, Math.ceil(minCards / 52));
    let deck = shuffle(buildDeck(setsNeeded));
    const hands = {};
    for (const p of r.players) hands[p.name] = deck.splice(0, 7);
    // Pick joker: not J or 7. Fallback to any card if somehow all remaining are J/7.
    let candidates = deck.filter(c => c.rank !== "J" && c.rank !== "7");
    if (candidates.length === 0) candidates = [...deck];
    const jc = candidates[Math.floor(Math.random() * candidates.length)];
    deck.splice(deck.findIndex(c => c.id === jc.id), 1);
    const gs = {
      ...r, phase: "playing", hands, drawPile: deck, discardPile: [],
      jokerRank: jc.rank, jokerSuit: jc.suit,
      currentPlayer: 0,
      currentPlayerName: r.players[0]?.name,
      roundStartPlayerIdx: 0,   // tracks who starts each round (circular)
      turnStartedAt: Date.now(),
      sevenPenalty: 0, lastDropRank: null,
      round: 1, showCaller: null, roundOver: false, gameOver: false, winner: null,
      roundHistory: [],          // [{round, scores: {playerName: score}}]
      log: [`Round 1 started! Joker: ${jc.rank}${jc.suit} = 0 pts`],
    };
    await roomSet(roomId, gs);
    onGameStart(gs);
  };

  if (!room) return <div className="loading-screen">Connecting…</div>;

  return (
    <div className="lobby">
      <div className="lobby-card">
        <div className="brand">🃏 <span>LOW CARD</span></div>
        <div className="room-code-display">
          <span className="rc-label">ROOM CODE — Share this!</span>
          <span className="rc-val">{roomId}</span>
          <span className="rc-hint">Friends open the game and enter this code</span>
        </div>
        <div className="player-list">
          <div className="pl-head">PLAYERS ({room.players.length} / {room.maxPlayers})</div>
          {room.players.map((p, i) => (
            <div key={i} className={`pl-item ${p.name === room.host ? "host" : ""}`}>
              <span>{p.name}</span>
              {p.isBot
                ? <span className="bot-badge">🤖 BOT ✓</span>
                : <span className={`ready-badge ${ready[p.name] ? "rb-yes" : "rb-no"}`}>{ready[p.name] ? "✓ Ready" : "○ Waiting"}</span>
              }
              {p.name === room.host && <span className="host-badge">HOST</span>}
              {p.name === myName && <span className="you-badge">YOU</span>}
              {isHost && p.name !== myName && (
                <button className="kick-btn" onClick={() => setKickConfirmLobby(p.name)} title={`Remove ${p.name}`}>✕</button>
              )}
            </div>
          ))}
        </div>
        {!isHost && (
          <button className={`ready-toggle-btn ${ready[myName] ? "rbt-ready" : ""}`} onClick={toggleReady}>
            {ready[myName] ? "✓ I'm Ready!" : "Tap when Ready"}
          </button>
        )}
        {isHost && room.players.length < room.maxPlayers && (
          <button className="add-bot-btn" onClick={addBot}>🤖 Add Bot</button>
        )}
        <div className="room-meta">Card Sets: <b>{room.numSets}</b> · Eliminated at: <b>{room.maxScore} pts</b></div>
        {isHost && room.players.length >= 2 && <button className="cta" onClick={startGame}>START GAME ▶</button>}
        {isHost && room.players.length < 2 && <p className="wait-hint">Need at least 2 players…</p>}
        {!isHost && <p className="wait-hint">Waiting for <b>{room.host}</b> to start…</p>}
      </div>
      {kickConfirmLobby && (
        <div className="kick-confirm-overlay" onClick={() => setKickConfirmLobby(null)}>
          <div className="kick-confirm-box" onClick={e => e.stopPropagation()}>
            <div className="kick-confirm-title">Remove Player</div>
            <div className="kick-confirm-msg">Remove <b>{kickConfirmLobby}</b> from the room?</div>
            <div className="kick-confirm-btns">
              <button className="kick-confirm-cancel" onClick={() => setKickConfirmLobby(null)}>Cancel</button>
              <button className="kick-confirm-yes" onClick={async () => {
                const name = kickConfirmLobby;
                setKickConfirmLobby(null);
                const r = await roomGet(room.code);
                if (!r) return;
                r.players = r.players.filter(x => x.name !== name);
                await roomSet(room.code, r);
              }}>Remove</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ─── Timer Border Component ──────────────────────────────────────────────────
// Renders a clockwise-shrinking arc border around its parent element.
// Uses a hidden sentinel span to measure the parent, then draws an SVG overlay.
// ONLY re-renders when pct changes — measurement is stable via ResizeObserver.
function TimerBorder({ pct, borderR = 10, sw = 3 }) {
  const sentinelRef = useRef(null);
  const [dim, setDim] = useState(null); // {w, h} in px — parent's offsetWidth/Height

  useEffect(() => {
    const parent = sentinelRef.current?.parentElement;
    if (!parent) return;
    // Use offsetWidth/offsetHeight consistently (includes padding, excludes margin/border)
    const measure = () => {
      const w = parent.offsetWidth;
      const h = parent.offsetHeight;
      if (w > 0 && h > 0) setDim({ w, h });
    };
    measure();
    const obs = new ResizeObserver(measure);
    obs.observe(parent);
    return () => obs.disconnect();
  }, []);

  // Always render the sentinel so the ref is attached and measurement can fire
  const sentinel = <span ref={sentinelRef} style={{display:"none",position:"absolute"}} />;
  if (!dim) return sentinel;

  const { w, h } = dim;
  const r  = Math.min(borderR, w / 2, h / 2); // clamp radius
  const pad = sw;           // SVG extends `sw` px outside chip on each side
  const W   = w + pad * 2;  // total SVG width
  const H   = h + pad * 2;  // total SVG height
  const ins = sw / 2;       // stroke centerline inset from chip edge

  // Coordinates of the stroke centerline box
  const x1 = pad + ins;         // left centerline
  const x2 = pad + w - ins;     // right centerline
  const y1 = pad + ins;         // top centerline
  const y2 = pad + h - ins;     // bottom centerline
  const sx  = pad + w / 2;      // start x = top center

  // Clockwise path from top-center
  const d = [
    `M ${sx} ${y1}`,
    `H ${x2 - r}`,
    `Q ${x2} ${y1} ${x2} ${y1 + r}`,
    `V ${y2 - r}`,
    `Q ${x2} ${y2} ${x2 - r} ${y2}`,
    `H ${x1 + r}`,
    `Q ${x1} ${y2} ${x1} ${y2 - r}`,
    `V ${y1 + r}`,
    `Q ${x1} ${y1} ${x1 + r} ${y1}`,
    `H ${sx}`,
  ].join(" ");

  // True perimeter of the stroke centerline path
  const straightW = (x2 - x1) - 2 * r;   // top + bottom straight segments per side
  const straightH = (y2 - y1) - 2 * r;   // left + right straight segments per side
  const perim = 2 * straightW + 2 * straightH + 2 * Math.PI * r;
  const dashLen = Math.max(0, (pct / 100) * perim);

  const color = pct > 50 ? "#2ecc71" : pct > 20 ? "#e67e22" : "#e74c3c";

  return (
    <>
      {sentinel}
      <svg
        width={W} height={H}
        style={{
          position: "absolute",
          top:  -pad,
          left: -pad,
          pointerEvents: "none",
          zIndex: 10,
          // No overflow:hidden — parent chip must NOT clip this SVG
        }}
      >
        {/* Dim track — full perimeter */}
        <path d={d} fill="none"
          stroke="rgba(255,255,255,0.12)" strokeWidth={sw} strokeLinecap="round"
          strokeDasharray={`${perim} ${perim}`} />
        {/* Coloured arc — shrinks as pct decreases */}
        <path d={d} fill="none"
          stroke={color} strokeWidth={sw} strokeLinecap="round"
          strokeDasharray={`${dashLen} ${perim}`}
          strokeDashoffset={0} />
      </svg>
    </>
  );
}

// ─── Game Screen ──────────────────────────────────────────────────────────────
function GameScreen({ roomId, myName, initialState, isPremium, setShowSubModal, isTutorial }) {
  const [gs, setGs] = useState(initialState);
  const [selected, setSelected] = useState([]);
  const [flashMsg, setFlashMsg] = useState("");
  // pendingDraw is derived from Firebase so it survives re-renders and Firebase syncs
  // const [pendingDraw, setPendingDraw] = useState(false); -- REMOVED
  const [timeLeft, setTimeLeft] = useState(60);
  const [showScoreBoard, setShowScoreBoard] = useState(false);
  // Local hand display order — drag to reorder, sort buttons
  const [handOrder, setHandOrder] = useState(null); // null = use natural Firebase order
  const handOrderRef = useRef(null); // tracks hand length to auto-reset on change
  const [reactions, setReactions] = useState([]); // [{from, emoji, id}]
  const [showReactionPicker, setShowReactionPicker] = useState(false);
  const [newCardIds, setNewCardIds] = useState(new Set()); // IDs of freshly dealt cards
  const prevHandIdsRef = useRef(new Set()); // tracks card IDs for deal animation
  const prevPlayerRef = useRef(null); // tracks currentPlayerName for your-turn sound
  const prevPenaltyRef = useRef(0); // tracks sevenPenalty for chain sound
  const [dragActive, setDragActive] = useState(null); // {idx, dy}
  const dragStateRef = useRef(null); // {idx, startY, startX, moved}
  const selOverrideRef = useRef(null); // drag sets explicit card index for doAction
  const [kickConfirm, setKickConfirm] = useState(null); // playerName pending kick confirm
  const emojiInputRef = useRef(null); // hidden input for native emoji keyboard
  // ── Tutorial state ──
  const [tutStep, setTutStep] = useState(null);
  const [tutDropCount, setTutDropCount] = useState(0);
  const [tutSelectCount, setTutSelectCount] = useState(0);
  const tutTimerRef = useRef(null);
  const prevPendingDrawRef = useRef(false);
  const tutExpectedDropRef = useRef(1);   // which tutDropCount triggers the current drop step
  const tutExpectedSelectRef = useRef(1); // which tutSelectCount triggers the current select step
  const { messages, sendMessage } = useChat(roomId);
  const { joined: voiceJoined, muted: voiceMuted, join: joinVoice, leave: leaveVoice,
          toggleMute: toggleVoiceMute, speakingUsers, voiceError } = useVoice(roomId, myName);
  const [voiceUsers, setVoiceUsers] = useState(new Set());

  // Real-time listener
  useEffect(() => {
    const unsub = roomListen(roomId, r => {
      setGs(r);
      setSelected([]);
      // Reset hand order only if card count changed (new card drawn / card dropped)
      // Use a ref to compare previous hand length
      const newHand = r.hands?.[myName] || [];
      const newLen = newHand.length;
      const prevLen = handOrderRef.current;
      if (prevLen === null) {
        // First load — natural order
        handOrderRef.current = newLen;
      } else if (newLen > prevLen) {
        // Card(s) added — append new indices at the end of current order
        setHandOrder(prev => {
          if (!prev) return null; // not sorted yet, stay natural
          const existing = prev.filter(i => i < newLen);
          for (let i = prevLen; i < newLen; i++) existing.push(i);
          return existing;
        });
        handOrderRef.current = newLen;
      } else if (newLen < prevLen) {
        // Card(s) removed — rebuild keeping only valid indices in current order
        setHandOrder(prev => {
          if (!prev) return null;
          const valid = prev.filter(i => i < newLen);
          return valid.length === newLen ? valid : null;
        });
        handOrderRef.current = newLen;
      }
    });
    return unsub;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomId, myName]);

  // Track which players have joined voice (stored in Firebase)
  useEffect(() => {
    if (!roomId) return;
    const voiceRef = ref(db, `rooms/${roomId}/voice`);
    const unsub = onValue(voiceRef, snap => {
      if (!snap.exists()) { setVoiceUsers(new Set()); return; }
      setVoiceUsers(new Set(Object.keys(snap.val()).filter(k => snap.val()[k])));
    });
    return unsub;
  }, [roomId]);

  // Reaction emoji listener
  useEffect(() => {
    if (!roomId) return;
    const reactRef = ref(db, `rooms/${roomId}/reactions`);
    const unsub = onValue(reactRef, snap => {
      if (!snap.exists()) { setReactions([]); return; }
      const data = snap.val();
      const now = Date.now();
      const active = Object.entries(data)
        .filter(([, v]) => v && now - v.t < 4000)
        .map(([from, v]) => ({ from, emoji: v.emoji, id: `${from}_${v.t}` }));
      setReactions(active);
    });
    return unsub;
  }, [roomId]);

  // Track new cards entering hand → trigger deal animation
  useEffect(() => {
    const hand = gs.hands?.[myName] || [];
    const currentIds = new Set(hand.map(c => c.id));
    const added = [...currentIds].filter(id => !prevHandIdsRef.current.has(id));
    if (added.length > 0 && prevHandIdsRef.current.size > 0) {
      setNewCardIds(new Set(added));
      setTimeout(() => setNewCardIds(new Set()), 500);
    }
    prevHandIdsRef.current = currentIds;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [(gs.hands?.[myName] || []).length]);

  // Your-turn sound + haptic
  useEffect(() => {
    const curPlayer = gs.currentPlayerName;
    if (prevPlayerRef.current && curPlayer === myName && prevPlayerRef.current !== myName) {
      SFX.yourTurn();
      haptic('Medium');
    }
    prevPlayerRef.current = curPlayer;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gs.currentPlayerName]);

  // 7-chain sound when penalty increases
  useEffect(() => {
    const pen = gs.sevenPenalty || 0;
    if (pen > prevPenaltyRef.current) SFX.seven();
    prevPenaltyRef.current = pen;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gs.sevenPenalty]);

  // ── 1-minute turn timer — runs for ALL clients so everyone sees the countdown ──
  useEffect(() => {
    if (!gs.turnStartedAt || gs.roundOver || gs.gameOver) return;
    const tick = setInterval(() => {
      const elapsed = Math.floor((Date.now() - gs.turnStartedAt) / 1000);
      const left = Math.max(0, 60 - elapsed);
      setTimeLeft(left);
      // Only the current player's client triggers the auto-advance
      if (left === 0 && gs.currentPlayerName === myName) {
        clearInterval(tick);
        autoAdvanceTurn(gs.turnStartedAt);
      }
    }, 500);
    return () => clearInterval(tick);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gs.turnStartedAt, gs.currentPlayerName, gs.roundOver, gs.gameOver]);

  const flash = (m) => { setFlashMsg(m); setTimeout(() => setFlashMsg(""), 3000); };

  // ── Tutorial effects ──
  useEffect(() => { if (isTutorial) setTutStep(0); }, [isTutorial]);

  // When entering a new step — set expected counters so multi-step triggers don't double-fire
  useEffect(() => {
    if (tutStep === null) return;
    const step = TUT_GAME_STEPS[tutStep];
    if (!step) return;
    if (step.waitFor === "drop")   tutExpectedDropRef.current   = tutDropCount + 1;
    if (step.waitFor === "select") tutExpectedSelectRef.current = tutSelectCount + 1;
    if (step.auto && !step.waitFor && !step.done) {
      tutTimerRef.current = setTimeout(() => setTutStep(s => s + 1), step.auto);
      return () => clearTimeout(tutTimerRef.current);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tutStep]);

  // Trigger: card selected (uses expected counter to avoid early firing)
  useEffect(() => {
    if (tutStep === null) return;
    if (TUT_GAME_STEPS[tutStep]?.waitFor === "select" && tutSelectCount >= tutExpectedSelectRef.current) {
      clearTimeout(tutTimerRef.current);
      setTimeout(() => setTutStep(s => s + 1), 400);
    }
  }, [tutStep, tutSelectCount]);

  // Trigger: card dropped
  useEffect(() => {
    if (tutStep === null) return;
    if (TUT_GAME_STEPS[tutStep]?.waitFor === "drop" && tutDropCount >= tutExpectedDropRef.current) {
      clearTimeout(tutTimerRef.current);
      setTimeout(() => setTutStep(s => s + 1), 400);
    }
  }, [tutStep, tutDropCount]);

  const activePlayers = (gs.players || []).filter(p => !p.eliminated);
  const cpIdx = (gs.currentPlayer || 0) % Math.max(activePlayers.length, 1);
  const currentPlayerName = activePlayers[cpIdx]?.name;
  const isMyTurn = currentPlayerName === myName;
  const myHand = gs.hands?.[myName] || [];
  // orderedHand: display order. handOrder stores indices into myHand.
  const orderedHand = handOrder
    ? handOrder.filter(i => i < myHand.length).map(i => myHand[i])
    : myHand;
  const myScore = gs.players?.find(p => p.name === myName)?.score ?? 0;
  const isEliminated = gs.players?.find(p => p.name === myName)?.eliminated;
  const jokerRank = gs.jokerRank;
  const myCount = handScore(myHand, jokerRank);
  const sevenPenalty = gs.sevenPenalty || 0;
  // Derived from Firebase — true only when THIS player has dropped and must choose draw source
  const pendingDraw = gs._awaitingDraw === myName;
  const lastDropRank = gs.lastDropRank || null;

  // Tutorial: draw trigger (needs pendingDraw, defined above)
  useEffect(() => {
    if (tutStep === null) return;
    const step = TUT_GAME_STEPS[tutStep];
    if (step?.waitFor === "draw" && prevPendingDrawRef.current && !pendingDraw) {
      clearTimeout(tutTimerRef.current);
      setTimeout(() => setTutStep(s => s + 1), 500);
    }
    prevPendingDrawRef.current = pendingDraw;
  }, [pendingDraw]); // eslint-disable-line react-hooks/exhaustive-deps

  // Tutorial: show trigger (round ended)
  useEffect(() => {
    if (tutStep === null) return;
    if (TUT_GAME_STEPS[tutStep]?.waitFor === "show" && gs.roundOver) {
      clearTimeout(tutTimerRef.current);
      setTimeout(() => setTutStep(s => s + 1), 1500);
    }
  }, [tutStep, gs?.roundOver]); // eslint-disable-line react-hooks/exhaustive-deps

  // mustTakePenalty is true only if penalty > 0 AND it's your turn AND you have NOT selected cards yet
  // We keep it as a derived flag for the "take penalty" button, but card selection is always allowed on your turn
  const penaltyActive = isMyTurn && sevenPenalty > 0;

  // ── FIXED: Allow card selection even during 7-penalty so player can counter ──
  const toggleSelect = (idx) => {
    if (!isMyTurn || gs.roundOver || pendingDraw) return;
    const card = orderedHand[idx];
    setSelected(prev => {
      if (prev.includes(idx)) return prev.filter(i => i !== idx);
      const allRanks = [...prev.map(i => orderedHand[i].rank), card.rank];
      if ([...new Set(allRanks)].length > 1) { flash("Select cards of the same rank only!"); return prev; }
      if (isTutorial && prev.length === 0) setTutSelectCount(c => c + 1); // first card of a new selection
      return [...prev, idx];
    });
  };

  // ── Is the current selection a valid 7-chain counter? ──
  // Valid counters: dropping 7s (chains forward) OR dropping 3+ same-rank cards (tackles)
  const isValidSevenCounter = (dropping) => {
    if (!dropping.length) return false;
    if (dropping[0].rank === "7") return true;   // forward chain
    if (dropping.length > 2) return true;         // tackle with 3+ same-rank
    return false;
  };

  // ── Main drop action ──
  // Phase 1: Drop the cards. If a draw is needed, pause and let player choose source.
  // Phase 2 (drawFromPile / drawFromDiscard): complete the turn.
  const doAction = async () => {
    const sel = selOverrideRef.current ?? selected;
    selOverrideRef.current = null;
    if (!isMyTurn || sel.length === 0 || gs.roundOver) return;
    const r = await roomGet(roomId);
    if (!r || r.roundOver) return;

    const hand = [...(r.hands[myName] || [])];
    // Map display-order indices back to real hand indices
    const realSelected = handOrder ? sel.map(si => handOrder[si] ?? si) : sel;
    const dropping = realSelected.map(i => hand[i]).filter(Boolean);
    if (!dropping.length) return; // stale index (hand changed between render and roomGet)
    const dropRank = dropping[0].rank;

    if (!dropping.every(c => c.rank === dropRank)) { flash("All dropped cards must be same rank!"); return; }

    const isClashCheck = !!(r.lastDropRank && dropRank === r.lastDropRank && dropRank !== "7" && dropRank !== "J");
    SFX[isClashCheck ? "clash" : "drop"]();
    haptic(isClashCheck ? "Heavy" : "Light");

    const aPlayers = r.players.filter(p => !p.eliminated);
    const curIdx = (r.currentPlayer || 0) % aPlayers.length;

    // ── 7-penalty validation ──
    if ((r.sevenPenalty || 0) > 0) {
      if (!isValidSevenCounter(dropping)) {
        flash(`Must counter with 7s or 3+ same-rank cards, or click "Draw ${r.sevenPenalty * 2}"`);
        return;
      }
      if (dropRank !== "7") r.sevenPenalty = 0;
    }

    // ── Remove dropped cards (using real Firebase indices via realSelected) ──
    [...realSelected].sort((a, b) => b - a).forEach(i => hand.splice(i, 1));
    r.discardPile = [...dropping, ...(r.discardPile || [])];
    // Store how many cards were just dropped so drawFromDiscard can find the correct previous card
    r._droppedCount = dropping.length;

    let logMsg = `${myName} dropped ${dropping.map(c => c.rank + c.suit).join(", ")}`;
    let skipCount = 0;

    const isClash = !!(r.lastDropRank && dropRank === r.lastDropRank && dropRank !== "7" && dropRank !== "J");
    if (isClash) logMsg += ` ⚡ CLASH! No draw needed`;

    if (dropRank === "J") {
      skipCount = dropping.length;
      logMsg += ` → ${skipCount} player${skipCount > 1 ? "s" : ""} SKIPPED!`;
    }

    if (dropRank === "7") {
      r.sevenPenalty = (r.sevenPenalty || 0) + dropping.length;
      logMsg += ` → 7-chain! Next player must counter or draw ${r.sevenPenalty * 2} cards`;
    } else {
      r.sevenPenalty = r.sevenPenalty || 0; // keep if tackle cleared it above
    }

    // ── Must draw? (player chooses draw source) ──
    const mustDraw = dropping.length <= 2 && dropRank !== "J" && dropRank !== "7" && !isClash;

    // ── Auto-assign card ONLY when player will NOT be drawing themselves ──
    // i.e. dropped J, dropped 7, dropped 3+ cards, or clash — any case where mustDraw = false
    // This ensures the player never ends up with 0 cards in hand permanently
    if (hand.length === 0 && !mustDraw) {
      reshuffleIfNeeded(r);
      if (r.drawPile.length > 0) {
        hand.push(r.drawPile.shift());
        logMsg += " (auto-drew: empty hand)";
      }
    }
    r.hands[myName] = hand;

    r.lastDropRank = dropRank;
    r.log = [logMsg, ...(r.log || []).slice(0, 14)];

    if (mustDraw) {
      // Save intermediate state to Firebase (cards are dropped, draw pending)
      // Store skipCount so drawFromPile/drawFromDiscard can use it
      r._pendingSkip = skipCount;
      r._pendingPlayer = curIdx;
      r._awaitingDraw = myName; // flags that this player still needs to draw
      await roomSet(roomId, r);
      setSelected([]);
      if (isTutorial) setTutDropCount(c => c + 1);
    } else {
      // No draw needed — advance turn immediately
      r.currentPlayer = computeNext(curIdx, skipCount, aPlayers.length);
      r.currentPlayerName = aPlayers[r.currentPlayer]?.name;
      r.turnStartedAt = Date.now();
      r._awaitingDraw = null;
      r._pendingSkip = null;
      r._pendingPlayer = null;
      await roomSet(roomId, r);
      setSelected([]);
      if (isTutorial) setTutDropCount(c => c + 1);
    }
  };

  // ── Draw from the face-down draw pile ──
  const drawFromPile = async () => {
    if (!pendingDraw) return;
    const r = await roomGet(roomId);
    if (!r || !r._awaitingDraw) return;
    const skipCount = r._pendingSkip || 0;
    const curIdx = r._pendingPlayer || 0;
    const aPlayers = r.players.filter(p => !p.eliminated);
    const hand = [...(r.hands[myName] || [])];
    reshuffleIfNeeded(r);
    if (r.drawPile.length > 0) {
      hand.push(r.drawPile.shift());
      r.log = [`${myName} drew from pile`, ...(r.log || []).slice(0, 14)];
    }
    r.hands[myName] = hand;
    r.currentPlayer = computeNext(curIdx, skipCount, aPlayers.length);
    r.currentPlayerName = aPlayers[r.currentPlayer]?.name;
    r.turnStartedAt = Date.now();
    r._awaitingDraw = null;
    r._pendingSkip = null;
    r._pendingPlayer = null;
    r._droppedCount = null;
    await roomSet(roomId, r);
  };

  // ── Draw from discard pile — takes the card dropped by the PREVIOUS player ──
  const drawFromDiscard = async () => {
    if (!pendingDraw) return;
    const r = await roomGet(roomId);
    if (!r || !r._awaitingDraw) return;
    // Previous player's card is at index [_droppedCount] (after all of current player's dropped cards)
    const prevIdx = r._droppedCount || 1;
    const prevCard = (r.discardPile || [])[prevIdx];
    if (!prevCard) { flash("No card available from discard!"); return; }
    if (prevCard.rank === "J" || prevCard.rank === "7") {
      flash("Cannot take J or 7 from discard pile!"); return;
    }
    const skipCount = r._pendingSkip || 0;
    const curIdx = r._pendingPlayer || 0;
    const aPlayers = r.players.filter(p => !p.eliminated);
    const hand = [...(r.hands[myName] || [])];
    hand.push(prevCard);
    // Remove prevCard from its position in discard pile
    r.discardPile = [...r.discardPile.slice(0, prevIdx), ...r.discardPile.slice(prevIdx + 1)];
    r.hands[myName] = hand;
    r.log = [`${myName} took ${prevCard.rank}${prevCard.suit} from discard`, ...(r.log || []).slice(0, 14)];
    r.currentPlayer = computeNext(curIdx, skipCount, aPlayers.length);
    r.currentPlayerName = aPlayers[r.currentPlayer]?.name;
    r.turnStartedAt = Date.now();
    r._awaitingDraw = null;
    r._pendingSkip = null;
    r._pendingPlayer = null;
    r._droppedCount = null;
    await roomSet(roomId, r);
  };

  // ── Accept 7 penalty (give up on countering) ──
  const takePenalty = async () => {
    if (!isMyTurn || !sevenPenalty) return;
    SFX.draw(); haptic('Light');
    const r = await roomGet(roomId);
    if (!r) return;
    const pen = (r.sevenPenalty || 0) * 2;
    const hand = [...(r.hands[myName] || [])];
    reshuffleIfNeeded(r);
    for (let i = 0; i < pen && r.drawPile.length > 0; i++) {
      hand.push(r.drawPile.shift());
      reshuffleIfNeeded(r); // reshuffle mid-penalty if needed
    }
    r.hands[myName] = hand;
    r.sevenPenalty = 0;
    r.lastDropRank = null;
    const aPlayers = r.players.filter(p => !p.eliminated);
    r.currentPlayer = ((r.currentPlayer || 0) % aPlayers.length + 1) % aPlayers.length;
    r.currentPlayerName = aPlayers[r.currentPlayer]?.name;
    r.turnStartedAt = Date.now();
    r.log = [`${myName} drew ${pen} penalty cards`, ...(r.log || []).slice(0, 14)];
    await roomSet(roomId, r);
    setSelected([]);
  };

  // ── Auto-advance turn when timer expires (also tracks AFK count) ──
  const autoAdvanceTurn = async (capturedTurnStart) => {
    const r = await roomGet(roomId);
    if (!r || r.roundOver || r._awaitingDraw) return;
    // Guard: if turnStartedAt changed, the turn already moved — abort to prevent state revert on reconnect
    if (capturedTurnStart && r.turnStartedAt !== capturedTurnStart) return;
    const aPlayers = r.players.filter(p => !p.eliminated);
    const curIdx = (r.currentPlayer || 0) % aPlayers.length;
    if (aPlayers[curIdx]?.name !== myName) return;
    const hand = [...(r.hands[myName] || [])];
    if (hand.length === 0) return;

    // ── Increment AFK counter for this player ──
    const afkCounts = { ...(r.afkCounts || {}) };
    afkCounts[myName] = (afkCounts[myName] || 0) + 1;
    r.afkCounts = afkCounts;

    // ── If 5 AFK strikes — remove the player ──
    if (afkCounts[myName] >= 5) {
      r.players = r.players.filter(p => p.name !== myName);
      if (r.hands) delete r.hands[myName];
      const remaining = r.players.filter(p => !p.eliminated);
      if (remaining.length <= 1) {
        r.roundOver = true; r.gameOver = true; r.winner = remaining[0]?.name || null;
      } else {
        const nextAPlayers = r.players.filter(p => !p.eliminated);
        const newIdx = curIdx % Math.max(nextAPlayers.length, 1);
        r.currentPlayer = newIdx;
        r.currentPlayerName = nextAPlayers[newIdx]?.name;
        r.turnStartedAt = Date.now();
      }
      if (r.host === myName && remaining.length > 0) {
        r.host = remaining.reduce((a, b) => a.score <= b.score ? a : b).name;
      }
      r.log = [`🚫 ${myName} removed for being AFK (5 timeouts)`, ...(r.log || []).slice(0, 14)];
      await roomSet(roomId, r);
      return;
    }

    // ── 7-penalty active: auto-counter or auto-take penalty ──
    if ((r.sevenPenalty || 0) > 0) {
      const sevens = hand.filter(c => c.rank === "7");
      const rankCounts = {};
      hand.forEach(c => { rankCounts[c.rank] = (rankCounts[c.rank] || 0) + 1; });
      const tackleRank = Object.keys(rankCounts).find(rank => rankCounts[rank] >= 3);
      const livesLeft = 5 - afkCounts[myName];
      if (sevens.length > 0) {
        // Auto-forward all 7s
        sevens.forEach(s => hand.splice(hand.findIndex(c => c.id === s.id), 1));
        r.discardPile = [...sevens, ...(r.discardPile || [])];
        r.sevenPenalty = (r.sevenPenalty || 0) + sevens.length;
        r.lastDropRank = "7";
        if (hand.length === 0) { reshuffleIfNeeded(r); if (r.drawPile.length > 0) hand.push(r.drawPile.shift()); }
        r.hands[myName] = hand;
        r.log = [`⏱️ ${myName} timed out — auto-forwarded ${sevens.map(c=>c.rank+c.suit).join(",")} · ${livesLeft} life${livesLeft!==1?"s":""} left`, ...(r.log||[]).slice(0,14)];
      } else if (tackleRank) {
        // Auto-tackle with 3 cards of same rank
        const tackleCards = hand.filter(c => c.rank === tackleRank).slice(0, 3);
        tackleCards.forEach(c => hand.splice(hand.findIndex(x => x.id === c.id), 1));
        r.discardPile = [...tackleCards, ...(r.discardPile || [])];
        r.sevenPenalty = 0;
        r.lastDropRank = tackleRank;
        if (hand.length === 0) { reshuffleIfNeeded(r); if (r.drawPile.length > 0) hand.push(r.drawPile.shift()); }
        r.hands[myName] = hand;
        r.log = [`⏱️ ${myName} timed out — auto-tackled 7-chain with ${tackleRank}s · ${livesLeft} life${livesLeft!==1?"s":""} left`, ...(r.log||[]).slice(0,14)];
      } else {
        // Can't counter — auto-take penalty cards
        const pen = r.sevenPenalty * 2;
        reshuffleIfNeeded(r);
        for (let i = 0; i < pen && r.drawPile.length > 0; i++) { hand.push(r.drawPile.shift()); reshuffleIfNeeded(r); }
        r.sevenPenalty = 0;
        r.lastDropRank = null;
        r.hands[myName] = hand;
        r.log = [`⏱️ ${myName} timed out — took ${pen} penalty cards · ${livesLeft} life${livesLeft!==1?"s":""} left`, ...(r.log||[]).slice(0,14)];
      }
      const nextIdxSeven = computeNext(curIdx, 0, aPlayers.length);
      r.currentPlayer = nextIdxSeven;
      r.currentPlayerName = aPlayers[nextIdxSeven]?.name;
      r.turnStartedAt = Date.now();
      r._awaitingDraw = null;
      await roomSet(roomId, r);
      return;
    }

    // ── Normal auto-advance: drop highest card, draw from pile ──
    const highestIdx = hand.reduce((maxI, c, i) =>
      (c.rank === r.jokerRank ? 0 : cardValue(c.rank)) > (hand[maxI].rank === r.jokerRank ? 0 : cardValue(hand[maxI].rank)) ? i : maxI, 0);
    const dropped = hand.splice(highestIdx, 1)[0];
    r.discardPile = [dropped, ...(r.discardPile || [])];
    if (hand.length === 0) {
      reshuffleIfNeeded(r);
      if (r.drawPile.length > 0) hand.push(r.drawPile.shift());
    } else {
      reshuffleIfNeeded(r);
      if (r.drawPile.length > 0) hand.push(r.drawPile.shift());
    }
    r.hands[myName] = hand;
    r.lastDropRank = dropped.rank;
    r.sevenPenalty = dropped.rank === "7" ? (r.sevenPenalty || 0) + 1 : 0;
    const nextIdx = computeNext(curIdx, 0, aPlayers.length);
    r.currentPlayer = nextIdx;
    r.currentPlayerName = aPlayers[nextIdx]?.name;
    r.turnStartedAt = Date.now();
    const livesLeft = 5 - afkCounts[myName];
    r.log = [`⏱️ ${myName} timed out — auto-dropped ${dropped.rank}${dropped.suit} · ${livesLeft} life${livesLeft !== 1 ? "s" : ""} left`, ...(r.log || []).slice(0, 14)];
    await roomSet(roomId, r);
  };

  // ── Kick player during game (host only) ──
  const kickPlayer = async (playerName) => {
    if (gs.host !== myName) return;
    const r = await roomGet(roomId);
    if (!r) return;
    // Remove from players list
    r.players = r.players.filter(p => p.name !== playerName);
    // Remove their hand
    if (r.hands) delete r.hands[playerName];
    // If it was their turn, advance to next
    const aPlayers = r.players.filter(p => !p.eliminated);
    if (aPlayers.length === 0) return;
    const curName = (r.players[r.currentPlayer] || aPlayers[0]).name;
    if (curName === playerName || r.currentPlayer >= aPlayers.length) {
      r.currentPlayer = r.currentPlayer % Math.max(aPlayers.length, 1);
      r.turnStartedAt = Date.now();
    }
    r.log = [`${playerName} was removed by the host`, ...(r.log || []).slice(0, 14)];
    await roomSet(roomId, r);
  };

  // ── Bot: draw from pile (safety net for interrupted bot turns) ──
  const botDrawFromPile = async (botName) => {
    const r = await roomGet(roomId);
    if (!r || r._awaitingDraw !== botName) return;
    const skipCount = r._pendingSkip || 0;
    const curIdx = r._pendingPlayer || 0;
    const aPlayers = r.players.filter(p => !p.eliminated);
    const hand = [...(r.hands[botName] || [])];

    // ── Smart draw: take from discard if it completes a triple for 7-chain tackling ──
    // The card the previous player dropped sits at discardPile[_droppedCount]
    const prevCardIdx = r._droppedCount || 1;
    const prevCard = (r.discardPile || [])[prevCardIdx];
    const canTakeDiscard = prevCard && prevCard.rank !== "J" && prevCard.rank !== "7";
    if (canTakeDiscard) {
      const rankCount = hand.filter(c => c.rank === prevCard.rank).length;
      const prevCardVal = prevCard.rank === r.jokerRank ? 0 : cardValue(prevCard.rank);
      // Take from discard if: completing a triple (2 already in hand) OR card is low value (≤3) with 1 already in hand
      const wantDiscard = rankCount >= 2 || (prevCardVal <= 3 && rankCount >= 1);
      if (wantDiscard) {
        const taken = r.discardPile.splice(prevCardIdx, 1)[0];
        hand.push(taken);
        r.hands[botName] = hand;
        r.log = [`🤖 ${botName} took ${taken.rank}${taken.suit} from discard (smart pick)`, ...(r.log || []).slice(0, 14)];
        r.currentPlayer = computeNext(curIdx, skipCount, aPlayers.length);
        r.currentPlayerName = aPlayers[r.currentPlayer]?.name;
        r.turnStartedAt = Date.now();
        r._awaitingDraw = null; r._pendingSkip = null; r._pendingPlayer = null; r._droppedCount = null;
        await roomSet(roomId, r);
        return;
      }
    }

    // Default: draw from the face-down pile
    reshuffleIfNeeded(r);
    if (r.drawPile.length > 0) hand.push(r.drawPile.shift());
    r.hands[botName] = hand;
    r.currentPlayer = computeNext(curIdx, skipCount, aPlayers.length);
    r.currentPlayerName = aPlayers[r.currentPlayer]?.name;
    r.turnStartedAt = Date.now();
    r._awaitingDraw = null; r._pendingSkip = null; r._pendingPlayer = null; r._droppedCount = null;
    await roomSet(roomId, r);
  };

  // ── Bot: execute a full turn — tries Groq AI, falls back to rule-based ──
  const executeBotTurn = async (botName) => {
    const r = await roomGet(roomId);
    if (!r || r.roundOver || r.currentPlayerName !== botName) return;
    if (!r.players?.find(p => p.name === botName && p.isBot)) return;

    const hand = [...(r.hands[botName] || [])];
    if (!hand.length) return;

    const aPlayers = r.players.filter(p => !p.eliminated);
    const curIdx = r.currentPlayer % Math.max(aPlayers.length, 1);
    let skipCount = 0;
    const personality = getBotPersonality(botName);

    // ── Scripted tutorial bot — no AI, deterministic simple moves ──
    if (r.isTutorialGame) {
      const finalizeTutBot = async () => {
        r.currentPlayer = computeNext(curIdx, 0, aPlayers.length);
        r.currentPlayerName = aPlayers[r.currentPlayer]?.name;
        r.turnStartedAt = Date.now();
        r._awaitingDraw = null; r._pendingSkip = null; r._pendingPlayer = null; r._droppedCount = null;
        await roomSet(roomId, r);
      };
      // If 7-chain: always take the penalty draw (never counter, so user sees the mechanic)
      if ((r.sevenPenalty || 0) > 0) {
        const pen = r.sevenPenalty * 2;
        reshuffleIfNeeded(r);
        for (let i = 0; i < pen && r.drawPile.length > 0; i++) { hand.push(r.drawPile.shift()); reshuffleIfNeeded(r); }
        r.sevenPenalty = 0; r.lastDropRank = null; r.hands[botName] = hand;
        r.log = [`🤖 ${botName} drew ${pen} penalty cards 💀`, ...(r.log || []).slice(0, 14)];
        await finalizeTutBot(); return;
      }
      // Otherwise drop the highest-value card (not 7) + draw immediately in one step
      const candidates = hand.filter(c => c.rank !== "7").sort((a, b) => cardValue(b.rank) - cardValue(a.rank));
      const toDrop = candidates[0] || hand[0];
      hand.splice(hand.findIndex(c => c.id === toDrop.id), 1);
      r.discardPile = [toDrop, ...(r.discardPile || [])];
      r.lastDropRank = toDrop.rank; r._droppedCount = 1;
      reshuffleIfNeeded(r);
      if (r.drawPile.length > 0) hand.push(r.drawPile.shift());
      r.hands[botName] = hand;
      r.log = [`🤖 ${botName} dropped ${toDrop.rank}${toDrop.suit}`, ...(r.log || []).slice(0, 14)];
      await finalizeTutBot(); return;
    }

    // eslint-disable-next-line no-unused-vars
    void personality;

    // Shared helper: advance turn and persist to Firebase
    // fromAI=true appends ✨ to the latest log entry so players can see AI was used
    const finalizeTurn = async (sc = 0, fromAI = false) => {
      if (fromAI && r.log?.[0]) r.log[0] += " ✨";
      r.currentPlayer = computeNext(curIdx, sc, aPlayers.length);
      r.currentPlayerName = aPlayers[r.currentPlayer]?.name;
      r.turnStartedAt = Date.now();
      r._awaitingDraw = null;
      await roomSet(roomId, r);
    };

    // ── Ask Groq for the move ──
    let aiMove = null;
    try {
      const opponents = r.players
        .filter(p => !p.eliminated && p.name !== botName)
        .map(p => ({ name: p.name, handSize: (r.hands[p.name] || []).length, score: p.score }));
      const ctrl = new AbortController();
      const tid = setTimeout(() => ctrl.abort(), 3000);
      const resp = await fetch("/api/bot-move", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          hand: hand.map(c => ({ rank: c.rank, suit: c.suit, id: c.id })),
          jokerRank: r.jokerRank || null,
          lastDropRank: r.lastDropRank || null,
          sevenPenalty: r.sevenPenalty || 0,
          myScore: handScore(hand, r.jokerRank),
          opponents,
          myTotalScore: r.players.find(p => p.name === botName)?.score || 0,
          maxScore: r.maxScore || 25,
          discardTopRank: (r.discardPile || [])[0]?.rank || null,
        }),
        signal: ctrl.signal,
      });
      clearTimeout(tid);
      if (resp.ok) aiMove = (await resp.json()).move;
    } catch { /* timeout / network — fall through to rule-based */ }

    // ── Execute AI move ──
    if (aiMove?.action === "show") {
      let newPlayers = r.players.map(p => {
        if (p.eliminated) return p;
        const add = p.name === botName ? 0 : handScore(r.hands[p.name] || [], r.jokerRank);
        return { ...p, score: p.score + add, lastAdd: add };
      });
      newPlayers = newPlayers.map(p => ({ ...p, eliminated: p.eliminated || p.score >= r.maxScore }));
      const remaining = newPlayers.filter(p => !p.eliminated);
      const gameOver = remaining.length <= 1;
      const hostElim = newPlayers.find(p => p.name === r.host)?.eliminated;
      if (hostElim && remaining.length > 0) r.host = remaining.reduce((a, b) => a.score <= b.score ? a : b).name;
      r.players = newPlayers;
      r.showCaller = botName;
      r.roundOver = true; r.gameOver = gameOver;
      r.winner = gameOver ? (remaining[0]?.name || null) : null;
      const roundScores = {};
      r.players.forEach(p => { roundScores[p.name] = p.lastAdd ?? 0; });
      r.roundHistory = [...(r.roundHistory || []), { round: r.round, scores: roundScores }];
      const ms = handScore(hand, r.jokerRank);
      r.log = [ms === 0 ? `🤖 ${botName} called SHOW! 🎉 ✨` : `🤖 ${botName} called SHOW with ${ms}! 😈 ✨`, ...(r.log || []).slice(0, 14)];
      await roomSet(roomId, r);
      return;
    }

    if (aiMove?.action === "forward_sevens") {
      const sevens = hand.filter(c => c.rank === "7");
      if (sevens.length > 0) {
        sevens.forEach(s => hand.splice(hand.findIndex(c => c.id === s.id), 1));
        r.discardPile = [...sevens, ...(r.discardPile || [])];
        r.sevenPenalty = (r.sevenPenalty || 0) + sevens.length;
        r.lastDropRank = "7";
        if (!hand.length) { reshuffleIfNeeded(r); if (r.drawPile.length > 0) hand.push(r.drawPile.shift()); }
        r.hands[botName] = hand;
        r.log = [`🤖 ${botName} forwarded ${sevens.length} seven(s) 🔥`, ...(r.log || []).slice(0, 14)];
        await finalizeTurn(0, true); return;
      }
      aiMove = null; // sevens gone already — fall through
    }

    if (aiMove?.action === "tackle") {
      const tRank = aiMove.rank;
      const tCards = hand.filter(c => c.rank === tRank).slice(0, 3);
      if (tCards.length >= 3) {
        tCards.forEach(c => hand.splice(hand.findIndex(x => x.id === c.id), 1));
        r.discardPile = [...tCards, ...(r.discardPile || [])];
        r.sevenPenalty = 0; r.lastDropRank = tRank;
        reshuffleIfNeeded(r);
        if (r.drawPile.length > 0) hand.push(r.drawPile.shift());
        r.hands[botName] = hand;
        r.log = [`🤖 ${botName} tackled 7-chain with ${tRank}s 💪`, ...(r.log || []).slice(0, 14)];
        await finalizeTurn(0, true); return;
      }
      aiMove = null; // tackle invalid — fall through
    }

    if (aiMove?.action === "take_penalty") {
      const pen = (r.sevenPenalty || 0) * 2;
      reshuffleIfNeeded(r);
      for (let i = 0; i < pen && r.drawPile.length > 0; i++) { hand.push(r.drawPile.shift()); reshuffleIfNeeded(r); }
      r.sevenPenalty = 0; r.lastDropRank = null;
      r.hands[botName] = hand;
      r.log = [`🤖 ${botName} took ${pen} penalty cards`, ...(r.log || []).slice(0, 14)];
      await finalizeTurn(0, true); return;
    }

    if (aiMove?.action === "clash") {
      const ldr = r.lastDropRank;
      const clashCards = hand.filter(c => c.rank === ldr);
      if (clashCards.length > 0) {
        clashCards.forEach(c => hand.splice(hand.findIndex(x => x.id === c.id), 1));
        r.discardPile = [...clashCards, ...(r.discardPile || [])];
        r.lastDropRank = ldr;
        if (!hand.length) { reshuffleIfNeeded(r); if (r.drawPile.length > 0) hand.push(r.drawPile.shift()); }
        r.hands[botName] = hand;
        r.log = [`🤖 ${botName} clash-dropped ${clashCards.map(c => c.rank + c.suit).join(",")} ⚡`, ...(r.log || []).slice(0, 14)];
        await finalizeTurn(ldr === "J" ? clashCards.length : 0, true); return;
      }
      aiMove = null; // clash no longer valid — fall through
    }

    if (aiMove?.action === "drop") {
      const cid = aiMove.cardId;
      const cstr = aiMove.card;
      let di = cid ? hand.findIndex(c => c.id === cid) : -1;
      if (di === -1 && cstr) di = hand.findIndex(c => `${c.rank}${c.suit}` === cstr);
      if (di === -1) di = 0;
      const dropped = hand.splice(di, 1)[0];
      r.discardPile = [dropped, ...(r.discardPile || [])];
      r.lastDropRank = dropped.rank;
      if (dropped.rank === "7") {
        r.sevenPenalty = (r.sevenPenalty || 0) + 1;
        if (!hand.length) { reshuffleIfNeeded(r); if (r.drawPile.length > 0) hand.push(r.drawPile.shift()); }
      } else if (dropped.rank === "J") {
        skipCount = 1;
        if (!hand.length) { reshuffleIfNeeded(r); if (r.drawPile.length > 0) hand.push(r.drawPile.shift()); }
      } else {
        reshuffleIfNeeded(r);
        if (r.drawPile.length > 0) hand.push(r.drawPile.shift());
      }
      r.hands[botName] = hand;
      r.log = [`🤖 ${botName} dropped ${dropped.rank}${dropped.suit}`, ...(r.log || []).slice(0, 14)];
      await finalizeTurn(skipCount, true); return;
    }

    // ── Rule-based fallback (Groq unavailable or returned invalid action) ──

    // ── Call Show? (personality-aware: aggressive bots bluff-show at low counts) ──
    if (!(r.sevenPenalty || 0) && !r._awaitingDraw && botShouldCallShow(hand, r.jokerRank, r, botName, personality)) {
      let newPlayers = r.players.map(p => {
        if (p.eliminated) return p;
        const add = p.name === botName ? 0 : handScore(r.hands[p.name] || [], r.jokerRank);
        return { ...p, score: p.score + add, lastAdd: add };
      });
      newPlayers = newPlayers.map(p => ({ ...p, eliminated: p.eliminated || p.score >= r.maxScore }));
      const remaining = newPlayers.filter(p => !p.eliminated);
      const gameOver = remaining.length <= 1;
      const hostEliminated = newPlayers.find(p => p.name === r.host)?.eliminated;
      if (hostEliminated && remaining.length > 0)
        r.host = remaining.reduce((a, b) => a.score <= b.score ? a : b).name;
      r.players = newPlayers;
      r.showCaller = botName;
      r.roundOver = true;
      r.gameOver = gameOver;
      r.winner = gameOver ? (remaining[0]?.name || null) : null;
      const roundScores = {};
      r.players.forEach(p => { roundScores[p.name] = p.lastAdd != null ? p.lastAdd : 0; });
      r.roundHistory = [...(r.roundHistory || []), { round: r.round, scores: roundScores }];
      const myScore = handScore(hand, r.jokerRank);
      r.log = [myScore === 0 ? `🤖 ${botName} called SHOW! 🎉` : `🤖 ${botName} called SHOW with ${myScore}! 😈`, ...(r.log || []).slice(0, 14)];
      await roomSet(roomId, r);
      return;
    }

    // ── 7-penalty: smart counter decision ──
    if ((r.sevenPenalty || 0) > 0) {
      const sevens = hand.filter(c => c.rank === "7");
      const rankCounts = {};
      hand.forEach(c => { rankCounts[c.rank] = (rankCounts[c.rank] || 0) + 1; });
      const tackleRank = Object.keys(rankCounts).find(rk => rankCounts[rk] >= 3 && rk !== "7");
      const pen = r.sevenPenalty * 2;
      const myScore = handScore(hand, r.jokerRank);

      // Aggressive: always forward if possible. Others: forward if penalty is large or score is high.
      // If score is very low and penalty is small, taking cards might be acceptable.
      const preferForward = personality === "aggressive" || pen > 4 || myScore >= 12;

      if (sevens.length > 0 && (preferForward || !tackleRank)) {
        sevens.forEach(s => hand.splice(hand.findIndex(c => c.id === s.id), 1));
        r.discardPile = [...sevens, ...(r.discardPile || [])];
        r.sevenPenalty = (r.sevenPenalty || 0) + sevens.length;
        r.lastDropRank = "7";
        if (!hand.length) { reshuffleIfNeeded(r); if (r.drawPile.length > 0) hand.push(r.drawPile.shift()); }
        r.log = [`🤖 ${botName} forwarded ${sevens.length} seven${sevens.length > 1 ? "s" : ""}`, ...(r.log || []).slice(0, 14)];
      } else if (tackleRank) {
        const tackleCards = hand.filter(c => c.rank === tackleRank).slice(0, 3);
        tackleCards.forEach(c => hand.splice(hand.findIndex(x => x.id === c.id), 1));
        r.discardPile = [...tackleCards, ...(r.discardPile || [])];
        r.sevenPenalty = 0;
        r.lastDropRank = tackleRank;
        reshuffleIfNeeded(r);
        if (r.drawPile.length > 0) hand.push(r.drawPile.shift());
        r.log = [`🤖 ${botName} tackled 7-chain with ${tackleCards.map(c => c.rank + c.suit).join(",")}`, ...(r.log || []).slice(0, 14)];
      } else {
        reshuffleIfNeeded(r);
        for (let i = 0; i < pen && r.drawPile.length > 0; i++) { hand.push(r.drawPile.shift()); reshuffleIfNeeded(r); }
        r.sevenPenalty = 0;
        r.lastDropRank = null;
        r.log = [`🤖 ${botName} drew ${pen} penalty cards`, ...(r.log || []).slice(0, 14)];
      }
      r.hands[botName] = hand;
    } else {
      // ── Normal turn ──
      const lastDR = r.lastDropRank;
      const myScore = handScore(hand, r.jokerRank);

      // Smart clash: only clash when the card is worth dropping (high value or under pressure)
      // and it won't break up our only triple (our tackle shield).
      if (lastDR && lastDR !== "7" && lastDR !== "J") {
        const clashCards = hand.filter(c => c.rank === lastDR);
        if (clashCards.length > 0) {
          const rankCounts = {};
          hand.forEach(c => { rankCounts[c.rank] = (rankCounts[c.rank] || 0) + 1; });
          const breaksSoleTackle = rankCounts[lastDR] === 3 &&
            !Object.keys(rankCounts).some(rk => rk !== lastDR && rankCounts[rk] >= 3);
          const clashVal = cardValue(lastDR);
          const shouldClash = !breaksSoleTackle && (
            personality === "aggressive" ||
            clashVal >= 7 || myScore >= 20 ||
            (personality === "balanced" && clashVal >= 5)
          );
          if (shouldClash) {
            clashCards.forEach(c => hand.splice(hand.findIndex(x => x.id === c.id), 1));
            r.discardPile = [...clashCards, ...(r.discardPile || [])];
            r.lastDropRank = lastDR;
            if (!hand.length) { reshuffleIfNeeded(r); if (r.drawPile.length > 0) hand.push(r.drawPile.shift()); }
            r.hands[botName] = hand;
            r.log = [`🤖 ${botName} clash-dropped ${clashCards.map(c => c.rank + c.suit).join(",")} ⚡`, ...(r.log || []).slice(0, 14)];
            const clashSkip = lastDR === "J" ? clashCards.length : 0;
            await finalizeTurn(clashSkip); return;
          }
        }
      }

      // Smart drop: AI-scored card selection (keeps pairs/triples, dumps high singles)
      const dropped = botChooseDrop(hand, r.jokerRank, r, botName, personality);
      hand.splice(hand.findIndex(x => x.id === dropped.id), 1);
      r.discardPile = [dropped, ...(r.discardPile || [])];
      r.lastDropRank = dropped.rank;

      if (dropped.rank === "7") {
        r.sevenPenalty = (r.sevenPenalty || 0) + 1;
        if (!hand.length) { reshuffleIfNeeded(r); if (r.drawPile.length > 0) hand.push(r.drawPile.shift()); }
      } else if (dropped.rank === "J") {
        skipCount = 1;
        if (!hand.length) { reshuffleIfNeeded(r); if (r.drawPile.length > 0) hand.push(r.drawPile.shift()); }
      } else {
        reshuffleIfNeeded(r);
        if (r.drawPile.length > 0) hand.push(r.drawPile.shift());
      }
      r.hands[botName] = hand;
      r.log = [`🤖 ${botName} dropped ${dropped.rank}${dropped.suit}`, ...(r.log || []).slice(0, 14)];
    }

    await finalizeTurn(skipCount);
  };

  // ── Trigger bot turns (host only) ──
  useEffect(() => {
    if (!gs || gs.roundOver || gs.gameOver || gs.host !== myName) return;

    // Safety net: if a bot was left waiting to draw, resolve it
    if (gs._awaitingDraw) {
      const awaitingBot = (gs.players || []).find(p => p.name === gs._awaitingDraw && p.isBot);
      if (awaitingBot) {
        const t = setTimeout(() => botDrawFromPile(gs._awaitingDraw), 700);
        return () => clearTimeout(t);
      }
      return;
    }

    const aPlayers = (gs.players || []).filter(p => !p.eliminated);
    const curBot = aPlayers.find(p => p.name === gs.currentPlayerName && p.isBot);
    if (!curBot) return;

    const delay = botThinkTime(getBotPersonality(gs.currentPlayerName));
    const t = setTimeout(() => executeBotTurn(gs.currentPlayerName), delay);
    return () => clearTimeout(t);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gs?.currentPlayerName, gs?._awaitingDraw, gs?.roundOver, gs?.gameOver, gs?.turnStartedAt]);

  // ── Hit Show ──
  const hitShow = async () => {
    if (myCount > 5) { flash(`Your count is ${myCount}. Need ≤ 5 to Show!`); return; }
    SFX.show(); haptic('Heavy');
    const r = await roomGet(roomId);
    if (!r || r.roundOver) return;
    const myC = handScore(r.hands[myName] || [], r.jokerRank);
    const others = r.players.filter(p => !p.eliminated && p.name !== myName);
    // Wrong show if someone has equal OR less count — EXCEPT when caller's count is 0
    // (0 is the minimum possible, so equal at 0 is not a wrong show)
    const someoneBetter = others.some(p => {
      const theirCount = handScore(r.hands[p.name] || [], r.jokerRank);
      return myC === 0 ? theirCount < myC : theirCount <= myC;
    });
    let newPlayers = r.players.map(p => {
      if (p.eliminated) return p;
      const add = p.name === myName ? (someoneBetter ? 50 : 0) : handScore(r.hands[p.name] || [], r.jokerRank);
      return { ...p, score: p.score + add, lastAdd: add };
    });
    newPlayers = newPlayers.map(p => ({ ...p, eliminated: p.eliminated || p.score >= r.maxScore }));
    const remaining = newPlayers.filter(p => !p.eliminated);
    const gameOver = remaining.length <= 1;

    // ── Host transfer: if current host is eliminated, give host to lowest-score remaining player ──
    const hostEliminated = newPlayers.find(p => p.name === r.host)?.eliminated;
    if (hostEliminated && remaining.length > 0) {
      const newHost = remaining.reduce((a, b) => a.score <= b.score ? a : b);
      r.host = newHost.name;
    }

    r.players = newPlayers;
    r.showCaller = myName;
    r.roundOver = true;
    r.gameOver = gameOver;
    r.winner = gameOver ? (remaining[0]?.name || null) : null;

    // ── Save round scores into roundHistory ──
    const roundScores = {};
    r.players.forEach(p => { roundScores[p.name] = p.lastAdd != null ? p.lastAdd : 0; });
    r.roundHistory = [...(r.roundHistory || []), { round: r.round, scores: roundScores }];

    r.log = [`${myName} hit SHOW with count ${myC}${someoneBetter ? " — +50 penalty (someone had ≤ count)!" : " 🎉"}`, ...(r.log || []).slice(0, 14)];
    await roomSet(roomId, r);
  };

  // ── Next Round — build completely fresh state to clear all flags for all clients ──
  const nextRound = async () => {
    const r = await roomGet(roomId);
    if (!r) return;
    const active = r.players.filter(p => !p.eliminated);
    if (active.length <= 1) return;
    const minCards = active.length * 7 + 10;
    const setsNeeded = Math.max(r.numSets, Math.ceil(minCards / 52));
    let deck = shuffle(buildDeck(setsNeeded));
    const hands = {};
    for (const p of active) hands[p.name] = deck.splice(0, 7);
    let candidates = deck.filter(c => c.rank !== "J" && c.rank !== "7");
    if (candidates.length === 0) candidates = [...deck];
    const jc = candidates[Math.floor(Math.random() * candidates.length)];
    deck.splice(deck.findIndex(c => c.id === jc.id), 1);
    const newRound = (r.round || 1) + 1;

    // ── Circular start: next round starts with the next active player ──
    const prevStartIdx = r.roundStartPlayerIdx || 0;
    const newStartIdx = (prevStartIdx + 1) % active.length;
    const startingPlayer = active[newStartIdx];

    const nextState = {
      code: r.code, host: r.host, maxPlayers: r.maxPlayers,
      numSets: r.numSets, maxScore: r.maxScore, phase: "playing",
      players: r.players.map(p => ({ name: p.name, score: p.score, eliminated: p.eliminated, ...(p.isBot && { isBot: true }) })),
      hands, drawPile: deck, discardPile: [],
      jokerRank: jc.rank, jokerSuit: jc.suit,
      currentPlayer: newStartIdx,
      currentPlayerName: startingPlayer?.name,
      roundStartPlayerIdx: newStartIdx,
      turnStartedAt: Date.now(),
      sevenPenalty: 0, lastDropRank: null,
      round: newRound, showCaller: null,
      roundOver: false, gameOver: false, winner: null,
      roundHistory: r.roundHistory || [],   // carry history forward
      afkCounts: r.afkCounts || {},          // carry AFK counts — whole game, never reset
      log: [`Round ${newRound} started! ${startingPlayer?.name} goes first · Joker: ${jc.rank}${jc.suit} = 0 pts`],
    };
    await roomSet(roomId, nextState);
    // Firebase listener fires setGs for all clients automatically
  };

  // ── Derived UI values ──
  const selectedCards = selected.map(i => orderedHand[i]).filter(Boolean);
  const selectedRank = selectedCards[0]?.rank;
  const isClashDrop = !!(lastDropRank && selectedRank === lastDropRank && selectedRank !== "7" && selectedRank !== "J");
  const counterValid = penaltyActive && isValidSevenCounter(selectedCards);

  // Drop button label
  const dropLabel = (() => {
    if (!selected.length) return "";
    if (penaltyActive) {
      if (selectedRank === "7") return `FORWARD ${selected.length} SEVEN${selected.length > 1 ? "S" : ""} ⚡`;
      if (selected.length > 2) return `TACKLE WITH ${selected.length} CARDS 🛡️`;
      return "NOT A VALID COUNTER";
    }
    const willDraw = selected.length <= 2 && selectedRank !== "J" && selectedRank !== "7" && !isClashDrop;
    return `DROP ${selected.length} ${selected.length > 1 ? "CARDS" : "CARD"}${willDraw ? " → CHOOSE DRAW" : ""}${isClashDrop ? " ⚡ CLASH" : ""}`;
  })();

  // ── Sort handler ──
  const sortHand = (dir) => {
    const jokerVal = 0;
    const indices = myHand.map((_, i) => i);
    indices.sort((a, b) => {
      const va = myHand[a].rank === jokerRank ? jokerVal : cardValue(myHand[a].rank);
      const vb = myHand[b].rank === jokerRank ? jokerVal : cardValue(myHand[b].rank);
      return dir === "asc" ? va - vb : vb - va;
    });
    setHandOrder(indices);
    setSelected([]); // clear selection on sort
  };

  // Instruction hint
  const hintText = (() => {
    if (!isMyTurn && !pendingDraw) return `Waiting for ${currentPlayerName}…`;
    if (pendingDraw) return "Cards dropped! Now choose: draw from pile OR take from discard.";
    if (penaltyActive) {
      if (!selected.length) return `7-chain active! Select 7s to forward OR 3+ same-rank cards to tackle. Or "Draw ${sevenPenalty * 2}".`;
      if (counterValid) return `Valid counter! Click DROP to play it.`;
      return `Invalid counter — need 7s or 3+ same-rank cards. Select again or Draw.`;
    }
    if (lastDropRank && !selected.length) return `⚡ Clash available! Drop ${lastDropRank}s to skip drawing.`;
    if (!selected.length) return "Your turn! Select cards to drop. If draw needed, you'll choose draw pile or discard.";
    return `Dropping: ${selectedCards.map(c => c.rank + c.suit).join(", ")}${isClashDrop ? " (CLASH — no draw!)" : ""}`;
  })();

  // ── Round/Game over ──
  if (gs.roundOver || gs.gameOver) {
    return <RoundOver gs={gs} myName={myName} jokerRank={jokerRank} onNextRound={nextRound} isHost={gs.host === myName} isPremium={isPremium} />;
  }

  const joinVoiceAndFlag = async () => {
    await joinVoice();
    await set(ref(db, `rooms/${roomId}/voice/${myName}`), true);
  };
  const leaveVoiceAndFlag = async () => {
    await leaveVoice();
    await set(ref(db, `rooms/${roomId}/voice/${myName}`), false);
  };

  const sendReaction = async (emoji) => {
    await set(ref(db, `rooms/${roomId}/reactions/${myName}`), { emoji, t: Date.now() });
    SFX.reaction();
    setShowReactionPicker(false);
    setTimeout(async () => {
      try { await remove(ref(db, `rooms/${roomId}/reactions/${myName}`)); } catch {}
    }, 4000);
  };

  return (
    <div className="game-wrap">
      {/* Top bar */}
      <div className="top-bar">
        <div className="tb-left">
          <span className="tb-room">#{roomId}</span>
          <span className="tb-round">Round {gs.round || 1}</span>
        </div>
        <div className="tb-center">
          <div className="joker-info">JOKER: <b>{gs.jokerRank}{gs.jokerSuit}</b> = 0</div>
          <div className={`tb-cur-player ${isMyTurn ? "tb-cur-me" : ""}`}>▶ {isMyTurn ? "Your Turn" : `${currentPlayerName}'s Turn`}</div>
        </div>
        <div className="tb-timer">
          <span className={`timer-ring ${timeLeft <= 10 ? "timer-urgent" : timeLeft <= 20 ? "timer-warn" : ""}`}>
            {isMyTurn && !gs.roundOver ? `⏱ ${timeLeft}s` : ""}
          </span>
        </div>
        <div className="tb-right">
          <span className="tb-score">My Score: <b>{myScore}</b><span className="tb-maxscore"> / {gs.maxScore}</span></span>
          <button className="scores-icon-btn" onClick={() => setShowScoreBoard(true)} title="Round Scores">📊</button>
        </div>
      </div>

      {/* Timer progress bar — thin strip below top bar */}
      <div className="timer-bar-track">
        <div
          className={`timer-bar ${isMyTurn && !gs.roundOver ? (timeLeft <= 10 ? "timer-bar-urgent" : timeLeft <= 20 ? "timer-bar-warn" : "timer-bar-ok") : "timer-bar-idle"}`}
          style={{ width: isMyTurn && !gs.roundOver ? `${(timeLeft / 60) * 100}%` : "100%" }}
        />
      </div>

      {/* Opponents — 2-column grid on mobile, horizontal scroll on desktop */}
      <div className={`others-row ${tutStep !== null && TUT_GAME_STEPS[tutStep]?.target === "opp" ? "tut-focused" : ""}`}>
        {activePlayers.filter(p => p.name !== myName).map((p, i) => {
          const isCurrent = p.name === currentPlayerName;
          const oppHand = gs.hands?.[p.name] || [];
          const isHostMe = gs.host === myName;
          const pScore = gs.players?.find(x => x.name === p.name)?.score ?? 0;
          const scorePct = Math.min(100, (pScore / (gs.maxScore || 200)) * 100);
          const isCritical = scorePct >= 90;
          const isDanger = scorePct >= 75;
          return (
            <div key={i} className={`opp-chip ${isCurrent ? "opp-chip-active" : ""} ${p.eliminated ? "opp-chip-elim" : ""} ${isCritical ? "opp-chip-critical" : isDanger ? "opp-chip-danger" : ""}`}>
              {isCurrent && !gs.roundOver && (
                <TimerBorder pct={(timeLeft / 60) * 100} borderR={10} sw={3} />
              )}
              <div className="opp-chip-top">
                <span className="opp-chip-name">{isCurrent ? "▶ " : ""}{p.name}{p.isBot ? " 🤖" : ""}</span>
                {isHostMe && !p.eliminated && (
                  <button className="kick-game-btn" onClick={() => setKickConfirm(p.name)} title={`Remove ${p.name}`}>✕</button>
                )}
              </div>
              <div className="opp-chip-stats">
                <span className="opp-chip-cards">🃏 {oppHand.length}</span>
                <VoiceIndicator playerName={p.name} speakingUsers={speakingUsers} voiceUsers={voiceUsers} />
                <span className="opp-chip-score">{pScore} pts</span>
                {(() => { const afkL = 5 - (gs.afkCounts?.[p.name] || 0); return <span className={`afk-badge ${afkL <= 1 ? "afk-danger" : afkL <= 2 ? "afk-warn" : ""}`}>❤️{afkL}</span>; })()}
              </div>
              {/* Score progress bar */}
              <div className="opp-score-bar-track">
                <div className={`opp-score-bar ${isCritical ? "bar-critical" : isDanger ? "bar-danger" : "bar-normal"}`} style={{ width: `${scorePct}%` }} />
              </div>
            </div>
          );
        })}
      </div>

      {/* Table */}
      <div className={`table-center ${tutStep !== null && TUT_GAME_STEPS[tutStep]?.target === "table" ? "tut-focused" : ""}`}>
        {/* Current player indicator — above the pile box */}
        {!gs.roundOver && (
          <div className="current-turn-banner">
            <span className={`ctb-name ${isMyTurn ? "ctb-me" : "ctb-other"}`}>
              {isMyTurn ? "Your Turn!" : `${currentPlayerName}'s Turn`}
            </span>
          </div>
        )}
        <div className="felt-surface">
          {/* Joker card */}
          <div className="felt-group">
            <div className="felt-label">JOKER (0 pts)</div>
            <div className="card card-sm" style={{background:"#fffef9",border:"2px solid gold",position:"relative"}}>
              <span className="corner tl" style={{color:isRed(gs.jokerSuit)?"#c0392b":"#1a1a1a"}}><b>{gs.jokerRank}</b><span>{gs.jokerSuit}</span></span>
              <span className="mid-suit" style={{color:isRed(gs.jokerSuit)?"#c0392b":"#1a1a1a",opacity:0.15}}>{gs.jokerSuit}</span>
              <span className="corner br" style={{color:isRed(gs.jokerSuit)?"#c0392b":"#1a1a1a"}}><b>{gs.jokerRank}</b><span>{gs.jokerSuit}</span></span>
              <span style={{position:"absolute",top:-8,right:-8,background:"gold",borderRadius:"50%",width:18,height:18,display:"flex",alignItems:"center",justifyContent:"center",fontSize:10,color:"#082e1a",fontWeight:700}}>★</span>
            </div>
          </div>
          {/* Draw pile — clickable when player needs to draw after dropping */}
          <div className="felt-group">
            <div className="felt-label">DRAW ({gs.drawPile?.length || 0})</div>
            <div
              className={`card card-sm back ${pendingDraw ? "draw-pick tap" : ""}`}
              onClick={pendingDraw ? drawFromPile : undefined}
              title={pendingDraw ? "Draw from pile" : ""}
            >
              <div className="back-pat" />
            </div>
          </div>
          {/* Discard pile — shows top card; during pendingDraw highlights previous player's card */}
          <div className={`felt-group ${dragActive && dragActive.dy < -70 ? "felt-drop-active" : ""}`}>
            <div className="felt-label">
              DISCARD {isMyTurn && lastDropRank && !penaltyActive && !pendingDraw ? <span className="clash-badge">⚡ CLASH</span> : ""}
            </div>
            {gs.discardPile?.length > 0 ? (() => {
              const topCard = gs.discardPile[0]; // most recently dropped card
              const prevIdx = gs._droppedCount || 1; // index of the previous player's card
              const prevCard = pendingDraw ? gs.discardPile[prevIdx] : null;
              const canDrawFromDiscard = pendingDraw && prevCard && prevCard.rank !== "J" && prevCard.rank !== "7";
              return (
                <div style={{display:"flex",flexDirection:"column",alignItems:"center",gap:4}}>
                  <div className={`card card-sm ${isRed(topCard.suit) ? "red" : "blk"} ${isMyTurn && lastDropRank && !penaltyActive && !pendingDraw ? "clash-glow" : ""}`}>
                    <span className="corner tl"><b>{topCard.rank}</b><span>{topCard.suit}</span></span>
                    <span className="mid-suit">{topCard.suit}</span>
                    <span className="corner br"><b>{topCard.rank}</b><span>{topCard.suit}</span></span>
                  </div>
                  {pendingDraw && prevCard && (
                    <div
                      className={`card card-sm ${isRed(prevCard.suit) ? "red" : "blk"} ${canDrawFromDiscard ? "discard-pick tap" : ""}`}
                      style={{marginTop:-30,boxShadow:canDrawFromDiscard?"0 0 0 2px #3498db":"none"}}
                      onClick={canDrawFromDiscard ? drawFromDiscard : undefined}
                      title={canDrawFromDiscard ? `Take ${prevCard.rank}${prevCard.suit}` : ""}
                    >
                      <span className="corner tl"><b>{prevCard.rank}</b><span>{prevCard.suit}</span></span>
                      <span className="mid-suit">{prevCard.suit}</span>
                      <span className="corner br"><b>{prevCard.rank}</b><span>{prevCard.suit}</span></span>
                    </div>
                  )}
                  {pendingDraw && prevCard && (prevCard.rank === "J" || prevCard.rank === "7") && (
                    <span style={{fontSize:9,color:"rgba(231,76,60,0.8)",marginTop:2}}>Can't take J/7</span>
                  )}
                </div>
              );
            })() : <div className="empty-pile">Empty</div>}
          </div>
        </div>


        {/* Draw choice banner — shown after dropping when draw is needed */}
        {pendingDraw && (() => {
          // Previous player's card is at [_droppedCount] — after current player's dropped cards
          const prevIdx = gs._droppedCount || 1;
          const prevCard = gs.discardPile?.[prevIdx];
          const canTakePrev = prevCard && prevCard.rank !== "J" && prevCard.rank !== "7";
          return (
            <div className="draw-choice-banner">
              🃏 Choose where to draw from:
              <button className="dcb-btn pile-btn" onClick={drawFromPile}>
                Draw Pile ({gs.drawPile?.length || 0})
              </button>
              {canTakePrev && (
                <button className="dcb-btn discard-btn" onClick={drawFromDiscard}>
                  Take {prevCard.rank}{prevCard.suit} from Discard
                </button>
              )}
            </div>
          );
        })()}

        {/* 7-chain overlay — prominent when active */}
        {sevenPenalty > 0 && (
          <div className={`seven-overlay ${isMyTurn ? "seven-overlay-me" : ""}`}>
            <div className="seven-overlay-inner">
              <div className="seven-chain-trail">
                {Array.from({ length: Math.min(sevenPenalty, 8) }, (_, i) => (
                  <span key={i} className="chain-seven-pip">7</span>
                ))}
                {sevenPenalty > 8 && <span className="chain-more-pip">+{sevenPenalty - 8}</span>}
              </div>
              <div className="seven-penalty-count">💀 Draw {sevenPenalty * 2}</div>
              <div className="seven-desc">
                {isMyTurn
                  ? "Drop 7s to forward · 3+ same-rank to tackle · or take the draw"
                  : `${currentPlayerName} must counter or draw ${sevenPenalty * 2} cards`}
              </div>
            </div>
          </div>
        )}

        {/* Log */}
        <div className="log-box">
          {(gs.log || []).slice(0, 4).map((l, i) => (
            <div key={i} className="log-line" style={{opacity: 1 - i * 0.22}}>{l}</div>
          ))}
        </div>
      </div>

      {/* My hand */}
      <div className={`my-area ${isEliminated ? "elim" : ""} ${isMyTurn && !gs.roundOver ? (timeLeft <= 10 ? "my-area-urgent" : timeLeft <= 20 ? "my-area-warn" : "my-area-active") : ""}`}>
        {isEliminated ? (
          <div className="elim-msg">You've been eliminated. Spectating…</div>
        ) : (
          <>
            <div className="my-header">
              <div className="my-info">
                <span className="my-name">{myName}</span>
                <span className={`my-count ${myCount <= 5 ? "low-count" : ""}`}>Count: {myCount}</span>
                <VoiceIndicator playerName={myName} speakingUsers={speakingUsers} voiceUsers={voiceUsers} />
                {(() => { const myLives = 5 - (gs.afkCounts?.[myName] || 0); return <span className={`afk-badge ${myLives <= 1 ? "afk-danger" : myLives <= 2 ? "afk-warn" : ""}`}>❤️{myLives}</span>; })()}
              </div>
              <div className={`my-actions ${tutStep !== null && TUT_GAME_STEPS[tutStep]?.target === "actions" ? "tut-focused" : ""}`}>
                {/* Penalty button — always shown when 7-chain active and it's your turn */}
                {isMyTurn && penaltyActive && (
                  <button className="act-btn penalty-btn" onClick={takePenalty}>
                    Draw {sevenPenalty * 2} Cards
                  </button>
                )}
                {/* Drop button — shown when cards selected on your turn.
                    During penalty, button is disabled if selection is not a valid counter. */}
                {isMyTurn && selected.length > 0 && (
                  <button
                    className={`act-btn ${
                      penaltyActive
                        ? counterValid ? "counter-btn" : "invalid-btn"
                        : "drop-btn"
                    }`}
                    onClick={doAction}
                    disabled={penaltyActive && !counterValid}
                  >
                    {dropLabel}
                  </button>
                )}
                {/* Show button — only on your turn, count ≤5, not during pending draw, not during 7-chain */}
                {isMyTurn && myCount <= 5 && !gs.roundOver
                  && !pendingDraw && gs._awaitingDraw !== myName
                  && lastDropRank !== "7" && !penaltyActive && (
                  <button className="act-btn show-btn" onClick={hitShow}>HIT SHOW 🎯</button>
                )}
                {/* Rewarded ad + Remove Ads — APK only (ads don't work in browser) */}
                {IS_NATIVE && !isPremium && (() => {
                  const myLives = 5 - (gs.afkCounts?.[myName] || 0);
                  return myLives <= 2 && myLives > 0 && !gs.roundOver && (
                    <button className="act-btn ad-life-btn" onClick={() => showRewarded(async () => {
                      const r = await roomGet(roomId);
                      if (!r) return;
                      const counts = { ...(r.afkCounts || {}) };
                      counts[myName] = Math.max(0, (counts[myName] || 0) - 1);
                      r.afkCounts = counts;
                      r.log = [`❤️ ${myName} watched an ad and got a life back!`, ...(r.log || []).slice(0, 14)];
                      await roomSet(roomId, r);
                    })}>📺 Watch Ad → +1 Life</button>
                  );
                })()}
                {IS_NATIVE && !isPremium && (
                  <button className="act-btn sub-btn" onClick={() => setShowSubModal(true)}>⭐ Remove Ads</button>
                )}
              </div>
            </div>

            {/* Action hint chips */}
            <div className="hint-chips">
              {!isMyTurn && !pendingDraw && (
                <span className="hint-chip hint-wait">⏳ {currentPlayerName}'s turn</span>
              )}
              {isMyTurn && !penaltyActive && !pendingDraw && lastDropRank
                && lastDropRank !== "7" && lastDropRank !== "J"
                && myHand.some(c => c.rank === lastDropRank)
                && !selected.length && (
                <span className="hint-chip hint-clash">⚡ Clash {lastDropRank}s available</span>
              )}
              {isMyTurn && myCount <= 5 && !penaltyActive && !pendingDraw && !gs.roundOver && lastDropRank !== "7" && (
                <span className="hint-chip hint-show">🎯 SHOW available!</span>
              )}
              {isMyTurn && penaltyActive && (
                <span className="hint-chip hint-seven">🔥 7-Chain — counter or draw!</span>
              )}
              {isMyTurn && !penaltyActive && !pendingDraw && !selected.length && (
                <span className="hint-chip hint-turn">Your turn — select cards to drop</span>
              )}
              {pendingDraw && (
                <span className="hint-chip hint-draw">🃏 Choose draw source</span>
              )}
            </div>

            <div className="wait-turn-row">
              <span className="wait-turn">{hintText}</span>
              {/* Sort buttons */}
              {!pendingDraw && (
                <span className="sort-btns">
                  <button className="sort-btn" onClick={() => sortHand("asc")} title="Sort low to high">↑</button>
                  <button className="sort-btn" onClick={() => sortHand("desc")} title="Sort high to low">↓</button>
                </span>
              )}
              <VoiceMicButton
                joined={voiceJoined}
                muted={voiceMuted}
                onJoin={joinVoiceAndFlag}
                onLeave={leaveVoiceAndFlag}
                onToggleMute={toggleVoiceMute}
                error={voiceError}
              />
            </div>

            <div className={`hand-row ${pendingDraw ? "hand-locked" : ""} ${tutStep !== null && TUT_GAME_STEPS[tutStep]?.target === "hand" ? "tut-focused" : ""}`}>
              {orderedHand.map((card, displayIdx) => {
                const isSelected = selected.includes(displayIdx);
                const canClash = !pendingDraw && isMyTurn && !penaltyActive && lastDropRank
                  && card.rank === lastDropRank && card.rank !== "7" && card.rank !== "J";
                const canCounter = !pendingDraw && isMyTurn && penaltyActive && card.rank === "7";
                const isDragging = dragActive?.idx === displayIdx;
                const dragDy = isDragging ? Math.max(dragActive.dy, -120) : 0;
                const isReadyToDrop = isDragging && dragActive.dy < -70;
                return (
                  <div
                    key={card.id}
                    className={`card-wrap ${canClash ? "clash-highlight" : ""} ${canCounter ? "counter-highlight" : ""} ${isDragging ? "card-drag-lift" : ""} ${isReadyToDrop ? "card-drag-ready" : ""}`}
                    style={{
                      transform: isDragging
                        ? `translateY(${dragDy}px) scale(1.08)`
                        : isSelected ? "translateY(-8px)" : "none",
                      zIndex: isDragging ? orderedHand.length + 20 : isSelected ? orderedHand.length + 10 : displayIdx + 1,
                      transition: isDragging ? "none" : "transform 0.15s ease",
                    }}
                    onTouchStart={isMyTurn && !pendingDraw ? (e) => {
                      const t = e.touches[0];
                      dragStateRef.current = { idx: displayIdx, startY: t.clientY, startX: t.clientX, moved: false };
                    } : undefined}
                    onTouchMove={isMyTurn && !pendingDraw ? (e) => {
                      const d = dragStateRef.current;
                      if (!d || d.idx !== displayIdx) return;
                      const t = e.touches[0];
                      const dy = t.clientY - d.startY;
                      const dx = Math.abs(t.clientX - d.startX);
                      if (dy < -20 && dx < 60) {
                        e.preventDefault();
                        d.moved = true;
                        setDragActive({ idx: displayIdx, dy });
                      } else if (dy > 10) {
                        dragStateRef.current = null;
                        setDragActive(null);
                      }
                    } : undefined}
                    onTouchEnd={isMyTurn && !pendingDraw ? (e) => {
                      const d = dragStateRef.current;
                      const da = dragActive;
                      dragStateRef.current = null;
                      setDragActive(null);
                      if (d?.moved && da && da.idx === displayIdx && da.dy < -70) {
                        // Drag committed — drop this card
                        e.preventDefault();
                        selOverrideRef.current = [displayIdx];
                        doAction();
                      } else if (!d?.moved) {
                        // Pure tap — select/deselect, block synthetic click
                        e.preventDefault();
                        toggleSelect(displayIdx);
                      }
                      // else: drag started but not far enough — no action, let it cancel
                    } : undefined}
                    onClick={isMyTurn && !pendingDraw ? () => toggleSelect(displayIdx) : undefined}
                  >
                    <CardFace
                      card={card}
                      selected={isSelected}
                      onClick={undefined}
                      isJoker={card.rank === jokerRank}
                      isNew={newCardIds.has(card.id)}
                    />
                    {isReadyToDrop && <div className="drag-drop-hint">Release!</div>}
                    {canClash && !isDragging && <span className="card-tip clash-tip">⚡</span>}
                    {canCounter && !isDragging && <span className="card-tip counter-tip">🛡</span>}
                  </div>
                );
              })}
            </div>
            {/* Reaction bar */}
            <div className="reaction-row">
              <button className="reaction-toggle" onClick={() => setShowReactionPicker(p => !p)} title="React">😄</button>
              {showReactionPicker && (
                <>
                  {["😮","😂","💀","🔥","🎯","😡","👏","🤩"].map(e => (
                    <button key={e} className="reaction-btn" onClick={() => sendReaction(e)}>{e}</button>
                  ))}
                  <input
                    ref={emojiInputRef}
                    type="text"
                    className="emoji-kbd-input"
                    placeholder="+"
                    maxLength={4}
                    onChange={e => {
                      const val = e.target.value.trim();
                      if (val) { sendReaction(val.slice(-2) || val); e.target.value = ""; }
                    }}
                  />
                </>
              )}
            </div>
            <ChatInline messages={messages} myName={myName} sendMessage={sendMessage} />
            {/* My score bar — thin strip at bottom of my-area */}
            {(() => {
              const myScorePct = Math.min(100, (myScore / (gs.maxScore || 200)) * 100);
              const myIsCritical = myScorePct >= 90;
              const myIsDanger = myScorePct >= 75;
              return (
                <div className={`my-score-bar-track ${tutStep !== null && TUT_GAME_STEPS[tutStep]?.target === "score-bar" ? "tut-focused" : ""}`}>
                  <div className={`opp-score-bar ${myIsCritical ? "bar-critical" : myIsDanger ? "bar-danger" : "bar-normal"}`} style={{ width: `${myScorePct}%` }} />
                </div>
              );
            })()}
          </>
        )}
      </div>

      {/* Scores strip — compact score view, no names or lives (shown at top) */}
      <div className="scores-strip">
        {(gs.players || []).map((p, i) => {
          const isCur = p.name === currentPlayerName;
          const isMe = p.name === myName;
          return (
            <div key={i} style={{position:"relative"}} className={`score-chip ${p.eliminated ? "elim-chip" : ""} ${isCur ? "active-chip" : ""}`}>
              {isCur && isMe && !gs.roundOver && (
                <TimerBorder pct={(timeLeft / 60) * 100} borderR={14} sw={3} />
              )}
              <span className="sc-label">{isMe ? "Me" : p.name.slice(0,4)}</span>
              <span className="sc">{p.score}</span>
            </div>
          );
        })}
      </div>

      {/* Floating emoji reactions */}
      {reactions.length > 0 && (
        <div className="floating-reactions">
          {reactions.map(r => (
            <div key={r.id} className="floating-reaction">
              <span className="fr-emoji">{r.emoji}</span>
              <span className="fr-name">{r.from}</span>
            </div>
          ))}
        </div>
      )}

      {flashMsg && <div className="flash-msg">{flashMsg}</div>}

      {/* ── Kick confirmation popup ── */}
      {kickConfirm && (
        <div className="kick-confirm-overlay" onClick={() => setKickConfirm(null)}>
          <div className="kick-confirm-box" onClick={e => e.stopPropagation()}>
            <div className="kick-confirm-title">Remove Player</div>
            <div className="kick-confirm-msg">Remove <b>{kickConfirm}</b> from the game?</div>
            <div className="kick-confirm-btns">
              <button className="kick-confirm-cancel" onClick={() => setKickConfirm(null)}>Cancel</button>
              <button className="kick-confirm-yes" onClick={() => { kickPlayer(kickConfirm); setKickConfirm(null); }}>Remove</button>
            </div>
          </div>
        </div>
      )}

      {/* ── In-game Tutorial overlay ── */}
      {isTutorial && tutStep !== null && TUT_GAME_STEPS[tutStep] && (() => {
        const step = TUT_GAME_STEPS[tutStep];
        return (
          <>
            <div className="tut-game-overlay" />
            <div className="tut-game-box">
              <div className="tut-game-progress">
                {TUT_GAME_STEPS.map((_, i) => (
                  <div key={i} className={`tut-game-dot ${i === tutStep ? "tg-dot-active" : i < tutStep ? "tg-dot-done" : ""}`} />
                ))}
              </div>
              <div className="tut-game-msg">{step.msg}</div>
              <div className="tut-game-sub">{step.sub}</div>
              {step.waitFor === "select" && isMyTurn && (
                <div className="tut-action-hint tut-bounce">☝️ Tap a card below!</div>
              )}
              {step.waitFor === "select" && !isMyTurn && (
                <div className="tut-action-hint">⏳ Waiting for your turn…</div>
              )}
              {step.waitFor === "drop" && isMyTurn && selected.length > 0 && (
                <div className="tut-action-hint tut-bounce">👆 Tap the DROP button!</div>
              )}
              {step.waitFor === "drop" && (!isMyTurn || !selected.length) && (
                <div className="tut-action-hint">⏳ Select a card, then tap DROP…</div>
              )}
              {step.waitFor === "draw" && pendingDraw && (
                <div className="tut-action-hint tut-bounce">👆 Choose a draw source above!</div>
              )}
              {step.waitFor === "draw" && !pendingDraw && (
                <div className="tut-action-hint">⏳ Drop a card first to unlock drawing…</div>
              )}
              {step.auto && !step.waitFor && !step.done && (
                <button className="tut-game-skip" onClick={() => { clearTimeout(tutTimerRef.current); setTutStep(s => s + 1); }}>Skip →</button>
              )}
              {step.done && (
                <button className="tut-game-done" onClick={() => setTutStep(null)}>Exit Tutorial 🏠</button>
              )}
              <div className="tut-game-counter">{tutStep + 1} / {TUT_GAME_STEPS.length}</div>
            </div>
          </>
        );
      })()}

      {/* ── Scoreboard Modal ── */}
      {showScoreBoard && (() => {
        const history = gs.roundHistory || [];
        const allPlayers = gs.players || [];
        const totalRounds = history.length;
        return (
          <div className="sb-overlay" onClick={() => setShowScoreBoard(false)}>
            <div className="sb-modal" onClick={e => e.stopPropagation()}>
              <div className="sb-header">
                <span className="sb-title">📊 Round Scores</span>
                <button className="sb-close" onClick={() => setShowScoreBoard(false)}>✕</button>
              </div>
              {totalRounds === 0 ? (
                <div className="sb-empty">No rounds completed yet</div>
              ) : (
                <div className="sb-scroll">
                  <table className="sb-table">
                    <thead>
                      <tr>
                        <th className="sb-th-round">Round</th>
                        {allPlayers.map(p => (
                          <th key={p.name} className={p.eliminated ? "sb-th-elim" : ""}>{p.name}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {history.map((row, i) => (
                        <tr key={i} className={i % 2 === 0 ? "sb-row-even" : ""}>
                          <td className="sb-td-round">R{row.round}</td>
                          {allPlayers.map(p => {
                            const val = row.scores?.[p.name];
                            return (
                              <td key={p.name} className={val === 50 ? "sb-penalty" : val === 0 ? "sb-zero" : ""}>
                                {val != null ? (val > 0 ? `+${val}` : "0") : "—"}
                              </td>
                            );
                          })}
                        </tr>
                      ))}
                      {/* Total row */}
                      <tr className="sb-total-row">
                        <td className="sb-td-round">Total</td>
                        {allPlayers.map(p => (
                          <td key={p.name} className={p.eliminated ? "sb-td-elim" : "sb-td-total"}>
                            {p.score}
                          </td>
                        ))}
                      </tr>
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        );
      })()}
    </div>
  );
}

// ─── Round Over ───────────────────────────────────────────────────────────────
function RoundOver({ gs, myName, jokerRank, onNextRound, isHost, isPremium }) {
  const active = (gs.players || []).filter(p => !p.eliminated);
  const [countdown, setCountdown] = useState(10);
  const [started, setStarted] = useState(false);
  const [showReplay, setShowReplay] = useState(false);

  // Show interstitial ad at start of each round-over screen (skipped for subscribers)
  useEffect(() => {
    showInterstitial(isPremium);
  }, [gs.round, isPremium]); // eslint-disable-line react-hooks/exhaustive-deps

  // Auto-start next round countdown (only host triggers the actual call to avoid duplicates)
  useEffect(() => {
    if (gs.gameOver) return; // no countdown on game over
    setCountdown(10);
    setStarted(false);
    const interval = setInterval(() => {
      setCountdown(prev => {
        if (prev <= 1) {
          clearInterval(interval);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => clearInterval(interval);
  }, [gs.round, gs.gameOver]);

  // When countdown hits 0, host fires nextRound once
  useEffect(() => {
    if (gs.gameOver) return;
    if (countdown === 0 && isHost && !started) {
      setStarted(true);
      onNextRound();
    }
  }, [countdown, isHost, started, gs.gameOver, onNextRound]);

  return (
    <div className="round-over-screen">
      <div className="ro-card">
        {gs.gameOver ? (
          <>
            <div className="ro-title winner-title">🏆 GAME OVER</div>
            <div className="ro-winner">{gs.winner} WINS!</div>
          </>
        ) : (
          <>
            <div className="ro-title">{gs.showCaller} hit SHOW!</div>
            <div className="ro-sub">Round {gs.round} Results</div>
          </>
        )}
        <table className="ro-table">
          <thead>
            <tr><th>Player</th><th>Hand</th><th>Count</th><th>Added</th><th>Total</th><th>Status</th></tr>
          </thead>
          <tbody>
            {(gs.players || []).map((p, i) => {
              const hand = gs.hands?.[p.name] || [];
              const count = handScore(hand, jokerRank);
              return (
                <tr key={i} className={p.eliminated ? "elim-row" : p.name === gs.showCaller ? "show-row" : ""}>
                  <td>{p.name}{p.name === myName ? " (you)" : ""}</td>
                  <td className="hand-preview">{hand.map(c => `${c.rank}${c.suit}`).join(" ")}</td>
                  <td>{count}</td>
                  <td className={p.lastAdd === 50 ? "penalty-add" : ""}>{p.lastAdd != null ? (p.lastAdd > 0 ? `+${p.lastAdd}` : "+0") : "—"}</td>
                  <td><b>{p.score}</b></td>
                  <td>{p.eliminated ? "❌ OUT" : "✅"}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {/* ── Round Replay — visual hand review ── */}
        <div style={{textAlign:"center",marginBottom:8}}>
          <button className="replay-toggle-btn" onClick={() => setShowReplay(p => !p)}>
            {showReplay ? "▲ Hide Hand Replay" : "🔍 Review Hands"}
          </button>
        </div>
        {showReplay && (
          <div className="replay-section">
            {(gs.players || []).filter(p => !p.eliminated || gs.gameOver).map((p, i) => {
              const hand = gs.hands?.[p.name] || [];
              const count = handScore(hand, jokerRank);
              const isWinner = p.name === gs.showCaller && !p.eliminated;
              return (
                <div key={i} className={`replay-player ${isWinner ? "replay-winner" : ""} ${p.eliminated ? "replay-elim" : ""}`}>
                  <div className="replay-player-name">
                    {p.name === myName ? "You" : p.name}
                    {isWinner && <span className="replay-show-badge">SHOW 🎯</span>}
                    <span className="replay-count">{count} pts</span>
                  </div>
                  <div className="replay-hand">
                    {hand.map(card => (
                      <CardFace
                        key={card.id}
                        card={card}
                        small={true}
                        isJoker={card.rank === jokerRank}
                      />
                    ))}
                    {hand.length === 0 && <span style={{fontSize:11,opacity:0.4}}>No cards</span>}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {!gs.gameOver && (
          <>
            <div className="elim-note">
              Eliminated at {gs.maxScore} pts · Remaining: {active.map(p => p.name).join(", ")}
              <span style={{marginLeft:8,color:"var(--gold)",fontSize:11}}>HOST: {gs.host}</span>
            </div>
            <div className="next-round-countdown">
              <div className="nrc-timer">{countdown}</div>
              <div className="nrc-label">Next round starting…</div>
              {isHost && (
                <button className="cta" style={{marginTop:8,padding:"10px 0",fontSize:13}} onClick={() => { setStarted(true); onNextRound(); }}>
                  Start Now ▶
                </button>
              )}
            </div>
          </>
        )}
        {gs.gameOver && <button className="cta" onClick={() => window.location.reload()}>PLAY AGAIN</button>}
      </div>
    </div>
  );
}

// ─── Root ─────────────────────────────────────────────────────────────────────
export default function App() {
  const [phase, setPhase] = useState("lobby");
  const [roomId, setRoomId] = useState(null);
  const [myName, setMyName] = useState(null);
  const [isHost, setIsHost] = useState(false);
  const [isPremium, setIsPremium] = useState(false);
  const [showSubModal, setShowSubModal] = useState(false);
  const [subMsg, setSubMsg] = useState(null);

  useEffect(() => {
    initAdMob();
    initStatusBar();
    initPurchases().then(() => checkSubscription().then(setIsPremium));
    // Auto-rejoin if a session was saved (e.g. app restarted mid-game)
    const saved = localStorage.getItem("lc_session");
    if (saved) {
      try {
        const { code, name, t } = JSON.parse(saved);
        if (Date.now() - t < 24 * 3600 * 1000) {
          roomGet(code).then(r => {
            if (!r) { localStorage.removeItem("lc_session"); return; }
            const player = (r.players || []).find(p => p.name === name);
            if (!player) { localStorage.removeItem("lc_session"); return; }
            setRoomId(code); setMyName(name); setIsHost(r.host === name);
            if (r.phase === "playing") { setGameState(r); setPhase("game"); }
            else setPhase("waiting");
          });
        } else { localStorage.removeItem("lc_session"); }
      } catch { localStorage.removeItem("lc_session"); }
    }
  }, []);
  const [gameState, setGameState] = useState(null);
  const [showExitModal, setShowExitModal] = useState(false);
  const [isTutorial, setIsTutorial] = useState(false);

  const handleJoin = (code, name, host, tutorial = false) => {
    setIsTutorial(tutorial);
    localStorage.setItem("lc_session", JSON.stringify({ code, name, t: Date.now() }));
    setRoomId(code); setMyName(name); setIsHost(host);
    if (tutorial) {
      // Tutorial room is already in phase "playing" — go straight to game
      roomGet(code).then(r => {
        if (r?.phase === "playing") { setGameState(r); setPhase("game"); }
        else setPhase("waiting");
      });
    } else {
      setPhase("waiting");
    }
  };
  const handleGameStart = (gs) => { setGameState(gs); setPhase("game"); };

  const inActiveSession = phase === "waiting" || phase === "game";

  // Helper: remove this player from the Firebase room and advance turn if needed
  const removePlayerFromRoom = async () => {
    if (!roomId || !myName) return;
    try {
      const r = await roomGet(roomId);
      if (!r || r.phase === "lobby") {
        // In lobby/waiting — just remove from players list
        r.players = (r.players || []).filter(p => p.name !== myName);
        if (r.players.length === 0) { await roomDelete(roomId); return; }
        // Transfer host if needed
        if (r.host === myName && r.players.length > 0) r.host = r.players[0].name;
        await roomSet(roomId, r);
        return;
      }
      // In game — remove and advance turn
      const wasCurrentPlayer = r.currentPlayerName === myName;
      r.players = (r.players || []).filter(p => p.name !== myName);
      if (r.hands) delete r.hands[myName];
      const aPlayers = r.players.filter(p => !p.eliminated);
      if (aPlayers.length <= 1) {
        // Only one left — they win
        r.roundOver = true;
        r.gameOver = true;
        r.winner = aPlayers[0]?.name || null;
      } else if (wasCurrentPlayer) {
        const newIdx = (r.currentPlayer || 0) % aPlayers.length;
        r.currentPlayer = newIdx;
        r.currentPlayerName = aPlayers[newIdx]?.name;
        r.turnStartedAt = Date.now();
      }
      // Transfer host if needed
      if (r.host === myName) {
        const remaining = r.players.filter(p => !p.eliminated);
        if (remaining.length > 0) {
          const newHost = remaining.reduce((a, b) => a.score <= b.score ? a : b);
          r.host = newHost.name;
        }
      }
      r.log = [`${myName} left the game`, ...(r.log || []).slice(0, 14)];
      await roomSet(roomId, r);
    } catch (e) { console.error('removePlayerFromRoom error', e); }
  };

  // ── Browser refresh / tab close — remove player then allow unload ──
  useEffect(() => {
    if (!inActiveSession) return;
    const onBeforeUnload = (e) => {
      // Fire-and-forget removal (synchronous XHR or sendBeacon not available for Realtime DB,
      // so we use the async call; it usually completes before tab closes)
      removePlayerFromRoom();
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inActiveSession, roomId, myName]);

  // ── Browser back button — show modal; on confirm remove player ──
  useEffect(() => {
    if (!inActiveSession) return;
    window.history.pushState({ lowcard: true }, "");
    const onPopState = () => {
      window.history.pushState({ lowcard: true }, "");
      setShowExitModal(true);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [inActiveSession]);

  // ── Android hardware back button (Capacitor) ──
  useEffect(() => {
    if (!IS_NATIVE) return;
    let handle;
    const setup = async () => {
      handle = await CapacitorApp.addListener("backButton", ({ canGoBack }) => {
        if (inActiveSession) {
          setShowExitModal(true);
        } else if (!canGoBack) {
          CapacitorApp.exitApp();
        }
      });
    };
    setup();
    return () => { handle?.remove(); };
  }, [inActiveSession]);

  const confirmExit = async () => {
    localStorage.removeItem("lc_session");
    setShowExitModal(false);
    await removePlayerFromRoom();
    window.location.reload();
  };

  const cancelExit = () => {
    setShowExitModal(false);
  };

  return (
    <>
      <style>{CSS}</style>
      {phase === "lobby"   && <Lobby onJoin={handleJoin} />}
      {phase === "waiting" && <WaitingRoom roomId={roomId} myName={myName} isHost={isHost} onGameStart={handleGameStart} isTutorial={isTutorial} />}
      {phase === "game"    && <GameScreen roomId={roomId} myName={myName} initialState={gameState} isPremium={isPremium} setShowSubModal={setShowSubModal} isTutorial={isTutorial} />}

      {/* ── Exit Warning Modal ── */}
      {showExitModal && (
        <div className="exit-overlay">
          <div className="exit-modal">
            <div className="exit-icon">⚠️</div>
            <h2 className="exit-title">Leave the game?</h2>
            <p className="exit-body">
              {phase === "game"
                ? "You are in an active game. If you leave, your cards will remain but you won't be able to rejoin this session."
                : "You are in a room waiting for the game to start. Leaving will remove you from the room."}
            </p>
            <div className="exit-actions">
              <button className="exit-cancel" onClick={cancelExit}>Stay in Game</button>
              <button className="exit-confirm" onClick={confirmExit}>Leave Anyway</button>
            </div>
          </div>
        </div>
      )}

      {/* ── Subscription Modal ── */}
      {showSubModal && (
        <div className="exit-overlay" onClick={() => { setShowSubModal(false); setSubMsg(null); }}>
          <div className="exit-modal" onClick={e => e.stopPropagation()}>
            <div className="exit-icon">⭐</div>
            <h2 className="exit-title">Remove Ads</h2>
            <p className="exit-body">
              Enjoy LowCard ad-free! Subscribe once and never see ads again — on any device.
            </p>
            {subMsg && <p className="sub-msg">{subMsg}</p>}
            <div className="exit-actions" style={{flexDirection:"column",gap:"10px"}}>
              <button className="exit-confirm" style={{background:"#d4a843",color:"#080f0d"}} onClick={() => {
                setSubMsg(null);
                purchaseAdFree(
                  () => { setIsPremium(true); setShowSubModal(false); setSubMsg(null); },
                  () => setSubMsg("Purchase cancelled."),
                  (err) => setSubMsg(err)
                );
              }}>Subscribe — Remove Ads</button>
              <button className="exit-cancel" style={{fontSize:"12px",opacity:0.7}} onClick={() => {
                setSubMsg("Restoring...");
                restoreAdFree(
                  () => { setIsPremium(true); setShowSubModal(false); setSubMsg(null); },
                  (err) => setSubMsg(err)
                );
              }}>Restore Purchase</button>
              <button className="exit-cancel" onClick={() => { setShowSubModal(false); setSubMsg(null); }}>Not Now</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

// ─── Styles ───────────────────────────────────────────────────────────────────
const CSS = `
@import url('https://fonts.googleapis.com/css2?family=Cinzel:wght@700;900&family=Nunito:wght@300;400;600;700&display=swap');
*,*::before,*::after{box-sizing:border-box;margin:0;padding:0;}
:root{--bg:#080f0d;--felt:#0c3d22;--gold:#d4a843;--gold2:#f0c96a;--cream:#f0ebe0;--red:#c0392b;--blk:#1a1a1a;--border:rgba(212,168,67,0.25);}
html,body{font-family:'Nunito',sans-serif;background:var(--bg);color:var(--cream);min-height:100vh;overflow-x:hidden;-webkit-text-size-adjust:100%;}

/* ── Lobby ── */
.lobby{min-height:100vh;display:flex;align-items:center;justify-content:center;background:radial-gradient(ellipse at 50% -10%,#1a5c35,#080f0d 65%);padding:16px;}
.lobby-card{background:rgba(8,20,12,0.97);border:1px solid var(--border);border-radius:20px;padding:28px 20px;width:100%;max-width:480px;box-shadow:0 24px 60px rgba(0,0,0,0.7);}
.brand{font-family:'Cinzel',serif;font-size:28px;color:var(--gold);letter-spacing:4px;text-align:center;margin-bottom:4px;}
.brand span{background:linear-gradient(135deg,var(--gold),var(--gold2));-webkit-background-clip:text;-webkit-text-fill-color:transparent;}
.brand-sub{text-align:center;font-size:11px;letter-spacing:2px;color:rgba(240,235,224,0.4);text-transform:uppercase;margin-bottom:20px;}
.tab-row{display:flex;background:rgba(255,255,255,0.04);border-radius:10px;padding:3px;margin-bottom:18px;border:1px solid rgba(255,255,255,0.07);}
.tab{flex:1;padding:9px;border:none;background:transparent;color:rgba(240,235,224,0.5);font-family:'Nunito',sans-serif;font-size:12px;letter-spacing:1px;text-transform:uppercase;cursor:pointer;border-radius:8px;transition:all 0.2s;}
.tab.on{background:var(--gold);color:#080f0d;font-weight:700;}
.field{margin-bottom:14px;}
.field-row{display:grid;grid-template-columns:1fr 1fr;gap:12px;}
.field label{display:block;font-size:10px;letter-spacing:2px;color:var(--gold);text-transform:uppercase;margin-bottom:6px;}
.field input{width:100%;background:rgba(255,255,255,0.05);border:1px solid rgba(212,168,67,0.2);border-radius:10px;padding:11px 12px;color:var(--cream);font-size:15px;font-family:'Nunito',sans-serif;outline:none;transition:border-color 0.15s;}
.field input:focus{border-color:var(--gold);}
.code-input{text-transform:uppercase!important;letter-spacing:6px;font-size:20px;text-align:center;font-weight:700;}
.mini-btns{display:flex;flex-wrap:wrap;gap:5px;}
.nb{width:34px;height:34px;border-radius:7px;border:1px solid rgba(212,168,67,0.2);background:rgba(255,255,255,0.04);color:var(--cream);font-size:12px;cursor:pointer;font-family:'Nunito',sans-serif;transition:all 0.15s;}
.nb:hover{border-color:var(--gold);}
.nb.on{background:var(--gold);color:#080f0d;font-weight:700;border-color:var(--gold);}
.score-slider-row{display:flex;align-items:center;gap:12px;}
.slider{flex:1;-webkit-appearance:none;height:4px;border-radius:2px;background:rgba(212,168,67,0.2);outline:none;}
.slider::-webkit-slider-thumb{-webkit-appearance:none;width:20px;height:20px;border-radius:50%;background:var(--gold);cursor:pointer;}
.slider-val{font-size:18px;font-weight:700;color:var(--gold);min-width:44px;text-align:right;}
.cta{width:100%;padding:14px;margin-top:8px;background:linear-gradient(135deg,var(--gold),#a07830);border:none;border-radius:12px;color:#080f0d;font-size:15px;font-weight:700;letter-spacing:2px;cursor:pointer;font-family:'Nunito',sans-serif;transition:all 0.2s;text-transform:uppercase;}
.cta:hover{transform:translateY(-2px);box-shadow:0 8px 24px rgba(212,168,67,0.35);}
.cta:active{transform:translateY(0);}
.cta:disabled{opacity:0.5;cursor:not-allowed;transform:none;}
.err{color:#e74c3c;font-size:13px;margin-bottom:8px;text-align:center;}
.lobby-hint{text-align:center;font-size:11px;color:rgba(240,235,224,0.3);margin-top:12px;}

/* ── Waiting Room ── */
.room-code-display{text-align:center;background:rgba(212,168,67,0.08);border:1px solid var(--border);border-radius:12px;padding:16px;margin-bottom:16px;}
.rc-label{display:block;font-size:10px;letter-spacing:2px;color:rgba(240,235,224,0.4);text-transform:uppercase;}
.rc-val{display:block;font-family:'Cinzel',serif;font-size:36px;color:var(--gold);letter-spacing:8px;margin:4px 0;}
.rc-hint{font-size:11px;color:rgba(240,235,224,0.4);}
.player-list{margin-bottom:14px;}
.pl-head{font-size:10px;letter-spacing:2px;color:var(--gold);text-transform:uppercase;margin-bottom:8px;}
.pl-item{display:flex;align-items:center;gap:8px;padding:9px 12px;background:rgba(255,255,255,0.04);border-radius:8px;margin-bottom:5px;font-size:13px;}
.pl-item.host{background:rgba(212,168,67,0.08);border:1px solid rgba(212,168,67,0.2);}
.host-badge,.you-badge{margin-left:auto;font-size:9px;padding:2px 7px;border-radius:10px;font-weight:700;letter-spacing:1px;}
.host-badge{background:var(--gold);color:#080f0d;}
.you-badge{background:rgba(255,255,255,0.1);color:var(--cream);}
.kick-btn{margin-left:auto;background:rgba(231,76,60,0.15);border:1px solid rgba(231,76,60,0.3);color:#e74c3c;border-radius:6px;padding:2px 8px;font-size:11px;cursor:pointer;font-family:'Nunito',sans-serif;font-weight:700;}
.kick-btn:hover{background:rgba(231,76,60,0.3);}
.bot-badge{margin-left:auto;font-size:9px;padding:2px 7px;border-radius:10px;font-weight:700;letter-spacing:1px;background:rgba(52,152,219,0.18);color:#3498db;border:1px solid rgba(52,152,219,0.35);}
.add-bot-btn{width:100%;padding:10px;margin-bottom:10px;background:rgba(52,152,219,0.12);border:1px solid rgba(52,152,219,0.3);border-radius:10px;color:#3498db;font-size:13px;font-weight:700;cursor:pointer;font-family:'Nunito',sans-serif;transition:all 0.2s;letter-spacing:1px;}
.add-bot-btn:hover{background:rgba(52,152,219,0.22);transform:translateY(-1px);}
.room-meta{font-size:12px;color:rgba(240,235,224,0.4);text-align:center;margin-bottom:14px;}
.wait-hint{text-align:center;font-size:12px;color:rgba(240,235,224,0.4);margin-top:10px;}

/* ── Cards ── */
.card{background:#fffef9;border:1px solid #d4c5a9;border-radius:7px;position:relative;flex-shrink:0;user-select:none;transition:transform 0.15s,box-shadow 0.15s;}
.card-md{width:62px;height:88px;}
.card-sm{width:48px;height:68px;}
.card-xs{width:28px;height:40px;}
.card.tap{cursor:pointer;}
.card.tap:active{transform:translateY(-4px);}
.card.tap:hover{transform:translateY(-6px);box-shadow:0 10px 22px rgba(0,0,0,0.5);}
.card.sel{transform:translateY(-14px);box-shadow:0 16px 30px rgba(212,168,67,0.5),0 0 0 2px var(--gold);}
.card.joker-glow{box-shadow:0 0 0 2px gold,0 4px 16px rgba(255,215,0,0.4);}
.card.clash-glow{box-shadow:0 0 0 2px #e67e22,0 4px 16px rgba(230,126,34,0.4);}
.red .corner,.red .mid-suit{color:var(--red)!important;}
.blk .corner,.blk .mid-suit{color:var(--blk)!important;}
.corner{position:absolute;display:flex;flex-direction:column;align-items:center;line-height:1.1;}
.corner b{font-size:12px;font-weight:800;}
.corner span{font-size:9px;}
.card-sm .corner b{font-size:10px;}
.card-sm .corner span{font-size:8px;}
.card-xs .corner{display:none;}
.tl{top:3px;left:3px;}
.br{bottom:3px;right:3px;transform:rotate(180deg);}
.mid-suit{position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);font-size:18px;opacity:0.13;}
.card-sm .mid-suit{font-size:14px;}
.joker-star{position:absolute;top:-7px;right:-7px;background:gold;border-radius:50%;width:15px;height:15px;display:flex;align-items:center;justify-content:center;font-size:8px;color:#080f0d;font-weight:700;}
.back{cursor:default;}
.back-pat{position:absolute;inset:4px;border-radius:4px;background:repeating-linear-gradient(45deg,#0e4a29 0,#0e4a29 4px,#0c3d22 4px,#0c3d22 8px);opacity:0.9;}
.card-wrap{position:relative;display:inline-flex;flex-direction:column;align-items:center;flex-shrink:0;}
.clash-highlight .card{animation:clash-pulse 1.2s infinite;}
@keyframes clash-pulse{0%,100%{box-shadow:0 0 0 2px #e67e22,0 3px 10px rgba(230,126,34,0.3);}50%{box-shadow:0 0 0 3px #e67e22,0 5px 18px rgba(230,126,34,0.6);}}
.counter-highlight .card{animation:counter-pulse 1.2s infinite;}
@keyframes counter-pulse{0%,100%{box-shadow:0 0 0 2px #3498db,0 3px 10px rgba(52,152,219,0.3);}50%{box-shadow:0 0 0 3px #3498db,0 5px 18px rgba(52,152,219,0.6);}}
.card-tip{font-size:10px;margin-top:2px;font-weight:700;text-align:center;}
.clash-tip{color:#e67e22;}
.counter-tip{color:#3498db;}
.clash-badge{font-size:9px;background:#e67e22;color:#fff;border-radius:6px;padding:1px 5px;margin-left:3px;font-weight:700;vertical-align:middle;}

/* ── Game layout — mobile-first ── */
.game-wrap{min-height:100vh;min-height:-webkit-fill-available;display:flex;flex-direction:column;background:radial-gradient(ellipse at 50% 20%,#0e4a29,#080f0d 75%);}

/* Top bar — compact */
.top-bar{display:flex;align-items:center;gap:6px;padding:7px 10px;background:rgba(0,0,0,0.45);border-bottom:1px solid var(--border);flex-wrap:nowrap;overflow:hidden;}
.tb-left{display:flex;align-items:center;gap:6px;flex-shrink:0;}
.tb-room{font-size:10px;letter-spacing:1px;color:rgba(240,235,224,0.4);font-weight:700;}
.tb-round{font-size:11px;color:var(--gold);font-weight:700;}
.tb-center{flex:1;text-align:center;display:flex;flex-direction:column;align-items:center;gap:1px;}
.joker-info{font-size:11px;color:rgba(240,235,224,0.7);}
.joker-info b{color:gold;}
.tb-timer{flex-shrink:0;}
.timer-ring{font-size:12px;font-weight:700;color:var(--gold);padding:2px 7px;border-radius:12px;background:rgba(212,168,67,0.1);}
.timer-warn{color:#e67e22;background:rgba(230,126,34,0.15);}
.timer-urgent{color:#e74c3c;background:rgba(231,76,60,0.15);animation:blink 0.6s infinite;}
@keyframes blink{0%,100%{opacity:1;}50%{opacity:0.4;}}
.tb-right{flex-shrink:0;}
.tb-score{font-size:11px;}
.tb-score b{color:var(--gold);}
.tb-maxscore{opacity:0.45;font-size:10px;}
.tb-cur-player{font-size:10px;color:rgba(240,235,224,0.55);font-weight:600;letter-spacing:0.5px;}
.tb-cur-me{color:#2ecc71!important;}
.sc-label{font-size:9px;color:rgba(240,235,224,0.5);}

/* Opponents — horizontal scroll strip of chips */
.others-row{display:flex;gap:6px;padding:6px 10px;overflow-x:auto;border-bottom:1px solid rgba(255,255,255,0.05);background:rgba(0,0,0,0.2);-webkit-overflow-scrolling:touch;}
.others-row::-webkit-scrollbar{display:none;}
.opp-chip{background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.08);border-radius:10px;padding:6px 10px;min-width:94px;flex-shrink:0;position:relative;overflow:visible;}
.opp-chip-active{background:rgba(212,168,67,0.08);border-color:transparent;}
.opp-chip-elim{opacity:0.3;text-decoration:line-through;}
.opp-chip-top{display:flex;align-items:center;justify-content:space-between;gap:4px;margin-bottom:4px;}
.opp-chip-name{font-size:11px;font-weight:700;color:var(--cream);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:68px;}
.kick-game-btn{background:rgba(231,76,60,0.15);border:1px solid rgba(231,76,60,0.3);color:#e74c3c;border-radius:5px;width:18px;height:18px;display:flex;align-items:center;justify-content:center;font-size:10px;cursor:pointer;flex-shrink:0;line-height:1;}
.kick-game-btn:hover{background:rgba(231,76,60,0.35);}
.opp-chip-stats{display:flex;gap:6px;align-items:center;}
.opp-chip-cards{font-size:11px;color:rgba(240,235,224,0.7);}
.opp-chip-score{font-size:11px;color:var(--gold);font-weight:700;margin-left:auto;}
.afk-badge{font-size:9px;font-weight:700;margin-left:2px;}
.afk-warn{color:#e67e22!important;}
.afk-danger{color:#e74c3c!important;animation:blink 0.8s infinite;}

/* Table / felt — smaller on mobile */
.table-center{display:flex;flex-direction:column;align-items:center;padding:8px 10px;}
.felt-surface{background:radial-gradient(ellipse,#1a6b3a,#0c3d22);border-radius:14px;border:2px solid rgba(212,168,67,0.2);padding:12px 16px;display:flex;gap:16px;align-items:center;justify-content:center;flex-wrap:nowrap;box-shadow:inset 0 2px 14px rgba(0,0,0,0.4);width:100%;max-width:400px;}
.felt-group{display:flex;flex-direction:column;align-items:center;gap:4px;flex:1;max-width:80px;}
.felt-label{font-size:9px;letter-spacing:1px;color:rgba(240,235,224,0.5);text-transform:uppercase;text-align:center;}
.empty-pile{width:48px;height:68px;border:2px dashed rgba(240,235,224,0.15);border-radius:7px;display:flex;align-items:center;justify-content:center;font-size:9px;color:rgba(240,235,224,0.3);}

/* Banners */
.draw-choice-banner{display:flex;align-items:center;gap:8px;flex-wrap:wrap;justify-content:center;background:rgba(46,204,113,0.12);border:1px solid rgba(46,204,113,0.35);border-radius:10px;padding:8px 12px;font-size:12px;color:#2ecc71;margin-top:8px;width:100%;max-width:400px;}
.dcb-btn{border:none;border-radius:7px;font-family:'Nunito',sans-serif;font-size:12px;font-weight:700;padding:7px 12px;cursor:pointer;transition:all 0.15s;}
.pile-btn{background:rgba(255,255,255,0.13);color:var(--cream);}
.pile-btn:hover{background:rgba(255,255,255,0.22);}
.discard-btn{background:rgba(52,152,219,0.85);color:#fff;}
.discard-btn:hover{background:rgba(52,152,219,1);}
.penalty-banner{background:rgba(231,76,60,0.12);border:1px solid rgba(231,76,60,0.35);border-radius:10px;padding:8px 12px;font-size:12px;color:#e74c3c;margin-top:8px;text-align:center;width:100%;max-width:400px;}
.log-box{margin-top:6px;width:100%;max-width:400px;}
.log-line{font-size:10px;color:rgba(240,235,224,0.55);padding:1px 0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}

/* Draw/discard animations */
.draw-pick{box-shadow:0 0 0 2px #2ecc71,0 3px 14px rgba(46,204,113,0.4);animation:draw-pulse 1s infinite;}
@keyframes draw-pulse{0%,100%{box-shadow:0 0 0 2px #2ecc71,0 3px 10px rgba(46,204,113,0.3);}50%{box-shadow:0 0 0 4px #2ecc71,0 5px 18px rgba(46,204,113,0.6);}}
.discard-pick{box-shadow:0 0 0 2px #3498db,0 3px 14px rgba(52,152,219,0.4);animation:discard-pulse 1s infinite;}
@keyframes discard-pulse{0%,100%{box-shadow:0 0 0 2px #3498db,0 3px 10px rgba(52,152,219,0.3);}50%{box-shadow:0 0 0 4px #3498db,0 5px 18px rgba(52,152,219,0.6);}}

/* My hand area */
.my-area{background:rgba(0,0,0,0.45);border-top:2px solid rgba(212,168,67,0.2);padding:10px 10px 16px;flex:1;display:flex;flex-direction:column;transition:border-color 0.5s;}
.my-area-active{border-top-color:#2ecc71;}
.my-area-warn{border-top-color:#e67e22;}
.my-area-urgent{border-top-color:#e74c3c;animation:top-border-pulse 0.6s infinite;}
@keyframes top-border-pulse{0%,100%{border-top-color:#e74c3c;}50%{border-top-color:rgba(231,76,60,0.3);}}
.my-area.elim{opacity:0.5;}
.elim-msg{text-align:center;color:rgba(240,235,224,0.4);font-size:13px;padding:16px;}
.my-header{display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;flex-wrap:wrap;gap:6px;}
.my-info{display:flex;align-items:center;gap:8px;}
.my-name{font-size:14px;font-weight:700;}
.my-count{background:rgba(255,255,255,0.08);border-radius:20px;padding:3px 12px;font-size:12px;font-weight:600;}
.low-count{background:rgba(39,174,96,0.2);color:#2ecc71;border:1px solid rgba(39,174,96,0.3);}
.my-actions{display:flex;gap:6px;flex-wrap:wrap;}
.act-btn{padding:8px 14px;border:none;border-radius:8px;font-family:'Nunito',sans-serif;font-size:12px;font-weight:700;cursor:pointer;letter-spacing:0.5px;text-transform:uppercase;transition:all 0.2s;white-space:nowrap;}
.act-btn:disabled{opacity:0.35;cursor:not-allowed;transform:none!important;box-shadow:none!important;}
.drop-btn{background:var(--gold);color:#080f0d;}
.drop-btn:hover:not(:disabled){box-shadow:0 3px 12px rgba(212,168,67,0.4);transform:translateY(-1px);}
.counter-btn{background:linear-gradient(135deg,#e67e22,#d35400);color:#fff;}
.counter-btn:hover:not(:disabled){transform:translateY(-1px);}
.invalid-btn{background:rgba(255,255,255,0.07);color:rgba(240,235,224,0.3);}
.show-btn{background:linear-gradient(135deg,#2ecc71,#27ae60);color:#fff;animation:pulse-show 1.5s infinite;}
@keyframes pulse-show{0%,100%{box-shadow:0 0 0 0 rgba(46,204,113,0.5);}50%{box-shadow:0 0 0 6px rgba(46,204,113,0);}}
.penalty-btn{background:#e74c3c;color:#fff;}
.penalty-btn:hover{transform:translateY(-1px);}
.ad-life-btn{background:linear-gradient(135deg,#8e44ad,#6c3483);color:#fff;animation:pulse-show 1.5s infinite;}
.ad-life-btn:hover{transform:translateY(-1px);}
.sub-btn{background:linear-gradient(135deg,#d4a843,#f0c96a);color:#080f0d;}
.sub-btn:hover{transform:translateY(-1px);filter:brightness(1.1);}
.sub-msg{font-size:13px;color:#f0c96a;text-align:center;margin:8px 0 0;padding:6px 10px;background:rgba(212,168,67,0.1);border-radius:6px;}
/* ── Inline Chat ── */
.chat-inline{border-top:1px solid rgba(212,168,67,0.12);margin-top:6px;padding-top:6px;position:relative;}
.chat-inline-messages{position:absolute;bottom:100%;left:0;right:0;height:130px;overflow-y:auto;display:flex;flex-direction:column;gap:3px;padding:6px 8px;background:rgba(8,15,13,0.95);border:1px solid rgba(212,168,67,0.18);border-radius:10px 10px 0 0;margin-bottom:0;z-index:50;}
.chat-inline-empty{font-size:11px;color:rgba(240,235,224,0.25);text-align:center;margin:auto;}
.chat-inline-msg{display:flex;align-items:baseline;gap:5px;flex-wrap:wrap;}
.chat-inline-name{font-size:10px;font-weight:700;color:rgba(212,168,67,0.7);text-transform:uppercase;letter-spacing:0.4px;flex-shrink:0;}
.chat-inline-mine .chat-inline-name{color:var(--gold);}
.chat-inline-text{font-size:12px;color:var(--cream);word-break:break-word;}
.chat-inline-time{font-size:9px;color:rgba(240,235,224,0.25);flex-shrink:0;}
.chat-inline-input-row{display:flex;gap:6px;margin-top:5px;}
.chat-inline-input{flex:1;background:rgba(255,255,255,0.06);border:1px solid rgba(212,168,67,0.18);border-radius:8px;color:var(--cream);font-size:16px;padding:6px 10px;outline:none;font-family:'Nunito',sans-serif;}
.chat-inline-input:focus{border-color:rgba(212,168,67,0.45);}
.chat-inline-send{background:rgba(212,168,67,0.2);color:var(--gold);border:1px solid rgba(212,168,67,0.3);border-radius:8px;padding:6px 10px;font-size:13px;cursor:pointer;}
.chat-inline-send:hover{background:rgba(212,168,67,0.35);}
.chat-toggle-btn{background:rgba(255,255,255,0.06);border:1px solid rgba(212,168,67,0.18);border-radius:8px;color:rgba(240,235,224,0.6);font-size:13px;padding:6px 8px;cursor:pointer;white-space:nowrap;flex-shrink:0;}
.chat-has-unread{background:rgba(212,168,67,0.2);border-color:rgba(212,168,67,0.45);color:var(--gold);}
/* ── Voice ── */
.voice-mic-btn{border:none;border-radius:6px;padding:4px 7px;font-size:13px;cursor:pointer;font-family:'Nunito',sans-serif;}
.voice-off{background:rgba(255,255,255,0.1);color:rgba(240,235,224,0.5);}
.voice-off:hover{background:rgba(255,255,255,0.18);color:var(--cream);}
.voice-on{background:rgba(39,174,96,0.25);color:#2ecc71;}
.voice-muted{background:rgba(192,57,43,0.25);color:#e74c3c;}
.voice-controls{display:flex;align-items:center;gap:3px;}
.voice-leave-btn{background:none;border:none;color:rgba(240,235,224,0.4);font-size:11px;cursor:pointer;padding:2px 4px;}
.voice-leave-btn:hover{color:#e74c3c;}
.voice-dot{font-size:10px;line-height:1;}
.voice-speaking{animation:pulse-show 0.8s infinite;}
.voice-error-msg{font-size:11px;color:#e74c3c;cursor:help;}
.wait-turn{font-size:11px;color:rgba(240,235,224,0.5);margin-bottom:6px;min-height:16px;line-height:1.4;}
.hand-row{display:flex;gap:6px;overflow-x:auto;padding:4px 0 6px;align-items:flex-end;-webkit-overflow-scrolling:touch;}
.hand-row::-webkit-scrollbar{height:3px;}
.hand-row::-webkit-scrollbar-thumb{background:rgba(212,168,67,0.3);border-radius:2px;}
.hand-locked{opacity:0.45;pointer-events:none;filter:grayscale(0.4);}

/* Flash message */
.flash-msg{position:fixed;top:60px;left:50%;transform:translateX(-50%);background:rgba(231,76,60,0.93);color:#fff;padding:9px 18px;border-radius:10px;font-size:13px;font-weight:600;z-index:999;pointer-events:none;animation:fadeFlash 3s forwards;white-space:nowrap;max-width:90vw;text-align:center;}
@keyframes fadeFlash{0%,75%{opacity:1;}100%{opacity:0;}}

/* Scores strip */
.scores-strip{display:flex;flex-wrap:wrap;gap:5px;padding:6px 10px;background:rgba(0,0,0,0.35);border-top:1px solid rgba(255,255,255,0.05);}
.score-chip{display:flex;align-items:center;gap:5px;background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.07);border-radius:16px;padding:3px 10px;font-size:11px;position:relative;overflow:visible;}
.score-chip.active-chip{background:rgba(212,168,67,0.12);border-color:var(--gold);}
.score-chip.elim-chip{opacity:0.3;text-decoration:line-through;}
.sc{color:var(--gold);font-weight:700;}

/* Round Over */
.round-over-screen{min-height:100vh;display:flex;align-items:center;justify-content:center;background:radial-gradient(ellipse at 50% 0%,#0e4a29,#080f0d 70%);padding:16px;}
.ro-card{background:rgba(8,20,12,0.97);border:1px solid var(--border);border-radius:20px;padding:24px 16px;width:100%;max-width:720px;box-shadow:0 30px 80px rgba(0,0,0,0.7);overflow-x:auto;}
.ro-title{font-family:'Cinzel',serif;font-size:20px;color:var(--gold);text-align:center;margin-bottom:4px;}
.winner-title{font-size:26px;color:var(--gold2);}
.ro-winner{font-family:'Cinzel',serif;font-size:36px;text-align:center;background:linear-gradient(135deg,var(--gold),var(--gold2));-webkit-background-clip:text;-webkit-text-fill-color:transparent;margin-bottom:16px;}
.ro-sub{text-align:center;font-size:11px;letter-spacing:2px;color:rgba(240,235,224,0.4);margin-bottom:18px;}
.ro-table{width:100%;border-collapse:collapse;font-size:12px;margin-bottom:14px;}
.ro-table th{padding:7px 8px;text-align:left;color:var(--gold);font-size:9px;letter-spacing:1px;text-transform:uppercase;border-bottom:1px solid var(--border);}
.ro-table td{padding:8px;border-bottom:1px solid rgba(255,255,255,0.05);}
.hand-preview{font-size:10px;color:rgba(240,235,224,0.5);max-width:120px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.show-row{background:rgba(212,168,67,0.08);}
.elim-row{opacity:0.4;}
.penalty-add{color:#e74c3c;font-weight:700;}
.elim-note{font-size:11px;color:rgba(240,235,224,0.4);text-align:center;margin-bottom:14px;}

/* Exit modal */
.exit-overlay{position:fixed;inset:0;background:rgba(0,0,0,0.78);backdrop-filter:blur(6px);display:flex;align-items:center;justify-content:center;z-index:9999;padding:20px;}
.exit-modal{background:#0a1f14;border:1px solid rgba(231,76,60,0.4);border-radius:18px;padding:28px 22px;max-width:380px;width:100%;text-align:center;box-shadow:0 30px 70px rgba(0,0,0,0.8);}
.exit-icon{font-size:40px;margin-bottom:10px;}
.exit-title{font-family:'Cinzel',serif;font-size:18px;color:#e74c3c;margin-bottom:10px;letter-spacing:2px;}
.exit-body{font-size:13px;color:rgba(240,235,224,0.7);line-height:1.6;margin-bottom:22px;}
.exit-actions{display:flex;gap:10px;justify-content:center;}
.exit-cancel{flex:1;padding:12px;background:linear-gradient(135deg,var(--gold),#a07830);border:none;border-radius:10px;color:#080f0d;font-size:14px;font-weight:700;cursor:pointer;font-family:'Nunito',sans-serif;transition:all 0.2s;}
.exit-cancel:hover{transform:translateY(-1px);}
.exit-confirm{flex:1;padding:12px;background:rgba(231,76,60,0.15);border:1px solid rgba(231,76,60,0.4);border-radius:10px;color:#e74c3c;font-size:14px;font-weight:700;cursor:pointer;font-family:'Nunito',sans-serif;transition:all 0.2s;}
.exit-confirm:hover{background:rgba(231,76,60,0.25);}

.loading-screen{min-height:100vh;display:flex;align-items:center;justify-content:center;color:var(--gold);font-family:'Cinzel',serif;font-size:20px;letter-spacing:3px;}
/* Current turn banner */
.current-turn-banner{text-align:center;padding:4px 0 2px;margin-top:4px;}
.ctb-name{font-size:12px;font-weight:700;letter-spacing:1px;padding:3px 12px;border-radius:20px;display:inline-block;}
.ctb-me{background:rgba(46,204,113,0.15);color:#2ecc71;border:1px solid rgba(46,204,113,0.3);animation:ctb-blink 1.2s infinite;}
.ctb-other{background:rgba(212,168,67,0.1);color:var(--gold);border:1px solid rgba(212,168,67,0.2);animation:ctb-blink 1.2s infinite;}
@keyframes ctb-blink{0%,100%{opacity:1;}50%{opacity:0.45;}}
.next-round-countdown{display:flex;flex-direction:column;align-items:center;margin-top:16px;padding:16px;background:rgba(212,168,67,0.08);border:1px solid var(--border);border-radius:14px;}
.nrc-timer{font-family:'Cinzel',serif;font-size:52px;color:var(--gold);line-height:1;font-weight:900;}
.nrc-label{font-size:12px;color:rgba(240,235,224,0.5);letter-spacing:2px;text-transform:uppercase;margin-top:4px;}
.scores-icon-btn{background:rgba(255,255,255,0.08);border:1px solid rgba(255,255,255,0.12);color:var(--cream);border-radius:7px;padding:4px 8px;font-size:14px;cursor:pointer;margin-left:6px;transition:background 0.15s;}
.scores-icon-btn:hover{background:rgba(255,255,255,0.16);}
.sb-overlay{position:fixed;inset:0;background:rgba(0,0,0,0.82);backdrop-filter:blur(6px);display:flex;align-items:center;justify-content:center;z-index:8888;padding:16px;}
.sb-modal{background:#0a1f14;border:1px solid var(--border);border-radius:18px;width:100%;max-width:680px;max-height:85vh;display:flex;flex-direction:column;box-shadow:0 30px 80px rgba(0,0,0,0.8);}
.sb-header{display:flex;align-items:center;justify-content:space-between;padding:16px 20px;border-bottom:1px solid var(--border);}
.sb-title{font-family:'Cinzel',serif;font-size:16px;color:var(--gold);letter-spacing:2px;}
.sb-close{background:rgba(255,255,255,0.07);border:1px solid rgba(255,255,255,0.12);color:var(--cream);border-radius:7px;width:28px;height:28px;cursor:pointer;font-size:13px;}
.sb-empty{padding:32px;text-align:center;color:rgba(240,235,224,0.4);font-size:13px;}
.sb-scroll{overflow:auto;padding:12px 16px 20px;-webkit-overflow-scrolling:touch;}
.sb-table{width:100%;border-collapse:collapse;font-size:12px;min-width:300px;}
.sb-table th{padding:8px 10px;text-align:center;color:var(--gold);font-size:10px;letter-spacing:1px;text-transform:uppercase;border-bottom:1px solid var(--border);white-space:nowrap;position:sticky;top:0;background:#0a1f14;}
.sb-table th:first-child{text-align:left;}
.sb-th-round{min-width:50px;}
.sb-th-elim{opacity:0.4;text-decoration:line-through;}
.sb-table td{padding:8px 10px;text-align:center;border-bottom:1px solid rgba(255,255,255,0.04);}
.sb-td-round{text-align:left;font-weight:700;color:rgba(240,235,224,0.5);font-size:11px;}
.sb-row-even{background:rgba(255,255,255,0.02);}
.sb-penalty{color:#e74c3c;font-weight:700;}
.sb-zero{color:#2ecc71;font-weight:700;}
.sb-td-elim{opacity:0.4;}
.sb-total-row{background:rgba(212,168,67,0.1);border-top:2px solid var(--border);}
.sb-td-total{color:var(--gold);font-weight:700;font-size:13px;}
::-webkit-scrollbar{height:3px;width:3px;}
::-webkit-scrollbar-track{background:transparent;}
::-webkit-scrollbar-thumb{background:rgba(212,168,67,0.3);border-radius:2px;}
.wait-turn-row{display:flex;align-items:center;gap:8px;margin-bottom:6px;}
.wait-turn{font-size:12px;color:rgba(240,235,224,0.5);min-height:16px;flex:1;}
.sort-btns{display:flex;gap:4px;flex-shrink:0;}
.sort-btn{background:rgba(255,255,255,0.08);border:1px solid rgba(255,255,255,0.15);color:var(--cream);border-radius:6px;width:26px;height:26px;display:flex;align-items:center;justify-content:center;font-size:14px;font-weight:700;cursor:pointer;transition:all 0.15s;}
.sort-btn:hover{background:rgba(212,168,67,0.2);border-color:var(--gold);color:var(--gold);}

/* ══════════════════════════════════════════════
   MOBILE ONLY  (≤600px)
   Strategy: game-wrap = 100dvh flex column.
   Every section gets a fixed or flex-shrink size.
   Cards scale with vw so they always fit.
   NO scrolling needed.
   ══════════════════════════════════════════════ */
@media (max-width: 600px) {

  /* Root: full viewport, flex column, nothing overflows */
  .game-wrap {
    display: flex !important;
    flex-direction: column !important;
    height: 100dvh !important;          /* dvh = dynamic viewport, accounts for iOS bar */
    height: 100svh !important;          /* fallback: small viewport height */
    min-height: unset !important;
    overflow: hidden !important;
    padding-bottom: env(safe-area-inset-bottom, 0px);
  }

  /* Top bar — fixed small height, never grows */
  .top-bar {
    flex-shrink: 0 !important;
    padding: 5px 8px !important;
  }
  .tb-room   { font-size: 9px !important; }
  .tb-round  { font-size: 10px !important; }
  .joker-info { font-size: 10px !important; }
  .tb-score  { font-size: 10px !important; }
  .timer-ring { font-size: 10px !important; padding: 2px 5px !important; }

  /* Opponents grid — shrinks tightly */
  .others-row {
    flex-shrink: 0 !important;
    display: grid !important;
    grid-template-columns: 1fr 1fr;
    gap: 4px !important;
    padding: 4px 8px !important;
    overflow: visible !important;
    border-bottom: 1px solid rgba(255,255,255,0.05);
  }
  .opp-chip {
    min-width: unset !important;
    width: 100% !important;
    padding: 4px 6px !important;  /* tighter padding */
  }
  .opp-chip-name   { font-size: 10px !important; }
  .opp-chip-cards  { font-size: 10px !important; }
  .opp-chip-score  { font-size: 10px !important; }
  .opp-chip-top    { margin-bottom: 2px !important; }

  /* Table/felt — shrinks, minimal padding */
  .table-center {
    flex-shrink: 0 !important;
    padding: 5px 8px !important;
  }
  .felt-surface {
    gap: 10px !important;
    padding: 8px 10px !important;
    border-radius: 10px !important;
  }
  /* Smaller cards on the felt */
  .felt-surface .card-sm { width: 42px !important; height: 60px !important; }
  .felt-surface .card-sm .corner b   { font-size: 9px !important; }
  .felt-surface .card-sm .corner span { font-size: 8px !important; }
  .felt-surface .card-sm .mid-suit   { font-size: 13px !important; }
  .felt-label { font-size: 8px !important; }
  /* Smaller joker star badge */
  .joker-star { width: 13px !important; height: 13px !important; font-size: 7px !important; top: -5px !important; right: -5px !important; }

  .log-box    { display: block !important; margin-top: 4px !important; max-height: 28px !important; overflow: hidden !important; }
  .log-line   { font-size: 9px !important; color: rgba(240,235,224,0.5) !important; }
  .penalty-banner { padding: 5px 8px !important; font-size: 10px !important; margin-top: 5px !important; }
  .draw-choice-banner { padding: 5px 8px !important; font-size: 11px !important; gap: 5px !important; margin-top: 5px !important; }
  .dcb-btn { padding: 5px 10px !important; font-size: 11px !important; }

  /* My area — flex col, takes remaining space, no overflow */
  .my-area {
    flex: 1 1 0 !important;
    min-height: 0 !important;       /* critical: allows flex child to shrink below content */
    overflow: hidden !important;
    padding: 6px 8px 4px !important;
  }
  .my-area.elim { padding: 6px 8px !important; }
  .my-header { margin-bottom: 3px !important; }
  .my-name   { font-size: 13px !important; }
  .my-count  { font-size: 11px !important; padding: 2px 10px !important; }
  .act-btn   { padding: 6px 10px !important; font-size: 11px !important; }
  .wait-turn { font-size: 10px !important; margin-bottom: 3px !important; min-height: unset !important; }

  /* Cards — single horizontal row with horizontal scroll only */
  .my-area {
    flex: 1 1 0 !important;
    min-height: 0 !important;
    overflow: hidden !important;
    padding: 5px 8px 4px !important;
    display: flex !important;
    flex-direction: column !important;
  }
  /* hand-row: horizontal scroll, no wrapping */
  .hand-row {
    display: flex !important;
    flex-wrap: nowrap !important;
    gap: 5px !important;
    overflow-x: auto !important;
    overflow-y: hidden !important;
    -webkit-overflow-scrolling: touch !important;
    justify-content: flex-start !important;
    padding: 4px 0 8px !important;
    align-items: flex-end !important;
    flex: 0 0 auto !important;
    min-height: 0 !important;
  }
  .hand-row .card-wrap { flex: 0 0 auto !important; }

  /* Cards: fixed compact size, horizontally scrollable */
  .hand-row .card-md {
    width: 52px !important;
    height: 72px !important;
  }
  .hand-row .card-md .corner b    { font-size: 10px !important; }
  .hand-row .card-md .corner span { font-size: 8px !important; }
  .hand-row .card-md .mid-suit    { font-size: 14px !important; }
  .hand-row .card-md .joker-star  {
    width: 12px !important; height: 12px !important;
    font-size: 7px !important; top: -4px !important; right: -4px !important;
  }

  /* Scores strip — fixed height at very bottom */
  .scores-strip {
    flex-shrink: 0 !important;
    position: relative !important;
    bottom: unset !important;
    padding: 5px 8px calc(5px + env(safe-area-inset-bottom, 0px)) !important;
    background: rgba(8,15,13,0.98) !important;
    border-top: 1px solid rgba(255,255,255,0.06) !important;
    flex-wrap: wrap !important;
    justify-content: center !important;
    gap: 4px !important;
    z-index: 50;
  }
  .score-chip { padding: 3px 8px !important; font-size: 10px !important; }
  .afk-badge  { font-size: 8px !important; }
}

/* Very small screens (≤360px width) — same horizontal scroll, just smaller cards */
@media (max-width: 360px) {
  .hand-row .card-md {
    width: 46px !important;
    height: 64px !important;
  }
  .hand-row .card-md .corner b    { font-size: 9px !important; }
  .hand-row .card-md .corner span { font-size: 7px !important; }
  .hand-row .card-md .mid-suit    { font-size: 12px !important; }
  .others-row { gap: 3px !important; padding: 3px 6px !important; }
  .opp-chip   { padding: 3px 5px !important; }
  .top-bar    { padding: 4px 6px !important; }
}

/* Short height screens (≤700px tall) — scale cards down by available height */
@media (max-height: 700px) {
  .hand-row .card-md {
    width:  calc(13dvh) !important;
    height: calc(13dvh * 1.42) !important;
  }
  .hand-row .card-md .corner b    { font-size: clamp(8px, 1.5dvh, 12px) !important; }
  .hand-row .card-md .corner span { font-size: clamp(6px, 1.2dvh, 10px) !important; }
  .hand-row .card-md .mid-suit    { font-size: clamp(11px, 2dvh, 18px)  !important; }
}

/* Very short screens (≤620px tall) — even smaller */
@media (max-height: 620px) {
  .hand-row .card-md {
    width:  calc(11dvh) !important;
    height: calc(11dvh * 1.42) !important;
  }
  .felt-surface { padding: 6px 8px !important; gap: 8px !important; }
  .felt-surface .card-sm { width: 36px !important; height: 52px !important; }
  .opp-chip { padding: 2px 5px !important; }
  .opp-chip-name { font-size: 9px !important; }
  .my-name  { font-size: 12px !important; }
  .act-btn  { padding: 5px 8px !important; font-size: 10px !important; }
}

/* ── Timer progress bar ── */
.timer-bar-track{height:3px;width:100%;background:rgba(255,255,255,0.06);flex-shrink:0;overflow:hidden;}
.timer-bar{height:100%;transition:width 0.5s linear,background-color 0.5s;}
.timer-bar-ok{background:#2ecc71;}
.timer-bar-warn{background:#e67e22;}
.timer-bar-urgent{background:#e74c3c;animation:bar-pulse 0.6s infinite;}
.timer-bar-idle{background:rgba(212,168,67,0.18);}
@keyframes bar-pulse{0%,100%{opacity:1;}50%{opacity:0.4;}}

/* ── Score progress bar in opponent chips ── */
.opp-score-bar-track{height:3px;border-radius:0 0 10px 10px;background:rgba(255,255,255,0.06);margin:4px -10px -6px;overflow:hidden;}
.opp-score-bar{height:100%;border-radius:0 0 0 10px;transition:width 0.6s ease,background-color 0.6s;}
.bar-normal{background:rgba(46,204,113,0.6);}
.bar-danger{background:rgba(230,126,34,0.8);}
.bar-critical{background:#e74c3c;animation:bar-pulse 0.8s infinite;}

/* ── Danger zone opponent chips ── */
.opp-chip-danger{border-color:rgba(230,126,34,0.5)!important;box-shadow:0 0 8px rgba(230,126,34,0.2);}
.opp-chip-critical{border-color:rgba(231,76,60,0.6)!important;box-shadow:0 0 10px rgba(231,76,60,0.3);animation:chip-danger-pulse 1s infinite;}
@keyframes chip-danger-pulse{0%,100%{box-shadow:0 0 10px rgba(231,76,60,0.3);}50%{box-shadow:0 0 18px rgba(231,76,60,0.6);}}

/* ── 7-chain overlay ── */
.seven-overlay{background:rgba(231,76,60,0.1);border:1px solid rgba(231,76,60,0.4);border-radius:12px;padding:8px 12px;margin-top:8px;width:100%;max-width:400px;text-align:center;}
.seven-overlay-me{background:rgba(231,76,60,0.18);border-color:rgba(231,76,60,0.7);animation:seven-pulse 0.8s infinite;}
@keyframes seven-pulse{0%,100%{border-color:rgba(231,76,60,0.7);}50%{border-color:rgba(231,76,60,0.2);}}
.seven-overlay-inner{display:flex;flex-direction:column;align-items:center;gap:4px;}
.seven-chain-trail{display:flex;gap:4px;align-items:center;flex-wrap:wrap;justify-content:center;}
.chain-seven-pip{background:#e74c3c;color:#fff;font-size:11px;font-weight:800;width:22px;height:22px;border-radius:5px;display:flex;align-items:center;justify-content:center;animation:seven-pip-pop 0.3s ease-out;}
@keyframes seven-pip-pop{0%{transform:scale(0.5);opacity:0;}100%{transform:scale(1);opacity:1;}}
.chain-more-pip{font-size:11px;color:#e74c3c;font-weight:700;padding:0 4px;}
.seven-penalty-count{font-size:18px;font-weight:800;color:#e74c3c;letter-spacing:1px;}
.seven-desc{font-size:10px;color:rgba(240,235,224,0.65);line-height:1.3;}

/* ── Action hint chips ── */
.hint-chips{display:flex;flex-wrap:wrap;gap:4px;margin-bottom:5px;min-height:22px;}
.hint-chip{font-size:10px;font-weight:600;padding:3px 8px;border-radius:12px;letter-spacing:0.3px;white-space:nowrap;}
.hint-wait{background:rgba(255,255,255,0.06);color:rgba(240,235,224,0.45);border:1px solid rgba(255,255,255,0.08);}
.hint-turn{background:rgba(46,204,113,0.1);color:#2ecc71;border:1px solid rgba(46,204,113,0.25);}
.hint-clash{background:rgba(230,126,34,0.12);color:#e67e22;border:1px solid rgba(230,126,34,0.3);}
.hint-show{background:rgba(46,204,113,0.15);color:#2ecc71;border:1px solid rgba(46,204,113,0.4);animation:hint-show-glow 1.5s infinite;}
@keyframes hint-show-glow{0%,100%{box-shadow:0 0 0 0 rgba(46,204,113,0.4);}50%{box-shadow:0 0 0 4px rgba(46,204,113,0);}}
.hint-seven{background:rgba(231,76,60,0.12);color:#e74c3c;border:1px solid rgba(231,76,60,0.3);}
.hint-draw{background:rgba(52,152,219,0.12);color:#3498db;border:1px solid rgba(52,152,219,0.3);}

/* ── Card deal animation ── */
@keyframes card-deal{0%{transform:rotateY(80deg) scale(0.85);opacity:0;}65%{transform:rotateY(-8deg) scale(1.03);}100%{transform:rotateY(0) scale(1);opacity:1;}}
.card-deal{animation:card-deal 0.4s ease-out forwards;perspective:600px;}

/* ── Reaction emojis ── */
.reaction-row{display:flex;gap:5px;align-items:center;padding:4px 0 2px;flex-wrap:wrap;}
.reaction-toggle{background:rgba(255,255,255,0.07);border:1px solid rgba(255,255,255,0.12);border-radius:8px;padding:4px 8px;font-size:16px;cursor:pointer;transition:all 0.15s;line-height:1;}
.reaction-toggle:hover{background:rgba(255,255,255,0.14);transform:scale(1.1);}
.reaction-btn{background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.1);border-radius:8px;padding:4px 7px;font-size:17px;cursor:pointer;transition:transform 0.1s;}
.reaction-btn:hover,.reaction-btn:active{transform:scale(1.3);}

/* ── Floating reactions ── */
.floating-reactions{position:fixed;right:12px;top:50%;transform:translateY(-50%);display:flex;flex-direction:column;gap:8px;z-index:800;pointer-events:none;}
.floating-reaction{display:flex;flex-direction:column;align-items:center;gap:2px;animation:reaction-float 0.4s ease-out;}
@keyframes reaction-float{0%{transform:translateY(20px);opacity:0;}100%{transform:translateY(0);opacity:1;}}
.fr-emoji{font-size:30px;line-height:1;text-shadow:0 2px 8px rgba(0,0,0,0.5);}
.fr-name{font-size:9px;color:rgba(240,235,224,0.6);font-weight:600;white-space:nowrap;}

/* ── Waiting room ready check ── */
.ready-badge{font-size:9px;padding:2px 7px;border-radius:10px;font-weight:700;letter-spacing:0.5px;margin-left:4px;}
.rb-yes{background:rgba(46,204,113,0.2);color:#2ecc71;border:1px solid rgba(46,204,113,0.4);}
.rb-no{background:rgba(255,255,255,0.06);color:rgba(240,235,224,0.4);border:1px solid rgba(255,255,255,0.1);}
.ready-toggle-btn{width:100%;padding:11px;margin-bottom:10px;border-radius:10px;border:2px solid rgba(46,204,113,0.4);background:rgba(46,204,113,0.1);color:#2ecc71;font-size:13px;font-weight:700;cursor:pointer;font-family:'Nunito',sans-serif;letter-spacing:1px;transition:all 0.2s;}
.ready-toggle-btn:hover{background:rgba(46,204,113,0.2);}
.ready-toggle-btn.rbt-ready{background:rgba(46,204,113,0.25);border-color:#2ecc71;box-shadow:0 0 12px rgba(46,204,113,0.3);}

@media (max-width:600px){
  .timer-bar-track{height:2px;}
  .opp-score-bar-track{height:2px;margin:3px -6px -4px;}
  .hint-chips{gap:3px;margin-bottom:3px;}
  .hint-chip{font-size:9px;padding:2px 6px;}
  .reaction-row{padding:3px 0 1px;gap:4px;}
  .reaction-btn{font-size:15px;padding:3px 6px;}
  .seven-overlay{padding:6px 10px;margin-top:5px;}
  .seven-penalty-count{font-size:16px;}
  .chain-seven-pip{width:18px;height:18px;font-size:9px;}
  .floating-reactions{right:8px;}
  .fr-emoji{font-size:24px;}
}

/* ── In-game Tutorial ── */
.tut-game-overlay{position:fixed;inset:0;background:rgba(0,0,0,0.0);pointer-events:none;z-index:490;}
.tut-focused{position:relative;z-index:491;border-radius:14px;
  box-shadow:0 0 0 4px rgba(212,168,67,0.9),0 0 0 100vmax rgba(0,0,0,0.72),0 0 24px 8px rgba(212,168,67,0.35);
  animation:tut-ring 1.6s ease-in-out infinite;}
@keyframes tut-ring{0%,100%{box-shadow:0 0 0 4px rgba(212,168,67,0.9),0 0 0 100vmax rgba(0,0,0,0.72),0 0 24px 8px rgba(212,168,67,0.35);}50%{box-shadow:0 0 0 7px rgba(212,168,67,0.6),0 0 0 100vmax rgba(0,0,0,0.72),0 0 32px 14px rgba(212,168,67,0.2);}}
.tut-game-box{position:fixed;bottom:16px;left:50%;transform:translateX(-50%);z-index:600;
  background:linear-gradient(160deg,#0d2318,#081a10);border:1.5px solid var(--gold);
  border-radius:18px;padding:16px 18px 12px;max-width:340px;width:calc(100% - 32px);
  text-align:center;box-shadow:0 20px 60px rgba(0,0,0,0.85);}
.tut-game-progress{display:flex;gap:4px;justify-content:center;margin-bottom:12px;flex-wrap:wrap;}
.tut-game-dot{width:7px;height:7px;border-radius:50%;background:rgba(255,255,255,0.12);}
.tg-dot-active{background:var(--gold);transform:scale(1.4);}
.tg-dot-done{background:rgba(212,168,67,0.4);}
.tut-game-msg{font-size:15px;font-weight:800;color:var(--gold);margin-bottom:6px;letter-spacing:0.2px;}
.tut-game-sub{font-size:12px;color:rgba(240,235,224,0.8);line-height:1.6;margin-bottom:10px;}
.tut-action-hint{font-size:13px;font-weight:800;color:#2ecc71;margin-bottom:10px;letter-spacing:0.3px;}
.tut-bounce{animation:tut-blink 0.9s ease-in-out infinite alternate;}
@keyframes tut-blink{from{opacity:0.6;transform:scale(0.95);}to{opacity:1;transform:scale(1.05);}}
.tut-game-skip{background:rgba(255,255,255,0.08);border:1px solid rgba(255,255,255,0.12);color:rgba(240,235,224,0.6);border-radius:8px;padding:7px 16px;font-size:12px;font-weight:700;cursor:pointer;font-family:'Nunito',sans-serif;margin-bottom:4px;}
.tut-game-done{background:linear-gradient(135deg,#2ecc71,#27ae60);border:none;color:#fff;border-radius:10px;padding:10px 22px;font-size:13px;font-weight:800;cursor:pointer;font-family:'Nunito',sans-serif;margin-bottom:4px;}
.tut-game-counter{font-size:10px;color:rgba(240,235,224,0.3);margin-top:4px;letter-spacing:0.5px;}

/* ── Lobby extra buttons ── */
.lobby-extra-btns{display:flex;gap:10px;margin-top:12px;}
.lobby-extra-btn{flex:1;padding:10px;border-radius:12px;border:1px solid rgba(212,168,67,0.3);background:rgba(212,168,67,0.07);color:var(--gold);font-size:12px;font-weight:700;cursor:pointer;font-family:'Nunito',sans-serif;letter-spacing:0.5px;transition:all 0.2s;}
.lobby-extra-btn:hover{background:rgba(212,168,67,0.15);}

/* ── Tutorial ── */
.tutorial-overlay{position:fixed;inset:0;background:rgba(0,0,0,0.75);display:flex;align-items:center;justify-content:center;z-index:3000;padding:16px;}
.tutorial-box{background:linear-gradient(160deg,#0d2318,#081a10);border:1px solid rgba(212,168,67,0.35);border-radius:20px;padding:28px 24px 22px;max-width:340px;width:100%;position:relative;text-align:center;box-shadow:0 24px 64px rgba(0,0,0,0.7);}
.tutorial-progress{display:flex;gap:5px;justify-content:center;margin-bottom:18px;flex-wrap:wrap;}
.tut-dot{width:8px;height:8px;border-radius:50%;background:rgba(255,255,255,0.15);cursor:pointer;transition:all 0.2s;}
.tut-dot-active{background:var(--gold);transform:scale(1.3);}
.tut-dot-done{background:rgba(212,168,67,0.4);}
.tutorial-icon{font-size:44px;margin-bottom:12px;line-height:1;}
.tutorial-title{font-size:17px;font-weight:800;color:var(--gold);margin-bottom:10px;letter-spacing:0.3px;}
.tutorial-desc{font-size:13px;color:rgba(240,235,224,0.85);line-height:1.6;margin-bottom:22px;}
.tutorial-nav{display:flex;align-items:center;gap:10px;justify-content:space-between;}
.tut-btn{padding:10px 18px;border-radius:10px;border:none;font-size:13px;font-weight:800;cursor:pointer;font-family:'Nunito',sans-serif;transition:all 0.2s;}
.tut-prev{background:rgba(255,255,255,0.08);color:rgba(240,235,224,0.6);}
.tut-prev:disabled{opacity:0.3;cursor:default;}
.tut-next{background:linear-gradient(135deg,var(--gold),var(--gold2));color:#080f0d;}
.tut-finish{background:linear-gradient(135deg,#2ecc71,#27ae60);color:#fff;}
.tut-counter{font-size:11px;color:rgba(240,235,224,0.4);flex:1;text-align:center;}
.tut-close{position:absolute;top:12px;right:14px;background:none;border:none;color:rgba(240,235,224,0.4);font-size:16px;cursor:pointer;line-height:1;padding:4px;}
.tut-close:hover{color:rgba(240,235,224,0.8);}

/* ── Rulebook ── */
.rulebook-box{background:linear-gradient(160deg,#0d2318,#081a10);border:1px solid rgba(212,168,67,0.35);border-radius:20px;padding:0;max-width:360px;width:100%;max-height:80vh;display:flex;flex-direction:column;box-shadow:0 24px 64px rgba(0,0,0,0.7);}
.rulebook-header{display:flex;align-items:center;justify-content:space-between;padding:18px 20px 14px;border-bottom:1px solid rgba(212,168,67,0.15);}
.rulebook-title{font-size:16px;font-weight:800;color:var(--gold);letter-spacing:0.5px;}
.rulebook-scroll{overflow-y:auto;padding:12px 20px 20px;display:flex;flex-direction:column;gap:14px;}
.rule-item{background:rgba(255,255,255,0.03);border:1px solid rgba(255,255,255,0.06);border-radius:10px;padding:12px 14px;}
.rule-heading{font-size:12px;font-weight:800;color:var(--gold);text-transform:uppercase;letter-spacing:0.8px;margin-bottom:5px;}
.rule-body{font-size:12px;color:rgba(240,235,224,0.8);line-height:1.6;}

/* ── My score bar ── */
.my-score-bar-track{height:3px;background:rgba(255,255,255,0.08);border-radius:0 0 12px 12px;overflow:hidden;margin:6px -12px -10px;}

/* ── Emoji keyboard input ── */
.emoji-kbd-input{width:32px;height:32px;border-radius:8px;border:1px solid rgba(212,168,67,0.4);background:rgba(212,168,67,0.1);color:var(--gold);font-size:17px;text-align:center;padding:0;cursor:pointer;font-family:inherit;outline:none;}
.emoji-kbd-input::placeholder{color:var(--gold);opacity:0.7;}

/* ── Kick confirm popup ── */
.kick-confirm-overlay{position:fixed;inset:0;background:rgba(0,0,0,0.6);display:flex;align-items:center;justify-content:center;z-index:2000;}
.kick-confirm-box{background:#0d2318;border:1px solid rgba(212,168,67,0.3);border-radius:16px;padding:24px 28px;max-width:280px;width:90%;text-align:center;box-shadow:0 20px 60px rgba(0,0,0,0.6);}
.kick-confirm-title{font-size:15px;font-weight:800;color:var(--gold);margin-bottom:10px;letter-spacing:0.5px;}
.kick-confirm-msg{font-size:13px;color:rgba(240,235,224,0.8);margin-bottom:20px;line-height:1.4;}
.kick-confirm-btns{display:flex;gap:10px;justify-content:center;}
.kick-confirm-cancel{flex:1;padding:10px;border-radius:10px;border:1px solid rgba(255,255,255,0.15);background:rgba(255,255,255,0.05);color:rgba(240,235,224,0.7);font-size:13px;font-weight:700;cursor:pointer;font-family:'Nunito',sans-serif;}
.kick-confirm-yes{flex:1;padding:10px;border-radius:10px;border:none;background:linear-gradient(135deg,#c0392b,#e74c3c);color:#fff;font-size:13px;font-weight:800;cursor:pointer;font-family:'Nunito',sans-serif;}
.kick-confirm-cancel:hover{background:rgba(255,255,255,0.1);}
.kick-confirm-yes:hover{background:linear-gradient(135deg,#e74c3c,#c0392b);}

/* ── Drag-to-discard ── */
.card-drag-lift .card{box-shadow:0 20px 40px rgba(0,0,0,0.6),0 0 0 2px var(--gold)!important;filter:brightness(1.1);}
.card-drag-ready .card{box-shadow:0 24px 48px rgba(0,0,0,0.7),0 0 0 3px #2ecc71!important;filter:brightness(1.15);}
.drag-drop-hint{position:absolute;top:-28px;left:50%;transform:translateX(-50%);background:#2ecc71;color:#080f0d;font-size:9px;font-weight:800;padding:3px 7px;border-radius:8px;white-space:nowrap;letter-spacing:0.5px;pointer-events:none;}
.felt-drop-active .felt-label{color:#2ecc71!important;font-weight:700;}
.felt-drop-active .card-sm{box-shadow:0 0 0 2px #2ecc71,0 0 16px rgba(46,204,113,0.5)!important;animation:drop-zone-glow 0.5s infinite;}
@keyframes drop-zone-glow{0%,100%{box-shadow:0 0 0 2px #2ecc71,0 0 12px rgba(46,204,113,0.4);}50%{box-shadow:0 0 0 3px #2ecc71,0 0 20px rgba(46,204,113,0.7);}}

/* ── Round Replay ── */
.replay-toggle-btn{background:rgba(212,168,67,0.1);border:1px solid rgba(212,168,67,0.3);border-radius:9px;color:var(--gold);font-size:12px;font-weight:700;padding:7px 16px;cursor:pointer;font-family:'Nunito',sans-serif;letter-spacing:0.5px;transition:all 0.2s;}
.replay-toggle-btn:hover{background:rgba(212,168,67,0.2);}
.replay-section{padding:12px 0;border-top:1px solid var(--border);margin-bottom:12px;display:flex;flex-direction:column;gap:12px;}
.replay-player{padding:10px 12px;background:rgba(255,255,255,0.03);border:1px solid rgba(255,255,255,0.07);border-radius:12px;}
.replay-winner{background:rgba(212,168,67,0.08);border-color:rgba(212,168,67,0.3);}
.replay-elim{opacity:0.45;}
.replay-player-name{display:flex;align-items:center;gap:8px;margin-bottom:8px;font-size:13px;font-weight:700;}
.replay-show-badge{background:linear-gradient(135deg,var(--gold),var(--gold2));color:#080f0d;font-size:9px;font-weight:800;padding:2px 7px;border-radius:10px;letter-spacing:0.5px;}
.replay-count{margin-left:auto;font-size:11px;color:var(--gold);font-weight:700;}
.replay-hand{display:flex;gap:4px;flex-wrap:wrap;align-items:flex-end;}
`;