// Starts the AppReader sync server.
//
//   node dist/server.mjs                 serve (DATA_DIR, PORT, HOST, MAX_FILE_MB)
//   node dist/server.mjs reset-admin-key print a new admin key (the old one stops working)
//
// On first start the admin key is printed once. Use it in the app's Sync
// settings to add each device; each device gets its own key.

import { Store } from "./store";
import { createSyncServer } from "./server";

const dataDir = process.env.DATA_DIR ?? "./data";
const port = Number(process.env.PORT ?? 8080);
const host = process.env.HOST ?? "0.0.0.0";
const maxFileBytes = Number(process.env.MAX_FILE_MB ?? 512) * 1024 * 1024;

const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);

async function main() {
  const store = await Store.open({ dataDir, maxFileBytes });
  if (process.argv[2] === "reset-admin-key") {
    console.log(`New admin key: ${store.resetAdminKey()}`);
    store.close();
    return;
  }
  const admin = store.ensureAdminKey();
  if (admin) {
    console.log("\n  AppReader sync server: first start.");
    console.log(`  Admin key (shown once; keep it safe): ${admin}`);
    console.log("  Enter it in AppReader → Sync to add a device.\n");
  }
  const server = createSyncServer(store, { log });
  server.listen(port, host, () => log(`listening on http://${host}:${port}, vault at ${store.vaultDir}, revision ${store.latestRev()}`));
  const stop = () => {
    log("stopping");
    server.close(() => {
      store.close();
      process.exit(0);
    });
    server.closeAllConnections();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
