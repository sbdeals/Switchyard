import net from "node:net";

/**
 * Can we bind this port? Binding 0.0.0.0 collides with anything already
 * listening on the port for any interface, which is the conflict we care
 * about for published container ports.
 */
export function portFree(port: number, host = "0.0.0.0"): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    // Without root, Linux refuses low ports even when nobody uses them.
    srv.once("error", (error: NodeJS.ErrnoException) => resolve(process.platform === "linux" && error.code === "EACCES"));
    srv.listen({ port, host, exclusive: true }, () => {
      srv.close(() => resolve(true));
    });
  });
}

/** First free port at or above `start` (scans up to 100 candidates), other than `except`. */
export async function nextFreePort(start: number, except?: number): Promise<number | null> {
  for (let p = start; p < start + 100 && p <= 65535; p++) {
    if (p !== except && (await portFree(p))) return p;
  }
  return null;
}
