import { readFileSync } from 'node:fs';

export function contractExample(name) {
  const file = new URL('../assets/examples/' + name + '.json', import.meta.url);
  return JSON.parse(readFileSync(file, 'utf8'));
}
