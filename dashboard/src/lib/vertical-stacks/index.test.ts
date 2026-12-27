import { load } from "js-yaml";
import { describe, expect, it } from "vitest";
import { validateComposeFile } from "../compose-validation";
import {
  buildBlueprint, getStack, isPinnedImage, searchStacks, StackValidationError, VERTICAL_STACKS,
} from ".";

interface Compose {
  services: Record<string, {
    image: string;
    ports?: string[];
    volumes?: string[];
    depends_on?: Record<string, unknown>;
    networks: string[] | Record<string, unknown>;
    environment: Record<string, string>;
  }>;
  networks: Record<string, { internal?: boolean }>;
  volumes: Record<string, unknown>;
}

function compose(id: string, settings = {}) {
  return load(buildBlueprint(id, settings).compose) as Compose;
}

describe("curated verticals", () => {
  it("publishes exactly the ten independent recipes, with immutable defaults", () => {
    expect(VERTICAL_STACKS.map(s => s.id)).toEqual([
      "medical-intake", "law-firm", "real-estate", "ecommerce", "restaurant",
      "saas-analytics", "personal-finance", "family-media", "home-network", "git-ci",
    ]);
    expect(Object.isFrozen(VERTICAL_STACKS)).toBe(true);
    for (const stack of VERTICAL_STACKS) {
      expect(stack.guide.length).toBeGreaterThanOrEqual(5);
      expect(stack.privacy.egress).toBeTruthy();
      expect(Object.isFrozen(stack.services)).toBe(true);
      expect(Object.isFrozen(stack.env[0])).toBe(true);
      expect(stack).not.toHaveProperty("inbox");
      for (const field of stack.env) {
        expect(field.label).toBeTruthy();
        expect(field.description).toBeTruthy();
        expect(typeof field.required).toBe("boolean");
        expect(typeof field.secret).toBe("boolean");
        if (field.secret) expect(field.default).toBeUndefined();
        else expect(field.default).toMatch(new RegExp(field.pattern));
      }
    }
  });

  it("combines literal, case-insensitive search and audience filters", () => {
    expect(searchStacks("  JELLYFIN  ", "Home").map(s => s.id)).toEqual(["family-media"]);
    expect(searchStacks("Jellyfin", "Regulated")).toEqual([]);
    expect(searchStacks("", "Regulated").map(s => s.id)).toEqual(["medical-intake", "law-firm"]);
    expect(searchStacks(".*")).toHaveLength(0);
    expect(getStack("constructor")).toBeUndefined();
  });

  it.each(["postgres", "app:latest", "image:stable", "repo:v1", "thing:1.2", "thing:1.0.3-dev", "image@sha256:aaaa"])(
    "rejects floating references or broken digests (%s)", image => expect(isPinnedImage(image)).toBe(false),
  );

  it.each(VERTICAL_STACKS)("emits a complete, deterministic Compose project for $id", stack => {
    const output = buildBlueprint(stack.id);
    expect(output).toEqual(buildBlueprint(stack.id, {}));
    expect(validateComposeFile(output.compose, true)).toBeNull();
    const project = compose(stack.id);
    expect(Object.keys(project.services)).toEqual(stack.services.map(s => s.name));
    for (const { name, image } of stack.services) {
      const service = project.services[name];
      expect(service.image).toBe(image);
      expect(isPinnedImage(image)).toBe(true);
      expect(service.environment.TZ).toBe("UTC");
      expect(service).not.toHaveProperty("privileged");
      expect(service).not.toHaveProperty("command");
      if (name !== "vpn") expect(service.ports).toBeUndefined();
      for (const mount of service.volumes ?? []) {
        expect(project.volumes).toHaveProperty(mount.split(":")[0]);
        expect(mount).not.toMatch(/docker\.sock|\.\./);
      }
      for (const dependency of Object.keys(service.depends_on ?? {})) {
        expect(project.services).toHaveProperty(dependency);
      }
      const networks = Array.isArray(service.networks) ? service.networks : Object.keys(service.networks);
      expect(networks.length).toBeGreaterThan(0);
      for (const name of networks) expect(project.networks).toHaveProperty(name);
    }
    for (const { name, secret, required } of stack.env) {
      if (secret) {
        expect(output.environment).not.toHaveProperty(name);
        expect(output.compose).toContain("${" + name + (required ? ":?" : ":-"));
        expect(() => buildBlueprint(stack.id, { [name]: "secret-canary" })).toThrow(StackValidationError);
      } else {
        expect(output.environment).toHaveProperty(name);
      }
    }
  });

  it("substitutes valid public options while leaving private settings on the server", () => {
    const preview = compose("home-network", { TZ: "America/New_York", VPN_PORT: "51111" });
    expect(preview.services.vpn.environment).toMatchObject({ TZ: "America/New_York", PORT: "51111" });
    expect(preview.services.vpn.ports).toEqual(["51820:51820/udp"]);
    expect(preview.services.filter.ports).toBeUndefined();
    expect(() => buildBlueprint("home-network", { VPN_PORT: "51111:80" })).toThrow(StackValidationError);
    expect(() => buildBlueprint("home-network", { VPN_PORT: "65536" })).toThrow(StackValidationError);
  });

  it("allows only the built-in law stack and isolated local inference", () => {
    expect(getStack("law-firm")?.hardLocalAiOnly).toBe(true);
    const { networks, services } = compose("law-firm");
    expect(Object.values(networks).every(n => n.internal)).toBe(true);
    expect(services.ollama.environment.OLLAMA_NO_CLOUD).toBe("1");
    expect(services.review.environment).toMatchObject({
      OLLAMA_BASE_URL: "http://ollama:11434", ENABLE_OPENAI_API: "false",
      ENABLE_DIRECT_CONNECTIONS: "false", OFFLINE_MODE: "true",
    });
    for (const name of ["OLLAMA_BASE_URL", "OPENAI_API_KEY", "OPENAI_BASE_URL", "hardLocalAiOnly", "networks", "image"]) {
      expect(() => buildBlueprint("law-firm", { [name]: "https://invalid.example" })).toThrow(StackValidationError);
    }
  });

  it("provides four distinct, inactive staff forms with a fixed private destination", () => {
    const forms = VERTICAL_STACKS.map(({ id }) => buildBlueprint(id).workflow).filter(Boolean);
    expect(new Set(forms).size).toBe(4);
    for (const form of forms) {
      const workflow = JSON.parse(form!);
      expect(workflow.active).toBe(false);
      expect(workflow.nodes[0].parameters.authentication).toBe("basicAuth");
      expect(workflow.nodes[1].parameters).toMatchObject({
        method: "POST", url: "http://board/jsonrpc.php", genericAuthType: "httpBasicAuth",
      });
      expect(workflow.nodes[1].parameters.jsonBody).toContain("createTask");
      expect(workflow.nodes[1].parameters.jsonBody).toContain("date_due");
      expect(form).not.toContain('"credentials"');
    }
  });

  it("rejects invalid settings without disclosing client data or invoking accessors", () => {
    let read = false;
    for (const values of [
      null, [], 123, Object.create({ TZ: "UTC" }), JSON.parse('{"__proto__":{"polluted":1}}'),
      { constructor: "test" }, { TZ: "Etc/Imaginary" }, { TZ: ["UTC"] }, { TZ: "${DB_PASSWORD}" },
      { TZ: "UTC\nservices:" }, { TZ: "../../etc/passwd" }, { TZ: "<script>" }, { TZ: "UTC; env" },
      { get TZ() { read = true; return "UTC"; } },
    ]) {
      expect(() => buildBlueprint("medical-intake", values)).toThrow(StackValidationError);
    }
    expect(read).toBe(false);
    expect({}).not.toHaveProperty("polluted");
    expect(() => buildBlueprint("../law-firm")).toThrow(StackValidationError);
    expect(() => buildBlueprint("law-firm", { TZ: "secret-canary" })).toThrow(/^(?!.*secret-canary)/);
  });
});
