import { access, writeFile } from "node:fs/promises";
import { defineService, s, tool, ToolError, type Service } from "service-kit";
import { z } from "zod";
import { lint } from "./lint.js";
import { loadStoryboard, StoryboardError } from "./load.js";
import { buildReviewPack } from "./reviewpack.js";
import { VERSION } from "./version.js";
import { StoryboardSchema } from "./schema.js";
import { STARTER } from "./starter.js";

/**
 * What uat-reel does, as tools: storyboards written, checked, rehearsed and recorded, and review
 * packs rebuilt. The CLI's commands do the same. Rehearsing and recording run a browser and take
 * a while; their progress goes to standard error.
 */

/** A storyboard's own mistakes, and a file that is not there, are the caller's. */
function guarded<A, R>(work: (args: A) => Promise<R>): (args: A) => Promise<R> {
  return async (args) => {
    try {
      return await work(args);
    } catch (error) {
      if (error instanceof StoryboardError) throw new ToolError(error.message);
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") throw new ToolError(`no such file: ${(error as NodeJS.ErrnoException).path ?? (error as Error).message}`);
      throw error;
    }
  };
}

const storyboard = s.string("The storyboard's file (a .storyboard.yaml)");
const filming = {
  storyboard,
  out: s.string("The output folder; out/<name> (or out/<name>-rehearse) when left out").optional(),
  baseUrl: s.string("The address to film, instead of the storyboard's baseUrl").optional(),
  headed: s.boolean("Show the browser").optional(),
  timeoutMs: s.integer("Each action's time limit, in milliseconds (10000 unless said)", { min: 1 }).optional(),
  setup: s.boolean("Run the storyboard's setup commands (true unless said)").optional(),
  services: s.boolean("Start the storyboard's services (true unless said); false films the app already running").optional(),
  dir: s.string("Where setup runs and relative paths resolve; the storyboard's folder unless said").optional(),
};

async function film(mode: "rehearse" | "record", args: { storyboard: string; out?: string; baseUrl?: string; headed?: boolean; timeoutMs?: number; setup?: boolean; services?: boolean; dir?: string; post?: boolean; from?: string }) {
  // The runner loads Playwright: only when something is filmed, so every other tool, and the CLI, start quickly.
  const { defaultOut, run } = await import("./runner.js");
  const { manifest, out } = await run({
    storyboard: args.storyboard,
    mode,
    out: args.out ?? defaultOut(args.storyboard, mode),
    baseUrl: args.baseUrl,
    headed: args.headed ?? false,
    timeoutMs: args.timeoutMs,
    post: args.post ?? true,
    from: args.from,
    setup: args.setup ?? true,
    dir: args.dir,
    services: args.services ?? true,
    log: (line) => console.error(`uat-reel: ${line}`),
  });
  return { ok: manifest.ok, out, outputs: manifest.outputs, ...(mode === "rehearse" ? { shots: manifest.shots.length } : {}), ...(manifest.error ? { error: manifest.error } : {}) };
}

export function uatReelService(): Service {
  return defineService({
    name: "uat-reel",
    description: "Storyboarded UAT videos of a web app, with red-box highlights and captions, and a review pack for each.",
    version: VERSION,
    tools: [
      tool({
        name: "init_storyboard",
        description: "Writes a starter storyboard to a new file.",
        input: { file: s.string("The file to write, ending .storyboard.yaml") },
        writes: true,
        run: guarded(async ({ file }) => {
          if (await access(file).then(() => true, () => false)) throw new ToolError(`${file} already exists`);
          await writeFile(file, STARTER);
          return { wrote: file };
        }),
      }),
      tool({
        name: "lint_storyboard",
        description: "Checks a storyboard against the schema and the authoring rules. Variables not set are checked as placeholders.",
        input: { storyboard },
        run: guarded(async ({ storyboard: file }) => {
          let unset: string[] = [];
          const findings = lint(await loadStoryboard(file, { onMissingEnv: (names) => (unset = names) }));
          return { ok: !findings.some((one) => one.level === "error"), findings, ...(unset.length ? { unset } : {}) };
        }),
      }),
      tool({ name: "storyboard_schema", description: "The storyboard's JSON Schema.", run: async () => z.toJSONSchema(StoryboardSchema, { io: "input" }) }),
      tool({
        name: "rehearse",
        description: "Runs a storyboard without video: a screenshot of every box and expect. Writes reproduce.sh into its folder.",
        input: filming,
        writes: true,
        run: guarded((args) => film("rehearse", args)),
      }),
      tool({
        name: "record",
        description: "Records a storyboard: video, captions and a review pack. Takes a while. Writes reproduce.sh into its folder.",
        input: { ...filming, post: s.boolean("Make the mp4 and review pack with ffmpeg (true unless said)").optional(), from: s.string("Replay earlier scenes unrecorded and record from this one on").optional() },
        writes: true,
        run: guarded((args) => film("record", args)),
      }),
      tool({ name: "review_pack", description: "Rebuilds a recording's review pack (review/REVIEW.md).", input: { dir: s.string("The recording's folder") }, writes: true, run: guarded(async ({ dir }) => ({ wrote: `${await buildReviewPack(dir)}/REVIEW.md` })) }),
    ],
  });
}
