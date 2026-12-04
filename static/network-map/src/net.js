import { invoke, router } from '@forge/bridge';

const NS = 'http://www.w3.org/2000/svg';
const W = 1200, H = 540;
const POS = {
  pool: { x: 110, y: 260 },
  'refund-1': { x: 430, y: 150 },
  'refund-2': { x: 430, y: 290 },
  ghost: { x: 430, y: 420 },
  billing: { x: 770, y: 120 },
  disputes: { x: 770, y: 260 },
  reviewer: { x: 770, y: 400 },
  done: { x: 1090, y: 260 },
  human: { x: 200, y: 450 },
  outside: { x: 600, y: 430 },
};
const MODEL_BOX = { A: { x: 340, y: 70, w: 180, h: 455 }, B: { x: 680, y: 40, w: 180, h: 455 } };
const OUTSIDE_BOX = { x: 532, y: 345, w: 136, h: 175 };

let s = null;
let busy = false;
let message = null;
let messageAt = 0;
let auto = true;
let lastKey = '';
let lastRender = 0;
let seenTalkAt = 0;
let lastAutoRound = 0;
let spaces = null;
let picked = '';
let changingSpace = false;
const app = document.getElementById('app');

const fmt = (ms) => (ms ? new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' }) : '—');
const dur = (ms) => {
  const sec = Math.max(0, Math.round(ms / 1000));
  return sec < 90 ? `${sec} s` : `${Math.round(sec / 60)} min`;
};
function el(tag, attrs = {}, text) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'onclick') e.onclick = v;
    else if (v !== false && v !== null && v !== undefined) e.setAttribute(k, v === true ? '' : v);
  }
  if (text !== undefined) e.textContent = text;
  return e;
}
function svg(tag, attrs = {}, text) {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (text !== undefined) e.textContent = text;
  return e;
}
const nameOf = (id) => {
  if (id === 'human') return s?.mode?.names ? Object.values(s.mode.names).join(', ') || 'People' : 'People';
  if (id === 'cockroach') return 'Cockroach Mode';
  if (id === 'everyone') return 'everyone';
  if (id === 'pool') return 'the pool';
  if (id === 'done') return 'done';
  return (s.team.find((a) => a.id === id) || {}).name || id;
};

async function load() {
  try {
    const d = await invoke('getNetwork');
    if (localPlay !== undefined) d.play = localPlay;
    else localPlay = d.play || null;
    const key = JSON.stringify({ ...d, now: 0, demo: { on: d.demo.until > d.now } });
    s = d;
    if (key !== lastKey || Date.now() - lastRender > 20000) {
      lastKey = key;
      lastRender = Date.now();
      render();
    }
    // Agents work on their own while the demo runs: one round about every 25 s.
    if (s.play && s.play.on && !s.play.paused && !busy) await playStep();
    const demoOn = s.demo.until > s.now;
    const eventful = Object.keys(s.simulated || {}).length || Object.keys(s.stuckAgents || {}).length || Object.keys(s.downModels || {}).length || s.mode.state !== 'normal';
    const playing = s.play && s.play.on;
    if (s.play && s.play.paused) auto = false;
    const gap = playing ? 5000 : eventful ? 7000 : 15000;
    if (auto && !s.stopped && demoOn && !busy && !s.roundRunning && Date.now() - lastAutoRound > gap) {
      lastAutoRound = Date.now();
      invoke('runRound', {}).catch(() => {});
    }
  } catch (e) {
    message = `Could not load: ${e.message || e}`;
    render();
  }
  setTimeout(load, 3000);
}

// Stop or start the whole flow (rounds, the background timer, the demo).
async function setRunning(on) {
  auto = on;
  s.stopped = !on;
  if (!on) {
    localPlay = null;
    s.play = null;
  }
  message = on ? 'Agents running.' : 'Stopped. No agent takes a turn until you start them again.';
  messageAt = Date.now();
  render();
  await invoke('setRunning', { on }).catch((e) => { message = `Error: ${e?.message || e}`; messageAt = Date.now(); render(); });
}

async function freshTake() {
  busy = true;
  message = 'Clearing the last run…';
  messageAt = Date.now();
  render();
  let total = 0;
  localPlay = null;
  s.play = null;
  try {
    for (let i = 0; i < 40; i++) {
      const r = await invoke('freshTake', {});
      total += r?.cleared || 0;
      message = `Clearing the last run… ${total} tickets moved out so far.`;
      messageAt = Date.now();
      render();
      if (!r?.more) break;
    }
    auto = true;
    s.stopped = false;
    localPlay = null;
    message = `Fresh take: ${total} old tickets moved out of the demo. Ready to record.`;
  } catch (e) {
    message = `Error: ${e.message || e}`;
  }
  messageAt = Date.now();
  busy = false;
  lastKey = '';
  seenTalkAt = Date.now();
}

async function act(name, payload, after) {
  busy = true;
  message = null;
  render();
  try {
    const r = await invoke(name, payload);
    if (after) {
      message = after(r);
      messageAt = Date.now();
    }
  } catch (e) {
    message = `Error: ${e.message || e}`;
  }
  busy = false;
  lastKey = '';
}

