// Cockroach Mode. A team of AI agents claims its own work from a shared pool, and covers when an AI model fails.
// The agents' tools are Rovo actions (any Rovo agent can use them), and the same tools run on their own
// in rounds through Forge LLMs while demo mode is on. The safety net (frozen work, cover, people) is plain code.
import Resolver from '@forge/resolver';
import api, { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import { Queue } from '@forge/events';
import { chat, list } from '@forge/llm';
import {
  TICKET_TYPES,
  DEFAULT_CHECKLIST,
  migrateRegistry,
  DEFAULT_TEAM,
  isAlive,
  canWork,
  frozenHolders,
  stuckTickets,
  reporterFor,
  uncoverable,
  peopleNeeded,
  sharePool,
  ownerOfType,
  buildPrompt,
  parseDecision,
  demoTicket,
  NEEDS_REVIEW,
  ruleDecision,
} from './mesh';

// The space Cockroach Mode works in is chosen by the person who sets it up (Cockroach Mode tab > Use this space).
const getConfig = async () => (await kvs.get('config')) || null;
async function space() {
  const c = await getConfig();
  if (!c || !c.projectKey) throw new Error('Cockroach Mode has no space yet. Open any space, select the Cockroach Mode tab, then Use this space.');
  return c;
}
const DEMO_MINUTES = 5; // the agents only call the AI while a demo is running
const DAILY_AI_CAP = 400; // at most this many AI decisions a day, to keep the bill small
const STALE_MS = 90 * 1000; // in a demo, a claim with no progress for 90 s counts as frozen
const GRACE_MS = 60 * 1000; // warning before people are called in by themselves
const MAX_TO_PEOPLE = 6; // tickets handed to people in one go
const PEOPLE_CAP = 20; // a person never holds more than this many open tickets at once: the rest wait in the queue
const FAILS_TO_MARK_DOWN = 2; // two failed AI answers in a row from one model = that model is down
const REVIEW_WAIT_MS = 5 * 60 * 1000; // a decision waiting this long for the reviewer stands, flagged for a person
const OVERFLOW_AT_ONCE = 1; // the Overflow agent works one ticket at a time; the next is kept as soon as it finishes
const OVERFLOW_WAIT_MS = 60 * 1000; // small tickets wait this long for the Overflow agent, then go to a person
const PROBE_EVERY_MS = 2 * 60 * 1000; // while a model is down for real, check every 2 min whether it answers again
const roundQueue = new Queue({ key: 'round-queue' });

// ---------- Storage ----------
const getTeam = async () => {
  const stored = await kvs.get('registry');
  const team = migrateRegistry(stored);
  if (team !== stored) await kvs.set('registry', team);
  // An outside (MCP) agent is on the team only while it has been heard from in the last 5 minutes.
  if (!team.some((a) => a.external)) return team;
  const seen = (await kvs.get('agentSeen')) || {};
  const allowed = (await kvs.get('allowOutside')) !== false;
  const def = (id) => DEFAULT_TEAM.find((d) => d.id === id) || {};
  return team.map((a) => (a.external ? { ...a, name: def(a.id).name || a.name, role: def(a.id).role || a.role, staleMs: def(a.id).staleMs || a.staleMs, allowed, enabled: allowed && Date.now() - (seen[a.id]?.at || 0) < 2 * 60 * 1000 } : a));
};
const getClaims = async () => (await kvs.get('claims')) || {};
const getDown = async () => (await kvs.get('downModels')) || {};
const getReviews = async () => (await kvs.get('reviews')) || {};
const getMode = async () => (await kvs.get('mode')) || { state: 'normal' };
const getGuides = async () => (await kvs.get('guides')) || {};
const getDemo = async () => (await kvs.get('demo')) || { until: 0 };
const demoOn = async () => (await getDemo()).until > Date.now();

async function addTalk(from, to, text, kind, ticket = null) {
  const talk = (await kvs.get('talk')) || [];
  talk.unshift({ from, to, text, kind, ticket, at: Date.now() });
  await kvs.set('talk', talk.slice(0, 60));
  if (ticket) await addStory(ticket, from, text);
}

// Each ticket keeps its own short story: who claimed it, who froze, who released it, who it went to and why.
async function addStory(key, from, text) {
  const k = `story-${key}`;
  const story = (await kvs.get(k)) || [];
  const line = String(text).slice(0, 240);
  // Two rounds can report the same moment; keep one line for it.
  if (story.some((st) => st.from === from && st.text === line && Date.now() - st.at < 3 * 60 * 1000)) return;
  story.push({ at: Date.now(), from, text: line });
  await kvs.set(k, story.slice(-12));
}

async function touchAgent(agentId, patch = {}) {
  const seen = (await kvs.get('agentSeen')) || {};
  seen[agentId] = { ...(seen[agentId] || {}), at: Date.now(), ...patch };
  await kvs.set('agentSeen', seen);
}

// ---------- Jira helpers ----------
const doc = (paragraphs) => ({
  type: 'doc',
  version: 1,
  content: paragraphs.map((t) => ({ type: 'paragraph', content: [{ type: 'text', text: t }] })),
});

async function jira(path, options = {}) {
  const res = await api.asApp().requestJira(path, {
    ...options,
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...(options.headers || {}) },
  });
  if (!res.ok && res.status !== 204) throw new Error(`Jira ${res.status}: ${await res.text()}`);
  return res.status === 204 ? null : res.json();
}

async function search(jql, fields = ['summary', 'labels', 'assignee', 'description'], maxResults = 50) {
  const data = await jira(route`/rest/api/3/search/jql`, { method: 'POST', body: JSON.stringify({ jql, fields, maxResults }) });
  return data.issues || [];
}

const comment = (key, lines) => jira(route`/rest/api/3/issue/${key}/comment`, { method: 'POST', body: JSON.stringify({ body: doc(lines) }) });
const relabel = (key, remove, add) =>
  jira(route`/rest/api/3/issue/${key}`, {
    method: 'PUT',
    body: JSON.stringify({ update: { labels: [...remove.map((l) => ({ remove: l })), ...add.map((l) => ({ add: l }))] } }),
  });
// Finished work moves to the space's Done status (whatever it is called), so Jira shows it as done.
async function markDone(key) {
  try {
    const t = await jira(route`/rest/api/3/issue/${key}/transitions`);
    const to = (t?.transitions || []).find((x) => x.to?.statusCategory?.key === 'done');
    if (to) await jira(route`/rest/api/3/issue/${key}/transitions`, { method: 'POST', body: JSON.stringify({ transition: { id: to.id } }) });
  } catch (e) {
    console.log(`markDone ${key}: ${e?.message || e}`);
  }
}

const textOf = (adf) => (adf?.content || []).flatMap((p) => (p.content || []).map((t) => t.text || '')).join(' ');
const typeOf = (labels = []) => (labels.find((l) => l.startsWith('type-')) || '').slice(5) || 'refund-small';
const amountOf = (text) => Number((String(text).match(/\$(\d+(?:\.\d+)?)/) || [])[1]) || null;
const toTicket = (i) => ({
  key: i.key,
  type: typeOf(i.fields.labels),
  summary: i.fields.summary,
  amount: amountOf(textOf(i.fields.description)),
  details: textOf(i.fields.description).slice(0, 200),
});

// Jira search can lag a few seconds behind label changes, so tickets the app already knows are held are left out.
const poolTickets = async (n = 25) => {
  const held = (await kvs.get('claims')) || {};
  return (await search(`project = "${(await space()).projectKey}" AND labels = pool AND statusCategory != Done ORDER BY created ASC`, undefined, n)).map(toTicket).filter((t) => !held[t.key]);
};
const ticketsHeldBy = async (agentId) => (await search(`project = "${(await space()).projectKey}" AND labels = "by-${agentId}" AND statusCategory != Done ORDER BY created ASC`)).map(toTicket);

// ---------- The tools (shared by Rovo actions and the autonomous rounds) ----------
const nameOf = (team, id) => (id === 'cockroach' ? 'Cockroach Mode' : team.find((a) => a.id === id)?.name || id);

async function claimTicket(agentId, key, via = 'self') {
  const team = await getTeam();
  const down = await getDown();
  const agent = team.find((a) => a.id === agentId);
  if (!agent) return `Unknown agent ${agentId}.`;
  if (!isAlive(agent, down)) return `${agent.name} is not available.`;
  const claims = await getClaims();
  if (claims[key]) return `${key} is already held by ${nameOf(team, claims[key].agent)}.`;
  const keptList = (await kvs.get('keptForOutside')) || [];
  if (agentId !== 'outside' && keptList.includes(key)) return `${key} is kept for the Overflow agent.`;
  if (agentId === 'outside' && !keptList.includes(key)) return keptList.length ? `${key} is the team's. Take the overflow work kept for you: ${keptList.join(', ')}.` : `${key} is the team's, and the team has it covered. No overflow work right now: send a heartbeat in a minute to check again.`;
  // Read the ticket itself, not the search index (which can lag a few seconds behind changes).
  let issue = null;
  try {
    issue = await jira(route`/rest/api/3/issue/${key}?fields=summary,labels,assignee,description`);
  } catch (e) {
    return `${key} wasn't found.`;
  }
  if (!issue || !(issue.fields.labels || []).includes('pool')) return `${key} is not in the pool.`;
  const t = toTicket(issue);
  if (!agent.skills.includes(t.type)) return `${agent.name} can't take ${TICKET_TYPES[t.type] || t.type} tickets.`;
  const held = Object.values(claims).filter((c) => c.agent === agentId).length;
  if (held >= agent.capacity) return `${agent.name} already holds ${held} tickets, its limit.`;
  await relabel(key, ['pool'], [`by-${agentId}`]);
  claims[key] = { agent: agentId, at: Date.now(), progressAt: Date.now(), type: t.type, amount: t.amount, via };
  await kvs.set('claims', claims);
  await addTalk(agentId, 'pool', `Taking ${key}: ${(TICKET_TYPES[t.type] || t.type).toLowerCase()}.`, 'claim', key);
  await touchAgent(agentId);
  return `Claimed ${key}.`;
}

async function resolveTicket(agentId, key, note) {
  const team = await getTeam();
  const claims = await getClaims();
  if (claims[key]?.agent !== agentId) return `${nameOf(team, agentId)} doesn't hold ${key}.`;
  const name = nameOf(team, agentId);
  const reviewer = team.find((a) => a.skills.includes('review'));
  if (NEEDS_REVIEW.includes(claims[key].type) && reviewer && isAlive(reviewer, await getDown())) {
    await comment(key, [`[${name}] Decision: ${note}`, `Decision sent to ${reviewer.name} to check.`]);
    await relabel(key, [`by-${agentId}`], ['awaiting-review']);
    const reviews = await getReviews();
    reviews[key] = { key, by: agentId, decision: note, type: claims[key].type, at: Date.now() };
    await kvs.set('reviews', reviews);
    delete claims[key];
    await kvs.set('claims', claims);
    await addTalk(agentId, reviewer.id, `${key}: ${note} Please check.`, 'ask', key);
    await touchAgent(agentId);
    return `Sent ${key} to ${reviewer.name}.`;
  }
  await comment(key, [`[${name}] Decision: ${note}`]);
  await relabel(key, [`by-${agentId}`], ['processed', `done-by-${agentId}`]);
  await markDone(key);
  delete claims[key];
  await kvs.set('claims', claims);
  await addTalk(agentId, 'done', `${key} resolved: ${note}`, 'resolve', key);
  await touchAgent(agentId);
  return `Resolved ${key}.`;
}

// The reviewer agent checks a big decision: approve it (it counts) or send it back to the pool.
async function reviewTicket(reviewerId, key, verdict, note) {
  const team = await getTeam();
  const reviewer = team.find((a) => a.id === reviewerId);
  if (!reviewer || !reviewer.skills.includes('review')) return `${nameOf(team, reviewerId)} can't review.`;
  const reviews = await getReviews();
  const r = reviews[key];
  if (!r) return `${key} isn't waiting for a review.`;
  if (verdict === 'approve') {
    await comment(key, [`[${reviewer.name}] Approved: ${note}`]);
    await relabel(key, ['awaiting-review'], ['processed', `done-by-${r.by}`, 'reviewed']);
    await markDone(key);
  } else {
    const backs = (await kvs.get('sentBack')) || {};
    backs[key] = (backs[key] || 0) + 1;
    await kvs.set('sentBack', backs);
    if (backs[key] >= 2) {
      // the agents disagree twice: stop the loop and let a person decide
      await comment(key, [`[${reviewer.name}] Sent back a second time: ${note}`, 'The agents disagreed twice, so a human decides (label check-later).']);
      await relabel(key, ['awaiting-review'], ['processed', 'check-later']);
      delete reviews[key];
      await kvs.set('reviews', reviews);
      await addTalk(reviewerId, 'everyone', `${key}: we disagreed twice. Parking it for a human.`, 'alarm', key);
      await touchAgent(reviewerId);
      return `Parked ${key} for a person.`;
    }
    await comment(key, [`[${reviewer.name}] Sent back: ${note}`]);
    await relabel(key, ['awaiting-review'], ['pool']);
  }
  delete reviews[key];
  await kvs.set('reviews', reviews);
  await addTalk(reviewerId, r.by, `${key}: ${verdict === 'approve' ? 'approved' : 'sent back'}. ${note}`, verdict === 'approve' ? 'resolve' : 'reply', key);
  await touchAgent(reviewerId);
  return `${verdict === 'approve' ? 'Approved' : 'Sent back'} ${key}.`;
}

