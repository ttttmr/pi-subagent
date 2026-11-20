import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Test-only: loaded into child Agents by the pi wrapper. Records every session_start of this process
 * and, when RELOAD_TEST_LLM_URL is set, registers a local slow model so a child can be mid-turn.
 */
export default function reloadChildMarker(pi: ExtensionAPI): void {
  pi.on("session_start", (event) => {
    const file = process.env.RELOAD_TEST_MARKER_FILE;
    if (file) appendFileSync(file, `${process.pid} ${event.reason} ${Date.now()}\n`);
  });
  const baseUrl = process.env.RELOAD_TEST_LLM_URL;
  if (baseUrl) pi.registerProvider("reloadtest", {
    name: "Reload test", baseUrl, apiKey: "test-key", api: "openai-completions",
    models: [{ type: "chat", id: "slow", name: "Slow", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32_000, maxTokens: 1_000 }],
  });
}
