// Expected values below are written by hand from the intended behaviour, not read from flow.yaml.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { loadFlow, ROOT } from '../src/load-flow.js';
import { advance, FlowError, isOpen, start, validateFlow } from '../src/engine.js';

const flow = loadFlow();
const at = (iso) => ({ now: new Date(iso) });
const SUN_10 = at('2026-11-29T07:00:00Z'); // Sunday 10:00 in Bahrain (UTC+3)
const FRI_10 = at('2026-11-27T07:00:00Z'); // Friday 10:00 in Bahrain
const step = (node, attempt, event, ctx = SUN_10) => advance(flow, { node, attempt }, event, ctx);
const key = (value) => ({ type: 'digit', value });
const SILENCE = { type: 'timeout' };
const clone = () => structuredClone(flow);

describe('Hours and the clock', () => {
  it('Sunday 10:00 Bahrain time: the greeting plays, then the menu waits for a key', () => {
    const t = start(flow, SUN_10);
    assert.deepEqual(t.plays, ['greeting']);
    assert.deepEqual(t.wait, { type: 'gather', node: 'main_menu', attempt: 1, prompt: ['menu'], numDigits: 1, timeout: 6 });
  });
  it('Friday 10:00: the closed message plays, then the message step', () => {
    const t = start(flow, FRI_10);
    assert.deepEqual(t.plays, ['greeting', 'closed', 'leave_message']);
    assert.equal(t.wait.type, 'record');
    assert.equal(t.wait.node, 'take_message');
  });
  it('Saturday noon is closed', () => assert.equal(isOpen(flow, new Date('2026-11-28T09:00:00Z')), false));
  it('Sunday 07:59 is closed and 08:00 is open', () => {
    assert.equal(isOpen(flow, new Date('2026-11-29T04:59:00Z')), false);
    assert.equal(isOpen(flow, new Date('2026-11-29T05:00:00Z')), true);
  });
  it('Thursday 16:59 is open and 17:00 is closed', () => {
    assert.equal(isOpen(flow, new Date('2026-12-03T13:59:00Z')), true);
    assert.equal(isOpen(flow, new Date('2026-12-03T14:00:00Z')), false);
  });
  it('Saturday 21:30 UTC is Sunday 00:30 in Bahrain: closed', () => assert.equal(isOpen(flow, new Date('2026-11-28T21:30:00Z')), false));
  it('Sunday 05:30 UTC is 08:30 in Bahrain: open', () => assert.equal(isOpen(flow, new Date('2026-11-29T05:30:00Z')), true));
});

describe('Menu and retries', () => {
  it('Keys 1 to 4 and 0 reach the five sample lines', () => {
    const expected = {
      1: ['apps', 'Enterprise application development', 'sip:apps-team@pbx.example.invalid', 'connect_apps'],
      2: ['chain', 'Enterprise blockchain', 'sip:blockchain-team@pbx.example.invalid', 'connect_chain'],
      3: ['ai_vision', 'Enterprise AI & computer vision', 'sip:ai-team@pbx.example.invalid', 'connect_ai'],
      4: ['video', 'Enterprise video', 'sip:video-team@pbx.example.invalid', 'connect_video'],
      0: ['reception', 'Reception', 'sip:reception@pbx.example.invalid', 'connect_reception'],
    };
    for (const [k, [node, label, target, announce]] of Object.entries(expected)) {
      const t = step('main_menu', 1, key(k));
      assert.deepEqual(t.plays, [announce], `key ${k}`);
      assert.deepEqual(t.wait, { type: 'dial', node, label, target, timeout: 20 }, `key ${k}`);
    }
  });
  it('Star repeats the menu and resets the tries', () => {
    const t = step('main_menu', 2, key('*'));
    assert.deepEqual(t.plays, []);
    assert.equal(t.wait.node, 'main_menu');
    assert.equal(t.wait.attempt, 1);
  });
  it('An invalid key says so and asks again (try 2 of 3)', () => {
    const t = step('main_menu', 1, key('7'));
    assert.deepEqual(t.plays, ['invalid']);
    assert.equal(t.wait.attempt, 2);
  });
  it('Silence says so and asks again (try 2 of 3)', () => {
    const t = step('main_menu', 1, SILENCE);
    assert.deepEqual(t.plays, ['no_input']);
    assert.equal(t.wait.attempt, 2);
  });
  it('A third failed try passes the caller to reception', () => {
    const t = step('main_menu', 3, key('9'));
    assert.deepEqual(t.plays, ['invalid', 'to_reception', 'connect_reception']);
    assert.equal(t.wait.target, 'sip:reception@pbx.example.invalid');
  });
  it('Silence and invalid keys count together', () => {
    let t = start(flow, SUN_10);
    t = step(t.wait.node, t.wait.attempt, SILENCE);
    t = step(t.wait.node, t.wait.attempt, key('8'));
    assert.equal(t.wait.attempt, 3);
    t = step(t.wait.node, t.wait.attempt, SILENCE);
    assert.deepEqual(t.plays, ['no_input', 'to_reception', 'connect_reception']);
    assert.equal(t.wait.node, 'reception');
  });
  it('A double key such as "12" uses only the first key', () => assert.equal(step('main_menu', 1, key('12')).wait.node, 'apps'));
  it('An empty key press counts as silence', () => assert.deepEqual(step('main_menu', 1, key('')).plays, ['no_input']));
  it('An unknown step in a webhook restarts the call cleanly', () => {
    const t = step('not_a_step', 1, key('1'));
    assert.deepEqual(t.plays, ['greeting']);
    assert.equal(t.wait.node, 'main_menu');
  });
});