async function handOver(agentId, key, toId, note) {
  const team = await getTeam();
  const down = await getDown();
  const claims = await getClaims();
  if (claims[key]?.agent !== agentId) return `${nameOf(team, agentId)} doesn't hold ${key}.`;
  const to = team.find((a) => a.id === toId);
  if (!to || !canWork(to, claims[key].type, down)) return `${nameOf(team, toId)} can't take ${key}.`;
  await comment(key, [`[${nameOf(team, agentId)}] Handing to ${to.name}: ${note}`]);
  await relabel(key, [`by-${agentId}`], [`by-${toId}`]);
  claims[key] = { ...claims[key], agent: toId, progressAt: Date.now() };
  await kvs.set('claims', claims);
  await addTalk(agentId, toId, `${key}: ${note} Over to you.`, 'handover', key);
  await touchAgent(agentId);
  return `Handed ${key} to ${to.name}.`;
}

async function askTeammate(agentId, toId, key, note, kind = 'ask') {
  const team = await getTeam();
  if (!team.find((a) => a.id === toId)) return `Unknown teammate ${toId}.`;
  const claims = await getClaims();
  if (key && claims[key]?.agent === agentId) {
    claims[key].progressAt = Date.now();
    await kvs.set('claims', claims);
  }
  await addTalk(agentId, toId, key ? `${key}: ${note}` : note, kind, key || null);
  await touchAgent(agentId);
  return 'Message sent.';
}

async function releaseTicket(byId, key, reason) {
  const team = await getTeam();
  const claims = await getClaims();
  const c = claims[key];
  if (!c) return `${key} isn't held by anyone.`;
  await relabel(key, [`by-${c.agent}`], ['pool']);
  delete claims[key];
  await kvs.set('claims', claims);
  if (reason) await comment(key, [`[${nameOf(team, byId)}] ${reason}`]);
  await addStory(key, byId, `Released it to the pool: ${nameOf(team, c.agent)} had stopped making progress.`);
  const released = (await kvs.get('released')) || [];
  if (!released.includes(key)) await kvs.set('released', [key, ...released].slice(0, 50));
  return `Released ${key}.`;
}

// ---------- The AI side of a round ----------
async function pickModels() {
  const cached = await kvs.get('models');
  if (cached && cached.at > Date.now() - (cached.A ? 6 * 3600 * 1000 : 10 * 60 * 1000)) return cached;
  let models = [];
  try {
    ({ models } = await list());
  } catch (e) {
    // the built-in AI isn't available on this site: the agents run on simple rules instead
    const none = { A: null, B: null, at: Date.now(), unavailable: String(e?.message || e).slice(0, 200) };
    await kvs.set('models', none);
    return none;
  }
  const active = (models || []).filter((m) => m.status === 'active');
  const cost = (m) => (m.pricing?.inputCreditsPerMillionTokens || 0) + (m.pricing?.outputCreditsPerMillionTokens || 0);
  const haiku = active.filter((m) => m.class === 'haiku').sort((a, b) => cost(a) - cost(b));
  const sonnet = active.filter((m) => m.class === 'sonnet').sort((a, b) => cost(a) - cost(b));
  const A = haiku[0]?.model || sonnet[0]?.model;
  const B = haiku[1]?.model || sonnet[0]?.model || A;
  const picked = { A, B, at: Date.now() };
  await kvs.set('models', picked);
  return picked;
}

async function spendAiCall() {
  const day = new Date().toISOString().slice(0, 10);
  const u = (await kvs.get('aiUsage')) || { day, calls: 0 };
  const usage = u.day === day ? u : { day, calls: 0 };
  if (usage.calls >= DAILY_AI_CAP) return false;
  usage.calls += 1;
  await kvs.set('aiUsage', usage);
  return true;
}

const contentText = (m) => (typeof m?.content === 'string' ? m.content : (m?.content || []).map((p) => p.text || '').join(''));

async function decide(agent, ctx, modelId) {
  const simulated = (await kvs.get('simulated')) || {};
  if (simulated[agent.model]) return { error: `Model ${agent.model} is not answering (simulated outage)` };
  const stuck = (await kvs.get('stuckAgents')) || {};
  if (stuck[agent.id]) return { error: `${agent.name} is not answering (simulated rate limit)`, agentOnly: true };
  // No AI on this site, or today's AI budget is used up: decide by simple rules (free, predictable).
  if (!modelId) return { text: JSON.stringify(ruleDecision({ agent, ...ctx })), rules: 'The built-in AI is not available on this site' };
  // AI switched off by the person (for free testing): simple rules, no AI calls, nothing billed.
  if (await kvs.get('aiOff')) return { text: JSON.stringify(ruleDecision({ agent, ...ctx })), rules: 'AI switched off for testing', capped: true };
  if (!(await spendAiCall())) return { text: JSON.stringify(ruleDecision({ agent, ...ctx })), rules: "Today's AI budget is used up", capped: true };
  try {
    const res = await chat({ model: modelId, messages: buildPrompt({ agent, ...ctx }), temperature: 0.3, max_completion_tokens: 450 });
    return { text: contentText(res.choices?.[0]?.message) };
  } catch (e) {
    const msg = String(e.message || e);
    // Not allowed on this site (as opposed to the model being down): switch to simple rules, not an outage.
    if (/not (enabled|available|permitted|allowed)|forbidden|\b403\b|unauthori[sz]ed|permission/i.test(msg)) {
      await kvs.set('models', { A: null, B: null, at: Date.now(), unavailable: msg.slice(0, 200) });
      return { text: JSON.stringify(ruleDecision({ agent, ...ctx })), rules: 'The built-in AI is not allowed on this site' };
    }
    return { error: msg };
  }
}

