// Shared by API callers and Server Actions. Keep editors mounted on expiry.
let expired = false;
let dismissed = false;
const listeners = new Set<() => void>();

export const isSessionExpired = () => expired;

/** For actions, and with false whenever the session worked. */
export function setSessionExpired(value: boolean): void {
  dismissed = false;
  if (expired === value) return;
  expired = value;
  for (const listener of listeners) listener();
}

/** For background refreshes: they don't bring a dismissed notice back. */
export function noticeSessionExpired(): void {
  if (!dismissed) setSessionExpired(true);
}

export function dismissSessionExpiry(): void {
  setSessionExpired(false);
  dismissed = true;
}

export function subscribeSessionExpiry(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
