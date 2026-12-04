import React, { useEffect, useState } from 'react';
import ForgeReconciler, { Stack, Inline, Text, Strong, Button, SectionMessage, Spinner } from '@forge/react';
import { invoke } from '@forge/bridge';

const time = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

// The ticket's own story: who claimed it, who froze, who released it, who it went to and why.
function Story({ story }) {
  if (!story || !story.length) return null;
  return (
    <Stack space="space.050">
      <Text><Strong>This ticket's story</Strong></Text>
      {story.map((e, n) => (
        <Text key={n}>
          {time(e.at)} · {e.who}: {e.text}
        </Text>
      ))}
    </Stack>
  );
}

// Who actioned it: the first thing a reader of the ticket wants to know.
function Who({ a }) {
  if (!a) return null;
  const since = a.since ? ` since ${time(a.since)}` : '';
  if (a.state === 'pool') return <Text>Waiting in the pool. The first free agent with the right skill takes it.</Text>;
  if (a.state === 'review') return <Text><Strong>Waiting for:</Strong> Reviewer agent (AI) to check the decision</Text>;
  return (
    <Stack space="space.050">
      <Text><Strong>{a.state === 'done' ? 'Actioned by:' : 'Being worked by:'}</Strong> {a.who}{since}</Text>
      {a.decision && <Text><Strong>Decision:</Strong> {a.decision}</Text>}
      {a.reviewed && <Text><Strong>Checked by:</Strong> {a.reviewed}</Text>}
      {a.waiting && <Text><Strong>Waiting for:</Strong> Reviewer agent (AI) to check it</Text>}
    </Stack>
  );
}

function App() {
  const [banner, setBanner] = useState(null);
  const [busy, setBusy] = useState(false);
  const finish = async () => {
    setBusy(true);
    await invoke('finishTicket');
    setBanner(await invoke('getBanner'));
    setBusy(false);
  };
  useEffect(() => {
    invoke('getBanner').then(setBanner);
  }, []);
  if (!banner) return <Spinner />;
  if (!banner.on) {
    return (
      <Stack space="space.200">
        <Who a={banner.actioned} />
        <Story story={banner.story} />
        {!banner.actioned && !(banner.story && banner.story.length) && <Text>No agent has touched this ticket yet.</Text>}
      </Stack>
    );
  }
  if (banner.finished) {
    return (
      <Stack space="space.200">
        <SectionMessage appearance="success" title="Done">
          <Text>Next time, Cockroach Mode knows you can do this kind of work.</Text>
        </SectionMessage>
        <Who a={banner.actioned} />
        <Story story={banner.story} />
      </Stack>
    );
  }
  return (
    <SectionMessage appearance="warning" title="Cockroach Mode: this ticket is yours">
      <Stack space="space.100">
        <Text>{banner.why ? `Chosen because ${banner.why}. ` : ''}Steps:</Text>
        {banner.steps.map((s, n) => (
          <Text key={n}>{n + 1}. {s}</Text>
        ))}
        <Inline>
          <Button appearance="primary" isDisabled={busy} onClick={finish}>
            Done: I've finished this ticket
          </Button>
        </Inline>
        <Story story={banner.story} />
      </Stack>
    </SectionMessage>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
