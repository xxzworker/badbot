// Loads the repo-root .env for `pnpm start` and `pnpm admin` when there is one. Node's own
// --env-file-if-exists prints "not found" on every run without it, which reads like a setup
// error to someone who keeps their keys in the settings page instead.
import { existsSync } from "node:fs";

const path = new URL("../../.env", import.meta.url);
if (existsSync(path)) process.loadEnvFile(path);