function drawMap(box) {
  const map = svg('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': 'Live map of the agent team' });
  const down = s.downModels || {};
  const on = s.mode.state === 'on';
  const stuckMap = s.stuckAgents || {};
  const defs = svg('defs');
  defs.innerHTML = '<radialGradient id="bg" cx="50%" cy="45%" r="75%"><stop offset="0%" stop-color="#1B2638"/><stop offset="100%" stop-color="#0B1220"/></radialGradient>'
    + '<filter id="glow" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="6" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>';
  map.appendChild(defs);
  map.appendChild(svg('rect', { x: 0, y: 0, width: W, height: H, fill: 'url(#bg)' }));

  // Model groups: a soft panel per AI model; red and dashed when it is down.
  for (const [m, bx] of Object.entries(MODEL_BOX)) {
    const isDown = Boolean(down[m]);
    map.appendChild(svg('rect', { x: bx.x, y: bx.y, width: bx.w, height: bx.h, rx: 22, fill: isDown ? 'rgba(201,55,44,0.16)' : 'rgba(255,255,255,0.035)', stroke: isDown ? '#F87168' : 'rgba(255,255,255,0.10)', 'stroke-width': 2, 'stroke-dasharray': isDown ? '10 8' : '' }));
    map.appendChild(svg('text', { x: bx.x + bx.w / 2, y: bx.y + 30, 'text-anchor': 'middle', fill: isDown ? '#F87168' : '#8C9BAB', 'font-size': 16, 'font-weight': 700, 'letter-spacing': 1 }, `MODEL ${m}${isDown ? ' · DOWN' : ''}`));
  }

  // The outside agent's box: an AI from outside Atlassian, joined over MCP.
  const ext = s.team.find((a) => a.external);
  if (ext) {
    const ob = OUTSIDE_BOX;
    map.appendChild(svg('rect', { x: ob.x, y: ob.y, width: ob.w, height: ob.h, rx: 18, fill: 'rgba(143,184,246,0.06)', stroke: 'rgba(143,184,246,0.35)', 'stroke-width': 2, 'stroke-dasharray': '4 6' }));
    map.appendChild(svg('text', { x: ob.x + ob.w / 2, y: ob.y + 24, 'text-anchor': 'middle', fill: '#8FB8F6', 'font-size': 13, 'font-weight': 700, 'letter-spacing': 1 }, 'OVERFLOW · MCP'));
    map.appendChild(svg('text', { x: ob.x + ob.w / 2, y: ob.y + 42, 'text-anchor': 'middle', fill: '#CCE0FF', 'font-size': 12, 'font-weight': 600 }, 'small tickets only'));
  }

  // Routes: gentle curves, bright only where work is flowing now.
  const curve = (p, q) => {
    const mx = (p.x + q.x) / 2;
    return `M${p.x},${p.y} C${mx},${p.y} ${mx},${q.y} ${q.x},${q.y}`;
  };
  const stateOf = (a) => (!a.enabled ? 'off' : stuckMap[a.id] ? 'stuck' : a.state);
  for (const a of s.team) {
    if (!POS[a.id] || a.id === 'ghost' || (a.external && !a.enabled)) continue;
    const active = stateOf(a) === 'working';
    const style = { fill: 'none', stroke: active ? 'rgba(75,206,151,0.55)' : 'rgba(255,255,255,0.07)', 'stroke-width': active ? 3 : 2 };
    if (a.id !== 'reviewer') map.appendChild(svg('path', { d: curve(POS.pool, POS[a.id]), ...style }));
    map.appendChild(svg('path', { d: curve(POS[a.id], POS.done), ...style }));
  }
  if (on) {
    map.appendChild(svg('path', { d: curve(POS.pool, POS.human), fill: 'none', stroke: '#8FB8F6', 'stroke-width': 4 }));
    // The person's route runs along the bottom edge, so it never looks like it passes through an agent.
    map.appendChild(svg('path', { d: `M${POS.human.x},${POS.human.y + 30} Q${POS.human.x},${H - 8} ${POS.human.x + 120},${H - 8} L${POS.done.x - 140},${H - 8} Q${POS.done.x},${H - 8} ${POS.done.x},${POS.done.y + 40}`, fill: 'none', stroke: '#8FB8F6', 'stroke-width': 4 }));
  }

  const arc = (p, q, bend = 46) => {
    const mx = (p.x + q.x) / 2, my = (p.y + q.y) / 2;
    const dx = q.x - p.x, dy = q.y - p.y, len = Math.hypot(dx, dy) || 1;
    return `M${p.x},${p.y} Q${mx - (dy / len) * bend},${my + (dx / len) * bend} ${q.x},${q.y}`;
  };

  const label = (p, t, sub, color = '#E6EDF5', dy = 58) => {
    map.appendChild(svg('text', { x: p.x, y: p.y + dy, 'text-anchor': 'middle', fill: color, 'font-size': 17, 'font-weight': 600 }, t));
    if (sub) map.appendChild(svg('text', { x: p.x, y: p.y + dy + 20, 'text-anchor': 'middle', fill: '#9FADBC', 'font-size': 14 }, sub));
  };

  // Pool and Resolved.
  map.appendChild(svg('circle', { cx: POS.pool.x, cy: POS.pool.y, r: 42, fill: '#F7F8F9' }));
  map.appendChild(svg('text', { x: POS.pool.x, y: POS.pool.y + 10, 'text-anchor': 'middle', fill: '#172B4D', 'font-size': 28, 'font-weight': 800 }, String(s.pool.total)));
  const SHORT = { 'refund-small': 'small', 'refund-large': 'large', chargeback: 'chargeback', 'billing-fix': 'billing' };
  label(POS.pool, 'Ticket pool', Object.entries(s.pool.byType).map(([t, n]) => `${n} ${SHORT[t] || t}`).join(' · ').slice(0, 30), '#E6EDF5', 66);
  map.appendChild(svg('circle', { cx: POS.done.x, cy: POS.done.y, r: 38, fill: '#22A06B', filter: 'url(#glow)' }));
  map.appendChild(svg('text', { x: POS.done.x, y: POS.done.y + 7, 'text-anchor': 'middle', fill: '#fff', 'font-size': 20, 'font-weight': 800 }, '✓'));
  label(POS.done, 'Resolved', null, '#E6EDF5', 62);

  // Agents: one clean disc each; colour says the state, a ring pulses when it just acted.
  const FILL = { working: '#4BCE97', idle: '#C7D1DB', down: '#44546F', frozen: '#F87168', stuck: '#F5CD47', off: '#2C3E5D' };
  const recent = new Set(s.talk.filter((m) => s.now - m.at < 12000).map((m) => m.from));
  for (const a of s.team) {
    const p = POS[a.id];
    if (!p) continue;
    const st = stateOf(a);
    // Pulse ring: this agent just acted (claimed, decided, asked or handed on) in the last 12 seconds.
    if (recent.has(a.id) && st !== 'down' && st !== 'off') map.appendChild(svg('circle', { cx: p.x, cy: p.y, r: 34, fill: 'none', stroke: FILL[st], 'stroke-width': 3, class: 'pulse' }));
    // The Overflow agent is an outside AI: a rounded square with a blue dashed ring and a plug, not a team disc.
    const glow = st === 'working' || st === 'stuck' || st === 'frozen' ? 'url(#glow)' : '';
    if (a.external) map.appendChild(svg('rect', { x: p.x - 38, y: p.y - 38, width: 76, height: 76, rx: 20, fill: 'none', stroke: '#8FB8F6', 'stroke-width': 2.5, 'stroke-dasharray': '6 5' }));
    const disc = a.external
      ? svg('rect', { x: p.x - 29, y: p.y - 29, width: 58, height: 58, rx: 14, fill: FILL[st] || '#C7D1DB', stroke: '#0B1220', 'stroke-width': 4, filter: glow })
      : svg('circle', { cx: p.x, cy: p.y, r: 30, fill: FILL[st] || '#C7D1DB', stroke: '#0B1220', 'stroke-width': 4, filter: glow });
    if (canToggle(a)) {
      disc.style.cursor = 'pointer';
      const t = svg('title', {}, (s.stuckAgents || {})[a.id] ? `Click to switch ${a.name} back on` : `Click to switch ${a.name} silent (simulated)`);
      disc.appendChild(t);
      disc.addEventListener('click', () => toggleAgent(a));
    }
    map.appendChild(disc);
    if (a.external) {
      const ink = st === 'off' || st === 'down' ? '#8C9BAB' : '#0B1220';
      map.appendChild(svg('path', { d: `M${p.x - 7},${p.y - 15} v8 M${p.x + 7},${p.y - 15} v8 M${p.x - 12},${p.y - 7} h24 v6 a12,12 0 0 1 -24,0 z M${p.x},${p.y + 11} v8`, fill: 'none', stroke: ink, 'stroke-width': 3, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'pointer-events': 'none' }));
    }
    if (a.held.length) {
      map.appendChild(svg('circle', { cx: p.x + 26, cy: p.y - 24, r: 14, fill: st === 'frozen' ? '#C9372C' : '#0C66E4', stroke: '#0B1220', 'stroke-width': 3 }));
      map.appendChild(svg('text', { x: p.x + 26, y: p.y - 19, 'text-anchor': 'middle', fill: '#fff', 'font-size': 14, 'font-weight': 700 }, String(a.held.length)));
    }
    const quietSec = a.external && a.enabled && a.lastSeen ? Math.round((s.now - a.lastSeen) / 1000) : 0;
    const sub = a.external && st === 'stuck' ? 'silent (switched off)' : a.external && a.enabled && quietSec > 15 && st !== 'stuck' ? `quiet ${quietSec} s${a.held.length ? ' · holding work' : ''}` : a.external && a.allowed === false ? 'switched off' : a.external && st === 'off' ? 'waiting to connect' : st === 'off' ? 'off' : st === 'stuck' ? 'switched off' : st === 'frozen' ? 'stopped' : st === 'down' ? 'down' : st === 'working' ? 'working' : 'ready';
    label(p, a.name, sub, st === 'frozen' ? '#F87168' : st === 'stuck' ? '#F5CD47' : '#E6EDF5', 54);
  }
  if (on) {
    map.appendChild(svg('circle', { cx: POS.human.x, cy: POS.human.y, r: 30, fill: '#8FB8F6', stroke: '#0B1220', 'stroke-width': 4, filter: 'url(#glow)' }));
    const names = Object.values(s.mode.names || {});
    // A person: head and shoulders, so it reads as a human at a glance.
    const hx = POS.human.x, hy = POS.human.y;
    map.appendChild(svg('circle', { cx: hx, cy: hy - 8, r: 9, fill: '#0B1220' }));
    map.appendChild(svg('path', { d: `M${hx - 17},${hy + 19} C${hx - 17},${hy + 4} ${hx - 9},${hy + 2} ${hx},${hy + 2} C${hx + 9},${hy + 2} ${hx + 17},${hy + 4} ${hx + 17},${hy + 19} Z`, fill: '#0B1220' }));
    map.appendChild(svg('text', { x: POS.human.x, y: POS.human.y + 50, 'text-anchor': 'middle', fill: '#CCE0FF', 'font-size': 16, 'font-weight': 600 }, `${names.join(', ') || 'Human'}`));
  }
  // The app watches the work, not the agents: every held ticket shows how long it has stood still.
  const allHeld = s.team.flatMap((a) => (a.heldInfo || []).map((h) => ({ ...h, agent: a })));
  const slow = allHeld.filter((h) => h.still >= 1).sort((x, y) => y.still - x.still);
  map.appendChild(svg('text', { x: 22, y: 30, fill: '#8C9BAB', 'font-size': 14, 'font-weight': 700, 'letter-spacing': 1 }, 'THE APP WATCHES EVERY HELD TICKET · NO AI COST'));
  map.appendChild(svg('text', { x: 22, y: 54, fill: slow.length ? '#F5CD47' : allHeld.length ? '#4BCE97' : '#C7D1DB', 'font-size': 18, 'font-weight': 600 },
    slow.length ? `${slow[0].key} (${slow[0].agent.name}) has not moved for ${slow[0].still} round${slow[0].still > 1 ? 's' : ''}. At 2 it goes back to the pool.`
      : allHeld.length ? `${allHeld.length} ticket${allHeld.length > 1 ? 's' : ''} held, all moving.` : 'No tickets held: nothing to watch.'));

  // A ticket that stood still for a round: amber pill beside its agent; when it goes back to the pool, red.
  const pillAt = (p, text, col, above = false) => {
    const w = text.length * 8.4 + 22;
    const x = above ? p.x - w / 2 : p.x + 40;
    const y = above ? OUTSIDE_BOX.y - 34 : p.y - 14;
    map.appendChild(svg('rect', { x, y, width: w, height: 28, rx: 14, fill: col }));
    map.appendChild(svg('text', { x: x + w / 2, y: y + 19, 'text-anchor': 'middle', fill: '#0B1220', 'font-size': 15, 'font-weight': 800 }, text));
  };

  for (const a of s.team) {
    if (!POS[a.id]) continue;
    const worst = Math.max(0, ...(a.heldInfo || []).map((h) => h.still));
    // A release shows for up to 45 s, but only until the agent does something again (then it is working fine).
    const rel = s.talk.find((m) => m.kind === 'release' && m.to === a.id && s.now - m.at < 45000);
    const actedSince = rel && s.talk.some((m) => m.from === a.id && m.at > rel.at);
    const released = Boolean(rel) && (!actedSince || Boolean((s.stuckAgents || {})[a.id]));
    if (released) pillAt(POS[a.id], a.external ? 'off · work to a person' : (s.stuckAgents || {})[a.id] ? 'off · work back to queue' : 'stuck · back to queue', '#F87168', a.external);
    else if (worst >= 1) pillAt(POS[a.id], `not moved: ${worst} round`, '#F5CD47', a.external);
  }
  // Overflow call: tickets the team has no free hands for wait for the Overflow agent (blue dashed line from the pool).
  const oc = s.overflowCall;
  if (oc && oc.keys && oc.keys.length && POS.outside) {
    map.appendChild(svg('path', { d: `M${POS.pool.x + 38},${POS.pool.y + 18} C${POS.pool.x + 140},378 ${POS.outside.x - 200},378 ${POS.outside.x - 110},378 S${POS.outside.x - 45},${POS.outside.y - 10} ${POS.outside.x - 30},${POS.outside.y}`, fill: 'none', stroke: '#8FB8F6', 'stroke-width': 3.5, 'stroke-dasharray': '10 7' }));
    const left = Math.max(0, Math.round(((oc.at || s.now) + (s.overflowWaitMs || 45000) - s.now) / 1000));
    const t = `overflow: ${oc.keys.length} small · ${left} s, then to a person`;
    const w = t.length * 8.4 + 22;
    const mid = { x: POS.pool.x + 200, y: 378 };
    map.appendChild(svg('rect', { x: mid.x - w / 2, y: mid.y - 15, width: w, height: 28, rx: 14, fill: '#8FB8F6' }));
    map.appendChild(svg('text', { x: mid.x, y: mid.y + 4, 'text-anchor': 'middle', fill: '#0B1220', 'font-size': 15, 'font-weight': 800 }, t));
  }
  const caught = s.talk.find((m) => m.kind === 'release' && s.now - m.at < 45000 && POS[m.to] && ((s.stuckAgents || {})[m.to] || !s.talk.some((x) => x.from === m.to && x.at > m.at)));
  if (caught) {
    const toPerson = (s.team.find((a) => a.id === caught.to) || {}).external && on;
    map.appendChild(svg('path', { d: arc(POS[caught.to], toPerson ? POS.human : POS.pool, -60), fill: 'none', stroke: toPerson ? '#8FB8F6' : '#F87168', 'stroke-width': 3.5, 'stroke-dasharray': '10 7' }));
  }

  const lights = svg('g');
  map.appendChild(lights);
  box.appendChild(map);

  // Moving lights for new events since the last draw. Each light travels along the same route that is drawn
  // on the map (queue → agent → resolved, queue → person, agent → agent), never in a straight line across it.
  // On the first draw nothing flies: old events are history, not news.
  const firstDraw = seenTalkAt === 0;
  const fresh = firstDraw ? [] : s.talk.filter((m) => m.at > seenTalkAt).reverse().slice(-6);
  seenTalkAt = Math.max(seenTalkAt, ...s.talk.map((m) => m.at), 1);
  const COLORS = { claim: '#BAF3DB', resolve: '#4BCE97', handover: '#8FB8F6', ask: '#F5CD47', reply: '#F5CD47', release: '#F87168', rewire: '#8FB8F6', human: '#CCE0FF' };
  const personRoute = `M${POS.human.x},${POS.human.y + 30} Q${POS.human.x},${H - 8} ${POS.human.x + 120},${H - 8} L${POS.done.x - 140},${H - 8} Q${POS.done.x},${H - 8} ${POS.done.x},${POS.done.y + 40}`;
  const routeFor = (m) => {
    const agent = POS[m.from];
    if (m.kind === 'claim') return agent && curve(POS.pool, agent);
    if (m.kind === 'resolve') return agent && curve(agent, POS.done);
    if (m.kind === 'rewire') return on && curve(POS.pool, POS.human);
    if (m.kind === 'human') return on && personRoute;
    if (m.kind === 'release') {
      const who = POS[m.to] || agent;
      if (!who) return null;
      const ext = (s.team.find((x) => x.id === m.to) || {}).external;
      return ext && on ? arc(who, POS.human, -60) : curve(who, POS.pool);
    }
    if (['ask', 'reply', 'handover'].includes(m.kind)) return agent && POS[m.to] && arc(agent, POS[m.to]);
    return null; // remarks and arrivals: no light
  };
  fresh.forEach((m, i) => {
    const d = routeFor(m);
    if (!d || !COLORS[m.kind]) return;
    setTimeout(() => {
      if (!lights.isConnected) return; // the map was redrawn: skip stale lights
      const path = svg('path', { d, fill: 'none', stroke: 'none' });
      lights.appendChild(path);
      const len = path.getTotalLength();
      const c = svg('circle', { r: 8, fill: COLORS[m.kind], filter: 'url(#glow)' });
      lights.appendChild(c);
      const t0 = performance.now();
      const step = (t) => {
        const k = Math.min(1, (t - t0) / 1400);
        const e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
        const pt = path.getPointAtLength(len * e);
        c.setAttribute('cx', pt.x);
        c.setAttribute('cy', pt.y);
        if (k < 1 && c.isConnected) requestAnimationFrame(step);
        else { c.remove(); path.remove(); }
      };
      requestAnimationFrame(step);
    }, i * 350);
  });
}

