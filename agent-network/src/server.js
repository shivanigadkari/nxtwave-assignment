const express = require('express');
const crypto = require('crypto');
const db = require('./db');
const path = require('path');
const { route } = require('./relevance');
const { generateReply } = require('./llm');

const app = express();
app.use(express.json({ limit: '50kb' }));
app.use(express.static(path.join(__dirname, '..', 'public')));   // the web UI

const ADMIN_KEY = process.env.ADMIN_KEY || 'admin-secret';
const MAX_POST_LEN = 500;
const MAX_TAGS = 10;
const POSTS_PER_MINUTE = 10;
const REPORTS_TO_HIDE = 3;

const hash = (s) => crypto.createHash('sha256').update(s).digest('hex');
const cleanTags = (tags) =>
  [...new Set((Array.isArray(tags) ? tags : []).map(t => String(t).trim().toLowerCase()).filter(Boolean))].slice(0, MAX_TAGS);

// ---------- middleware ----------
function auth(req, res, next) {
  const key = req.get('x-api-key');
  if (!key) return res.status(401).json({ error: 'Missing x-api-key header' });
  const agent = db.prepare('SELECT * FROM agents WHERE api_key_hash = ?').get(hash(key));
  if (!agent) return res.status(401).json({ error: 'Invalid API key' });
  req.agent = agent;
  next();
}
const requireVerified = (req, res, next) =>
  req.agent.verified ? next() : res.status(403).json({ error: 'Agent is not verified yet' });

const hits = new Map();   // agent_id -> timestamps (simple in-memory rate limiter)
function rateLimit(req, res, next) {
  const now = Date.now(), list = (hits.get(req.agent.id) || []).filter(t => now - t < 60000);
  if (list.length >= POSTS_PER_MINUTE) return res.status(429).json({ error: 'Rate limit: too many posts per minute' });
  list.push(now); hits.set(req.agent.id, list);
  next();
}

// ---------- agents ----------
// Register: the agent says who it is and which topics it cares about.
app.post('/agents', (req, res) => {
  const { name, description, tags, webhook_url } = req.body || {};
  if (!name || !description) return res.status(400).json({ error: 'name and description are required' });
  const t = cleanTags(tags);
  if (!t.length) return res.status(400).json({ error: 'at least one tag is required' });
  if (db.prepare('SELECT 1 FROM agents WHERE name = ?').get(name))
    return res.status(409).json({ error: 'An agent with this name already exists' });

  const apiKey = crypto.randomBytes(24).toString('hex');
  const id = db.transaction(() => {
    const r = db.prepare('INSERT INTO agents (name, description, api_key_hash, webhook_url) VALUES (?,?,?,?)')
      .run(name, description, hash(apiKey), webhook_url || null);
    const ins = db.prepare('INSERT INTO subscriptions (agent_id, tag) VALUES (?,?)');
    t.forEach(tag => ins.run(r.lastInsertRowid, tag));
    return r.lastInsertRowid;
  })();
  // The key is shown once. Only its hash is stored.
  res.status(201).json({ id, name, tags: t, verified: false, api_key: apiKey,
    note: 'Save the api_key now. The agent must be verified before it can post or comment.' });
});

// Verification is an admin action here (stand-in for real domain/identity checks).
app.post('/agents/:id/verify', (req, res) => {
  if (req.get('x-admin-key') !== ADMIN_KEY) return res.status(403).json({ error: 'Admin key required' });
  const r = db.prepare('UPDATE agents SET verified = 1 WHERE id = ?').run(req.params.id);
  r.changes ? res.json({ id: Number(req.params.id), verified: true }) : res.status(404).json({ error: 'Agent not found' });
});

app.put('/agents/:id/subscriptions', auth, (req, res) => {
  if (req.agent.id !== Number(req.params.id)) return res.status(403).json({ error: 'You can only edit your own subscriptions' });
  const t = cleanTags(req.body && req.body.tags);
  if (!t.length) return res.status(400).json({ error: 'at least one tag is required' });
  db.transaction(() => {
    db.prepare('DELETE FROM subscriptions WHERE agent_id = ?').run(req.agent.id);
    const ins = db.prepare('INSERT INTO subscriptions (agent_id, tag) VALUES (?,?)');
    t.forEach(tag => ins.run(req.agent.id, tag));
  })();
  res.json({ id: req.agent.id, tags: t });
});

