// Parity: everything a person can do with the uat-reel CLI, an agent can do with its tools, with
// the same arguments. The test reads src/cli.ts as text and finds every command and every flag in
// it; each must be in MAP below, naming a tool and the argument it becomes, and that tool and
// argument must exist. A new command or flag with no tool counterpart fails here until a tool
// takes it, or it is added to ALLOWLIST, which is for pure plumbing only, with the reason.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callTool } from "service-kit";
import { describe, expect, it } from "vitest";
import { formatFindings, type LintFinding } from "../src/lint.js";
import { uatReelService } from "../src/tools.js";

// Comments are left out: a flag only named in a comment is not one the CLI takes.
const cliSource = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const service = uatReelService();

/** Each CLI command: the tool it calls, the argument its positional word becomes, and its flags → arguments. */
const FILMING = { "--out": "out", "--base-url": "baseUrl", "--headed": "headed", "--timeout": "timeoutMs", "--no-setup": "setup", "--no-services": "services", "--dir": "dir" };
const MAP: Record<string, { tool: string; positional?: string; flags?: Record<string, string> }> = {
  init: { tool: "init_storyboard", positional: "file" },
  lint: { tool: "lint_storyboard", positional: "storyboard" },
  schema: { tool: "storyboard_schema" },
  rehearse: { tool: "rehearse", positional: "storyboard", flags: FILMING },
  record: { tool: "record", positional: "storyboard", flags: { ...FILMING, "--no-post": "post", "--from": "from" } },
  "review-pack": { tool: "review_pack", positional: "dir" },
};

/** Pure plumbing: commands and flags about the CLI itself, with no work of uat-reel's behind them. */
const ALLOWLIST: Record<string, string> = {
  // service-kit's own commands: they list the tools, print the manifest, or serve MCP. They are how the tools are reached.
  tools: "lists the tools themselves (MCP tools/list)",
  manifest: "prints the service's manifest, which MCP and the registry read",
  mcp: "serves the tools over MCP on standard input and output",
  // Help and version are about the CLI; MCP gives the tools' descriptions and the server's version itself.
  "--help": "prints the CLI's usage",
  "-h": "short for --help",
  "--version": "prints the version, which the manifest and MCP's serverInfo already give",
  "-v": "short for --version",
};

/** Every command the CLI has: each `case "<name>":` in main, and the service-kit commands it hands over. */
function cliCommands(): string[] {
  const cases = [...cliSource.matchAll(/case "([a-z-]+)":/g)].map((m) => m[1]);
  const handed = /\[((?:"[a-z-]+",?\s*)+)\]\.includes\(first\)/.exec(cliSource);
  expect(handed, "the list of commands handed to service-kit's runCli").not.toBeNull();
  return [...new Set([...cases, ...[...handed![1].matchAll(/"([a-z-]+)"/g)].map((m) => m[1])])];
}

