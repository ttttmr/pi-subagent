import { connect } from "node:net";
import { join } from "node:path";
import { StrictJsonlDecoder } from "../rpc/line-codec.ts";
import { encodePeerFrame, isPeerFrame, MAX_PEER_LINE_BYTES, PeerTransportError, PEER_REQUEST_TIMEOUT_MS } from "./protocol.ts";
import type { PeerAckFrame, PeerDeliveredFrame, PeerDroppedFrame, PeerInfoResultFrame, PeerMessageFrame, PeerRequestFrame, PeerResponseFrame, PeerResumedFrame, PeerTransport } from "./protocol.ts";
import { PEER_ROOT_SESSION_ID_PATTERN } from "../core/types.ts";
import { isSafePeerSocket } from "./socket-safety.ts";

/** A peer's socket path is its directory plus a validated key; a frame never supplies a path. */
export function peerSocketPath(directory: string, rootSessionId: string): string {
  if (!PEER_ROOT_SESSION_ID_PATTERN.test(rootSessionId)) throw new PeerTransportError("invalid", "rootSessionId is not a valid socket key");
  return join(directory, `${rootSessionId}.sock`);
}

/** One short connection: send one request, read one response, close. No state outlives the call. */
export function peerRequest(socketPath: string, frame: PeerRequestFrame, timeoutMs = PEER_REQUEST_TIMEOUT_MS): Promise<PeerResponseFrame> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    let settled = false;
    // An error before the connection exists means nothing was sent; afterwards the outcome is unknown.
    let connected = false;
    const finish = (error: Error | undefined, value?: PeerResponseFrame) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error); else resolve(value!);
    };
    const timer = setTimeout(() => finish(new PeerTransportError("timeout", `no response within ${timeoutMs}ms`)), timeoutMs);
    const decoder = new StrictJsonlDecoder<unknown>((value) => {
      if (!isPeerFrame(value) || (value.type !== "peer_ack" && value.type !== "peer_info_result")) { finish(new PeerTransportError("invalid", "malformed peer response")); return; }
      finish(undefined, value);
    }, () => finish(new PeerTransportError("invalid", "malformed peer response")), { maxLineBytes: MAX_PEER_LINE_BYTES });
    socket.on("connect", () => { connected = true; socket.write(encodePeerFrame(frame)); });
    socket.on("data", (chunk) => decoder.push(chunk));
    // Once connected the request may have been read, so a close without an answer is not proof of absence.
    socket.on("end", () => { decoder.end(); finish(new PeerTransportError(connected ? "invalid" : "offline", "connection closed without a response")); });
    socket.on("error", (error: NodeJS.ErrnoException) => finish(new PeerTransportError(connected ? "invalid" : "offline", error.code ?? error.message)));
  });
}

/** Production transport: every call is a fresh connection to the peer's own socket. */
export class SocketPeerTransport implements PeerTransport {
  constructor(private readonly directory: string, private readonly timeoutMs = PEER_REQUEST_TIMEOUT_MS) {}
  /**
   * Before a body leaves, confirm the socket is still a real socket of ours and that whatever listens on it is
   * the peer we meant. A cached discovery result only saves a scan: the process behind a socket path can have
   * been replaced since, and a message body cannot be recalled from the wrong process.
   */
  private async verify(peer: { agentId: string; rootSessionId: string }): Promise<void> {
    const path = peerSocketPath(this.directory, peer.rootSessionId);
    if (!isSafePeerSocket(path)) throw new PeerTransportError("offline", "peer socket is missing or not a socket owned by this user");
    const info = await peerInfo(this.directory, peer.rootSessionId, Math.min(1_000, this.timeoutMs));
    if (info.rootSessionId !== peer.rootSessionId || info.agentId !== peer.agentId) throw new PeerTransportError("offline", "the process on this socket is not the intended peer");
  }
  private async ack(peer: { agentId: string; rootSessionId: string }, frame: PeerMessageFrame | PeerDeliveredFrame | PeerDroppedFrame | PeerResumedFrame, verify = true): Promise<PeerAckFrame> {
    if (verify) await this.verify(peer);
    const response = await peerRequest(peerSocketPath(this.directory, peer.rootSessionId), frame, this.timeoutMs);
    if (response.type !== "peer_ack") throw new PeerTransportError("invalid", "expected peer_ack");
    // An answer that names another message is not an answer to this request.
    if (response.messageId !== frame.messageId) throw new PeerTransportError("invalid", "peer_ack names a different message");
    return response;
  }
  message(peer: { agentId: string; rootSessionId: string }, frame: PeerMessageFrame) { return this.ack(peer, frame); }
  // A receipt goes back to a peer that just exchanged messages with us and is matched by the receiver against its own record.
  delivered(peer: { agentId: string; rootSessionId: string }, frame: PeerDeliveredFrame) { return this.ack(peer, frame); }
  dropped(peer: { agentId: string; rootSessionId: string }, frame: PeerDroppedFrame) { return this.ack(peer, frame); }
  // peer_resumed announces the sender's identity; the receiver validates the claimed agentId/rootSessionId
  // against its own outbound records (onPeerResumed), so verify still applies at the transport layer.
  resumed(peer: { agentId: string; rootSessionId: string }, frame: PeerResumedFrame) { return this.ack(peer, frame); }
}

export async function peerInfo(directory: string, rootSessionId: string, timeoutMs = 1_000): Promise<PeerInfoResultFrame> {
  const response = await peerRequest(peerSocketPath(directory, rootSessionId), { type: "peer_info" }, timeoutMs);
  if (response.type !== "peer_info_result") throw new PeerTransportError("invalid", "expected peer_info_result");
  return response;
}
