// Turns an engine Turn into TwiML. Twilio keeps no state between webhooks, so the
// position (node, attempt) travels in each action URL.
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function stepUrl(base, node, attempt, ev) {
  const q = new URLSearchParams({ node, attempt: String(attempt), ev });
  return `${base}/voice/step?${q}`;
}

function play(flow, key, opts) {
  const msg = flow.messages[key];
  if (opts.audioExists(msg.file)) return `<Play>${esc(`${opts.audioBase}/${msg.file}`)}</Play>`;
  return `<Say>${esc(msg.text)}</Say>`; // recording missing: the line still speaks
}

function dialTarget(target) {
  if (target.startsWith('sip:')) return `<Sip>${esc(target)}</Sip>`;
  if (target.startsWith('client:')) return `<Client>${esc(target.slice(7))}</Client>`;
  return `<Number>${esc(target)}</Number>`;
}

/**
 * opts: { baseUrl: '' or 'https://host', audioBase: '/audio', audioExists(file) -> bool }
 */
export function renderTwiml(flow, turn, opts) {
  const out = turn.plays.map((k) => play(flow, k, opts));
  const w = turn.wait;
  const url = (ev, attempt = w.attempt || 1) => esc(stepUrl(opts.baseUrl, w.node, attempt, ev));
  if (w.type === 'gather') {
    out.push(`<Gather input="dtmf" numDigits="${w.numDigits}" timeout="${w.timeout}" action="${url('digit')}" method="POST">`
      + w.prompt.map((k) => play(flow, k, opts)).join('') + '</Gather>');
    // A Gather that ends with no key falls through to the next verb: send that to the engine as silence.
    out.push(`<Redirect method="POST">${url('timeout')}</Redirect>`);
  } else if (w.type === 'dial') {
    out.push(`<Dial timeout="${w.timeout}" action="${url('dial')}" method="POST">${dialTarget(w.target)}</Dial>`);
  } else if (w.type === 'record') {
    out.push(`<Record action="${url('record')}" method="POST" maxLength="${w.maxSeconds}" finishOnKey="${esc(w.finishOnKey)}" playBeep="true" timeout="5"/>`);
    out.push(`<Redirect method="POST">${url('empty')}</Redirect>`);
  } else {
    out.push('<Hangup/>');
  }
  return `<?xml version="1.0" encoding="UTF-8"?>\n<Response>${out.join('')}</Response>\n`;
}
