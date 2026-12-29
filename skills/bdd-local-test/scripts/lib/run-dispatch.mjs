import { checkRecordClaim, dispatchSelected } from './run-coordination.mjs';
import { checkRegistryCursor, readRegistry } from './run-registry.mjs';
import { inspectContext, loadRun } from './run-query.mjs';
import { claimedGroup, claimedSchedule, previewSchedule } from './run-schedule.mjs';

/** 重新核對本輪單一名額的預覽及指定組，領取成功後只開始該次新建的執行權。 */
export function dispatchClaim({ dir, runId }, { slots, apply, group }, pipelineRegistry) {
  if (process.env.BDD_HANDOFF_DIR || slots !== 1 || typeof apply !== 'string') throw Error('僅主代理可調度單組');
  const context = inspectContext(dir, runId);
  if (pipelineRegistry && (context.report.groups.length !== 1 ||
      context.coordination?.registryId !== pipelineRegistry.registryId)) throw Error('多輪必須沿用同一登記且每輪僅核准一組');
  const preview = previewSchedule(context, slots);
  const [selected] = preview.selected;
  if (apply !== preview.token || preview.selected.length !== 1 || selected.groupId !== group) {
    throw Error('調度預覽或指定組別不符');
  }
  const { receipt, start } = dispatchSelected(context, selected, loadRun);
  return { claim: claimedSchedule(preview, [claimedGroup(selected, receipt)]), start };
}

/** 只讀操作沒有寫入登記可攔截過期權限，送出前重新比對派工、版本、服務和鎖。 */
export function verifyReadClaim({ dir, runId, spec, borrowed }, { group, id }) {
  const context = loadRun(dir, runId, group, undefined, group);
  const { report, entries, observedActivity, coordination } = context;
  const row = report.groups.find(item => item.groupId === group);
  const entry = entries.get(group);
  if (observedActivity !== 'running' || row?.status !== 'ready' || report.issue ||
      !context.requestedRevision || !entry || entry.resultHash) throw Error('唯讀執行權已失效');
  const { environment, target, account, dataScope } = entry.assignment;
  const { api, ui, fixture } = spec;
  const observation = context.snapshot.groups.get(group);
  const scope = fixture?.scope;
  for (const tenant of [scope?.tenant, ui?.tenant]) {
    if (tenant && ((Object.hasOwn(observation, 'tenant') && observation.tenant !== tenant) ||
        (observation.fixtureResult && observation.fixtureResult.tenant !== tenant))) throw Error('派工租戶不符');
  }
  if ((borrowed && (borrowed.version !== target.serviceVersion || borrowed.databaseTarget !== environment.databaseTarget)) ||
      (api && (api.target !== environment.apiUrl || (api.role !== 'none' && api.role !== account.role))) ||
      (ui && (new URL(ui.url).origin !== environment.uiUrl || ui.version !== target.serviceVersion ||
        (ui.auth && ui.auth.role !== account.role))) ||
      (scope && (scope.databaseTarget !== environment.databaseTarget || scope.role !== account.role ||
        new URL(scope.api).origin !== environment.apiUrl || new URL(scope.url).origin !== environment.uiUrl ||
        scope.dataScope.some(id => !dataScope.includes(id))))) throw Error('唯讀服務、角色或資料範圍與派工不符');
  const registry = readRegistry(coordination.registryId, runId);
  checkRecordClaim(context, registry, row, id);
  context.verify();
  checkRegistryCursor(registry);
}
