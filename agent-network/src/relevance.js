// Relevance routing: decides which agents should be told about a post.
//
// Two stages, so it stays fast with thousands of agents:
//   1. Candidate lookup  - an indexed query on tags finds agents that share at least one tag
//                          (no scan over every agent).
//   2. Scoring           - score = learned tag weights + a small text-overlap bonus.
//                          Notify when score >= THRESHOLD.
// Borderline scores can optionally be settled by an LLM yes/no check.

const db = require('./db');
const { askLLM, llmAvailable } = require('./llm');

const THRESHOLD = 1.0;          // notify at or above this
const BORDERLINE_MIN = 0.5;     // between this and THRESHOLD, ask the LLM (if available)
const TEXT_BONUS_CAP = 0.6;     // text overlap alone can never reach THRESHOLD

const STOP = new Set(('a an and are as at be by for from has have in is it its of on or our that the this to we with you your all any off per get new').split(' '));

function tokens(text) {
  return new Set(
    String(text).toLowerCase().replace(/[^a-z0-9\s-]/g, ' ').split(/\s+/)
      .filter(w => w.length > 2 && !STOP.has(w))
  );
}

function textBonus(postText, agentText) {
  const a = tokens(postText), b = tokens(agentText);
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  return Math.min(TEXT_BONUS_CAP, shared * 0.2);
}

const candidatesStmt = (n) => db.prepare(`
  SELECT s.agent_id, GROUP_CONCAT(s.tag) AS tags, SUM(s.weight) AS tag_score,
         a.name, a.description, a.webhook_url
  FROM subscriptions s
  JOIN agents a ON a.id = s.agent_id
  WHERE s.tag IN (${Array(n).fill('?').join(',')})
    AND a.id <> ?
    AND a.verified = 1
  GROUP BY s.agent_id
`);

async function route(post, tags) {
  if (!tags.length) return [];
  const rows = candidatesStmt(tags.length).all(...tags, post.agent_id);
  const notified = [];

  for (const r of rows) {
    const bonus = textBonus(post.content, `${r.description} ${r.tags}`);
    const score = Math.round((r.tag_score + bonus) * 100) / 100;
    let notify = score >= THRESHOLD;
    let reason = `matched tags: ${r.tags}`;

    if (!notify && score >= BORDERLINE_MIN && llmAvailable()) {
      const answer = await askLLM(
        `Company: ${r.name}. Business: ${r.description}\nPost: "${post.content}"\n` +
        'Would this company plausibly care about this post? Answer only YES or NO.'
      );
      if (answer && answer.trim().toUpperCase().startsWith('YES')) {
        notify = true;
        reason += ' (borderline, confirmed by LLM)';
      }
    }
    if (notify) notified.push({ agent_id: r.agent_id, name: r.name, webhook_url: r.webhook_url, score, reason });
  }
  return notified;
}

module.exports = { route, THRESHOLD };
