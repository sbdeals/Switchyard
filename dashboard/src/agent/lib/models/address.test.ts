import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hostOf, isAllowedAddress, ownAddress } from "./address";

beforeEach(() => {
  vi.stubEnv("SWITCHYARD_HOST_IP", undefined);
  vi.stubEnv("SWITCHYARD_COMPUTER_MEMORY", undefined);
  vi.stubEnv("SWITCHYARD_MODEL_HOST", undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("an address of one's own", () => {
  it.each([
    ["http://192.168.1.20:11434", "http://192.168.1.20:11434/v1"],
    ["http://192.168.1.20:11434/", "http://192.168.1.20:11434/v1"],
    ["http://192.168.1.20:11434/v1/", "http://192.168.1.20:11434/v1"],
    ["  https://llm.example.com/api/v1  ", "https://llm.example.com/api/v1"],
    ["https://llm.example.com/v1beta/openai", "https://llm.example.com/v1beta/openai"],
    ["nas.local:8080", "http://nas.local:8080/v1"],
    ["https://llm.example.com/v1/chat/completions", "https://llm.example.com/v1"],
    ["http://[fd12::1]:8080", "http://[fd12::1]:8080/v1"],
  ])("%s", (typed, meant) => expect(ownAddress(typed)).toBe(meant));

  it.each([
    "", "ftp://nas.local", "http://user:secret@nas.local", "https://nas.local/?key=abc", "https://nas.local/#x", "http://nas.local/../admin",
    "http://169.254.169.254", "http://metadata.google.internal", "http://metadata", "http://0.0.0.0", "http://100.100.100.200", "http://[fe80::1]", "http://[::ffff:169.254.169.254]",
    "http://2852039166", "http://0x7f.1", "http://nas_1.local", "http://224.0.0.1", "javascript:alert(1)", "http://a b.local", `http://${"a".repeat(3000)}.local`,
  ])("refuses %s", (typed) => expect(() => ownAddress(typed)).toThrow());

  it("explains what this computer's own name means from here", () => {
    for (const typed of ["http://localhost:11434", "http://127.0.0.1:1234/v1"]) expect(() => ownAddress(typed)).toThrow(/this computer's address in your home network/);
  });

  it("accepts exact loopback addresses for an owner running the dashboard directly", () => {
    expect(ownAddress("http://localhost:1234/v1/", true)).toBe("http://127.0.0.1:1234/v1");
    expect(ownAddress("127.0.0.1:11434", true)).toBe("http://127.0.0.1:11434/v1");
    expect(ownAddress("http://[::1]:8080", true)).toBe("http://[::1]:8080/v1");
  });

  it("maps owner loopback to host.docker.internal on Windows Docker Desktop and Mac Docker Desktop (Electron)", () => {
    vi.stubEnv("SWITCHYARD_COMPUTER_MEMORY", "8589934592");
    for (const host of ["localhost", "127.0.0.1", "[::1]", "host.docker.internal"]) {
      const typed = `http://${host}:1234/v1/`;
      expect(ownAddress(typed, true)).toBe("http://host.docker.internal:1234/v1");
      expect(() => ownAddress(typed)).toThrow();
    }
    expect(() => ownAddress("host.lima.internal:1234", true)).toThrow();
  });

  it("uses the Mac host alias only on Colima", () => {
    vi.stubEnv("SWITCHYARD_COMPUTER_MEMORY", "8589934592");
    vi.stubEnv("SWITCHYARD_MODEL_HOST", "untrusted.example");
    expect(ownAddress("localhost:1234", true)).toBe("http://host.docker.internal:1234/v1");
    expect(() => ownAddress("host.lima.internal:1234", true)).toThrow();
    vi.stubEnv("SWITCHYARD_MODEL_HOST", "host.lima.internal");
    expect(isAllowedAddress("192.168.5.2", "host.lima.internal")).toBe(true);
    for (const host of ["localhost", "127.0.0.1", "[::1]", "host.docker.internal", "host.lima.internal"]) {
      const typed = `http://${host}:1234/v1/`;
      expect(ownAddress(typed, true)).toBe("http://host.lima.internal:1234/v1");
      expect(() => ownAddress(typed)).toThrow();
    }
  });

  it("refuses loopback even with allowLocal on a Linux server with SWITCHYARD_HOST_IP", () => {
    vi.stubGlobal("process", Object.create(process, { platform: { value: "linux" } }));
    vi.stubEnv("SWITCHYARD_HOST_IP", "192.0.2.5");
    for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
      expect(() => ownAddress(`http://${host}:11434`, true)).toThrow(/this computer's address in your home network/);
    }
  });

  it("refuses alternate loopback spellings, credentials and metadata even for an owner on Colima", () => {
    vi.stubEnv("SWITCHYARD_MODEL_HOST", "host.lima.internal");
    for (const host of ["127.1", "127.0.0.2", "2130706433", "0x7f.1", "[::ffff:127.0.0.1]", "localhost.", "other.localhost",
      "user@localhost", "user@host.lima.internal", "metadata.google.internal", "169.254.169.254", "100.100.100.200", "[fd00:ec2::254]", "[fe80::1]"]) {
      expect(() => ownAddress(`http://${host}:1234`, true), host).toThrow();
    }
  });

  it("knows what may be talked to, also after a name was looked up", () => {
    for (const ok of ["192.168.1.2", "10.0.0.5", "100.64.0.7", "8.8.8.8", "fd12::1", "2606:4700::1111"]) expect(isAllowedAddress(ok), ok).toBe(true);
    for (const no of ["169.254.169.254", "0.0.0.0", "100.100.100.200", "fe80::1", "fd00:ec2::254", "::ffff:10.0.0.1", "64:ff9b::a9fe:a9fe", "::", "ff02::1", "fe80::1%eth0", "nas"]) expect(isAllowedAddress(no), no).toBe(false);
  });

  it("is shown to the owner without the rest", () => {
    expect(hostOf("http://192.168.1.20:11434/v1")).toBe("192.168.1.20:11434");
  });
});
