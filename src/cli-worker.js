import { listenLocal } from './cli-server.js';
import { lockWorker, storePaths } from './cli-store.js';

const [root, address, port] = process.argv.slice(2);
const shutdown = new AbortController();
process.once('disconnect', () => shutdown.abort());
let release;
try {
  if (!process.connected) throw new Error('The database worker requires a supervisor.');
  release = lockWorker(storePaths(root));
  if (!release) throw new Error('The previous database worker is still shutting down.');
  await listenLocal(root, address, Number(port), shutdown.signal, (endpoint, actualPort, services) => {
    if (process.connected) process.send({ endpoint, port: actualPort, services });
  });
} catch (error) {
  console.error(error.message);
  if (process.connected) process.send({ error: error.message });
  process.exitCode = 1;
} finally {
  release?.();
  if (process.connected) process.disconnect();
}