// One round: every available agent thinks (in parallel), then acts; then the agents check on each other.
async function runRound({ instant = false } = {}) {
  const lock = await kvs.get('roundLock');
  if (lock && Date.now() - lock < 45 * 1000) return { skipped: 'a round is already running' };
  await kvs.set('roundLock', Date.now());
  try {
    const team = await getTeam();
    const down = await getDown();
    const mode = await getMode();
    const models = await pickModels();
    const pool = await poolTickets();
    const talk = (await kvs.get('talk')) || [];
    const seen = (await kvs.get('agentSeen')) || {};
    const report = [];
    const roundStart = Date.now();

    // 1. Each available agent decides, using the AI.
    if (await demoOn()) {
      const reviewList = Object.values(await getReviews()).map((r) => ({ key: r.key, decision: r.decision, by: nameOf(team, r.by), type: TICKET_TYPES[r.type] || r.type }));
      const workers = team.filter((a) => !a.external && isAlive(a, down) && (a.capacity > 0 || a.skills.includes('review')));
      const kept = (await kvs.get('keptForOutside')) || [];
      const heldNow = await getClaims();
      const roomOf = (a) => Math.max(0, (a.capacity || 0) - Object.values(heldNow).filter((c) => c.agent === a.id).length);
      const shares = sharePool(pool.filter((t) => !kept.includes(t.key)), workers.map((a) => ({ ...a, room: roomOf(a) })));
      const contexts = [];
      for (const agent of workers) {
        const held = await ticketsHeldBy(agent.id);
        const since = seen[agent.id]?.thoughtAt || 0;
        const inbox = talk.filter((m) => m.to === agent.id && m.at > since).slice(0, 5).map((m) => ({ from: m.from, text: m.text }));
        const reviews = agent.skills.includes('review') ? reviewList : [];
        if (agent.skills.includes('review') && !inbox.length && !reviews.length) continue;
        const myPool = shares[agent.id] || [];
        if (!held.length && !myPool.length && !inbox.length && !reviews.length) continue;
        contexts.push({ agent, held, pool: myPool, inbox, reviews });
      }
      const results = await Promise.all(contexts.map((c) => decide(c.agent, { held: c.held, pool: c.pool, inbox: c.inbox, team, downModels: down, reviews: c.reviews }, models[c.agent.model])));
      // Watch every AI answer: two failures in a row from one model means that model is down.
      const fails = (await kvs.get('modelFails')) || {};
      const failSince = (await kvs.get('modelFailSince')) || {};
      const lastError = {};
      for (let i = 0; i < contexts.length; i++) {
        const m = contexts[i].agent.model;
        const r = results[i];
        if (r.capped || r.agentOnly) continue;
        if (r.error) {
          fails[m] = (fails[m] || 0) + 1;
          if (!failSince[m]) failSince[m] = Date.now();
          lastError[m] = { agent: contexts[i].agent, error: r.error };
        } else {
          fails[m] = 0;
          delete failSince[m];
        }
      }
      await kvs.set('modelFails', fails);
      await kvs.set('modelFailSince', failSince);
      for (const [m, n] of Object.entries(fails)) {
        if (n < FAILS_TO_MARK_DOWN || down[m]) continue;
        down[m] = Date.now();
        await kvs.set('downModels', down);
        const simAt = ((await kvs.get('simulated')) || {})[m];
        await kvs.set('blackout', { model: m, at: simAt || failSince[m] || Date.now(), noticedAt: Date.now(), auto: true, simulated: Boolean(simAt), reason: lastError[m]?.error || 'no answer' });
        const who = lastError[m]?.agent;
        const words = `Two failed answers in a row (${lastError[m]?.error || 'no answer'}). Marking Model ${m} down until it responds again.`;
        await addTalk(who?.id || 'cockroach', 'everyone', words, 'alarm');
        report.push(words);
      }
      const rulesNow = results.find((r) => r.rules)?.rules || null;
      await kvs.set('aiMode', rulesNow ? { rules: true, reason: rulesNow, at: Date.now() } : { rules: false, at: Date.now() });
      const silentNow = (await kvs.get('stuckAgents')) || {};
      const quietNow = (await kvs.get('stuckReleased')) || {};
      for (const [id, at] of Object.entries(quietNow)) {
        if (Date.now() - at < 60 * 1000) continue;
        if (((await kvs.get('manualSilent')) || {})[id]) continue; // switched off by hand: stays off until switched on
        const stuck = (await kvs.get('stuckAgents')) || {};
        delete stuck[id];
        await kvs.set('stuckAgents', stuck);
        delete quietNow[id];
        await kvs.set('stuckReleased', quietNow);
        await addTalk(id, 'everyone', 'Responding again. Back to work.', 'say');
      }
      // Turn record for the map: every agent's turn this round and what it did with it.
      const turns = {};
      for (const a of team) {
        if (a.id === 'ghost' || a.enabled === false) continue;
        if (a.external) turns[a.id] = { did: 'no turn: it calls in by itself', kind: 'external' };
        else if (!isAlive(a, down)) turns[a.id] = { did: `skipped: Model ${a.model} is down`, kind: 'down' };
        else if (silentNow[a.id]) turns[a.id] = { did: 'no answer', kind: 'missed' };
        else turns[a.id] = { did: 'nothing to do', kind: 'idle' };
      }
      for (let i = 0; i < contexts.length; i++) {
        const { agent, held, pool: myPool, reviews } = contexts[i];
        const r = results[i];
        await touchAgent(agent.id, { thoughtAt: Date.now(), lastError: r.error || null });
        if (r.error) {
          report.push(`${agent.name}: no answer (${r.error})`);
          if (turns[agent.id]?.kind !== 'missed') turns[agent.id] = { did: 'no answer from its AI model', kind: 'missed' };
          continue; // an agent whose AI fails simply goes quiet, and the others notice
        }
        if (!isAlive(agent, down)) continue;
        const d = parseDecision(r.text, { agent, held, pool: myPool, team, downModels: down, reviews });
        for (const key of d.claim) report.push(`${agent.name}: ${await claimTicket(agent.id, key)}`);
        // Triage never waits on the AI: an agent with room takes the tickets shared out to it that it didn't claim itself.
        if ((agent.capacity || 0) > 0 && myPool.length) {
          const now = await getClaims();
          let room = agent.capacity - Object.values(now).filter((c) => c.agent === agent.id).length;
          for (const t of myPool) {
            if (room <= 0) break;
            if (now[t.key] || d.claim.includes(t.key)) continue;
            const said = await claimTicket(agent.id, t.key);
            report.push(`${agent.name}: ${said}`);
            if (said.startsWith('Claimed')) { room--; d.claim.push(t.key); }
          }
        }
        for (const a of d.actions) {
          if (a.do === 'resolve') report.push(`${agent.name}: ${await resolveTicket(agent.id, a.ticket, a.note)}`);
          else if (a.do === 'handover') report.push(`${agent.name}: ${await handOver(agent.id, a.ticket, a.to, a.note)}`);
          else if (a.do === 'ask') report.push(`${agent.name}: ${await askTeammate(agent.id, a.to, a.ticket, a.note, 'ask')}`);
          else if (a.do === 'reply') report.push(`${agent.name}: ${await askTeammate(agent.id, a.to, a.ticket, a.note, 'reply')}`);
          else if (a.do === 'review') report.push(`${agent.name}: ${await reviewTicket(agent.id, a.ticket, a.verdict, a.note)}`);
        }
        // Work never sits with a live agent: a ticket it held from before this round that its AI didn't act on
        // is decided by the plain policy rule now (big ones still go to the Reviewer through resolveTicket).
        if ((agent.capacity || 0) > 0 && held.length) {
          const touched = new Set(d.actions.map((x) => x.ticket));
          const before = await getClaims();
          const waiting = held.filter((t) => !touched.has(t.key) && before[t.key]?.agent === agent.id && (before[t.key].at || 0) < roundStart);
          if (waiting.length) {
            const rd = ruleDecision({ agent, held: waiting });
            for (const x of rd.actions) {
              if (x.do !== 'resolve') continue;
              report.push(`${agent.name}: ${await resolveTicket(agent.id, x.ticket, x.note)}`);
              d.actions.push(x);
            }
          }
        }
        // A remark only when the agent did something this turn, and never the same line twice in 10 minutes.
        const said = (await kvs.get('talk')) || [];
        const repeat = d.say && said.some((m) => m.from === agent.id && m.text === d.say && Date.now() - m.at < 10 * 60 * 1000);
        if (d.say && !repeat && (d.claim.length || d.actions.length)) await addTalk(agent.id, 'everyone', d.say, 'say');
        const VERB = { resolve: 'decided', handover: 'handed on', ask: 'asked about', reply: 'answered about', review: 'reviewed' };
        const bits = [];
        if (d.claim.length) bits.push(`claimed ${d.claim.join(', ')}`);
        for (const v of Object.keys(VERB)) {
          const ks = d.actions.filter((x) => x.do === v).map((x) => x.ticket);
          if (ks.length) bits.push(`${VERB[v]} ${ks.join(', ')}`);
        }
        turns[agent.id] = { did: bits.length ? bits.join(' · ') : 'looked, nothing to act on', kind: bits.length ? 'acted' : 'idle' };
      }
      const prevRound = (await kvs.get('lastRound')) || {};
      await kvs.set('lastRound', { n: (prevRound.n || 0) + 1, at: Date.now(), turns });

      // A model that is down for real: try one tiny question every 2 minutes, and say when it answers again.
      const blackout = await kvs.get('blackout');
      if (blackout?.auto && !blackout.simulated && !blackout.backAt && Date.now() - (blackout.probedAt || blackout.at) > PROBE_EVERY_MS && (await spendAiCall())) {
        blackout.probedAt = Date.now();
        try {
          await chat({ model: models[blackout.model], messages: [{ role: 'user', content: 'Reply with OK.' }], max_completion_tokens: 5 });
          blackout.backAt = Date.now();
          await addTalk('cockroach', 'everyone', `Check answered: Model ${blackout.model} is back.`, 'handback');
        } catch (e) {
          // still down
        }
        await kvs.set('blackout', blackout);
      }
    }

    // 1b. A big decision the reviewer hasn't checked in 5 minutes stands, flagged for a person to look at later.
    const waiting = await getReviews();
    for (const r of Object.values(waiting)) {
      if (Date.now() - r.at < REVIEW_WAIT_MS) continue;
      await comment(r.key, [`[Cockroach Mode] The reviewer agent didn't check this decision within 5 minutes. The decision stands; flagged for a person to check later.`]);
      await relabel(r.key, ['awaiting-review'], ['processed', `done-by-${r.by}`, 'check-later']);
      await markDone(r.key);
      delete waiting[r.key];
      await kvs.set('reviews', waiting);
      await addTalk('cockroach', 'everyone', `${r.key}: no review in 5 min. Decision stands, flagged for a person.`, 'release', r.key);
    }

    // 2. The app checks for quiet agents holding work (plain code, no AI): their claims go back to the pool.
    // This keeps running while people cover, so work never sits with a stopped agent.
    {
      // While the demo plays, an outside agent counts as quiet after 60 s instead of 3 min, so it fits on camera.
      const playNow = await kvs.get('play');
      const reg = playNow && playNow.on && playNow.step === 7 ? team.map((a) => (a.external ? { ...a, staleMs: 60 * 1000 } : a)) : team;
      // Each held ticket that did not move this round stands still one more round; any move resets it.
      const held = await getClaims();
      // An agent that did anything this round (claimed, resolved, handed over) is working: none of its tickets count as
      // stuck. Agents finish one or two tickets a turn, so the others it holds are queued with it, not frozen.
      const movedAgents = new Set(Object.values(held).filter((c) => (c.progressAt || 0) >= roundStart).map((c) => c.agent));
      for (const m of (await kvs.get('talk')) || []) if (m.at >= roundStart && m.from) movedAgents.add(m.from);
      for (const c of Object.values(held)) c.still = movedAgents.has(c.agent) || (c.progressAt || c.at || 0) >= roundStart ? 0 : (c.still || 0) + 1;
      await kvs.set('claims', held);
      const frozen = stuckTickets({ claims: held, registry: reg, now: Date.now(), staleMs: STALE_MS, downModels: down, instant: instant || Object.keys(down).length > 0 });
      for (const f of frozen) {
        const reporter = { id: 'cockroach' };
        const ext = team.find((a) => a.id === f.agent)?.external;
        const words = `${f.keys.join(', ')} ${f.keys.length > 1 ? 'have' : 'has'} not moved ${ext ? 'for a minute' : 'for 2 rounds'} with ${nameOf(team, f.agent)}. Back in the pool for the other agents.`;
        for (const key of f.keys) await releaseTicket(reporter.id, key, words);
        const keptNow = (await kvs.get('keptForOutside')) || [];
        if (keptNow.length) await kvs.set('keptForOutside', keptNow.filter((k) => !f.keys.includes(k)));
        await addTalk(reporter.id, f.agent, words, 'release');
        const frozenLog = (await kvs.get('frozenLog')) || {};
        frozenLog[f.agent] = { at: Date.now(), since: f.latest, by: reporter.id };
        await kvs.set('frozenLog', frozenLog);
        if (((await kvs.get('stuckAgents')) || {})[f.agent]) {
          const q = (await kvs.get('stuckReleased')) || {};
          if (!q[f.agent]) { q[f.agent] = Date.now(); await kvs.set('stuckReleased', q); }
        }
        report.push(words);
      }
    }

    // Leftover hand-backs from a big outage: up to 20 more each round.
    const later = (await kvs.get('handBackLater')) || [];
    if (later.length) {
      for (const key of later.slice(0, 20)) {
        try {
          await jira(route`/rest/api/3/issue/${key}/assignee`, { method: 'PUT', body: JSON.stringify({ accountId: null }) });
          await relabel(key, ['human'], ['pool']);
        } catch (e) {
          // already moved or done
        }
      }
      await kvs.set('handBackLater', later.slice(20));
    }

    // 2a. The queue never runs dry: below 4 waiting tickets, 4 more (mixed small and big) arrive, at most every 15 s.
    try {
      const waiting = (await poolTickets(10)).length;
      const lastTop = (await kvs.get('lastTopUp')) || 0;
      // The queue always tops itself up (mixed small and big), during an outage too.
      if (waiting < 4 && Date.now() - lastTop > 15 * 1000 && !(await kvs.get('stopped'))) {
        await kvs.set('lastTopUp', Date.now());
        const made = await createTickets(4);
        await addTalk('cockroach', 'everyone', `${made.length} new tickets arrived in the queue.`, 'arrive');
      }
    } catch (e) {
      console.log(`top-up: ${e?.message || e}`);
    }

    // 2b. Overflow call: work the team has no free hands for is kept for the Overflow agent, and it is told.
    await callOverflow(team, down).catch((e) => console.log(`overflow: ${e?.message || e}`)); // never blocks the steps below

    // 3. Can the remaining agents cover the pool? If not, the agents call in people.
    const now = Date.now();
    const current = await getMode();
    if (current.state === 'normal') {
      // Only during an outage: tickets the remaining agents can't take soon go to people.
      // During any outage (a model down, or agents switched off) work beyond what the agents still up can take
      // goes to people. The Overflow agent's share is already kept for it, so it is not counted here.
      const silentAny = Object.keys((await kvs.get('stuckAgents')) || {}).some((id) => team.find((a) => a.id === id && !a.external));
      const outage = Object.keys(down).length || silentAny;
      const gaps = outage ? await peopleGaps(team, down) : uncoverable(await poolTickets(50), team, down);
      if (gaps.length && outage) {
        // No waiting during an outage: what the live agents and the Overflow agent can't take goes to people now.
        await addTalk('cockroach', 'everyone', `The live agents can't take ${gaps.length} waiting ticket${gaps.length > 1 ? 's' : ''}${(await kvs.get('overflowCall')) ? ' and the Overflow agent only takes small ones' : ''}. Handing ${gaps.length > 1 ? 'them' : 'it'} to people.`, 'alarm');
        await switchOn();
        report.push('People called in');
      } else if (gaps.length) {
        const reporter = team.find((a) => isAlive(a, down));
        const types = [...new Set(gaps.map((t) => TICKET_TYPES[t.type] || t.type))].join(', ').toLowerCase();
        const by = reporter ? reporter.id : 'cockroach';
        await addTalk(by, 'everyone', `The agents still up can't take ${gaps.length} waiting tickets (${types}) any time soon. Calling in people.`, 'alarm');
        const blackout = await kvs.get('blackout');
        // The clock starts when work first stopped: the model went down, or the first agent was switched off.
        const offTimes = Object.values((await kvs.get('stuckAgents')) || {}).map(Number).filter(Boolean);
        const since = blackout?.at || (offTimes.length ? Math.min(...offTimes) : now);
        await kvs.set('mode', { state: 'warning', raisedBy: by, warnedAt: now, switchAt: now + GRACE_MS, quietSince: since, gapCount: gaps.length, cause: blackout ? `Model ${blackout.model} stopped` : 'Agents stopped answering' });
        report.push(`Alarm: ${gaps.length} tickets no agent can cover`);
      }
    } else if (current.state === 'warning' && now >= current.switchAt) {
      await switchOn();
      report.push('Cockroach Mode switched on by itself');
    } else if (current.state === 'on') {
      // Every agent back on and no model down: the outage is over (unfinished people tickets go back to the queue).
      const silentNow = (await kvs.get('stuckAgents')) || {};
      const stillOut = Object.keys(down).length > 0 || team.some((a) => !a.external && silentNow[a.id]);
      if (!stillOut) {
        await handBack();
        report.push('Outage over');
      } else {
        await topUpPeople(team, down).catch((e) => console.log(`people: ${e?.message || e}`));
      }
    }
    return { report };
  } finally {
    await kvs.delete('roundLock');
  }
}

// ---------- People: Cockroach Mode ----------
// ---------- Context: who has done this kind of work before? ----------
// Words that mark each ticket type in a work item's title (used to read Teamwork Graph and Jira history).
const TYPE_WORDS = {
  'refund-small': /refund/i,
  'refund-large': /refund/i,
  chargeback: /chargeback|dispute/i,
  'billing-fix': /billing|invoice|charged twice|wrong charge/i,
};

const TWG_ASSIGNED = `query cockroach_assignedWork($userId: ID!) {
  atlassianUserAssignedJiraWorkItems(userId: $userId, first: 25) {
    edges { node { ... on JiraWorkItem { id key summary } } }
    pageInfo { hasNextPage endCursor }
  }
}`;
const TWG_ASSIGNED_NEXT = `query cockroach_assignedWorkNext($userId: ID!, $after: String) {
  atlassianUserAssignedJiraWorkItems(userId: $userId, first: 25, after: $after) {
    edges { node { ... on JiraWorkItem { id key summary } } }
    pageInfo { hasNextPage endCursor }
  }
}`;

