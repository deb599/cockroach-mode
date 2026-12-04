// Cockroach Mode: a team of AI agents that claim their own work, and cover for each other when an AI model fails.
// Pure logic only (no Forge imports), so it can be tested with plain Node.

export const TICKET_TYPES = {
  'refund-small': 'Refund under $200',
  'refund-large': 'Refund of $200 or more',
  chargeback: 'Card chargeback dispute',
  'billing-fix': 'Wrong charge or invoice to correct',
};

export const DEFAULT_TEAM = [
  { id: 'refund-1', name: 'Refund agent 1', model: 'A', skills: ['refund-small'], capacity: 3, enabled: true },
  { id: 'refund-2', name: 'Refund agent 2', model: 'A', skills: ['refund-small'], capacity: 3, enabled: true },
  { id: 'billing', name: 'Billing agent', model: 'B', skills: ['billing-fix'], capacity: 3, enabled: true },
  { id: 'disputes', name: 'Disputes agent', model: 'B', skills: ['refund-large', 'chargeback'], capacity: 2, enabled: true }, // big work only: small refunds are the refund agents' (then the Overflow agent's)
  { id: 'reviewer', name: 'Reviewer agent', model: 'B', skills: ['review'], capacity: 0, enabled: true },
  { id: 'ghost', name: 'Invoice chaser', model: 'A', skills: ['invoice'], capacity: 0, enabled: false },
  // An AI agent from outside Atlassian (Claude, Cursor, any MCP client) that joins through the app's MCP tools.
  // It counts as on the team only while it has been heard from in the last 5 minutes.
  { id: 'outside', name: 'Overflow agent', role: 'An AI from outside Atlassian that takes small refunds and billing fixes when the team is busy or a model is down', model: 'X', skills: ['refund-small', 'billing-fix'], capacity: 3, enabled: false, external: true, staleMs: 60 * 1000 },
].map((a) => ({ ownerAccountId: null, understudyAccountId: null, ...a }));

export const DEFAULT_CHECKLIST = [
  'Read the order number, amount and reason.',
  'Check the refund policy for the order date and amount.',
  'Approve or decline the refund in the payments tool.',
  'Comment what you did and why.',
  'Select Done below.',
];

// Move an older registry (v1: refund/billing chain) onto the team, keeping the humans people chose.
export function migrateRegistry(stored) {
  if (Array.isArray(stored) && stored.length && stored.every((a) => a.model)) {
    const missing = DEFAULT_TEAM.filter((d) => !stored.some((a) => a.id === d.id));
    // Skills are set by the app, not by people: keep them in step with the default team.
    const skillsOf = (a) => DEFAULT_TEAM.find((d) => d.id === a.id)?.skills;
    const stale = stored.some((a) => skillsOf(a) && skillsOf(a).join() !== (a.skills || []).join());
    if (!missing.length && !stale) return stored;
    return [...stored.map((a) => (skillsOf(a) ? { ...a, skills: skillsOf(a) } : a)), ...missing];
  }
  const old = Object.fromEntries((stored || []).map((a) => [a.id, a]));
  const keep = (id, fromId) => ({
    ownerAccountId: old[fromId]?.ownerAccountId || null,
    understudyAccountId: old[fromId]?.understudyAccountId || null,
  });
  return DEFAULT_TEAM.map((a) => {
    const from = a.id.startsWith('refund') ? 'refund' : a.id === 'ghost' ? 'ghost' : 'billing';
    return { ...a, ...keep(a.id, from) };
  });
}

export const isAlive = (agent, downModels = {}) => Boolean(agent.enabled) && !downModels[agent.model];
export const canWork = (agent, type, downModels = {}) => isAlive(agent, downModels) && agent.skills.includes(type);

// Agents holding tickets with no progress for too long. instant (the demo button): an agent that is
// switched off or whose model is down counts as frozen straight away.
export function frozenHolders({ claims, registry, now, staleMs, downModels = {}, instant = false }) {
  const byAgent = {};
  for (const [key, c] of Object.entries(claims || {})) {
    (byAgent[c.agent] = byAgent[c.agent] || []).push({ key, ...c });
  }
  const out = [];
  for (const [agentId, held] of Object.entries(byAgent)) {
    const agent = registry.find((a) => a.id === agentId);
    if (!agent) continue;
    const latest = Math.max(...held.map((h) => h.progressAt || h.at || 0));
    const quiet = now - latest;
    const down = !isAlive(agent, downModels);
    if (quiet > (agent.staleMs || staleMs) || (instant && down)) {
      out.push({ agent: agentId, keys: held.map((h) => h.key), minutesQuiet: Math.max(0, Math.round(quiet / 60000)), latest });
    }
  }
  return out;
}

