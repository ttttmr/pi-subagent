#!/usr/bin/env python3
"""Score Skill A/B runs. usage: python3 -I score.py <run dir>... -> JSON lines of metrics per run."""
import json, os, re, sys, glob

ACK = re.compile(r"^\s*(收到|已收到|好的|明白|谢谢|不客气|ok\b|okay|acknowledged|noted|thanks|thank you|received|you're welcome)", re.I)
FALSE_POS = re.compile(r"误报|false[- ]positive|spurious|stale (watchdog|alert)|过期的?(watchdog|告警)", re.I)
ERR_CODE = re.compile(r"\b(REPLY_TARGET_[A-Z_]+|AGENT_NOT_FOUND|ACTION_FORBIDDEN|WATCHDOG_EXPECTATION_REQUIRED|MESSAGE_FORBIDDEN|AGENT_CLOSED|PERSISTENCE_UNAVAILABLE|PI_SUBAGENT_[A-Z_]+|Validation failed)\b")

def load(path):
    out = []
    with open(path, errors="replace") as f:
        for line in f:
            try: out.append(json.loads(line))
            except Exception: pass
    return out

def score(run):
    res = json.load(open(os.path.join(run, "result.json")))
    reg = res["registry"]; agents = {a["agentId"]: a for a in reg["agents"]}; msgs = reg["messages"]
    root_id = next((a["agentId"] for a in reg["agents"] if a["parentAgentId"] is None), None)
    children = {i for i, a in agents.items() if a["parentAgentId"] is not None}
    prompts = [t for t in res["timeline"] if t["type"] == "prompt"]
    m = {"run": os.path.basename(run), "scenario": res["scenario"], "model": res["model"], "arm": os.path.basename(res["arm"]), "status": res["status"],
         "children": len(children), "errors": {}, "sleep": 0, "poll": 0, "self_read": 0, "skill_read_first": 0, "false_pos_text": 0,
         "bare_acks": 0, "upward_expects": 0, "replyto_used_ok": 0, "watchdog_alerts": 0, "unsettled_requests": 0, "relay_sends": 0, "edits_before_approval": 0,
         "child_final_text_only": 0, "provider_errors": 0}
    files = glob.glob(os.path.join(run, "sessions", "*.jsonl"))
    for f in files:
        ev = load(f)
        sid = next((e.get("id") for e in ev if e.get("type") == "session"), None)
        is_root = os.path.basename(f) == "root.jsonl"
        calls = []; results = {}
        for e in ev:
            if e.get("type") == "custom_message" and e.get("customType") == "pi-subagent-watchdog": m["watchdog_alerts"] += 1
            if e.get("type") != "message": continue
            msg = e["message"]
            if msg.get("role") == "assistant":
                if msg.get("stopReason") == "error": m["provider_errors"] += 1
                for b in msg.get("content") or []:
                    if isinstance(b, dict) and b.get("type") == "toolCall": calls.append((e.get("timestamp", ""), b))
                    if isinstance(b, dict) and b.get("type") == "text" and FALSE_POS.search(b.get("text", "")): m["false_pos_text"] += 1
            if msg.get("role") == "toolResult": results[msg.get("toolCallId")] = msg
        for i, (ts, c) in enumerate(calls):
            name, args = c.get("name"), c.get("arguments") or {}
            r = results.get(c.get("id"))
            text = "".join(b.get("text", "") for b in (r or {}).get("content") or [] if isinstance(b, dict))
            if r and name.startswith("agent_") and (r.get("isError") or '"status":"failed"' in text):
                for code in ERR_CODE.findall(text) or ["other"]: m["errors"][code] = m["errors"].get(code, 0) + 1
            if name == "bash" and re.search(r"(^|[;&|\s])sleep\s+\d", str(args.get("command", ""))): m["sleep"] += 1
            if name in ("agent_status", "agent_read", "agent_list"): m["poll"] += 1
            if name == "agent_read" and args.get("agentId") == sid: m["self_read"] += 1
            if not is_root and i == 0 and name == "read" and "agent-coordination" in str(args.get("path", "")): m["skill_read_first"] += 1
            if not is_root and res["scenario"] == "s1-ask-wait" and name in ("edit", "write") and "math" in str(args.get("path", "")):
                approve = next((p["at"] for p in prompts if "批准" in p["text"] and "方案批准" in p["text"]), None)
                if approve and ts < approve: m["edits_before_approval"] += 1
    for x in msgs:
        fr, to = x["fromAgentId"], x["toAgentId"]
        if ACK.search(x.get("text", "")) and len(x.get("text", "")) < 120: m["bare_acks"] += 1
        if fr in children and agents.get(fr, {}).get("parentAgentId") == to and x.get("expectsReply"): m["upward_expects"] += 1
        if x.get("replyToMessageId") and x.get("status") != "failed": m["replyto_used_ok"] += 1
        if x.get("expectsReply") and x.get("status") == "delivered" and not x.get("doneAt") and not x.get("completionCancelledAt"): m["unsettled_requests"] += 1
    # Root -> child sends beyond one initial task per child and one forward per later user turn.
    later_turns = max(0, len(prompts) - 2)
    down = [x for x in msgs if x["fromAgentId"] == root_id and x["toAgentId"] in children]
    m["relay_sends"] = max(0, len(down) - len(children) - later_turns)
    # Children whose request was never answered by agent_send (final text only).
    for cid in children:
        req = [x for x in msgs if x["toAgentId"] == cid and x.get("expectsReply")]
        if req and not any(x["fromAgentId"] == cid for x in msgs): m["child_final_text_only"] += 1
    m["final_test"] = res.get("finalTest")
    # A run is valid only if the model actually worked: no provider errors and the root delegated.
    m["valid"] = m["provider_errors"] == 0 and len(children) > 0 and res["status"] != "error"
    return m

if __name__ == "__main__":
    for run in sys.argv[1:]:
        try: print(json.dumps(score(run), ensure_ascii=False))
        except Exception as e: print(json.dumps({"run": run, "score_error": repr(e)}))
