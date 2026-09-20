import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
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

export interface RpcSpawnOptions {
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

interface Pending {
  resolve: (response: RpcResponse) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);
const RPC_PARSE_LINE_HEAD_LIMIT = 200;

export class RpcClient {
  private readonly pending = new Map<string, Pending>();
  private readonly listeners = new Set<(event: RpcEvent) => void>();
  private readonly decoder: StrictJsonlDecoder<RpcResponse | RpcEvent>;
  private readonly process: ChildProcessWithoutNullStreams;
  private nextRequest = 0;
  private exitResult?: { code: number | null; signal: NodeJS.Signals | null };

  private constructor(private readonly options: RpcSpawnOptions) {
    this.process = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.decoder = new StrictJsonlDecoder(
      (value) => this.receive(value),
      (line, error) => this.emit({ type: "rpc_parse_error", lineHead: line.slice(0, RPC_PARSE_LINE_HEAD_LIMIT), lineObservedBytes: Buffer.byteLength(line, "utf8"), error: error.message }),
      { maxLineBytes: MAX_RPC_LINE_BYTES },
    );
    this.process.stdout.on("data", (chunk: Buffer) => this.decoder.push(chunk));
    this.process.stdout.on("end", () => this.decoder.end());
    this.process.stderr.on("data", (chunk: Buffer) => this.emit({ type: "rpc_stderr", text: chunk.toString("utf8") }));
    this.process.on("exit", (code, signal) => {
      this.exitResult = { code, signal };
      const error = new Error(`Pi RPC exited code=${code ?? "null"} signal=${signal ?? "null"}`);
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(error);
      }
      this.pending.clear();
    });
    // Publish exit only after stdout/stderr have closed, so consumers receive
    // the final process outcome after all stdio data has been delivered.
    this.process.on("close", (code, signal) => {
      const result = this.exitResult ?? { code, signal };
      this.exitResult ??= result;
      this.emit({ type: "rpc_exit", code: result.code, signal: result.signal });
    });
    this.process.on("error", (error) => this.emit({ type: "rpc_process_error", error: error.message }));
  }

  static spawn(options: RpcSpawnOptions): RpcClient {
    return new RpcClient(options);
  }

  get pid(): number | undefined {
    return this.process.pid;
  }

  get exited(): boolean {
    return this.exitResult !== undefined;
  }

  onEvent(listener: (event: RpcEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  request(command: RpcCommand, timeoutMs = this.options.timeoutMs ?? 30_000): Promise<RpcResponse> {
    if (this.exited || this.process.stdin.destroyed) return Promise.reject(new Error("Pi RPC is not connected"));
    const id = command.id ?? `rpc_${++this.nextRequest}`;
    const wire = { ...command, id };
    return new Promise<RpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC request timeout: ${command.type}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.process.stdin.write(encodeJsonl(wire, { maxLineBytes: MAX_RPC_LINE_BYTES }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /** The graceful close signal travels over the bridge; stdin EOF remains the fallback. */
  async close(timeoutMs = 5_000): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    if (this.exited) return this.exitResult!;
    this.process.stdin.end();
    if (this.exited) return this.exitResult!;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      this.process.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    return this.exitResult ?? { code: null, signal: null };
  }

  private receive(value: RpcResponse | RpcEvent): void {
    if (value.type === "response") {
      const response = value as RpcResponse;
      if (response.id && this.pending.has(response.id)) {
        const pending = this.pending.get(response.id)!;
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
          this.process.stdin.write(encodeJsonl({ type: "extension_ui_response", id: request.id, cancelled: true }, { maxLineBytes: MAX_RPC_LINE_BYTES }));
        } catch {
          // The process may already be gone; the exit path reports the failure.
        }
      }
    }
    this.emit(value as RpcEvent);
  }

  private emit(event: RpcEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}
