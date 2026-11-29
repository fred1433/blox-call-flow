// Copies the engine, the flow file and js-yaml into site/ (the page runs them as they are, no CDN),
// then runs the tests and writes their results to site/test-results.json for the page.
import { copyFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
for (const [from, to] of [['flow.yaml', 'site/flow.yaml'], ['src/engine.js', 'site/engine.js'], ['src/session.js', 'site/session.js'], ['src/twiml.js', 'site/twiml.js'], ['node_modules/js-yaml/dist/js-yaml.min.js', 'site/js-yaml.min.js']]) {
  copyFileSync(root + from, root + to);
}
const r = spawnSync(process.execPath, [
  '--test',
  '--test-reporter=spec', '--test-reporter-destination=stdout',
  '--test-reporter=./tools/json-reporter.mjs', '--test-reporter-destination=site/test-results.json',
], { cwd: root, stdio: 'inherit' });
process.exit(r.status ?? 1);