// All work items assigned to a person, across every space they work in (up to 100), as the signed-in user sees them.
async function assignedTitles(accountId) {
  const userId = `ari:cloud:identity::user/${accountId}`;
  const titles = [];
  let answered = false;
  let after = null;
  for (let page = 0; page < 4; page++) {
    const res = await api.asUser().requestTeamworkGraph(page ? TWG_ASSIGNED_NEXT : TWG_ASSIGNED, page ? { userId, after } : { userId }, page ? 'cockroach_assignedWorkNext' : 'cockroach_assignedWork');
    let json = null;
    try {
      json = await res.json();
    } catch (e) {
      throw new Error(`HTTP ${res.status}: not JSON`);
    }
    const conn = json?.data?.atlassianUserAssignedJiraWorkItems;
    if (!conn) {
      if (page === 0) throw new Error(`HTTP ${res.status}: ${(json?.errors || []).map((e) => e.message).join('; ').slice(0, 300) || 'no data'}`);
      break;
    }
    answered = true;
    titles.push(...(conn.edges || []).map((e) => e?.node?.summary || '').filter(Boolean));
    // a short page can still have more, so keep going until hasNextPage is false
    if (!conn.pageInfo?.hasNextPage || !conn.pageInfo.endCursor) break;
    after = conn.pageInfo.endCursor;
  }
  return { answered, titles };
}

// Teamwork Graph only answers as a signed-in person, so this runs from the screens and the answer is saved
// for the automatic switch-on. For each person who can be assigned in the space, count the work items like each type.
async function refreshExpertise() {
  const c = await space();
  const found = await jira(route`/rest/api/3/user/assignable/search?project=${c.projectKey}&maxResults=20`);
  const users = Array.isArray(found) ? found : [];
  const people = users.filter((u) => u.accountType === 'atlassian' && u.active !== false).slice(0, 12);
  const expertise = {};
  let answered = 0;
  let items = 0;
  let firstError = null;
  for (const u of people) {
    try {
      const got = await assignedTitles(u.accountId);
      const titles = got.titles;
      if (got.answered) answered++;
      items += titles.length;
      for (const [type, re] of Object.entries(TYPE_WORDS)) {
        const n = titles.filter((t) => re.test(t)).length;
        if (n) (expertise[type] = expertise[type] || []).push({ accountId: u.accountId, name: u.displayName, n });
      }
    } catch (e) {
      // the graph may be unavailable or the scope not granted: Jira history and the understudy still work
      // a sign-in or consent request must reach the screen, so Jira can ask the person to allow access
      if (/authenticat|consent|NEEDS_AUTH/i.test(String(e?.name || '') + String(e?.message || '') + String(e?.code || ''))) throw e;
      if (!firstError) firstError = String(e?.message || e).slice(0, 300);
      console.warn('Teamwork Graph lookup failed', u.accountId, String(e?.message || e));
    }
  }
  for (const list of Object.values(expertise)) list.sort((a, b) => b.n - a.n);
  const matched = Object.keys(expertise).length;
  const saved = { at: Date.now(), source: answered ? 'Teamwork Graph' : 'unavailable', checked: people.length, answered, items, matched, error: firstError, expertise };
  // A failed try never wipes out an earlier good answer: keep the people the graph found last time.
  const before = await kvs.get('expertise');
  if (!answered && before?.source === 'Teamwork Graph' && Object.keys(before.expertise || {}).length) {
    const kept = { ...before, lastTryAt: Date.now(), lastError: firstError };
    await kvs.set('expertise', kept);
    return kept;
  }
  await kvs.set('expertise', saved);
  return saved;
}

async function personFor(type, team) {
  const typeName = (TICKET_TYPES[type] || type).toLowerCase();
  // 1. Teamwork Graph: who has been assigned the most work like this?
  const ex = await kvs.get('expertise');
  const best = ex?.expertise?.[type]?.[0];
  if (best) return { accountId: best.accountId, name: best.name, why: `the Teamwork Graph shows ${best.n} similar ticket${best.n > 1 ? 's' : ''} assigned to you`, source: 'Teamwork Graph' };
  // 2. Jira history: who finished this type through Cockroach Mode before?
  try {
    const c = await space();
    const done = await search(`project = "${c.projectKey}" AND labels = "type-${type}" AND labels = done-by-person AND assignee is not EMPTY ORDER BY updated DESC`, ['assignee'], 30);
    const counts = {};
    for (const i of done) {
      const a = i.fields.assignee;
      if (!a) continue;
      counts[a.accountId] = counts[a.accountId] || { accountId: a.accountId, name: a.displayName, n: 0 };
      counts[a.accountId].n++;
    }
    const top = Object.values(counts).sort((x, y) => y.n - x.n)[0];
    if (top) return { ...top, why: `you've finished ${top.n} ${typeName} ticket${top.n > 1 ? 's' : ''} before`, source: 'Jira history' };
  } catch (e) {
    // fall through
  }
  // 3. The named understudy, else the person who set Cockroach Mode up.
  const owner = ownerOfType(type, team);
  if (owner?.understudyAccountId) return { accountId: owner.understudyAccountId, why: `you are the named understudy for ${owner.name}`, source: 'understudy' };
  const c = await getConfig();
  if (c?.setupBy) return { accountId: c.setupBy, why: 'you set up Cockroach Mode and no one else is named yet', source: 'setup' };
  return null;
}

// Tickets the agents still up can't take soon. Switched-off agents don't count; the Overflow agent's kept
// tickets are its own and never go to people.
async function peopleGaps(team, down) {
  const silent = (await kvs.get('stuckAgents')) || {};
  const kept = (await kvs.get('keptForOutside')) || [];
  const able = team.filter((a) => !a.external && a.enabled !== false && !silent[a.id]);
  const pool = (await poolTickets(50)).filter((t) => !kept.includes(t.key));
  // A person only gets work no live agent has the skill for. If a live agent can do it, it waits in the pool for that agent
  // (or the Overflow agent), even when the agent is busy: the agents keep triaging, people are the last resort.
  const covered = (t) => able.some((a) => isAlive(a, down) && (a.capacity || 0) > 0 && a.skills.includes(t.type));
  return peopleNeeded(pool, able, down, await getClaims()).filter((t) => !covered(t));
}

async function switchOn() {
  if ((await getMode()).state === 'on') return; // already on: never hand out the same tickets twice
  const team = await getTeam();
  const down = await getDown();
  const before = await getMode();
  const guides = await getGuides();
  const released = (await kvs.get('released')) || [];
  const gaps = (await peopleGaps(team, down))
    .sort((a, b) => Number(released.includes(b.key)) - Number(released.includes(a.key)))
    .slice(0, MAX_TO_PEOPLE);
  const people = await giveToPeople(gaps, team, guides);
  const names = {};
  for (const p of Object.values(people)) {
    if (names[p.accountId]) continue;
    try {
      names[p.accountId] = (await jira(route`/rest/api/3/user?accountId=${p.accountId}`))?.displayName || 'A person';
    } catch (e) {
      names[p.accountId] = 'A person';
    }
  }
  await finishSwitchOn(before, people, names);
}

// Give tickets to people: the Teamwork Graph (or Jira history, or the understudy) picks who, with the reason and steps.
async function giveToPeople(gaps, team, guides) {
  const people = {};
  for (const [i, t] of gaps.entries()) {
    const person = await personFor(t.type, team);
    if (!person) continue;
    const owner = ownerOfType(t.type, team);
    const guide = guides[owner?.id] && guides[owner.id].approved ? guides[owner.id].steps : DEFAULT_CHECKLIST;
    await jira(route`/rest/api/3/issue/${t.key}/assignee`, { method: 'PUT', body: JSON.stringify({ accountId: person.accountId }) });
    if (i < 3) {
      try {
        await jira(route`/rest/api/3/issue/${t.key}`, { method: 'PUT', body: JSON.stringify({ fields: { priority: { name: 'High' } } }) });
      } catch (e) {
        // some spaces have no priority field or no "High": skip it
      }
    }
    await relabel(t.key, ['pool'], ['human']);
    await comment(t.key, [`Assigned to you by Cockroach Mode because ${person.why}.`]);
    people[t.key] = { accountId: person.accountId, why: person.why, source: person.source, type: t.type, guideAgent: owner?.id || null };
    await addStory(t.key, 'cockroach', `No agent left could take it, so it went to a person, because ${person.why}.`);
  }
  return people;
}

async function finishSwitchOn(before, people, names) {
  await kvs.set('mode', {
    state: 'on',
    since: Date.now(),
    affected: Object.keys(people),
    people,
    names,
    quietSince: before.quietSince || (await kvs.get('blackout'))?.at || Math.min(Date.now(), ...Object.values((await kvs.get('stuckAgents')) || {}).map(Number).filter(Boolean)),
    cause: before.cause || null,
    warnedAt: before.warnedAt || null,
    raisedBy: before.raisedBy || null,
    finished: [],
    firstHumanAt: null,
  });
  const who = Object.values(names).join(', ') || 'people';
  await addTalk('cockroach', 'human', `${Object.keys(people).length} ticket${Object.keys(people).length === 1 ? '' : 's'} the agents can't cover ${Object.keys(people).length === 1 ? 'is' : 'are'} now with ${who}, each with a guide.`, 'rewire');
}

// While people are covering, more work the agents can't take goes to people each round.
async function topUpPeople(team, down) {
  const mode = await getMode();
  if (mode.state !== 'on') return;
  const open = (mode.affected || []).filter((k) => !(mode.finished || []).includes(k)).length;
  // The Overflow agent's tickets go to the person even past the safety limit: they must never be left behind.
  const priority = (await kvs.get('toPersonNow')) || [];
  const all = await peopleGaps(team, down);
  const first = all.filter((t) => priority.includes(t.key));
  const room = Math.max(0, PEOPLE_CAP - open);
  const gaps = [...first, ...all.filter((t) => !priority.includes(t.key)).slice(0, Math.max(0, Math.min(MAX_TO_PEOPLE, room) - first.length))];
  if (priority.length) await kvs.delete('toPersonNow');
  if (!gaps.length) return;
  if (!gaps.length) return;
  const people = await giveToPeople(gaps, team, await getGuides());
  const keys = Object.keys(people);
  if (!keys.length) return;
  const names = { ...(mode.names || {}) };
  for (const p of Object.values(people)) {
    if (names[p.accountId]) continue;
    try {
      names[p.accountId] = (await jira(route`/rest/api/3/user?accountId=${p.accountId}`))?.displayName || 'A person';
    } catch (e) {
      names[p.accountId] = 'A person';
    }
  }
  const now = await getMode();
  await kvs.set('mode', { ...now, affected: [...(now.affected || []), ...keys], people: { ...(now.people || {}), ...people }, names });
  await addTalk('cockroach', 'human', `${keys.join(', ')} ${keys.length > 1 ? 'have' : 'has'} no agent free: now with ${[...new Set(Object.values(people).map((p) => names[p.accountId]))].join(', ')}.`, 'rewire');
}

// An agent switched back on takes its kind of work back from people, up to its capacity.
// When every agent is back and no model is down, the outage ends (hand back).
async function bringBack(agent) {
  const mode = await getMode();
  if (mode.state !== 'on' || agent.external) return;
  const finished = new Set(mode.finished || []);
  const claims = await getClaims();
  const room = Math.max(0, (agent.capacity || 0) - Object.values(claims).filter((c) => c.agent === agent.id).length);
  const mine = (mode.affected || []).filter((k) => !finished.has(k) && agent.skills.includes(mode.people?.[k]?.type)).slice(0, room);
  const back = [];
  if (mine.length) {
    const stillOpen = new Set((await search(`project = "${(await space()).projectKey}" AND labels = human AND statusCategory != Done`)).map((i) => i.key));
    for (const key of mine) {
      if (!stillOpen.has(key)) continue;
      await jira(route`/rest/api/3/issue/${key}/assignee`, { method: 'PUT', body: JSON.stringify({ accountId: null }) });
      await relabel(key, ['human'], ['pool']);
      await addStory(key, agent.id, `${agent.name} is back, so it took this back from the person.`);
      back.push(key);
    }
  }
  if (back.length) {
    const m = await getMode();
    await kvs.set('mode', { ...m, affected: (m.affected || []).filter((k) => !back.includes(k)), returnedEarly: [...(m.returnedEarly || []), ...back] });
    await addTalk(agent.id, 'human', `I'm back. Taking ${back.join(', ')} back from people.`, 'handback');
  }
}

