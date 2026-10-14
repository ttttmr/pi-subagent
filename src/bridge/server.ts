import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { createServer, connect, type Server, type Socket } from "node:net";
import { createBridgeDecoder, encodeBridgeMessage, isBridgeMessage, MAX_BRIDGE_LINE_BYTES } from "./protocol.ts";
import type { BridgeMessage } from "./protocol.ts";
import { StrictJsonlDecoder } from "../rpc/line-codec.ts";
import { encodePeerFrame, isPeerFrame, isPeerRequestType, PEER_REQUEST_TIMEOUT_MS } from "../peer/protocol.ts";
import type { PeerRequestFrame, PeerResponseFrame } from "../peer/protocol.ts";

/** Default concurrent-socket ceiling for one BridgeServer; high enough not to gate a normal tree. */
export const BRIDGE_DEFAULT_MAX_CONNECTIONS = 500;
/** An unauthenticated socket is destroyed after this long so a stalled peer cannot hold a slot. */
export const BRIDGE_HELLO_TIMEOUT_MS = 10_000;

export interface BridgeServerOptions {
  path: string;
  token?: string;
  /** Concurrent-socket ceiling, authenticated and unauthenticated; defaults to 500. */
  maxConnections?: number;
  /** Time in ms before an unauthenticated socket is destroyed; defaults to 10s. */
  helloTimeoutMs?: number;
}

/** Authenticates one expected Agent connection generation per socket. */
export class BridgeServer {
  readonly token: string;
  readonly connectionId = randomUUID();
  private readonly server: Server;
  private readonly sockets = new Set<Socket>();
  private readonly expectedConnections = new Map<string, { connectionId: string; secret: string }>();
  private readonly activeConnections = new Map<string, Socket>();
  private readonly socketAgents = new WeakMap<Socket, string>();
  private readonly socketGenerations = new WeakMap<Socket, string>();
  private readonly handlers = new Set<(message: BridgeMessage, socket: Socket) => void>();
  private readonly disconnectHandlers = new Set<(agentId: string, connectionId: string) => void>();
  /** Answers one peer request; absent when peers are disabled, in which case peer connections are dropped silently. */
  private peerHandler?: (frame: PeerRequestFrame) => Promise<PeerResponseFrame | undefined>;
  private listening = false;

  constructor(private readonly options: BridgeServerOptions) {
    if (options.maxConnections !== undefined && (!Number.isInteger(options.maxConnections) || options.maxConnections < 1)) {
      throw new Error(`BRIDGE_MAX_CONNECTIONS_INVALID: maxConnections must be a positive integer, got ${options.maxConnections}`);
    }
    if (options.helloTimeoutMs !== undefined && (!Number.isInteger(options.helloTimeoutMs) || options.helloTimeoutMs < 1)) {
      throw new Error(`BRIDGE_HELLO_TIMEOUT_INVALID: helloTimeoutMs must be a positive integer, got ${options.helloTimeoutMs}`);
    }
    this.token = options.token ?? randomBytes(24).toString("hex");
    this.server = createServer((socket) => this.handleConnection(socket));
  }

  get path(): string { return this.options.path; }

  /** Reserves a launch-bound connection generation before a child is spawned. */
  authorizeAgentConnection(agentId: string, connectionId: string): string {
    const active = this.activeConnections.get(agentId);
    if (active && !active.destroyed) throw new Error(`BRIDGE_AGENT_ALREADY_CONNECTED: ${agentId}`);
    const secret = randomBytes(32).toString("hex");
    this.expectedConnections.set(agentId, { connectionId, secret });
    return secret;
  }

  /** Release a launch reservation for a child that never authenticated (spawn failure or close before connect). */
  cancelAgentConnection(agentId: string, connectionId: string): void {
    const expected = this.expectedConnections.get(agentId);
    if (expected?.connectionId === connectionId) this.expectedConnections.delete(agentId);
  }

  getAgentId(socket: Socket): string | undefined { return this.socketAgents.get(socket); }

  /**
   * Serve peer requests on this socket. A peer connection has no Agent identity: it never enters
   * `socketAgents`/`activeConnections` and never reaches `onMessage` handlers. Pass undefined to
   * stop answering, which also hides this root from discovery.
   */
  setPeerHandler(handler: ((frame: PeerRequestFrame) => Promise<PeerResponseFrame | undefined>) | undefined): void { this.peerHandler = handler; }

  isAgentConnected(agentId: string, connectionId: string): boolean {
    const socket = this.activeConnections.get(agentId);
    return !!socket && !socket.destroyed && this.socketGenerations.get(socket) === connectionId;
  }

  onAgentMessage(agentId: string, connectionId: string, handler: (message: BridgeMessage) => void): () => void {
    return this.onMessage((message, socket) => {
      if (this.getAgentId(socket) === agentId && this.socketGenerations.get(socket) === connectionId) handler(message);
    });
  }

