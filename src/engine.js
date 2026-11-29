// Call-flow engine: pure functions, no I/O, no clock of its own.
// The same file runs in the browser demo and in the TwiML handler (src/server.js).
//
// A call is a position { node, attempt } plus events:
//   { type: 'digit', value }        a key pressed during a menu
//   { type: 'timeout' }             a menu prompt ended with no key
//   { type: 'dial', status }        transfer result: completed | busy | no-answer | failed | canceled
//   { type: 'recorded' } / { type: 'empty' }   the message step ended with or without audio
// Every call to start() or advance() returns a Turn:
//   { plays: [messageKey], trail: [entry], wait }
// where wait is one of gather | dial | record | end.

export const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const KINDS = ['say', 'hours', 'menu', 'transfer', 'record', 'end'];
const DIAL_STATUSES = ['completed', 'busy', 'no-answer', 'failed'];
const MAX_HOPS = 50;

export class FlowError extends Error {}

function hhmm(text) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(text));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/** Day and minutes since midnight at `date` in the flow's time zone. */
export function localClock(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t).value;
  return { day: get('weekday').toLowerCase().slice(0, 3), minutes: Number(get('hour')) * 60 + Number(get('minute')) };
}

export function isOpen(flow, date) {
  const { day, minutes } = localClock(date, flow.timezone);
  const h = flow.hours;
  return h.days.includes(day) && minutes >= hhmm(h.open) && minutes < hhmm(h.close);
}

function kindOf(node) {
  // A say step may also carry `end`: it plays, then the call ends.
  const found = KINDS.filter((k) => k in node && !(k === 'end' && 'say' in node));
  return found.length === 1 ? found[0] : null;
}