async function handBack() {
  const mode = await getMode();
  const team = await getTeam();
  await kvs.set('downModels', {});
  await kvs.set('simulated', {});
  await kvs.set('modelFails', {});
  await kvs.set('modelFailSince', {});
  // Agents a person switched off stay off: the person switches them back on, one by one.
  const manualOff = (await kvs.get('manualSilent')) || {};
  const stuckBefore = (await kvs.get('stuckAgents')) || {};
  await kvs.set('stuckAgents', Object.fromEntries(Object.entries(stuckBefore).filter(([id]) => manualOff[id])));
  await kvs.set('agentFails', {});
  await kvs.delete('stuckReleased');
  await kvs.delete('stuckDone'); // the next run starts again with the everyday failure
  const blackout = await kvs.get('blackout');
  await kvs.delete('blackout');
  if (mode.state !== 'on') {
    await kvs.set('mode', { state: 'normal' });
    await addTalk('cockroach', 'everyone', 'All models are back. Agents are working again.', 'handback');
    return { humanDone: 0, returned: 0 };
  }
  // End the outage first; the person's unfinished tickets go back to the queue over the next rounds
  // (20 a round), so this never runs past Forge's time limit.
  const finishedSet = new Set(mode.finished || []);
  const toReturn = (mode.affected || []).filter((k) => !finishedSet.has(k));
  const returned = toReturn.length;
  if (toReturn.length) await kvs.set('handBackLater', [...((await kvs.get('handBackLater')) || []), ...toReturn]);
  const stuck = ((await kvs.get('stuck')) || []).filter((s) => s.at >= mode.since);
  const agentsCovered = Object.values((await kvs.get('frozenLog')) || {}).length;
  const record = {
    since: mode.since,
    until: Date.now(),
    humanDone: (mode.finished || []).length,
    returned: returned + (mode.returnedEarly || []).length,
    stuck,
    quietSince: mode.quietSince || blackout?.at || null,
    warnedAt: mode.warnedAt || null,
    raisedBy: mode.raisedBy || null,
    firstHumanAt: mode.firstHumanAt || null,
    model: blackout?.model || null,
    agentsCovered,
  };
  const history = (await kvs.get('handbacks')) || [];
  history.unshift(record);
  await kvs.set('handbacks', history.slice(0, 10));
  await kvs.set('mode', { state: 'normal' });
  await kvs.delete('frozenLog');
  await addTalk('cockroach', 'everyone', `${record.model ? `Model ${record.model} is back` : 'Every agent is back'}. People finished ${record.humanDone}; ${record.returned} went back to the agents. Outage over.`, 'handback');
  return record;
}

// ---------- State for the screens ----------
async function teamStatus() {
  const team = await getTeam();
  const down = await getDown();
  const claims = await getClaims();
  const seen = (await kvs.get('agentSeen')) || {};
  const frozenLog = (await kvs.get('frozenLog')) || {};
  const stuckNow = (await kvs.get('stuckAgents')) || {};
  return team.map((a) => {
    const held = Object.entries(claims).filter(([, c]) => c.agent === a.id).map(([k]) => k);
    const alive = isAlive(a, down);
    const state = !alive ? (held.length ? 'frozen' : 'down') : held.length ? 'working' : 'idle';
    return {
      id: a.id,
      name: a.name,
      model: a.model,
      skills: a.skills,
      capacity: a.capacity,
      enabled: a.enabled,
      state,
      held,
      silent: Boolean(stuckNow[a.id]),
      heldInfo: held.map((k) => ({ key: k, still: claims[k].still || 0, movedAt: claims[k].progressAt || claims[k].at || null })),
      lastSeen: seen[a.id]?.at || null,
      lastError: seen[a.id]?.lastError || null,
      releasedAt: frozenLog[a.id]?.at || null,
      hasOwner: Boolean(a.ownerAccountId),
      hasUnderstudy: Boolean(a.understudyAccountId),
      external: Boolean(a.external),
      allowed: a.external ? a.allowed !== false : undefined,
      role: a.role || null,
    };
  });
}

// What is waiting while agents can't work: money and customers, so the cost of a stall is visible.
async function atStake(pool) {
  const blackout = await kvs.get('blackout');
  const mode = await getMode();
  if (!blackout && mode.state !== 'on') return null;
  const down = await getDown();
  const team = await getTeam();
  const claims = await getClaims();
  let dollars = 0;
  let tickets = 0;
  for (const t of pool) {
    dollars += t.amount || 0;
    tickets++;
  }
  const silent = (await kvs.get('stuckAgents')) || {};
  for (const c of Object.values(claims)) {
    const agent = team.find((a) => a.id === c.agent);
    // Work held by an agent that is down or switched off is stuck too.
    if (agent && (!isAlive(agent, down) || silent[agent.id])) {
      dollars += c.amount || 0;
      tickets++;
    }
  }
  if (mode.state === 'on') {
    try {
      const c = await space();
      const human = await search(`project = "${c.projectKey}" AND labels = human AND statusCategory != Done`, ['summary', 'labels', 'description'], 50);
      for (const i of human) {
        dollars += toTicket(i).amount || 0;
        tickets++;
      }
    } catch (e) {
      // leave the people's tickets out of the total
    }
  }
  return { dollars: Math.round(dollars), tickets, since: blackout?.at || mode.since || null };
}

async function fullState() {
  const known = new Set([...(await getTeam()).map((a) => a.id), 'cockroach', 'human', 'everyone', 'pool', 'done']);
  const pool = await poolTickets(50);
  const byType = {};
  for (const t of pool) byType[t.type] = (byType[t.type] || 0) + 1;
  const models = (await kvs.get('models')) || {};
  const usage = (await kvs.get('aiUsage')) || { calls: 0 };
  return {
    team: await teamStatus(),
    registry: await getTeam(),
    pool: { total: pool.length, byType },
    mode: await getMode(),
    downModels: await getDown(),
    blackout: (await kvs.get('blackout')) || null,
    simulated: (await kvs.get('simulated')) || {},
    reviewsWaiting: Object.keys(await getReviews()).length,
    demo: await getDemo(),
    models,
    aiCallsToday: usage.day === new Date().toISOString().slice(0, 10) ? usage.calls : 0,
    aiCap: DAILY_AI_CAP,
    guides: await getGuides(),
    handbacks: ((await kvs.get('handbacks')) || []).slice(0, 5),
    demoDataLoaded: Boolean(await kvs.get('demoDataLoaded')),
    // only messages from this team (older versions used other agent ids)
    talk: ((await kvs.get('talk')) || []).filter((m) => known.has(m.from) && (!m.to || known.has(m.to))).slice(0, 60),
    demoLoaded: Boolean(await kvs.get('demoLoaded')),
    stuckAgents: (await kvs.get('stuckAgents')) || {},
    play: (await kvs.get('play')) || null,
    recording: Boolean(await kvs.get('recording')),
    lastRound: (await kvs.get('lastRound')) || null,
    overflowCall: (await kvs.get('overflowCall')) || null,
    overflowWaitMs: OVERFLOW_WAIT_MS,
    stopped: Boolean(await kvs.get('stopped')),
    aiOff: Boolean(await kvs.get('aiOff')),
    stuckDone: Boolean(await kvs.get('stuckDone')),
    aiMode: (await kvs.get('aiMode')) || null,
    atStake: await atStake(pool),
    space: (await getConfig())?.projectKey || null,
    roundRunning: Date.now() - ((await kvs.get('roundLock')) || 0) < 45 * 1000,
    types: TICKET_TYPES,
    config: await getConfig(),
    context: await (async () => {
      const ex = await kvs.get('expertise');
      return ex ? { at: ex.at, source: ex.source, checked: ex.checked, answered: ex.answered, items: ex.items, matched: ex.matched, error: ex.error || null, top: Object.fromEntries(Object.entries(ex.expertise || {}).map(([t, l]) => [t, l.slice(0, 3)])) } : null;
    })(),
    now: Date.now(),
  };
}

// ---------- Resolvers for the screens ----------
const resolver = new Resolver();
// Stopped by the person (Agents running: off): nothing starts the agents again until they switch it back on.
const startDemo = async () => {
  if (await kvs.get('stopped')) return;
  await kvs.set('demo', { until: Date.now() + DEMO_MINUTES * 60 * 1000 });
};

const withSetup = async (fn) => ((await getConfig()) ? fn() : { needsSetup: true, now: Date.now() });
resolver.define('getState', async ({ context }) => {
  const c = await getConfig();
  const here = context.extension?.project || null;
  if (!c) return { needsSetup: true, here, now: Date.now() };
  return { ...(await fullState()), config: c, here };
});
resolver.define('getNetwork', async () => withSetup(fullState));

// Setup: run Cockroach Mode in this space. Works in any Jira space; picks the space's own task type.
// Can this space take our tickets? Team-managed software spaces always can; others may hide labels or assignee.
async function spaceCheck(projectKey, issueTypeId) {
  const out = { ok: true, problems: [] };
  try {
    const p = await jira(route`/rest/api/3/project/${projectKey}`);
    out.style = p?.style || null;
    out.type = p?.projectTypeKey || null;
    if (p?.projectTypeKey === 'service_desk') out.problems.push('This is a service space. Use a software space (Kanban) instead.');
  } catch (e) {
    out.problems.push('Could not read this space.');
  }
  if (issueTypeId) {
    try {
      const meta = await jira(route`/rest/api/3/issue/createmeta/${projectKey}/issuetypes/${issueTypeId}?maxResults=200`);
      const fields = meta?.fields || meta?.values || [];
      const ids = fields.map((f) => f.fieldId || f.key);
      if (!ids.includes('labels')) out.problems.push("New tickets here can't carry labels, which the agents need. Create a team-managed Kanban space and use that.");
      const required = fields.filter((f) => f.required && !['summary', 'issuetype', 'project', 'reporter', 'description', 'labels', 'assignee', 'priority'].includes(f.fieldId || f.key));
      if (required.length) out.problems.push(`This space requires extra fields (${required.map((f) => f.name).slice(0, 3).join(', ')}). A new team-managed Kanban space avoids this.`);
    } catch (e) {
      // leave it: creating tickets will report what is wrong
    }
  } else out.problems.push('No task type found in this space.');
  out.ok = out.problems.length === 0;
  return out;
}

// One click to see that every part works on this site: a green or red line each, with what to do.
resolver.define('checkSite', async () => {
  const lines = [];
  const add = (name, ok, detail, fix = null) => lines.push({ name, ok, detail, fix });
  const c = await getConfig();
  if (!c) {
    add('Space', false, 'No space chosen yet.', 'Pick a space and select Use this space.');
    return lines;
  }
  const sc = await spaceCheck(c.projectKey, c.issueTypeId);
  add('Space', sc.ok, sc.ok ? `${c.projectKey} can take the agents' tickets.` : sc.problems[0], sc.ok ? null : 'Create a team-managed Kanban space, then pick it here.');
  try {
    const users = (await jira(route`/rest/api/3/user/assignable/search?project=${c.projectKey}&maxResults=5`)) || [];
    add('People', users.length > 0, users.length ? `${users.length} can be assigned tickets here.` : 'Nobody can be assigned tickets here.', users.length ? null : 'Give yourself the Assignable user permission in this space.');
  } catch (e) {
    add('People', false, 'Could not check who can be assigned.', null);
  }
  const m = await pickModels();
  add('AI', Boolean(m.A), m.A ? `On (${m.A}).` : 'Not available here, so agents use simple rules.', m.A ? null : 'Nothing to do: the demo still works. An admin can allow Forge AI for the app to use the AI.');
  try {
    const ex = await refreshExpertise();
    const fine = ex.source === 'Teamwork Graph';
    add('Teamwork Graph', fine, fine ? (ex.matched ? `Answering, found people for ${ex.matched} kinds of work.` : 'Catching up with this site.') : `No answer${ex.error ? `: ${ex.error}` : ''}. Jira history is used instead.`, fine ? null : 'An admin may need to approve the app\'s Teamwork Graph access. On a new site, wait a few minutes after the first ▶ Start agents.');
  } catch (e) {
    add('Teamwork Graph', false, 'Could not reach it. Jira history is used instead.', null);
  }
  add('Rovo', null, 'Open Rovo, select Rovo ▾, look for Cockroach Mode status.', 'Needs Rovo on.');
  return lines;
});

// The spaces the person can pick from on the network page (so nobody has to find the space tab).
resolver.define('listSpaces', async () => {
  const res = (await jira(route`/rest/api/3/project/search?maxResults=50&orderBy=name`)) || {};
  return (res.values || []).map((p) => ({ key: p.key, name: p.name }));
});

