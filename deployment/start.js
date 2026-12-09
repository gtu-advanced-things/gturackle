import { readFileSync } from 'node:fs';
import { startServer } from '../src/server.js';

const config = JSON.parse(readFileSync('/var/lib/gturackle/deployment.json', 'utf8'));
const server = await startServer({
  ...config.primary, maxSessionsPerDatabase: 2, idleTimeoutMs: 15 * 60 * 1000, databases: config.databases, serviceAliases: config.serviceAliases,
  onDiagnostic: event => console.info(JSON.stringify({time:new Date().toISOString(),...event})),
  host: '0.0.0.0', port: 1522,
  oci: { port: 1521, python: '/opt/oci/bin/python' }
});
console.log('Classroom listener ready on port 1521; services:', server.services.join(', '));
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close().catch(error => {
  console.error(error.message); process.exitCode = 1;
}));
