// Seeds the Cockroach Mode demo: refund requests in OPS, plus some processed history.
// Run on your own computer:
//   export ATLASSIAN_SITE=your-site.atlassian.net
//   export ATLASSIAN_EMAIL=you@example.com
//   export ATLASSIAN_API_TOKEN=...   (from id.atlassian.com, never commit it)
//   npm run seed

const { ATLASSIAN_SITE, ATLASSIAN_EMAIL, ATLASSIAN_API_TOKEN } = process.env;
if (!ATLASSIAN_SITE || !ATLASSIAN_EMAIL || !ATLASSIAN_API_TOKEN) {
  console.error('Set ATLASSIAN_SITE, ATLASSIAN_EMAIL and ATLASSIAN_API_TOKEN first.');
  process.exit(1);
}
const auth = Buffer.from(`${ATLASSIAN_EMAIL}:${ATLASSIAN_API_TOKEN}`).toString('base64');
const headers = { Authorization: `Basic ${auth}`, Accept: 'application/json', 'Content-Type': 'application/json' };
const PROJECT_KEYS = ['OPS'];

// Check the login first, so a wrong email or token gives a clear message.
{
  const me = await fetch(`https://${ATLASSIAN_SITE}/rest/api/3/myself`, { headers: { Authorization: `Basic ${auth}`, Accept: 'application/json' } });
  if (!me.ok) {
    console.error(`Login failed (${me.status}). Check ATLASSIAN_EMAIL and ATLASSIAN_API_TOKEN. Use a classic API token ("Create API token", not "with scopes").`);
    process.exit(1);
  }
  const who = await me.json();
  console.log(`Logged in as ${who.displayName}.`);
  for (const key of PROJECT_KEYS) {
    const p = await fetch(`https://${ATLASSIAN_SITE}/rest/api/3/project/${key}`, { headers: { Authorization: `Basic ${auth}`, Accept: 'application/json' } });
    if (!p.ok) {
      console.error(`Space with key ${key} not found or not visible to ${who.displayName} (${p.status}). Check the key under Space settings > Details.`);
      process.exit(1);
    }
    console.log(`Found space ${key}.`);
  }
}

const doc = (lines) => ({
  type: 'doc',
  version: 1,
  content: lines.map((t) => ({ type: 'paragraph', content: [{ type: 'text', text: t }] })),
});

async function call(path, body) {
  const res = await fetch(`https://${ATLASSIAN_SITE}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
  return res.json();
}

const items = ['kettle', 'headphones', 'air fryer', 'phone case', 'desk lamp', 'running shoes', 'blender', 'backpack'];
const reasons = ['arrived damaged', 'wrong size', 'charged twice', 'changed mind within 30 days', 'late delivery'];

for (let n = 0; n < 40; n++) {
  const order = 1001 + n;
  const { key } = await call('/rest/api/3/issue', {
    fields: {
      project: { key: 'OPS' },
      summary: `Refund request #${order}: ${items.at(n % items.length)}, ${reasons.at(n % reasons.length)}`,
      issuetype: { name: 'Task' },
      labels: ['queue-refund'],
      description: doc([`Order #${order}. Amount $${(19 + (n * 7) % 180).toFixed(2)}.`, `Reason: ${reasons.at(n % reasons.length)}.`]),
    },
  });
  console.log(key, 'queue-refund');
}

// History for the guide writer: tickets both agents already handled.
for (let n = 0; n < 10; n++) {
  const order = 900 + n;
  const { key } = await call('/rest/api/3/issue', {
    fields: {
      project: { key: 'OPS' },
      summary: `Refund request #${order}: ${items.at(n % items.length)}, ${reasons.at(n % reasons.length)}`,
      issuetype: { name: 'Task' },
      labels: ['processed'],
      description: doc([`Order #${order}.`, `Reason: ${reasons.at(n % reasons.length)}.`]),
    },
  });
  await call(`/rest/api/3/issue/${key}/comment`, { body: doc(['[Refund agent] Checked the order date against the 30-day policy, confirmed the amount, and approved the refund.']) });
  await call(`/rest/api/3/issue/${key}/comment`, { body: doc(['[Billing agent] Posted the refund to the original payment method and emailed the customer.']) });
  console.log(key, 'processed (history)');
}
console.log('Done. Open Apps > Cockroach Mode, set an owner and understudy, then let the agents work.');
