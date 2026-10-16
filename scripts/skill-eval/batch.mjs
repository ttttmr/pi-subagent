// Parallel Skill A/B batch: models × scenarios × reps × arms. Runs are independent
// (own workspace, sessions and sockets), ordered so concurrent runs mix models and arms.
// usage: node scripts/skill-eval/batch.mjs <outRoot> <agentDir> <reps> <model,...> <armDir,...> [scenario,...]
// SKILL_EVAL_CONCURRENCY (default 6) bounds concurrent runs. Runs with result.json are skipped, so a rerun resumes.
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { execFileSync, spawn } from "node:child_process";
import { basename, join, resolve } from "node:path";
import { SCENARIOS } from "./scenarios.mjs";

const [outRoot, agentDir, reps, models, arms, scenarios] = process.argv.slice(2);
const concurrency = Number(process.env.SKILL_EVAL_CONCURRENCY ?? 6);
const runScript = new URL("./run.mjs", import.meta.url).pathname;
const scoreScript = new URL("./score.py", import.meta.url).pathname;
const list = (value) => value.split(",").filter(Boolean);
const scenarioNames = scenarios ? list(scenarios) : Object.keys(SCENARIOS);
const runs = [];
for (let rep = 1; rep <= Number(reps); rep++) for (const scenario of scenarioNames) for (const arm of list(arms)) for (const model of list(models)) {
  runs.push({ model, scenario, rep, arm: resolve(arm), dir: join(resolve(outRoot), `${model.replaceAll("/", "_")}__${scenario}__${basename(arm)}__r${rep}`) });
}
await mkdir(outRoot, { recursive: true });
const pending = runs.filter((run) => !existsSync(join(run.dir, "result.json")));
let started = 0, finished = 0;
function execute(run) {
  return new Promise((done) => {
    const child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", runScript, run.arm, run.model, run.scenario, run.dir], {
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDir }, stdio: ["ignore", "pipe", "pipe"],
    });
    let tail = "";
    child.stdout.on("data", (chunk) => { tail = (tail + chunk).slice(-400); });
    child.stderr.on("data", (chunk) => { tail = (tail + chunk).slice(-400); });
    const timer = setTimeout(() => child.kill("SIGTERM"), 8 * 60_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      finished++;
      console.log(`[${finished}/${pending.length} done] ${new Date().toISOString()} ${basename(run.dir)} exit=${code}${code === 0 ? "" : ` ${tail.trim().split("\n").pop()}`}`);
      done();
    });
  });
}
async function worker() {
  while (started < pending.length) {
    const run = pending[started++];
    await rm(run.dir, { recursive: true, force: true });
    // Stagger process start-up: concurrent Pi start-ups contend on the shared settings lock.
    if (started <= concurrency) await new Promise((done) => setTimeout(done, (started - 1) * 5_000));
    await execute(run);
  }
}
console.log(`${pending.length} pending of ${runs.length}, concurrency ${concurrency}`);
await Promise.all(Array.from({ length: Math.min(concurrency, pending.length) }, worker));
const dirs = runs.map((run) => run.dir).filter((dir) => existsSync(join(dir, "result.json")));
const scored = execFileSync("python3", ["-I", scoreScript, ...dirs], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const summary = join(resolve(outRoot), "scores.jsonl");
await writeFile(summary, scored);
console.log(`done: ${dirs.length}/${runs.length} runs scored -> ${summary}`);