resolver.define('useThisSpace', async ({ context, payload }) => {
  let project = context.extension?.project;
  if (payload?.projectKey) {
    const p = await jira(route`/rest/api/3/project/${String(payload.projectKey)}`);
    project = p ? { key: p.key, id: p.id } : null;
  }
  if (!project?.key) return { error: 'Pick a space first.' };
  const before = await getConfig();
  if (!before || before.projectKey !== project.key) {
    // a new space starts clean: no old chat, claims or outage from another space
    for (const k of ['talk', 'claims', 'mode', 'downModels', 'simulated', 'modelFails', 'modelFailSince', 'reviews', 'blackout', 'frozenLog', 'demoLoaded', 'expertise', 'stuckAgents', 'agentFails', 'stuckDone', 'sentBack', 'released', 'lastRound', 'overflowCall']) await kvs.delete(k);
  }
  let issueTypeId = null;
  try {
    const meta = await jira(route`/rest/api/3/issue/createmeta/${project.key}/issuetypes`);
    const types = meta.issueTypes || meta.values || [];
    const pick = types.find((t) => !t.subtask && /^task$/i.test(t.name)) || types.find((t) => !t.subtask && !/epic/i.test(t.name)) || types[0];
    issueTypeId = pick?.id || null;
  } catch (e) {
    // leave it empty; creating tickets will say what's wrong
  }
  const config = { projectKey: project.key, projectId: project.id, issueTypeId, setupBy: context.accountId, at: Date.now() };
  config.check = await spaceCheck(project.key, issueTypeId);
  await kvs.set('config', config);
  return config;
});

// Context from the Teamwork Graph, asked as the person on the screen.
resolver.define('refreshContext', async ({ payload }) => {
  if (!(await getConfig())) return null;
  const ex = await kvs.get('expertise');
  // A good answer is reused for 30 minutes; after no answer, ask again a minute later.
  const fresh = ex && Date.now() - ex.at < (ex.source === 'Teamwork Graph' ? 30 * 60 * 1000 : 60 * 1000);
  if (!payload?.force && fresh) return ex;
  return refreshExpertise();
});

// Demo data for any site: a few finished tickets (so there is history and context), then a fresh pool.
resolver.define('loadDemoData', async ({ context }) => {
  const r = await seedHistory(context.accountId);
  await kvs.set('demoDataLoaded', Date.now());
  return r;
});

// A few finished tickets, some done by the person, so the app can say who has done this work before.
// Added quietly the first time tickets are brought in; Load demo data still works on its own.
async function seedHistory(me) {
  const c = await space();
  const history = [
    { n: 9001, by: 'person' },
    { n: 9002, by: 'person' },
    { n: 9007, by: 'billing' },
    { n: 9009, by: 'disputes' },
    { n: 9005, by: 'person' },
  ];
  const made = [];
  for (const h of history) {
    const t = demoTicket(h.n);
    const labels = ['processed', `type-${t.type}`, h.by === 'person' ? 'done-by-person' : `done-by-${h.by}`];
    const fields = { project: { key: c.projectKey }, summary: t.summary, issuetype: { id: c.issueTypeId }, labels, description: doc(t.lines) };
    if (h.by === 'person' && me) fields.assignee = { accountId: me };
    const res = await jira(route`/rest/api/3/issue`, { method: 'POST', body: JSON.stringify({ fields }) });
    await comment(res.key, [h.by === 'person' ? '[Person] Checked the order and refunded it by hand.' : `[${h.by === 'billing' ? 'Billing agent' : 'Disputes agent'}] Resolved within policy.`]);
    await markDone(res.key);
    made.push(res.key);
  }
  await kvs.set('demoLoaded', Date.now());
  await kvs.set('talk', []);
  await startDemo();
  return { history: made };
}

resolver.define('startDemo', async () => {
  await startDemo();
  return getDemo();
});
// One switch for the whole flow: off stops every round (this page, the 5-minute timer and outside calls alike).
// Run demo mode starts clean: every agent back on, no outage, nothing kept for the Overflow agent.
// Tickets with a person go back to the queue; the queue itself is kept.
resolver.define('demoReset', async () => {
  if ((await getMode()).state === 'on') await handBack().catch(() => {});
  for (const [k, v] of [['stuckAgents', {}], ['agentFails', {}], ['downModels', {}], ['simulated', {}], ['modelFails', {}], ['modelFailSince', {}], ['mode', { state: 'normal' }]]) await kvs.set(k, v);
  for (const k of ['manualSilent', 'stuckReleased', 'blackout', 'overflowCall', 'keptForOutside', 'overflowSnoozed', 'stopped']) await kvs.delete(k);
  await startDemo();
  return { ok: true };
});
resolver.define('setAi', async ({ payload }) => {
  if (payload?.on) await kvs.delete('aiOff');
  else await kvs.set('aiOff', true);
  return { ai: Boolean(payload?.on) };
});
resolver.define('setRunning', async ({ payload }) => {
  if (payload?.on) {
    await kvs.delete('stopped');
    await startDemo();
  } else {
    await kvs.set('stopped', true);
    await kvs.set('demo', { until: 0 });
    await kvs.delete('play');
  }
  return { running: Boolean(payload?.on) };
});
resolver.define('stopDemo', async () => {
  await kvs.set('demo', { until: 0 });
  return getDemo();
});

// A round runs in the background (it can take longer than a screen may wait).
resolver.define('runRound', async ({ payload }) => {
  if (await kvs.get('stopped')) return { stopped: true };
  if (!(await demoOn())) await startDemo();
  await roundQueue.push({ body: { instant: Boolean(payload?.instant) } });
  return { queued: true };
});

// New made-up tickets in the pool. onlyType keeps just that kind (for example small refunds).
// A demo queue always mixes small and big work, so the Overflow agent (small only) and people both get some.
const MIX = ['refund-small', 'refund-large', 'refund-small', 'billing-fix', 'chargeback', 'refund-small', 'refund-large', 'refund-small', 'billing-fix', 'refund-large', 'refund-small', 'chargeback'];
async function createTickets(count, onlyType = null) {
  const c = await space();
  let next = (await kvs.get('nextOrder')) || 3001;
  const created = [];
  let turn = (await kvs.get('mixTurn')) || 0;
  for (let guard = 0; created.length < count && guard < count * 40; guard++, next++) {
    const t = demoTicket(next);
    const want = onlyType || MIX[turn % MIX.length];
    if (t.type !== want) continue;
    if (!onlyType) turn++;
    const res = await jira(route`/rest/api/3/issue`, {
      method: 'POST',
      body: JSON.stringify({ fields: { project: { key: c.projectKey }, summary: t.summary, issuetype: { id: c.issueTypeId }, labels: ['pool', `type-${t.type}`], description: doc(t.lines) } }),
    });
    created.push(res.key);
  }
  await kvs.set('nextOrder', next);
  if (!onlyType) await kvs.set('mixTurn', turn);
  return created;
}

resolver.define('addWork', async ({ payload, context }) => {
  if (!(await kvs.get('demoLoaded'))) await seedHistory(context?.accountId);
  await startDemo();
  const created = await createTickets(Math.min(Number(payload?.count) || 12, 20));
  await addTalk('cockroach', 'everyone', `${created.length} new tickets arrived in the pool.`, 'arrive');
  return created;
});

// Before a simulated failure, make sure the agents that fail are holding work (as in real life, failures
// happen mid-task). Each takes up to two tickets it has the skill for, through the normal claim tool.
async function holdSomeWork(agents) {
  const pool = await poolTickets(50);
  const claims = await getClaims();
  for (const a of agents) {
    if (Object.values(claims).some((c) => c.agent === a.id)) continue;
    const mine = pool.filter((t) => a.skills.includes(t.type) && !claims[t.key]).slice(0, 2);
    for (const t of mine) {
      // A round may claim the same ticket at the same moment; Jira then refuses the change. Skip that ticket.
      try {
        await claimTicket(a.id, t.key);
        claims[t.key] = { agent: a.id };
      } catch (e) {
        console.log(`holdSomeWork: skipped ${t.key}: ${e?.message || e}`);
      }
    }
  }
}

// Play the demo: the page drives the steps; where it is is kept here, so it carries on after visiting a ticket.
// Recording mode: big captions, shorter waits, setup links hidden. For filming the demo.
resolver.define('setRecording', async ({ payload }) => {
  const on = Boolean(payload?.on);
  if (on) await kvs.set('recording', true);
  else await kvs.delete('recording');
  return { on };
});

// Fresh take: clear the last run so a new recording starts clean. Old tickets keep their history but leave
// the demo (label old-take). Up to 40 tickets a call; the page calls again while more is true.
resolver.define('freshTake', async () => {
  const c = await space();
  // Nothing new starts while clearing: no rounds, no top-ups (switched back on when done).
  await kvs.set('stopped', true);
  await kvs.delete('play');
  const BATCH = 12; // two Jira changes per ticket: 12 fit well inside Forge's 25 s limit
  const open = await search(`project = "${c.projectKey}" AND statusCategory != Done AND labels in (pool, human, awaiting-review, check-later) ORDER BY created ASC`, ['labels', 'assignee'], 40);
  const held = await search(`project = "${c.projectKey}" AND statusCategory != Done AND labels in (${DEFAULT_TEAM.map((a) => `"by-${a.id}"`).join(', ')}) ORDER BY created ASC`, ['labels', 'assignee'], 40);
  const seenKeys = new Set();
  let cleared = 0;
  for (const i of [...open, ...held]) {
    if (seenKeys.has(i.key) || cleared >= BATCH) continue;
    seenKeys.add(i.key);
    const drop = (i.fields.labels || []).filter((l) => ['pool', 'human', 'awaiting-review', 'check-later'].includes(l) || l.startsWith('by-'));
    if (!drop.length) continue;
    try {
      await relabel(i.key, drop, ['old-take']);
      if (i.fields.assignee) await jira(route`/rest/api/3/issue/${i.key}/assignee`, { method: 'PUT', body: JSON.stringify({ accountId: null }) });
    } catch (e) {
      // skip a ticket we can't change; the rest still clears
    }
    cleared++;
  }
  const more = open.length + held.length > cleared && cleared >= BATCH;
  if (!more) {
    for (const [k, v] of [['claims', {}], ['reviews', {}], ['sentBack', {}], ['released', []], ['downModels', {}], ['simulated', {}], ['modelFails', {}], ['modelFailSince', {}], ['stuckAgents', {}], ['agentFails', {}], ['mode', { state: 'normal' }], ['talk', []]]) await kvs.set(k, v);
    await kvs.delete('lastRound');
    for (const k of ['stuckDone', 'blackout', 'frozenLog', 'play', 'roundLock', 'aiMode', 'keptForOutside', 'stuckReleased', 'manualSilent', 'overflowCall', 'overflowSnoozed', 'handBackLater']) await kvs.delete(k);
    const seen = (await kvs.get('agentSeen')) || {};
    delete seen.outside;
    await kvs.set('agentSeen', seen);
    await kvs.delete('stopped');
  }
  return { cleared, more };
});

// Stage 7 of the demo: two new small refunds, kept for the Overflow agent so the team doesn't take them first.
// Switch one agent silent (simulated) or back on, by hand. It simply stops answering its turns.
resolver.define('setAgentSilent', async ({ payload }) => {
  const team = await getTeam();
  const a = team.find((x) => x.id === payload?.agentId);
  if (!a) return { error: 'Unknown agent.' };
  const stuck = (await kvs.get('stuckAgents')) || {};
  const quiet = (await kvs.get('stuckReleased')) || {};
  const manual = (await kvs.get('manualSilent')) || {};
  const fails = (await kvs.get('agentFails')) || {};
  if (payload?.silent) {
    // Down means down: whatever it holds goes straight back to the queue for the others.
    const held = Object.entries(await getClaims()).filter(([, c]) => c.agent === a.id).map(([k]) => k);
    for (const key of held) await releaseTicket('cockroach', key, `${a.name} is down.`).catch(() => {});
    if (a.external) {
      const call = await kvs.get('overflowCall');
      const kept = (await kvs.get('keptForOutside')) || [];
      if (call) await kvs.set('keptForOutside', kept.filter((k) => !call.keys.includes(k)));
      await kvs.delete('overflowCall');
      const freed = [...new Set([...held, ...(call?.keys || [])])];
      if (freed.length) await kvs.set('toPersonNow', [...((await kvs.get('toPersonNow')) || []), ...freed]);
      await addTalk('cockroach', a.id, freed.length ? `${a.name} is down. ${freed.join(', ')} ${freed.length > 1 ? 'go' : 'goes'} to people instead.` : `${a.name} is down. It held nothing.`, 'release');
    } else {
      await addTalk('cockroach', a.id, held.length ? `${a.name} is down. ${held.join(', ')} ${held.length > 1 ? 'are' : 'is'} back in the queue for the others.` : `${a.name} is down. It held nothing.`, 'release');
    }
    stuck[a.id] = Date.now();
    quiet[a.id] = Date.now(); // already handled: the ticket watch has nothing left to release for it
    manual[a.id] = true;
    await kvs.set('stuckDone', Date.now());
    await startDemo();
  } else {
    delete stuck[a.id];
    delete quiet[a.id];
    delete manual[a.id];
    delete fails[a.id];
    await addTalk(a.id, 'everyone', 'Responding again. Back to work.', 'say');
  }
  await kvs.set('stuckAgents', stuck);
  await kvs.set('stuckReleased', quiet);
  await kvs.set('manualSilent', manual);
  await kvs.set('agentFails', fails);
  if (!payload?.silent) await bringBack(a).catch((e) => console.log(`bringBack: ${e?.message || e}`));
  return { agentId: a.id, silent: Boolean(payload?.silent) };
});

