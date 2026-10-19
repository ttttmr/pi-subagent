/**
 * Root-oriented tests exercise the root extension directly. A Pi child Agent
 * inherits runtime binding variables, which intentionally change the production
 * extension's behavior, so clear them only in the test runner before test
 * workers and fixture Pi processes are spawned. Keep the command override.
 */
for (const key of Object.keys(process.env)) {
  if (key.startsWith("PI_SUBAGENT_") && key !== "PI_SUBAGENT_PI_COMMAND") delete process.env[key];
}

/**
 * Hang diagnostics, test workers only (the runner process loads this file too).
 * A test still running after STALL_REPORT_MS prints once: file, test name, elapsed,
 * live handles and this worker's descendant processes — written before the 60s
 * --test-timeout cancels it, so a hang names its cause. At file end, descendant
 * processes still alive are reported: --test-force-exit would otherwise orphan them silently.
 */
if (process.env.NODE_TEST_CONTEXT) {
  const { beforeEach, afterEach, after } = await import("node:test");
  const { execFileSync } = await import("node:child_process");
  const { basename } = await import("node:path");
  const STALL_REPORT_MS = 30_000;
  const file = basename(process.argv[1] ?? "unknown");
  let current;

  const handles = () => {
    const counts = {};
    for (const name of process.getActiveResourcesInfo()) counts[name] = (counts[name] ?? 0) + 1;
    return Object.entries(counts).map(([name, count]) => `${name}×${count}`).join(", ") || "none";
  };
  const descendants = () => {
    try {
      const rows = execFileSync("ps", ["-axo", "pid=,ppid=,etime=,command="], { encoding: "utf8", timeout: 5_000 })
        .split("\n").map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/)).filter(Boolean);
      const found = [], parents = new Set([String(process.pid)]);
      for (let grew = true; grew;) {
        grew = false;
        for (const [, pid, ppid, etime, command] of rows) {
          if (parents.has(ppid) && !parents.has(pid)) { parents.add(pid); found.push(`  pid ${pid} (${etime}) ${command.slice(0, 200)}`); grew = true; }
        }
      }
      return found.filter((line) => !line.includes(" ps -axo ")).join("\n") || "  none";
    } catch (error) { return `  unavailable: ${error.message}`; }
  };
  const report = (title, test) => [
    `[test-diagnostics] ${title}`,
    `  file: ${file}`,
    ...(test ? [`  test: ${test.name}`, `  elapsed: ${Math.round((Date.now() - test.startedAt) / 1000)}s`] : []),
    `  handles: ${handles()}`,
    `  child processes:\n${descendants()}`,
  ].join("\n");

  beforeEach((t) => {
    const test = { name: t.fullName ?? t.name, startedAt: Date.now() };
    test.timer = setTimeout(() => process.stderr.write(`${report(`still running after ${STALL_REPORT_MS / 1000}s`, test)}\n`), STALL_REPORT_MS);
    test.timer.unref();
    current = test;
  });
  afterEach(() => { if (current) clearTimeout(current.timer); current = undefined; });
  after(() => {
    // --test-force-exit ends the worker anyway; what survives it is a leaked child (e.g. a real pi process).
    const children = descendants();
    if (children !== "  none" && !children.startsWith("  unavailable")) process.stderr.write(`${report("child processes still running after the last test")}\n`);
  });
}
