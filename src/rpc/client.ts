import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants as fsConstants, mkdirSync, openSync, rmSync } from "node:fs";
import { Socket } from "node:net";
import { dirname, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { getProcessIdentity, isProcessGone } from "../lifecycle/process-identity.ts";
import { ensurePrivateDirectory, removeOwnFifo } from "../lifecycle/private-dir.ts";
import { MAX_RPC_LINE_BYTES, StrictJsonlDecoder, encodeJsonl } from "./line-codec.ts";

export interface RpcCommand {
  type: string;
  id?: string;
  [key: string]: unknown;
}

export interface RpcResponse {
  type: "response";
  command: string;
  success: boolean;
  id?: string;
  data?: unknown;
  error?: string;
}

export interface RpcEvent {
  type: string;
  [key: string]: unknown;
}

/**
 * FIFO-backed stdio. The child holds both ends of both FIFOs, so its stdin never reaches EOF
 * and its stdout never breaks while no reader is attached; a later code generation in the same
 * OS process reattaches by path from a plain-data handoff record.
 */
export interface RpcFifoOptions {
  /** Private (0700) directory for the FIFOs, normally the bridge socket directory. */
  dir: string;
  /** Unique per spawn; the FIFOs are `<name>.rpc-in` and `<name>.rpc-out`. */
  name: string;
  /** Child stderr goes to this file (truncated at spawn) instead of a pipe owned by this generation. */
  stderrPath: string;
}

export interface RpcSpawnOptions {
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** Omit for anonymous pipes: stdin EOF stops the child and stderr arrives as `rpc_stderr` events. */
  fifo?: RpcFifoOptions;
}

/** Plain data that lets another code generation in the same OS process reattach to a FIFO child. */
export interface RpcHandoffRecord {
  pid: number;
  /** Process start identity, so a reused PID is never attached or signalled. */
  processIdentity: string;
  fifoIn: string;
  fifoOut: string;
  /** Base64 stdout bytes after the last complete line the previous generation read. */
  stdoutRemainder: string;
}

export interface RpcAttachOptions {
  timeoutMs?: number;
  /** Liveness poll for a child this generation did not spawn; defaults to 200 ms. */
  exitPollMs?: number;
}

export type RpcExitResult = { code: number | null; signal: NodeJS.Signals | null };

interface Pending {
  command: string;
  resolve: (response: RpcResponse) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);
const RPC_PARSE_LINE_HEAD_LIMIT = 200;
/** After a FIFO child exits, stdout gets no reliable EOF on macOS; stop reading once it stays quiet this long. */
const FIFO_EXIT_QUIET_MS = 50;
const FIFO_EXIT_DRAIN_CAP_MS = 1_000;
/** A FIFO close first waits for the bridge close_request to take effect, then sends SIGTERM. */
const FIFO_CLOSE_GRACE_MAX_MS = 2_000;
/** Attached liveness uses a cheap signal-0 probe and re-checks the start identity every N polls. */
const ATTACHED_IDENTITY_EVERY_POLLS = 25;

function sleep(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)); }

/**
 * A detached ChildProcess stays referenced by libuv until the process exits, so the listener left on it
 * must not belong to this generation at all: a built-in no-op captures neither the client nor this module.
 */
const ignoreDetachedChildError = Function.prototype as () => void;

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

export class RpcClient {
  private readonly pending = new Map<string, Pending>();
  private readonly listeners = new Set<(event: RpcEvent) => void>();
  private readonly decoder: StrictJsonlDecoder<RpcResponse | RpcEvent>;
  private readonly exitWaiters = new Set<() => void>();
  private nextRequest = 0;
  /**
   * Request ids carry this per-client namespace: a response to a request the previous generation sent
   * may still be in the FIFO, and must never resolve a request of this generation.
   */
  private readonly requestNamespace = randomUUID().slice(0, 8);
  /** Attached clients hold events until the first listener, so replayed stdout is not emitted unobserved. */
  private heldEvents?: RpcEvent[];
  /** Set while detach waits for queued writes; new requests are refused meanwhile. */
  private detaching = false;
  private exitResult?: RpcExitResult;
  private exitPublished = false;
  /** Present only in the generation that spawned the process. */
  private child?: ChildProcess;
  private stdin?: Writable;
  private stdout?: Readable;
  private fifo?: { in: string; out: string; pid?: number; identity?: string };
  /** FIFO mode: stdout bytes after the last newline, handed to the next generation on detach. */
  private stdoutTail: Buffer = Buffer.alloc(0);
  private detached = false;
  private exitPoll?: ReturnType<typeof setInterval>;

