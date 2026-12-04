import assert from 'node:assert/strict';
import { ruleDecision, peopleNeeded, sharePool, DEFAULT_TEAM, migrateRegistry, canWork, frozenHolders, reporterFor, uncoverable, ownerOfType, parseDecision, buildPrompt, demoTicket } from '../src/mesh.js';

const team = DEFAULT_TEAM.map((a) => ({ ...a }));
const down = { A: true };

// Migration keeps the human chosen for the old refund agent.
const migrated = migrateRegistry([{ id: 'refund', understudyAccountId: 'u1', ownerAccountId: 'o1' }, { id: 'billing' }]);
assert.equal(migrated.find((a) => a.id === 'refund-1').understudyAccountId, 'u1');
assert.equal(migrated.find((a) => a.id === 'refund-2').ownerAccountId, 'o1');
assert.equal(migrateRegistry(migrated), migrated);

// Skills and blackouts.
assert.ok(canWork(team[0], 'refund-small'));
assert.ok(!canWork(team[0], 'refund-small', down));
assert.ok(!canWork(team.find((a) => a.id === 'disputes'), 'refund-small', down), 'disputes takes big work only, not small refunds');

// Frozen holders: refund-2 holds two tickets with no progress for 3 minutes.
const now = Date.now();
const claims = { 'OPS-1': { agent: 'refund-2', at: now - 180000, progressAt: now - 180000 }, 'OPS-2': { agent: 'refund-2', at: now - 170000 }, 'OPS-3': { agent: 'billing', at: now - 10000 } };
const frozen = frozenHolders({ claims, registry: team, now, staleMs: 120000 });
assert.deepEqual(frozen.map((f) => [f.agent, f.keys.length, f.minutesQuiet]), [['refund-2', 2, 3]]);
assert.equal(frozenHolders({ claims, registry: team, now, staleMs: 600000 }).length, 0);
assert.equal(frozenHolders({ claims, registry: team, now, staleMs: 600000, downModels: down, instant: true }).length, 1);
assert.equal(reporterFor('refund-2', team, down).id, 'billing');

// Who can cover: with model A down, no live agent has the small-refund skill (Disputes takes big work only), so it needs a person; billing work is still covered.
const pool = [{ key: 'OPS-9', type: 'refund-small' }, { key: 'OPS-10', type: 'billing-fix' }];
assert.deepEqual(uncoverable(pool, team, down).map((t) => t.key), ['OPS-9']);
const noDisputes = team.map((a) => (a.id === 'disputes' ? { ...a, enabled: false } : a));
assert.deepEqual(uncoverable(pool, noDisputes, down).map((t) => t.key), ['OPS-9']);
assert.equal(ownerOfType('refund-small', team).id, 'refund-1');

// Parsing the AI's reply: only allowed steps survive.
const agent = team[0];
const held = [{ key: 'OPS-1', type: 'refund-small' }];
const poolT = [{ key: 'OPS-5', type: 'refund-small' }, { key: 'OPS-6', type: 'chargeback' }];
const reply = 'Sure! {"claim":["OPS-5","OPS-6"],"actions":[{"ticket":"OPS-1","do":"resolve","note":"Kettle arrived damaged, refunded $45."},{"ticket":"OPS-5","do":"handover","to":"billing","note":"x"},{"ticket":"OPS-5","do":"ask","to":"reviewer","note":"Third refund this month for this customer?"}],"say":"Taking OPS-5."}';
const d = parseDecision(reply, { agent, held, pool: poolT, team });
assert.deepEqual(d.claim, ['OPS-5'], 'chargeback is not its skill');
assert.deepEqual(d.actions.map((a) => a.do), ['resolve', 'ask'], 'handover to billing dropped: billing has no refund skill');
assert.equal(d.say, 'Taking OPS-5.');
assert.equal(parseDecision('not json', { agent, held, pool: poolT, team }).parsed, false);
assert.ok(buildPrompt({ agent, held, pool: poolT, inbox: [], team }).length === 2);

// Demo tickets: a mix of types.
const types = Array.from({ length: 10 }, (_, i) => demoTicket(100 + i).type);
assert.deepEqual([...new Set(types)].sort(), ['billing-fix', 'chargeback', 'refund-large', 'refund-small']);
// With model A down, no live agent takes small refunds, so all 6 need people (the Overflow agent takes them one at a time when connected).
const smalls = Array.from({ length: 6 }, (_, i) => ({ key: `OPS-${20 + i}`, type: 'refund-small' }));
assert.equal(peopleNeeded(smalls, team, down, {}).length, 6);
assert.equal(peopleNeeded(smalls, team, {}, {}).length, 0, 'healthy team: 3 + 3 + 2 spare');
const shares = sharePool(smalls, team.filter((a) => a.capacity > 0 && a.enabled), 2);
assert.deepEqual(shares['refund-1'].map((t) => t.key), ['OPS-20', 'OPS-21']);
assert.deepEqual(shares['refund-2'].map((t) => t.key), ['OPS-22', 'OPS-23']);
// The reviewer checks big decisions; nobody else can review, and only tickets that are waiting.
const reviewer = team.find((a) => a.id === 'reviewer');
const waiting = [{ key: 'OPS-40', decision: 'Approve $420 refund', by: 'Disputes agent' }];
const rv = parseDecision(JSON.stringify({ actions: [{ ticket: 'OPS-40', do: 'review', verdict: 'send-back', note: 'Amount does not match.' }, { ticket: 'OPS-41', do: 'review', verdict: 'approve' }] }), { agent: reviewer, held: [], pool: [], team, reviews: waiting });
assert.deepEqual(rv.actions.map((a) => `${a.ticket}:${a.verdict}`), ['OPS-40:send-back']);
const notRv = parseDecision(JSON.stringify({ actions: [{ ticket: 'OPS-40', do: 'review', verdict: 'approve' }] }), { agent: team.find((a) => a.id === 'disputes'), held: [], pool: [], team, reviews: waiting });
assert.equal(notRv.actions.length, 0, 'only the reviewer reviews');
assert.ok(buildPrompt({ agent: reviewer, held: [], pool: [], inbox: [], team, reviews: waiting })[1].content.includes('toReview'));
assert.ok(buildPrompt({ agent: team[0], held: [], pool: [], inbox: [], team })[0].content.includes('the note IS your decision'));
// Simple rules: same shape as an AI answer, and they pass the same checks.
const disputes = team.find((a) => a.id === 'disputes');
const rd = ruleDecision({ agent: disputes, held: [{ key: 'OPS-50', type: 'refund-large', amount: 420, summary: 'Refund request #50: sofa, arrived damaged' }], pool: [{ key: 'OPS-51', type: 'chargeback', amount: 90 }, { key: 'OPS-52', type: 'billing-fix', amount: 30 }] });
assert.deepEqual(rd.claim, ['OPS-51'], 'only claims what it has the skill for, within its limit');
assert.ok(rd.actions[0].note.startsWith('Approve $420 refund: sofa, arrived damaged'));
const checked = parseDecision(JSON.stringify(rd), { agent: disputes, held: [{ key: 'OPS-50', type: 'refund-large' }], pool: [{ key: 'OPS-51', type: 'chargeback' }], team });
assert.equal(checked.actions.length, 1);
const rv2 = ruleDecision({ agent: reviewer, reviews: [{ key: 'OPS-60', decision: 'Approve $720 refund' }, { key: 'OPS-61', decision: 'Approve $250 refund' }] });
assert.deepEqual(rv2.actions.map((a) => a.verdict), ['send-back', 'approve']);
console.log('mesh tests passed');
