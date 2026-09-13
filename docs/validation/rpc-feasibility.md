# RPC feasibility probe

Status: **bounded probe complete (historical)**

This disposable probe preceded product implementation. It is not end-to-end reliability proof or the current Agent-only acceptance record; see [current validation](agent-only.md).

This report preserves outcomes and qualifications, not machine-specific command paths, process/session IDs, or raw RPC payloads. Original harnesses, receipts, ownership manifests, and sessions remain in the Git-ignored `.local/rpc-probe/` directory and are not distributed with this repository.

## Environment and model evidence

- Pi 0.85.1; Node v24.15.0.
- Every real RPC subject requested `openai-codex/gpt-5.6-luna`, thinking `high`, with no fallback model.
- Native `get_state` and assistant provider/model metadata were checked; argv alone was not treated as proof.

## Initial slices

1. **Native RPC baseline: PASS.** The same A process and persistent session completed two rounds, retaining prior context and advancing native entries.
2. **Minimum bidirectional bridge: PASS.** Native `prompt`, running-time `steer`, and `follow_up` returned accepted responses and settled. An authored probe tool carried correlated upstream messages and controller replies.
3. **Three-level creation and ordered disposal: qualified PASS.** A retained idle C and continued upstream communication. The harness explicitly terminated A and then C. This proves nested creation and scripted disposal, **not automatic parent-death cleanup**. Its children query was controller metadata, not an Agent-invoked `agent_list`.

The fake-worker fixture separately exercised normal exit, SIGKILL, and intermediate exit. Without a watchdog, the fake SIGKILL case left a child requiring manual cleanup. Fake-worker evidence is not native RPC proof. The initial ownership manifest was written after cleanup and cannot establish pre-injection ownership.

All recorded initial probe processes were independently confirmed absent at closeout. Sessions and raw receipts were retained, not treated as live resources.

## Lifecycle follow-up

Evidence directory: `.local/rpc-probe/lifecycle-followup/`.

Two early attempts failed before spawning any subjects because the invoked task-helper path omitted a required directory. Both exited 127. They were invocation errors, not an unavailable installation, and establish no lifecycle PASS. An earlier owner attempt also self-terminated before launching the experiment.

The repaired harness used readiness checks, exact assistant completion markers, native `agent_settled` and high-thinking observations, incremental ownership manifests, and pre-injection ownership checks. Failure cleanup was restricted to experiment-owned processes; the observer did not terminate descendants on success paths.

- **Root normal exit: UNPROVEN for the strict watchdog path.** A/C were absent when the timeout handler checked, and no observer termination was issued, but the expected watchdog event was missing.
- **Root SIGKILL: UNPROVEN for the strict watchdog path.** The same evidence limitation applies. EOF/pipe closure was a plausible competing path, not established by the receipts.
- **Intermediate A SIGKILL: qualified PASS.** C's authored watchdog recorded parent loss 14 ms after injection; C was observed absent 59 ms after injection. Root and a fake sibling remained alive before planned cleanup.

All six real subject turns had the requested model; native observations reported `high`. All pre-injection snapshots passed ownership checks, and all recorded processes were independently confirmed absent afterward. The harness's individual wait durations are not end-to-end injection latency; timestamp comparisons were used instead.

This tested an authored 41-line watchdog under a disposable Node controller, not a genuine root Pi integration. Strict overall follow-up status remained **UNPROVEN**; failed attempts were not relabeled PASS after the fact.

## Actual top-level Pi integration

Evidence directory: `.local/rpc-probe/pi-root-integration/`.

A genuine Pi RPC root loaded one host extension. The root model called `host_spawn_child`, launching exactly one real Pi RPC child A per case. Both sessions required exact markers, native completion/settlement, model/thinking evidence, and current ownership checks before injection.

- **Root normal shutdown: qualified PASS.** An RPC extension command invoked `ctx.shutdown()`. Root recorded `session_shutdown` with reason `quit` while the child was still alive, then exited with code 0. The child was observed absent 57 ms after injection.
- **Root SIGKILL: qualified PASS.** Only the owned root was signaled. The child was observed absent 76 ms after injection.

All six assistant messages used the required model; all eight native state receipts reported `high` and non-streaming state. Pre-injection manifests preceded injection. No host or observer fallback-cleanup artifact was produced, and all recorded processes were independently absent at closeout.

These timings are observation bounds, not precise kernel exit latency. Neither case recorded the child's watchdog parent-loss event, so EOF versus other automatic exit paths remained unattributed. The normal path was an RPC command invoking `ctx.shutdown()`, not interactive TUI exit.

## Conclusion and remaining limits

RPC is feasible as a session/execution substrate with an authored coordination and ownership layer. The actual-Pi-host experiment and intermediate-owner watchdog test close the bounded feasibility question, not the finished-plugin acceptance gate.

Not proven by these probes: every-depth cleanup, busy-tool shutdown, PID-reuse resistance, restart/recovery, durable delivery/no-loss, model comprehension, product-ready child queries, or OS sandboxing. Native RPC does not supply a parent-child registry or close-cascade command; those are extension responsibilities.

## Sources

- [Requirements](../requirements.md), [Pi interface research](../pi-research.md), [external comparison](../research/comparison.md).
- Pi 0.85.1 package documentation: `README.md`, `docs/rpc.md`, `docs/extensions.md`.
