import { StringDecoder } from "node:string_decoder";

export const MAX_RPC_LINE_BYTES = 1024 * 1024;

export class StrictJsonlDecoder<T = unknown> {
  private readonly decoder = new StringDecoder("utf8");
  private buffer = "";

  constructor(private readonly onValue: (value: T) => void, private readonly onMalformed?: (line: string, error: Error) => void) {}

  push(chunk: Buffer | string): void {
    this.buffer += typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    this.drain(false);
  }

  end(): void {
    this.buffer += this.decoder.end();
    this.drain(true);
  }

  private drain(final: boolean): void {
    while (true) {
      const newline = this.buffer.indexOf("\n");
      if (newline < 0) break;
      let line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      this.parse(line);
    }
    if (Buffer.byteLength(this.buffer, "utf8") > MAX_RPC_LINE_BYTES) {
      const line = this.buffer;
      this.buffer = "";
      this.malformed(line, new Error(`RPC line exceeds ${MAX_RPC_LINE_BYTES} bytes`));
    }
    if (final && this.buffer.length > 0) {
      this.parse(this.buffer.endsWith("\r") ? this.buffer.slice(0, -1) : this.buffer);
      this.buffer = "";
    }
  }

  private parse(line: string): void {
    if (!line) return;
    try {
      if (Buffer.byteLength(line, "utf8") > MAX_RPC_LINE_BYTES) throw new Error(`RPC line exceeds ${MAX_RPC_LINE_BYTES} bytes`);
      this.onValue(JSON.parse(line) as T);
    } catch (error) {
      const issue = error instanceof Error ? error : new Error(String(error));
      this.malformed(line, issue);
    }
  }

  private malformed(line: string, issue: Error): void {
    if (this.onMalformed) this.onMalformed(line, issue);
    else throw issue;
  }
}

export function encodeJsonl(value: unknown): string {
  const line = JSON.stringify(value);
  if (line.includes("\n")) throw new Error("JSON encoder produced a newline");
  if (Buffer.byteLength(line, "utf8") > MAX_RPC_LINE_BYTES) throw new Error("RPC command exceeds line limit");
  return `${line}\n`;
}
