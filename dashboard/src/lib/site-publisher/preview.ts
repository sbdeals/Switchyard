import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import { assertPublicUrl, publicAddresses } from "@/lib/platform/network";
import { PublisherError, validId } from "./validation";

type Binding = { appId: string; domainId: string; url: string; deploymentId: string };
const invalid = () => new PublisherError("This preview has expired or is unavailable.", 404);

function signature(scope: string, binding: Binding, expiresAt: number) {
  const key = process.env.SWITCHYARD_SESSION_SECRET;
  if (!key) throw new PublisherError("Preview signing is unavailable.", 503);
  const { appId, domainId, url, deploymentId } = binding;
  return createHmac("sha256", key)
    .update(JSON.stringify(["publisher-preview-v1", scope, appId, domainId, url, deploymentId, expiresAt]))
    .digest("hex");
}

export async function signPreview(scope: string, binding: Binding, minutes: number, now = Date.now()) {
  const expiresAt = now + minutes * 60_000;
  const { appId, domainId, url } = binding;
  if (!validId(appId) || !validId(domainId) || !Number.isInteger(minutes) || minutes < 1 || minutes > 1440) throw invalid();
  await checkPublic(url);
  const token = [appId, domainId, expiresAt, signature(scope, binding, expiresAt)].join(".");
  return { url: `/api/site-publisher/preview?token=${token}`, expiresAt };
}

// Recheck current access, latest release and the exact target. Newly assigned
// domains or a replacement release invalidate outstanding signed links.
export async function verifyPreview(
  scope: string,
  token: string,
  resolve: (appId: string, domainId: string) => Binding | undefined | Promise<Binding | undefined>,
  now?: number,
) {
  const parts = token.split(".");
  const [appId, domainId, expiry, mac] = parts;
  if (parts.length !== 4 || !validId(appId) || !validId(domainId) || !/^\d{13}$/.test(expiry) || !/^[0-9a-f]{64}$/.test(mac)) throw invalid();
  const expiresAt = Number(expiry);
  const started = now ?? Date.now();
  if (expiresAt <= started || expiresAt > started + 86_400_000) throw invalid();
  const binding = await resolve(appId, domainId);
  if (!binding || binding.appId !== appId || binding.domainId !== domainId ||
    !timingSafeEqual(Buffer.from(mac), Buffer.from(signature(scope, binding, expiresAt)))) throw invalid();
  await checkPublic(binding.url);
  // Workspace and DNS reads can outlast the remaining lifetime of a link.
  if (expiresAt <= (now ?? Date.now())) throw invalid();
  return binding.url;
}

async function checkPublic(url: string) {
  try {
    await publicAddresses(assertPublicUrl(url).hostname);
  } catch {
    throw invalid();
  }
}
