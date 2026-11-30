import { resolve } from 'node:path';
import { startServer } from './server.js';

const { ORACLE_LITE_FILE, ORACLE_LITE_PORT, ORACLE_LITE_HOST, ORACLE_LITE_USER,
  ORACLE_LITE_PASSWORD, ORACLE_LITE_SYS_PASSWORD, ORACLE_LITE_SYSTEM_PASSWORD, ORACLE_LITE_AUTH_KEY, ORACLE_LITE_SERVICE, ORACLE_LITE_OCI_PORT, ORACLE_LITE_OCI_PYTHON } = process.env;
const file = resolve(ORACLE_LITE_FILE ?? './oracle-lite.db');
try {
  const server = await startServer({
    file,
    port: ORACLE_LITE_PORT === undefined ? undefined : Number(ORACLE_LITE_PORT),
    host: ORACLE_LITE_HOST,
    user: ORACLE_LITE_USER,
    password: ORACLE_LITE_PASSWORD,
    sysPassword: ORACLE_LITE_SYS_PASSWORD,
    systemPassword: ORACLE_LITE_SYSTEM_PASSWORD,
    authKey: ORACLE_LITE_AUTH_KEY,
    service: ORACLE_LITE_SERVICE,
    oci: ORACLE_LITE_OCI_PORT === undefined ? undefined : {
      port: Number(ORACLE_LITE_OCI_PORT), python: ORACLE_LITE_OCI_PYTHON ?? 'python3'
    }
  });
  process.once('SIGINT', () => server.close().catch(shutdownError));
  process.once('SIGTERM', () => server.close().catch(shutdownError));
  const { address, port } = server.address;
  console.log(`Oracle Lite listening at ${address}:${port}/${(ORACLE_LITE_SERVICE ?? 'ORCLPDB1').toUpperCase()}`);
  if (server.ociAddress) {
    const { address, port } = server.ociAddress;
    console.log(`Oracle Lite OCI listening at ${address}:${port}/${(ORACLE_LITE_SERVICE ?? 'ORCLPDB1').toUpperCase()}`);
  }
} catch (error) {
  shutdownError(error);
}

function shutdownError(error) {
  console.error(error.message);
  process.exitCode = 1;
}
