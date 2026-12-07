import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// Vite otherwise treats a closed launcher stdin as a request to shut down.
// Agent/terminal sessions can close their pipe while ff must remain available.
// Preserve normal CLI arguments and SIGTERM handling; do not swallow crashes.
process.env.CI = "true";
const require = createRequire(import.meta.url);
const cli = resolve(dirname(require.resolve("vite/package.json")), "bin/vite.js");
await import(pathToFileURL(cli).href);
