import { createRequire } from "node:module";

// The package's version, on its own so the CLI and the tools need not load the runner (and with
// it Playwright, about a second) just to say it.
export const VERSION: string = createRequire(import.meta.url)("../package.json").version;
