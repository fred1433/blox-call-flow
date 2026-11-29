// HTTP-shaped handler with no network code, so tests can send synthetic Twilio requests.
// Twilio is expected to call it with POST (the default for voice webhooks); other methods get 405.
import { advance, start } from './engine.js';
import { renderTwiml } from './twiml.js';

function eventFrom(ev, form) {
  if (ev === 'digit') return form.Digits ? { type: 'digit', value: form.Digits } : { type: 'timeout' };
  if (ev === 'timeout') return { type: 'timeout' };
  if (ev === 'dial') return { type: 'dial', status: form.DialCallStatus };
  if (ev === 'record') return Number(form.RecordingDuration) > 0 ? { type: 'recorded' } : { type: 'empty' };
  return { type: 'unknown' };
}

const xml = (body) => ({ status: 200, headers: { 'Content-Type': 'text/xml; charset=utf-8' }, body });

/**
 * req: { method, path, query: {}, form: {} }
 * env: { flow, now: Date, baseUrl, audioBase, audioExists(file) }
 *   audioBase defaults to `${baseUrl}/audio`; without audioExists every message is spoken with <Say>.
 */
export function handle(req, env) {
  if (req.method !== 'POST') return { status: 405, headers: { Allow: 'POST' }, body: 'Method not allowed\n' };
  const baseUrl = String(env.baseUrl || '').replace(/\/+$/, '');
  const opts = { baseUrl, audioBase: env.audioBase || `${baseUrl}/audio`, audioExists: env.audioExists || (() => false) };
  const ctx = { now: env.now };
  if (req.path !== '/voice' && req.path !== '/voice/step') {
    return { status: 404, headers: { 'Content-Type': 'text/plain' }, body: 'Not found\n' };
  }
  try {
    if (req.path === '/voice') return xml(renderTwiml(env.flow, start(env.flow, ctx), opts));
    const q = req.query || {};
    const turn = advance(env.flow, { node: q.node, attempt: q.attempt }, eventFrom(q.ev, req.form || {}), ctx);
    return xml(renderTwiml(env.flow, turn, opts));
  } catch {
    // Whatever went wrong with this request, the caller starts again at the greeting.
    try {
      return xml(renderTwiml(env.flow, start(env.flow, ctx), opts));
    } catch {
      return xml('<?xml version="1.0" encoding="UTF-8"?>\n<Response><Hangup/></Response>\n');
    }
  }
}