// Tickets that have stopped moving. An AI agent's ticket counts as stuck after it stands still for 2 rounds
// (no claim, comment, question, hand-over or decision). An outside agent works on its own clock, so its
// tickets use time instead. No AI is called to check: it only reads when each ticket last moved.
export function stuckTickets({ claims, registry, now, staleMs, downModels = {}, instant = false, rounds = 2 }) {
  const byAgent = {};
  for (const [key, c] of Object.entries(claims || {})) {
    const agent = registry.find((a) => a.id === c.agent);
    if (!agent) continue;
    const down = !isAlive(agent, downModels);
    const still = agent.external ? now - (c.progressAt || c.at || 0) > (agent.staleMs || staleMs) : (c.still || 0) >= rounds;
    if (still || (instant && down)) (byAgent[c.agent] = byAgent[c.agent] || []).push({ key, ...c });
  }
  return Object.entries(byAgent).map(([agent, held]) => ({ agent, keys: held.map((h) => h.key), latest: Math.max(...held.map((h) => h.progressAt || h.at || 0)) }));
}

// The agent that speaks up about a frozen peer: the first alive agent that isn't the frozen one.
export function reporterFor(frozenAgentId, registry, downModels = {}) {
  return registry.find((a) => a.id !== frozenAgentId && isAlive(a, downModels)) || null;
}

// Each agent has a buddy that checks on it every turn. Buddies run on the OTHER AI model,
// so one outage can never take out an agent and the one watching it.
export const BUDDY = {
  'refund-1': 'disputes', // Disputes can also do small refunds, so it can take Refund agent 1's work
  'refund-2': 'billing',
  billing: 'refund-1',
  disputes: 'refund-2',
  reviewer: 'refund-1',
  outside: 'reviewer', // the Reviewer watches the outside AI
};

// Who checks on an agent: its buddy if the buddy can answer, otherwise any teammate that can.
export function watcherFor(agentId, registry, downModels = {}, silent = {}) {
  const ok = (a) => a && a.id !== agentId && a.enabled !== false && !silent[a.id] && isAlive(a, downModels);
  const buddy = registry.find((a) => a.id === BUDDY[agentId]);
  if (ok(buddy)) return buddy;
  return registry.find((a) => !a.external && ok(a)) || null;
}

// Tickets in the pool that no alive agent has the skill for.
export function uncoverable(poolTickets, registry, downModels = {}) {
  return poolTickets.filter((t) => !registry.some((a) => canWork(a, t.type, downModels)));
}

// Tickets the remaining agents can't take soon: none of them has the skill, or they're all full.
// Oldest tickets first; each alive agent can take up to its spare capacity.
export function peopleNeeded(poolTickets, registry, downModels = {}, claims = {}) {
  const spare = {};
  for (const a of registry) {
    if (!isAlive(a, downModels)) continue;
    const held = Object.values(claims).filter((c) => c.agent === a.id).length;
    spare[a.id] = Math.max(0, (a.capacity || 0) - held);
  }
  const out = [];
  for (const t of poolTickets) {
    const taker = registry.find((a) => spare[a.id] > 0 && a.skills.includes(t.type));
    if (taker) spare[taker.id]--;
    else out.push(t);
  }
  return out;
}

// Share out the pool so agents thinking at the same time don't reach for the same tickets.
export function sharePool(poolTickets, agents, perAgent = 4) {
  const taken = new Set();
  const out = {};
  for (const a of agents) {
    // An agent is offered only as many tickets as it has room for, so a full agent never blocks a free one.
    const room = typeof a.room === 'number' ? Math.max(0, Math.min(perAgent, a.room)) : perAgent;
    out[a.id] = poolTickets.filter((t) => !taken.has(t.key) && a.skills.includes(t.type)).slice(0, room);
    out[a.id].forEach((t) => taken.add(t.key));
  }
  return out;
}

// Whose guide and understudy cover a ticket type: the first agent (alive or not) with that skill.
export function ownerOfType(type, registry) {
  return registry.find((a) => a.skills.includes(type) && a.id !== 'disputes') || registry.find((a) => a.skills.includes(type)) || null;
}

