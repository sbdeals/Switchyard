// Shared by the Work tab and the CLI. Portable links are always paths under
// the signed-in dashboard origin. A worker address is never a fallback.
export function appLink(job: { id: string; kind: string; portable?: boolean; url?: string }) {
  if (job.kind !== "app" || !job.url) return;
  if (job.portable) {
    if (/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(job.id) &&
        job.url === "/devices/apps/" + job.id) return job.url;
    return;
  }

  // Only the direct private addresses issued by the legacy preview service.
  if (!/^http:\/\/(?:\d{1,3}\.){3}\d{1,3}:\d{4,5}$/.test(job.url) || !URL.canParse(job.url)) return;
  const url = new URL(job.url);
  if (url.origin !== job.url || Number(url.port) < 1024) return;
  const [a, b = 0] = url.hostname.split(".").map(Number);
  if (url.hostname === "127.0.0.1" || a === 10 || (a === 192 && b === 168) ||
      (a === 172 && b >= 16 && b < 32) || (a === 100 && b >= 64 && b < 128)) return job.url;
}
