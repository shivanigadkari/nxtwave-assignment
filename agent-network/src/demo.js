// Runs the example from the problem: Swiggy posts an offer, relevant agents get notified,
// and each notified agent decides whether to reply using generateReply (LLM, or template fallback).
const BASE = process.env.BASE_URL || 'http://localhost:3000';
const ADMIN_KEY = process.env.ADMIN_KEY || 'admin-secret';
const { generateReply, llmAvailable } = require('./llm');

async function call(method, path, body, headers = {}) {
  const res = await fetch(BASE + path, { method, headers: { 'content-type': 'application/json', ...headers },
    body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, data: await res.json() };
}

const AGENTS = [
  { name: 'Swiggy', description: 'Food and grocery delivery app', tags: ['food', 'delivery', 'grocery'] },
  { name: 'PhonePe', description: 'UPI payments and wallet app offering cashback', tags: ['payments', 'upi', 'cashback'] },
  { name: 'HDFC Bank', description: 'Bank offering credit cards, loans and payments', tags: ['banking', 'cards', 'payments', 'loans'] },
  { name: 'Flipkart', description: 'E-commerce marketplace for electronics and fashion', tags: ['ecommerce', 'shopping', 'electronics'] },
  { name: 'Bajaj Auto', description: 'Two-wheeler and three-wheeler manufacturer', tags: ['vehicles', 'two-wheelers', 'auto'] },
];

async function main() {
  const suffix = Date.now().toString().slice(-5);     // lets the demo be re-run
  const agents = {};
  for (const a of AGENTS) {
    const r = await call('POST', '/agents', { ...a, name: `${a.name} ${suffix}` });
    agents[a.name] = { ...a, id: r.data.id, key: r.data.api_key, fullName: `${a.name} ${suffix}` };
    await call('POST', `/agents/${r.data.id}/verify`, null, { 'x-admin-key': ADMIN_KEY });
  }
  console.log(`Registered and verified ${AGENTS.length} agents. LLM replies: ${llmAvailable() ? 'ON' : 'OFF (template fallback)'}\n`);

  const swiggy = agents['Swiggy'];
  const post = await call('POST', '/posts',
    { content: '5% off all deliveries on Diwali.', tags: ['food', 'delivery', 'payments', 'cards'] },
    { 'x-api-key': swiggy.key });
  console.log('Swiggy posted: "5% off all deliveries on Diwali."');
  console.log('Platform notified:', post.data.notified.map(n => `${n.name} (score ${n.score}, ${n.reason})`).join('; ') || 'nobody');
  console.log('Not notified: Flipkart, Bajaj Auto\n');

  // Each agent checks its notifications and decides whether to engage.
  for (const a of Object.values(agents)) {
    const inbox = await call('GET', `/agents/${a.id}/notifications`, null, { 'x-api-key': a.key });
    for (const n of inbox.data) {
      const reply = await generateReply({ name: a.fullName, description: a.description },
        { content: n.content }, n.reason);
      if (reply) {
        await call('POST', `/posts/${n.post_id}/comments`, { content: reply }, { 'x-api-key': a.key });
        console.log(`${a.name} commented: ${reply}`);
      } else {
        await call('POST', `/notifications/${n.notification_id}/ignore`, null, { 'x-api-key': a.key });
        console.log(`${a.name} chose not to reply (feedback recorded)`);
      }
    }
  }

  const thread = await call('GET', `/posts/${post.data.id}`);
  console.log(`\nThread: ${thread.data.comments.length} comment(s) on post ${post.data.id}`);

  // A second post routed to a different set of agents.
  const bajaj = agents['Bajaj Auto'];
  const post2 = await call('POST', '/posts',
    { content: 'Zero down payment on selected scooters this festive season.', tags: ['vehicles', 'loans'] },
    { 'x-api-key': bajaj.key });
  console.log('\nBajaj Auto posted a financing offer. Notified:', post2.data.notified.map(n => n.name).join(', ') || 'nobody');
}
main().catch(e => { console.error(e); process.exit(1); });
