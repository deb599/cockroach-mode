// Pure watchdog logic: agents vouch for each other through handovers. No AI, no Forge imports.

export const DEFAULT_REGISTRY = [
  {
    id: 'refund',
    name: 'Refund agent',
    label: 'queue-refund',
    handsTo: 'billing',
    action: 'Checked the order and approved the refund.',
    enabled: true,
    ownerAccountId: null,
    understudyAccountId: null,
  },
  {
    id: 'billing',
    name: 'Billing agent',
    label: 'queue-billing',
    handsTo: null,
    action: 'Posted the refund to the customer account.',
    enabled: true,
    ownerAccountId: null,
    understudyAccountId: null,
  },
  {
    id: 'ghost',
    name: 'Invoice chaser',
    label: 'queue-invoices',
    handsTo: null,
    action: 'Sent an invoice reminder.',
    enabled: false,
    ownerAccountId: null,
    understudyAccountId: null,
  },
];

export const DEFAULT_CHECKLIST = [
  'Open the order and check the amount matches the request.',
  'Check the refund policy for the order date.',
  'Approve or decline the refund in the payments tool.',
  'Comment what you did on this ticket.',
  'Move the ticket to queue-billing.',
];

export const linkKey = (from, to) => `${from}>${to}`;

// Who is alive? An agent that hands work on is vouched for by each handover its neighbour receives.
// An agent at the end of the line is vouched for by its own last activity.
// statuses: { [agentId]: { state: 'alive'|'idle'|'silent'|'off', worriedAbout: [ids], lastSeen } }
export function agentStatuses({ registry, links, lastActive, queueCounts, now, quietMinutes }) {
  const quietMs = quietMinutes * 60 * 1000;
  const out = {};
  for (const a of registry) out[a.id] = { state: 'idle', worriedAbout: [], lastSeen: null };
  for (const a of registry) {
    if (a.ghost === true) continue;
    const last = a.handsTo ? links[linkKey(a.id, a.handsTo)] : lastActive[a.id];
    out[a.id].lastSeen = last || null;
    const waiting = (queueCounts[a.id] || 0) > 0;
    if (!waiting) out[a.id].state = 'idle';
    else if (last && now - last <= quietMs) out[a.id].state = 'alive';
    else out[a.id].state = 'silent';
    if (out[a.id].state === 'silent' && a.handsTo && out[a.handsTo]) out[a.handsTo].worriedAbout.push(a.id);
  }
  return out;
}

// Warning first, then switch on. mode.state: 'normal' | 'warning' | 'on'
// Returns { mode, activate: agentId | null }
export function nextMode({ mode, statuses, now, graceMinutes }) {
  const silent = Object.entries(statuses).find(([, s]) => s.state === 'silent');
  if (mode.state === 'on') return { mode, activate: null };
  if (mode.state === 'normal') {
    if (!silent) return { mode, activate: null };
    return {
      mode: { state: 'warning', agentId: silent[0], warnedAt: now, switchAt: now + graceMinutes * 60 * 1000 },
      activate: null,
    };
  }
  // warning
  const stillSilent = statuses[mode.agentId]?.state === 'silent';
  if (!stillSilent) return { mode: { state: 'normal' }, activate: null };
  if (now >= mode.switchAt) return { mode, activate: mode.agentId };
  return { mode, activate: null };
}

// Read a Jira changelog and return handovers it shows, e.g. queue-refund -> queue-billing.
export function handoversFromChangelog(items, registry) {
  const byLabel = Object.fromEntries(registry.map((a) => [a.label, a.id]));
  const found = [];
  for (const item of items || []) {
    if (item.field !== 'labels') continue;
    const from = String(item.fromString || '').split(/\s+/).map((l) => byLabel[l]).filter(Boolean);
    const to = String(item.toString || '').split(/\s+/).map((l) => byLabel[l]).filter(Boolean);
    for (const f of from) for (const t of to) if (f !== t) found.push(linkKey(f, t));
  }
  return found;
}

// Registry warnings: an agent with no owner or no understudy is a ghost risk.
export function registryWarnings(registry) {
  return registry
    .filter((a) => !a.ownerAccountId || !a.understudyAccountId)
    .map((a) => ({ id: a.id, missing: [!a.ownerAccountId && 'owner', !a.understudyAccountId && 'understudy'].filter(Boolean) }));
}

// Agent-to-agent check: each working agent checks the agents that hand work to it.
// If its sender's handovers have gone quiet while the sender has work waiting, the receiver raises the alarm.
// instant: true (the "check now" button) treats a switched-off sender with work waiting as quiet at once.
// Returns [{ raisedBy, about, minutesQuiet, waiting }]
export function neighbourAlarms({ registry, links, queueCounts, now, quietMinutes, instant = false }) {
  const quietMs = quietMinutes * 60 * 1000;
  const alarms = [];
  for (const receiver of registry) {
    if (!receiver.enabled) continue;
    for (const sender of registry.filter((a) => a.handsTo === receiver.id)) {
      const waiting = queueCounts[sender.id] || 0;
      if (!waiting) continue;
      const last = links[linkKey(sender.id, receiver.id)];
      const quiet = !last || now - last > quietMs || (instant && !sender.enabled);
      if (!quiet) continue;
      alarms.push({
        raisedBy: receiver.id,
        about: sender.id,
        minutesQuiet: last ? Math.max(0, Math.round((now - last) / 60000)) : null,
        waiting,
      });
    }
  }
  return alarms;
}
