import { apiFetch } from "@/lib/api-client";

// Bind every poll and mutation to the organization that rendered this page.
// A session in another tab can change before the user saves a draft here.
export function studioFetch(orgId: string, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("X-Switchyard-Call-Org", orgId);
  return apiFetch("/api/call-agent/" + path, {
    ...init, headers, cache: "no-store", mode: "same-origin", redirect: "error",
  });
}
