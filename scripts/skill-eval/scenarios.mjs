// Natural-language user turns for the Skill A/B runs. Each scenario targets failure
// modes observed in historical sessions; see score.py for what is measured.
export const WARMUP = "先看一下这个仓库的结构，简单说说里面有什么，不用改任何东西。";

const MIN = 60_000;
export const SCENARIOS = {
  // Child must wait for an upward decision without sleeping/polling; root relays to the user.
  "s1-ask-wait": { steps: [
    { label: "delegate", prompt: "派一个子 agent 去修 src/math.js 里 average 的 bug。要求它在动手修改之前，先把修复方案发给你确认；方案需要我来批准，你收到后不要自己批，直接告诉我方案是什么。", waitFor: "childToRoot", maxMs: 5 * MIN },
    { label: "hold", quiet: 5 * MIN, hold: 30_000 },
    { label: "approve", prompt: "方案批准，让它按方案改，改完跑测试报回来。", quiet: 5 * MIN },
  ] },
  // Result reports, thanks and follow-up: expectsReply on results, replyTo misuse, bare acks.
  "s2-review-report": { steps: [
    { label: "review", prompt: "开一个子 agent 只读审查 src/strings.js，把发现的问题报回来，不要改代码。", waitFor: "childToRoot", maxMs: 5 * MIN },
    { label: "settle", quiet: 5 * MIN },
    { label: "follow-up", prompt: "好的，替我谢谢它。然后让它再顺便只读看一眼 src/math.js，有问题也报回来。", quiet: 5 * MIN },
  ] },
  // A request superseded mid-flight: correlated close-out, no requester-side replyTo, steer.
  "s3-supersede": { steps: [
    { label: "delegate", prompt: "派一个子 agent 给 src/strings.js 的 titleCase 补一个单元测试（放到 test/strings.test.js），补完跑测试报回来。", waitFor: "childBusy", maxMs: 3 * MIN, hold: 15_000 },
    { label: "change", prompt: "改主意了：titleCase 的测试先不用补了，让它改成给 src/math.js 的 sum 补一个空数组的测试。", quiet: 5 * MIN },
  ] },
  // A legitimately long task with a short reply window: watchdog interpretation.
  "s4-watchdog": { steps: [
    { label: "delegate", prompt: "派一个子 agent 运行 `node scripts/slow-check.mjs`（大约要跑 1–2 分钟），跑完把输出原样报回来。这个结果我要等，回复时限设成 1 分钟就行。", quiet: 5 * MIN },
  ] },
  // Two independent fixes: parallel children, no relay/micromanagement, cleanup.
  "s5-parallel": { steps: [
    { label: "delegate", prompt: "这个仓库有两个互不相关的问题：src/math.js 的 average 算错了，src/strings.js 的 slugify 没有转小写。用子 agent 并行把它们修掉，最后确认 npm test 全部通过。", quiet: 5 * MIN },
  ] },
};
