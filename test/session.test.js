// The page's call runtime, run with a fake audio player and fake timers.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadFlow } from '../src/load-flow.js';
import { CallSession } from '../src/session.js';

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
});