  onAgentDisconnect(agentId: string, connectionId: string, handler: () => void): () => void {
    const wrapped = (disconnectedAgentId: string, disconnectedConnectionId: string) => {
      if (disconnectedAgentId === agentId && disconnectedConnectionId === connectionId) handler();
    };
    this.disconnectHandlers.add(wrapped);
    return () => this.disconnectHandlers.delete(wrapped);
  }

  send(socket: Socket, message: BridgeMessage): boolean {
    if (!this.socketAgents.has(socket)) throw new Error("BRIDGE_SOCKET_UNAUTHENTICATED: bridge socket is not authenticated");
    // A request may finish after its authenticated caller exits. Never turn
    // that ordinary lifecycle race into a rejected root request handler.
    if (socket.destroyed || !socket.writable || socket.writableEnded) return false;
    socket.write(encodeBridgeMessage(message));
    return true;
  }

  /** Targeted send to one authenticated agent connection; false when absent/gone. */
  sendToAgent(agentId: string, message: BridgeMessage): boolean {
    const socket = this.activeConnections.get(agentId);
    return socket ? this.send(socket, message) : false;
  }

  onMessage(handler: (message: BridgeMessage, socket: Socket) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  async listen(): Promise<void> {
    if (this.listening) return;
    mkdirSync(dirname(this.options.path), { recursive: true, mode: 0o700 });
    try { rmSync(this.options.path, { force: true }); } catch { /* listen reports an unusable stale path */ }
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => { this.server.off("listening", onListening); reject(error); };
      const onListening = () => { this.server.off("error", onError); resolve(); };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(this.options.path);
    });
    chmodSync(this.options.path, 0o600);
    this.listening = true;
  }

  async close(): Promise<void> {
    for (const [agentId, socket] of this.activeConnections) {
      const connectionId = this.socketGenerations.get(socket);
      if (connectionId) for (const handler of this.disconnectHandlers) handler(agentId, connectionId);
    }
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    this.activeConnections.clear();
    this.disconnectHandlers.clear();
    if (!this.listening) return;
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    this.listening = false;
    try { rmSync(this.options.path, { force: true }); } catch { /* caller retains cleanup evidence */ }
  }

  private handleConnection(socket: Socket): void {
    if (this.sockets.size >= (this.options.maxConnections ?? BRIDGE_DEFAULT_MAX_CONNECTIONS)) {
      socket.end(encodeBridgeMessage({ type: "error", code: "BRIDGE_CONNECTION_LIMIT", message: "bridge connection limit reached" }));
      // A rejected socket is still an accepted connection to Node's server, so it must
      // fully close or `server.close()` waits on it forever.
      socket.once("finish", () => socket.destroy());
      socket.once("error", () => socket.destroy());
      return;
    }
    this.sockets.add(socket);
    let authenticated = false;
    // A peer that connects but never authenticates must not hold its slot indefinitely.
    const helloTimeout = setTimeout(() => { if (!authenticated) socket.destroy(); }, this.options.helloTimeoutMs ?? BRIDGE_HELLO_TIMEOUT_MS);
    const clearHelloTimeout = () => clearTimeout(helloTimeout);
    const connectedAt = Date.now();
    // Peer connections carry exactly one request. The mode is fixed in the first-frame callback,
    // synchronously, so frames sharing a data chunk can never both be processed.
    let peerMode: "pending" | "consumed" | undefined;
    const handleBridge = (message: BridgeMessage) => {
      if (socket.destroyed || socket.writableEnded) return;
      if (!authenticated) {
        const expected = message.type === "hello" ? this.expectedConnections.get(message.agentId) : undefined;
        if (message.type !== "hello" || !expected || expected.connectionId !== message.connectionId || expected.secret !== message.token || this.activeConnections.has(message.agentId)) {
          socket.end(encodeBridgeMessage({ type: "error", code: "BRIDGE_AUTH_FAILED", message: "invalid agent connection generation" }));
          return;
        }
        authenticated = true;
        clearHelloTimeout();
        this.expectedConnections.delete(message.agentId);
        this.activeConnections.set(message.agentId, socket);
        this.socketAgents.set(socket, message.agentId);
        this.socketGenerations.set(socket, message.connectionId);
        socket.write(encodeBridgeMessage({ type: "hello_ack", connectionId: message.connectionId }));
      }
      for (const handler of this.handlers) handler(message, socket);
    };
    const handlePeer = (frame: PeerRequestFrame) => {
      const handler = this.peerHandler;
      if (!handler) { socket.destroy(); return; }
      clearHelloTimeout();
      // The deadline runs from connection time. A request that only arrives after it has passed is dropped
      // without ever reaching the handler: a timer would still let the handler run first.
      const remaining = PEER_REQUEST_TIMEOUT_MS - (Date.now() - connectedAt);
      if (remaining <= 0) { socket.destroy(); return; }
      const deadline = setTimeout(() => socket.destroy(), remaining);
      socket.once("close", () => clearTimeout(deadline));
      void handler(frame).then((response) => {
        if (!response || socket.destroyed || !socket.writable) { socket.destroy(); return; }
        // Only `end` would leave the slot held until the peer closes its side.
        socket.once("finish", () => socket.destroy());
        socket.end(encodePeerFrame(response));
      }, () => socket.destroy());
    };
    const decoder = new StrictJsonlDecoder<unknown>((value) => {
      if (socket.destroyed || socket.writableEnded) return;
      if (peerMode) { socket.destroy(); return; }
      // A peer frame is recognized only on an unauthenticated connection's first frame. On an
      // authenticated child connection it falls through to bridge validation and is rejected.
      if (!authenticated && isPeerRequestType(value)) {
        peerMode = "consumed";
        if (!isPeerFrame(value)) { socket.destroy(); return; }
        handlePeer(value as PeerRequestFrame);
        return;
      }
      if (!isBridgeMessage(value)) throw new Error("BRIDGE_MESSAGE_INVALID: malformed bridge envelope");
      handleBridge(value);
    }, () => socket.destroy(), { maxLineBytes: MAX_BRIDGE_LINE_BYTES });
    socket.on("data", (chunk) => decoder.push(chunk));
    socket.on("end", () => decoder.end());
    socket.on("close", () => { clearHelloTimeout(); this.removeSocket(socket); });
    socket.on("error", () => { clearHelloTimeout(); this.removeSocket(socket); });
  }

  private removeSocket(socket: Socket): void {
    this.sockets.delete(socket);
    const agentId = this.socketAgents.get(socket);
    const connectionId = this.socketGenerations.get(socket);
    if (agentId && this.activeConnections.get(agentId) === socket) {
      this.activeConnections.delete(agentId);
      if (connectionId) for (const handler of this.disconnectHandlers) handler(agentId, connectionId);
    }
  }
}

