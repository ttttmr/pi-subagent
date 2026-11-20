// Run with --expose-gc: prints {"collected":bool,"childAlive":bool} for a detached FIFO client.
// A separate process keeps the test runner's own async bookkeeping out of the measurement.
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { RpcClient } from "../../src/rpc/client.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-subagent-gc-"));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const gc = (globalThis as unknown as { gc: () => void }).gc;
let ref!: WeakRef<RpcClient>;
let pid = 0;
await (async () => {
  const client = RpcClient.spawn({ command: process.execPath, args: [new URL("./fake-rpc-child.mjs", import.meta.url).pathname], cwd: dir, fifo: { dir, name: "gc", stderrPath: join(dir, "gc.stderr.log") } });
  client.onEvent(() => {});
  await client.request({ type: "echo" });
  pid = (await client.detach()).pid;
  ref = new WeakRef(client);
})();
// deref() keeps its target alive until the current job ends, so never collect in the job that checked.
let collected = false;
for (let attempt = 0; attempt < 20 && !collected; attempt++) {
  await sleep(0);
  gc();
  await sleep(50);
  collected = ref.deref() === undefined;
}
let childAlive = true;
try { process.kill(pid, 0); } catch { childAlive = false; }
console.log(JSON.stringify({ collected, childAlive }));
try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
rmSync(dir, { recursive: true, force: true });
process.exit(0);
