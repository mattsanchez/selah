import { spawn } from "node:child_process";

import { appEnvironment } from "./app-login";
import { loadEnv } from "./load-env";

// Runs a command of the served app (`next dev`, `next start`) with the app's
// own database login and without the migrating role's:
//
//   tsx scripts/serve.ts next dev
loadEnv();
const [command, ...args] = process.argv.slice(2);
if (!command) throw new Error("Usage: tsx scripts/serve.ts <command> [arguments]");

const server = spawn(command, args, { stdio: "inherit", env: appEnvironment() });
for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => server.kill(signal));
server.on("error", (error) => {
  console.error(error.message);
  process.exit(1);
});
server.on("exit", (code) => process.exit(code ?? 0));
