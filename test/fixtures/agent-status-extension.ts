import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StateCore } from "../../src/core/state.ts";
import { FakeNativeStatePort } from "../../src/native/fake-state.ts";
import { AgentStatusController } from "../../src/ui/agent-status.ts";

/** Exercise real RPC status frames with synthetic agents, never a model call. */
export default function agentStatusFixture(pi: ExtensionAPI): void {
  const state = new StateCore(new FakeNativeStatePort({ rootSessionId: "rpc-status-fixture" }));
  state.registerRoot({ agentId: "root", name: "Root", cwd: "/fixture", childSessionFile: "root.jsonl" });
  const controller = new AgentStatusController();
  pi.on("session_start", (_event, ctx) => controller.attach(ctx, state, "root", false));
  pi.on("session_shutdown", () => controller.dispose());
  pi.registerCommand("agent-status-fixture", {
    description: "Drive synthetic agent status without starting a model turn",
    handler: async (args) => {
      if (args === "create") {
        state.createAgent({ agentId: "worker", name: "Worker", parentAgentId: "root", cwd: "/fixture", childSessionFile: "worker.jsonl" });
        state.markStarted("worker", { observedAt: "now" });
      } else if (args === "active") state.markActivity("worker", "generating");
      else if (args === "idle") state.markActivity("worker", "idle");
      else if (args === "close") state.markClosed("worker");
      else throw new Error("AGENT_STATUS_FIXTURE_UNKNOWN_ACTION");
    },
  });
}
