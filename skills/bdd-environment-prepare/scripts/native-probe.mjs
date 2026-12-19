import { basename } from 'node:path';

// Only optimize the explicit Angular CLI invocation. Never rewrite npm scripts or user flags.
export function nativeProbeArgs(argv, probe, hotReload) {
  if (!probe || hotReload || !/^node(?:\.exe)?$/i.test(basename(argv[0])) ||
      !/(?:^|[\\/])@angular[\\/]cli[\\/]bin[\\/]ng\.js$/.test(argv[1]) ||
      argv[2] !== 'serve' || argv.some(arg =>
        /^(?:--(?:no-)?(?:watch|live-reload|liveReload|hmr|poll|progress)|-w)(?:=|$)/.test(arg) || arg === '--')) {
    return argv;
  }
  return [...argv, '--watch=false', '--live-reload=false'];
}

// Wake on the CLI banner or process exit. A silent CLI must still get periodic HTTP probes.
export function nativeWakeup() {
  let pending;
  function wake() { pending?.(); }
  function wait(ms) {
    return new Promise(resolve => {
      const timer = setTimeout(wake, ms);
      pending = () => {
        clearTimeout(timer);
        pending = undefined;
        resolve();
      };
    });
  }
  return { wait, wake };
}
