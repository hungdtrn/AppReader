// Starts the AppReader sync server.
//
//   node dist/server.mjs                 serve (DATA_DIR, PORT, HOST, MAX_FILE_MB, SCAN_SECONDS)
//   node dist/server.mjs reset-admin-key print a new admin key (the old one stops working)
//   node dist/server.mjs devices         list the devices added
//   node dist/server.mjs revoke <id>     revoke one device's key (a lost phone)
//
// On first start the admin key is printed once. Use it in the app's Sync
// settings to add each device; each device gets its own key.

import { Store } from "./store";
import { createSyncServer } from "./server";

const dataDir = process.env.DATA_DIR ?? "./data";
const port = Number(process.env.PORT ?? 8080);
const host = process.env.HOST ?? "0.0.0.0";
const maxFileBytes = Number(process.env.MAX_FILE_MB ?? 512) * 1024 * 1024;
/** How often to look for files changed directly in the vault folder (E5). */
const scanIntervalMs = Number(process.env.SCAN_SECONDS ?? 60) * 1000;

const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);

async function main() {
  const command = process.argv[2];
  if (command === "reset-admin-key" || command === "devices" || command === "revoke") {
    // Safe while the server runs (e.g. docker compose exec).
    const store = await Store.open({ dataDir, maxFileBytes, maintenance: true });
    if (command === "reset-admin-key") console.log(`New admin key: ${store.resetAdminKey()}`);
    else if (command === "revoke") console.log(store.revokeDevice(process.argv[3] ?? "") ? "Revoked." : "No device with that id (see: devices).");
    else for (const d of store.listDevices()) console.log(`${d.id}  ${d.name}  last seen ${d.lastSeen ? new Date(d.lastSeen).toISOString() : "never"}`);
    store.close();
    return;
  }
  if (command) {
    console.error(`Unknown command “${command}”. Commands: reset-admin-key, devices, revoke <id> (none: run the server).`);
    process.exit(2);
  }
  const store = await Store.open({ dataDir, maxFileBytes });
  const admin = store.ensureAdminKey();
  if (admin) {
    console.log("\n  AppReader sync server: first start.");
    console.log(`  Admin key (shown once; keep it safe): ${admin}`);
    console.log("  Enter it in AppReader → Sync to add a device.\n");
  }
  const server = createSyncServer(store, { log, scanIntervalMs });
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