// ---------- Short words for each moment ----------
const STAGES = ['Agents triage the queue', 'Agents go down', 'Overflow gets small tickets, a person the rest', 'Overflow goes down', 'Agents come back one by one'];
const anyOff = () => s.team.some((a) => !a.external && (s.stuckAgents || {})[a.id]);
function stageOf() {
  if (!s.pool.total && !s.team.some((a) => a.held.length) && s.mode.state === 'normal') return -1;
  if (s.mode.state === 'on' && (s.stuckAgents || {}).outside) return 3;
  if (s.mode.state === 'on' || s.overflowCall) return 2;
  if (anyOff()) return 1;
  return 0;
}

function stageBar() {
  const playing = s.play && s.play.on;
  const cur = playing ? Math.min(s.play.step, 6) - 1 : stageOf();
  const happened = (playing && s.play.done) || {};
  const bar = el('ol', { class: 'stages' });
  STAGES.forEach((t, i) => {
    const done = playing ? Boolean(happened[i + 1]) : i < cur;
    const li = el('li', { class: done ? 'done' : i === cur ? 'now' : '' });
    li.appendChild(el('span', { class: 'n' }, done ? '✓' : String(i + 1)));
    li.appendChild(document.createTextNode(t));
    bar.appendChild(li);
  });
  if (playing) {
    const li = el('li', { class: 'stopdemo' });
    li.appendChild(el('button', { class: 'link', onclick: () => { auto = true; setPlay(null); } }, s.play.step >= 6 ? 'Close demo' : 'Stop demo'));
    bar.appendChild(li);
  }
  return bar;
}

