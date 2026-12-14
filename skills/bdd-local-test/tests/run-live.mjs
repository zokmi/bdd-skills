// Opt-in only. Each run owns a private directory, browser session and loopback listener.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { runPlaywrightCli } from '../scripts/lib/worktree-cli.mjs';

const now = () => new Date().toISOString();

// Use Claude Code's own local tool host without invoking a model or sending test data.
async function claudePreview(root, cli, runId) {
  const child = spawn('claude', ['mcp', 'serve'], { cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const timer = setTimeout(() => child.kill(), 30000);
  const send = (method, params, id) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  const lines = createInterface({ input: child.stdout });
  const command = [process.execPath, cli, 'run', 'resume', '--preview', '--dir', root, '--run-id', runId];
  const win = process.platform === 'win32';
  const quote = s => "'" + s.replaceAll("'", win ? "''" : "'\\''") + "'";
  try {
    await once(child, 'spawn');
    send('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'bdd-run', version: '1' } }, 1);
    for await (const line of lines) {
      const reply = JSON.parse(line);
      if (reply.error) throw Error(reply.error.message);
      if (reply.id === 1) {
        send('notifications/initialized', {});
        send('tools/call', { name: win ? 'PowerShell' : 'Bash',
          arguments: { command: (win ? '& ' : '') + command.map(quote).join(' ') } }, 2);
      }
      if (reply.id === 2) {
        const text = reply.result.content[0].text;
        assert.ok(!reply.result.isError, text);
        const output = JSON.parse(text);
        if (output.stdout === undefined) return output;
        assert.ok(!output.interrupted && !output.stderr, output.stderr);
        return JSON.parse(output.stdout);
      }
    }
    throw Error('No Claude Code response');
  } finally {
    clearTimeout(timer);
    lines.close();
    child.stdin.end();
    child.kill();
  }
}

export async function liveRun(t, f, cli, write) {
  const { root, state, plan } = f;
  const session = 'bdd-' + randomUUID().slice(0, 8);
  const db = new DatabaseSync(path.join(root, 'orders.sqlite'));
  db.exec("CREATE TABLE products (id TEXT PRIMARY KEY, name TEXT); INSERT INTO products VALUES ('P','Pear');" +
    "CREATE TABLE orders (id TEXT PRIMARY KEY, buyer TEXT, product TEXT REFERENCES products(id))");
  const received = Promise.withResolvers();
  const commit = Promise.withResolvers();
  const operation = createHash('sha256').update(session + ':buyer:order-1').digest('hex');
  let productAt, orderAt, committedAt, pageAt, openAt, searchAt, responseAt;
  const server = createServer(async (req, res) => {
    if (req.url === '/') {
      if (openAt) pageAt ??= Date.now();
      res.setHeader('Content-Type', 'text/html');
      return res.end('<button onclick="fetch(\'/product\').then(r=>r.json()).then(p=>document.querySelector(\'output\').textContent=p.name)">Search</button><output></output>');
    }
    if (req.url === '/product') {
      productAt ??= now();
      return res.end(JSON.stringify(db.prepare('SELECT * FROM products WHERE id=?').get('P')));
    }
    if (req.url === '/orders' && req.method === 'POST' && req.headers['idempotency-key'] === operation) {
      orderAt = now();
      received.resolve();
      await commit.promise;
      if (res.destroyed) return;
      db.prepare('INSERT OR IGNORE INTO orders VALUES (?,?,?)').run(operation, 'buyer', 'P');
      committedAt = now();
      return res.destroy(); // lost response after a real commit
    }
    if (req.url === '/orders/' + operation && req.headers['x-role'] === 'buyer') {
      return res.end(JSON.stringify(db.prepare('SELECT * FROM orders WHERE id=? AND buyer=?').all(operation, 'buyer')));
    }
    res.writeHead(404).end();
  });
  const browser = (...args) => runPlaywrightCli(session, args, { cwd: root });
  let opened = false;
  try {
    state.approvedAt = now();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = 'http://127.0.0.1:' + server.address().port;
    assert.equal((await fetch(url)).status, 200);
    state.coordination.targets['api-5410'] = url;
    for (const [i, a] of f.assignments.entries()) {
      a.environment = { uiUrl: url, apiUrl: url, databaseTarget: 'temporary SQLite', writeAuthorized: i === 1,
        confirmationBasis: 'Dedicated local M3 integration test' };
      a.account.role = state.groups[i].role = 'buyer';
      a.browser.isolationId = i === 0 ? session : session + '-' + i;
      state.groups[i].prerequisites = [{ id: 'api-5410', at: now() }, { id: 'product-P', at: now() }];
    }
    state.observedAt = now();
    f.save();
    function start(i) {
      const { claimId } = f.call('claim', i);
      const flags = ['--claim-id', claimId];
      f.call('start', i, ...flags);
      return (action, ...args) => f.call(action, i, ...flags, ...args);
    }
    const writer = start(1);
    const { claimId } = writer('begin-write', '--resource', 'order', '--operation', operation);
    const request = assert.rejects(fetch(url + '/orders', {
      method: 'POST', headers: { 'idempotency-key': operation }, signal: AbortSignal.timeout(110000),
    }), /fetch failed/);
    await received.promise;
    writer('first-operation', '--at', orderAt);
    const product = start(0);
    assert.equal(f.inspect().groups[2].reason, 'dependency');
    opened = true;
    openAt = Date.now();
    await browser('open', url);
    const search = `async page => {
      await page.getByRole('button', { name: 'Search' }).click();
      await page.getByText('Pear', { exact: true }).waitFor();
      return page.locator('output').innerText();
    }`;
    searchAt = Date.now();
    const result = await browser('run-code', search);
    responseAt = Date.now();
    assert.equal(JSON.parse(result.result), 'Pear');
    assert.ok(pageAt && productAt, 'Expected browser navigation and product request');
    const readyAt = Math.max(...state.groups[0].prerequisites.map(p => Date.parse(p.at)));
    const queryAt = Date.parse(productAt);
    const stages = { dispatchMs: openAt - readyAt, navigateMs: pageAt - openAt,
      afterNavigationMs: searchAt - pageAt, clickMs: queryAt - searchAt,
      readyToQueryMs: queryAt - readyAt, verifyMs: responseAt - queryAt };
    t.diagnostic(JSON.stringify({ session, stages }));
    product('first-operation', '--at', productAt);
    assert.equal(db.prepare('SELECT count(*) AS n FROM orders').get().n, 0);
    commit.resolve();
    await request;
    assert.ok(productAt < committedAt);
    const preview = f.run('resume', '--preview');
    assert.equal(preview.status, 0, preview.stderr);
    const local = JSON.parse(preview.stdout);
    assert.equal(local.preview[1].action, 'verify-write');
    const remote = await claudePreview(root, cli, plan.runId);
    assert.deepEqual(remote, local);
    if (process.env.BDD_M3_DESKTOP === '1') {
      // Allow the active Codex desktop session to independently inspect the held write.
      const receipt = path.join(root, 'desktop-preview.json');
      console.log('Waiting for desktop preview', root, plan.runId);
      for (let i = 0; i < 180 && !fs.existsSync(receipt); i++) {
        await new Promise(resolve => setTimeout(resolve, 500));
      }
      assert.deepEqual(JSON.parse(fs.readFileSync(receipt, 'utf8')), remote);
      t.diagnostic('Codex desktop and Claude Code preview match');
    }
    assert.throws(() => writer('begin-write', '--resource', 'order', '--operation', operation), /already recorded/);
    const lookup = async () => (await fetch(url + '/orders/' + operation, { headers: { 'x-role': 'buyer' } })).json();
    const orders = await lookup();
    assert.deepEqual(orders, [{ id: operation, buyer: 'buyer', product: 'P' }]);
    const folder = f.folder(f.writer);
    const evidence = 'lookup.json';
    const evidenceSha256 = write(path.join(folder, evidence), orders);
    write(path.join(folder, 'write-' + operation + '.json'), {
      claimId, operation, checked: true, evidence, evidenceSha256, outcome: 'committed',
    });
    writer('resolve-write');
    f.complete(1, 'Committed once. Verified by business key after the lost response.');
    writer('finish');
    state.groups[2].prerequisites.push({ id: 'order', at: now() });
    state.observedAt = now();
    f.save();
    const buyer = start(2);
    const readAt = now();
    assert.deepEqual(await lookup(), orders);
    buyer('first-operation', '--at', readAt);
    await browser('close');
    opened = false;
    f.complete(0, 'Search returned Pear before the order was committed.');
    product('finish');
    f.complete(2, 'Buyer read the committed order.');
    buyer('finish');
    assert.equal(f.inspect().counts.completed, 3);
    const timing = JSON.parse(f.run('timing').stdout);
    assert.equal(timing.measured, 3);
    assert.equal(timing.attempts.find(a => a.groupId === 'product').waitMs, stages.readyToQueryMs);
    const line = f.run('report');
    assert.equal(line.status, 0);
    fs.writeFileSync(path.join(root, 'REPORT.md'), '## BDD 執行模式\n' + line.stdout);
    assert.match(line.stdout, /OR-02.*已量測 3/);
    t.diagnostic(JSON.stringify({ session, productAt, committedAt, readAt, orders: orders.length,
      handoff: remote.preview[1].action, report: line.stdout.trim() }));
  } finally {
    server.closeAllConnections();
    commit.resolve();
    server.close();
    db.close();
    if (opened) await browser('close');
  }
}