  private constructor(private readonly timeoutMs: number) {
    this.decoder = new StrictJsonlDecoder(
      (value) => this.receive(value),
      (line, error) => this.emit({ type: "rpc_parse_error", lineHead: line.slice(0, RPC_PARSE_LINE_HEAD_LIMIT), lineObservedBytes: Buffer.byteLength(line, "utf8"), error: error.message }),
      { maxLineBytes: MAX_RPC_LINE_BYTES },
    );
  }

  static spawn(options: RpcSpawnOptions): RpcClient {
    const client = new RpcClient(options.timeoutMs ?? 30_000);
    if (options.fifo) client.spawnFifo(options, options.fifo);
    else client.spawnPipes(options);
    return client;
  }

  /**
   * Reattach to a FIFO child from a handoff record. Throws when the process is gone or its
   * start identity no longer matches, so a dead or reused PID is never adopted.
   */
  static attach(record: RpcHandoffRecord, options: RpcAttachOptions = {}): RpcClient {
    const identity = getProcessIdentity(record.pid);
    if (identity === undefined && !isProcessGone(record.pid, record.processIdentity)) throw new Error(`RPC_ATTACH_IDENTITY_UNAVAILABLE: pid ${record.pid}`);
    if (identity !== record.processIdentity) throw new Error(`RPC_ATTACH_PROCESS_GONE: pid ${record.pid}`);
    const client = new RpcClient(options.timeoutMs ?? 30_000);
    client.fifo = { in: record.fifoIn, out: record.fifoOut, pid: record.pid, identity: record.processIdentity };
    const remainder = Buffer.from(record.stdoutRemainder, "base64");
    // The writer opens only while the child still holds the read end of its stdin FIFO.
    const writer = openSync(record.fifoIn, fsConstants.O_WRONLY | fsConstants.O_NONBLOCK);
    let reader: number;
    try { reader = openSync(record.fifoOut, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK); }
    catch (error) { closeSync(writer); throw error; }
    client.heldEvents = [];
    // The writer first: replayed bytes may hold a dialog request that must be auto-cancelled on stdin.
    // New stdout only arrives on a later tick, so the remainder is still decoded before it.
    client.attachFifoStreams(reader, writer);
    if (remainder.length) client.pushStdout(remainder);
    const pollMs = options.exitPollMs ?? 200;
    let polls = 0;
    client.exitPoll = setInterval(() => {
      polls++;
      // Only evidence of exit counts; a failed identity lookup leaves the child attached.
      if (!isAlive(record.pid) || (polls % ATTACHED_IDENTITY_EVERY_POLLS === 0 && isProcessGone(record.pid, record.processIdentity))) client.onProcessExit(null, null);
    }, pollMs);
    client.exitPoll.unref?.();
    return client;
  }

  get pid(): number | undefined {
    return this.child?.pid ?? this.fifo?.pid;
  }

  get exited(): boolean {
    return this.exitResult !== undefined;
  }

  /** Pid, start identity and FIFO paths of the process, for the pending-exit ledger; undefined if unknown. */
  get processRecord(): { pid: number; processIdentity: string; fifoIn?: string; fifoOut?: string } | undefined {
    const pid = this.pid;
    if (!pid) return undefined;
    if (this.fifo && !this.fifo.identity) this.fifo.identity = getProcessIdentity(pid);
    const processIdentity = this.fifo?.identity ?? (this.child ? getProcessIdentity(pid) : undefined);
    return processIdentity ? { pid, processIdentity, ...(this.fifo ? { fifoIn: this.fifo.in, fifoOut: this.fifo.out } : {}) } : undefined;
  }

  /** Only a live FIFO-backed client can be handed to another generation. */
  get detachable(): boolean {
    return !!this.fifo && !this.exited && !this.detached;
  }

  onEvent(listener: (event: RpcEvent) => void): () => void {
    this.listeners.add(listener);
    const held = this.heldEvents;
    if (held) { this.heldEvents = undefined; for (const event of held) this.emit(event); }
    return () => this.listeners.delete(listener);
  }