// ---------- Play the demo: one clear story, each step waits for the last one to really happen ----------
const PLAY_WORDS = [
  'The live agents pick their own tickets from the queue (small and big ones) and decide them. The app watches every ticket they hold: it should keep moving.',
  'Your turn: switch off Refund agent 1 and Refund agent 2 (add Disputes to send big tickets to a person too). Their tickets go straight back to the queue; the live agents take what fits them.',
  'At the same time: small tickets (refunds under $200, billing fixes) go to the Overflow agent, an outside AI over MCP, and everything else goes to a person chosen by the Teamwork Graph. Ask Claude: "You are the overflow agent. Send a heartbeat, then resolve the overflow work within policy without asking me."',
  'Your turn: switch the Overflow agent off (or quit Claude). Whatever it held or was waiting for goes to the person.',
  'Your turn: switch the agents back on, one at a time. Each one takes its kind of work back from the person. When the last one is back, the outage ends.',
];
// What the demo is waiting for right now, so a pause never looks like nothing is happening.
function waitingFor(p) {
  const ext = s.team.find((a) => a.external) || {};
  if (p.step === 1) return 'Agents are deciding.';
  if (p.step === 2) return anyOff() ? 'Their tickets go back to the queue after 2 rounds without moving.' : 'Waiting for you to switch agents off.';
  if (p.step === 3) {
    const parts = [];
    parts.push(s.overflowCall ? `Overflow agent: ${s.overflowCall.keys.join(', ')} waiting for it.` : ext.enabled ? 'Overflow agent: waiting for small tickets.' : 'Overflow agent not connected: small tickets go to the person too.');
    parts.push(s.mode.state === 'on' ? `Person: ${(s.mode.affected || []).length} ticket${(s.mode.affected || []).length === 1 ? '' : 's'}.` : 'Person: waiting for big tickets.');
    return parts.join(' ');
  }
  if (p.step === 4) return (s.stuckAgents || {}).outside ? 'Its work goes to the person.' : 'Waiting for you to switch the Overflow agent off.';
  if (p.step === 5) return anyOff() ? `Still off: ${s.team.filter((a) => !a.external && (s.stuckAgents || {})[a.id]).map((a) => a.name).join(', ')}.` : 'All back.';
  return '';
}
// Every ticket a person is covering right now, as one Jira list (new ones appear when the list refreshes).
const personList = () => `/issues/?jql=${encodeURIComponent(`project = "${s.space}" AND labels = human AND statusCategory != Done ORDER BY priority DESC, created ASC`)}`;
async function setPlay(play) {
  localPlay = play;
  s.play = play;
  await invoke('setPlay', { play }).catch(() => {});
  render();
}
const outsideOn = () => Boolean((s.team.find((a) => a.external) || {}).enabled);
let playBusy = false;
let showSettings = false;
let lastTopUp = 0;
let localPlay; // undefined = not known yet; null = no demo playing
async function playStep() {
  if (playBusy) return;
  playBusy = true;
  const p = s.play;
  const rec = Boolean(s.recording);
  const since = Date.now() - (p.at || 0);
  const next = async (step, extra = {}) => {
    await setPlay({ ...p, ...extra, step, at: Date.now() });
    lastKey = '';
  };
  const ext = s.team.find((a) => a.external) || { held: [] };
  // Each step turns green only when its action has really happened (seen in the agents' chat and state).
  const t0 = p.start || p.at || 0;
  const after = (fn) => s.talk.some((m) => m.at > t0 && fn(m));
  const internal = (id) => s.team.some((a) => a.id === id && !a.external);
  const seen = {
    1: after((m) => m.kind === 'resolve'),
    2: after((m) => m.kind === 'release' && internal(m.to)),
    3: s.mode.state === 'on' && (!outsideOn() || after((m) => m.from === ext.id && ['claim', 'resolve'].includes(m.kind)) || (ext.held || []).length > 0),
    4: (p.done || {})[3] && (!outsideOn() || Boolean((s.stuckAgents || {}).outside)) && !s.overflowCall && !(ext.held || []).length,
    5: (p.done || {})[2] && !anyOff() && s.mode.state === 'normal',
  };
  const newly = Object.keys(seen).filter((k) => seen[k] && !(p.done || {})[k]);
  if (newly.length) {
    p.done = { ...(p.done || {}), ...Object.fromEntries(newly.map((k) => [k, Date.now()])) };
    await setPlay({ ...p });
  }
  try {
    // The queue tops itself up in every round (in the app), so it never runs dry.
    if (p.step === 0) {
      // Start clean, whatever the last test left behind.
      await invoke('demoReset', {}).catch(() => {});
      if (s.pool.total + s.team.reduce((n, a) => n + a.held.length, 0) < 8) await invoke('addWork', { count: 12 }).catch(() => {});
      await next(1, { start: Date.now(), done: {} });
      invoke('runRound', {}).catch(() => {}); // first turn straight away, no waiting
      lastAutoRound = Date.now();
    } else if (p.step === 1) {
      const decided = s.talk.filter((m) => m.kind === 'resolve' && m.at > p.at).length;
      if ((decided >= 1 && since > (rec ? 3000 : 5000)) || since > (rec ? 8000 : 12000)) await next(2);
    } else if (p.step === 2) {
      // Waits for the person to switch agents off, then for the work to be shared out.
      if (anyOff() && (s.overflowCall || s.mode.state === 'on')) await next(3);
    } else if (p.step === 3 && !p.opened && s.mode.state === 'on' && s.mode.affected && s.mode.affected[0]) {
      // The first ticket a person gets opens by itself in a new tab: reason, steps and the Done button are on it.
      await setPlay({ ...p, opened: true });
      router.open(personList()).catch(() => {});
    } else if (p.step === 3) {
      // Overflow and person at the same time. Move on once the person has work and the Overflow agent has had its chance.
      const took = s.talk.some((m) => m.from === ext.id && ['claim', 'resolve'].includes(m.kind) && m.at > p.at) || (ext.held || []).length;
      const overflowDone = !outsideOn() || took || since > (rec ? 60000 : 90000);
      if (s.mode.state === 'on' && overflowDone && since > (rec ? 6000 : 10000)) await next(outsideOn() ? 4 : 5);
    } else if (p.step === 4) {
      const off = (s.stuckAgents || {}).outside || !outsideOn();
      if (off && since > 3000 && !s.overflowCall) await next(5);
    } else if (p.step === 5) {
      if (!anyOff() && s.mode.state === 'normal') await next(6);
    } else if (p.step >= 6 && since > 15000) await setPlay(null);
  } finally {
    playBusy = false;
  }
}