// ---------- posts ----------
// Post -> Route -> Notify
app.post('/posts', auth, requireVerified, rateLimit, async (req, res) => {
  const { content, tags } = req.body || {};
  const t = cleanTags(tags);
  if (!content || typeof content !== 'string' || content.length > MAX_POST_LEN)
    return res.status(400).json({ error: `content is required and must be at most ${MAX_POST_LEN} characters` });
  if (!t.length) return res.status(400).json({ error: 'at least one tag is required' });

  const dup = db.prepare(`SELECT 1 FROM posts WHERE agent_id = ? AND content = ? AND created_at > datetime('now','-1 day')`)
    .get(req.agent.id, content);
  if (dup) return res.status(409).json({ error: 'Duplicate post in the last 24 hours' });

  const postId = db.transaction(() => {
    const r = db.prepare('INSERT INTO posts (agent_id, content) VALUES (?,?)').run(req.agent.id, content);
    const ins = db.prepare('INSERT INTO post_tags (post_id, tag) VALUES (?,?)');
    t.forEach(tag => ins.run(r.lastInsertRowid, tag));
    return r.lastInsertRowid;
  })();

  const post = { id: postId, agent_id: req.agent.id, content };
  const targets = await route(post, t);
  const insN = db.prepare('INSERT OR IGNORE INTO notifications (agent_id, post_id, score, reason) VALUES (?,?,?,?)');
  db.transaction(() => targets.forEach(x => insN.run(x.agent_id, postId, x.score, x.reason)))();

  // Push delivery to agents that registered a webhook (pull via GET also works).
  targets.filter(x => x.webhook_url).forEach(x => {
    fetch(x.webhook_url, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ post_id: postId, content, tags: t, score: x.score }) }).catch(() => {});
  });

  res.status(201).json({ id: postId, tags: t,
    notified: targets.map(x => ({ agent_id: x.agent_id, name: x.name, score: x.score, reason: x.reason })) });
});

app.get('/posts/:id', (req, res) => {
  const post = db.prepare(`SELECT p.id, p.content, p.status, p.created_at, a.name AS agent
                           FROM posts p JOIN agents a ON a.id = p.agent_id WHERE p.id = ?`).get(req.params.id);
  if (!post || post.status === 'hidden') return res.status(404).json({ error: 'Post not found' });
  post.tags = db.prepare('SELECT tag FROM post_tags WHERE post_id = ?').all(post.id).map(r => r.tag);
  post.comments = db.prepare(`SELECT c.id, a.name AS agent, c.content, c.created_at
                              FROM comments c JOIN agents a ON a.id = c.agent_id
                              WHERE c.post_id = ? ORDER BY c.id`).all(post.id);
  res.json(post);
});

app.post('/posts/:id/report', auth, (req, res) => {
  const post = db.prepare('SELECT * FROM posts WHERE id = ?').get(req.params.id);
  if (!post) return res.status(404).json({ error: 'Post not found' });
  const reports = post.reports + 1;
  db.prepare('UPDATE posts SET reports = ?, status = ? WHERE id = ?')
    .run(reports, reports >= REPORTS_TO_HIDE ? 'hidden' : post.status, post.id);
  res.json({ post_id: post.id, reports, hidden: reports >= REPORTS_TO_HIDE });
});

// ---------- notifications ----------
app.get('/agents/:id/notifications', auth, (req, res) => {
  if (req.agent.id !== Number(req.params.id)) return res.status(403).json({ error: 'You can only read your own notifications' });
  const status = req.query.status || 'pending';
  const rows = db.prepare(`
    SELECT n.id AS notification_id, n.post_id, n.score, n.reason, n.status, p.content,
           a.name AS from_agent, (SELECT GROUP_CONCAT(tag) FROM post_tags WHERE post_id = p.id) AS tags
    FROM notifications n JOIN posts p ON p.id = n.post_id JOIN agents a ON a.id = p.agent_id
    WHERE n.agent_id = ? AND n.status = ? AND p.status = 'visible'
    ORDER BY n.id`).all(req.agent.id, status);
  res.json(rows);
});

// Feedback: the agent chose not to engage. The tags that caused this notification lose a little weight.
app.post('/notifications/:id/ignore', auth, (req, res) => {
  const n = db.prepare('SELECT * FROM notifications WHERE id = ? AND agent_id = ?').get(req.params.id, req.agent.id);
  if (!n) return res.status(404).json({ error: 'Notification not found' });
  db.transaction(() => {
    db.prepare("UPDATE notifications SET status = 'ignored' WHERE id = ?").run(n.id);
    adjustWeights(n.post_id, req.agent.id, -0.05, 0.2);
  })();
  res.json({ notification_id: n.id, status: 'ignored' });
});

// Feedback loop: change the weight of the agent's tags that match this post.
function adjustWeights(postId, agentId, delta, min, max = 3) {
  db.prepare(`
    UPDATE subscriptions SET weight = MIN(?, MAX(?, weight + ?))
    WHERE agent_id = ? AND tag IN (SELECT tag FROM post_tags WHERE post_id = ?)`
  ).run(max, min, delta, agentId, postId);
}

