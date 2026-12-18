import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const template = fileURLToPath(new URL('../references/angular-probe.yaml', import.meta.url));

export function angularProbe({ mode, probe, hotReload, cwd, name, service }) {
  if (mode !== 'podman' || !probe || hotReload) return;
  // Only replace the default Node entrypoint for the supported Angular workspace layout.
  if (!service || service.entrypoint != null || service.working_dir !== '/app' ||
      !/^(?:docker\.io\/library\/)?node:[\w.-]+$/.test(service.image ?? '') ||
      !Array.isArray(service.command) || !service.command.length ||
      !service.healthcheck?.test || service.healthcheck.disable) return;
  const mounts = service.volumes ?? [];
  const root = mounts.find(m => m.target === '/app');
  if (root?.type !== 'bind' || !root.read_only || resolve(root.source) !== cwd) return;
  const caches = ['/app/node_modules', '/app/.angular'];
  if (!caches.every(target => mounts.some(m => m.target === target && m.type === 'volume' && !m.read_only))) return;
  if (mounts.some(m => m.target === '/bdd-work' || (m.target.startsWith('/app/') && !caches.includes(m.target)))) return;
  if (!['angular.json', 'package.json', 'package-lock.json', 'src', 'tsconfig.json'].every(f => existsSync(resolve(cwd, f)))) return;
  // Compose reads the last override from stdin. User-provided files keep their original order.
  return readFileSync(template, 'utf8').replace('  organizer-dev:', '  ' + JSON.stringify(name) + ':');
}