resolver.define('outsideStage', async () => {
  await startDemo();
  const created = await createTickets(2, 'refund-small');
  await kvs.set('keptForOutside', created);
  await addTalk('cockroach', 'everyone', `${created.join(' and ')} arrived, kept for the Overflow agent.`, 'arrive');
  return created;
});

resolver.define('setPlay', async ({ payload }) => {
  const play = payload?.play ? { ...payload.play, at: payload.play.at || Date.now() } : null;
  if (play) await kvs.set('play', play);
  else await kvs.delete('play');
  return play;
});

// Demo control: one agent gets stuck on its own (an everyday failure, like hitting a rate limit).
// Its tickets stop moving; after 2 rounds they go back to the pool.
resolver.define('agentStuck', async ({ payload }) => {
  const team = await getTeam();
  const down = await getDown();
  const claims = await getClaims();
  const held = (id) => Object.values(claims).filter((c) => c.agent === id).length;
  const alive = team.filter((a) => isAlive(a, down) && a.capacity > 0);
  const pick = team.find((a) => a.id === payload?.agentId) || alive.slice().sort((x, y) => held(y.id) - held(x.id))[0];
  if (!pick) return { error: 'No agent is working right now.' };
  const already = Object.keys((await kvs.get('stuckAgents')) || {});
  if (already.length) return { agentId: already[0], name: nameOf(team, already[0]) }; // one stuck agent at a time
  const pool = await poolTickets(50);
  if (!held(pick.id) && !pool.some((t) => pick.skills.includes(t.type))) {
    await createTickets(2, pick.skills[0]);
    await addTalk('cockroach', 'everyone', '2 new tickets arrived in the pool.', 'arrive');
  }
  await holdSomeWork([pick]);
  const stuck = (await kvs.get('stuckAgents')) || {};
  stuck[pick.id] = Date.now();
  await kvs.set('stuckAgents', stuck);
  await kvs.set('stuckDone', Date.now());
  await startDemo();
  await roundQueue.push({ body: { instant: false } });
  return { agentId: pick.id, name: pick.name };
});

// Demo control: simulate an outage. Model A's answers start failing; the app itself notices
// (two failures in a row) and marks the model down. A real outage takes exactly the same path.
resolver.define('modelDown', async ({ payload }) => {
  const model = payload?.model || 'A';
  const down = await getDown();
  const made = await createTickets(4, 'refund-small');
  await addTalk('cockroach', 'everyone', `${made.length} new tickets arrived in the pool.`, 'arrive');
  await holdSomeWork((await getTeam()).filter((a) => a.model === model && isAlive(a, down) && a.capacity > 0));
  const simulated = (await kvs.get('simulated')) || {};
  simulated[model] = Date.now();
  await kvs.set('simulated', simulated);
  await startDemo();
  await roundQueue.push({ body: { instant: false } });
  return simulated;
});

resolver.define('switchOnNow', async () => {
  try {
    await refreshExpertise();
  } catch (e) {
    // fall back to saved context
  }
  await switchOn();
  return getMode();
});
resolver.define('cancelWarning', async () => {
  await kvs.set('mode', { state: 'normal' });
  return { state: 'normal' };
});
resolver.define('handBack', async () => handBack());

resolver.define('saveRegistry', async ({ payload }) => {
  const team = await getTeam();
  const a = team.find((x) => x.id === payload.agentId);
  if (!a) return team;
  if (payload.ownerAccountId !== undefined) a.ownerAccountId = payload.ownerAccountId;
  if (payload.understudyAccountId !== undefined) a.understudyAccountId = payload.understudyAccountId;
  await kvs.set('registry', team);
  return team;
});
// Opt in or out of outside (MCP) agents. Opting out hands back whatever the outside agent holds.
resolver.define('setOutsideAllowed', async ({ payload }) => {
  const allowed = Boolean(payload?.allowed);
  await kvs.set('allowOutside', allowed);
  if (!allowed) {
    const claims = await getClaims();
    for (const [key, c] of Object.entries(claims)) if (c.agent === 'outside') await releaseTicket('cockroach', key, 'Outside agents were switched off, so this ticket went back to the team.');
    await addTalk('cockroach', 'everyone', 'Outside agents switched off.', 'say');
  }
  return { allowed };
});

resolver.define('setAgentEnabled', async ({ payload }) => {
  const team = await getTeam();
  const a = team.find((x) => x.id === payload.agentId);
  if (a) a.enabled = Boolean(payload.enabled);
  await kvs.set('registry', team);
  return team;
});

resolver.define('draftGuidePlain', async ({ payload }) => {
  const team = await getTeam();
  const agent = team.find((a) => a.id === (payload?.agentId || 'refund-1')) || team[0];
  const what = agent.skills.map((s) => (TICKET_TYPES[s] || s).toLowerCase()).join(' and ');
  const steps = [
    'Open the ticket and read the order number, amount and reason.',
    `Check it is a ${what}; if not, leave a comment and select Done so it goes back to the pool.`,
    'Check the refund policy for the order date and the amount.',
    'Approve or decline in the payments tool, then comment what you did and why.',
    'Select Done in the Cockroach Mode panel. If the amount is unusual or it looks like fraud, ask the agent\'s owner first.',
  ];
  const guides = await getGuides();
  guides[agent.id] = { steps, approved: false, savedAt: Date.now(), source: 'basic template (no AI)' };
  await kvs.set('guides', guides);
  return guides[agent.id];
});
resolver.define('approveGuide', async ({ payload }) => {
  const guides = await getGuides();
  if (guides[payload.agentId]) guides[payload.agentId].approved = true;
  await kvs.set('guides', guides);
  return guides;
});

async function storyOf(key) {
  const team = await getTeam();
  const who = (id) => (id === 'cockroach' ? 'Cockroach Mode' : id === 'human' ? 'Person' : nameOf(team, id));
  return ((await kvs.get(`story-${key}`)) || []).map((e) => ({ at: e.at, who: who(e.from), text: e.text }));
}


// Who actioned this ticket, read from its labels (agents can't be Jira assignees, so labels carry it).
async function actionedBy(key, story) {
  try {
    const i = await jira(route`/rest/api/3/issue/${key}?fields=labels,assignee,status`);
    const labels = i.fields.labels || [];
    const team = await getTeam();
    const agent = (id) => team.find((a) => a.id === id);
    const desc = (id) => { const a = agent(id); return a ? `${a.name} (AI agent${a.model ? `, Model ${a.model}` : ''}${a.external ? ', over MCP' : ''})` : id; };
    const reviewed = labels.includes('reviewed') ? 'Reviewer agent (AI)' : null;
    const held = labels.find((l) => l.startsWith('by-'));
    if (held) {
      const id = held.slice(3);
      const c = ((await kvs.get('claims')) || {})[key];
      return { state: 'working', who: desc(id), since: c?.at || null, reviewed };
    }
    const done = labels.find((l) => l.startsWith('done-by-'));
    if (done === 'done-by-person' || (labels.includes('human') && i.fields.assignee)) {
      return { state: done ? 'done' : 'working', who: `${i.fields.assignee?.displayName || 'A person'} (person)`, reviewed };
    }
    if (done) {
      const id = done.slice(8);
      const name = agent(id)?.name;
      const last = [...(story || [])].reverse().find((e) => e.who === name);
      return { state: 'done', who: desc(id), decision: last?.text ? last.text.replace(/^[A-Z]+-\d+( resolved)?:\s*/, '').replace(/\s*Please check\.?$/, '') : null, reviewed, waiting: labels.includes('awaiting-review') };
    }
    if (labels.includes('awaiting-review')) return { state: 'review', who: 'Reviewer agent (AI)' };
    if (labels.includes('pool')) return { state: 'pool', who: null };
  } catch (e) {
    // the panel still shows the story
  }
  return null;
}

resolver.define('getBanner', async ({ context }) => {
  const key = context.extension?.issue?.key;
  const mode = await getMode();
  const story = key ? await storyOf(key) : [];
  const actioned = key ? await actionedBy(key, story) : null;
  if (mode.state !== 'on' || !mode.affected.includes(key)) return { on: false, story, actioned };
  const p = mode.people[key] || {};
  const guides = await getGuides();
  const g = p.guideAgent && guides[p.guideAgent];
  const team = await getTeam();
  return {
    on: true,
    finished: (mode.finished || []).includes(key),
    agentName: p.guideAgent ? nameOf(team, p.guideAgent) : 'the agents',
    why: p.why || null,
    nextName: 'the pool',
    steps: g && g.approved ? g.steps : DEFAULT_CHECKLIST,
    guideApproved: Boolean(g && g.approved),
    story,
    actioned,
  };
});

resolver.define('finishTicket', async ({ context }) => {
  const key = context.extension?.issue?.key;
  const mode = await getMode();
  if (mode.state !== 'on' || !mode.affected.includes(key)) return { ok: false };
  if ((mode.finished || []).includes(key)) return { ok: true, already: true };
  // Whoever presses Done is the one who did it: they become the assignee, even if the app first picked someone else.
  const me = context.accountId;
  let who = mode.names?.[me] || mode.names?.[mode.people[key]?.accountId] || 'A person';
  if (me) {
    try {
      await jira(route`/rest/api/3/issue/${key}/assignee`, { method: 'PUT', body: JSON.stringify({ accountId: me }) });
      if (!mode.names?.[me]) who = (await jira(route`/rest/api/3/user?accountId=${me}`))?.displayName || who;
    } catch (e) {
      // keep the assignee the app chose
    }
  }
  await startDemo(); // a person finishing a ticket counts as activity
  await comment(key, [`Finished by ${who}.`]);
  await relabel(key, ['human'], ['processed', 'done-by-person']); // remembered as context for next time
  await markDone(key);
  mode.finished = [...(mode.finished || []), key];
  if (!mode.firstHumanAt) mode.firstHumanAt = Date.now();
  await kvs.set('mode', mode);
  await addTalk('human', 'done', `${key} finished by ${who}.`, 'human', key);
  return { ok: true };
});

resolver.define('reportStuck', async ({ payload, context }) => {
  const stuck = (await kvs.get('stuck')) || [];
  stuck.push({ issueKey: context.extension?.issue?.key, step: payload.step, at: Date.now() });
  await kvs.set('stuck', stuck.slice(-50));
  return true;
});

export const resolverHandler = resolver.getDefinitions();

// ---------- Background work ----------
export async function roundConsumer(event) {
  return runRound({ instant: Boolean(event?.body?.instant ?? event?.instant) });
}

// Every 5 minutes: only does anything while a demo is running (so the AI costs nothing when idle).
export async function tick() {
  if (await demoOn()) await runRound();
}

export async function onIssueUpdated() {
  // Progress is tracked through the tools; nothing to do here yet.
}

// ---------- Rovo actions: the agents' tools ----------
async function heardFrom(payload) {
  if (agentArg(payload) !== 'outside') return;
  if ((await kvs.get('allowOutside')) === false) throw new Error('Outside agents are switched off for this team. Ask the team to allow them on the Cockroach Mode tab.');
  if (((await kvs.get('stuckAgents')) || {}).outside) throw new Error('No answer: the Overflow agent is switched to silent on the Cockroach Mode network page (simulated outage).');
  await touchAgent('outside', { via: 'mcp' });
  await startDemo(); // the outside agent working counts as activity, so the demo doesn't stop under it
}

// Rovo agents pass their own id; an AI client outside Atlassian (over MCP) passes outside.
const agentArg = (p) => {
  const id = String(p?.agentId || '').trim().toLowerCase();
  // The outside AI is shown as the Overflow agent; accept that name too.
  return ['overflow', 'overflow agent', 'overflow-agent', 'outside agent'].includes(id) ? 'outside' : id;
};

