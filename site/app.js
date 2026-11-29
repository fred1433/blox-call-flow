// Page wiring: the call itself is run by session.js and engine.js, the same files the tests cover.
import { validateFlow, localClock, start } from './engine.js';
import { CallControl, CallSession } from './session.js';
import { renderTwiml } from './twiml.js';

const $ = (id) => document.getElementById(id);
const LINES = [
  { id: 'open', name: 'Answers', when: 'Sun 10:00', now: '2026-11-29T07:00:00Z', dial: 'completed', note: 'Whichever team you choose answers.' },
  { id: 'closed', name: 'Closed', when: 'Fri 10:00', now: '2026-11-27T07:00:00Z', dial: 'completed', note: 'Friday is outside the sample hours.' },
  { id: 'busy', name: 'No answer', when: 'Sun 10:00', now: '2026-11-29T07:00:00Z', dial: 'no-answer', note: 'Whichever team you choose does not answer.' },
];
const KEYS = [['1', ''], ['2', 'ABC'], ['3', 'DEF'], ['4', 'GHI'], ['5', 'JKL'], ['6', 'MNO'], ['7', 'PQRS'], ['8', 'TUV'], ['9', 'WXYZ'], ['*', ''], ['0', '+'], ['#', '']];
const DAY_NAMES = { sun: 'Sunday', mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday', fri: 'Friday', sat: 'Saturday' };
const NARROW = matchMedia('(max-width: 980px)');
const SMALL_MAP = matchMedia('(max-width: 600px)');

let flow;
let selected = LINES[0];
let control = null;
let t0 = 0;
let tick = null;
let meterAnim = null;
let ring = null;
let audioCtx = null;
let lastBlock = null;
let visited = [];
let ended = false;
let lastTeam = '';
const live = () => control?.session?.state === 'live';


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
// Two drawings of the same route: wide (left to right) and narrow (top to bottom, no sideways scroll).
const TEAMS = ['apps', 'chain', 'ai', 'video', 'reception'];
const LAYOUTS = {
  wide: {
    box: [740, 388], S: 25, H: 20,
    blocks: {
      greeting: [48, 172, 'above', ['Greeting']], hours: [146, 172, 'above', ['Hours']], menu: [244, 172, 'above', ['Menu']],
      apps: [372, 48, 'right', ['Enterprise apps']], chain: [372, 110, 'right', ['Blockchain']], ai: [372, 172, 'right', ['AI & vision']],
      video: [372, 234, 'right', ['Video']], reception: [372, 296, 'right', ['Reception']],
      connected: [588, 82, 'right', ['Connected']], unavail: [588, 206, 'right', ['Team unavailable']], message: [588, 340, 'right', ['Message']],
      closed: [244, 340, 'below', ['Closed']],
    },
    back: 'M 566 208 C 510 198 460 193 420 193 C 350 193 292 192 266 180',
  },
  narrow: {
    box: [360, 478], S: 19, H: 15,
    blocks: {
      greeting: [158, 38, 'right', ['Greeting']], hours: [158, 100, 'right', ['Hours']], menu: [158, 162, 'right', ['Menu']],
      apps: [30, 262, 'below', ['Enterprise', 'apps']], chain: [94, 262, 'below', ['Blockchain']], ai: [158, 262, 'below', ['AI &', 'vision']],
      video: [222, 262, 'below', ['Video']], reception: [286, 262, 'below', ['Reception']],
      connected: [62, 420, 'below', ['Connected']], unavail: [196, 420, 'below', ['Team', 'unavailable']], message: [332, 420, 'below', ['Message']],
      closed: [332, 162, 'above', ['Closed']],
    },
    back: 'M 194 400 Q 192 262 170 178',
  },
};
const NODE_BLOCK = {
  greeting: 'greeting', hours_check: 'hours', main_menu: 'menu', apps: 'apps', chain: 'chain', ai_vision: 'ai',
  video: 'video', reception: 'reception', team_unavailable: 'unavail', after_hours: 'closed',
  take_message: 'message', message_left: 'message', no_message: 'message', connected: 'connected',
};
// [from, to, ghost, options]. Ghost edges stay hidden until a call takes them, so the map reads at rest.
// fromOut / toOut: the edge meets a team after its label, so no line crosses a name.
const EDGES = [
  ['greeting', 'hours'], ['hours', 'menu'], ['hours', 'closed'], ['closed', 'message'],
  ...TEAMS.map((t) => ['menu', t]),
  ...TEAMS.map((t) => [t, 'connected', true, { fromOut: true }]),
  ...TEAMS.slice(0, 4).map((t) => [t, 'unavail', true, { fromOut: true }]),
  ['unavail', 'message'], ['reception', 'message', false, { fromOut: true }],
  ['unavail', 'reception', true, { toOut: true }], ['unavail', 'menu', true, { back: true }],
];
const NS = 'http://www.w3.org/2000/svg';
const el = (tag, attrs = {}, parent) => {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (parent) parent.appendChild(e);
  return e;
};
const pts = (a) => a.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
let layoutName = '';

function drawMap() {
  layoutName = SMALL_MAP.matches ? 'narrow' : 'wide';
  const L = LAYOUTS[layoutName];
  const { S, H } = L;
  const k = 0.58 * S;
  const svg = $('map');
  svg.replaceChildren();
  svg.setAttribute('viewBox', `0 0 ${L.box[0]} ${L.box[1]}`);
  svg.dataset.layout = layoutName;
  const edges = el('g', {}, svg);
  const cubes = el('g', {}, svg);
  const labels = el('g', { class: 'labels' }, svg);
  const out = {};
  for (const [id, [x, y, side, lines]] of Object.entries(L.blocks)) {
    const t = el('text', { 'data-label': id }, labels);
    lines.forEach((ln, i) => {
      const span = el('tspan', {}, t);
      span.textContent = ln;
      if (side === 'right') { span.setAttribute('x', x + S + 8); span.setAttribute('y', y - 3); }
      else {
        span.setAttribute('x', x);
        span.setAttribute('y', side === 'above' ? y - H - k - 9 : y + k + 19 + i * 14);
      }
    });
    if (side !== 'right') t.setAttribute('text-anchor', 'middle');
    // Where an edge leaves (or reaches) this block without crossing its name.
    out[id] = side === 'right'
      ? { x: x + S + 8 + t.getComputedTextLength() + 6, y: y - 7 }
      : side === 'below' ? { x, y: y + k + 25 + (lines.length - 1) * 14 } : { x, y };
  }
  for (const [a, b, ghost, opt = {}] of EDGES) {
    const cls = ghost ? 'edge ghost' : 'edge';
    if (opt.back) { el('path', { class: cls, d: L.back, 'data-edge': `${a}>${b}` }, edges); continue; }
    const [ax, ay] = L.blocks[a];
    const [bx, by] = L.blocks[b];
    const p = opt.fromOut ? out[a] : { x: ax, y: ay };
    const q = opt.toOut ? out[b] : { x: bx, y: by };
    el('line', { class: cls, x1: p.x, y1: p.y, x2: q.x, y2: q.y, 'data-edge': `${a}>${b}` }, edges);
  }
  const order = Object.entries(L.blocks).sort((m, n) => (m[1][1] - n[1][1]) || (m[1][0] - n[1][0]));
  for (const [id, [x, y]] of order) {
    el('ellipse', { class: 'shadow', cx: x, cy: y + k + 2, rx: S + 2, ry: k, 'data-shadow': id }, cubes);
    const g = el('g', { class: 'blk', 'data-blk': id }, cubes);
    el('polygon', { class: 'lf', points: pts([[x - S, y - H], [x, y - H + k], [x, y + k], [x - S, y]]) }, g);
    el('polygon', { class: 'rt', points: pts([[x, y - H + k], [x + S, y - H], [x + S, y], [x, y + k]]) }, g);
    el('polygon', { class: 'top', points: pts([[x, y - H - k], [x + S, y - H], [x, y - H + k], [x - S, y - H]]) }, g);
  }
}

function paintMap(current, isEnd) {
  const svg = $('map');
  svg.classList.toggle('live', visited.length > 0);
  svg.querySelectorAll('.blk').forEach((g) => {
    const id = g.dataset.blk;
    g.classList.toggle('seen', visited.includes(id));
    g.classList.toggle('now', id === current && !isEnd);
    g.classList.toggle('end', id === current && !!isEnd);
  });
  svg.querySelectorAll('text').forEach((t) => {
    const id = t.dataset.label;
    t.setAttribute('class', id === current ? 'now' : visited.includes(id) ? 'seen' : '');
  });
  svg.querySelectorAll('.shadow').forEach((s) => s.classList.toggle('on', s.dataset.shadow === current));
  const lit = new Set();
  for (let i = 1; i < visited.length; i++) lit.add(`${visited[i - 1]}>${visited[i]}`);
  svg.querySelectorAll('.edge').forEach((e) => e.classList.toggle('on', lit.has(e.dataset.edge)));
}

function enterBlock(nodeId) {
  const b = NODE_BLOCK[nodeId];
  if (!b || b === lastBlock) return;
  lastBlock = b;
  visited.push(b);
  paintMap(b, false);
}

// ---------- journal, screen and the current step ----------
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
const sampleHours = () => `${DAY_NAMES[flow.hours.days[0]]} to ${DAY_NAMES[flow.hours.days.at(-1)]} ${flow.hours.open} to ${flow.hours.close}`;
/** "1 Enterprise apps, 2 Blockchain, ..." read from the menu in flow.yaml. */
function keysText(nodeId) {
  const rank = (k) => '1234567890*#'.indexOf(k);
  return Object.entries(flow.nodes[nodeId].menu.options)
    .sort((a, b) => rank(a[0]) - rank(b[0]))
    .map(([key, to]) => (to === nodeId ? `${key} repeats` : `${key} ${flow.nodes[to].short || flow.nodes[to].label}`))
    .join(', ');
}

function onUpdate(u, s) {
  if (s !== control.session) return;
  if (u.type !== 'ringing') ringStop();
  if (u.type === 'turn') { showTwiml(u.turn, u.cause); return; }
  if (u.type === 'trail') {
    const e = u.entry;
    const l = s.line;
    if (e.kind === 'say') { log(e.label, 'k'); if (e.node === 'greeting') setOutcome('live', 'Greeting', `${clockLabel(l)}, sample clock. ${l.note}`); }
    else if (e.kind === 'hours') {
      log(`Hours check: ${e.detail} (${clockLabel(l)}; sample hours ${sampleHours()})`);
      setOutcome('live', `Hours check: ${e.detail}`, `Sample hours ${sampleHours()}, Bahrain time.`);
    } else if (e.kind === 'menu') {
      log(e.attempt > 1 ? `${e.label}, try ${e.attempt} of ${flow.defaults.max_attempts}` : e.label, 'k');
      setOutcome('live', e.attempt > 1 ? `${e.label}, try ${e.attempt} of ${flow.defaults.max_attempts}` : e.label, `Keys: ${keysText(e.node)}.`);
    } else if (e.kind === 'key') log(`Pressed ${e.key}`);
    else if (e.kind === 'invalid') log(`Pressed ${e.key}: not on this menu`);
    else if (e.kind === 'silence') log(`No key within ${flow.defaults.gather_timeout_seconds} seconds`);
    else if (e.kind === 'exhausted') log(e.label);
    else if (e.kind === 'transfer') {
      if (!e.detail) lastTeam = e.label;
      log(e.detail ? `${e.label}: line not set up` : `Transfer to ${e.label} (sample line)`, 'k');
      setOutcome('live', e.label, e.detail ? 'This line is not set up: the call goes to the message step.' : 'Sample line, simulated ringing.');
    } else if (e.kind === 'dial') log(`Transfer result: ${e.status} (simulated)`);
    else if (e.kind === 'record') {
      log('Message step (simulated, microphone stays off)', 'k');
      setOutcome('live', 'Message', 'Simulated: the microphone stays off. Press # to finish.');
    } else if (e.kind === 'recorded') log('Caller pressed # to finish the message');
    else if (e.kind === 'empty') log('No # within the wait: no message');
    else if (e.kind === 'end') log(e.label, 'k');
    else if (e.kind === 'error') log(e.label, 'warn');
    if (e.node === 'after_hours') setOutcome('live', 'Closed', `Outside the sample hours (${sampleHours()}).`);
    if (e.node) enterBlock(e.node);
    return;
  }
  if (u.type === 'play') {
    setStatus(u.inMenu ? 'Keys open' : 'Playing recording', u.text);
    meter(0);
    return;
  }
  if (u.type === 'wait') {
    liveKeys(u.wait);
    if (u.wait.type === 'dial') setStatus(`Ringing ${flow.nodes[u.wait.node].label}`, `Sample line ${u.wait.target}. On a real line this rings for up to ${u.wait.timeout} seconds.`);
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
  if (u.type === 'end') endCall(u, s);
}

function endCall(u, s) {
  clearInterval(tick);
  meter(0);
  liveKeys(null);
  ringStop();
  $('hang').disabled = true;
  $('call').textContent = 'Call again';
  const at = NODE_BLOCK[u.node] || lastBlock;
  if (u.outcome === 'connected') {
    setOutcome('end-good', `Transfer completed: ${lastTeam}.`, 'Simulated transfer to a sample line; the conversation itself is left out.');
    setStatus('Transfer completed', 'Call handed to the team (simulated).');
    log('Transfer completed, call ended', 'k');
  } else if (u.outcome === 'message') {
    setOutcome('end-message', 'Message step completed.', 'Simulated: nothing recorded or sent.');
    setStatus('Call ended', 'Message step completed. Simulated: nothing recorded or sent.');
  } else if (u.outcome === 'no_message') {
    setOutcome('end-message', 'Goodbye, no message left.', `No # within ${s.recordSilenceSeconds} seconds, so the line ended the call politely.`);
    setStatus('Call ended', 'No message left.');
  } else {
    setOutcome('idle', 'You hung up.', 'Pick a situation or press Call again.');
    setStatus('Call ended', 'You hung up.');
    log('You hung up', 'k');
  }
  ended = u.outcome !== 'hung_up';
  paintMap(at, ended);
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
function showSelected(l) {
  selected = l;
  document.querySelectorAll('.sit').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.line === l.id)));
  $('clock').textContent = `${clockLabel(l)} (sample)`;
}
/** Called by CallControl once it has decided a new call starts (never for an ignored double click). */
function newCall(l) {
  showSelected(l);
  $('journal').innerHTML = '';
  visited = []; lastBlock = null; lastTeam = ''; ended = false;
  paintMap(null, false);
  t0 = Date.now();
  clearInterval(tick);
  tick = setInterval(() => { $('elapsed').textContent = fmt(Date.now() - t0); }, 500);
  $('elapsed').textContent = '0:00';
  $('hang').disabled = false;
  $('call').textContent = 'Restart call';
  setOutcome('live', l.id === 'closed' ? 'Calling after hours.' : 'Calling Blox.', `${clockLabel(l)}, sample clock. ${l.note}`);
  log(`Call placed: ${l.name.toLowerCase()}, ${clockLabel(l)} (sample)`);
  const s = new CallSession({ flow, player, now: () => new Date(l.now), dialStatus: () => l.dial, onUpdate });
  s.line = l;
  return s;
}
function call(l) {
  // Runs inside the click, so the audio element and the ring tone are allowed to play (iOS).
  try { audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)(); audioCtx.resume(); } catch { audioCtx = null; }
  control.choose(l);
}
function buildControls() {
  for (const l of LINES) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'sit';
    b.dataset.line = l.id;
    b.setAttribute('aria-pressed', String(l === selected));
    b.setAttribute('aria-label', `Call: ${l.name}, ${clockLabel(l)}`);
    b.innerHTML = '<b></b><span></span>';
    b.querySelector('b').textContent = l.name;
    b.querySelector('span').textContent = l.when;
    b.addEventListener('click', () => call(l));
    $('situations').appendChild(b);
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
  $('call').addEventListener('click', () => call(selected));
  $('hang').addEventListener('click', () => control.session && control.session.hangup());
  document.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (/^[0-9*#]$/.test(e.key)) { pressKey(e.key); e.preventDefault(); }
    else if (e.key === 'Escape' && control.session) control.session.hangup();
  });
}
function pressKey(d) {
  const k = document.querySelector(`.key[data-key="${CSS.escape(d)}"]`);
  if (k) { k.classList.add('pressed'); setTimeout(() => k.classList.remove('pressed'), 140); }
  if (!live()) return;
  if (!control.session.press(d)) log(`Pressed ${d}: ignored at this point of the call`);
}
/** Below 980 px the current step and the outcome sit inside the phone, just above the keypad. */
function placeOutcome() {
  const o = $('outcome');
  if (NARROW.matches) $('phone').insertBefore(o, $('keypad'));
  else $('route').prepend(o);
}