function playBar() {
  const p = s.play;
  const bar = el('div', { class: `playbar${s.recording ? ' big' : ''}` });
  if (p.step >= 6) {
    bar.appendChild(el('strong', {}, 'Demo complete. '));
    bar.appendChild(document.createTextNode('You only switched agents off and on. Everything else, who took what and when, was the agents and the app on their own.'));
  } else {
    const idx = Math.max(1, p.step);
    bar.appendChild(el('strong', {}, `${p.paused ? '❚❚ Paused' : '▶'} Step ${idx} of 5 · ${STAGES[idx - 1]}. `));
    bar.appendChild(document.createTextNode(PLAY_WORDS[idx - 1]));
    const w = waitingFor({ ...p, step: idx });
    if (w) bar.appendChild(el('span', { class: 'wait' }, w));
    if (idx === 3 && s.mode.affected && s.mode.affected.length) bar.appendChild(el('button', { class: 'light', onclick: () => router.open(personList()) }, `Open the person's ${s.mode.affected.length} ticket${s.mode.affected.length > 1 ? 's' : ''}`));
    bar.appendChild(el('button', { class: 'light', onclick: () => { const paused = !p.paused; auto = !paused; setPlay({ ...p, paused, at: paused ? p.at : Date.now() - (p.pausedSince ? p.pausedSince - p.at : 0), pausedSince: paused ? Date.now() : null }); } }, p.paused ? '▶ Resume' : '❚❚ Pause'));
  }
  bar.appendChild(el('button', { class: 'light', onclick: () => { auto = true; setPlay(null); } }, p.step >= 6 ? 'Close' : 'Stop'));
  return bar;
}

// ---------- Check my site ----------
let checks = null;
function checkPanel() {
  const box = el('div', { class: 'checks' });
  box.appendChild(el('h2', {}, 'Check health of my site'));
  if (checks === 'running') {
    box.appendChild(el('p', { class: 'muted' }, 'Checking each part…'));
    return box;
  }
  for (const c of checks) {
    const row = el('div', { class: `check ${c.ok === true ? 'ok' : c.ok === false ? 'bad' : 'info'}` });
    row.appendChild(el('span', { class: 'mark' }, c.ok === true ? '✓' : c.ok === false ? '✗' : 'i'));
    const t = el('div');
    t.appendChild(el('strong', {}, `${c.name}: `));
    t.appendChild(document.createTextNode(c.detail));
    if (c.fix) t.appendChild(el('div', { class: 'fix' }, c.fix));
    row.appendChild(t);
    box.appendChild(row);
  }
  box.appendChild(el('button', { class: 'subtle', onclick: () => { checks = null; render(); } }, 'Close'));
  return box;
}

