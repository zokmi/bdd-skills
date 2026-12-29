import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { parseContract } from './parallel-contracts.mjs';
import { approvedScenarioKey, checkoutFamilies } from './parallel-plan.mjs';
import { requireUniqueReceiptOptions } from './receipt-options.mjs';
import { recoveryAction, verifyFinishedWrites } from './run-coordination.mjs';
import { hash, checkRegistryCursor } from './run-registry.mjs';
import { groupEvidenceChecker } from './summary-evidence.mjs';
import { resolveNewOutput, writeNewFile } from './write-new-file.mjs';

/** 情境沿用核准清單的大小寫規則，工程項則以完整 ID 定位。 */
function itemKey(kind, item) {
  return kind === 'scenarios' ? 'scenario:' + approvedScenarioKey(item) : 'check:' + item.id;
}

/** 用已核對的結果原件定位版本、報告、遮罩及每案證據，支援封存後的圖片。 */
function bindEvidence(entry) {
  const bytes = fs.readFileSync(entry.result);
  if (hash(bytes) !== entry.resultHash) throw Error('結果已變更');
  const result = parseContract(bytes, entry.result, 'result');
  const checker = groupEvidenceChecker(entry.assignment.outputDir);
  checker.check(result.verification.path, true);
  checker.check(result.artifacts.report, true);
  if (result.artifacts.masking) checker.check(result.artifacts.masking, true);
  const pointers = new Map();
  for (const kind of ['scenarios', 'engineeringChecks']) {
    for (const [index, row] of (result[kind] ?? []).entries()) {
      for (const reference of row.evidence) checker.check(reference, true);
      pointers.set(itemKey(kind, row), '/' + kind + '/' + index + '/evidence');
    }
    for (const row of entry.submission[kind] ?? []) {
      if (!pointers.has(itemKey(kind, row))) throw Error('缺少逐案證據索引');
    }
  }
  /** 預覽及套用最後一刻均核對回查與附件。 */
  function recheck() {
    verifyFinishedWrites(entry.finishedClaim);
    checker.recheck();
  }
  recheck();
  return { recheck, fingerprint: checker.fingerprint, pointers };
}

/** 只交付選測識別與可定位的原件指標，排除操作內容、帳號及工作權杖。 */
function collectGroup(row, approved, entry, proofs) {
  const summary = entry?.submission;
  const verified = row.status === 'completed' && row.released && summary?.eligibleForReview;
  let proof;
  if (verified) {
    try { proof = bindEvidence(entry); }
    catch { /* 原件遺失或讀取中變動，該組不列入通過。 */ }
  }
  if (proof) proofs.push(proof);
  const source = summary ?? approved;
  const items = [];
  for (const kind of ['scenarios', 'engineeringChecks']) {
    for (const item of source[kind] ?? []) {
      const status = item.status === 'passed' && proof ? 'passed' :
        ['failed', 'blocked'].includes(item.status) ? item.status : 'not-run';
      items.push({ id: item.id, kind, status, ...(item.feature && { feature: item.feature }),
        ...(proof && { evidencePointer: proof.pointers.get(itemKey(kind, item)) }) });
    }
  }
  return { groupId: row.groupId, attempt: row.attempt, revision: approved.revision, items,
    status: verified && !proof ? 'unverified' : row.status, reason: verified && !proof ? 'check-evidence' : row.reason,
    released: row.released === true, assignmentSha256: row.assignmentSha256, resultSha256: row.resultSha256 };
}

/** 將識別字放入縮排程式碼區塊，禁止換行注入 Markdown。 */
function reportDraft(report, groups, counts, cleanup) {
  const lines = ['# 本輪實測報告草稿', '', '尚待獨立審核。請逐案核對原件、版本、環境與資源釋放。', '',
    '    ' + JSON.stringify(report.runId), '    ' + report.approvedPlanSha256, '',
    '通過 ' + counts.passed + '，失敗 ' + counts.failed + '，阻塞 ' + counts.blocked + '，未驗證 ' + counts['not-run'] + '。'];
  for (const group of groups) {
    lines.push('', '## 組別與受測版本', '', '    ' + JSON.stringify([group.groupId, group.attempt, group.revision]),
      '    result.json SHA-256 ' + (group.resultSha256 ?? '未提供'));
    for (const item of group.items) lines.push('    ' + JSON.stringify(item));
  }
  lines.push('', '## 待辦', '', '審核各組 result.json 所引報告、驗證輪次及附件。另依授權處理清理和外部回寫。', '');
  for (const row of cleanup) lines.push('    ' + JSON.stringify(row));
  return lines.join('\n') + '\n';
}

