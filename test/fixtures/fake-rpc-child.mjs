// Minimal stand-in for `pi --mode rpc` used by FIFO transport tests.
// Commands arrive as JSONL on stdin; every command except `partial` gets a response line.
const write = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const respond = (command, data) => write({ type: "response", command: command.type, success: true, id: command.id, data });
let buffer = "";
const dialogs = new Map();

process.stdin.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  let newline;
  while ((newline = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (line) handle(JSON.parse(line));
  }
});
// Pi RPC exits on stdin EOF; a FIFO-backed child must never see it.
process.stdin.on("end", () => { process.stderr.write("stdin EOF\n"); process.exit(3); });

function handle(command) {
  switch (command.type) {
    case "echo": respond(command, { length: typeof command.text === "string" ? command.text.length : 0, pid: process.pid }); break;
    // Events produced later, possibly while no generation is reading stdout.
    // What NativeProcessRuntime checks when it attaches.
    case "get_state": respond(command, { sessionFile: process.env.FAKE_SESSION_FILE, sessionName: process.env.FAKE_SESSION_NAME }); break;
    case "ticks": {
      respond(command);
      let n = 0;
      const timer = setInterval(() => { write({ type: "tick", n: n++ }); if (n === command.count) clearInterval(timer); }, command.everyMs);
      break;
    }
    // Leave half a frame on stdout, finished by `rest`.
    case "partial": process.stdout.write(`{"type":"split","text":"${command.head}`); break;
    case "rest": process.stdout.write(`${command.tail}"}\n`); respond(command); break;
    case "dialog": dialogs.set(command.dialogId, command); write({ type: "extension_ui_request", id: command.dialogId, method: "select", title: "pick", options: ["a"] }); break;
    // Register a dialog without emitting its request (a test supplies the request bytes itself).
    case "dialog_registered": dialogs.set(command.dialogId, command); break;
    case "extension_ui_response": { const origin = dialogs.get(command.id); if (origin) respond(origin, { cancelled: command.cancelled === true }); break; }
    case "exit": write({ type: "last_words" }); process.stdout.write("", () => process.exit(command.code ?? 0)); break;
    // Answers after a delay, so the response can outlive the generation that sent the request.
    case "delayed": setTimeout(() => respond(command, { delayed: true }), command.ms); break;
    // Stop reading stdin for a while (a busy child), optionally emitting ticks meanwhile.
    case "stall_stdin": {
      respond(command);
      process.stdin.pause();
      let n = 0;
      const timer = command.ticks ? setInterval(() => { write({ type: "tick", n: n++ }); if (n === command.ticks) clearInterval(timer); }, command.everyMs ?? 10) : undefined;
      setTimeout(() => process.stdin.resume(), command.ms);
      break;
    }
    case "ignore_sigterm": process.on("SIGTERM", () => { write({ type: "sigterm_ignored" }); }); respond(command); break;
    default: write({ type: "response", command: command.type, success: false, id: command.id, error: "unknown command" });
  }
}
setInterval(() => {}, 1_000);
