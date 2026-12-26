import type { SecretGenerator, TemplateEnv, TemplateService } from "./types";

interface ServiceFragment {
  service: TemplateService;
  env: TemplateEnv[];
  yaml: string;
}

export function generated(key: string, label: string, description: string, generator: SecretGenerator = "hex64"): TemplateEnv {
  return { key, label, description, generator, required: true, secret: true };
}

export const timezone: TemplateEnv = {
  key: "TZ", label: "Time zone", description: "IANA time zone for scheduling and notifications.",
  defaultValue: "America/New_York", required: true,
};

export const ollamaUrl: TemplateEnv = {
  key: "OLLAMA_BASE_URL", label: "Ollama URL", description: "Ollama on this Docker host or a trusted local AI node.",
  defaultValue: "http://host.docker.internal:11434", required: true,
};

/** Each consumer owns a separate database and volume within its Compose project. */
export function postgres(name: string, passwordKey: string, role: string): ServiceFragment {
  const image = "postgres:16-alpine";
  return {
    service: { name, displayName: "PostgreSQL", role, image, port: 5432, isDatabase: true },
    env: [generated(passwordKey, "PostgreSQL password", role, "alnum32")],
    yaml: `  ${name}:
    image: ${image}
    restart: unless-stopped
    environment:
      POSTGRES_DB: app
      POSTGRES_USER: app
      POSTGRES_PASSWORD: \${${passwordKey}}
    volumes:
      - ${name}-data:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD", "pg_isready", "-h", "127.0.0.1", "-U", "app", "-d", "app"]
      interval: 10s
      timeout: 5s
      retries: 10`,
  };
}

export function nocodb(dbName: string, passwordKey: string): ServiceFragment {
  const image = "nocodb/nocodb:0.262.2";
  return {
    service: { name: "nocodb", displayName: "NocoDB", role: "Client records and intake forms", image, port: 8080 },
    env: [generated("NC_AUTH_JWT_SECRET", "NocoDB signing key", "Signs session tokens for the portal.")],
    yaml: `  nocodb:
    image: ${image}
    restart: unless-stopped
    depends_on:
      ${dbName}:
        condition: service_healthy
    expose: ["8080"]
    environment:
      NC_DB: "pg://${dbName}:5432?u=app&p=\${${passwordKey}}&d=app"
      NC_AUTH_JWT_SECRET: \${NC_AUTH_JWT_SECRET}
    volumes:
      - nocodb-data:/usr/app/data
    healthcheck:
      test: ["CMD", "wget", "-qO-", "http://127.0.0.1:8080/api/v1/health"]
      interval: 30s
      timeout: 5s
      retries: 5
      start_period: 60s`,
  };
}

export const valkey: ServiceFragment = {
  service: {
    name: "valkey", displayName: "Valkey", image: "valkey/valkey:8-alpine",
    role: "Redis-compatible broker and cache", port: 6379, isDatabase: true,
  },
  env: [generated("VALKEY_PASSWORD", "Valkey password", "Authenticates the stack's broker connection.", "alnum32")],
  yaml: `  valkey:
    image: valkey/valkey:8-alpine
    restart: unless-stopped
    # Keep the generated password out of the command line. Pass the config
    # on stdin and let the image entrypoint prepare the volume and drop root.
    command:
      - /bin/sh
      - -ec
      - |
        case "$$REDISCLI_AUTH" in ""|*[!a-zA-Z0-9]*) exit 1 ;; esac
        exec docker-entrypoint.sh valkey-server - <<EOF
        appendonly yes
        requirepass $$REDISCLI_AUTH
        EOF
    environment:
      REDISCLI_AUTH: \${VALKEY_PASSWORD}
    volumes:
      - valkey-data:/data
    healthcheck:
      test: ["CMD-SHELL", "valkey-cli ping | grep -q PONG"]
      interval: 10s
      timeout: 5s
      retries: 10`,
};
