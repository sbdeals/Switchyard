import { containsSwitchyardCredential } from "../../credential-pattern";
import { entryLogSecrets, isSecretLogKey } from "../../log-secret-policy";

/** Share the same check before sending a direct tool request and before applying it. */
export function isPrivateVariable(name: string, value: string): boolean {
  if (/^\$\{\{[\w.-]+\}\}$/.test(value)) return false;
  return isSecretLogKey(name) || entryLogSecrets([[name, value]]).length > 0 || containsSwitchyardCredential(value)
    || /-----BEGIN |\$\{\{switchyard-ai-|:\/\/[^\s/]*:[^\s/]*@/i.test(value);
}