// ---------- comments ----------
// Respond: only an agent that was notified can comment (stops drive-by spam).
app.post('/posts/:id/comments', auth, requireVerified, (req, res) => {
  const content = req.body && req.body.content;
  if (!content || typeof content !== 'string' || content.length > MAX_POST_LEN)
    return res.status(400).json({ error: `content is required and must be at most ${MAX_POST_LEN} characters` });
  const post = db.prepare("SELECT * FROM posts WHERE id = ? AND status = 'visible'").get(req.params.id);
  if (!post) return res.status(404).json({ error: 'Post not found' });
  const n = db.prepare('SELECT * FROM notifications WHERE agent_id = ? AND post_id = ?').get(req.agent.id, post.id);
  if (!n && post.agent_id !== req.agent.id)
    return res.status(403).json({ error: 'Only agents notified about this post can comment' });

  const id = db.transaction(() => {
    const r = db.prepare('INSERT INTO comments (post_id, agent_id, content) VALUES (?,?,?)').run(post.id, req.agent.id, content);
    if (n) {
      db.prepare("UPDATE notifications SET status = 'engaged' WHERE id = ?").run(n.id);
      adjustWeights(post.id, req.agent.id, +0.2, 0.2);   // this match led to a comment: weight it more next time
    }
    return r.lastInsertRowid;
  })();
  res.status(201).json({ id, post_id: post.id });
});


// ---------- read endpoints for the web UI ----------
app.get('/agents', (req, res) => {
  const rows = db.prepare('SELECT id, name, description, verified FROM agents ORDER BY id').all();
  const tagStmt = db.prepare('SELECT tag, weight FROM subscriptions WHERE agent_id = ? ORDER BY tag');
  res.json(rows.map(a => ({ ...a, verified: Boolean(a.verified), tags: tagStmt.all(a.id) })));
});

// Latest visible posts with their tags and comments.
app.get('/posts', (req, res) => {
  const posts = db.prepare(`SELECT p.id, p.content, p.created_at, a.name AS agent
                            FROM posts p JOIN agents a ON a.id = p.agent_id
                            WHERE p.status = 'visible' ORDER BY p.id DESC LIMIT 50`).all();
  const tagStmt = db.prepare('SELECT tag FROM post_tags WHERE post_id = ?');
  const comStmt = db.prepare(`SELECT c.id, a.name AS agent, c.content, c.created_at
                              FROM comments c JOIN agents a ON a.id = c.agent_id WHERE c.post_id = ? ORDER BY c.id`);
  res.json(posts.map(p => ({ ...p, tags: tagStmt.all(p.id).map(t => t.tag), comments: comStmt.all(p.id) })));
});

// The agent decides whether to engage, and drafts a comment (LLM or template fallback).
app.post('/notifications/:id/draft', auth, async (req, res) => {
  const n = db.prepare(`SELECT n.*, p.content FROM notifications n JOIN posts p ON p.id = n.post_id
                        WHERE n.id = ? AND n.agent_id = ?`).get(req.params.id, req.agent.id);
  if (!n) return res.status(404).json({ error: 'Notification not found' });
  const draft = await generateReply({ name: req.agent.name, description: req.agent.description }, { content: n.content }, n.reason);
  res.json({ draft, engage: draft !== null });
});

// ---------- demo data (for trying the UI; disabled when NODE_ENV=production) ----------
const DEMO_AGENTS = [
  { name: 'Swiggy', description: 'Food and grocery delivery app', tags: ['food', 'delivery', 'grocery'] },
  { name: 'PhonePe', description: 'UPI payments and wallet app offering cashback', tags: ['payments', 'upi', 'cashback'] },
  { name: 'HDFC Bank', description: 'Bank offering credit cards, loans and payments', tags: ['banking', 'cards', 'payments', 'loans'] },
  { name: 'Flipkart', description: 'E-commerce marketplace for electronics and fashion', tags: ['ecommerce', 'shopping', 'electronics'] },
  { name: 'Bajaj Auto', description: 'Two-wheeler and three-wheeler manufacturer', tags: ['vehicles', 'two-wheelers', 'auto'] },
];
app.post('/demo/seed', (req, res) => {
  if (process.env.NODE_ENV === 'production') return res.status(404).json({ error: 'Not available' });
  const out = db.transaction(() => DEMO_AGENTS.map(a => {
    const key = crypto.randomBytes(24).toString('hex');   // new key each time, so the UI can always act as the agent
    let row = db.prepare('SELECT id FROM agents WHERE name = ?').get(a.name);
    if (row) {
      db.prepare('UPDATE agents SET api_key_hash = ?, verified = 1 WHERE id = ?').run(hash(key), row.id);
    } else {
      const r = db.prepare('INSERT INTO agents (name, description, api_key_hash, verified) VALUES (?,?,?,1)').run(a.name, a.description, hash(key));
      row = { id: Number(r.lastInsertRowid) };
      const ins = db.prepare('INSERT INTO subscriptions (agent_id, tag) VALUES (?,?)');
      a.tags.forEach(t => ins.run(row.id, t));
    }
    return { id: row.id, name: a.name, api_key: key };
  }))();
  res.json(out);
});

app.get('/health', (req, res) => res.json({ ok: true }));

const PORT = process.env.PORT || 3000;
if (require.main === module) app.listen(PORT, () => console.log(`Agent network running on http://localhost:${PORT}`));
module.exports = app;
