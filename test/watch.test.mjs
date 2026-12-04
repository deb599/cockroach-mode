import assert from 'node:assert/strict';
import { DEFAULT_REGISTRY, agentStatuses, nextMode, handoversFromChangelog, registryWarnings, linkKey } from '../src/watch.js';

const registry = DEFAULT_REGISTRY;
const min = 60 * 1000;
const now = Date.parse('2026-11-30T09:20:00Z');

// Refund handed work to billing 2 minutes ago: alive.
let s = agentStatuses({ registry, links: { [linkKey('refund', 'billing')]: now - 2 * min }, lastActive: { billing: now - 1 * min }, queueCounts: { refund: 30, billing: 2 }, now, quietMinutes: 10 });
assert.equal(s.refund.state, 'alive');
assert.equal(s.billing.state, 'alive');

// Refund's last handover was 18 minutes ago and work is waiting: silent, billing worries.
s = agentStatuses({ registry, links: { [linkKey('refund', 'billing')]: now - 18 * min }, lastActive: { billing: now - 1 * min }, queueCounts: { refund: 30, billing: 0 }, now, quietMinutes: 10 });
assert.equal(s.refund.state, 'silent');
assert.deepEqual(s.billing.worriedAbout, ['refund']);
assert.equal(s.billing.state, 'idle');

// Nothing waiting means idle, not silent.
s = agentStatuses({ registry, links: {}, lastActive: {}, queueCounts: { refund: 0 }, now, quietMinutes: 10 });
assert.equal(s.refund.state, 'idle');

// Warning, then switch on after the grace period, unless the agent comes back.
const silent = { refund: { state: 'silent' }, billing: { state: 'idle' } };
let m = nextMode({ mode: { state: 'normal' }, statuses: silent, now, graceMinutes: 5 });
assert.equal(m.mode.state, 'warning');
assert.equal(m.activate, null);
m = nextMode({ mode: m.mode, statuses: silent, now: now + 6 * min, graceMinutes: 5 });
assert.equal(m.activate, 'refund');
const back = nextMode({ mode: { state: 'warning', agentId: 'refund', switchAt: now + 5 * min }, statuses: { refund: { state: 'alive' } }, now, graceMinutes: 5 });
assert.equal(back.mode.state, 'normal');

// Changelog label change queue-refund -> queue-billing is a handover.
assert.deepEqual(handoversFromChangelog([{ field: 'labels', fromString: 'queue-refund', toString: 'queue-billing' }], registry), ['refund>billing']);
assert.deepEqual(handoversFromChangelog([{ field: 'status', fromString: 'To Do', toString: 'Done' }], registry), []);

assert.equal(registryWarnings(registry).length, 3);
console.log('all watchdog tests passed');

// Agent-to-agent check
{
  const { neighbourAlarms, DEFAULT_REGISTRY } = await import('../src/watch.js');
  const reg = DEFAULT_REGISTRY.map((a) => ({ ...a }));
  const now = Date.now();
  const fresh = { 'refund>billing': now - 2 * 60000 };
  const stale = { 'refund>billing': now - 30 * 60000 };
  const assert = (await import('node:assert/strict')).default;
  assert.equal(neighbourAlarms({ registry: reg, links: fresh, queueCounts: { refund: 5 }, now, quietMinutes: 10 }).length, 0);
  const a = neighbourAlarms({ registry: reg, links: stale, queueCounts: { refund: 5 }, now, quietMinutes: 10 });
  assert.deepEqual(a.map((x) => [x.raisedBy, x.about, x.minutesQuiet, x.waiting]), [['billing', 'refund', 30, 5]]);
  assert.equal(neighbourAlarms({ registry: reg, links: stale, queueCounts: { refund: 0 }, now, quietMinutes: 10 }).length, 0);
  const off = reg.map((x) => (x.id === 'refund' ? { ...x, enabled: false } : x));
  assert.equal(neighbourAlarms({ registry: off, links: fresh, queueCounts: { refund: 5 }, now, quietMinutes: 10 }).length, 0);
  assert.equal(neighbourAlarms({ registry: off, links: fresh, queueCounts: { refund: 5 }, now, quietMinutes: 10, instant: true }).length, 1);
  const billingOff = reg.map((x) => (x.id === 'billing' ? { ...x, enabled: false } : x));
  assert.equal(neighbourAlarms({ registry: billingOff, links: stale, queueCounts: { refund: 5 }, now, quietMinutes: 10 }).length, 0);
  console.log('agent-to-agent check tests passed');
}
