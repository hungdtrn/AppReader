// Starts the AppReader sync server.
//
//   node dist/server.mjs                     serve (DATA_DIR, PORT, HOST, MAX_FILE_MB, SCAN_SECONDS)
//   node dist/server.mjs invite [--admin]    print an invite code (valid 7 days)
//   node dist/server.mjs users               list accounts
//   node dist/server.mjs reset-password <username>   print a one-time reset code
//   node dist/server.mjs disable|enable <username>   turn an account off (signs it out) or on
//   node dist/server.mjs setup-code          a new setup code, while nobody administers the server
//
// Accounts are invite-only. On first start a setup code is printed: enter it
// in AppReader → Sync → Create account to make the first (admin) account.
// Admins then make invite codes for others, in the app or with "invite".

import { Accounts } from "./accounts";
import { createSyncServer } from "./server";

const dataDir = process.env.DATA_DIR ?? "./data";
const port = Number(process.env.PORT ?? 8080);
const host = process.env.HOST ?? "0.0.0.0";
const maxFileBytes = Number(process.env.MAX_FILE_MB ?? 512) * 1024 * 1024;
/** How often to look for files changed directly in the vault folder (E5). */
const scanIntervalMs = Number(process.env.SCAN_SECONDS ?? 60) * 1000;

const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);

const COMMANDS = ["invite", "users", "reset-password", "disable", "enable", "setup-code"];

async function main() {
  const command = process.argv[2];
  if (command && COMMANDS.includes(command)) {
    // Safe while the server runs (e.g. docker compose exec).
    const accounts = await Accounts.open({ dataDir, maxFileBytes, maintenance: true });
    try {
      const arg = process.argv[3] ?? "";
      if (command === "invite") {
        const inv = accounts.createInvite(null, { admin: process.argv.includes("--admin") });
        console.log(`Invite code${inv.admin ? " (makes an admin)" : ""}: ${inv.code}\nValid until ${new Date(inv.expires!).toISOString()}.`);
      } else if (command === "users") {
        for (const u of accounts.listUsers())
          console.log(`${u.username}${u.admin ? " (admin)" : ""}${u.disabled ? " (off)" : ""}${u.claimed ? "" : " (not claimed yet)"}  ${u.devices} device(s)  last seen ${u.lastSeen ? new Date(u.lastSeen).toISOString() : "never"}`);
      } else if (command === "setup-code") {
        const code = accounts.setupCode();
        console.log(code ? `Setup code: ${code}` : "The server already has an admin: make invites with \"invite\".");
      } else {
        const user = accounts.findUser(arg);
        if (!user) {
          console.error(`No account named “${arg}” (see: users).`);
          process.exitCode = 1;
        } else if (command === "reset-password") {
          const r = accounts.createResetCode(user.id)!;
          console.log(`Reset code for ${user.username}: ${r.code}\nValid 24 hours. In AppReader → Sync → Forgot password, enter it with a new password.`);
        } else {
          accounts.setDisabled(user.id, command === "disable");
          console.log(command === "disable" ? `${user.username} is off and signed out everywhere.` : `${user.username} is on again.`);
        }
      }
    } finally {
      await accounts.close();
    }
    return;
  }
  if (command) {
    console.error(`Unknown command “${command}”. Commands: ${COMMANDS.join(", ")} (none: run the server).`);
    process.exit(2);
  }
  const accounts = await Accounts.open({ dataDir, maxFileBytes });
  if (accounts.needsSetup()) {
    if (accounts.hasSetupCode() && accounts.listUsers().some((u) => !u.claimed)) {
      console.log("\n  AppReader sync server: now with accounts.");
      console.log("  Your vault and devices were kept. To claim them, in AppReader → Sync → Create account,");
      console.log("  enter your old admin key as the invite code, and choose a username and password.\n");
    } else {
      const code = accounts.setupCode();
      console.log("\n  AppReader sync server: no admin yet.");
      console.log(`  Setup code: ${code}`);
      console.log("  In AppReader → Sync → Create account, enter it as the invite code to make the first (admin) account.\n");
    }
  }
  const server = createSyncServer(accounts, { log, scanIntervalMs });
  server.listen(port, host, () => log(`listening on http://${host}:${port}, data in ${dataDir}, ${accounts.listUsers().length} account(s)`));
  const stop = () => {
    log("stopping");
    server.close(() => {
      void accounts.close().then(() => process.exit(0));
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
