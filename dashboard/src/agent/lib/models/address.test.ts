import { describe, expect, it } from "vitest";
import { hostOf, isAllowedAddress, ownAddress } from "./address";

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

  it("knows what may be talked to, also after a name was looked up", () => {
    for (const ok of ["192.168.1.2", "10.0.0.5", "100.64.0.7", "8.8.8.8", "fd12::1", "2606:4700::1111"]) expect(isAllowedAddress(ok), ok).toBe(true);
    for (const no of ["169.254.169.254", "0.0.0.0", "100.100.100.200", "fe80::1", "fd00:ec2::254", "::ffff:10.0.0.1", "64:ff9b::a9fe:a9fe", "::", "ff02::1", "fe80::1%eth0", "nas"]) expect(isAllowedAddress(no), no).toBe(false);
  });

  it("is shown to the owner without the rest", () => {
    expect(hostOf("http://192.168.1.20:11434/v1")).toBe("192.168.1.20:11434");
  });
});