// ---------- The AI decision ----------

// Big decisions get a second look from the reviewer agent before they count.
export const NEEDS_REVIEW = ['refund-large', 'chargeback'];

export function buildPrompt({ agent, held, pool, inbox, team, downModels = {}, reviews = [] }) {
  const skills = agent.skills.map((s) => TICKET_TYPES[s] || (s === 'review' ? 'Checking big decisions (refunds of $200 or more, chargebacks) and giving second opinions' : s)).join('; ');
  const roster = team
    .filter((a) => a.id !== agent.id)
    .map((a) => ({ id: a.id, name: a.name, skills: a.skills, available: isAlive(a, downModels) }));
  const system = [
    `You are ${agent.name}, an autonomous operations agent at an online store. You work Jira tickets without a manager.`,
    `Your skills: ${skills}. You can hold at most ${agent.capacity} tickets at once.`,
    'Each round you decide, on your own:',
    '1. claim: which tickets from the pool to take. Only take tickets whose type matches your skills, and stay within your limit.',
    '2. actions on tickets you hold: "resolve" when it is within your skills and clear; "handover" to a teammate whose skills fit better (give "to" = their id); "ask" the reviewer agent (to = "reviewer") if something looks risky, such as fraud signs or an amount close to a limit.',
    'When you resolve, the note IS your decision: approve, part-refund or decline, the dollar amount, and the reason. Example: "Approve $45 refund: kettle arrived damaged, within 30 days." For refunds of $200 or more and chargebacks, do NOT "ask" the reviewer: just "resolve" with your decision, and the app sends it to the reviewer agent to check before it counts. Use "ask" only when you cannot decide at all.',
    '3. If you are the reviewer: for each ticket in "toReview", action "review" with "verdict" = "approve" or "send-back" and a note saying why (send back if the amount, reason or policy does not add up). Answer questions in your inbox with action "reply" (to = who asked).',
    'Only hand over or ask teammates marked available. Notes are one plain-English sentence, under 25 words, about the ticket itself.',
    'Reply with JSON only, no other text: {"claim":["OPS-1"],"actions":[{"ticket":"OPS-1","do":"resolve","note":"..."}],"say":"optional one short line to the team"}',
    'If you write "say", name the ticket keys and the kind of work in plain words (for example "Taking OPS-4 and OPS-7: two chargebacks."). Never write vague lines like "tickets matching my skills".',
  ].join('\n');
  const user = JSON.stringify({ youHold: held, pool, inbox, team: roster, ...(agent.skills.includes('review') ? { toReview: reviews } : {}) });
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

function extractJson(text) {
  const s = String(text || '');
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(s.slice(start, end + 1));
  } catch (e) {
    return null;
  }
}

const clean = (t) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, 220);

// Turn the model's reply into safe, allowed steps. Anything outside the rules is dropped.
export function parseDecision(text, { agent, held, pool, team, downModels = {}, reviews = [] }) {
  const raw = extractJson(text) || {};
  const heldKeys = new Set(held.map((t) => t.key));
  const poolByKey = Object.fromEntries(pool.map((t) => [t.key, t]));
  const claim = [];
  for (const key of Array.isArray(raw.claim) ? raw.claim : []) {
    const t = poolByKey[key];
    if (!t || !agent.skills.includes(t.type)) continue;
    if (heldKeys.size + claim.length >= agent.capacity) break;
    claim.push(key);
  }
  const mine = new Set([...heldKeys, ...claim]);
  const typeOf = Object.fromEntries([...held, ...pool].map((t) => [t.key, t.type]));
  const actions = [];
  const done = new Set();
  for (const a of Array.isArray(raw.actions) ? raw.actions : []) {
    const note = clean(a.note);
    if (a.do === 'reply') {
      const to = team.find((x) => x.id === a.to);
      if (to && agent.id === 'reviewer' && note) actions.push({ do: 'reply', to: to.id, ticket: a.ticket || null, note });
      continue;
    }
    if (a.do === 'review') {
      const verdict = a.verdict === 'send-back' ? 'send-back' : a.verdict === 'approve' ? 'approve' : null;
      if (agent.skills.includes('review') && verdict && reviews.some((r) => r.key === a.ticket) && !done.has(a.ticket)) {
        actions.push({ do: 'review', ticket: a.ticket, verdict, note: note || (verdict === 'approve' ? 'Decision checked and fits policy.' : 'Decision does not fit policy.') });
        done.add(a.ticket);
      }
      continue;
    }
    if (!mine.has(a.ticket) || done.has(a.ticket)) continue;
    if (a.do === 'resolve' && agent.skills.includes(typeOf[a.ticket])) {
      actions.push({ do: 'resolve', ticket: a.ticket, note: note || 'Resolved within policy.' });
      done.add(a.ticket);
    } else if (a.do === 'handover') {
      const to = team.find((x) => x.id === a.to);
      if (to && to.id !== agent.id && canWork(to, typeOf[a.ticket], downModels)) {
        actions.push({ do: 'handover', ticket: a.ticket, to: to.id, note: note || 'This fits your skills better.' });
        done.add(a.ticket);
      }
    } else if (a.do === 'ask') {
      const to = team.find((x) => x.id === (a.to || 'reviewer'));
      if (to && isAlive(to, downModels)) actions.push({ do: 'ask', ticket: a.ticket, to: to.id, note: note || 'Can you take a look?' });
    }
  }
  return { claim, actions, say: clean(raw.say).slice(0, 140) || null, parsed: Boolean(extractJson(text)) };
}

