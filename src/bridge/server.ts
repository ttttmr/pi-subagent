import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { createServer, connect, type Server, type Socket } from "node:net";
import { BRIDGE_PROTOCOL_VERSION, createBridgeDecoder, encodeBridgeMessage, isBridgeMessage, MAX_BRIDGE_LINE_BYTES } from "./protocol.ts";
import type { BridgeMessage } from "./protocol.ts";
import { StrictJsonlDecoder } from "../rpc/line-codec.ts";
import { encodePeerFrame, isPeerFrame, isPeerRequestType, PEER_REQUEST_TIMEOUT_MS } from "../peer/protocol.ts";
import type { PeerRequestFrame, PeerResponseFrame } from "../peer/protocol.ts";

/** Default concurrent-socket ceiling for one BridgeServer; high enough not to gate a normal tree. */
export const BRIDGE_DEFAULT_MAX_CONNECTIONS = 500;
/** An unauthenticated socket is destroyed after this long so a stalled peer cannot hold a slot. */
export const BRIDGE_HELLO_TIMEOUT_MS = 10_000;
/** How long a reloading peer may stay away before its connection counts as lost. */
export const BRIDGE_RECONNECT_GRACE_MS = 30_000;
/** Frames held for one reconnecting peer; beyond this a send reports failure instead of growing memory. */
export const BRIDGE_RECONNECT_QUEUE_MAX = 1_000;
/** Handshake frames the transport consumes itself; message handlers never see them. */
const RELOAD_FRAMES = new Set(["parent_reloading", "parent_reloading_ack", "reloading", "reloading_ack", "reload_cancelled"]);

export interface BridgeServerOptions {
  path: string;
  token?: string;
  /** Concurrent-socket ceiling, authenticated and unauthenticated; defaults to 500. */
  maxConnections?: number;
  /** Time in ms before an unauthenticated socket is destroyed; defaults to 10s. */
  helloTimeoutMs?: number;
  /** How long a reloading child may stay away before it counts as disconnected; defaults to 30s. */
  reconnectGraceMs?: number;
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
  /**
   * Agents whose frames are queued because they are reloading (announced with `reloading`) or, after a root
   * reload, have not reconnected yet. The grace timer starts once no socket remains.
   */
  private readonly reconnecting = new Map<string, { queue: BridgeMessage[]; timer?: ReturnType<typeof setTimeout>; stalled?: boolean }>();
  private readonly stallHandlers = new Set<(agentId: string, connectionId: string) => void>();
  private readonly parentReloadAcks = new Map<Socket, () => void>();
  /** Set by the first announceParentReload: every connection authenticated later is told at once. */
  private reloadAnnounced = false;
  /** Set once the reload is quiet: late hellos are refused (retryably) and go to the next generation. */
  private admissionFrozen = false;
  /** Sockets whose child acknowledged `parent_reloading` and now queues its outbound frames. */
  private readonly parentReloadAcked = new WeakSet<Socket>();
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

  /**
   * Reserves a connection generation before a child is spawned. The credentials stay valid for the life of
   * the child process, so it can reconnect after either side reloads; one live connection at a time.
   */
  authorizeAgentConnection(agentId: string, connectionId: string): string {
    const active = this.activeConnections.get(agentId);
    if (active && !active.destroyed) throw new Error(`BRIDGE_AGENT_ALREADY_CONNECTED: ${agentId}`);
    const secret = randomBytes(32).toString("hex");
    this.expectedConnections.set(agentId, { connectionId, secret });
    return secret;
  }

  /**
   * Revoke a child's credentials (spawn failure, close, exit) and drop anything queued for it. A live
   * connection of that generation loses its authority too: the socket is ended after anything already
   * written to it (such as a close_request), nothing more can be sent on it, and frames arriving on it are
   * ignored. Its disconnect is still reported when it closes.
   */
  cancelAgentConnection(agentId: string, connectionId: string): void {
    const expected = this.expectedConnections.get(agentId);
    if (expected?.connectionId !== connectionId) return;
    this.expectedConnections.delete(agentId);
    const pending = this.reconnecting.get(agentId);
    if (pending) { clearTimeout(pending.timer); this.reconnecting.delete(agentId); }
    const socket = this.activeConnections.get(agentId);
    if (socket && this.socketGenerations.get(socket) === connectionId) socket.end();
  }

