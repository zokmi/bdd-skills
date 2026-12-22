import { connect } from 'node:net';

const socket = connect('/tmp/registry.sock');
socket.setTimeout(10000, () => socket.destroy(new Error('timeout')));
process.stdin.pipe(socket);
socket.pipe(process.stdout);
