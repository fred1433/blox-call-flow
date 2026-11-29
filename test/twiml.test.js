// Synthetic Twilio requests against the handler. Expected TwiML is written out by hand.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { loadFlow, ROOT } from '../src/load-flow.js';
import { handle } from '../src/handler.js';
import { makeServer } from '../src/server.js';

const flow = loadFlow();
const SUN_10 = new Date('2026-11-29T07:00:00Z');
const FRI_10 = new Date('2026-11-27T07:00:00Z');
const realAudio = (f) => existsSync(`${ROOT}site/audio/${f}`);
const call = (path, query = {}, form = {}, { now = SUN_10, audioExists = realAudio, baseUrl = '' } = {}) =>
  handle({ method: 'POST', path, query, form }, { flow, now, baseUrl, audioBase: `${baseUrl}/audio`, audioExists });
const doc = (inner) => `<?xml version="1.0" encoding="UTF-8"?>\n<Response>${inner}</Response>\n`;
const ENTITY_SAFE = /&(?!amp;|lt;|gt;|quot;)/;

describe('TwiML handler', () => {
  it('POST /voice on Sunday 10:00 plays the greeting and waits for one key', () => {
    const r = call('/voice');
    assert.equal(r.status, 200);
    assert.equal(r.headers['Content-Type'], 'text/xml; charset=utf-8');
    assert.equal(r.body, doc('<Play>/audio/greeting.mp3</Play>'
      + '<Gather input="dtmf" numDigits="1" finishOnKey="" timeout="6" action="/voice/step?node=main_menu&amp;attempt=1&amp;ev=digit" method="POST"><Play>/audio/menu.mp3</Play></Gather>'
      + '<Redirect method="POST">/voice/step?node=main_menu&amp;attempt=1&amp;ev=timeout</Redirect>'));
  });
  it('Key 2 dials the blockchain sample line over SIP', () => {
    const r = call('/voice/step', { node: 'main_menu', attempt: '1', ev: 'digit' }, { Digits: '2' });
    assert.equal(r.body, doc('<Play>/audio/connect_chain.mp3</Play>'
      + '<Dial timeout="20" action="/voice/step?node=chain&amp;attempt=1&amp;ev=dial" method="POST"><Sip>sip:blockchain-team@pbx.example.invalid</Sip></Dial>'));
  });
  it('Silence after the menu (the Gather falls through) asks again with try 2', () => {
    const r = call('/voice/step', { node: 'main_menu', attempt: '1', ev: 'timeout' });
    assert.equal(r.body, doc('<Play>/audio/no_input.mp3</Play>'
      + '<Gather input="dtmf" numDigits="1" finishOnKey="" timeout="6" action="/voice/step?node=main_menu&amp;attempt=2&amp;ev=digit" method="POST"><Play>/audio/menu.mp3</Play></Gather>'
      + '<Redirect method="POST">/voice/step?node=main_menu&amp;attempt=2&amp;ev=timeout</Redirect>'));
  });
  it('An answered transfer hangs up when the call ends', () => {
    const r = call('/voice/step', { node: 'apps', attempt: '1', ev: 'dial' }, { DialCallStatus: 'completed' });
    assert.equal(r.body, doc('<Hangup/>'));
  });
  it('Busy, no-answer and failed transfers offer a message, another team or reception', () => {
    for (const status of ['busy', 'no-answer', 'failed']) {
      const r = call('/voice/step', { node: 'ai_vision', attempt: '1', ev: 'dial' }, { DialCallStatus: status });
      assert.equal(r.body, doc('<Gather input="dtmf" numDigits="1" finishOnKey="" timeout="6" action="/voice/step?node=team_unavailable&amp;attempt=1&amp;ev=digit" method="POST"><Play>/audio/team_unavailable.mp3</Play></Gather>'
        + '<Redirect method="POST">/voice/step?node=team_unavailable&amp;attempt=1&amp;ev=timeout</Redirect>'), status);
    }
  });
  it('Friday 10:00: closed message, then a recording step that ends on #', () => {
    const r = call('/voice', {}, {}, { now: FRI_10 });
    assert.equal(r.body, doc('<Play>/audio/greeting.mp3</Play><Play>/audio/closed.mp3</Play><Play>/audio/leave_message.mp3</Play>'
      + '<Record action="/voice/step?node=take_message&amp;attempt=1&amp;ev=record" method="POST" maxLength="120" finishOnKey="#" playBeep="true" timeout="5"/>'
      + '<Redirect method="POST">/voice/step?node=take_message&amp;attempt=1&amp;ev=record</Redirect>'));
  });
  it('A recording with audio ends with thanks; an empty one says no message arrived', () => {
    const q = { node: 'take_message', attempt: '1', ev: 'record' };
    assert.equal(call('/voice/step', q, { RecordingDuration: '7' }).body, doc('<Play>/audio/message_thanks.mp3</Play><Hangup/>'));
    assert.equal(call('/voice/step', q, { RecordingDuration: '0' }).body, doc('<Play>/audio/no_message.mp3</Play><Hangup/>'));
    assert.equal(call('/voice/step', q, {}).body, doc('<Play>/audio/no_message.mp3</Play><Hangup/>'));
  });
  it('A missing recording is spoken with <Say> so the call still works', () => {
    const r = call('/voice', {}, {}, { audioExists: (f) => f !== 'menu.mp3' });
    assert.match(r.body, /<Gather [^>]+><Say>For enterprise application development, including Oracle APEX, press 1\./);
    assert.doesNotMatch(r.body, /menu\.mp3/);
  });
  it('A public base URL makes every link absolute', () => {
    const r = call('/voice', {}, {}, { baseUrl: 'https://calls.example.invalid' });
    assert.match(r.body, /<Play>https:\/\/calls\.example\.invalid\/audio\/greeting\.mp3<\/Play>/);
    assert.match(r.body, /action="https:\/\/calls\.example\.invalid\/voice\/step\?node=main_menu/);
  });
  it('No response along any path dials a phone number, and every & is escaped', () => {
    const bodies = [
      call('/voice').body, call('/voice', {}, {}, { now: FRI_10 }).body,
      ...['1', '2', '3', '4', '0', '*', '9'].map((d) => call('/voice/step', { node: 'main_menu', attempt: '1', ev: 'digit' }, { Digits: d }).body),
      ...['1', '2', '0'].map((d) => call('/voice/step', { node: 'team_unavailable', attempt: '1', ev: 'digit' }, { Digits: d }).body),
    ];
    for (const b of bodies) {
      assert.doesNotMatch(b, /<Number>/);
      assert.doesNotMatch(b, ENTITY_SAFE);
    }
  });
  it('Unknown paths get 404 and methods other than POST get 405', () => {
    assert.equal(call('/nope').status, 404);
    for (const method of ['GET', 'PUT']) {
      const r = handle({ method, path: '/voice/step', query: { node: 'main_menu', attempt: '1', ev: 'digit', Digits: '1' } }, { flow, now: SUN_10, audioExists: realAudio });
      assert.equal(r.status, 405, method);
      assert.equal(r.headers.Allow, 'POST', method);
    }
  });
  it('# at the menu is a wrong key on the phone, as on the page', () => {
    const r = call('/voice/step', { node: 'main_menu', attempt: '1', ev: 'digit' }, { Digits: '#' });
    assert.match(r.body, /^<\?xml[^]*<Response><Play>\/audio\/invalid\.mp3<\/Play><Gather [^>]*finishOnKey=""/);
  });
  it('A request for a step named __proto__, constructor or toString restarts at the greeting', () => {
    for (const node of ['__proto__', 'constructor', 'toString']) {
      const r = call('/voice/step', { node, attempt: '1', ev: 'digit' }, { Digits: '1' });
      assert.equal(r.status, 200, node);
      assert.match(r.body, /^<\?xml[^]*<Response><Play>\/audio\/greeting\.mp3<\/Play><Gather /, node);
    }
  });
  it('If the engine fails on a request, the caller goes back to the greeting', () => {
    const broken = structuredClone(flow);
    broken.nodes.apps.transfer.on.failed = 'gone';
    const r = handle({ method: 'POST', path: '/voice/step', query: { node: 'apps', attempt: '1', ev: 'dial' }, form: { DialCallStatus: 'failed' } },
      { flow: broken, now: SUN_10, audioExists: realAudio });
    assert.equal(r.status, 200);
    assert.match(r.body, /<Response><Play>\/audio\/greeting\.mp3<\/Play><Gather /);
  });
  it('A base URL ending in / gives no double slash, and recordings follow it', () => {
    const r = handle({ method: 'POST', path: '/voice', query: {}, form: {} }, { flow, now: SUN_10, baseUrl: 'https://calls.example.invalid/', audioExists: realAudio });
    assert.match(r.body, /<Play>https:\/\/calls\.example\.invalid\/audio\/greeting\.mp3<\/Play>/);
    assert.match(r.body, /action="https:\/\/calls\.example\.invalid\/voice\/step\?node=main_menu/);
    assert.doesNotMatch(r.body, /invalid\/\//);
  });
  it('Without an audio check the handler speaks the texts instead of failing', () => {
    const r = handle({ method: 'POST', path: '/voice', query: {}, form: {} }, { flow, now: SUN_10 });
    assert.equal(r.status, 200);
    assert.match(r.body, /<Say>Thank you for calling Blox\.<\/Say>/);
  });
  it('The local server answers a webhook, serves the recordings and survives a bad step name', async () => {
    const server = makeServer({ flow, clock: () => SUN_10 });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const v = await fetch(`${base}/voice/step?node=main_menu&attempt=1&ev=digit`, { method: 'POST', body: new URLSearchParams({ Digits: '1' }) });
      assert.equal(v.status, 200);
      assert.match(await v.text(), /<Sip>sip:apps-team@pbx\.example\.invalid<\/Sip>/);
      const a = await fetch(`${base}/audio/greeting.mp3`);
      assert.equal(a.headers.get('content-type'), 'audio/mpeg');
      assert.equal((await fetch(`${base}/audio/..%2Fflow.yaml`)).status, 404);
      const bad = await fetch(`${base}/voice/step?node=__proto__&attempt=1&ev=digit`, { method: 'POST', body: new URLSearchParams({ Digits: '1' }) });
      assert.equal(bad.status, 200);
      assert.match(await bad.text(), /greeting\.mp3/);
      const after = await fetch(`${base}/voice`, { method: 'POST' });
      assert.equal(after.status, 200, 'the server still answers after a bad request');
    } finally {
      server.close();
    }
  });
});