  /** Plain-data credentials for a reload handoff. */
  getAgentCredentials(agentId: string): { connectionId: string; secret: string } | undefined {
    const expected = this.expectedConnections.get(agentId);
    return expected ? { ...expected } : undefined;
  }

  /**
   * Accept a child that outlived the previous root generation. Frames for it queue until it reconnects;
   * without a reconnect inside the grace period its connection counts as lost.
   */
  restoreAgentConnection(agentId: string, connectionId: string, secret: string, queuedFrames: readonly BridgeMessage[] = []): void {
    this.expectedConnections.set(agentId, { connectionId, secret });
    this.holdForReconnect(agentId);
    this.reconnecting.get(agentId)!.queue.unshift(...queuedFrames);
    this.armReconnectGrace(agentId);
  }

  /** A child's own reload outlived the grace period while its link stayed open (see armReconnectGrace). */
  onAgentReloadStalled(agentId: string, connectionId: string, handler: () => void): () => void {
    const wrapped = (stalledAgentId: string, stalledConnectionId: string) => { if (stalledAgentId === agentId && stalledConnectionId === connectionId) handler(); };
    this.stallHandlers.add(wrapped);
    return () => this.stallHandlers.delete(wrapped);
  }

  /** A failed root handoff takes a child back: frames taken for the next generation go back ahead of newer ones. */
  returnQueuedFrames(agentId: string, frames: readonly BridgeMessage[]): void {
    if (!frames.length) return;
    const pending = this.reconnecting.get(agentId);
    if (pending) { pending.queue.unshift(...frames); return; }
    const socket = this.activeConnections.get(agentId);
    if (socket) for (const frame of frames) this.send(socket, frame);
  }

  /** Root reload: hand the frames held for a reloading child to the next generation as plain data. */
  takeQueuedFrames(agentId: string): BridgeMessage[] {
    const pending = this.reconnecting.get(agentId);
    if (!pending) return [];
    const queue = pending.queue;
    pending.queue = [];
    return queue;
  }

