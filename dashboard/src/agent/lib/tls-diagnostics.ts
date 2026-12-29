import "server-only";
import type { PeerCertificate, TLSSocket } from "node:tls";

export function certificateError(error: unknown): boolean {
  const code = error && typeof error === "object" && "code" in error ? error.code : null;
  return typeof code === "string" && (code.includes("CERT") || code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE");
}

/**
 * Node destroys the socket before reporting a rejected certificate. Capture
 * only the presented leaf at handshake time, before Node's verification
 * listener. This internal event might be absent on a future Node version.
 * Verification still runs normally and a missing leaf leaves the error intact.
 */
export function observeCertificate(socket: TLSSocket, save: (certificate: PeerCertificate) => void): void {
  socket.prependOnceListener("secure", () => {
    const peer = socket.getPeerCertificate();
    if (peer?.raw) save(peer);
  });
}
