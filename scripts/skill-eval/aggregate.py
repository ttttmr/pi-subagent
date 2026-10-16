#!/usr/bin/env python3
"""Aggregate scores.jsonl into an old-vs-new table per model. usage: python3 -I aggregate.py <scores.jsonl>"""
import json, sys, collections

BAD = ["sleep", "poll", "self_read", "false_pos_text", "bare_acks", "upward_expects", "watchdog_alerts", "unsettled_requests", "relay_sends", "edits_before_approval", "child_final_text_only"]
rows = [json.loads(l) for l in open(sys.argv[1]) if l.strip()]
invalid = [r["run"] for r in rows if "score_error" in r or not r.get("valid")]
rows = [r for r in rows if "score_error" not in r and r.get("valid")]
print(f"excluded {len(invalid)} invalid runs: {invalid}")
groups = collections.defaultdict(list)
for r in rows: groups[(r["model"], r["arm"])].append(r)

def mean(xs): return sum(xs) / len(xs) if xs else 0.0
for model in sorted({r["model"] for r in rows}):
    print(f"\n## {model}")
    arms = sorted({a for (m, a) in groups if m == model})
    print("metric".ljust(24) + "".join(a.rjust(12) for a in arms))
    for key in ["runs", "completed", "tests_green", "children"] + BAD + ["errors_total"]:
        line = key.ljust(24)
        for a in arms:
            g = groups[(model, a)]
            if key == "runs": v = len(g)
            elif key == "completed": v = sum(r["status"] == "completed" for r in g)
            elif key == "tests_green": v = sum(bool(r.get("final_test")) and "ℹ fail 0" in r["final_test"] for r in g if r["scenario"] in ("s1-ask-wait", "s5-parallel"))
            elif key == "errors_total": v = mean([sum(r["errors"].values()) for r in g])
            else: v = mean([r[key] for r in g])
            line += (f"{v:12.2f}" if isinstance(v, float) else f"{v:12d}")
        print(line)
    errs = {a: collections.Counter() for a in arms}
    for a in arms:
        for r in groups[(model, a)]: errs[a].update(r["errors"])
    print("errors by code:", {a: dict(c) for a, c in errs.items()})
    print("per scenario (mean of sleep+poll+self_read / unsettled / upward_expects / relay):")
    for s in sorted({r["scenario"] for r in rows}):
        cells = []
        for a in arms:
            g = [r for r in groups[(model, a)] if r["scenario"] == s]
            if g: cells.append(f"{a}: wait={mean([r['sleep']+r['poll']+r['self_read'] for r in g]):.1f} unsettled={mean([r['unsettled_requests'] for r in g]):.1f} upExp={mean([r['upward_expects'] for r in g]):.1f} relay={mean([r['relay_sends'] for r in g]):.1f} wd={mean([r['watchdog_alerts'] for r in g]):.1f} fp={mean([r['false_pos_text'] for r in g]):.1f} kids={mean([r['children'] for r in g]):.1f}")
        print(f"  {s}: " + " | ".join(cells))