  /**
   * Root reload: tell every connected child that has not acknowledged yet to queue its outbound frames.
   * Resolves true when every live connection has acknowledged; frames a child sent before its ack still
   * reach the handlers, in order. Call again after draining: a child that connected meanwhile is asked too.
   */
  async announceParentReload(timeoutMs = 2_000): Promise<boolean> {
    this.reloadAnnounced = true;
    const waits: Promise<void>[] = [];
    for (const socket of this.activeConnections.values()) {
      if (socket.destroyed || !socket.writable || this.parentReloadAcked.has(socket)) continue;
      waits.push(new Promise<void>((resolve) => {
        const done = () => { this.parentReloadAcks.delete(socket); socket.off("close", done); resolve(); };
        this.parentReloadAcks.set(socket, done);
        socket.once("close", done);
        socket.write(encodeBridgeMessage({ type: "parent_reloading" }));
      }));
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.all(waits), new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); })]);
    clearTimeout(timer);
    for (const socket of this.activeConnections.values()) if (!socket.destroyed && !this.parentReloadAcked.has(socket)) return false;
    return true;
  }

  /**
   * Root reload: once quiet, no connection may join this generation any more. A child that tries (for
   * example the next generation of a child mid-way through its own reload) is refused retryably and
   * reaches the next root generation instead.
   */
  freezeAdmission(): void { this.admissionFrozen = true; }

  private holdForReconnect(agentId: string): void {
    if (!this.reconnecting.has(agentId)) this.reconnecting.set(agentId, { queue: [] });
  }

  private armReconnectGrace(agentId: string, graceMs = this.options.reconnectGraceMs ?? BRIDGE_RECONNECT_GRACE_MS): void {
    const pending = this.reconnecting.get(agentId);
    if (!pending) return;
    clearTimeout(pending.timer);
    pending.timer = setTimeout(() => {
      if (this.reconnecting.get(agentId) !== pending) return;
      // Still connected: a child that took its inbox for a reload cannot accept frames on this link, so
      // only its cancel or its reconnect releases them. The queue stays bounded; its close reports the loss.
      // It is reported as stalled and refuses new frames; what is held stays for that cancel or reconnect.
      const socket = this.activeConnections.get(agentId);
      if (socket && !socket.destroyed) {
        pending.stalled = true;
        const connectionId = this.socketGenerations.get(socket);
        if (connectionId) for (const handler of this.stallHandlers) handler(agentId, connectionId);
        return;
      }
      this.reconnecting.delete(agentId);
      const connectionId = this.expectedConnections.get(agentId)?.connectionId;
      if (connectionId) for (const handler of this.disconnectHandlers) handler(agentId, connectionId);
    }, graceMs);
    pending.timer.unref?.();
  }

  private flushReconnectQueue(agentId: string, socket: Socket): void {
    const pending = this.reconnecting.get(agentId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.reconnecting.delete(agentId);
    for (const message of pending.queue) socket.write(encodeBridgeMessage(message));
  }

  getAgentId(socket: Socket): string | undefined { return this.socketAgents.get(socket); }

  /**
   * Serve peer requests on this socket. A peer connection has no Agent identity: it never enters
   * `socketAgents`/`activeConnections` and never reaches `onMessage` handlers. Pass undefined to
   * stop answering, which also hides this root from discovery.
   */
  setPeerHandler(handler: ((frame: PeerRequestFrame) => Promise<PeerResponseFrame | undefined>) | undefined): void { this.peerHandler = handler; }

  /** Connected, or reloading with frames queued for its reconnect. */
  isAgentConnected(agentId: string, connectionId: string): boolean {
    if (this.reconnecting.has(agentId)) return this.expectedConnections.get(agentId)?.connectionId === connectionId;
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

  /**
   * Control frame to the live link of one connection generation, bypassing any hold (frames queued for a
   * reload stay queued). False when that generation has no open link; the caller falls back to signals.
   */
  sendControlToAgent(agentId: string, connectionId: string | undefined, message: BridgeMessage): boolean {
    const socket = this.activeConnections.get(agentId);
    if (!socket || !connectionId || this.socketGenerations.get(socket) !== connectionId) return false;
    return this.send(socket, message);
  }

  /** Targeted send to one authenticated agent connection; false when absent/gone. */
  sendToAgent(agentId: string, message: BridgeMessage): boolean {
    const pending = this.reconnecting.get(agentId);
    if (pending) {
      if (pending.stalled || pending.queue.length >= BRIDGE_RECONNECT_QUEUE_MAX) return false;
      pending.queue.push(message);
      return true;
    }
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
    this.stallHandlers.clear();
    for (const pending of this.reconnecting.values()) clearTimeout(pending.timer);
    this.reconnecting.clear();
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
        if (message.type === "hello" && this.admissionFrozen) {
          socket.end(encodeBridgeMessage({ type: "error", code: "BRIDGE_PARENT_RELOADING", message: "parent is handing over to its next generation; retry" }));
          return;
        }
        if (message.type === "hello" && message.protocol !== undefined && message.protocol !== BRIDGE_PROTOCOL_VERSION) {
          socket.end(encodeBridgeMessage({ type: "error", code: "BRIDGE_PROTOCOL_MISMATCH", message: `bridge protocol ${message.protocol} is not ${BRIDGE_PROTOCOL_VERSION}` }));
          return;
        }
        // A reloading child may reconnect before this side has processed its old socket's close.
        const previous = message.type === "hello" ? this.activeConnections.get(message.agentId) : undefined;
        const replacesReloading = !!previous && this.reconnecting.has((message as { agentId: string }).agentId);
        if (message.type !== "hello" || !expected || expected.connectionId !== message.connectionId || expected.secret !== message.token || (previous && !previous.destroyed && !replacesReloading)) {
          socket.end(encodeBridgeMessage({ type: "error", code: "BRIDGE_AUTH_FAILED", message: "invalid agent connection generation" }));
          return;
        }
        if (previous && replacesReloading) { this.activeConnections.delete(message.agentId); previous.destroy(); }
        authenticated = true;
        clearHelloTimeout();
        this.activeConnections.set(message.agentId, socket);
        this.socketAgents.set(socket, message.agentId);
        this.socketGenerations.set(socket, message.connectionId);
        socket.write(encodeBridgeMessage({ type: "hello_ack", connectionId: message.connectionId }));
        // A reload already announced: tell a late joiner in the same breath, before anything is replayed.
        if (this.reloadAnnounced) socket.write(encodeBridgeMessage({ type: "parent_reloading" }));
        this.flushReconnectQueue(message.agentId, socket);
      }
      if (RELOAD_FRAMES.has(message.type)) { this.handleReloadFrame(message, socket); return; }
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

  private handleReloadFrame(message: BridgeMessage, socket: Socket): void {
    const agentId = this.socketAgents.get(socket);
    if (!agentId || this.activeConnections.get(agentId) !== socket) return;
    if (message.type === "parent_reloading_ack") { this.parentReloadAcked.add(socket); this.parentReloadAcks.get(socket)?.(); return; }
    if (message.type === "reloading") {
      // Frames written before this ack were already read by the child; later ones wait for its reconnect.
      // The grace period runs from now, so a reload that stalls without a cancel cannot hold them forever.
      this.holdForReconnect(agentId);
      this.armReconnectGrace(agentId);
      socket.write(encodeBridgeMessage({ type: "reloading_ack" }));
      return;
    }
    if (message.type === "reload_cancelled") this.flushReconnectQueue(agentId, socket);
  }

  private removeSocket(socket: Socket): void {
    this.sockets.delete(socket);
    this.parentReloadAcks.get(socket)?.();
    const agentId = this.socketAgents.get(socket);
    const connectionId = this.socketGenerations.get(socket);
    if (agentId && this.activeConnections.get(agentId) === socket) {
      this.activeConnections.delete(agentId);
      // A reloading child is expected back; its loss is reported only when the grace period ends.
      if (this.reconnecting.has(agentId)) { this.armReconnectGrace(agentId); return; }
      if (connectionId) for (const handler of this.disconnectHandlers) handler(agentId, connectionId);
    }
  }
}

/** Child replies to the parent's own requests; see BridgeClient.send. */
const REPLY_FRAMES = new Set(["inbound_result"]);

/** Refused credentials or protocol do not get better by retrying; a parent mid-reload does. */
function isFinalBridgeError(error: unknown): boolean {
  return error instanceof Error && /BRIDGE_(AUTH_FAILED|PROTOCOL_MISMATCH|GENERATION_MISMATCH)/.test(error.message);
}

export interface BridgeClientReconnectOptions {
  /** Checked when the parent announced a reload and the socket then closed; false means the parent is gone. */
  canReconnect: () => boolean;
  graceMs?: number;
  /** First retry delay; doubles up to 500 ms. */
  initialDelayMs?: number;
}

/**
 * Connects one child Agent to its launch-authorized bridge generation. Disconnect handlers fire only once
 * the connection is finally lost: an announced parent reload is bridged by reconnecting with the same
 * credentials, with outbound frames queued meanwhile.
 */
export class BridgeClient {
  private socket?: Socket;
  private readonly handlers = new Set<(message: BridgeMessage) => void>();
  private readonly pendingHello = new Map<string, (error?: Error) => void>();
  private readonly disconnectHandlers = new Set<() => void>();
  /** connected: write through. parentReloading/reconnecting: queue. closed: refuse. */
  private state: "idle" | "connected" | "parentReloading" | "reconnecting" | "closed" = "idle";
  private outbound: BridgeMessage[] = [];
  private reloadAck?: () => void;

  constructor(private readonly path: string, private readonly agentId: string, private readonly token: string, private readonly connectionId: string = randomUUID(), private readonly reconnect?: BridgeClientReconnectOptions) {}

  onMessage(handler: (message: BridgeMessage) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  onDisconnect(handler: () => void): () => void {
    this.disconnectHandlers.add(handler);
    return () => this.disconnectHandlers.delete(handler);
  }

  /**
   * `retry` is for a generation that starts inside a live child, after its own reload: the parent may be
   * reloading too, so a missing socket is retried for the reconnect grace period while the parent lives.
   * Any final failure fires the disconnect handlers, so the child never runs on without a parent link.
   */
  async connect(timeoutMs = 5_000, options: { retry?: boolean } = {}): Promise<void> {
    if (this.socket || this.state === "closed") return;
    try {
      // The hello_ack handler entered "connected" and sent the queued frames, or "parentReloading" follows.
      await this.open(timeoutMs);
      return;
    } catch (error) {
      if (!options.retry || !this.reconnect || isFinalBridgeError(error) || !this.reconnect.canReconnect()) { this.finalDisconnect(); throw error; }
    }
    this.state = "reconnecting";
    await this.reconnectLoop();
    // Authenticated is success: a parent that is reloading again announces it right after hello_ack.
    if (!this.authenticated) throw new Error("BRIDGE_DISCONNECTED: parent bridge did not come back");
  }

  private async open(timeoutMs: number): Promise<void> {
    const socket = connect(this.path);
    this.socket = socket;
    const decoder = createBridgeDecoder((message) => {
      if (message.type === "error") this.failHello(new Error(`${message.code}: ${message.message}`));
      if (message.type === "hello_ack") {
        if (message.connectionId !== this.connectionId) { this.failHello(new Error("BRIDGE_GENERATION_MISMATCH")); socket.destroy(); return; }
        // Enter the connected state here, synchronously: a parent_reloading in the same read must find it.
        // Frames carried over (a previous generation's, or queued while reconnecting) go out now, before
        // anything this read still holds can make a handler write a newer frame directly.
        if (this.state !== "closed") { this.state = "connected"; this.flushOutbound(); }
        const finish = this.pendingHello.get("hello");
        if (finish) { this.pendingHello.delete("hello"); finish(); }
      }
      if (message.type === "parent_reloading") {
        // Acknowledge only a state actually entered: from here every outbound frame queues.
        if (this.state !== "connected" && this.state !== "parentReloading") return;
        this.state = "parentReloading";
        socket.write(encodeBridgeMessage({ type: "parent_reloading_ack" }));
        return;
      }
      if (message.type === "reloading_ack") { this.reloadAck?.(); return; }
      for (const handler of this.handlers) handler(message);
    }, (_line, error) => { this.failHello(error); socket.destroy(); });
    socket.on("data", (chunk) => decoder.push(chunk));
    socket.on("end", () => decoder.end());
    socket.on("error", (error) => this.failHello(error));
    socket.on("close", () => {
      this.failHello(new Error("BRIDGE_CLOSED: connection closed before handshake"));
      if (this.socket !== socket) return;
      this.socket = undefined;
      this.onSocketClosed();
    });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => this.failHello(new Error("BRIDGE_HELLO_TIMEOUT: bridge hello timeout")), timeoutMs);
      this.pendingHello.set("hello", (error) => {
        clearTimeout(timer);
        if (error) { if (this.socket === socket) this.socket = undefined; socket.destroy(); reject(error); } else resolve();
      });
      socket.write(encodeBridgeMessage({ type: "hello", agentId: this.agentId, token: this.token, connectionId: this.connectionId, protocol: BRIDGE_PROTOCOL_VERSION }));
    });
  }

  private onSocketClosed(): void {
    if (this.state === "parentReloading" && this.reconnect?.canReconnect()) {
      this.state = "reconnecting";
      void this.reconnectLoop();
      return;
    }
    if (this.state === "reconnecting") return; // a failed attempt inside the loop
    this.finalDisconnect();
  }

  private async reconnectLoop(): Promise<void> {
    const options = this.reconnect!;
    const deadline = Date.now() + (options.graceMs ?? BRIDGE_RECONNECT_GRACE_MS);
    let delay = options.initialDelayMs ?? 50;
    while (this.state === "reconnecting" && Date.now() < deadline && options.canReconnect()) {
      await new Promise((resolve) => setTimeout(resolve, delay));
      if (this.state !== "reconnecting") return;
      try {
        await this.open(Math.max(100, Math.min(5_000, deadline - Date.now())));
      } catch (error) {
        // Refused credentials or protocol will not get better by retrying.
        if (isFinalBridgeError(error)) break;
        delay = Math.min(500, delay * 2);
        continue;
      }
      return;
    }
    if (this.state === "reconnecting") this.finalDisconnect();
  }

  private finalDisconnect(): void {
    if (this.state === "closed") return;
    this.state = "closed";
    this.outbound = [];
    for (const handler of this.disconnectHandlers) handler();
  }

  private flushOutbound(): void {
    const queued = this.outbound;
    this.outbound = [];
    for (const message of queued) this.socket?.write(encodeBridgeMessage(message));
  }

  /**
   * Child reload: hand the frames queued for the parent (while it reloads) to this session's next
   * generation as plain data, instead of losing them when this generation closes its link.
   */
  takeOutbound(): BridgeMessage[] {
    const queued = this.outbound;
    this.outbound = [];
    return queued;
  }

  /** Before connect: frames a previous generation queued; they go out first, ahead of anything newer. */
  preloadOutbound(frames: readonly BridgeMessage[]): void {
    this.outbound.unshift(...frames);
  }

  /** Connected, or connected to a parent that announced its reload. */
  private get authenticated(): boolean { return this.state === "connected" || this.state === "parentReloading"; }

  send(message: BridgeMessage): void {
    // A reply completes a request the current parent generation is still waiting on, and that generation's
    // quiesce waits for it: it goes out while the link is open. Frames that start work or report a read
    // wait for the next generation.
    if (this.state === "parentReloading" && REPLY_FRAMES.has(message.type) && this.socket && !this.socket.destroyed) {
      this.socket.write(encodeBridgeMessage(message));
      return;
    }
    if (this.state === "parentReloading" || this.state === "reconnecting" || (this.state === "idle" && this.outbound.length)) {
      if (this.outbound.length >= BRIDGE_RECONNECT_QUEUE_MAX) throw new Error("BRIDGE_RECONNECT_QUEUE_FULL: parent is reloading");
      this.outbound.push(message);
      return;
    }
    if (!this.socket || this.socket.destroyed) throw new Error("BRIDGE_DISCONNECTED: bridge is not connected");
    this.socket.write(encodeBridgeMessage(message));
  }

  /**
   * Child reload: ask the parent to hold frames for this Agent. Resolves true once every frame the parent
   * sent earlier has been read, so closing the socket afterwards loses nothing.
   */
  async beginSelfReload(timeoutMs = 2_000): Promise<boolean> {
    if (this.state !== "connected" || !this.socket) return false;
    const acked = new Promise<boolean>((resolve) => { this.reloadAck = () => resolve(true); });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      this.socket.write(encodeBridgeMessage({ type: "reloading" }));
      const ok = await Promise.race([acked, new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); })]);
      // The parent may hold frames once our request arrives, even if its ack came too late for us.
      if (!ok) this.cancelSelfReload();
      return ok;
    } finally { clearTimeout(timer); this.reloadAck = undefined; }
  }

  /** Resolves true once connected (for example after a parent reload); false when closed or out of time. */
  async waitUntilConnected(timeoutMs = BRIDGE_RECONNECT_GRACE_MS): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (this.state !== "connected") {
      if (this.state === "closed" || Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return true;
  }

  /** The reload did not happen; release the frames the parent held. */
  cancelSelfReload(): void {
    if (this.state === "connected") this.socket?.write(encodeBridgeMessage({ type: "reload_cancelled" }));
  }

  close(): void {
    const socket = this.socket;
    this.socket = undefined;
    socket?.end();
    this.finalDisconnect();
  }

  private failHello(error: Error): void {
    const finish = this.pendingHello.get("hello");
    if (finish) { this.pendingHello.delete("hello"); finish(error); }
  }
}
