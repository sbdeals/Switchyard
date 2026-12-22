import { describe, expect, it, vi } from "vitest";
import { redactDeploymentRuntimeLines } from "./deployment-runtime-redaction";
import { createErrorRedactor } from "./error-redaction";
import { parseDockerLogLines } from "./log-export";

vi.mock("./error-redaction", { spy: true });

const records = (texts: string[]) => texts.map((text, ts) => ({ ts, text }));

describe("runtime log redaction", () => {
  it("redacts multiline PEM bodies and preserves record timestamps", () => {
    const lines = records([
      "server started", "-----BEGIN RSA PRIVATE KEY-----", "unknown-secret-body", "another-secret-line", "-----END RSA PRIVATE KEY-----", "request complete",
    ]);
    const redacted = redactDeploymentRuntimeLines(lines, []);
    expect(redacted.map((line) => line.ts)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(redacted[0].text).toBe("server started");
    expect(redacted[5].text).toBe("request complete");
    expect(JSON.stringify(redacted)).not.toMatch(/unknown-secret|another-secret/);
  });

  it("redacts a leading partial key when the bounded tail only includes its END", () => {
    const redacted = redactDeploymentRuntimeLines(records([
      "cropped-key-body", "more-key-body", "-----END PRIVATE KEY-----", "request complete",
    ]), []);
    expect(JSON.stringify(redacted)).not.toContain("key-body");
    expect(redacted.at(-1)?.text).toBe("request complete");
  });

  it("keeps masking an incomplete key through the end of the bounded output", () => {
    const redacted = redactDeploymentRuntimeLines(records([
      "-----BEGIN \u001b[31mPRIVATE\u001b[0m KEY-----", "private-body-with-no-end",
    ]), []);
    expect(JSON.stringify(redacted)).not.toContain("private-body");
  });

  it("reuses known-value and structural redaction for ordinary records", () => {
    const redacted = redactDeploymentRuntimeLines(records([
      "known-\u001b[31msecret-value", "Authorization: Bearer unknown-token", 'ERROR {"password":"unknown-password"}',
    ]), ["known-secret-value"]);
    expect(JSON.stringify(redacted)).not.toMatch(/known-secret|unknown-token|unknown-password/);
    expect(redacted[2].severity).toBe("error");
  });

  it("reuses known-value redaction for a line that Docker delivered in pieces", () => {
    const time = "2026-10-26T12:34:56.123456789Z";
    const lines = parseDockerLogLines(Buffer.from(`${time} ${"x".repeat(16 * 1024 - 5)}known${time} -secret end\n`));
    expect(redactDeploymentRuntimeLines(lines, ["known-secret"]).map((line) => line.text))
      .toEqual([`${"x".repeat(16 * 1024 - 5)}*** end`]);
  });

  it("prepares the known values once for all lines", () => {
    vi.mocked(createErrorRedactor).mockClear();
    const redacted = redactDeploymentRuntimeLines(records(["first known-secret", "second known-secret", "third"]), ["known-secret"]);
    expect(redacted.map((line) => line.text)).toEqual(["first ***", "second ***", "third"]);
    expect(createErrorRedactor).toHaveBeenCalledTimes(1);
  });
});