  request(command: RpcCommand, timeoutMs = this.timeoutMs): Promise<RpcResponse> {
    if (this.exited || this.detached || this.detaching || !this.stdin || this.stdin.destroyed) return Promise.reject(new Error("Pi RPC is not connected"));
    const id = command.id ?? `rpc_${this.requestNamespace}_${++this.nextRequest}`;
    const wire = { ...command, id };
    return new Promise<RpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC request timeout: ${command.type}`));
      }, timeoutMs);
      this.pending.set(id, { command: command.type, resolve, reject, timer });
      try {
        this.stdin!.write(encodeJsonl(wire, { maxLineBytes: MAX_RPC_LINE_BYTES }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /**
   * Pipes: stdin EOF is the fallback close signal. FIFOs cannot deliver EOF (the child holds the
   * write end), so after a grace period for the bridge close_request the identity-checked
   * process receives SIGTERM.
   */
  async close(timeoutMs = 5_000): Promise<RpcExitResult> {
    if (this.exited) return this.exitResult!;
    if (this.detached) throw new Error("RPC_DETACHED: this client handed its process off");
    const exited = new Promise<void>((resolve) => this.exitWaiters.add(resolve));
    const wait = (ms: number) => Promise.race([exited, sleep(ms)]);
    if (!this.fifo) {
      this.stdin?.end();
      await wait(timeoutMs);
      return this.exitResult ?? { code: null, signal: null };
    }
    const grace = Math.min(FIFO_CLOSE_GRACE_MAX_MS, Math.floor(timeoutMs / 2));
    await wait(grace);
    if (!this.exited) this.signal("SIGTERM");
    await wait(timeoutMs - grace);
    return this.exitResult ?? { code: null, signal: null };
  }

  /**
   * Release this generation's ends of the FIFOs without affecting the child, returning the data
   * another generation needs to attach. Refuses, leaving this client in charge, when queued writes
   * cannot be flushed in time: a partly written command would corrupt the next generation's first frame.
   * Reading stops synchronously before anything else, so every stdout byte this client has not decoded
   * (the partial tail and anything buffered) travels in the record; nothing is decoded and then dropped.
   * Pending requests are rejected; their responses are left for nobody to claim.
   */
  async detach(flushTimeoutMs = 1_000): Promise<RpcHandoffRecord> {
    if (!this.fifo) throw new Error("RPC_DETACH_UNSUPPORTED: only FIFO-backed clients can be handed off");
    if (this.exited || this.detached || this.detaching) throw new Error("RPC_DETACH_UNAVAILABLE: process exited or already handed off");
    const pid = this.pid;
    const identity = this.fifo.identity ?? (pid ? getProcessIdentity(pid) : undefined);
    if (!pid || !identity) throw new Error("RPC_DETACH_UNAVAILABLE: process identity is unavailable");
    const stdin = this.stdin;
    this.detaching = true;
    try {
      // `drain` only follows a write that exceeded the high-water mark, so watch the queue itself:
      // writableLength reaches 0 once libuv has handed every byte to the kernel.
      if (stdin && !stdin.destroyed && stdin.writableLength > 0) {
        const deadline = Date.now() + flushTimeoutMs;
        while (stdin.writableLength > 0 && !stdin.destroyed && !this.exited && Date.now() < deadline) await sleep(5);
        if (stdin.writableLength > 0 || stdin.destroyed) throw new Error("RPC_DETACH_FLUSH_FAILED: queued commands did not reach the child in time");
      }
      if (this.exited) throw new Error("RPC_DETACH_UNAVAILABLE: process exited");
    } finally { this.detaching = false; }
    // From here on everything is synchronous: no stdout callback can run in between.
    this.detached = true;
    const stdout = this.stdout;
    let unread: Buffer = Buffer.alloc(0);
    if (stdout) {
      stdout.removeAllListeners("data");
      stdout.pause();
      const chunks: Buffer[] = [];
      for (let chunk = stdout.read() as Buffer | null; chunk !== null; chunk = stdout.read() as Buffer | null) chunks.push(chunk);
      unread = Buffer.concat(chunks);
      stdout.destroy();
    }
    stdin?.destroy();
    if (this.exitPoll) clearInterval(this.exitPoll);
    this.exitPoll = undefined;
    const child = this.child;
    this.child = undefined;
    if (child) {
      // libuv keeps the handle until the process exits; leave it nothing that refers back to this client.
      child.removeAllListeners();
      child.on("error", ignoreDetachedChildError);
      child.unref();
    }
    this.stdin = undefined;
    this.stdout = undefined;
    const error = new Error("Pi RPC detached");
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.pending.clear();
    for (const resolve of this.exitWaiters) resolve();
    this.exitWaiters.clear();
    const remainder = Buffer.concat([this.stdoutTail, unread]);
    this.stdoutTail = Buffer.alloc(0);
    this.listeners.clear();
    return { pid, processIdentity: identity, fifoIn: this.fifo.in, fifoOut: this.fifo.out, stdoutRemainder: remainder.toString("base64") };
  }

  private spawnPipes(options: RpcSpawnOptions): void {
    const child = spawn(options.command, options.args, { cwd: options.cwd, env: options.env ?? process.env, stdio: ["pipe", "pipe", "pipe"] });
    this.child = child;
    this.stdin = child.stdin!;
    this.stdout = child.stdout!;
    child.stdin!.on("error", () => { /* exit reports the failure */ });
    child.stdout!.on("data", (chunk: Buffer) => this.decoder.push(chunk));
    child.stdout!.on("end", () => this.decoder.end());
    child.stderr!.on("data", (chunk: Buffer) => this.emit({ type: "rpc_stderr", text: chunk.toString("utf8") }));
    child.on("exit", (code, signal) => this.recordExit(code, signal));
    // Publish exit only after stdout/stderr have closed, so consumers receive
    // the final process outcome after all stdio data has been delivered.
    child.on("close", (code, signal) => {
      this.recordExit(code, signal);
      this.publishExit();
    });
    child.on("error", (error) => this.emit({ type: "rpc_process_error", error: error.message }));
  }

  private spawnFifo(options: RpcSpawnOptions, fifo: RpcFifoOptions): void {
    const dirCheck = ensurePrivateDirectory(fifo.dir);
    if (!dirCheck.safe) throw new Error(`RPC_FIFO_DIRECTORY_UNSAFE: ${fifo.dir}: ${dirCheck.reason}`);
    const fifoIn = join(fifo.dir, `${fifo.name}.rpc-in`), fifoOut = join(fifo.dir, `${fifo.name}.rpc-out`);
    const opened: number[] = [];
    try {
      for (const path of [fifoIn, fifoOut]) { rmSync(path, { force: true }); execFileSync("mkfifo", ["-m", "600", path]); }
      mkdirSync(dirname(fifo.stderrPath), { recursive: true });
      // O_RDWR on a FIFO never blocks. Opening this generation's ends before spawning keeps the
      // writer open even when exec fails and the child never holds the read end.
      const childIn = openSync(fifoIn, fsConstants.O_RDWR); opened.push(childIn);
      const childOut = openSync(fifoOut, fsConstants.O_RDWR); opened.push(childOut);
      const stderr = openSync(fifo.stderrPath, "w"); opened.push(stderr);
      const reader = openSync(fifoOut, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK); opened.push(reader);
      const writer = openSync(fifoIn, fsConstants.O_WRONLY | fsConstants.O_NONBLOCK); opened.push(writer);
      this.fifo = { in: fifoIn, out: fifoOut };
      const child = spawn(options.command, options.args, { cwd: options.cwd, env: options.env ?? process.env, stdio: [childIn, childOut, stderr] });
      this.child = child;
      this.fifo.pid = child.pid;
      // The child now holds its own copies; only this generation's reader and writer stay here.
      for (const fd of [childIn, childOut, stderr]) closeSync(fd);
      opened.length = 0;
      this.attachFifoStreams(reader, writer);
      child.on("exit", (code, signal) => this.onProcessExit(code, signal));
      // A spawn failure emits error and close without exit.
      child.on("close", (code, signal) => this.onProcessExit(code, signal));
      child.on("error", (error) => this.emit({ type: "rpc_process_error", error: error.message }));
    } catch (error) {
      for (const fd of opened) try { closeSync(fd); } catch { /* already closed */ }
      for (const path of [fifoIn, fifoOut]) rmSync(path, { force: true });
      throw error;
    }
  }

  private attachFifoStreams(readerFd: number, writerFd: number): void {
    const stdout = new Socket({ fd: readerFd, readable: true, writable: false });
    const stdin = new Socket({ fd: writerFd, readable: false, writable: true });
    this.stdout = stdout;
    this.stdin = stdin;
    stdout.on("data", (chunk: Buffer) => this.pushStdout(chunk));
    stdout.on("error", () => { /* exit detection reports the outcome */ });
    stdin.on("error", () => {
      // EPIPE means nobody reads the child's stdin any more: the child has gone.
      const pid = this.pid;
      if (!this.child && pid && !isAlive(pid)) this.onProcessExit(null, null);
    });
  }

  private pushStdout(chunk: Buffer): void {
    const newline = chunk.lastIndexOf(0x0a);
    if (newline >= 0) this.stdoutTail = Buffer.from(chunk.subarray(newline + 1));
    else {
      this.stdoutTail = Buffer.concat([this.stdoutTail, chunk]);
      // The decoder drops an oversized line; there is nothing worth handing off either.
      if (this.stdoutTail.length > MAX_RPC_LINE_BYTES) this.stdoutTail = Buffer.alloc(0);
    }
    this.decoder.push(chunk);
  }

  private recordExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exitResult) return;
    this.exitResult = { code, signal };
    const error = new Error(`Pi RPC exited code=${code ?? "null"} signal=${signal ?? "null"}`);
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    for (const resolve of this.exitWaiters) resolve();
    this.exitWaiters.clear();
  }

  /** FIFO exit: read what the child flushed before exiting, then release the FIFOs and publish. */
  private onProcessExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exitResult || this.detached) return;
    this.recordExit(code, signal);
    if (this.exitPoll) clearInterval(this.exitPoll);
    this.exitPoll = undefined;
    const stdout = this.stdout;
    let quiet: ReturnType<typeof setTimeout> | undefined;
    let cap: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      clearTimeout(quiet); clearTimeout(cap);
      stdout?.off("data", arm);
      this.decoder.end();
      this.stdin?.destroy();
      stdout?.destroy();
      if (this.fifo) for (const path of [this.fifo.in, this.fifo.out]) removeOwnFifo(path);
      this.publishExit();
    };
    const arm = () => { clearTimeout(quiet); quiet = setTimeout(finish, FIFO_EXIT_QUIET_MS); };
    if (!stdout || stdout.destroyed) { finish(); return; }
    cap = setTimeout(finish, FIFO_EXIT_DRAIN_CAP_MS);
    stdout.on("data", arm);
    stdout.once("end", finish);
    arm();
  }

  private publishExit(): void {
    if (this.exitPublished || !this.exitResult) return;
    this.exitPublished = true;
    this.emit({ type: "rpc_exit", code: this.exitResult.code, signal: this.exitResult.signal });
  }

  /** Signal only the process this client owns: through libuv when spawned here, else after an identity check. */
  private signal(signal: NodeJS.Signals): void {
    if (this.child && !this.detached) { try { this.child.kill(signal); } catch { /* already gone */ } return; }
    const pid = this.fifo?.pid;
    if (pid && this.fifo?.identity && getProcessIdentity(pid) === this.fifo.identity) {
      try { process.kill(pid, signal); } catch { /* already gone */ }
    }
  }

  private receive(value: RpcResponse | RpcEvent): void {
    if (value.type === "response") {
      const response = value as RpcResponse;
      const match = response.id ? this.pending.get(response.id) : undefined;
      if (response.id && match && match.command === response.command) {
        const pending = match;
        clearTimeout(pending.timer);
        this.pending.delete(response.id);
        pending.resolve(response);
        return;
      }
    }
    // Headless children have no user to answer dialogs; cancel them so
    // extensions calling select/confirm/input/editor do not hang a turn.
    if (value.type === "extension_ui_request") {
      const request = value as RpcEvent & { id?: unknown; method?: unknown };
      if (typeof request.id === "string" && typeof request.method === "string" && DIALOG_METHODS.has(request.method)) {
        try {
          this.stdin?.write(encodeJsonl({ type: "extension_ui_response", id: request.id, cancelled: true }, { maxLineBytes: MAX_RPC_LINE_BYTES }));
        } catch {
          // The process may already be gone; the exit path reports the failure.
        }
      }
    }
    this.emit(value as RpcEvent);
  }

  private emit(event: RpcEvent): void {
    if (this.heldEvents) { this.heldEvents.push(event); return; }
    for (const listener of this.listeners) listener(event);
  }
}
