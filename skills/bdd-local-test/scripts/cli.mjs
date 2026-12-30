#!/usr/bin/env node
import { isCliEntry } from './lib/cli-entry.mjs';

const commands = 'run, env prepare, fixture batch, ui batch, api batch, fixture-summary, fixture-memory, modules, scenario-gaps, record-observations, assess-assertions, quality-plan, verification, verification-round, parallel-plan, parallel-summary, gitignore, loopback-slot, prepare-worktree-cli, stop-slot-services, cli-session, cli-probe, cli-screenshot, project-ui, test-account, auth-state, archive, archive-index, recompress, prune, extract, mask-evidence, or review-check';

/** 依子命令延遲載入對應功能。 */
async function dispatch(command, args) {
  switch (command) {
    case 'env': {
      const { envCommand } = await import('./lib/env-prepare.mjs');
      return envCommand(args);
    }
    case 'fixture':
    case 'ui':
    case 'api': {
      const { workflowCommand } = await import('./lib/workflow-cli.mjs');
      return workflowCommand(command, args);
    }
    case 'review-check': {
      const { reviewCheck } = await import('./lib/review-check.mjs');
      return reviewCheck(args);
    }
    case 'auth-state': {
      const { authStateCommand } = await import('./lib/auth-state.mjs');
      return authStateCommand(args);
    }
    case 'run': {
      if (['prepare', 'execute'].includes(args[0])) {
        const { workflowCommand } = await import('./lib/workflow-cli.mjs');
        return workflowCommand(command, args);
      }
      const { runQuery } = await import('./lib/run-query.mjs');
      return runQuery(args);
    }
    case 'fixture-memory': {
      const { fixtureMemoryCommand } = await import('./lib/fixture-memory.mjs');
      return fixtureMemoryCommand(args);
    }
    case 'fixture-summary': {
      const { fixtureSummary } = await import('./lib/fixture-summary.mjs');
      return fixtureSummary(args);
    }
    case 'project-ui': {
      const { projectUiCommand } = await import('./lib/project-ui.mjs');
      return projectUiCommand(args);
    }
    case 'test-account': {
      const { testAccountCommand } = await import('./lib/test-account.mjs');
      return testAccountCommand(args);
    }
    case 'archive-index': {
      const { archiveIndexCommand } = await import('./lib/archive-manager.mjs');
      return archiveIndexCommand(args);
    }
    case 'recompress': {
      const { recompressCommand } = await import('./lib/recompress.mjs');
      return recompressCommand(args);
    }
    case 'prune': {
      const { pruneCommand } = await import('./lib/prune.mjs');
      return pruneCommand(args);
    }
    case 'archive': {
      const { archiveCommand } = await import('./lib/archive.mjs');
      return archiveCommand(args);
    }
    case 'extract': {
      const { extractCommand } = await import('./lib/extract.mjs');
      return extractCommand(args);
    }
    case 'mask-evidence': {
      const { maskCommand } = await import('./lib/mask-evidence.mjs');
      return maskCommand(args);
    }
    case 'loopback-slot': {
      const { loopbackCommand } = await import('./lib/loopback-slot.mjs');
      return loopbackCommand(args);
    }
    case 'prepare-worktree-cli': {
      const { prepareWorktreeCli } = await import('./lib/prepare-worktree-cli.mjs');
      return prepareWorktreeCli(args);
    }
    case 'stop-slot-services': {
      const { stopSlotCommand } = await import('./lib/stop-slot-services.mjs');
      return stopSlotCommand(args);
    }
    case 'verification': {
      const { verificationCommand } = await import('./lib/verification.mjs');
      return verificationCommand(args);
    }
    case 'verification-round': {
      const { readVerificationRound } = await import('./lib/verification-round.mjs');
      return readVerificationRound(args);
    }
    case 'parallel-plan': {
      const { parallelPlan } = await import('./lib/parallel-plan.mjs');
      return parallelPlan(args);
    }
    case 'parallel-summary': {
      const { summaryCommand } = await import('./lib/summary-cli.mjs');
      return summaryCommand(args);
    }
    case 'record-observations': {
      const { recordObservations } = await import('./lib/record-observations.mjs');
      return recordObservations(args);
    }
    case 'assess-assertions': {
      const { assessmentCommand } = await import('./lib/assertion-assessment.mjs');
      return assessmentCommand(args);
    }
    case 'scenario-gaps': {
      const { scenarioGaps } = await import('./lib/scenario-gaps-cli.mjs');
      return scenarioGaps(args);
    }
    case 'modules': {
      const { modulesCommand } = await import('./lib/module-query.mjs');
      return modulesCommand(args);
    }
    case 'quality-plan': {
      const { qualityCommand } = await import('./lib/quality-cli.mjs');
      return qualityCommand(args);
    }
    case 'gitignore': {
      const { parseArgs } = await import('node:util');
      const { ensureGitignore } = await import('./lib/gitignore.mjs');
      const { values } = parseArgs({
        args, options: { repo: { type: 'string', default: '.' }, check: { type: 'boolean' }, brief: { type: 'boolean' },
          compact: { type: 'boolean' }, 'group-tracked': { type: 'boolean' } },
      });
      if (values.compact && !values.check) throw new Error('--compact requires --check.');
      if (values.brief && !values.check) throw new Error('--brief requires --check.');
      if (values['group-tracked'] && !values.check) throw new Error('--group-tracked requires --check.');
      const result = ensureGitignore(values.repo, values.check, values.brief ? 'brief' : values.compact ? 'compact' : 'full');
      let output = result;
      if (values['group-tracked'] && !values.brief) {
        const { groupPathsByDirectory } = await import('./lib/group-unmatched.mjs');
        const { trackedOutputs, ...diagnostics } = output;
        output = { ...diagnostics, trackedOutputCount: trackedOutputs.length, trackedOutputGroups: groupPathsByDirectory(trackedOutputs) };
      }
      console.log(JSON.stringify(output));
      return (result.failureCount ?? result.failures.length) || (result.trackedOutputCount ?? result.trackedOutputs.length) ? 1 : 0;
    }
    case 'cli-screenshot': {
      const { runScreenshotCli } = await import('./lib/evidence-screenshot.mjs');
      return runScreenshotCli(args);
    }
    case 'cli-session': {
      const { main } = await import('./worktree-cli-session.mjs');
      await main(args);
      return 0;
    }
    case 'cli-probe': {
      const { main } = await import('./probe-cli-route.mjs');
      await main(args);
      return 0;
    }
    default:
      throw new Error('Expected a BDD command: ' + commands);
  }
}

