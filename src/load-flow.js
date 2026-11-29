import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { validateFlow } from './engine.js';

export const ROOT = fileURLToPath(new URL('..', import.meta.url));

export function loadFlow(path = `${ROOT}flow.yaml`) {
  const flow = yaml.load(readFileSync(path, 'utf8'));
  const errors = validateFlow(flow);
  if (errors.length) throw new Error(`flow.yaml has ${errors.length} problem(s):\n- ${errors.join('\n- ')}`);
  return flow;
}
