import React, { useEffect, useState } from 'react';
import ForgeReconciler, { Stack, Inline, Heading, Text, Strong, Button, Lozenge, SectionMessage, Spinner, UserPicker, DynamicTable } from '@forge/react';
import { invoke } from '@forge/bridge';

const STATE_LOOK = { working: 'success', idle: 'default', down: 'removed', frozen: 'removed' };

function App() {
  const [s, setS] = useState(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  const [checking, setChecking] = useState(false);
  const load = async () => {
    const st = await invoke('getState');
    setS(st);
    return st;
  };
  useEffect(() => {
    // Look people up in the Teamwork Graph by itself the first time, so nobody sees "not checked".
    load().then(async (st) => {
      if (st && !st.needsSetup && !st.context) {
        setChecking(true);
        try {
          await invoke('refreshContext', { force: true });
        } catch (e) {
          // shown as not checked; the button still works
        }
        await load();
        setChecking(false);
      }
    });
  }, []);
  const act = async (name, payload, done) => {
    setBusy(true);
    setMsg(null);
    try {
      const r = await invoke(name, payload);
      if (done) setMsg(done(r));
    } catch (e) {
      setMsg(`Error: ${e.message || e}`);
    }
    await load();
    setBusy(false);
  };
  if (!s) return <Spinner />;

  if (s.needsSetup) {
    return (
      <Stack space="space.200">
        <Heading size="small">Set up Cockroach Mode</Heading>
        <Text>
          Cockroach Mode runs a team of AI agents on the tickets in one space, and makes sure the work still gets done when an AI model stops answering. Use this
          space for it? Agents will work tickets labelled pool here; nothing else in the space is touched.
        </Text>
        <Inline>
          <Button appearance="primary" isDisabled={busy || !s.here} onClick={() => act('useThisSpace', {}, (r) => (r.error ? r.error : `Cockroach Mode now runs in ${r.projectKey}.`))}>
            {s.here ? `Use this space (${s.here.key})` : 'Open this from a space tab'}
          </Button>
        </Inline>
      </Stack>
    );
  }
  const ctx = s.context;
  const sameSpace = !s.here || s.here.key === s.config.projectKey;

  const demoLeft = Math.max(0, Math.round((s.demo.until - s.now) / 60000));
  const reg = Object.fromEntries(s.registry.map((a) => [a.id, a]));
  const missing = s.team.filter((a) => a.enabled && (!a.hasOwner || !a.hasUnderstudy));
  const rows = s.team.map((a) => ({
    key: a.id,
    cells: [
      { key: 'n', content: <Text><Strong>{a.name}</Strong></Text> },
      { key: 'm', content: <Text>{`Model ${a.model}`}</Text> },
      { key: 'k', content: <Text>{a.skills.map((k) => s.types[k] || (k === 'review' ? 'Checks big decisions (refunds $200+, chargebacks)' : k === 'invoice' ? 'Chasing unpaid invoices' : k)).join(', ')}</Text> },
      { key: 's', content: <Lozenge appearance={a.enabled ? STATE_LOOK[a.state] : 'default'}>{a.enabled ? a.state : 'off'}</Lozenge> },
      { key: 'o', content: <UserPicker label="Owner" name={`o-${a.id}`} defaultValue={reg[a.id].ownerAccountId || undefined} onChange={(u) => act('saveRegistry', { agentId: a.id, ownerAccountId: u?.id || null })} /> },
      { key: 'u', content: <UserPicker label="Understudy" name={`u-${a.id}`} defaultValue={reg[a.id].understudyAccountId || undefined} onChange={(u) => act('saveRegistry', { agentId: a.id, understudyAccountId: u?.id || null })} /> },
    ],
  }));

  return (
    <Stack space="space.300">
      <Text>
        Set up the agent team here. To watch it work, open Apps, then Cockroach Mode network, and click ▶ Start agents.
      </Text>
      {msg && <SectionMessage appearance="information"><Text>{msg}</Text></SectionMessage>}
      {!sameSpace && (
        <SectionMessage appearance="warning" title={`Cockroach Mode runs in ${s.config.projectKey}, not this space`}>
          <Inline>
            <Button isDisabled={busy} onClick={() => act('useThisSpace', {}, (r) => `Cockroach Mode now runs in ${r.projectKey}.`)}>Move it to this space</Button>
          </Inline>
        </SectionMessage>
      )}

      <Heading size="small">Who covers when the agents can't</Heading>
      <Text>
        {ctx
          ? `Context from ${ctx.source === 'Teamwork Graph' ? `Teamwork Graph (what ${ctx.checked} people who can be assigned here have worked on, across all their spaces)` : `Jira history and the named understudies (the Teamwork Graph had no answer${ctx.checked === 0 ? ': nobody can be assigned in this space' : ctx.error ? `: ${ctx.error}` : ''})`}, ${new Date(ctx.at).toLocaleString()}.`
          : checking
            ? 'Checking the Teamwork Graph for who has done this work before…'
            : 'Nobody found yet. Work goes to the agent\'s understudy, or to you.'}
      </Text>
      {ctx &&
        Object.entries(ctx.top || {}).map(([t, list]) => (
          <Text key={t}>• {s.types[t]}: {list.map((p) => `${p.name} (${p.n})`).join(', ')}</Text>
        ))}
      <Text>If no one has done the work before, it goes to the agent's named understudy, else to the person who set Cockroach Mode up.</Text>
      <Inline>
        <Button appearance="default" isDisabled={busy} onClick={() => act('refreshContext', { force: true }, (r) => (r ? `Checked ${r.checked} people in the Teamwork Graph.` : 'Set up first.'))}>
          Check the Teamwork Graph now
        </Button>
      </Inline>

      <SectionMessage appearance={demoLeft ? 'success' : 'information'} title={demoLeft ? `Demo running: ${demoLeft} min left` : 'Demo paused'}>
        <Stack space="space.100">
          <Text>
            The agents only call the AI while a demo runs, so nothing is spent when idle. A demo starts by itself when you use the buttons on Apps, then Cockroach Mode network, so you don't need to start one here. AI decisions today: {s.aiCallsToday} of {s.aiCap}.
            {s.models.A ? ` Model A: ${s.models.A}. Model B: ${s.models.B}.` : ''}
          </Text>
          <Inline space="space.100">
            {demoLeft ? (
              <Button isDisabled={busy} onClick={() => act('stopDemo')}>Pause the agents</Button>
            ) : (
              <Button appearance="subtle" isDisabled={busy} onClick={() => act('startDemo', {}, () => 'Demo started for 5 minutes.')}>Start a 5-minute demo</Button>
            )}
          </Inline>
        </Stack>
      </SectionMessage>

      <Heading size="small">The team</Heading>
      {missing.length > 0 && <Text>Optional: name an owner and an understudy for each agent. Without one, its work goes to whoever has done it before, or to you.</Text>}
      <DynamicTable
        head={{ cells: ['Agent', 'Model', 'Skills', 'State', 'Owner', 'Understudy'].map((c) => ({ key: c, content: c })) }}
        rows={rows}
      />

      <Heading size="small">Outside agents (MCP)</Heading>
      {(() => {
        const ext = (s.registry || []).find((a) => a.external);
        const allowed = !ext || ext.allowed !== false;
        return (
          <Stack space="space.100">
            <Text>
              {allowed
                ? 'Allowed. AI agents outside Atlassian (Claude, Cursor, any MCP client) can join this team as the Overflow agent and work small refunds and billing fixes. If one goes quiet for 3 minutes, its tickets go back to the team.'
                : 'Switched off. AI agents outside Atlassian cannot join this team.'}
            </Text>
            <Text>A site admin also has to allow the app's tools for outside AI clients in Atlassian Administration, under Apps, Sites, Connected apps.</Text>
            <Inline>
              <Button appearance={allowed ? 'subtle' : 'primary'} isDisabled={busy} onClick={() => act('setOutsideAllowed', { allowed: !allowed }, () => (allowed ? 'Outside agents switched off. Anything they held went back to the team.' : 'Outside agents allowed.'))}>
                {allowed ? 'Switch off outside agents' : 'Allow outside agents'}
              </Button>
            </Inline>
          </Stack>
        );
      })()}

      <Heading size="small">Survival guides</Heading>
      <Text>People covering an agent's tickets follow its guide. Ask the Survival Guide Writer in Rovo: "Write a survival guide for refund-1".</Text>
      {['refund-1', 'billing', 'disputes'].map((id) => {
        const g = s.guides[id];
        const name = reg[id]?.name || id;
        return (
          <Stack key={id} space="space.050">
            <Inline space="space.100" alignBlock="center">
              <Text><Strong>{name}</Strong></Text>
              <Lozenge appearance={g ? (g.approved ? 'success' : 'new') : 'default'}>{g ? (g.approved ? 'approved' : 'draft') : 'standard checklist'}</Lozenge>
            </Inline>
            {g && g.steps.map((x, n) => <Text key={n}>{n + 1}. {x}</Text>)}
            <Inline space="space.100">
              {g && !g.approved && <Button isDisabled={busy} onClick={() => act('approveGuide', { agentId: id })}>Approve as owner</Button>}
              {!g && <Button appearance="subtle" isDisabled={busy} onClick={() => act('draftGuidePlain', { agentId: id })}>Write a basic guide without AI</Button>}
            </Inline>
          </Stack>
        );
      })}

      {s.handbacks.length > 0 && <Heading size="small">Past outages</Heading>}
      {s.handbacks.map((h) => (
        <Text key={h.since}>
          Model {h.model || '?'}: covered by agents {h.agentsCovered || 0} times; people finished {h.humanDone}; {h.returned} went back to the pool.
          {h.firstHumanAt && h.quietSince ? ` Time to human: ${Math.round((h.firstHumanAt - h.quietSince) / 60000)} min.` : ''} Stuck points: {h.stuck.length}.
        </Text>
      ))}
    </Stack>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
