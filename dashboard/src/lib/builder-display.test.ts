import { describe, expect, it } from "vitest";
import { getBuilderLabel, hasAutomaticBuilder } from "./builder-display";

describe("builder provenance labels", () => {
  it("labels a detected Dockerfile", () => {
    expect(getBuilderLabel({
      buildType: "dockerfile",
      builderSelection: { mode: "auto", buildType: "dockerfile", status: "found" },
    })).toBe("Dockerfile (auto-detected)");
  });

  it("labels the default when no Dockerfile was found", () => {
    expect(getBuilderLabel({
      buildType: "nixpacks",
      builderSelection: { mode: "auto", buildType: "nixpacks", status: "absent" },
    })).toBe("Nixpacks (auto)");
  });

  it("shows a detection failure with its reason", () => {
    expect(getBuilderLabel({
      buildType: "nixpacks",
      builderSelection: { mode: "auto", buildType: "nixpacks", status: "failed", reason: "Repository request timed out" },
    })).toBe("Nixpacks (auto) - Dockerfile detection failed: Repository request timed out");
  });

  it("shows the default-branch fallback even when Dockerfile detection succeeded", () => {
    expect(getBuilderLabel({
      buildType: "dockerfile",
      builderSelection: { mode: "auto", buildType: "dockerfile", status: "found", defaultBranchError: "HEAD has no branch symref" },
    })).toBe("Dockerfile (auto-detected) - Default branch resolution failed: HEAD has no branch symref; using main.");
  });

  it("shows both failures and redacts default-branch error details", () => {
    const label = getBuilderLabel({
      buildType: "nixpacks",
      builderSelection: {
        mode: "auto", buildType: "nixpacks", status: "failed", reason: "repository branch was not found",
        defaultBranchError: "Request to https://alice:private-password@example.com/repo?token=private-token failed",
      },
    });
    expect(label).toContain("Dockerfile detection failed: repository branch was not found");
    expect(label).toContain("Default branch resolution failed:");
    expect(label).toContain("using main.");
    expect(label).not.toContain("private-password");
    expect(label).not.toContain("private-token");
  });

  it("redacts error credentials and bounds displayed reasons", () => {
    const label = getBuilderLabel({
      buildType: "nixpacks",
      builderSelection: {
        mode: "auto", buildType: "nixpacks", status: "failed",
        reason: `Request to https://alice:private-password@example.com/repo?token=private-token failed\n${"x".repeat(500)}`,
      },
    });
    expect(label).not.toContain("private-password");
    expect(label).not.toContain("private-token");
    expect(label).not.toContain("\n");
    expect(label.length).toBeLessThanOrEqual(300);
  });

  it.each(["nixpacks", "dockerfile", "railpack"] as const)("labels an explicit %s choice", (buildType) => {
    const app = { buildType, builderSelection: { mode: "chosen" as const, buildType } };
    expect(getBuilderLabel(app)).toMatch(/ \(chosen\)$/);
    expect(hasAutomaticBuilder(app)).toBe(false);
  });

  it("conservatively treats legacy apps and stale metadata as chosen", () => {
    expect(getBuilderLabel({ buildType: "dockerfile" })).toBe("Dockerfile (chosen)");
    expect(getBuilderLabel({
      buildType: "railpack",
      builderSelection: { mode: "auto", buildType: "nixpacks", status: "failed", reason: "stale reason" },
    })).toBe("Railpack (chosen)");
  });

  it("preserves a missing builder and provides a fallback failure reason", () => {
    expect(getBuilderLabel({ buildType: null })).toBe("—");
    expect(getBuilderLabel({
      buildType: "nixpacks",
      builderSelection: { mode: "auto", buildType: "nixpacks", status: "failed" },
    })).toContain("Dockerfile detection failed: unknown error");
  });
});
