import { parseAnsi } from "./ansi";
import { redactDeploymentLog } from "./deployment-log-redaction";
import { createErrorRedactor } from "./error-redaction";
import { runtimeLogSeverity, type DeploymentRuntimeLine } from "./deployment-runtime-logs";
import type { ExportLogLine } from "./log-export";

/** Preserve timestamps while suppressing multiline PEM records across log lines. */
export function redactDeploymentRuntimeLines(
  lines: readonly ExportLogLine[],
  secrets: readonly string[],
): DeploymentRuntimeLine[] {
  let privateKey = false;
  let boundary = 0;
  const redacted: DeploymentRuntimeLine[] = [];
  const hidden = "[private key redacted]";
  const redact = createErrorRedactor(secrets, "");
  for (const line of lines) {
    const plain = parseAnsi(line.text).text;
    const begins = /-----BEGIN [^-\r\n]*PRIVATE KEY-----/.test(plain);
    const ends = /-----END [^-\r\n]*PRIVATE KEY-----/.test(plain);
    if (ends && !privateKey && !begins) {
      // Docker tail may start inside a key. An unmatched END means everything
      // since the last complete key boundary must be treated as potential body.
      for (let index = boundary; index < redacted.length; index++) {
        redacted[index] = { ...redacted[index], text: hidden, severity: "info" };
      }
    }
    const text = privateKey || begins || ends ? hidden : redactDeploymentLog(line.text, redact);
    redacted.push({ ...line, text, severity: runtimeLogSeverity(text) });
    if (begins) privateKey = true;
    if (ends) { privateKey = false; boundary = redacted.length; }
  }
  return redacted;
}
