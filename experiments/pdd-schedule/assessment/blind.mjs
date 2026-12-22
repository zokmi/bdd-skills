import fs from 'node:fs';

/** 依版本庫內的兩組獨審評估題產生盲測輸入，答案留待作答後核對。 */
function questions(skill) {
  const url = new URL('../../../skills/' + skill + '/evals/evals.json', import.meta.url);
  const suite = JSON.parse(fs.readFileSync(url, 'utf8'));
  return suite.evals.map(({ id, prompt, files }) => ({ skill, id, prompt,
    files: files.map(file => 'skills/' + skill + '/' + file) }));
}

console.log(JSON.stringify([...questions('bdd-result-audit'), ...questions('bdd-issue-reply-audit')], null, 2));
