import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { readJson } from './lib/kit-config.mjs';
import { toMssqlConfig } from './lib/connection-string.mjs';

function setting(object, key) {
  if (!object || typeof object !== 'object') return;
  const folded = key.toLowerCase();
  const matches = Object.keys(object).filter(name => name.toLowerCase() === folded);
  if (matches.length > 1) throw new Error('Ambiguous database setting: ' + key);
  return matches.length ? object[matches[0]] : undefined;
}

function resolveConnectionString(settings, root, env = process.env) {
  if (settings?.enabled !== true) throw new Error('Database helper is disabled');
  if (settings.connectionEnv && Object.hasOwn(env, settings.connectionEnv) && env[settings.connectionEnv]) {
    return env[settings.connectionEnv];
  }
  let connection;
  const key = settings.connectionName ?? 'DefaultConnection';
  for (const file of settings.appsettings ?? []) {
    const absolute = path.resolve(root, file);
    let data;
    try {
      data = readJson(absolute);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    const value = setting(setting(data, 'ConnectionStrings'), key);
    if (value !== undefined) connection = value;
  }
  if (typeof connection !== 'string' || !connection.trim()) {
    throw new Error('Configured database connection string is missing');
  }
  return connection;
}

function createDb(settings, { root = process.cwd() } = {}) {
  const absoluteRoot = path.resolve(root);
  const projectRequire = createRequire(path.join(absoluteRoot, 'package.json'));
  let sql;

  async function openPool() {
    const config = toMssqlConfig(resolveConnectionString(settings, absoluteRoot), settings);
    if (!sql) {
      let driverPath;
      try {
        driverPath = projectRequire.resolve('mssql');
      } catch (error) {
        if (error.code !== 'MODULE_NOT_FOUND') throw error;
        throw new Error('Install mssql in the project to use the database helper', { cause: error });
      }
      const driver = await import(pathToFileURL(driverPath).href);
      sql = driver.default ?? driver;
    }
    return { sql, pool: new sql.ConnectionPool(config) };
  }

  async function withPool(action) {
    const { pool } = await openPool();
    let result;
    try {
      await pool.connect();
      result = await action(pool);
    } catch (error) {
      try { await pool.close(); }
      catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Database operation and cleanup failed'); }
      throw error;
    }
    await pool.close();
    return result;
  }

  function commands(useRequest) {
    function select(text, params, resultKey) {
      return useRequest(async request => {
        for (const [name, value] of Object.entries(params)) request.input(name, value);
        return (await request.query(text))[resultKey] ?? [];
      });
    }
    return {
      run(text) {
        return useRequest(async request => (await request.batch(text)).recordsets);
      },
      query(text, params = {}) {
        return select(text, params, 'recordset');
      },
      querySets(text, params = {}) {
        return select(text, params, 'recordsets');
      },
    };
  }

  async function withSession(verify) {
    if (typeof verify !== 'function') throw new TypeError('Expected a database session callback');
    return withPool(async pool => {
      const pending = new Set();
      let active = true;
      const session = commands(action => {
        if (!active) return Promise.reject(new Error('Database session is closed'));
        const operation = Promise.resolve().then(() => action(pool.request()));
        pending.add(operation);
        const complete = () => pending.delete(operation);
        operation.then(complete, complete);
        return operation;
      });
      try {
        return await verify(session);
      } finally {
        active = false;
        await Promise.allSettled(pending);
      }
    });
  }

  async function holdAppLock(resource, holdMs) {
    if (typeof resource !== 'string' || !resource || resource.length > 255 ||
        !Number.isInteger(holdMs) || holdMs < 1 || holdMs > 2147483647) {
      throw new Error('Invalid app lock resource or hold time');
    }
    const { sql, pool } = await openPool();
    let tx;
    let timer;
    let cleanup;

    function release() {
      clearTimeout(timer);
      return cleanup ??= (async () => {
        try {
          if (tx) await tx.rollback().catch((error) => {
            if (error.code !== 'ENOTBEGUN' && error.code !== 'EABORT') throw error;
          });
        } finally {
          await pool.close();
        }
      })();
    }

    try {
      await pool.connect();
      tx = new sql.Transaction(pool);
      await tx.begin();
      const result = await new sql.Request(tx).input('res', resource).query(
        "DECLARE @r int; EXEC @r = sp_getapplock @Resource=@res, @LockMode='Exclusive', " +
        "@LockOwner='Transaction', @LockTimeout=5000; SELECT @r AS r;"
      );
      const got = result.recordset[0]?.r;
      if (!Number.isInteger(got)) throw new Error('Missing app lock return code');
      if (got < 0) {
        await release();
        return { got, held: false, release };
      }
      timer = setTimeout(() => { release().catch(() => {}); }, holdMs);
      timer.unref();
      return { got, held: true, release };
    } catch (error) {
      try {
        await release();
      } catch (cleanupError) {
        if (cleanupError !== error) throw new AggregateError([error, cleanupError], 'App lock and cleanup failed');
      }
      throw error;
    }
  }

  return { ...commands(action => withPool(pool => action(pool.request()))), withSession, holdAppLock };
}

export { createDb, resolveConnectionString };