/** Returns a list of problems; an empty list means the flow can run. */
export function validateFlow(flow) {
  const errors = [];
  const nodes = flow?.nodes || {};
  const messages = flow?.messages || {};
  const needNode = (from, to) => {
    if (!(to in nodes)) errors.push(`${from} points to unknown node "${to}"`);
  };
  const needMsgs = (from, list) => {
    for (const k of list || []) if (!(k in messages)) errors.push(`${from} uses unknown message "${k}"`);
  };
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: flow.timezone });
  } catch {
    errors.push(`unknown time zone "${flow?.timezone}"`);
  }
  const h = flow?.hours || {};
  if (hhmm(h.open) === null || hhmm(h.close) === null) errors.push('hours.open and hours.close must be HH:MM');
  else if (hhmm(h.open) >= hhmm(h.close)) errors.push('hours.open must be before hours.close');
  if (!Array.isArray(h.days) || !h.days.length || h.days.some((d) => !DAYS.includes(d))) {
    errors.push('hours.days must list days as sun, mon, tue, wed, thu, fri, sat');
  }
  for (const [key, msg] of Object.entries(messages)) {
    if (!msg?.file || !msg?.text) errors.push(`message "${key}" needs a file and a text`);
  }
  needNode('start', flow?.start);
  if (flow?.defaults?.unconfigured) needNode('defaults.unconfigured', flow.defaults.unconfigured);
  for (const [id, node] of Object.entries(nodes)) {
    const kind = kindOf(node || {});
    if (!kind) { errors.push(`node "${id}" needs exactly one of ${KINDS.join(', ')}`); continue; }
    if (kind === 'say') {
      needMsgs(id, node.say);
      if (!('next' in node) && !('end' in node)) errors.push(`node "${id}" needs next or end`);
      if ('next' in node) needNode(id, node.next);
    }
    if (kind === 'hours') { needNode(id, node.hours.open); needNode(id, node.hours.closed); }
    if (kind === 'menu') {
      const m = node.menu;
      needMsgs(id, m.prompt); needMsgs(id, m.invalid); needMsgs(id, m.no_input);
      for (const [key, to] of Object.entries(m.options || {})) {
        if (!/^[0-9*#]$/.test(key)) errors.push(`node "${id}" has option "${key}"; options are one key 0-9, * or #`);
        needNode(id, to);
      }
      if (!m.exhausted?.next) errors.push(`node "${id}" needs exhausted.next`);
      else { needNode(id, m.exhausted.next); needMsgs(id, m.exhausted.say); }
    }
    if (kind === 'transfer') {
      const t = node.transfer;
      needMsgs(id, t.announce);
      for (const s of DIAL_STATUSES) {
        if (!t.on?.[s]) errors.push(`node "${id}" has no route for transfer result "${s}"`);
        else needNode(id, t.on[s]);
      }
    }
    if (kind === 'record') {
      needMsgs(id, node.record.prompt);
      needNode(id, node.record.recorded); needNode(id, node.record.empty);
    }
  }
  return errors;
}

const labelOf = (flow, id) => flow.nodes[id]?.label || id;
const shortOf = (flow, id) => flow.nodes[id]?.short || labelOf(flow, id);

/** Walks from `id` through nodes that need no caller input, until the call waits or ends. */
function run(flow, id, turn, ctx, attempt = 1) {
  for (let hops = 0; hops < MAX_HOPS; hops++) {
    const node = flow.nodes[id];
    if (!node) throw new FlowError(`unknown node "${id}"`);
    const kind = kindOf(node);
    if (kind === 'say') {
      turn.trail.push({ node: id, label: labelOf(flow, id), short: shortOf(flow, id), kind });
      turn.plays.push(...node.say);
      if ('end' in node) return finish(turn, { type: 'end', node: id, outcome: node.end, label: labelOf(flow, id) });
      id = node.next; attempt = 1; continue;
    }
    if (kind === 'hours') {
      const open = isOpen(flow, ctx.now);
      turn.trail.push({ node: id, label: labelOf(flow, id), short: open ? 'Open' : 'Closed', kind, detail: open ? 'open' : 'closed' });
      id = open ? node.hours.open : node.hours.closed; attempt = 1; continue;
    }
    if (kind === 'menu') {
      turn.trail.push({ node: id, label: labelOf(flow, id), short: shortOf(flow, id), kind, attempt });
      return finish(turn, {
        type: 'gather', node: id, attempt, prompt: node.menu.prompt, numDigits: 1,
        timeout: flow.defaults.gather_timeout_seconds,
      });
    }
    if (kind === 'transfer') {
      const t = node.transfer;
      if (!t.target) {
        turn.trail.push({ node: id, label: labelOf(flow, id), short: shortOf(flow, id), kind, detail: 'not configured' });
        if (flow.messages.not_configured) turn.plays.push('not_configured');
        id = t.on?.unconfigured || flow.defaults.unconfigured; attempt = 1; continue;
      }
      turn.trail.push({ node: id, label: labelOf(flow, id), short: shortOf(flow, id), kind });
      turn.plays.push(...(t.announce || []));
      return finish(turn, {
        type: 'dial', node: id, label: labelOf(flow, id), target: t.target,
        timeout: t.timeout_seconds || flow.defaults.dial_timeout_seconds,
      });
    }
    if (kind === 'record') {
      turn.trail.push({ node: id, label: labelOf(flow, id), short: shortOf(flow, id), kind });
      turn.plays.push(...(node.record.prompt || []));
      return finish(turn, {
        type: 'record', node: id, maxSeconds: node.record.max_seconds || flow.defaults.record_max_seconds,
        finishOnKey: node.record.finish_on_key || '#',
      });
    }
    if (kind === 'end') {
      turn.trail.push({ node: id, label: labelOf(flow, id), short: shortOf(flow, id), kind });
      return finish(turn, { type: 'end', node: id, outcome: node.end, label: labelOf(flow, id) });
    }
    throw new FlowError(`node "${id}" has no step type`);
  }
  throw new FlowError(`more than ${MAX_HOPS} steps without waiting for the caller: check for a loop`);
}

function finish(turn, wait) {
  turn.wait = wait;
  return turn;
}

const newTurn = () => ({ plays: [], trail: [], wait: null });

export function start(flow, ctx) {
  return run(flow, flow.start, newTurn(), ctx);
}

/** One caller event at position { node, attempt }. Unknown positions restart the call cleanly. */
export function advance(flow, pos, event, ctx) {
  const node = flow.nodes[pos?.node];
  if (!node) {
    const turn = newTurn();
    turn.trail.push({ node: null, label: 'Unknown step, call restarted', short: 'Restart', kind: 'error' });
    return run(flow, flow.start, turn, ctx);
  }
  const kind = kindOf(node);
  const attempt = Math.max(1, Number(pos.attempt) || 1);
  const turn = newTurn();

  if (kind === 'menu') {
    const m = node.menu;
    const max = m.max_attempts || flow.defaults.max_attempts;
    const key = event.type === 'digit' ? String(event.value ?? '').slice(0, 1) : '';
    if (event.type === 'digit' && key && key in (m.options || {})) {
      turn.trail.push({ node: pos.node, label: `Pressed ${key}`, short: key, kind: 'key', key });
      return run(flow, m.options[key], turn, ctx);
    }
    let reason;
    if (event.type === 'digit' && key) reason = 'invalid';
    else if (event.type === 'timeout' || event.type === 'digit') reason = 'no_input';
    else return run(flow, pos.node, turn, ctx, attempt); // unrelated event: ask again, same attempt
    turn.trail.push(reason === 'invalid'
      ? { node: pos.node, label: `Pressed ${key}, not on the menu`, short: key, kind: 'invalid', key, attempt }
      : { node: pos.node, label: 'No key pressed', short: 'silence', kind: 'silence', attempt });
    turn.plays.push(...((reason === 'invalid' ? m.invalid : m.no_input) || []));
    if (attempt < max) return run(flow, pos.node, turn, ctx, attempt + 1);
    turn.trail.push({ node: pos.node, label: `${max} tries without a choice`, short: 'fallback', kind: 'exhausted' });
    turn.plays.push(...(m.exhausted.say || []));
    return run(flow, m.exhausted.next, turn, ctx);
  }

  if (kind === 'transfer') {
    if (event.type !== 'dial') return run(flow, pos.node, turn, ctx);
    const status = String(event.status || '');
    if (status === 'canceled') {
      turn.trail.push({ node: pos.node, label: 'Caller hung up during the transfer', short: 'hung up', kind: 'dial', status });
      return finish(turn, { type: 'end', node: pos.node, outcome: 'caller_left', label: 'Caller hung up' });
    }
    const known = DIAL_STATUSES.includes(status) ? status : 'failed';
    turn.trail.push({ node: pos.node, label: `Transfer result: ${known}`, short: known, kind: 'dial', status: known });
    return run(flow, node.transfer.on[known], turn, ctx);
  }

  if (kind === 'record') {
    if (event.type === 'recorded') {
      turn.trail.push({ node: pos.node, label: 'Message recorded', short: 'recorded', kind: 'recorded' });
      return run(flow, node.record.recorded, turn, ctx);
    }
    if (event.type === 'empty') {
      turn.trail.push({ node: pos.node, label: 'No message left', short: 'empty', kind: 'empty' });
      return run(flow, node.record.empty, turn, ctx);
    }
    return run(flow, pos.node, turn, ctx);
  }

  // say / hours / end nodes never wait for the caller: replay from there.
  return run(flow, pos.node, turn, ctx);
}
