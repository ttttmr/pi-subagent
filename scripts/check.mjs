import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

async function collect(dir) {
  const result = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) result.push(...await collect(path));
    else if (path.endsWith(".ts")) result.push(path);
  }
  return result;
}

const files = [...await collect("src"), ...await collect("test")].sort();
for (const file of files) {
  const result = spawnSync(process.execPath, ["--experimental-transform-types", "--check", file], { stdio: "inherit" });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
console.log(`checked ${files.length} TypeScript files`);
