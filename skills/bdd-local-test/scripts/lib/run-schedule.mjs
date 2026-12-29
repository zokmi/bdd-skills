import { parseArgs } from 'node:util';
import { requireUniqueReceiptOptions } from './receipt-options.mjs';
import { active, hash, readRegistry } from './run-registry.mjs';
import { claimScheduled, recovery } from './run-coordination.mjs';
import { summarize } from './run-insights.mjs';

/** 名額為整輪同時占用上限，預覽和套用不可並用。 */
function optionsFor(args) {
  const string = { type: 'string' };
  const options = { dir: string, 'run-id': string, slots: string, preview: { type: 'boolean' }, apply: string };
  const { values, tokens } = parseArgs({ args, options, tokens: true });
  requireUniqueReceiptOptions(tokens, Object.keys(options));
  const { dir, 'run-id': runId, slots, preview, apply } = values;
  if (!dir?.trim() || !runId?.trim() || !/^[1-9]\d*$/.test(slots) || !Number.isSafeInteger(Number(slots)) ||
      (apply !== undefined && (preview || !/^[a-f0-9]{64}$/.test(apply)))) {
    throw Error('預期 run schedule --dir DIR --run-id ID --slots N [--preview | --apply TOKEN]');
  }
  return { dir, runId, slots: Number(slots), apply };
}

/** 依現行核准順序與共用資源選組，未釋放的中斷或待查寫入也占用名額。 */
export function previewSchedule(context, slots) {
  const { report, registry, root, snapshotHash } = context;
  const { runId, approvedPlanSha256, counts, issue, groups } = report;
  let occupied = 0;
  if (registry) {
    for (const claim of registry.claims.values()) {
      if (claim.runId === runId && active(claim)) occupied++;
    }
  }
  const enabled = report.coordinationEnabled === true;
  const available = enabled ? Math.max(0, slots - occupied) : 0;
  const { ready, needs, needsOmitted, firstGap, gapCount } = summarize(context, recovery, {
    role: 'coordinator', brief: true, limit: available, needs: true, needsLimit: 10,
  });
  const selected = enabled ? ready : [];
  const stage = issue ? 'review-plan' : !enabled ? 'manual'
    : selected.length ? 'dispatch' : counts.completed === groups.length ? 'review-results'
    : needs.length ? 'prepare' : gapCount && available ? 'blocked' : 'wait';
  const token = selected.length ? hash(JSON.stringify([
    root, runId, approvedPlanSha256, snapshotHash, registry.previous, registry.sequence, slots, selected,
  ])) : null;
  return { schemaVersion: 1, runId, approvedPlanSha256, issue, stage, slots, occupied, available, counts,
    selected, omitted: (counts.ready ?? 0) - selected.length, needs, needsOmitted, firstGap, gapCount, token };
}

/** 核對前一筆確已由本次發布，其他客戶端插入事件時立即停止。 */
function nextCursor(context, receipt) {
  const registry = readRegistry(context.coordination.registryId, context.report.runId);
  const claim = registry.claims.get(receipt.claimId);
  if (registry.sequence !== receipt.sequence + 1 || claim?.sequence !== receipt.sequence ||
      claim.phase !== 'claim') throw Error('登記已變更');
  return { sequence: registry.sequence, previous: registry.previous };
}

/** 按同一格式回報批次領取與單組調度，保留可供核對的派工指紋和事件序號。 */
export function claimedSchedule({ runId, approvedPlanSha256 }, claims) {
  return { schemaVersion: 1, runId, approvedPlanSha256, claims, status: 'claimed' };
}

/** 將個別領取事件對回預覽的組別與首項。 */
export function claimedGroup(row, { claimId, sequence }) {
  return { ...row, claimId, sequence, next: 'start' };
}

/** 套用時每組重新查驗實際候選與授權。失敗保留先前領取，不重試或自動釋放。 */
function applySchedule(context, preview, loadRun) {
  const { selected } = preview;
  const claims = [];
  const result = claimedSchedule(preview, claims);
  let cursor = { sequence: context.registry.sequence, previous: context.registry.previous };
  for (const row of selected) {
    try {
      if (claims.length) cursor = nextCursor(context, claims.at(-1));
      const receipt = claimScheduled(context, row, loadRun, cursor);
      claims.push(claimedGroup(row, receipt));
    } catch {
      return { ...result, status: claims.length ? 'partial' : 'stopped', stoppedAt: row.groupId,
        next: 'verify-registry-before-retry' };
    }
  }
  return result;
}

/** 主代理單次調度。預設唯讀，只在帶回一致預覽時批次領取執行權。 */
export function scheduleCommand(args, inspectContext, loadRun, emit = row => console.log(JSON.stringify(row))) {
  const { dir, runId, slots, apply } = optionsFor(args);
  if (apply && process.env.BDD_HANDOFF_DIR) throw Error('工作端不得代替主代理批次領取');
  const context = inspectContext(dir, runId);
  const preview = previewSchedule(context, slots);
  if (!apply) {
    emit({ ...preview, status: 'preview' });
    return preview.issue ? 1 : 0;
  }
  if (apply !== preview.token) throw Error('調度預覽失效，請重新核對本輪狀態');
  const result = applySchedule(context, preview, loadRun);
  emit(result);
  return result.status === 'claimed' ? 0 : 1;
}
