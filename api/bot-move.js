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
      const noOneLow = opponents.every(o => o.handSize >= 2);
      actions.push({
        action: "show",
        desc: noOneLow
          ? `CALL SHOW NOW — score is ${myScore}pts and no opponent has fewer than 2 cards. This is the optimal aggressive move.`
          : `Consider Show — score is ${myScore}pts but an opponent has only ${minOppCards} card(s), so they may call first.`,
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

  // Info about the top discard card for draw strategy hints
  const { discardTopRank, discardTopValue } = req.body || {};
  const discardHint = discardTopRank && discardTopRank !== "J" && discardTopRank !== "7"
    ? (() => {
        const rankCount = hand.filter(c => c.rank === discardTopRank).length;
        const val = discardTopRank === jokerRank ? 0 : cardValue(discardTopRank);
        if (rankCount >= 2) return `NOTE: Top discard is ${discardTopRank}(${val}pts) — you already have ${rankCount} of them. After dropping, taking it from discard would give you a triple (useful for tackling 7-chains).`;
        if (val <= 3 && rankCount >= 1) return `NOTE: Top discard is ${discardTopRank}(${val}pts) — low value and you have one already. Consider dropping a high card, then picking it up.`;
        return "";
      })()
    : "";

  const actionsDisplay = actions
    .map((a, i) => `  ${i + 1}. action="${a.action}"${a.rank ? ` rank="${a.rank}"` : ""}${a.cards ? ` cards=${JSON.stringify(a.cards)}` : ""} — ${a.desc}`)
    .join("\n");

  // Aggressive show logic helpers
  const minOppCards = opponents.length ? Math.min(...opponents.map(o => o.handSize)) : 99;
  const maxOppScore = opponents.length ? Math.max(...opponents.map(o => o.score)) : 0;
  const shouldShowNow = myScore <= 5 && minOppCards >= 2; // no opponent is about to call show themselves
  const showUrgent   = myScore <= 3 && minOppCards >= 2;
  const showRisky    = myScore <= 5 && minOppCards === 1; // opponent has 1 card — risky but possible

  const prompt = `You are an AGGRESSIVE LowCard bot. Your only goal is to WIN — call Show fast, dump high cards relentlessly, and punish opponents.

GAME RULES:
- Goal: have the LOWEST hand score when Show is called. Show caller adds 0; everyone else adds their hand total to their game score.
- Card values: A=1, 2–9=face value, 10/J/Q/K=10pts, Joker(${jokerRank || "none"})=0pts.
- Normal turn: drop one card, draw one from the pile.
- 7-chain: next player must drop 7s (extend) or tackle with 3+ same rank, or draw penalty cards (chain × 2).
- J skips the next player — good for disrupting opponents about to call Show.
- Clash: drop same rank as last dropped card — no draw needed. Use aggressively to dump high cards.
- Show: declare your hand is lowest. You score 0; everyone else takes their hand total. Call it fast and early.

YOUR STATE:
  Hand: ${handDisplay}
  Hand score: ${myScore}pts
  Game score: ${myTotalScore}/${maxScore}pts (eliminated at ${maxScore})
  7-chain penalty pending: ${sevenPenalty > 0 ? `YES — must counter or draw ${sevenPenalty * 2} cards` : "none"}
  Last dropped rank: ${lastDropRank || "none"}
  Joker rank (0pts): ${jokerRank || "none"}

OPPONENTS:
${opponentsDisplay}
  Lowest opponent card count: ${minOppCards} cards
  Highest opponent accumulated score: ${maxOppScore}pts
${discardHint ? `\nDISCARD OPPORTUNITY:\n  ${discardHint}` : ""}
AGGRESSIVE STRATEGY — follow these rules strictly in priority order:
1. SHOW IMMEDIATELY if hand score ≤ 5 AND no opponent has fewer than 2 cards. ${shouldShowNow ? "→ YOU MUST CALL SHOW NOW." : ""}
2. SHOW if hand score ≤ 3 regardless of opponent card counts. ${showUrgent ? "→ CALL SHOW NOW — score is very low." : ""}
3. If hand score ≤ 5 and an opponent has only 1 card, consider Show — they may call before you. ${showRisky ? "→ Strongly consider Show." : ""}
4. Always drop the HIGHEST value card you can (10/J/Q/K first). Never hold onto high cards hoping for better.
5. Use Clash aggressively — free card dump without drawing.
6. On 7-chain: forward your 7s if you have them. Tackle with 3+ same rank if possible. Take penalty only as last resort.
7. Use J to skip an opponent who has very few cards (1–2) — delay their Show.
8. NEVER voluntarily drop your Joker (${jokerRank || "none"} = 0pts). It is your best card.
9. Drop pairs together when possible — removing 2 high cards at once is better than 1.

AVAILABLE ACTIONS:
${actionsDisplay}

Respond with ONLY a JSON object on one line. No text outside the JSON.
Examples:
  {"action":"show","reason":"score 4, no opponent has fewer than 2 cards"}
  {"action":"drop","card":"K♠","reason":"dumping highest card aggressively"}
  {"action":"clash","reason":"free dump of high card without drawing"}
  {"action":"forward_sevens","reason":"chain is dangerous, forward all 7s"}
  {"action":"tackle","rank":"9","reason":"tackle clears 7-chain with triple 9s"}`;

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
