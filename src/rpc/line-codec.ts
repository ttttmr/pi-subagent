import { StringDecoder } from "node:string_decoder";

/** Defensive RPC JSONL frame bound; large enough for Pi event batches without allowing unbounded buffering. */
export const MAX_RPC_LINE_BYTES = 16 * 1024 * 1024;

/** Optional JSONL framing bound; callers without a protocol-specific bound leave it unset. */
export interface JsonlCodecOptions {
  maxLineBytes?: number;
}

/** Validates an optional positive JSONL frame bound shared by encoder and decoder. */
function validateJsonlMaxLineBytes(maxLineBytes: number | undefined): number | undefined {
  if (maxLineBytes !== undefined && (!Number.isSafeInteger(maxLineBytes) || maxLineBytes < 1)) {
    throw new Error("JSONL maxLineBytes must be a positive safe integer");
  }
  return maxLineBytes;
}

/** Decodes LF-delimited JSON without imposing a size limit unless the caller opts in. */
export class StrictJsonlDecoder<T = unknown> {
  private readonly decoder = new StringDecoder("utf8");
  private readonly maxLineBytes?: number;
  private buffer = "";
  private droppingOversizeLine = false;

  constructor(
    private readonly onValue: (value: T) => void,
    private readonly onMalformed?: (line: string, error: Error) => void,
    options: JsonlCodecOptions = {},
  ) {
    this.maxLineBytes = validateJsonlMaxLineBytes(options.maxLineBytes);
  }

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
      if (this.droppingOversizeLine) {
        const newline = this.buffer.indexOf("\n");
        if (newline < 0) {
          // The remainder is already known to be invalid. Do not retain an
          // unbounded hostile line while waiting for its eventual delimiter.
          this.buffer = "";
          if (final) this.droppingOversizeLine = false;
          return;
        }
        this.buffer = this.buffer.slice(newline + 1);
        this.droppingOversizeLine = false;
        continue;
      }

      const newline = this.buffer.indexOf("\n");
      if (newline < 0) break;
      let line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      this.parse(line);
    }

    const bufferedLine = this.buffer.endsWith("\r") ? this.buffer.slice(0, -1) : this.buffer;
    if (this.maxLineBytes !== undefined && Buffer.byteLength(bufferedLine, "utf8") > this.maxLineBytes) {
      const line = this.buffer;
      this.buffer = "";
      this.droppingOversizeLine = true;
      this.malformed(line, new Error(`JSONL line exceeds ${this.maxLineBytes} bytes`));
    }
    if (final) {
      if (this.droppingOversizeLine) {
        this.buffer = "";
        this.droppingOversizeLine = false;
      } else if (this.buffer.length > 0) {
        this.parse(this.buffer.endsWith("\r") ? this.buffer.slice(0, -1) : this.buffer);
        this.buffer = "";
      }
    }
  }

  private parse(line: string): void {
    if (!line) return;
    try {
      if (this.maxLineBytes !== undefined && Buffer.byteLength(line, "utf8") > this.maxLineBytes) {
        throw new Error(`JSONL line exceeds ${this.maxLineBytes} bytes`);
      }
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

/** Encodes one JSON value as a single LF-terminated JSONL frame. */
export function encodeJsonl(value: unknown, options: JsonlCodecOptions = {}): string {
  const line = JSON.stringify(value);
  if (typeof line !== "string") throw new Error("JSON encoder produced no value");
  if (line.includes("\n")) throw new Error("JSON encoder produced a newline");
  const maxLineBytes = validateJsonlMaxLineBytes(options.maxLineBytes);
  if (maxLineBytes !== undefined && Buffer.byteLength(line, "utf8") > maxLineBytes) {
    throw new Error(`JSONL line exceeds ${maxLineBytes} bytes`);
  }
  return `${line}\n`;
}