/** 執行共用 CLI，啟用交接記錄時只量測操作，不保留命令參數。 */
export async function runCli([command, ...args]) {
  try {
    if (command === '--version' || command === '-v') {
      const { readFileSync } = await import('node:fs');
      console.log(JSON.parse(readFileSync(new URL('../../../plugin.json', import.meta.url), 'utf8')).version);
      return;
    }
    if (command === '--help' || command === '-h') {
      console.log('bdd <command> [options]\n' + commands);
      return;
    }
    const workflow = ['fixture', 'api', 'ui'].includes(command) ||
      (command === 'run' && ['prepare', 'execute'].includes(args[0]));
    if (!workflow && process.env.BDD_HANDOFF_DIR && !(command === 'run' && ['handoff', 'profile', 'batch', 'explain', 'schedule', 'benchmark'].includes(args[0]))) {
      const from = new Date().toISOString();
      const { workerCommand } = await import('./lib/run-handoff.mjs');
      process.exitCode = await workerCommand(command, args, () => dispatch(command, args), from);
    } else {
      process.exitCode = await dispatch(command, args);
    }
  } catch (error) {
    const output = command === 'gitignore' ? console.log : console.error;
    const payload = command === 'cli-session' ? { status: 'blocked', error: error.message } : { error: error.message };
    output(JSON.stringify(payload));
    process.exitCode = ['run', 'fixture', 'ui', 'api', 'fixture-summary', 'gitignore', 'modules', 'scenario-gaps', 'record-observations', 'assess-assertions', 'verification', 'verification-round', 'parallel-plan', 'parallel-summary', 'stop-slot-services'].includes(command) ? 2 : 1;
  }
}

if (isCliEntry(import.meta)) {
  await runCli(process.argv.slice(2));
}