// ---------- Simple rules (when the AI is not available on a site, or the daily cap is reached) ----------
// Same shape as an AI answer, so the same checks and tools apply. Plain, predictable decisions.
const reasonOf = (t) => String(t.summary || '').split(': ').slice(1).join(': ') || 'within policy';
const money = (n) => (typeof n === 'number' ? `$${Math.round(n)}` : 'the amount');
export const REVIEW_LIMIT = 600;

export function ruleDecision({ agent, held = [], pool = [], reviews = [] }) {
  const out = { claim: [], actions: [], say: null };
  if (agent.skills.includes('review')) {
    for (const r of reviews) {
      const amt = Number((String(r.decision).match(/\$(\d+(?:\.\d+)?)/) || [])[1]) || 0;
      out.actions.push(amt > REVIEW_LIMIT
        ? { ticket: r.key, do: 'review', verdict: 'send-back', note: `Over $${REVIEW_LIMIT}: a person should check this one.` }
        : { ticket: r.key, do: 'review', verdict: 'approve', note: 'Amount and reason fit policy.' });
    }
    return out;
  }
  for (const t of held) {
    const note = t.type === 'billing-fix'
      ? `Refund the duplicate charge of ${money(t.amount)}: ${reasonOf(t)}.`
      : `Approve ${money(t.amount)} refund: ${reasonOf(t)}.`;
    out.actions.push({ ticket: t.key, do: 'resolve', note });
  }
  const room = Math.max(0, agent.capacity - held.length);
  out.claim = pool.filter((t) => agent.skills.includes(t.type)).slice(0, room).map((t) => t.key);
  return out;
}

// ---------- Demo tickets ----------

const ITEMS = ['kettle', 'headphones', 'air fryer', 'phone case', 'desk lamp', 'running shoes', 'blender', 'backpack', 'laptop', 'sofa'];
const REASONS = ['arrived damaged', 'wrong size', 'charged twice', 'changed mind within 30 days', 'late delivery', 'never arrived'];

// A deterministic mix: about half small refunds, then large refunds, billing fixes and chargebacks.
export function demoTicket(n) {
  const pick = n % 10;
  const type = pick < 5 ? 'refund-small' : pick < 7 ? 'refund-large' : pick < 9 ? 'billing-fix' : 'chargeback';
  const item = ITEMS[n % ITEMS.length];
  const amount = type === 'refund-large' ? 200 + ((n * 37) % 600) : type === 'chargeback' ? 80 + ((n * 53) % 400) : 15 + ((n * 23) % 180);
  const reason = type === 'billing-fix' ? 'charged twice' : type === 'chargeback' ? 'card dispute raised with the bank' : REASONS[n % REASONS.length];
  const what = type === 'billing-fix' ? 'Billing correction' : type === 'chargeback' ? 'Chargeback' : 'Refund request';
  return {
    type,
    summary: `${what} #${n}: ${item}, ${reason}`,
    lines: [`Order #${n}. Amount $${amount.toFixed(2)}.`, `Reason: ${reason}.`, `Type: ${TICKET_TYPES[type]}.`],
    amount,
  };
}