async function main() {
  let text;
  try {
    if (!window.jsyaml) throw new Error('js-yaml did not load');
    const r = await fetch('flow.yaml', { cache: 'no-store' });
    if (!r.ok) throw new Error(`flow.yaml answered ${r.status}`);
    text = await r.text();
    flow = window.jsyaml.load(text);
    const errors = validateFlow(flow);
    if (errors.length) throw new Error(errors.join('; '));
  } catch (err) {
    setStatus('The demo could not start', `The flow file did not load (${err.message}). Reload the page; the code is on GitHub.`);
    setOutcome('idle', 'The demo could not start.', 'Reload the page to try again.');
    $('call').disabled = true;
    return;
  }
  control = new CallControl({ create: newCall });
  placeOutcome();
  NARROW.addEventListener('change', placeOutcome);
  try { await Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 1500))]); } catch {}
  drawMap();
  paintMap(null, false);
  SMALL_MAP.addEventListener('change', () => { drawMap(); paintMap(lastBlock, ended); });
  buildControls();
  showSelected(LINES[0]);
  setOutcome('idle', 'Answers: Sunday 10:00.', `${LINES[0].note} Press Call Blox, or pick another situation.`);
  showYaml(text);
  showTwiml(start(flow, { now: new Date(LINES[0].now) }), { path: '/voice' });
  showTests();
}
main();
