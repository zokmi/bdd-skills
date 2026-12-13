import { check } from './compose-config.mjs';

try { console.log(JSON.stringify(check(process.argv.slice(2)))); }
catch (error) {
  console.error(error.code?.startsWith('ERR_PARSE_ARGS') ? 'Invalid Compose check arguments' : error.message);
  process.exitCode = 2;
}
