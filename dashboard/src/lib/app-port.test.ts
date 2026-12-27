import { describe, expect, it } from "vitest";
import { parseAppPort, resolveAppPort } from "./app-port";

describe("parseAppPort", () => {
  it.each([undefined, null, "", "  "])("accepts an omitted port (%j)", (port) => {
    expect(parseAppPort(port)).toBeUndefined();
  });

  it.each([[1, 1], [65535, 65535], [" 5006 ", 5006], ["080", 80]])("parses %j", (input, port) => {
    expect(parseAppPort(input)).toBe(port);
  });

  it.each([0, -1, 65536, 1.5, NaN, Infinity, "abc", "1e3", "+80", "80/tcp"])("rejects invalid explicit port %j", (port) => {
    expect(() => parseAppPort(port)).toThrow("Port must be a whole number between 1 and 65535.");
  });
});

describe("resolveAppPort", () => {
  it("prioritizes an explicit port over env, EXPOSE, and image defaults", () => {
    expect(resolveAppPort({ port: 5006, env: "PORT=8080", exposedPorts: ["8000/tcp"], image: "nginx" })).toBe(5006);
  });

  it("rejects an invalid explicit port instead of silently applying a fallback", () => {
    expect(() => resolveAppPort({ port: "bad", env: "PORT=5006" })).toThrow("Port must be a whole number");
  });

  it.each([
    "PORT=5006", "export PORT=5006", " PORT = 5006 # user port", "PORT: 5006",
    'PORT="5006"', "PORT='5006'", "PORT=`5006`", "PORT=5006 # Switchyard-provided PORT (managed:5006)",
  ])("uses dotenv PORT before EXPOSE or image defaults: %s", (env) => {
    expect(resolveAppPort({ env, exposedPorts: ["80/tcp"], image: "nginx" })).toBe(5006);
  });

  it.each(["\n", "\r\n", "\r"])("honors dotenv's final PORT assignment with %j line endings", (newline) => {
    expect(resolveAppPort({ env: `PORT=3000${newline}KEY=kept${newline}PORT=5006` })).toBe(5006);
    expect(resolveAppPort({ env: `PORT=5006${newline}PORT=invalid`, exposedPorts: ["8080/tcp"] })).toBe(8080);
  });

  it.each(['"', "'", "`"])("ignores PORT text inside multiline %s values", (quote) => {
    const multiline = `DESCRIPTION=${quote}first line\nPORT=5006\nlast line${quote}`;
    expect(resolveAppPort({ env: multiline })).toBe(3000);
    expect(resolveAppPort({ env: `${multiline}\nPORT=8080` })).toBe(8080);
  });

  it.each([
    "# PORT=5006", "OTHER_PORT=5006", "PORT_SUFFIX=5006", "NOTPORT=5006", 'DESCRIPTION="PORT=5006"',
    "PORT=", "PORT=invalid", "PORT=0", "PORT=65536", "PORT=1e3", "PORT=1.5",
    "PORT=${APP_PORT}", "PORT=${{project.APP_PORT}}",
  ])("does not infer a valid port from %s", (env) => {
    expect(resolveAppPort({ env, exposedPorts: ["8080/tcp"] })).toBe(8080);
  });

  it("selects the lowest valid exposed TCP port deterministically", () => {
    expect(resolveAppPort({ image: "nginx", exposedPorts: ["8080/tcp", "53/udp", "443/tcp", "3000/tcp"] })).toBe(443);
    expect(resolveAppPort({ exposedPorts: ["3000/tcp", "443/tcp", "8080/tcp"] })).toBe(443);
  });

  it.each([
    ["Gitea", ["22/tcp", "3000/tcp"], 3000],
    ["GitLab", ["22/tcp", "80/tcp", "443/tcp"], 80],
    ["Pi-hole", ["53/tcp", "53/udp", "80/tcp", "443/tcp"], 80],
    ["an image without any other", ["25/tcp", "587/tcp"], 25],
  ])("skips the ports of SSH, DNS and mail for a link: %s", (_, exposedPorts, port) => {
    expect(resolveAppPort({ image: "example/app", exposedPorts })).toBe(port);
  });

  it.each([
    // The ports that these images declare in their registries.
    ["mailhog/mailhog", ["1025/tcp", "8025/tcp"], 8025],
    ["axllent/mailpit:v1.20", ["1025/tcp", "1110/tcp", "8025/tcp"], 8025],
    ["ghcr.io/axllent/mailpit:latest", ["1025/tcp", "1110/tcp", "8025/tcp"], 8025],
    ["portainer/portainer", ["8000/tcp", "9000/tcp", "9443/tcp"], 9000],
    ["portainer/portainer-ce:lts", ["8000/tcp", "9000/tcp", "9443/tcp"], 9000],
    [`registry.example:5000/portainer/portainer-ee@sha256:${"a".repeat(64)}`, ["8000/tcp", "9000/tcp", "9443/tcp"], 9000],
    ["rabbitmq:4-management", ["4369/tcp", "5671/tcp", "5672/tcp", "15671/tcp", "15672/tcp", "15691/tcp", "15692/tcp", "25672/tcp"], 15672],
  ])("takes the port of the web page for %s", (image, exposedPorts, port) => {
    expect(resolveAppPort({ image, exposedPorts })).toBe(port);
    expect(resolveAppPort({ image, exposedPorts, env: "PORT=5006" })).toBe(5006);
  });

  it.each([
    ["rabbitmq:4", ["4369/tcp", "5671/tcp", "5672/tcp", "15691/tcp", "15692/tcp", "25672/tcp"], 4369],
    ["example/mailhog-exporter", ["1025/tcp", "8025/tcp"], 1025],
    ["example/portainer", ["8000/tcp"], 8000],
  ])("keeps the lowest port if %s has no known web page", (image, exposedPorts, port) => {
    expect(resolveAppPort({ image, exposedPorts })).toBe(port);
  });

  it("ignores malformed, UDP, and out-of-range exposed ports", () => {
    expect(resolveAppPort({ exposedPorts: ["0/tcp", "65536/tcp", "80/udp", "8000", "1e3/tcp", "80/HTTP"] })).toBe(3000);
  });

  it.each([
    "nginx", "nginx:alpine", "httpd:2.4", "docker.io/library/nginx:alpine", "index.docker.io/httpd",
    `nginx@sha256:${"a".repeat(64)}`,
  ])("keeps the HTTP default for %s", (image) => {
    expect(resolveAppPort({ image })).toBe(80);
  });

  it.each(["traefik/whoami", "custom/image:latest", "registry.example:5000/team/image"])("falls back to HTTP for a Docker image without EXPOSE: %s", (image) => {
    expect(resolveAppPort({ image, exposedPorts: [] })).toBe(80);
  });

  it.each([undefined, null, "", "  "])("keeps port 3000 for a repository build (%j)", (image) => {
    expect(resolveAppPort({ image })).toBe(3000);
  });
});
