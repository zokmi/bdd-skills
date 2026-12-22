import https from 'node:https';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';

/** 只攔截網路邊界，測試 CLI 使用的核對器沒有接受本機回應或改寫主機的參數。 */
export function github(t, f, repository = 'example/schedule', args = {
  ciRunId: '12345678901', ciAttempt: '2', ciArtifactId: '9876543210',
}, revision = '7'.repeat(40)) {
  const calls = [];
  const base = '/repos/' + repository + '/';
  const endpoint = 'actions/runs/' + args.ciRunId;
  t.mock.method(https, 'get', (url, options, callback) => {
    const key = String(url).replace('https://api.github.com' + base, '');
    calls.push(key);
    const replies = {
      [endpoint]: f.run,
      [endpoint + '/attempts/' + args.ciAttempt]: f.attempt,
      ['actions/artifacts/' + args.ciArtifactId]: f.artifact,
      ['git/trees/' + revision + '?recursive=1']: f.git,
    };
    const req = new EventEmitter();
    queueMicrotask(() => {
      const value = replies[key];
      const res = Readable.from([Buffer.from(JSON.stringify(value ?? { detail: 'private-token' }))]);
      res.statusCode = f.statusCode ?? (value ? 200 : 404);
      callback(res);
    });
    return req;
  });
  return calls;
}
