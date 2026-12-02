import { readFileSync } from 'node:fs';

const examples = new Map();

export function contractExample(name) {
  if (!examples.has(name)) {
    const file = new URL('../assets/examples/' + name + '.json', import.meta.url);
    examples.set(name, readFileSync(file, 'utf8'));
  }
  return JSON.parse(examples.get(name));
}