/** 所有組都須有同一受測版本、結案登記及釋放證據。 */
function closeout(context) {
  const { report, plan, entries, registry } = context;
  const approved = new Map(plan.groups.map(group => [group.groupId, group]));
  const proofs = [], cleanup = [], versions = new Set();
  const commonDir = plan.groups.every(g => g.repo === plan.groups[0].repo) ? repo => repo : checkoutFamilies();
  const counts = { passed: 0, failed: 0, blocked: 0, 'not-run': 0 };
  const groups = report.groups.map(row => {
    const group = approved.get(row.groupId);
    const entry = entries.get(row.groupId);
    const result = collectGroup(row, group, entry, proofs);
    for (const item of result.items) counts[item.status]++;
    versions.add(JSON.stringify([commonDir(group.repo), group.revision?.head,
      group.revision?.dirtySha256, entry?.assignment.target.serviceVersion]));
    if (result.status !== 'completed' || !result.released) {
      const action = result.status === 'completed' ? 'check-result-and-release' :
        recoveryAction({ ...row, status: result.status, reason: result.reason }, report.coordinationEnabled);
      cleanup.push({ groupId: row.groupId, action });
    }
    return result;
  });
  const issue = report.issue ?? (!registry || !report.coordinationEnabled ? 'verify-participants' :
    cleanup.length || proofs.length !== groups.length || !counts.passed ? 'incomplete' :
      versions.size !== 1 ? 'mixed-versions' : null);
  const next = cleanup.some(row => row.action === 'verify-write') ? 'verify-write' :
    cleanup[0]?.action ?? (issue ? 'review-plan' : 'review-report');
  const draft = reportDraft(report, groups, counts, cleanup);
  const receipt = { schemaVersion: 1, runId: report.runId, approvedPlanSha256: report.approvedPlanSha256,
    status: issue ? 'blocked' : 'review-required', eligibleForReview: !issue, issue, next, counts, groups,
    cleanup, pendingReview: ['evidence', 'environment', 'integration'], draft };
  if (!issue) receipt.token = hash(JSON.stringify([context.root, context.snapshotHash, registry.previous,
    groups, proofs.map(proof => proof.fingerprint()), draft]));
  return { receipt, proofs };
}

/** 預覽只讀。套用逐次重新核對，排他新建本輪草稿，不代替審核、回寫或釋放。 */
export function finishCommand(args, inspectContext, emit = row => console.log(JSON.stringify(row))) {
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    console.log('bdd run finish --dir DIR --run-id ID [--preview | --apply TOKEN]\n' +
      'bdd run finish --dir DIR --run-id ID --group ID --claim-id ID');
    return 0;
  }
  const start = performance.now();
  const string = { type: 'string' };
  const options = { dir: string, 'run-id': string, preview: { type: 'boolean' }, apply: string };
  const { values, tokens } = parseArgs({ args, options, tokens: true });
  requireUniqueReceiptOptions(tokens, Object.keys(options));
  if (process.env.BDD_HANDOFF_DIR || !values.dir?.trim() || !values['run-id']?.trim() ||
      (values.apply !== undefined && (values.preview || !/^[a-f0-9]{64}$/.test(values.apply)))) {
    throw Error('請由主控指定本輪目錄、輪次和單一操作');
  }
  const context = inspectContext(values.dir, values['run-id']);
  const { receipt, proofs } = closeout(context);
  if (values.apply !== undefined) {
    if (values.apply !== receipt.token) throw Error('本輪預覽已失效，請重新核對');
    const repos = context.plan.groups.map(g => g.repo);
    const target = resolveNewOutput(repos, path.join(context.root, 'RUN-REPORT.md'), '--apply');
    for (const proof of proofs) proof.recheck();
    context.verify();
    checkRegistryCursor(context.registry);
    writeNewFile(target.file, receipt.draft, 0o600, target.staged);
    receipt.status = 'draft-saved';
    receipt.reportSha256 = hash(receipt.draft);
    delete receipt.token;
  }
  emit({ ...receipt, elapsedMs: Math.round(performance.now() - start) });
  return receipt.eligibleForReview ? 0 : 1;
}
