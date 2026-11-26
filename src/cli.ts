#!/usr/bin/env node
import { parseArgs } from "node:util";
import { formatFindings, type LintFinding } from "./lint.js";
import { StoryboardError } from "./load.js";
import { VERSION } from "./version.js";
import { callTool, fromText, runCli, ToolError } from "service-kit";
import { uatReelService } from "./tools.js";

const HELP = `uat-reel ${VERSION}: storyboarded UAT videos with red-box highlights and captions

Usage
  uat-reel init <file.storyboard.yaml>     write a starter storyboard
  uat-reel lint <storyboard>               validate schema and authoring rules (exit 1 on errors)
  uat-reel rehearse <storyboard>           run without video; screenshot every box and expect
  uat-reel record <storyboard>             record video, captions and a review pack
  uat-reel review-pack <out-dir>           rebuild review/ from an existing recording
  uat-reel schema                          print the storyboard JSON Schema
  uat-reel tools [<tool>]                  the same as tools (any is a command by its name), for agents

Options
  --out <dir>        output folder (default out/<name> or out/<name>-rehearse)
  --base-url <url>   override the storyboard's baseUrl
  --headed           show the browser
  --timeout <ms>     per-action timeout (default 10000)
  --no-post          record only: skip ffmpeg (no mp4, no review pack)
  --from <scene>     record only: replay earlier scenes unrecorded, reuse their saved takes,
                     and record this scene and every later one
  --no-setup         skip the storyboard's setup commands
  --no-services      don't start the storyboard's services; film the app already running
  --dir <folder>     where setup runs and relative paths resolve (default the storyboard's folder)

Every rehearse and record writes reproduce.sh into its output folder: bash <out>/reproduce.sh reshoots it.
`;

const OPTIONS = {
  out: { type: "string" },
  "base-url": { type: "string" },
  headed: { type: "boolean", default: false },
  timeout: { type: "string" },
  "no-post": { type: "boolean", default: false },
  from: { type: "string" },
  "no-setup": { type: "boolean", default: false },
  "no-services": { type: "boolean", default: false },
  dir: { type: "string" },
  help: { type: "boolean", short: "h", default: false },
  version: { type: "boolean", short: "v", default: false },
} as const;

async function main(argv: string[]): Promise<number> {
  let read;
  try {
    read = parseArgs({ args: argv, allowPositionals: true, options: OPTIONS });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  const { values, positionals } = read;
  const [command, arg] = positionals;
  if (values.version) {
    console.log(VERSION);
    return 0;
  }
  if (values.help || !command) {
    console.log(HELP);
    return command || values.help ? 0 : 1;
  }
  const need = (what: string) => {
    if (!arg) throw new UsageError(`${command} needs ${what}`);
    return arg;
  };

  // Every command calls one of uat-reel's tools, here in this process, with the same arguments an
  // agent gives over MCP: the CLI only reads flags into them and prints the answer for a person.
  const call = (name: string, args: Record<string, unknown>) => callTool(service, name, args, { caller: `cli:${process.env.USER ?? "unknown"}`, via: "cli" });

  switch (command) {
    case "init": {
      const { wrote } = (await call("init_storyboard", { file: need("a file path") })) as { wrote: string };
      console.log(`wrote ${wrote}`);
      return 0;
    }
    case "lint": {
      const { ok, findings, unset } = (await call("lint_storyboard", { storyboard: need("a storyboard") })) as { ok: boolean; findings: LintFinding[]; unset?: string[] };
      if (unset?.length) console.log(`note: not set, linted as placeholders: ${unset.join(", ")}`);
      console.log(formatFindings(findings));
      return ok ? 0 : 1;
    }
    case "schema":
      console.log(JSON.stringify(await call("storyboard_schema", {}), null, 2));
      return 0;
    case "rehearse":
    case "record": {
      const storyboard = need("a storyboard");
      if (command === "rehearse" && values.from !== undefined) throw new UsageError("--from only applies to record");
      const args: Record<string, unknown> = {
        storyboard,
        out: values.out,
        baseUrl: values["base-url"],
        headed: values.headed,
        timeoutMs: values.timeout === undefined ? undefined : fromText("integer", values.timeout, "--timeout"),
        setup: !values["no-setup"],
        dir: values.dir,
        services: !values["no-services"],
        // --no-post and --from are record's alone; rehearse makes no video to post-process.
        ...(command === "record" ? { post: !values["no-post"], from: values.from } : {}),
      };
      const result = (await call(command, args)) as { ok: boolean; out: string; outputs: Record<string, string>; shots?: number; error?: { scene: string; step: number; message: string } };
      const { out } = result;
      const lines = [`${result.ok ? "ok" : "FAILED"}: ${out}`];
      if (command === "rehearse") lines.push(`  shots: ${result.shots} in ${out}/shots`);
      for (const [k, v] of Object.entries(result.outputs)) lines.push(`  ${k}: ${out}/${v}`);
      if (result.outputs.video) lines.push(`  review: ${out}/review/REVIEW.md`);
      if (result.error) lines.push(`  error: ${result.error.scene} step ${result.error.step + 1}: ${result.error.message}`);
      console.log(lines.join("\n"));
      return result.ok ? 0 : 1;
    }
    case "review-pack": {
      const { wrote } = (await call("review_pack", { dir: need("a recording folder") })) as { wrote: string };
      console.log(`wrote ${wrote}`);
      return 0;
    }
    default:
      throw new UsageError(`unknown command ${command}`);
  }
}

class UsageError extends Error {}

/**
 * Whether the words are one of the commands above, as a person types it (`uat-reel record
 * <storyboard> --headed`), rather than a tool called by its name with the tool's own flags
 * (`uat-reel record --storyboard <file>`, or `--json '{…}'` as the registry calls it). rehearse and
 * record are both: the command's flags read, the tool's do not.
 */
function readsAsCommand([command, ...rest]: string[]): boolean {
  if (command === undefined || !["init", "lint", "schema", "rehearse", "record", "review-pack"].includes(command)) return false;
  try {
    parseArgs({ args: rest, allowPositionals: true, options: OPTIONS });
    return true;
  } catch {
    return false;
  }
}

// The tools by their names (uat-reel tools lists them), the manifest and MCP over standard input
// and output go through service-kit; the commands above are run as they always were.
const argv = process.argv.slice(2);
const [first] = argv;
// Its log line is the server's; here it would only get in the way of what is printed.
const service = { ...uatReelService(), log: () => undefined };
if (first !== undefined && (["tools", "manifest", "mcp"].includes(first) || (service.tool(first) && !readsAsCommand(argv)))) await runCli(service, argv, { bin: "uat-reel" });
else main(argv).then(
  (code) => process.exit(code),
  (err) => {
    if (err instanceof StoryboardError || err instanceof UsageError || err instanceof ToolError) console.error(`uat-reel: ${err.message}`);
    else console.error(err);
    if (err instanceof UsageError) console.error(HELP);
    process.exit(2);
  },
);