/** Every flag: each `--flag` written anywhere in cli.ts, each parseArgs option, and each short option. */
function cliFlags(): string[] {
  const literals = [...cliSource.matchAll(/(?<![\w-])--([a-z][a-z-]*)/g)].map((m) => `--${m[1]}`);
  const options = /const OPTIONS = \{([\s\S]*?)\n\} as const;/.exec(cliSource);
  expect(options, "OPTIONS, parseArgs's options, in cli.ts").not.toBeNull();
  const declared = [...options![1].matchAll(/^\s*"?([a-z][a-z-]*)"?:\s*\{/gm)].map((m) => `--${m[1]}`);
  const shorts = [...options![1].matchAll(/short:\s*"([a-z])"/g)].map((m) => `-${m[1]}`);
  return [...new Set([...literals, ...declared, ...shorts])];
}

describe("CLI and tools parity", () => {
  it("has no page: a page's routes would need their own inventory here", () => {
    expect(service.web).toBeUndefined();
    expect(service.routes).toBeUndefined();
  });

  it("finds the commands and flags it checks", () => {
    expect(cliCommands()).toEqual(expect.arrayContaining(["init", "lint", "record", "review-pack", "tools"]));
    expect(cliFlags()).toEqual(expect.arrayContaining(["--out", "--base-url", "--no-post", "--from", "-h"]));
  });

  it("maps every CLI command to a tool, or allowlists it as plumbing", () => {
    const missing = cliCommands().filter((command) => !(command in MAP) && !(command in ALLOWLIST));
    expect(missing, `commands with no tool: add a tool and map them in MAP`).toEqual([]);
  });

  it("maps every CLI flag to an argument of a tool, or allowlists it as plumbing", () => {
    const mapped = new Set(Object.values(MAP).flatMap((one) => Object.keys(one.flags ?? {})));
    const missing = cliFlags().filter((flag) => !mapped.has(flag) && !(flag in ALLOWLIST));
    expect(missing, `flags with no tool argument: add the argument and map them in MAP`).toEqual([]);
  });

  it("names only tools and arguments that exist", () => {
    for (const [command, { tool: name, positional, flags }] of Object.entries(MAP)) {
      const one = service.tool(name);
      expect(one, `${command} → ${name}: no such tool`).toBeDefined();
      for (const arg of [positional, ...Object.values(flags ?? {})].filter((a): a is string => a !== undefined))
        expect(Object.keys(one!.input), `${command} → ${name}.${arg}: no such argument`).toContain(arg);
    }
  });

  it("allowlists nothing that a tool already covers", () => {
    for (const entry of Object.keys(ALLOWLIST)) expect(entry in MAP, `${entry} is both mapped and allowlisted`).toBe(false);
  });
});

// These run the built CLI (dist/cli.js), so they need `npm run build` first; `npm test` does it
// (pretest). Run alone with vitest, a missing or stale build fails here, saying so, rather than
// as a puzzling mismatch below.
const cliPath = new URL("../dist/cli.js", import.meta.url).pathname;
function buildProblem(): string | undefined {
  if (!existsSync(cliPath)) return "dist/cli.js is missing: run `npm run build` first (npm test does)";
  const built = statSync(cliPath).mtimeMs;
  const src = new URL("../src/", import.meta.url).pathname;
  const newer = readdirSync(src).filter((name) => name.endsWith(".ts") && statSync(join(src, name)).mtimeMs > built);
  return newer.length ? `dist/ is older than src/${newer[0]}: run \`npm run build\` first (npm test does)` : undefined;
}

// Each CLI start is a fresh Node process; on a loaded machine a few of them can take seconds, so
// these tests get more time than vitest's 5s default, and each check says what the CLI printed.
describe("the CLI's commands go through the tools", { timeout: 60_000 }, () => {
  const cli = (args: string[]) => {
    const problem = buildProblem();
    if (problem) throw new Error(problem);
    const result = spawnSync(process.execPath, [cliPath, ...args], { encoding: "utf8", timeout: 30_000 });
    if (result.error) throw result.error;
    return { ...result, said: `uat-reel ${args.join(" ")} exited ${result.status ?? result.signal}\nstdout: ${result.stdout}\nstderr: ${result.stderr}` };
  };

  it("init and lint: the same file and findings as init_storyboard and lint_storyboard", async () => {
    const dir = await mkdtemp(join(tmpdir(), "uat-reel-parity-"));
    try {
      const file = join(dir, "a.storyboard.yaml");
      const first = cli(["init", file]);
      expect(first.stdout.trim(), first.said).toBe(`wrote ${file}`);
      const again = cli(["init", file]);
      expect(again.stderr, again.said).toContain("already exists");
      const lint = (await callTool(service, "lint_storyboard", { storyboard: file })) as { ok: boolean; findings: LintFinding[] };
      const run = cli(["lint", file]);
      expect(run.status, run.said).toBe(lint.ok ? 0 : 1);
      expect(run.stdout, run.said).toContain(formatFindings(lint.findings));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses what the tools refuse", () => {
    const timeout = cli(["rehearse", "x.storyboard.yaml", "--timeout", "1.5"]);
    expect(timeout.status, timeout.said).toBe(2);
    expect(timeout.stderr, timeout.said).toContain("timeoutMs must be a whole number");
    const from = cli(["rehearse", "x.storyboard.yaml", "--from", "a"]);
    expect(from.stderr, from.said).toContain("--from only applies to record");
    const missing = cli(["rehearse", "no-such.storyboard.yaml"]);
    expect(missing.stderr, missing.said).toContain("uat-reel: no such file:");
    expect(missing.stderr, missing.said).not.toContain("    at ");
  });
});