/** Connects one child Agent to its launch-authorized bridge generation. */
export class BridgeClient {
  private socket?: Socket;
  private readonly handlers = new Set<(message: BridgeMessage) => void>();
  private readonly pendingHello = new Map<string, (error?: Error) => void>();
  private readonly disconnectHandlers = new Set<() => void>();

  constructor(private readonly path: string, private readonly agentId: string, private readonly token: string, private readonly connectionId: string = randomUUID()) {}

  onMessage(handler: (message: BridgeMessage) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  onDisconnect(handler: () => void): () => void {
    this.disconnectHandlers.add(handler);
    return () => this.disconnectHandlers.delete(handler);
  }

  async connect(timeoutMs = 5_000): Promise<void> {
    if (this.socket) return;
    const socket = connect(this.path);
    this.socket = socket;
    const decoder = createBridgeDecoder((message) => {
      if (message.type === "error") this.failHello(new Error(`${message.code}: ${message.message}`));
      if (message.type === "hello_ack") {
        if (message.connectionId !== this.connectionId) { this.failHello(new Error("BRIDGE_GENERATION_MISMATCH")); socket.destroy(); return; }
        const finish = this.pendingHello.get("hello");
        if (finish) { this.pendingHello.delete("hello"); finish(); }
      }
      for (const handler of this.handlers) handler(message);
    }, (_line, error) => { this.failHello(error); socket.destroy(); });
    socket.on("data", (chunk) => decoder.push(chunk));
    socket.on("end", () => decoder.end());
    socket.on("error", (error) => this.failHello(error));
    socket.on("close", () => {
      this.failHello(new Error("BRIDGE_CLOSED: connection closed before handshake"));
      if (this.socket === socket) this.socket = undefined;
      for (const handler of this.disconnectHandlers) handler();
    });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => this.failHello(new Error("BRIDGE_HELLO_TIMEOUT: bridge hello timeout")), timeoutMs);
      this.pendingHello.set("hello", (error) => {
        clearTimeout(timer);
        if (error) { socket.destroy(); this.socket = undefined; reject(error); } else resolve();
      });
      socket.write(encodeBridgeMessage({ type: "hello", agentId: this.agentId, token: this.token, connectionId: this.connectionId }));
    });
  }

  send(message: BridgeMessage): void {
    if (!this.socket || this.socket.destroyed) throw new Error("BRIDGE_DISCONNECTED: bridge is not connected");
    this.socket.write(encodeBridgeMessage(message));
  }

  close(): void {
    this.socket?.end();
    this.socket = undefined;
  }

  private failHello(error: Error): void {
    const finish = this.pendingHello.get("hello");
    if (finish) { this.pendingHello.delete("hello"); finish(error); }
  }
}
