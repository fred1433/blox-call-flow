// HTTP-shaped handler with no network code, so tests can send synthetic Twilio requests.
import { advance, start } from './engine.js';
import { renderTwiml } from './twiml.js';

function eventFrom(ev, form) {
  if (ev === 'digit') return form.Digits ? { type: 'digit', value: form.Digits } : { type: 'timeout' };
  if (ev === 'timeout') return { type: 'timeout' };
  if (ev === 'dial') return { type: 'dial', status: form.DialCallStatus };
  if (ev === 'record') return Number(form.RecordingDuration) > 0 ? { type: 'recorded' } : { type: 'empty' };
  if (ev === 'empty') return { type: 'empty' };
  return { type: 'unknown' };
}

/**
 * req: { method, path, query: {}, form: {} }
 * env: { flow, now: Date, baseUrl, audioBase, audioExists(file) }
 */
export function handle(req, env) {
  const xml = (body) => ({ status: 200, headers: { 'Content-Type': 'text/xml; charset=utf-8' }, body });
  if (!['GET', 'POST'].includes(req.method)) return { status: 405, headers: { Allow: 'GET, POST' }, body: 'Method not allowed\n' };
  const opts = { baseUrl: env.baseUrl || '', audioBase: env.audioBase || '/audio', audioExists: env.audioExists };
  const ctx = { now: env.now };
  if (req.path === '/voice') return xml(renderTwiml(env.flow, start(env.flow, ctx), opts));
  if (req.path === '/voice/step') {
    const q = req.query || {};
    const turn = advance(env.flow, { node: q.node, attempt: q.attempt }, eventFrom(q.ev, req.form || {}), ctx);
    return xml(renderTwiml(env.flow, turn, opts));
  }
  return { status: 404, headers: { 'Content-Type': 'text/plain' }, body: 'Not found\n' };
}
