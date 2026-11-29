# Blox call flow

An incoming-call flow in one YAML file: a recorded greeting, a menu built on the four capabilities listed on blox.bh, sample office hours in Bahrain time, transfers with an answer for every result, and a message step. One engine reads the file. A browser page plays it, and a small Node handler turns the same steps into TwiML for a phone line.

Live demo: https://theaipipe.com/demos/blox-call-flow/

**Not connected to a phone number.** A number costs money, so none is attached. Team lines are placeholder SIP addresses on `pbx.example.invalid`, hours are samples, and the recordings are placeholders made with a local voice, replaceable by your own.

## Files

| Path | What it does |
| --- | --- |
| `flow.yaml` | The whole call: messages, menus, sample hours, retries, transfer targets and where each transfer result goes |
| `src/engine.js` | Pure transition engine (no I/O, no clock): `start()`, `advance()`, `validateFlow()` |
| `src/twiml.js` | Renders an engine step as TwiML: `<Play>`, `<Gather>`, `<Redirect>`, `<Dial>`, `<Record>`, `<Hangup>` |
| `src/handler.js` | Maps Twilio webhook requests to engine events (`Digits`, `DialCallStatus`, `RecordingDuration`) |
| `src/server.js` | Local HTTP server around the handler, bound to 127.0.0.1 |
| `src/session.js` | The browser call runtime (audio, keys, timers), injected so the tests can drive it |
| `test/` | 56 tests with hand-written expected answers |
| `site/` | The demo page; `engine.js`, `session.js`, `twiml.js` and `flow.yaml` there are copies checked by a test |
| `tools/make_audio.py` | Regenerates the placeholder recordings with a local TTS |

## Run it

```sh
npm install
npm test          # 56 tests
npm start         # TwiML handler on http://127.0.0.1:3000
```

With the server running, send it the requests Twilio would send:

```sh
curl -X POST http://127.0.0.1:3000/voice
curl -X POST "http://127.0.0.1:3000/voice/step?node=main_menu&attempt=1&ev=digit" -d Digits=2
curl -X POST "http://127.0.0.1:3000/voice/step?node=main_menu&attempt=1&ev=timeout"
curl -X POST "http://127.0.0.1:3000/voice/step?node=chain&attempt=1&ev=dial" -d DialCallStatus=no-answer
```

`npm run build` copies the engine and flow file into `site/` and writes `site/test-results.json`, which the page shows.

## How a call moves

Twilio keeps no state between webhooks, so each action URL carries the position: `node`, `attempt` and the event (`digit`, `timeout`, `dial`, `record`, `empty`).

- A `<Gather>` that ends with no key falls through to the next verb. The handler puts a `<Redirect>` there, which the engine treats as silence.
- Wrong keys and silence count together. After three tries the menu's fallback runs (reception from the main menu, a message from the team-unavailable menu).
- `DialCallStatus` `busy`, `no-answer` and `failed` each have a route in the file; an unknown status is handled as `failed`; `canceled` (the caller hung up) ends the call.
- A transfer with no target does not dial: the line says so and goes to the message step.
- A missing recording is spoken with `<Say>` so the call still works.
- An unknown `node` in a request (stale or edited URL) restarts the call at the greeting.

## Going live

1. Record your messages and save them in `site/audio/` under the same file names.
2. Replace each `target:` in `flow.yaml` with the real team line (`sip:`, `client:` or a number), and adjust `hours`.
3. Host `src/server.js` with `PUBLIC_BASE_URL=https://your-host`, and point a Twilio number's voice webhook at `POST https://your-host/voice`.
4. Add Twilio request-signature validation (`X-Twilio-Signature`) and decide where recordings go before the line takes real calls. Neither is in this demo.

## Recordings

Generated once, offline, with [Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M) (Apache-2.0 weights) through [kokoro-onnx](https://github.com/thewh1teagle/kokoro-onnx) (MIT), voice `af_heart`:

```sh
KOKORO_DIR=/path/to/kokoro-model-files uv run --with kokoro-onnx --with soundfile --with pyyaml python tools/make_audio.py
```

`KOKORO_DIR` holds `kokoro-v1.0.onnx` and `voices-v1.0.bin` from the kokoro-onnx releases. Pass message keys as arguments to regenerate only those.

An Arabic branch is not included: the free Arabic voice available for local TTS (Piper `ar_JO-kareem`) points to a training dataset with no stated licence, and a greeting callers hear should be checked by an Arabic speaker. Adding it is one more menu at the greeting and a second set of recordings.

## Licence

MIT, see `LICENSE`.
