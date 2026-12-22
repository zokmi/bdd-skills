import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { parseEvidence, readPlan, safeText } from './assessment-input.mjs';
import { key, planned } from './assertion-assessment.mjs';
import { requireUniqueReceiptOptions } from './receipt-options.mjs';

const limit = 8 * 1024 * 1024;
const observations = 'evidence/readings.json';

/** 逐行接收 UTF-8 JSON，解析前限制輸入量，不把觀察送入命令列。 */
async function* events(input) {
  let bytes = 0;
  let pending = Buffer.alloc(0);
  for await (const chunk of input) {
    bytes += chunk.length;
    if (bytes > limit) throw new Error();
    const data = Buffer.concat([pending, chunk]);
    let start = 0;
    for (let end = data.indexOf(10); end >= 0; end = data.indexOf(10, start)) {
      if (end - start > 65536) throw new Error();
      yield parseEvidence(data.subarray(start, end));
      start = end + 1;
    }
    pending = data.subarray(start);
    if (pending.length > 65536) throw new Error();
  }
  if (pending.length) yield parseEvidence(pending);
}

/** 將實測身分與核准版本綁定，拒絕任選分組或夾帶額外欄位。 */
function prepare(header, plan, sha256) {
  const { runId, groupId, revision, attempt, roundIndex, serviceVersion, approvedPlanSha256 } = header;
  const groups = plan.groups.filter(g => g.groupId === groupId);
  if (!revision || Object.keys(header).length !== 7 || runId !== plan.runId || approvedPlanSha256 !== sha256 ||
      groups.length !== 1 || !isDeepStrictEqual(revision, groups[0].revision) ||
      !Number.isSafeInteger(attempt) || attempt < 1 || !Number.isSafeInteger(roundIndex) || roundIndex < 0 ||
      !safeText(serviceVersion) || !safeText(groupId) || !safeText(runId)) throw new Error();
  const items = planned(groups[0]);
  const index = new Map(items.map(row => [key(row), row.assertions]));
  if (index.size !== items.length) throw new Error();
  return index;
}

/** 只保留核准操作的實際觀察或未執行原因，不接受狀態判決與證據授權。 */
function validateReading(row, index, seen) {
  const { action, method, assertion, source } = row;
  const identity = key(row);
  const specs = index.get(identity);
  if (!Number.isSafeInteger(assertion) || assertion < 0 || !specs?.[assertion] ||
      specs[assertion].action !== action || specs[assertion].method !== method ||
      !safeText(action) || !safeText(method) || !safeText(row.id)) throw new Error();
  const token = JSON.stringify([identity, assertion]);
  if (seen.has(token)) throw new Error();
  seen.add(token);
  const fields = ['id', 'assertion', 'action', 'method', 'source'];
  if (row.feature !== undefined || row.kind !== undefined) {
    if (!safeText(row.feature) || !safeText(row.kind)) throw new Error();
    fields.push('feature', 'kind');
  }
  if (!['execution', 'blocked', 'not-run', 'missing', 'unreadable', 'capture', 'cache'].includes(source)) throw new Error();
  const field = source === 'execution' ? 'actual' : 'reason';
  fields.push(field);
  if (!safeText(row[field]) || !isDeepStrictEqual(Object.keys(row).sort(), fields.sort())) throw new Error();
}

/** 實測端專用。只在已備妥的受控目錄建立新檔，未正常結束的 JSON 不得交接。 */
export async function recordObservations(args) {
  let fd;
  try {
    const string = { type: 'string' };
    const { values, tokens } = parseArgs({ args, tokens: true, options: { root: string, sha256: string } });
    requireUniqueReceiptOptions(tokens, ['root', 'sha256']);
    if (!values.root || !values.sha256) throw new Error();
    const root = path.resolve(values.root);
    const plan = readPlan(root, values.sha256);
    const seen = new Set(), hash = createHash('sha256');
    let index, length = 0;
    /** 每筆立即落盤，摘要依實際 UTF-8 位元組計算。 */
    function write(text) {
      const bytes = Buffer.from(text);
      length += bytes.length;
      if (length > limit) throw new Error();
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
      hash.update(bytes);
    }
    for await (const event of events(process.stdin)) {
      if (!index) {
        index = prepare(event, plan, values.sha256);
        for (const dir of [root, path.join(root, 'evidence')]) {
          if (!fs.lstatSync(dir).isDirectory()) throw new Error();
        }
        fd = fs.openSync(path.join(root, observations), 'wx', 0o600);
        write(JSON.stringify(event).slice(0, -1) + ',"readings":[\n');
      } else {
        validateReading(event, index, seen);
        write((seen.size > 1 ? ',\n' : '') + JSON.stringify(event));
      }
    }
    if (!seen.size) throw new Error();
    write('\n]}\n');
    console.log(JSON.stringify({ observations, observationsSha256: hash.digest('hex'),
      count: seen.size, grantsProof: false, productApproved: false }));
    return 0;
  } catch {
    throw new Error('留證未完成，請核對清單、版本、去敏觀察及全新輸出路徑，勿採用中斷檔');
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
