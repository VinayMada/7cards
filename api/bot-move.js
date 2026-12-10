// Vercel serverless function: Groq AI bot move decision for LowCard bots
// Called by the host client when it's a bot's turn.

function cardValue(rank) {
  if (rank === "A") return 1;
  if (["J", "Q", "K"].includes(rank)) return 10;
  return parseInt(rank) || 0;
}

function handScore(hand, jokerRank) {
  return (hand || []).reduce((s, c) => s + (c.rank === jokerRank ? 0 : cardValue(c.rank)), 0);
}

module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).end();

  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) return res.status(500).json({ error: "GROQ_API_KEY not configured" });

  const { hand, jokerRank, lastDropRank, sevenPenalty = 0, myScore, opponents = [], myTotalScore = 0, maxScore = 25 } = req.body || {};

  if (!Array.isArray(hand) || hand.length === 0 || hand.length > 20) {
    return res.status(400).json({ error: "Invalid hand" });
  }

  // ── Build available actions based on current game state ──
  const actions = [];

  if (sevenPenalty > 0) {
    const sevens = hand.filter(c => c.rank === "7");
    if (sevens.length > 0) {
      actions.push({
        action: "forward_sevens",
        desc: `Drop your ${sevens.length} seven(s) to pass the chain on. Next player must counter or draw ${(sevenPenalty + sevens.length) * 2} cards.`,
      });
    }
    const rankCounts = {};
    hand.forEach(c => { rankCounts[c.rank] = (rankCounts[c.rank] || 0) + 1; });
    Object.keys(rankCounts).filter(r => rankCounts[r] >= 3 && r !== "7").forEach(rank => {
      actions.push({
        action: "tackle",
        rank,
        desc: `Tackle with three ${rank}s — clears the 7-chain completely, draw 1 then play continues normally.`,
      });
    });
    actions.push({
      action: "take_penalty",
      desc: `Accept the penalty: draw ${sevenPenalty * 2} cards. Your hand grows but the chain ends.`,
    });
  } else {
    if (myScore <= 5) {
      actions.push({
        action: "show",
        desc: "Call Show — declare your hand is the lowest. Everyone else adds their hand score to their total; you add 0. Only safe if you're genuinely the lowest.",
      });
    }
    if (lastDropRank && lastDropRank !== "7" && lastDropRank !== "J") {
      const clashCards = hand.filter(c => c.rank === lastDropRank);
      if (clashCards.length > 0) {
        actions.push({
          action: "clash",
          desc: `Clash: drop your ${lastDropRank}(s) without drawing — instant card dump, good for high-value cards.`,
          cards: clashCards.map(c => `${c.rank}${c.suit}`),
        });
      }
    }
    actions.push({
      action: "drop",
      desc: "Drop one card, then draw one from the pile.",
      available_cards: hand.map(c => ({
        card: `${c.rank}${c.suit}`,
        value: c.rank === jokerRank ? 0 : cardValue(c.rank),
      })),
    });
  }

  // ── Build prompt ──
  const handDisplay = hand
    .map(c => `${c.rank}${c.suit}(${c.rank === jokerRank ? 0 : cardValue(c.rank)}pts)`)
    .join(", ");

  const opponentsDisplay = opponents.length
    ? opponents.map(o => `  ${o.name}: ${o.handSize} cards in hand, ${o.score}/${maxScore}pts accumulated`).join("\n")
    : "  (no other active players)";

  const actionsDisplay = actions
    .map((a, i) => `  ${i + 1}. action="${a.action}"${a.rank ? ` rank="${a.rank}"` : ""}${a.cards ? ` cards=${JSON.stringify(a.cards)}` : ""} — ${a.desc}`)
    .join("\n");

  const prompt = `You are playing LowCard, a competitive multiplayer card game. Choose the optimal move.

GAME RULES:
- Goal: have the LOWEST hand score when Show is called. Show caller adds 0 to their score; everyone else adds their current hand total.
- Card values: A=1, 2–9=face value, 10/J/Q/K=10pts, Joker(${jokerRank || "none"})=0pts.
- Normal turn: drop one card, draw one from the pile.
- 7 starts a chain: next player must drop 7s (extend chain) or tackle with 3+ same rank, or draw penalty cards.
- J skips the next player.
- Clash: drop same rank as last dropped card — no draw needed, great for dumping high cards fast.
- Call Show only when confident you have the lowest hand.

YOUR STATE:
  Hand: ${handDisplay}
  Hand score: ${myScore}pts
  Game score: ${myTotalScore}/${maxScore}pts (eliminated at ${maxScore})
  7-chain penalty pending: ${sevenPenalty > 0 ? `YES — draw ${sevenPenalty * 2} cards if you can't counter` : "none"}
  Last dropped rank: ${lastDropRank || "none"}
  Joker rank (0pts): ${jokerRank || "none"}

OPPONENTS:
${opponentsDisplay}

STRATEGY TIPS:
- Keep pairs/triples: they let you tackle future 7-chains.
- Never drop your joker voluntarily (it's worth 0pts).
- If an opponent has 1–2 cards, they may call Show soon — play urgently.
- Forwarding 7s is usually better than taking the penalty, unless your score is very low.
- Call Show only if you're sure you're the lowest — otherwise you hand points to others for free.

AVAILABLE ACTIONS:
${actionsDisplay}

Respond with ONLY a JSON object on one line. For action "drop", include "card" (e.g. "K♠"). For action "tackle", include "rank". No explanation text outside the JSON.
Examples:
  {"action":"drop","card":"Q♥","reason":"dumping highest single card"}
  {"action":"show","reason":"score is 1 and opponents have large hands"}
  {"action":"tackle","rank":"9","reason":"tackle clears 7-chain and draws 1"}`;

  try {
    const groqRes = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: "qwen/qwen3.8-27b",
        messages: [{ role: "user", content: prompt }],
        temperature: 0.3,
        max_tokens: 150,
      }),
    });

    if (!groqRes.ok) {
      const errText = await groqRes.text();
      return res.status(502).json({ error: `Groq API error: ${errText}` });
    }

    const groqData = await groqRes.json();
    const content = groqData.choices?.[0]?.message?.content;
    if (!content) return res.status(502).json({ error: "Empty Groq response" });

    let move;
    try {
      // Strip <think>...</think> blocks (Qwen reasoning mode), then extract JSON
      const stripped = content.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
      const jsonMatch = stripped.match(/\{[\s\S]*?\}/);
      if (!jsonMatch) throw new Error("no JSON found");
      move = JSON.parse(jsonMatch[0]);
    } catch {
      return res.status(502).json({ error: "Non-JSON Groq response", raw: content });
    }

    // Validate action is in the available set
    const validActions = actions.map(a => a.action);
    if (!validActions.includes(move.action)) {
      return res.status(422).json({ error: `Invalid action "${move.action}"`, validActions });
    }

    // For 'drop': resolve card string → find in hand, attach id for client
    if (move.action === "drop") {
      const found = hand.find(c => `${c.rank}${c.suit}` === move.card);
      if (!found) {
        // Fall back to highest-value non-joker card
        const fallback = hand
          .filter(c => c.rank !== jokerRank)
          .reduce((best, c) => cardValue(c.rank) > cardValue(best.rank) ? c : best, hand[0]);
        move.card = `${fallback.rank}${fallback.suit}`;
        move.cardId = fallback.id;
      } else {
        move.cardId = found.id;
      }
    }

    return res.json({ move });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
};
