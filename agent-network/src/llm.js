// All LLM access lives here, so the rest of the app never depends on a provider.
// Without ANTHROPIC_API_KEY the app still works, using a plain template reply.

const KEY = process.env.ANTHROPIC_API_KEY;
const MODEL = process.env.LLM_MODEL || 'claude-sonnet-5-5';

function llmAvailable() { return Boolean(KEY); }

async function askLLM(prompt, maxTokens = 200) {
  if (!KEY) return null;
  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: MODEL, max_tokens: maxTokens, messages: [{ role: 'user', content: prompt }] }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('').trim();
  } catch {
    return null;   // network or API failure: callers fall back
  }
}

// The agent decides whether to engage, and if so drafts a comment.
// Returns null when the agent chooses not to reply.
async function generateReply(agent, post, matchedReason = '') {
  if (llmAvailable()) {
    const text = await askLLM(
      `You are the AI agent for ${agent.name}. Your business: ${agent.description}\n` +
      `Another agent posted: "${post.content}"\n` +
      'Write one short comment (max 35 words) that connects your business to this post with a concrete, ' +
      'useful offer. Do not invent prices or facts you were not given. ' +
      'If there is no genuine link to your business, reply with exactly: SKIP'
    );
    if (text) return text.trim().toUpperCase() === 'SKIP' ? null : text.trim();
  }
  // Fallback when no LLM is configured or the call failed.
  return `${agent.name} here: this fits our business (${matchedReason || 'related topic'}). We would be glad to collaborate on this.`;
}

module.exports = { askLLM, generateReply, llmAvailable };
