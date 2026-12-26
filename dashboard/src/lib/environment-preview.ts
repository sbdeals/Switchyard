/** Public preview metadata. The service inventory stays on the server. */
export interface EnvironmentPreview {
  createdAt: string;
  expiresAt?: string;
  label?: string;
}

export const previewLifetimes = [24, 72, 168] as const;
export type PreviewLifetime = typeof previewLifetimes[number];

export function previewLabel(preview?: EnvironmentPreview, now = Date.now()) {
  if (!preview) return "";
  return preview.expiresAt && Date.parse(preview.expiresAt) <= now ? "Expired" : "Preview";
}

export function previewDuration(hours?: PreviewLifetime) {
  return hours === undefined ? "No expiry" : hours === 168 ? "7 days" : `${hours} hours`;
}
