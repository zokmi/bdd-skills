import fs from 'node:fs';
import { isCliEntry } from '../../../skills/bdd-local-test/scripts/lib/cli-entry.mjs';
import { coverageRules } from '../../../skills/bdd-local-test/scripts/lib/pdd-schedule.mjs';

/** 由工作區的 C# 固定答案產生既有 4A 排程基準。 */
export function scheduleRules() {
  return coverageRules(fs.readFileSync(new URL('../tests/Program.cs', import.meta.url), 'utf8'));
}

if (isCliEntry(import.meta)) console.log(JSON.stringify({ contractVersion: 1, rules: scheduleRules() }));
