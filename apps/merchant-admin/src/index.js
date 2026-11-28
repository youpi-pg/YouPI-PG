import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AdminServer } from './server.js';
import { getDatabase, runMigrations, ensureDatabaseInitialized } from '@youpi/db';
import { assertRequiredEnv, resolveBindHost } from '@youpi/common';

export function startAdminServer(port = null, options = {}) {
  assertRequiredEnv('Merchant Admin', ['JWT_SECRET']);
  const finalPort = port || Number(process.env.MERCHANT_ADMIN_PORT || 6001);
  const db = options.db || getDatabase();
  ensureDatabaseInitialized(db);
  runMigrations(db);

  const adminServer = new AdminServer({ db, ...options });
  const rawServer = adminServer.createServer();

  return new Promise(resolve => {
    const instance = rawServer.listen(finalPort, resolveBindHost(), () => {
      console.log(`[Merchant Admin] Server listening on port ${finalPort}`);
      resolve({
        port: finalPort,
        close: () => new Promise(cb => instance.close(cb))
      });
    });
  });
}

// Auto-run if executed directly as main script
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startAdminServer();
}