describe('Transfers', () => {
  it('An answered transfer ends the call as connected', () => {
    const t = step('apps', 1, { type: 'dial', status: 'completed' });
    assert.equal(t.wait.type, 'end');
    assert.equal(t.wait.outcome, 'connected');
    assert.equal(t.trail[0].label, 'Transfer result: completed');
  });
  it('Busy, no answer and failed all lead to the team-unavailable menu', () => {
    for (const status of ['busy', 'no-answer', 'failed']) {
      const t = step('video', 1, { type: 'dial', status });
      assert.deepEqual(t.plays, [], status);
      assert.deepEqual([t.wait.type, t.wait.node, t.wait.prompt], ['gather', 'team_unavailable', ['team_unavailable']], status);
    }
  });
  it('An unknown transfer result is handled as failed', () => {
    const t = step('chain', 1, { type: 'dial', status: 'something-new' });
    assert.equal(t.wait.node, 'team_unavailable');
    assert.equal(t.trail[0].status, 'failed');
  });
  it('A caller hanging up during the transfer ends the call', () => {
    const t = step('apps', 1, { type: 'dial', status: 'canceled' });
    assert.deepEqual([t.wait.type, t.wait.outcome], ['end', 'caller_left']);
  });
  it('Team unavailable: 1 leaves a message, 2 returns to the menu, 0 tries reception', () => {
    assert.equal(step('team_unavailable', 1, key('1')).wait.type, 'record');
    assert.equal(step('team_unavailable', 1, key('2')).wait.node, 'main_menu');
    assert.equal(step('team_unavailable', 1, key('0')).wait.node, 'reception');
  });
  it('Reception not answering leads to the message step', () => {
    const t = step('reception', 1, { type: 'dial', status: 'no-answer' });
    assert.deepEqual(t.plays, ['leave_message']);
    assert.equal(t.wait.type, 'record');
  });
  it('Three silences at team-unavailable lead to the message step', () => {
    const t = step('team_unavailable', 3, SILENCE);
    assert.deepEqual(t.plays, ['no_input', 'leave_message']);
    assert.equal(t.wait.type, 'record');
  });
  it('A line with no target does not dial: it says so and takes a message', () => {
    const f = clone();
    f.nodes.chain.transfer.target = '';
    const t = advance(f, { node: 'main_menu', attempt: 1 }, key('2'), SUN_10);
    assert.deepEqual(t.plays, ['not_configured', 'leave_message']);
    assert.equal(t.wait.type, 'record');
  });
});

describe('Messages', () => {
  it('A recorded message ends with thanks', () => {
    const t = step('take_message', 1, { type: 'recorded' });
    assert.deepEqual(t.plays, ['message_thanks']);
    assert.deepEqual([t.wait.type, t.wait.outcome], ['end', 'message']);
  });
  it('No message ends politely', () => {
    const t = step('take_message', 1, { type: 'empty' });
    assert.deepEqual(t.plays, ['no_message']);
    assert.equal(t.wait.outcome, 'no_message');
  });
  it('The message wording never claims the message was sent on', () => {
    for (const k of ['leave_message', 'message_thanks', 'no_message']) {
      assert.doesNotMatch(flow.messages[k].text, /\b(sent|forward|deliver|passed on)/i, k);
    }
  });
});

describe('Flow file', () => {
  it('The shipped flow has no problems', () => assert.deepEqual(validateFlow(flow), []));
  it('A route to a missing step is reported', () => {
    const f = clone();
    f.nodes.main_menu.menu.options['5'] = 'sales';
    assert.ok(validateFlow(f).includes('main_menu points to unknown node "sales"'));
  });
  it('A missing message is reported', () => {
    const f = clone();
    f.nodes.greeting.say = ['welcome'];
    assert.ok(validateFlow(f).includes('greeting uses unknown message "welcome"'));
  });
  it('Opening after closing is reported', () => {
    const f = clone();
    f.hours.open = '17:00'; f.hours.close = '08:00';
    assert.ok(validateFlow(f).includes('hours.open must be before hours.close'));
  });
  it('An unknown time zone is reported', () => {
    const f = clone();
    f.timezone = 'Asia/Manama-Typo';
    assert.ok(validateFlow(f).includes('unknown time zone "Asia/Manama-Typo"'));
  });
  it('A transfer missing a result route is reported', () => {
    const f = clone();
    delete f.nodes.apps.transfer.on.busy;
    assert.ok(validateFlow(f).includes('node "apps" has no route for transfer result "busy"'));
  });
  it('A loop with no caller step is stopped', () => {
    const f = clone();
    f.nodes.greeting.next = 'greeting';
    assert.throws(() => start(f, SUN_10), FlowError);
  });
  it('Every transfer target is a placeholder, never a phone number', () => {
    const targets = Object.values(flow.nodes).filter((n) => n.transfer).map((n) => n.transfer.target);
    assert.equal(targets.length, 5);
    for (const t of targets) assert.match(t, /^sip:[a-z-]+@pbx\.example\.invalid$/);
  });
  it('Every recording named in the flow exists as a file', () => {
    for (const m of Object.values(flow.messages)) assert.ok(existsSync(`${ROOT}site/audio/${m.file}`), m.file);
  });
  it('The page runs the same engine, runtime and flow file', () => {
    for (const [src, copy] of [['flow.yaml', 'site/flow.yaml'], ['src/engine.js', 'site/engine.js'], ['src/session.js', 'site/session.js'], ['src/twiml.js', 'site/twiml.js']]) {
      assert.equal(readFileSync(ROOT + copy, 'utf8'), readFileSync(ROOT + src, 'utf8'), `${copy} is out of date: run npm run build`);
    }
  });
});
