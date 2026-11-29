// The page's call runtime, run with a fake audio player and fake timers.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadFlow } from '../src/load-flow.js';
import { CallControl, CallSession } from '../src/session.js';

const flow = loadFlow();
const SUN_10 = new Date('2026-11-29T07:00:00Z');
const FRI_10 = new Date('2026-11-27T07:00:00Z');
const flush = () => new Promise((r) => setImmediate(r));

function fakeTimers() {
  let id = 0;
  const q = new Map();
  return {
    setTimeout(fn, ms) { q.set(++id, { fn, ms }); return id; },
    clearTimeout(i) { q.delete(i); },
    pending: () => [...q.values()].map((t) => t.ms),
    fire() { const [i, t] = [...q][0]; q.delete(i); t.fn(); },
  };
}
function fakePlayer() {
  const p = {
    played: [], stops: 0, hold: false, waiting: [],
    play(k) { p.played.push(k); return p.hold ? new Promise((r) => p.waiting.push(r)) : Promise.resolve(); },
    stop() { p.stops++; p.waiting.splice(0).forEach((r) => r()); },
  };
  return p;
}
function session({ now = SUN_10, dial = 'completed' } = {}) {
  const timers = fakeTimers();
  const player = fakePlayer();
  const log = [];
  const s = new CallSession({ flow, player, timers, now: () => now, dialStatus: () => dial, onUpdate: (u) => log.push(u) });
  return { s, timers, player, log };
}
const trail = (log) => log.filter((u) => u.type === 'trail').map((u) => u.entry.short);

describe('Page behaviour', () => {
  it('Clicking Call twice starts one call', async () => {
    const { s, player } = session();
    assert.equal(s.start(), true);
    assert.equal(s.start(), false);
    await flush();
    assert.equal(player.played.filter((k) => k === 'greeting').length, 1);
  });
  it('Two quick keys during the menu are taken as one', async () => {
    const { s } = session();
    s.start(); await flush();
    assert.equal(s.press('1'), true);
    assert.equal(s.press('2'), false);
    await flush();
    assert.deepEqual([s.wait.type, s.wait.node], ['dial', 'apps']);
  });
  it('A key during the menu prompt cuts the recording short', async () => {
    const { s, player } = session();
    player.hold = true;
    s.start(); player.stop(); await flush(); // greeting ends, menu starts playing
    assert.equal(player.played.at(-1), 'menu');
    assert.equal(s.press('3'), true);
    await flush();
    assert.equal(player.played.at(-1), 'connect_ai');
  });
  it('Silence: after the 6-second wait the menu asks again', async () => {
    const { s, timers, player } = session();
    s.start(); await flush();
    assert.deepEqual(timers.pending(), [6000]);
    timers.fire(); await flush();
    assert.deepEqual(player.played.slice(-2), ['no_input', 'menu']);
    assert.equal(s.wait.attempt, 2);
  });
  it('Team unavailable: the call ends with a message once # is pressed', async () => {
    const { s, timers, player, log } = session({ dial: 'no-answer' });
    s.start(); await flush();
    s.press('1'); await flush();
    assert.deepEqual(timers.pending(), [4000]); // simulated ringing
    timers.fire(); await flush();
    assert.equal(s.wait.node, 'team_unavailable');
    s.press('1'); await flush();
    assert.equal(player.played.at(-1), '_tone');
    assert.equal(s.press('5'), false);
    assert.equal(s.press('#'), true);
    await flush();
    assert.equal(s.state, 'ended');
    assert.deepEqual(trail(log), ['Greeting', 'Open', 'Menu', '1', 'Enterprise apps', 'no-answer', 'Team unavailable', '1', 'Message', 'recorded', 'Message left']);
  });
  it('After hours the call never reaches a transfer', async () => {
    const { s, timers, log } = session({ now: FRI_10 });
    s.start(); await flush();
    assert.equal(s.wait.type, 'record');
    timers.fire(); await flush(); // no # within the wait: no message
    assert.equal(log.at(-1).outcome, 'no_message');
    assert.equal(log.some((u) => u.type === 'wait' && u.wait.type === 'dial'), false);
  });
  it('Hanging up stops the timers and ignores later keys', async () => {
    const { s, timers } = session();
    s.start(); await flush();
    assert.equal(s.hangup(), true);
    assert.deepEqual(timers.pending(), []);
    assert.equal(s.press('1'), false);
    assert.equal(s.hangup(), false);
  });
  it('Each step appears when its recording starts, not before', async () => {
    const { s, player, log } = session();
    player.hold = true;
    s.start(); await flush();
    assert.deepEqual(trail(log), ['Greeting'], 'only the greeting while it plays');
    assert.deepEqual(player.played, ['greeting']);
    player.stop(); await flush(); // greeting ends: hours are checked and the menu starts
    assert.deepEqual(trail(log), ['Greeting', 'Open', 'Menu']);
    assert.equal(player.played.at(-1), 'menu');
  });
  it('After hours, Closed appears with its recording and Message with the message prompt', async () => {
    const { s, player, log } = session({ now: FRI_10 });
    player.hold = true;
    s.start(); await flush();
    assert.deepEqual(trail(log), ['Greeting']);
    player.stop(); await flush();
    assert.deepEqual(trail(log), ['Greeting', 'Closed', 'Closed']);
    assert.equal(player.played.at(-1), 'closed');
    player.stop(); await flush();
    assert.deepEqual(trail(log).at(-1), 'Message');
    assert.equal(player.played.at(-1), 'leave_message');
  });
});

const LINES = {
  open: { id: 'open', now: SUN_10, dial: 'completed' },
  closed: { id: 'closed', now: FRI_10, dial: 'completed' },
};
function control() {
  let clock = 0;
  const made = [];
  const c = new CallControl({
    clock: () => clock,
    create: (line) => {
      const player = fakePlayer();
      const s = new CallSession({ flow, player, timers: fakeTimers(), now: () => line.now, dialStatus: () => line.dial });
      made.push({ line, s, player });
      return s;
    },
  });
  return { c, made, tick: (ms) => { clock += ms; } };
}

describe('Switching situations', () => {
  it('A second click on the same situation within 800 ms is ignored', async () => {
    const { c, made, tick } = control();
    assert.equal(c.choose(LINES.open), 'started');
    tick(300);
    assert.equal(c.choose(LINES.open), 'ignored');
    await flush();
    assert.equal(made.length, 1);
    assert.equal(made[0].s.state, 'live');
  });
  it('Another situation within 800 ms hangs up and calls again with that situation', async () => {
    const { c, made, tick } = control();
    c.choose(LINES.open);
    tick(100);
    assert.equal(c.choose(LINES.closed), 'restarted');
    await flush();
    assert.equal(made[0].s.state, 'ended', 'the first call is hung up');
    assert.equal(c.line.id, 'closed');
    assert.equal(c.session, made[1].s);
    assert.deepEqual(made[1].player.played, ['greeting', 'closed', 'leave_message', '_tone']);
  });
  it('The same situation after 800 ms restarts the call', () => {
    const { c, made, tick } = control();
    c.choose(LINES.open);
    tick(900);
    assert.equal(c.choose(LINES.open), 'restarted');
    assert.equal(made.length, 2);
  });
});
