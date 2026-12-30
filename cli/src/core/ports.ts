import net from "node:net";

/**
 * Can we bind this port? Binding 0.0.0.0 alone doesn't tell: Windows and macOS
 * allow it next to a program that only listens on localhost, and no system
 * notices one that only uses IPv6.
 */
export async function portFree(port: number): Promise<boolean> {
  for (const host of ["0.0.0.0", "127.0.0.1", "::", "::1"]) {
    if (!(await canListen(port, host))) return false;
  }
  return true;
}

/** Bind errors that mean this address is not in use on this computer. */
export function listenErrorMeansFree(code: string | undefined, platform: NodeJS.Platform = process.platform): boolean {
  return code === "EAFNOSUPPORT" || code === "EADDRNOTAVAIL" || // This computer doesn't use IPv6.
    (platform === "linux" && code === "EACCES"); // Without root, low ports are refused even when they're free.
}

function canListen(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once("error", ({ code }: NodeJS.ErrnoException) => resolve(listenErrorMeansFree(code)));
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
