const faults = {
  'SC-01-partial': '只檢查開始時間是否相等',
  'SC-01-encloses': '只看新起點，漏掉完整包含',
  'SC-02-touch': '將後方相接視為衝突',
  'SC-02-other': '比對時忽略場地',
};

/** 將範例同一日內的分鐘端點轉為例表時間。 */
function time(minute) {
  if (!Number.isInteger(minute) || minute < 0 || minute >= 1440) throw new Error('超出同日排程範例');
  return [Math.floor(minute / 60), minute % 60].map(n => String(n).padStart(2, '0')).join(':');
}

/** 從固定答案產生業務規則輸入，寫入副作用的期望來自排程需求。 */
function rule(source, fault, start, end, same, conflict) {
  return { source, fault, priorityReason: conflict ? '防止同場地重複預約' : '避免拒絕合法時段或改到其他排程',
    method: 'API',
    given: ['BDD-甲只有 09:00 至 10:00 的排程，BDD-乙沒有排程'],
    when: ['有權人透過 API 在 <場地> 新增 <開始> 至 <結束> 的排程'],
    then: conflict ? ['拒絕新增', '透過 API 查詢，BDD-甲仍只有原時段，BDD-乙仍為空'] :
      ['新增成功', '透過 API 查詢，只有 <場地> 新增 <開始> 至 <結束> 一筆，BDD-甲的原時段未變'],
    values: { 場地: same ? 'BDD-甲' : 'BDD-乙', 開始: time(start), 結束: time(end) } };
}

/**
 * 從核准的 C# 測試原文取出固定答案，獨立核對半開時段規則。
 * @param {string} program 已核對的測試程式文字，僅讀取資料列。
 * @returns {object[]} id 是原列，input 是整數分鐘與同場地布林值，conflict 是預期，rule 是對應業務規格。
 */
export function scheduleCases(program) {
  const rows = [...program.matchAll(/\("(SC-[\w-]+)", (\d+), (\d+), (true|false), (true|false)\)/g)];
  if (rows.length !== 4 || new Set(rows.map(r => r[1])).size !== 4 ||
      !program.includes('Schedule.HasConflict(540, 600, row.Start, row.End, row.Same)')) {
    throw new Error('C# 排程基準已變更，請重新核對來源');
  }
  const cases = [];
  for (const [, id, a, b, room, expected] of rows) {
    const start = Number(a), end = Number(b), same = room === 'true', conflict = expected === 'true';
    if (!faults[id] || start >= end || (same && Math.max(start, 540) < Math.min(end, 600)) !== conflict) {
      throw new Error('C# 對照列與排程假設不一致');
    }
    const source = 'experiments/pdd-schedule/tests/Program.cs#' + id + '、scenario-coverage.md 排程範例';
    cases.push({ id, input: { a: 540, b: 600, c: start, d: end, same }, conflict,
      rule: rule(source, faults[id], start, end, same, conflict) });
  }
  return cases;
}

/** 4A 另從後方相接推導前方相接，推導列不屬於 4D 的實際反例。 */
export function coverageRules(program) {
  const rules = [];
  for (const { rule: item, input: { c: start, d: end, same } } of scheduleCases(program)) {
    rules.push(item);
    if (same && start === 600) {
      rules.push(rule(item.source + '（依半開區間反向推導）', '將前方相接視為衝突', 540 - (end - start), 540, true, false));
    }
  }
  if (rules.length !== 5) throw new Error('排程基準缺少同場地相接對照');
  return rules;
}
