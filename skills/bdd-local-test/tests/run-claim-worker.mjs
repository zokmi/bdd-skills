import { runQuery } from '../scripts/lib/run-query.mjs';

process.on('message', ({ args, dir }) => {
  process.env.BDD_RUN_REGISTRY_DIR = dir;
  let out;
  const log = console.log;
  console.log = value => { out = JSON.parse(value); };
  try {
    runQuery(args);
    process.send({ won: Boolean(out.claimId), claimId: out.claimId, sequence: out.sequence });
  } catch (error) {
    process.send({ won: false, error: error.message });
  } finally {
    console.log = log;
  }
});
process.send('ready');
