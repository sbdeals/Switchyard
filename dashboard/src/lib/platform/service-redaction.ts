import "server-only";
import type { Service } from "@/lib/dokploy";
import { serviceLogSecrets } from "@/lib/deployment-log-secrets";
import { createTextRedactor } from "@/lib/error-redaction";
import { isSecretLogKey } from "@/lib/log-secret-policy";
import { parseEnvironment } from "@/lib/validation";

export function serviceRedactor(service: Service) {
  // Log masking deliberately ignores short and numeric strings. A name copied
  // from an explicitly private field must still stay out of exported reports.
  const secrets = serviceLogSecrets(service);
  for (const [key, value] of parseEnvironment(service.env ?? "").variables) {
    if (isSecretLogKey(key) && value) secrets.push(value);
  }
  if (service.kind === "database" && service.databasePassword) secrets.push(service.databasePassword);
  return createTextRedactor(secrets, "");
}