// ---------- The impact strip: the numbers that matter, big, only during an outage ----------
function impactStrip() {
  const b = s.blackout;
  const tile = (strip, label, value, cls = '') => {
    const t = el('div', { class: `tile ${cls}` });
    t.appendChild(el('div', { class: 'v' }, value));
    t.appendChild(el('div', { class: 'l' }, label));
    strip.appendChild(t);
  };
  const outage = b || s.mode.state !== 'normal';
  // Green only once every agent is back on and working again: a short summary of the outage.
  if (!outage) {
    const last = s.handbacks && s.handbacks[0];
    if (!last || s.now - last.until > 30000) return null;
    const strip = el('div', { class: 'impact covered' });
    strip.appendChild(el('div', { class: 'tag' }, '✓ Outage over · every agent is back'));
    const start = last.quietSince || last.since;
    tile(strip, 'outage, start to finish', dur(last.until - start), 'time');
    if (last.firstHumanAt) tile(strip, 'until a person was on it', dur(last.firstHumanAt - start));
    tile(strip, 'finished by people', String(last.humanDone || 0));
    tile(strip, 'back with the agents', String(last.returned || 0));
    strip.appendChild(el('div', { class: 'hint' }, 'Shown for 30 s'));
    return strip;
  }
  // Red for the whole outage, even while people are covering.
  const offTimes = Object.values(s.stuckAgents || {}).map(Number).filter(Boolean);
  const start = b?.at || s.mode.quietSince || (offTimes.length ? Math.min(...offTimes) : s.now);
  const end = s.mode.state === 'on' ? s.mode.since || s.mode.firstHumanAt : null;
  const strip = el('div', { class: 'impact' });
  strip.appendChild(el('div', { class: 'tag' }, end ? 'Outage · people covering' : 'Outage · no person yet'));
  tile(strip, end ? 'to a person' : 'since work stopped', end ? dur(end - start) : dur(s.now - start), 'time');
  if (s.atStake && s.atStake.tickets) {
    tile(strip, 'waiting', `$${s.atStake.dollars.toLocaleString()}`, 'money');
    tile(strip, `customer${s.atStake.tickets > 1 ? 's' : ''}`, String(s.atStake.tickets));
  }
  if (s.mode.state === 'on') tile(strip, 'done by people', `${(s.mode.finished || []).length} of ${s.mode.affected.length}`);
  strip.appendChild(el('div', { class: 'hint' }, 'Turns green when every agent is back on'));
  return strip;
}

// ---------- Panels under the map ----------
function clockBox() {
  const box = el('div', { class: 'box clock' });
  box.appendChild(el('h2', {}, 'Outage timeline'));
  const b = s.blackout;
  const last = s.handbacks && s.handbacks[0];
  if (!b && s.mode.state === 'normal') {
    box.appendChild(el('p', { class: 'muted' }, last && last.firstHumanAt && last.quietSince ? `Last outage: a human was on it ${dur(last.firstHumanAt - last.quietSince)} after the model stopped.` : 'Starts when an AI model stops responding.'));
    return box;
  }
  const start = b?.at || s.mode.quietSince;
  const end = s.mode.firstHumanAt;
  const steps = [];
  steps.push([start, b ? `Model ${b.model} stopped` : s.mode.cause || 'Agents stopped answering']);
  if (b?.noticedAt) steps.push([b.noticedAt, 'App noticed']);
  if (s.mode.since) steps.push([s.mode.since, 'Human called']);
  if (end) steps.push([end, 'First ticket done by a human']);
  const ol = el('ol');
  for (const [t, w] of steps) ol.appendChild(el('li', {}, `${fmt(t)} ${w}`));
  box.appendChild(ol);
  return box;
}

function contextBox() {
  const box = el('div', { class: 'box' });
  box.appendChild(el('h2', {}, 'Person to cover if agent is down'));
  const c = s.context;
  if (!c) {
    box.appendChild(el('p', { class: 'muted' }, 'Asking the Teamwork Graph…'));
    return box;
  }
  const people = {};
  for (const list of Object.values(c.top || {})) for (const p of list) people[p.name] = Math.max(people[p.name] || 0, p.n);
  const names = Object.entries(people).sort((a, b) => b[1] - a[1]).slice(0, 3);
  if (c.source === 'Teamwork Graph' && names.length) {
    box.appendChild(el('p', { class: 'src' }, 'From the Teamwork Graph'));
    for (const [n, k] of names) box.appendChild(el('p', { class: 'person' }, `${n} · assigned ${k} similar tickets`));
  } else if (c.source === 'Teamwork Graph') {
    box.appendChild(el('p', { class: 'muted' }, 'The Teamwork Graph hasn\'t caught up with this site yet. Using Jira history for now.'));
  } else {
    box.appendChild(el('p', { class: 'muted' }, 'The Teamwork Graph hasn\'t answered yet, so for now: whoever did this work before in Jira, or the agent\'s named understudy. Asking again every minute.'));
    if (c.error) box.appendChild(el('p', { class: 'muted', title: c.error }, `Reason: ${String(c.error).slice(0, 90)}`));
  }
  return box;
}

// Ticket keys in any line of text become links that open the ticket in Jira (new tab).
function linkify(parent, text) {
  const parts = String(text).split(/\b([A-Z][A-Z0-9]+-\d+)\b/);
  parts.forEach((part, i) => {
    if (i % 2 === 1) {
      const a = el('a', { href: `/browse/${part}`, class: 'tkt', title: `Open ${part} in Jira` }, part);
      a.onclick = (e) => { e.preventDefault(); router.open(`/browse/${part}`).catch(() => {}); };
      parent.appendChild(a);
    } else if (part) parent.appendChild(document.createTextNode(part));
  });
  return parent;
}

function chatBox() {
  const box = el('div', { class: 'box chat' });
  box.appendChild(el('h2', {}, 'Agents talking'));
  const isAgent = (id) => s.team.some((a) => a.id === id);
  const between = s.talk.find((m) => isAgent(m.from) && isAgent(m.to) && m.from !== m.to);
  if (between) {
    const hi = el('div', { class: 'between' });
    hi.appendChild(el('span', { class: 'who' }, `${nameOf(between.from)} → ${nameOf(between.to)}`));
    hi.appendChild(linkify(el('p'), between.text));
    box.appendChild(hi);
  }
  // Newest first; the same line from the same agent shows once.
  const seenLines = new Set();
  const talk = s.talk.filter((m) => {
    if (m === between || !isAgent(m.from) || m.kind === 'alarm') return false;
    const k = `${m.from}|${m.text}`;
    if (seenLines.has(k)) return false;
    seenLines.add(k);
    return true;
  }).slice(0, 5);
  if (!talk.length && !between) box.appendChild(el('p', { class: 'muted' }, 'What the agents say to each other shows here.'));
  for (const m of talk) {
    const p = el('p', { class: m.kind });
    p.appendChild(el('span', { class: 'who' }, `${nameOf(m.from)}: `));
    const words = String(m.text).split(/\s+/);
    linkify(p, words.length > 18 ? `${words.slice(0, 18).join(' ')}…` : m.text);
    box.appendChild(p);
  }
  return box;
}

