// Drives one call in the browser: plays recordings, waits for keys, simulates the transfer
// result and the message step. Timers and the audio player are injected so tests can run it.
import { advance, start } from './engine.js';

export class CallSession {
  constructor({ flow, player, now, dialStatus, timers = globalThis, ringSeconds = 4, recordSilenceSeconds = 12, onUpdate = () => {} }) {
    Object.assign(this, { flow, player, now, dialStatus, timers, ringSeconds, recordSilenceSeconds, onUpdate });
    this.state = 'idle';
    this.turnId = 0;
    this.wait = null;
    this.accepting = false;
    this.timer = null;
  }

  emit(update) { this.onUpdate(update, this); }

  /** Returns false when a call is already running or finished (double click). */
  start() {
    if (this.state !== 'idle') return false;
    this.state = 'live';
    const turn = start(this.flow, { now: this.now() });
    this.emit({ type: 'turn', turn, cause: { path: '/voice' } });
    this.apply(turn);
    return true;
  }

  clearTimer() {
    if (this.timer !== null) this.timers.clearTimeout(this.timer);
    this.timer = null;
  }

  later(seconds, fn) {
    this.clearTimer();
    this.timer = this.timers.setTimeout(() => { this.timer = null; fn(); }, seconds * 1000);
  }

  async apply(turn) {
    const id = ++this.turnId;
    const stale = () => id !== this.turnId || this.state !== 'live';
    this.wait = null;
    this.accepting = false;
    for (const entry of turn.trail) this.emit({ type: 'trail', entry });
    for (const key of turn.plays) {
      this.emit({ type: 'play', key, text: this.flow.messages[key].text });
      await this.player.play(key);
      if (stale()) return;
    }
    const w = turn.wait;
    this.wait = w;
    this.emit({ type: 'wait', wait: w });
    if (w.type === 'gather') {
      this.accepting = true; // keys may cut the prompt short, as on a real line
      for (const key of w.prompt) {
        this.emit({ type: 'play', key, text: this.flow.messages[key].text, inMenu: true });
        await this.player.play(key);
        if (stale()) return;
      }
      this.emit({ type: 'listening', seconds: w.timeout });
      this.later(w.timeout, () => this.event({ type: 'timeout' }));
    } else if (w.type === 'dial') {
      this.emit({ type: 'ringing', seconds: this.ringSeconds });
      this.later(this.ringSeconds, () => this.event({ type: 'dial', status: this.dialStatus(w) }));
    } else if (w.type === 'record') {
      await this.player.play('_tone');
      if (stale()) return;
      this.accepting = true;
      this.emit({ type: 'recording', seconds: this.recordSilenceSeconds, finishOnKey: w.finishOnKey });
      this.later(this.recordSilenceSeconds, () => this.event({ type: 'empty' }));
    } else {
      this.state = 'ended';
      this.emit({ type: 'end', outcome: w.outcome, label: w.label, node: w.node });
    }
  }

  event(ev) {
    if (this.state !== 'live' || !this.wait) return;
    this.clearTimer();
    const pos = { node: this.wait.node, attempt: this.wait.attempt };
    this.wait = null;
    this.accepting = false;
    this.emit({ type: 'event', event: ev });
    const turn = advance(this.flow, pos, ev, { now: this.now() });
    this.emit({ type: 'turn', turn, cause: { path: '/voice/step', pos, event: ev } });
    this.apply(turn);
  }

  /** One key from the keypad. Returns true only when the key was taken. */
  press(key) {
    if (this.state !== 'live' || !this.wait || !this.accepting) return false;
    if (this.wait.type === 'gather') {
      this.accepting = false;
      this.player.stop();
      this.event({ type: 'digit', value: key });
      return true;
    }
    if (this.wait.type === 'record' && key === this.wait.finishOnKey) {
      this.accepting = false;
      this.event({ type: 'recorded' });
      return true;
    }
    return false;
  }

  hangup() {
    if (this.state !== 'live') return false;
    this.state = 'ended';
    this.turnId++;
    this.clearTimer();
    this.player.stop();
    this.emit({ type: 'end', outcome: 'hung_up', label: 'You hung up' });
    return true;
  }
}