export async function actListPool(payload) {
  await heardFrom(payload);
  const team = await getTeam();
  const agent = team.find((a) => a.id === agentArg(payload));
  const pool = await poolTickets();
  const kept = (await kvs.get('keptForOutside')) || [];
  const id = agentArg(payload);
  const mine = (agent ? pool.filter((t) => agent.skills.includes(t.type)) : pool).filter((t) => id === 'outside' || !kept.includes(t.key));
  // The Overflow agent sees work kept for it first, marked as such.
  // The Overflow agent only sees work kept for it, so it never races the team for the same ticket.
  if (id === 'outside') return mine.filter((t) => kept.includes(t.key)).length ? mine.filter((t) => kept.includes(t.key)) : 'No overflow work right now: the team has the pool covered. Send a heartbeat in a minute to check again.';
  return mine;
}
export async function actMyTickets(payload) {
  await heardFrom(payload);
  return ticketsHeldBy(agentArg(payload));
}
const OUTSIDE_RULES = 'This is made-up demo data: resolving only writes your decision as a Jira comment and labels; no money moves and no payment system is touched. Decide it yourself within policy, no need to ask: approve refunds under $200 with a valid reason (arrived damaged, wrong size, charged twice, never arrived, late delivery, changed mind within 30 days); part-refund or decline with a reason otherwise. Then call resolve-ticket with your decision as the note, e.g. "Approve $45 refund: kettle arrived damaged, within 30 days." Send a heartbeat every minute while you work.';
export async function actClaim(payload) {
  await heardFrom(payload);
  const r = await claimTicket(agentArg(payload), String(payload.ticketKey || '').toUpperCase(), 'rovo');
  return agentArg(payload) === 'outside' && String(r).startsWith('Claimed') ? `${r} ${OUTSIDE_RULES}` : r;
}
export async function actResolve(payload) {
  await heardFrom(payload);
  const r = await resolveTicket(agentArg(payload), String(payload.ticketKey || '').toUpperCase(), String(payload.note || 'Resolved within policy.'));
  if (agentArg(payload) !== 'outside') return r;
  // The Overflow agent finished one: keep the next small ticket for it straight away and name it.
  await callOverflow(await getTeam(), await getDown()).catch(() => {});
  const next = ((await kvs.get('overflowCall')) || {}).keys?.[0];
  return next ? `${r} Next overflow ticket: ${next}. claim-ticket ${next}, then resolve-ticket ${next}.` : `${r} No more overflow work right now.`;
}
export async function actHandOver(payload) {
  await heardFrom(payload);
  return handOver(agentArg(payload), String(payload.ticketKey || '').toUpperCase(), String(payload.toAgentId || '').toLowerCase(), String(payload.note || ''));
}
export async function actAsk(payload) {
  await heardFrom(payload);
  return askTeammate(agentArg(payload), String(payload.toAgentId || '').toLowerCase(), payload.ticketKey ? String(payload.ticketKey).toUpperCase() : null, String(payload.note || ''), 'ask');
}
export async function actListReviews() {
  const team = await getTeam();
  const list = Object.values(await getReviews()).map((r) => ({ ticketKey: r.key, decision: r.decision, madeBy: nameOf(team, r.by), type: TICKET_TYPES[r.type] || r.type, waitingMinutes: Math.round((Date.now() - r.at) / 60000) }));
  return list.length ? list : 'No decisions are waiting for review.';
}
export async function actReview(payload) {
  const verdict = String(payload?.verdict || '').toLowerCase().includes('back') ? 'send-back' : 'approve';
  return reviewTicket(agentArg(payload) || 'reviewer', String(payload?.ticketKey || '').toUpperCase(), verdict, String(payload?.note || (verdict === 'approve' ? 'Fits policy.' : 'Does not fit policy.')));
}
export async function actRelease(payload) {
  await heardFrom(payload);
  return releaseTicket(agentArg(payload), String(payload.ticketKey || '').toUpperCase(), String(payload.note || 'Released to the pool.'));
}
export async function actTeamStatus() {
  const call = await kvs.get('overflowCall');
  const team = await teamStatus();
  return call?.keys?.length ? { overflowWaitingForTheOverflowAgent: call.keys, note: 'Nobody on the team is free for these. The Overflow agent (agentId outside) should claim them.', team } : team;
}

// Survival Guide Writer (Rovo) tools.
export async function agentHistory(payload) {
  const team = await getTeam();
  const agent = team.find((a) => a.id === agentArg(payload));
  if (!agent) return `Unknown agent. Known agents: ${team.map((a) => a.id).join(', ')}.`;
  const issues = await search(`project = "${(await space()).projectKey}" AND labels = "done-by-${agent.id}" ORDER BY updated DESC`, ['summary', 'comment'], 20);
  const tickets = issues.map((i) => ({
    key: i.key,
    summary: i.fields.summary,
    agentComments: (i.fields.comment?.comments || []).map((c) => textOf(c.body)).filter((t) => t.includes(`[${agent.name}]`)),
  }));
  const guide = (await getGuides())[agent.id];
  const steps = guide && guide.approved ? guide.steps : DEFAULT_CHECKLIST;
  const stuckPoints = ((await kvs.get('stuck')) || []).map((s) => ({ step: s.step, stepText: steps[s.step - 1] || null, ticket: s.issueKey }));
  return { agent: { id: agent.id, name: agent.name, skills: agent.skills.map((s) => TICKET_TYPES[s] || s) }, tickets, stuckPoints };
}
export async function listAgents() {
  const guides = await getGuides();
  return (await teamStatus()).map((a) => ({ ...a, guide: guides[a.id] ? (guides[a.id].approved ? 'approved' : 'draft') : 'none' }));
}
export async function saveGuide(payload) {
  const id = agentArg(payload);
  const steps = String(payload.steps || '').split('\n').map((s) => s.replace(/^\s*\d+[.)]\s*/, '').trim()).filter(Boolean);
  if (!steps.length) return 'No steps given.';
  const guides = await getGuides();
  guides[id] = { steps, approved: false, savedAt: Date.now(), source: 'Survival Guide Writer (Rovo)' };
  await kvs.set('guides', guides);
  return `Saved a ${steps.length}-step draft guide for ${id}. The agent's owner must approve it in Cockroach Mode.`;
}
// Overflow call (plain code, no AI). When there are more waiting tickets of a kind than the free team agents
// can take (for example both refund agents are off), and an outside AI is connected as the Overflow agent,
// the extra tickets are kept for it and it gets a message. It sees the call on its next heartbeat.
// If it hasn't taken them in 2 minutes, they open to everyone again.
async function callOverflow(team, down) {
  const ext = team.find((a) => a.id === 'outside');
  const kept = (await kvs.get('keptForOutside')) || [];
  const call = await kvs.get('overflowCall');
  const pool = await poolTickets(50);
  const silent = (await kvs.get('stuckAgents')) || {};
  const heardAt = ((await kvs.get('agentSeen')) || {}).outside?.at || 0;
  const outsideDown = !ext || ext.allowed === false || Boolean(silent.outside) || Date.now() - heardAt > 30 * 60 * 1000;
  const claims = await getClaims();
  const heldByIt = Object.entries(claims).filter(([, c]) => c.agent === 'outside').map(([k]) => k);
  const callKeys = (call?.keys || []).filter((k) => pool.some((t) => t.key === k)); // kept and not yet taken
  const unkeep = async () => {
    await kvs.delete('keptForOutside');
    await kvs.delete('overflowCall');
  };
  // The Overflow agent is down: whatever it held or was kept for it goes to people straight away.
  if (outsideDown) {
    for (const key of heldByIt) await releaseTicket('cockroach', key, 'The Overflow agent is down.');
    if (call || kept.length) await unkeep();
    const freed = [...new Set([...heldByIt, ...callKeys])];
    if (freed.length) await kvs.set('toPersonNow', [...((await kvs.get('toPersonNow')) || []), ...freed]);
    if (freed.length) await addTalk('cockroach', 'outside', `The Overflow agent is down. ${freed.join(', ')} ${freed.length > 1 ? 'go' : 'goes'} to people instead.`, 'release');
    return;
  }
  // It let the last call time out: wait for its next heartbeat before calling it again.
  const snoozed = (await kvs.get('overflowSnoozed')) || 0;
  if (!call && snoozed && heardAt < snoozed) return;
  // Only during an outage (a model down or agents stopped): otherwise the live agents triage everything.
  const outage = Object.keys(down).length > 0 || team.some((a) => !a.external && silent[a.id]);
  if (!outage) {
    if (call || kept.length) await unkeep();
    return;
  }
  // Not taken in 2 minutes: open to everyone (people pick them up next).
  if (call && callKeys.length && Date.now() - call.at > OVERFLOW_WAIT_MS) {
    await unkeep();
    await kvs.set('overflowSnoozed', Date.now()); // no new calls until it sends another heartbeat
    await addTalk('cockroach', 'everyone', `The Overflow agent didn't take ${callKeys.join(', ')} within a minute of being told. ${callKeys.length > 1 ? 'They go' : 'It goes'} to a person.`, 'say');
    return;
  }
  // Room left with the Overflow agent: its capacity minus what it holds and what already waits for it.
  const free = Math.max(0, OVERFLOW_AT_ONCE - heldByIt.length - callKeys.length); // one at a time keeps it quick
  if (!free) {
    if (call && callKeys.length !== call.keys.length) await kvs.set('overflowCall', { ...call, keys: callKeys });
    return;
  }
  const open = pool.filter((t) => !kept.includes(t.key));
  const picks = [];
  for (const type of ext.skills) {
    const waiting = open.filter((t) => t.type === type);
    if (!waiting.length) continue;
    const spare = team
      .filter((a) => !a.external && a.enabled !== false && !silent[a.id] && isAlive(a, down) && a.skills.includes(type))
      .reduce((n, a) => n + Math.max(0, a.capacity - Object.values(claims).filter((c) => c.agent === a.id).length), 0);
    if (waiting.length > spare) picks.push(...waiting.slice(spare));
  }
  const fresh = picks.slice(0, free);
  if (!fresh.length) {
    if (call && callKeys.length !== call.keys.length) await kvs.set('overflowCall', { ...call, keys: callKeys });
    return;
  }
  const keys = fresh.map((t) => t.key);
  await kvs.set('keptForOutside', [...kept, ...keys]);
  await kvs.set('overflowCall', { keys: [...callKeys, ...keys], at: call?.at || Date.now() });
  const kinds = [...new Set(fresh.map((t) => TICKET_TYPES[t.type] || t.type))].join(', ');
  await addTalk('cockroach', 'outside', `Overflow needed: ${keys.join(', ')} (${kinds}). No live agent is free for ${keys.length > 1 ? 'them' : 'it'}. Overflow agent, please claim ${keys.length > 1 ? 'them' : 'it'}.`, 'ask');
}

export async function heartbeat(payload) {
  const id = agentArg(payload);
  if (!id) return 'Please give your agent id. AI clients outside Atlassian use outside.';
  if (!(await getTeam()).some((a) => a.id === id)) return `Unknown agent ${id}. AI clients outside Atlassian use the agentId outside (the Overflow agent).`;
  if (id === 'outside' && (await kvs.get('allowOutside')) === false) return 'Outside agents are switched off for this team. Ask the team to allow them on the Cockroach Mode tab.';
  if (((await kvs.get('stuckAgents')) || {})[id]) return `No answer: ${id} is switched to silent on the Cockroach Mode network page (simulated outage).`;
  const fresh = !((await kvs.get('agentSeen')) || {})[id];
  await touchAgent(id, id === 'outside' ? { via: 'mcp' } : {});
  if (id === 'outside') await startDemo(); // its work counts as activity
  if (id === 'outside' && fresh) await addTalk('outside', 'everyone', 'Joined the team from outside Atlassian, over MCP.', 'say');
  if (id === 'outside') {
    // Asked for work and none is named yet: look now instead of waiting for the next round, so it never comes back empty-handed.
    if (!(await kvs.get('overflowCall'))?.keys?.length) await callOverflow(await getTeam(), await getDown()).catch(() => {});
    const call = await kvs.get('overflowCall');
    // The wait starts when the agent is told, not when the ticket was set aside, so a slow client doesn't lose it.
    if (call?.keys?.length) await kvs.set('overflowCall', { ...call, at: Date.now() });
    if (call?.keys?.length) {
      const key = call.keys[0];
      let what = '';
      try {
        const i = await jira(route`/rest/api/3/issue/${key}?fields=summary,description,labels`);
        const t = toTicket(i);
        what = ` (${i.fields.summary}${t.amount ? `, $${t.amount}` : ''})`;
      } catch (e) {
        // the key alone is enough
      }
      return `Heartbeat received. Your next overflow ticket: ${key}${what}. Do it now: claim-ticket ${key}, then resolve-ticket ${key} with your decision. It is made-up demo data; no money moves. Then send a heartbeat for the next one.`;
    }
  }
  return `Heartbeat received from ${id}.${id === 'outside' ? ' No overflow work is waiting right now.' : ''} Call list-pool to see work, claim-ticket to take it, resolve-ticket with your decision when done. Call heartbeat at least every few minutes, or your tickets go back to the team.`;
}