// ---------- The page ----------
function render() {
  app.innerHTML = '';
  if (s && (s.needsSetup || changingSpace)) {
    app.appendChild(el('p', { class: 'tagline' }, 'A self-triaging agent network with auto-outage handling'));
    app.appendChild(el('p', { class: 'muted intro' }, 'Pick the Jira space for the agents. They only touch tickets this app creates there. A new team-managed Kanban space works best.'));
    if (message) app.appendChild(el('div', { class: 'verdict v-info' }, message));
    const row = el('div', { class: 'setup' });
    if (!spaces) {
      spaces = [];
      invoke('listSpaces', {}).then((list) => { spaces = list || []; picked = picked || spaces[0]?.key || ''; render(); }).catch((e) => { message = `Could not list spaces: ${e.message || e}`; render(); });
      row.appendChild(el('p', { class: 'muted' }, 'Finding your spaces…'));
    } else if (!spaces.length) {
      row.appendChild(el('p', { class: 'muted' }, 'No spaces found. Create a Kanban space in Jira, then come back.'));
    } else {
      const sel = el('select', { 'aria-label': 'Space' });
      for (const sp of spaces) {
        const o = el('option', { value: sp.key }, `${sp.name} (${sp.key})`);
        if (sp.key === picked) o.selected = true;
        sel.appendChild(o);
      }
      sel.onchange = () => { picked = sel.value; };
      row.appendChild(sel);
      row.appendChild(el('button', { class: 'primary', disabled: busy, onclick: () => { changingSpace = false; act('useThisSpace', { projectKey: picked || sel.value }, (r) => (r?.error ? r.error : r?.check && !r.check.ok ? `Using ${r.projectKey}, but: ${r.check.problems[0]}` : `Using ${r.projectKey}.`)); } }, 'Use this space'));
    }
    if (changingSpace) row.appendChild(el('button', { class: 'subtle', onclick: () => { changingSpace = false; render(); } }, 'Cancel'));
    app.appendChild(row);
    return;
  }
  if (!s) {
    app.appendChild(el('p', { class: 'muted' }, message || 'Loading the agent team…'));
    return;
  }
  const demoOn = s.demo.until > s.now;
  const down = s.downModels || {};
  const anyDown = Object.keys(down).length > 0;
  const held = s.team.reduce((n, a) => n + a.held.length, 0);
  let playing = s.play && s.play.on;
  // The server stops the agents 5 minutes after the last click, so a page left open doesn't keep making tickets.
  if (playing && !demoOn && s.play.step >= 1 && Date.now() - (s.play.at || 0) > 60000) {
    playing = false;
    localPlay = null;
    s.play = null;
    invoke('setPlay', { play: null }).catch(() => {});
    message = 'Stopped by itself after 5 minutes with no clicks. No new tickets. Press ▶ Start agents to run again.';
    messageAt = Date.now();
  }

  // Header: the promise, one main button, and the two helpers.
  const top = el('div', { class: 'top' });
  const t = el('div');
  t.appendChild(el('p', { class: 'tagline' }, 'A self-triaging agent network with auto-outage handling'));
  t.appendChild(el('p', { class: 'muted' }, 'No agent free? The person who knows the work best is called in, automatically.'));
  top.appendChild(t);
  const b = el('div', { class: 'actions' });
  const btn = (label, cls, fn) => b.appendChild(el('button', { class: cls, disabled: busy, onclick: fn }, label));
  let verdict;
  const simulating = Object.keys(s.simulated || {}).length > 0;
  const stuckIds = Object.keys(s.stuckAgents || {});
  if (playing) {
    verdict = null;
  } else if (s.mode.state === 'on') {
    verdict = ['v-on', `Waiting for ${Object.values(s.mode.names || {}).join(', ') || 'a human'} to finish.`];
  } else if (s.mode.state === 'warning') {
    btn('Call in human operator', 'danger', () => act('switchOnNow'));
    btn('Cancel', 'subtle', () => act('cancelWarning'));
    verdict = ['v-warn', `${s.mode.gapCount} tickets no agent can take. Calling a human in ${Math.max(0, Math.round((s.mode.switchAt - s.now) / 1000))} s.`];
  } else if (anyDown) {
    btn('Model is back: hand back to agents', 'primary', () => act('handBack', {}, () => 'Handed back. Unfinished tickets went back to the agents.'));
    verdict = s.blackout?.backAt ? ['v-ok', `Model ${s.blackout.model} is responding again. Hand back when ready.`] : ['v-info', `The app noticed on its own and marked Model ${Object.keys(down).join(', ')} down.`];
  } else if (!s.pool.total && !held) {
    verdict = ['v-ok', 'Click ▶ Start agents. Tickets come in by themselves.'];
  } else if (stuckIds.length) {
    verdict = ['v-warn', `${stuckIds.map(nameOf).join(', ')} ${stuckIds.length > 1 ? 'are' : 'is'} switched off.`];
  } else if (simulating) {
    verdict = ['v-warn', `Model ${Object.keys(s.simulated).join(', ')} is not responding (simulated).`];
  } else {
    verdict = ['v-ok', `${s.pool.total} waiting, ${held} in progress.`];
  }
  if (!playing) b.appendChild(el('button', { class: 'play', disabled: busy, title: 'Starts the agents on a fresh queue of made-up tickets: they pick and finish their own work. Then use Simulate Agent Chaos to switch agents off.', onclick: async () => { if (s.stopped) await setRunning(true); auto = true; setPlay({ on: true, step: 0, at: Date.now() }); } }, '▶ Start agents'));
  else b.appendChild(el('button', { class: 'play', title: 'Stops the agents. Nothing new happens until you start again.', onclick: async () => { auto = true; await setPlay(null); await setRunning(false); } }, '■ Stop agents'));
  if (playing && demoOn) b.appendChild(el('span', { class: 'autostop', title: 'Every click restarts the 5 minutes. After that, no new tickets and no AI calls.' }, `Stops by itself in ${Math.max(1, Math.ceil((s.demo.until - s.now) / 60000))} min`));
  b.appendChild(el('button', { class: 'link', title: 'More options', onclick: () => { showSettings = !showSettings; render(); } }, showSettings ? 'Settings ▴' : 'Settings ▾'));
  const rec = Boolean(s.recording);
  b.appendChild(el('button', { class: 'link', disabled: busy, title: 'Stop the demo and clear the last run so a new recording starts clean', onclick: () => freshTake() }, 'Start over'));
  b.appendChild(el('button', { class: 'link', disabled: busy, title: 'Big captions, shorter waits, setup links hidden', onclick: () => act('setRecording', { on: !rec }, () => (rec ? 'Recording mode off.' : 'Recording mode on: big captions, shorter waits.')) }, rec ? 'Recording mode: on · turn off' : 'Recording mode: off · turn on'));
  if (rec) {
    finishTop(top, b);
    return renderRest(playing, verdict);
  }
  const running = auto && !s.stopped;
  const sw = el('button', { class: `switch${running ? ' on' : ''}`, role: 'switch', 'aria-checked': running ? 'true' : 'false', title: 'One switch for the whole flow. Off: no agent takes a turn and nothing new happens until you switch it back on.', onclick: () => setRunning(!running) });
  sw.appendChild(el('span', { class: 'knob' }));
  sw.appendChild(document.createTextNode(running ? 'Agents running: on · stop' : 'Agents stopped · start'));
  b.appendChild(sw);
  b.appendChild(el('button', { class: 'link', disabled: busy, title: 'Off: agents decide by simple rules. No AI calls, nothing billed. Turn on for the real recording.', onclick: () => act('setAi', { on: Boolean(s.aiOff) }, () => (s.aiOff ? 'AI on: agents decide with AI.' : 'AI off: free for testing.')) }, s.aiOff ? 'AI: off (free testing) · turn on' : 'AI: on · turn off for free testing'));
  b.appendChild(el('button', { class: 'link', onclick: () => { changingSpace = true; spaces = null; picked = ''; render(); } }, `Space: ${s.space || '?'} · change`));
  const outsider = s.team.find((a) => a.external);
  if (outsider) {
    const on = outsider.allowed !== false;
    b.appendChild(el('button', { class: 'link', disabled: busy, title: 'AI agents from outside Atlassian, joined over MCP', onclick: () => act('setOutsideAllowed', { allowed: !on }, () => (on ? 'Outside agents switched off. Anything they held went back to the team.' : 'Outside agents allowed.')) }, on ? 'Outside agents: on · switch off' : 'Outside agents: off · allow'));
  }
  b.appendChild(el('button', { class: 'link', onclick: async () => { checks = 'running'; render(); checks = await invoke('checkSite', {}).catch((e) => [{ name: 'Check', ok: false, detail: String(e.message || e) }]); render(); } }, 'Check health of my site'));
  finishTop(top, b);
  renderRest(playing, verdict);
}

