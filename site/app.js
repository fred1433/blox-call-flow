// Page wiring: the call itself is run by session.js and engine.js, the same files the tests cover.
import { validateFlow, localClock } from './engine.js';
import { CallSession } from './session.js';
import { renderTwiml } from './twiml.js';

const $ = (id) => document.getElementById(id);
const LINES = [
  { id: 'open', title: 'Sunday 10:00', note: 'The team answers', now: '2026-11-29T07:00:00Z', dial: 'completed' },
  { id: 'closed', title: 'Friday 10:00', note: 'Office closed', now: '2026-11-27T07:00:00Z', dial: 'completed' },
  { id: 'busy', title: 'Sunday 10:00', note: 'The team does not answer', now: '2026-11-29T07:00:00Z', dial: 'no-answer' },
];
const KEYS = [['1', ''], ['2', 'ABC'], ['3', 'DEF'], ['4', 'GHI'], ['5', 'JKL'], ['6', 'MNO'], ['7', 'PQRS'], ['8', 'TUV'], ['9', 'WXYZ'], ['*', ''], ['0', '+'], ['#', '']];
const DAY_NAMES = { sun: 'Sunday', mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday', fri: 'Friday', sat: 'Saturday' };

let flow;
let line = LINES[0];
let session = null;
let t0 = 0;
let tick = null;
let meterAnim = null;
let ring = null;
let audioCtx = null;
let lastBlock = null;
let visited = [];
let lastTeam = '';

// ---------- audio ----------
const audio = new Audio();
audio.preload = 'auto';
const player = {
  done: null,
  play(key) {
    return new Promise((resolve) => {
      const file = key === '_tone' ? 'tone.mp3' : flow.messages[key].file;
      const text = key === '_tone' ? '' : flow.messages[key].text;
      let finished = false;
      const fin = () => { if (finished) return; finished = true; this.done = null; audio.onended = audio.onerror = null; resolve(); };
      let missed = false;
      const missing = () => {
        if (finished || missed) return;
        missed = true;
        audio.onended = audio.onerror = null;
        if (key !== '_tone') log(`Recording ${file} could not play: showing its text instead`, 'warn');
        setTimeout(fin, Math.max(1500, text.length * 62));
      };
      this.done = fin;
      audio.onended = fin;
      audio.onerror = missing;
      audio.src = `audio/${file}`;
      const p = audio.play();
      if (p && p.catch) p.catch((e) => { if (e && e.name !== 'AbortError') missing(); });
    });
  },
  stop() { audio.pause(); const f = this.done; this.done = null; if (f) f(); },
};

function ringStart() {
  if (!audioCtx) return;
  ringStop();
  const g = audioCtx.createGain();
  g.gain.value = 0;
  g.connect(audioCtx.destination);
  const oscs = [400, 450].map((f) => { const o = audioCtx.createOscillator(); o.frequency.value = f; o.connect(g); o.start(); return o; });
  const t = audioCtx.currentTime;
  for (let c = 0; c < 3; c++) { // double ring: 0.4 on, 0.2 off, 0.4 on, 2.0 off
    const s = t + c * 3;
    for (const [a, b] of [[0, 0.4], [0.6, 1.0]]) {
      g.gain.setValueAtTime(0.0001, s + a);
      g.gain.linearRampToValueAtTime(0.06, s + a + 0.02);
      g.gain.setValueAtTime(0.06, s + b - 0.02);
      g.gain.linearRampToValueAtTime(0.0001, s + b);
    }
  }
  ring = { g, oscs };
}
function ringStop() {
  if (!ring) return;
  ring.oscs.forEach((o) => { try { o.stop(); } catch {} });
  ring.g.disconnect();
  ring = null;
}

// ---------- route map (isometric blocks) ----------
const U = 27, V = 15.6, S = 21, H = 17;
const BLOCKS = {
  greeting: { u: 0, v: 0, label: 'Greeting', below: true },
  hours: { u: 3.2, v: 0, label: 'Hours', below: true },
  menu: { u: 6.4, v: 0, label: 'Menu', below: true },
  apps: { u: 10.6, v: -6.4, label: 'Enterprise apps' },
  chain: { u: 10.6, v: -3.2, label: 'Blockchain' },
  ai: { u: 10.6, v: 0, label: 'AI & vision' },
  video: { u: 10.6, v: 3.2, label: 'Video' },
  reception: { u: 10.6, v: 6.4, label: 'Reception' },
  connected: { u: 16.8, v: -4.8, label: 'Connected' },
  unavail: { u: 16.8, v: 1.6, label: 'Team unavailable' },
  closed: { u: 6.4, v: 9.6, label: 'Closed', below: true },
  message: { u: 16.8, v: 9.6, label: 'Message' },
};
const NODE_BLOCK = {
  greeting: 'greeting', hours_check: 'hours', main_menu: 'menu', apps: 'apps', chain: 'chain', ai_vision: 'ai',
  video: 'video', reception: 'reception', team_unavailable: 'unavail', after_hours: 'closed',
  take_message: 'message', message_left: 'message', no_message: 'message', connected: 'connected',
};
// Ghost edges stay invisible until a call takes them, so the map reads at rest.
const EDGES = [
  ['greeting', 'hours'], ['hours', 'menu'], ['hours', 'closed'], ['closed', 'message'],
  ...['apps', 'chain', 'ai', 'video', 'reception'].map((t) => ['menu', t]),
  ...['apps', 'chain', 'ai', 'video', 'reception'].map((t) => [t, 'connected', 'ghost']),
  ...['apps', 'chain', 'ai', 'video'].map((t) => [t, 'unavail', 'ghost']),
  ['unavail', 'message'], ['unavail', 'reception', 'ghost'], ['reception', 'message'],
];
const P = (b) => ({ x: 40 + b.u * U, y: 140 + b.v * V });
const NS = 'http://www.w3.org/2000/svg';
const el = (tag, attrs = {}, parent) => {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (parent) parent.appendChild(e);
  return e;
};
const pts = (a) => a.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');

function drawMap() {
  const svg = $('map');
  svg.setAttribute('viewBox', '0 0 640 326');
  const edges = el('g', {}, svg);
  for (const [a, b, ghost] of EDGES) {
    const p = P(BLOCKS[a]), q = P(BLOCKS[b]);
    el('line', { class: ghost ? 'edge ghost' : 'edge', x1: p.x, y1: p.y, x2: q.x, y2: q.y, 'data-edge': `${a}>${b}` }, edges);
  }
  const order = Object.entries(BLOCKS).sort((x, y) => (x[1].v - y[1].v) || (x[1].u - y[1].u));
  for (const [id, b] of order) {
    const { x, y } = P(b);
    const k = 0.58 * S;
    el('ellipse', { class: 'shadow', cx: x, cy: y + k + 2, rx: S + 2, ry: k, 'data-shadow': id }, svg);
    const g = el('g', { class: 'blk', 'data-blk': id }, svg);
    el('polygon', { class: 'lf', points: pts([[x - S, y - H], [x, y - H + k], [x, y + k], [x - S, y]]) }, g);
    el('polygon', { class: 'rt', points: pts([[x, y - H + k], [x + S, y - H], [x + S, y], [x, y + k]]) }, g);
    el('polygon', { class: 'top', points: pts([[x, y - H - k], [x + S, y - H], [x, y - H + k], [x - S, y - H]]) }, g);
    const t = el('text', b.below
      ? { x, y: y + k + 22, 'text-anchor': 'middle', 'data-label': id }
      : { x: x + S + 7, y: y - 2, 'data-label': id }, svg);
    t.textContent = b.label;
  }
}

function paintMap(current, ended) {
  document.querySelectorAll('#map .blk').forEach((g) => {
    const id = g.dataset.blk;
    g.classList.toggle('seen', visited.includes(id));
    g.classList.toggle('now', id === current && !ended);
    g.classList.toggle('end', id === current && !!ended);
  });
  document.querySelectorAll('#map text').forEach((t) => {
    const id = t.dataset.label;
    t.setAttribute('class', id === current ? 'now' : visited.includes(id) ? 'seen' : '');
  });
  document.querySelectorAll('#map .shadow').forEach((s) => s.classList.toggle('on', s.dataset.shadow === current));
  const lit = new Set();
  for (let i = 1; i < visited.length; i++) lit.add(`${visited[i - 1]}>${visited[i]}`);
  document.querySelectorAll('#map .edge').forEach((e) => e.classList.toggle('on', lit.has(e.dataset.edge)));
}

function enterBlock(nodeId) {
  const b = NODE_BLOCK[nodeId];
  if (!b || b === lastBlock) return;
  lastBlock = b;
  visited.push(b);
  paintMap(b, false);
  const box = $('mapbox');
  if (box.scrollWidth > box.clientWidth) {
    const scale = $('map').clientWidth / 640;
    box.scrollTo({ left: P(BLOCKS[b]).x * scale - box.clientWidth / 2, behavior: 'smooth' });
  }
}

// ---------- journal and screen ----------
const fmt = (ms) => { const s = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
function log(text, cls = '') {
  const j = $('journal');
  j.querySelector('.empty')?.remove();
  const li = document.createElement('li');
  if (cls) li.className = cls;
  const time = document.createElement('time');
  time.textContent = fmt(Date.now() - t0);
  const span = document.createElement('span');
  span.textContent = text;
  li.append(time, span);
  j.appendChild(li);
  j.scrollTop = j.scrollHeight;
}
function crumb(text) {
  const li = document.createElement('li');
  li.textContent = text;
  $('trail').appendChild(li);
}
function setStatus(status, caption) {
  $('status').textContent = status;
  if (caption !== undefined) $('caption').textContent = caption;
}
function meter(seconds) {
  if (meterAnim) meterAnim.cancel();
  meterAnim = null;
  const m = $('meter');
  m.style.width = '0';
  if (!seconds) return;
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) { m.style.width = '100%'; return; }
  meterAnim = m.animate([{ width: '0%' }, { width: '100%' }], { duration: seconds * 1000, easing: 'linear', fill: 'forwards' });
}
function setOutcome(tone, title, text) {
  $('outcome').dataset.tone = tone;
  $('outcome-title').textContent = title;
  $('outcome-text').textContent = text;
}
function liveKeys(wait) {
  const opts = wait && wait.type === 'gather' ? Object.keys(flow.nodes[wait.node].menu.options) : wait && wait.type === 'record' ? [wait.finishOnKey] : [];
  document.querySelectorAll('.key').forEach((k) => k.classList.toggle('live', opts.includes(k.dataset.key)));
}
function clockLabel(l) {
  const c = localClock(new Date(l.now), flow.timezone);
  return `${DAY_NAMES[c.day]} ${String(Math.floor(c.minutes / 60)).padStart(2, '0')}:${String(c.minutes % 60).padStart(2, '0')}, Bahrain time`;
}

const lineLabel = (id) => flow.nodes[id]?.label || id;
const CRUMB_KINDS = new Set(['say', 'menu', 'transfer', 'record', 'end']);

function onUpdate(u, s) {
  if (s !== session) return;
  if (u.type !== 'ringing') ringStop();
  if (u.type === 'turn') { showTwiml(u.turn, u.cause); return; }
  if (u.type === 'trail') {
    const e = u.entry;
    if (CRUMB_KINDS.has(e.kind)) {
      const last = $('trail').lastElementChild?.textContent;
      if (last !== e.short) crumb(e.short);
    }
    if (e.kind === 'say') log(e.label, 'k');
    else if (e.kind === 'hours') log(`Hours check: ${e.detail} (${clockLabel(line)}, sample hours ${DAY_NAMES[flow.hours.days[0]]} to ${DAY_NAMES[flow.hours.days.at(-1)]} ${flow.hours.open} to ${flow.hours.close})`);
    else if (e.kind === 'menu') log(e.attempt > 1 ? `${e.label}, try ${e.attempt} of ${flow.defaults.max_attempts}` : e.label, 'k');
    else if (e.kind === 'key') log(`Pressed ${e.key}`);
    else if (e.kind === 'invalid') log(`Pressed ${e.key}: not on this menu`);
    else if (e.kind === 'silence') log(`No key within ${flow.defaults.gather_timeout_seconds} seconds`);
    else if (e.kind === 'exhausted') log(e.label);
    else if (e.kind === 'transfer') { if (!e.detail) lastTeam = e.label; log(e.detail ? `${e.label}: line not set up` : `Transfer to ${e.label} (sample line)`, 'k'); }
    else if (e.kind === 'dial') log(`Transfer result: ${e.status} (simulated)`);
    else if (e.kind === 'record') log('Message step (simulated, microphone stays off)', 'k');
    else if (e.kind === 'recorded') log('Caller pressed # to finish the message');
    else if (e.kind === 'empty') log('No # within the wait: no message');
    else if (e.kind === 'end') log(e.label, 'k');
    else if (e.kind === 'error') log(e.label, 'warn');
    if (e.node) enterBlock(e.node);
    return;
  }
  if (u.type === 'play') {
    setStatus(u.inMenu ? 'Menu, keys open' : 'Playing recording', u.text);
    meter(0);
    return;
  }
  if (u.type === 'wait') {
    liveKeys(u.wait);
    if (u.wait.type === 'dial') setStatus(`Ringing ${lineLabel(u.wait.node)}`, `Sample line ${u.wait.target}. On a real line this rings for up to ${u.wait.timeout} seconds.`);
    return;
  }
  if (u.type === 'listening') { setStatus('Waiting for a key'); meter(u.seconds); return; }
  if (u.type === 'ringing') { ringStart(); meter(u.seconds); return; }
  if (u.type === 'recording') {
    setStatus('Leave a message, then press #', 'Simulated: the microphone stays off and nothing is recorded or sent. Press # to finish.');
    meter(u.seconds);
    return;
  }
  if (u.type === 'event') { meter(0); liveKeys(null); return; }
  if (u.type === 'end') endCall(u);
}

function endCall(u) {
  clearInterval(tick);
  meter(0);
  liveKeys(null);
  ringStop();
  $('hang').disabled = true;
  $('call').textContent = 'Call again';
  const ended = NODE_BLOCK[u.node] || lastBlock;
  if (u.outcome === 'connected') {
    setOutcome('end-good', `Connected to ${lastTeam}.`, 'A sample line here. On a live number, this is the moment the team picks up and the call is theirs.');
    setStatus('Connected', 'Call handed to the team.');
    log('Call ended: connected', 'k');
  } else if (u.outcome === 'message') {
    setOutcome('end-message', 'Message taken.', 'Simulated on this page: nothing was recorded, stored or sent. On a live line the recording waits for the team.');
    setStatus('Call ended', 'Message step finished.');
  } else if (u.outcome === 'no_message') {
    setOutcome('end-message', 'Goodbye, no message left.', `No # within ${session.recordSilenceSeconds} seconds, so the line ended the call politely.`);
    setStatus('Call ended', 'No message left.');
  } else {
    setOutcome('idle', 'You hung up.', 'Pick a situation on the phone to call again.');
    setStatus('Call ended', 'You hung up.');
    log('You hung up', 'k');
  }
  paintMap(ended, u.outcome !== 'hung_up');
}

// ---------- TwiML and YAML panels ----------
function prettyXml(xml) {
  const parts = xml.replace(/^<\?xml[^>]+\?>\s*/, '').replace(/></g, '>\n<').split('\n');
  let depth = 0;
  const out = ['<?xml version="1.0" encoding="UTF-8"?>'];
  for (const p of parts) {
    const closing = /^<\//.test(p);
    const opening = /^<[A-Za-z][^>]*[^/]>$/.test(p) && !/<\/[A-Za-z]+>$/.test(p);
    if (closing) depth--;
    out.push('  '.repeat(Math.max(0, depth)) + p);
    if (opening) depth++;
  }
  return out.join('\n');
}
const escHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
function highlightXml(text) {
  // Attributes first: the tag pass below inserts real "<span" markup the attribute pass must not see.
  return escHtml(text).replace(/ ([a-zA-Z]+)=("[^"]*")/g, ' <span class="a">$1</span>=$2').replace(/(&lt;\/?)([A-Za-z?]+)/g, '$1<span class="t">$2</span>');
}
function showTwiml(turn, cause) {
  const xml = renderTwiml(flow, turn, { baseUrl: '', audioBase: '/audio', audioExists: () => true });
  $('twiml').innerHTML = highlightXml(prettyXml(xml));
  if (cause.path === '/voice') $('twiml-cause').textContent = 'for POST /voice, the start of your call';
  else {
    const ev = cause.event;
    const what = ev.type === 'digit' ? `Digits=${ev.value}` : ev.type === 'dial' ? `DialCallStatus=${ev.status}` : ev.type === 'timeout' ? 'no key (Gather fell through)' : ev.type === 'recorded' ? 'recording finished' : 'no recording';
    $('twiml-cause').textContent = `for your last step: ${cause.pos.node}, ${what}`;
  }
}
function highlightYaml(text) {
  const val = (v) => escHtml(v).replace(/"([^"]*)"/g, '<span class="s">"$1"</span>');
  return text.split('\n').map((l) => {
    const ci = l.search(/\s#\s/);
    const code = ci >= 0 ? l.slice(0, ci) : l;
    const comment = ci >= 0 ? `<span class="c">${escHtml(l.slice(ci))}</span>` : '';
    const m = /^(\s*)([^:\s][^:]*?):(.*)$/.exec(code);
    return (m ? `${m[1]}<span class="k">${escHtml(m[2])}</span>:${val(m[3])}` : val(code)) + comment;
  }).join('\n');
}
function showYaml(text) {
  const lines = text.split('\n');
  const from = lines.findIndex((l) => l === '  main_menu:');
  const to = lines.findIndex((l) => l === '  chain:');
  $('yaml').innerHTML = highlightYaml(lines.slice(from, to).join('\n').trimEnd());
}

async function showTests() {
  try {
    const r = await fetch('test-results.json', { cache: 'no-store' });
    const data = await r.json();
    const ran = new Date(data.ran).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
    $('score').innerHTML = '';
    const b = document.createElement('b');
    b.textContent = `${data.passed}/${data.total}`;
    const s = document.createElement('span');
    s.textContent = `tests pass, run on ${ran} with Node ${data.node.replace(/^v/, '')}`;
    $('score').append(b, s);
    data.groups.forEach((g, i) => {
      const d = document.createElement('details');
      if (i === 0) d.open = true;
      const sum = document.createElement('summary');
      const ok = g.tests.filter((t) => t.ok).length;
      sum.textContent = g.name;
      const c = document.createElement('span');
      c.textContent = `${ok} of ${g.tests.length}`;
      sum.appendChild(c);
      const ul = document.createElement('ul');
      for (const t of g.tests) {
        const li = document.createElement('li');
        li.textContent = t.name;
        if (!t.ok) li.className = 'fail';
        ul.appendChild(li);
      }
      d.append(sum, ul);
      $('groups').appendChild(d);
    });
  } catch {
    $('score').textContent = 'Test results could not load. Run npm test in the repository to see them.';
  }
}

// ---------- controls ----------
function buildControls() {
  for (const l of LINES) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'line';
    b.dataset.line = l.id;
    b.setAttribute('aria-pressed', String(l === line));
    b.innerHTML = '<i class="led"></i><div><b></b><span></span></div><em class="go">Call</em>';
    b.querySelector('b').textContent = l.title;
    b.querySelector('span').textContent = l.note;
    b.querySelector('.go').style.fontStyle = 'normal';
    b.addEventListener('click', () => { selectLine(l); placeCall(); });
    $('lines').appendChild(b);
  }
  for (const [d, letters] of KEYS) {
    const k = document.createElement('button');
    k.type = 'button';
    k.className = 'key';
    k.dataset.key = d;
    k.setAttribute('aria-label', d === '*' ? 'star' : d === '#' ? 'hash' : d);
    k.innerHTML = '<span class="d"></span><span class="l"></span>';
    k.querySelector('.d').textContent = d;
    k.querySelector('.l').textContent = letters;
    k.addEventListener('click', () => pressKey(d));
    $('keypad').appendChild(k);
  }
  $('call').addEventListener('click', () => placeCall());
  $('hang').addEventListener('click', () => session && session.hangup());
  document.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (/^[0-9*#]$/.test(e.key)) { pressKey(e.key); e.preventDefault(); }
    else if (e.key === 'Escape' && session) session.hangup();
  });
}
function selectLine(l) {
  line = l;
  document.querySelectorAll('.line').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.line === l.id)));
  $('clock').textContent = `${clockLabel(l)} (sample)`;
}
function pressKey(d) {
  const k = document.querySelector(`.key[data-key="${CSS.escape(d)}"]`);
  if (k) { k.classList.add('pressed'); setTimeout(() => k.classList.remove('pressed'), 140); }
  if (!session || session.state !== 'live') return;
  if (!session.press(d)) log(`Pressed ${d}: ignored at this point of the call`);
}
function placeCall() {
  // Runs inside the click, so the audio element and the ring tone are allowed to play (iOS).
  if (session && session.state === 'live') {
    if (Date.now() - t0 < 800) return; // a double click starts one call, not two
    session.hangup();
  }
  try { audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)(); audioCtx.resume(); } catch { audioCtx = null; }
  $('journal').innerHTML = '';
  $('trail').innerHTML = '';
  visited = []; lastBlock = null; lastTeam = '';
  paintMap(null, false);
  t0 = Date.now();
  clearInterval(tick);
  tick = setInterval(() => { $('elapsed').textContent = fmt(Date.now() - t0); }, 500);
  $('elapsed').textContent = '0:00';
  $('hang').disabled = false;
  $('call').textContent = 'Restart call';
  setOutcome('live', line.note === 'Office closed' ? 'Calling after hours.' : 'Calling Blox.', `${clockLabel(line)}, sample clock. ${line.id === 'busy' ? 'Whichever team you choose will not answer.' : line.id === 'open' ? 'Whichever team you choose will answer.' : 'The office is closed at this time.'}`);
  log(`Call placed: ${line.title}, ${line.note.toLowerCase()} (sample)`);
  const l = line;
  session = new CallSession({ flow, player, now: () => new Date(l.now), dialStatus: () => l.dial, onUpdate });
  session.start();
}

async function main() {
  const text = await (await fetch('flow.yaml', { cache: 'no-store' })).text();
  flow = window.jsyaml.load(text);
  const errors = validateFlow(flow);
  if (errors.length) { setStatus('Flow file has problems', errors.join('; ')); return; }
  drawMap();
  paintMap(null, false);
  buildControls();
  selectLine(LINES[0]);
  showYaml(text);
  showTwiml((await import('./engine.js')).start(flow, { now: new Date(LINES[0].now) }), { path: '/voice' });
  showTests();
}
main();
