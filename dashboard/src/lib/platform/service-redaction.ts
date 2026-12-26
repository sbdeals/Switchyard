import "server-only";
import type { Service } from "@/lib/dokploy";
import { serviceLogSecrets, storedServiceDetail } from "@/lib/deployment-log-secrets";
import { secretFragments } from "@/lib/context-graph/secret-fragments";
import { createTextRedactor } from "@/lib/error-redaction";
import { isSecretLogKey } from "@/lib/log-secret-policy";
import { parseVariables } from "@/lib/shared-variables";

const privateField = (key: string) => isSecretLogKey(key) || /cookie|session/i.test(key);

export function serviceRedactor(service: Service) {
  // Use the server-only detail too. Client-facing environment text may contain
  // references or masks in place of the values used in a build or deployment.
  const detail = storedServiceDetail(service);
  const secrets = serviceLogSecrets(service, "context-graph");
  for (const [key, value] of Object.entries(detail ?? {})) {
    if (typeof value === "string" && privateField(key)) secrets.push(value);
  }
  // Preserve short and numeric credentials, including duplicate declarations.
  for (const source of [service.env, detail?.env, detail?.buildArgs, detail?.environment?.env, detail?.environment?.project?.env]) {
    for (const { key, value } of parseVariables(source ?? "")) {
      if (privateField(key)) secrets.push(value);
    }
  }
  if (service.kind === "database" && service.databasePassword) secrets.push(service.databasePassword);
  return createTextRedactor([...secretFragments(secrets)], "");
}