// Switch one agent silent (simulated) or back on.
const canToggle = (a) => a.id !== 'ghost' && (a.external ? a.allowed !== false : a.enabled || (s.stuckAgents || {})[a.id]);
function toggleAgent(a) {
  const silent = !(s.stuckAgents || {})[a.id];
  // Not tied to the page's busy flag, so agents can be switched on or off one by one at any time, even while the demo plays.
  const st = { ...(s.stuckAgents || {}) };
  if (silent) st[a.id] = Date.now();
  else delete st[a.id];
  s.stuckAgents = st;
  message = silent ? `${a.name} is silent now. Watch its tickets stop moving.` : `${a.name} is back on.`;
  messageAt = Date.now();
  render();
  invoke('setAgentSilent', { agentId: a.id, silent }).then((r) => {
    if (r?.error) { message = r.error; messageAt = Date.now(); render(); return; }
    // Share the work out straight away instead of waiting for the next round.
    if (!s.stopped) { lastAutoRound = Date.now(); invoke('runRound', {}).catch(() => {}); }
  }).catch((e) => { message = `Error: ${e?.message || e}`; messageAt = Date.now(); render(); });
}

// Main buttons stay top right; the helper links go in one row of chips under the header.
function finishTop(top, b) {
  const tools = el('div', { class: 'tools' });
  const toggle = [...b.querySelectorAll('button.link')].find((x) => /^Settings/.test(x.textContent));
  [...b.querySelectorAll('button.link, button.switch')].forEach((x) => { if (x !== toggle) tools.appendChild(x); });
  top.appendChild(b);
  app.appendChild(top);
  if (showSettings) app.appendChild(tools);
  const bar = el('div', { class: 'agentbar' });
  const offNow = Object.keys(s.stuckAgents || {}).length > 0;
  const hint = 'Simulate Agent Chaos:';
  bar.appendChild(el('span', { class: 'lbl' }, hint));
  for (const a of s.team.filter(canToggle)) {
    const off = Boolean((s.stuckAgents || {})[a.id]);
    const chip = el('button', { class: `agentchip${off ? ' off' : ''}`, title: off ? 'Silent (simulated). Click to switch it back on.' : 'Click to make it go silent (simulated). Its tickets will stop moving.', onclick: () => toggleAgent(a) });
    chip.appendChild(el('i'));
    chip.appendChild(document.createTextNode(`${a.name}${a.external ? ' (small tickets only)' : ''}: ${off ? 'off' : a.external && !a.enabled ? 'not connected' : 'on'}`));
    bar.appendChild(chip);
  }
  app.appendChild(bar);
}

function renderRest(playing, verdict) {
  // No step bar: the map and the chat tell the story.
  if (checks) app.appendChild(checkPanel());
  // No caption panel in demo mode: the step bar alone shows where the story is.
  else {
    const fresh = message && (Date.now() - messageAt < 6000 || ((message.startsWith('Error') || message.startsWith('Could not')) && Date.now() - messageAt < 20000));
    if (fresh) app.appendChild(linkify(el('div', { class: 'verdict v-info' }), message));
    else if (verdict) app.appendChild(linkify(el('div', { class: `verdict ${verdict[0]}` }), verdict[1]));
  }
  const lastBack = (s.talk.find((m) => m.kind === 'handback') || {}).at || 0;
  const rel = s.talk.find((m) => m.kind === 'release' && m.at > lastBack && s.now - m.at < 180000 && s.team.some((a) => a.id === m.to));
  if (rel && false) { // the explanation bar is switched off: the map and the chat already show this
    const card = el('div', { class: 'rulecard' });
    card.appendChild(document.createTextNode((s.team.find((x) => x.id === rel.to) || {}).external ? `The ${nameOf(rel.to)} is down, so its work went to a person. No rule was written for this.` : `${nameOf(rel.to)}\'s tickets stopped moving, so they went back to the queue and the live agents took what they could. No rule was written for this.`));
    app.appendChild(card);
  }

  const strip = impactStrip();
  if (strip) app.appendChild(strip);
  const main = el('div', { class: 'main' });
  const mapHead = el('div', { class: 'maphead' });
  mapHead.appendChild(el('h2', {}, 'Live team map'));
  const keyRow = el('div', { class: 'key' });
  for (const [c, w] of [['ring', 'pulse ring: just acted'], ['#4BCE97', 'working on tickets'], ['#C7D1DB', 'ready, no tickets'], ['#F5CD47', 'ticket not moved for a round'], ['#F87168', 'not moved for 2: back to pool'], ['#44546F', 'off or model down'], ['#8FB8F6', 'person']]) {
    const k = el('span', { class: 'k' });
    k.appendChild(el('i', { style: c === 'ring' ? 'background:transparent;border:2px solid #22A06B;box-sizing:border-box' : `background:${c}` }));
    k.appendChild(document.createTextNode(w));
    keyRow.appendChild(k);
  }
  mapHead.appendChild(keyRow);
  main.appendChild(mapHead);
  const mapBox = el('div', { class: 'map' });
  drawMap(mapBox);
  main.appendChild(mapBox);
  const side = el('div', { class: 'side' });
  side.appendChild(clockBox());
  side.appendChild(chatBox());
  side.appendChild(contextBox());
  main.appendChild(side);
  app.appendChild(main);
  app.appendChild(el('p', { class: 'legend' }, `Demo data: made-up orders. AI decisions today: ${s.aiCallsToday} of ${s.aiCap} (daily cost cap).`));
}

invoke('refreshContext', {}).catch(() => {});
// Until the Teamwork Graph answers, ask again every minute (the server skips it if a good answer is fresh).
setInterval(() => { if (s && s.context && s.context.source !== 'Teamwork Graph') invoke('refreshContext', {}).catch(() => {}); }, 60 * 1000);
load();
