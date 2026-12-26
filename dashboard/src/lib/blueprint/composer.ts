import { N8N_IMAGE } from "./images.ts";
import { validHost } from "./schema.ts";
import type { Blueprint, BlueprintService } from "./types.ts";

const secret = "${{secret:32}}";
const docker = (image: string) => ({ type: "docker" as const, image });
const check = (path: string) => ({ path, intervalSeconds: 30 });
const volume = (name: string, mountPath: string) => ({ name, mountPath });
const workflowSettings = {
  N8N_BLOCK_ENV_ACCESS_IN_NODE: "true",
  N8N_ENFORCE_SETTINGS_FILE_PERMISSIONS: "true",
};

// A default Mosquitto 2 container listens only on loopback. Generate a password
// file in the container, with no plaintext password in argv or the Compose file.
const mqtt = `services:
  mosquitto:
    image: eclipse-mosquitto:2
    user: mosquitto
    restart: unless-stopped
    networks: {dokploy-network: {aliases: ["\${SWITCHYARD_HOST}"]}}
    environment:
      MQTT_PASSWORD: \${MQTT_PASSWORD}
    entrypoint: ["/bin/sh", "-ec"]
    command:
      - |
        umask 077
        printf 'home:%s\\n' "$$MQTT_PASSWORD" > /tmp/users
        unset MQTT_PASSWORD
        mosquitto_passwd -U /tmp/users
        printf '%s\\n' 'listener 1883' 'allow_anonymous false' 'password_file /tmp/users' > /tmp/broker.conf
        exec mosquitto -c /tmp/broker.conf
networks:
  dokploy-network:
    external: true`;

function archetype(text: string) {
  if (/\b(jarvis|smart[- ]?(home|plugs?)|home (assistant|automation)|mqtt|mosquitto|coffee)\b/.test(text)) {
    return "home-jarvis";
  }
  if (/\b(documents?|inbound|invoices?|ocr|paperless|pdfs?|attachments?)\b/.test(text)) {
    return "document-pipeline";
  }
  if (/\b(workers?|async|background jobs?)\b/.test(text) ||
      (/\b(api|backend|queues?)\b/.test(text) && !/\b(dashboard|admin|static|site)\b/.test(text))) {
    return "api-worker";
  }
  if (/\b(dashboards?|admin|internal (tool|app)|back office|analytics)\b/.test(text)) {
    return "internal-dashboard";
  }
  return "web";
}

// Only copy a domain after an explicit hosting cue. A URL in a prompt may
// instead be an AI endpoint, webhook or repository containing credentials.
function domainName(text: string) {
  const host = /\b(?:domain(?: name)?|at|on)\b(?:\s+is\s+|\s*[:=]\s*|\s+)(?:https?:\/\/)?([a-z\d.-]+\.[a-z]{2,63})(?=\/?[.,;!?]?(?:\s|$))/.exec(text)?.[1];
  return host && validHost(host) ? host : undefined;
}

function routineTime(text: string) {
  const time = /\b(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*(am|pm)\b/.exec(text);
  if (!time) return /\b(?:[01]\d|2[0-3]):[0-5]\d\b/.exec(text)?.[0] ?? "09:00";
  const hour = Number(time[1]) % 12 + (time[3] === "pm" ? 12 : 0);
  return String(hour).padStart(2, "0") + ":" + (time[2] ?? "00");
}

/** Pick a primary application, then attach independent modules only once. */
export function composeBlueprint(prompt: string, aiEndpoint?: "OLLAMA_BASE_URL" | "OPENAI_API_BASE_URL"): Blueprint {
  const text = prompt.toLowerCase().replace(/[‑–—]/g, "-");
  const kind = archetype(text);
  const home = kind === "home-jarvis";
  const documents = kind === "document-pipeline";
  const api = kind === "api-worker";
  const admin = kind === "internal-dashboard";
  const ai = !!aiEndpoint || home || documents || /\b(ai|ollama|vllm|llm|mac mini|openai)\b/.test(text);
  const compatible = aiEndpoint ? aiEndpoint === "OPENAI_API_BASE_URL" : /\b(vllm|openai)\b/.test(text);
  const endpoint = compatible ? "OPENAI_API_BASE_URL" : "OLLAMA_BASE_URL";
  const cache = api || documents || /\b(redis|cache|caching)\b/.test(text);
  const alerts = documents || /\b(alerts?|alerting|slack|notify|notifications?)\b/.test(text);
  const intake = documents || /\b(webhooks?|imap|e-?mail (?:intake|inbox|receiver))\b/.test(text);
  const publicRoute = kind === "web" || /\b(domain|(?:publish|serve) (?:at|on))\b/.test(text);
  const domain = publicRoute ? domainName(text) : undefined;
  const bp: Blueprint = {
    version: 1, archetype: kind, name: "", description: "", tags: [kind],
    inputs: [], services: [], databases: [], connections: [], postDeployNotes: [],
  };
  const { inputs, databases, services, connections, postDeployNotes: notes } = bp;
  function connect(from: string, to: string, label: string, envVar: string, protocol = "http") {
    connections.push({ from, to, label, protocol, envVar });
  }
  if (documents || admin || api) {
    databases.push({
      kind: "postgres", id: "postgres", name: "Postgres", dockerImage: "postgres:17",
      databaseName: documents ? "documents" : admin ? "company" : "workflows", databaseUser: "app",
    });
  }
  if (cache) databases.push({ kind: "redis", id: "redis", name: "Redis", dockerImage: "redis:7" });

  if (ai) {
    inputs.push({
      key: endpoint, type: "url", label: compatible ? "OpenAI-compatible API (including /v1)" : "Ollama server URL",
      required: true, placeholder: compatible ? "http://mac-mini.local:8000/v1" : "http://mac-mini.local:11434",
      description: "Use a trusted endpoint reachable from the containers. Keep credentials out of the URL.",
    });
    if (compatible) inputs.push({ key: "AI_API_KEY", label: "Model API key (if required)", type: "secret" });
    if (aiEndpoint && !documents) inputs.push({ key: "AI_MODEL", label: "Default model", type: "string", required: true });
    services.push({
      id: "local-ai", name: "AI connector", role: "ai", port: 8080,
      source: docker("ghcr.io/open-webui/open-webui:main"), healthCheck: check("/health"),
      env: {
        WEBUI_SECRET_KEY: secret,
        ...(aiEndpoint && {
          DEFAULT_MODELS: "${{input.AI_MODEL}}",
          SWITCHYARD_AI_MODEL: "${{input.AI_MODEL}}",
          SWITCHYARD_AI_BASE_URL: `\${{input.${endpoint}}}`,
        }),
        ...(compatible
          ? { OPENAI_API_BASE_URL: "${{input.OPENAI_API_BASE_URL}}", OPENAI_API_KEY: "${{input.AI_API_KEY}}", ENABLE_OLLAMA_API: "false" }
          : { OLLAMA_BASE_URL: "${{input.OLLAMA_BASE_URL}}", ENABLE_OPENAI_API: "false" }),
        ...(cache && !documents && !api && !admin ? { REDIS_URL: "${{redis.REDIS_URL}}" } : {}),
      },
      volumes: [volume("models", "/app/backend/data")],
    });
    if (cache && !documents && !api && !admin) connect("redis", "local-ai", "Session cache", "REDIS_URL", "redis");
    notes.push("Create the first Open WebUI account privately. Test the selected model before sending any sensitive data.");
  }

  let primary: BlueprintService;
  if (documents) {
    bp.name = "Inbound document pipeline";
    bp.description = "Receive uploads and email in Paperless, classify documents with AI and track processing status in Postgres.";
    inputs.push({
      key: "AI_MODEL", type: "string", label: "Document classification model", required: true,
      ...(compatible ? {} : { default: "llama3.1" }),
    });
    primary = {
      id: "dashboard", name: "Document operations", role: "dashboard", port: 8000,
      source: docker("ghcr.io/paperless-ngx/paperless-ngx:latest"), healthCheck: check("/"),
      env: {
        PAPERLESS_SECRET_KEY: secret, PAPERLESS_ADMIN_USER: "admin", PAPERLESS_ADMIN_PASSWORD: secret,
        PAPERLESS_REDIS: "${{redis.REDIS_URL}}", PAPERLESS_DBHOST: "${{postgres.PGHOST}}",
        PAPERLESS_DBNAME: "${{postgres.PGDATABASE}}", PAPERLESS_DBUSER: "${{postgres.PGUSER}}",
        PAPERLESS_DBPASS: "${{postgres.PGPASSWORD}}", PAPERLESS_AI_ENABLED: "true",
        PAPERLESS_AI_LLM_BACKEND: compatible ? "openai-like" : "ollama",
        PAPERLESS_AI_LLM_ENDPOINT: `\${{local-ai.${endpoint}}}`,
        PAPERLESS_AI_LLM_MODEL: "${{input.AI_MODEL}}",
        ...(compatible ? { PAPERLESS_AI_LLM_API_KEY: "${{local-ai.OPENAI_API_KEY}}" } : {}),
      },
      volumes: [volume("documents", "/usr/src/paperless/media"), volume("index", "/usr/src/paperless/data")],
    };
    connect("postgres", "dashboard", "Transfer status", "PAPERLESS_DBHOST", "postgres");
    connect("redis", "dashboard", "OCR queue", "PAPERLESS_REDIS", "redis");
    connect("local-ai", "dashboard", "Extraction and classification", "PAPERLESS_AI_LLM_ENDPOINT");
    notes.push("Sign in as admin with PAPERLESS_ADMIN_PASSWORD from Variables. Add a mailbox rule and enable AI classification for incoming documents.",
      "Upload a sample PDF and check its tags and processing status in Paperless Tasks.");
  } else if (home) {
    bp.name = "Home Jarvis";
    bp.description = "Pair smart plugs with Home Assistant over MQTT and connect a private AI workspace.";
    inputs.push({ key: "TIMEZONE", type: "string", label: "Home time zone", default: "Etc/UTC", placeholder: "Europe/London" });
    services.push({
      id: "mqtt", name: "Mosquitto", role: "automation", port: 1883, source: { type: "compose", yaml: mqtt },
      env: { MQTT_PASSWORD: secret },
    });
    primary = {
      id: "home-assistant", name: "Home Assistant", role: "automation", port: 8123,
      source: docker("ghcr.io/home-assistant/home-assistant:stable"), healthCheck: check("/"),
      env: {
        TZ: "${{input.TIMEZONE}}", MQTT_HOST: "${{mqtt.HOST}}", MQTT_PASSWORD: "${{mqtt.MQTT_PASSWORD}}",
        AI_ENDPOINT: `\${{local-ai.${endpoint}}}`,
      },
      volumes: [volume("home", "/config")],
      notes: "Use MQTT_HOST, MQTT_PASSWORD and AI_ENDPOINT from Variables during pairing.",
    };
    connect("mqtt", "home-assistant", "Smart plug events", "MQTT_HOST", "mqtt");
    connect("local-ai", "home-assistant", "Conversation provider", "AI_ENDPOINT");
    services.push({
      id: "agent", name: "Repository workspace", role: "worker", port: 8443,
      source: docker("lscr.io/linuxserver/code-server:latest"), volumes: [volume("workspace", "/config")],
      env: { PASSWORD: secret, [endpoint]: `\${{local-ai.${endpoint}}}` },
    });
    connect("local-ai", "agent", "Coding assistant", endpoint);
    notes.push("Finish Home Assistant onboarding privately. Add the MQTT integration on MQTT_HOST port 1883 with user home and MQTT_PASSWORD. Pair a plug via its device integration or a private MQTT bridge.",
      "Add the conversation provider at AI_ENDPOINT. Review which devices it may control.",
      "Open code-server with PASSWORD from Variables. Clone a trusted repository and configure a coding assistant extension with the same model endpoint.");
    if (/\b(coffee|routines?|scheduled?|9\s*am)\b/.test(text)) {
      const device = /\bcoffee\b/.test(text) ? "coffee plug" : "smart plug";
      const time = routineTime(text);
      notes.push(
        `Check the home time zone. Paste this daily ${time} automation for the ${device} into the Home Assistant YAML editor. Test the notification first. Only replace it with a plug action after verifying the paired device.`,
        `alias: Daily ${device} check
triggers:
  - trigger: time
    at: "${time}:00"
actions:
  - action: persistent_notification.create
    data:
      message: "Time to check the ${device}."
mode: single`,
      );
    }
  } else if (api) {
    bp.name = "API and background worker";
    bp.description = "Queue n8n webhook and API jobs in Redis, run them in a worker and store execution history in Postgres.";
    const queue = {
      ...workflowSettings,
      DB_TYPE: "postgresdb", DB_POSTGRESDB_HOST: "${{postgres.PGHOST}}", DB_POSTGRESDB_PORT: "${{postgres.PGPORT}}",
      DB_POSTGRESDB_DATABASE: "${{postgres.PGDATABASE}}", DB_POSTGRESDB_USER: "${{postgres.PGUSER}}",
      DB_POSTGRESDB_PASSWORD: "${{postgres.PGPASSWORD}}", EXECUTIONS_MODE: "queue",
      QUEUE_BULL_REDIS_HOST: "${{redis.REDISHOST}}", QUEUE_BULL_REDIS_PORT: "${{redis.REDISPORT}}",
      QUEUE_BULL_REDIS_PASSWORD: "${{redis.REDISPASSWORD}}",
    };
    primary = {
      id: "api", name: "Workflow API", role: "api", port: 5678, source: docker(N8N_IMAGE),
      env: { ...queue, N8N_ENCRYPTION_KEY: secret }, healthCheck: check("/healthz"),
      volumes: [volume("workflows", "/home/node/.n8n")],
    };
    // Compose supplies the worker subcommand. Share the API's encryption key
    // by reference so every worker can decrypt the same workflow credentials.
    const env = { ...queue, N8N_ENCRYPTION_KEY: "${{api.N8N_ENCRYPTION_KEY}}" };
    const yaml = `services:
  worker:
    image: ${N8N_IMAGE}
    command: worker
    restart: unless-stopped
    environment:
${Object.keys(env).map((key) => `      ${key}: "\${${key}}"`).join("\n")}
    networks: [dokploy-network]
networks:
  dokploy-network:
    external: true`;
    services.push({ id: "worker", name: "Background worker", role: "worker", env, source: { type: "compose", yaml } });
    for (const id of ["api", "worker"]) {
      connect("postgres", id, "Execution history", "DB_POSTGRESDB_HOST", "postgres");
      connect("redis", id, "Job queue", "QUEUE_BULL_REDIS_HOST", "redis");
    }
    connect("api", "worker", "Workflow credentials", "N8N_ENCRYPTION_KEY", "env");
    notes.push("Create the n8n owner account privately. Publish a test webhook workflow and check the worker execution in Executions.");
  } else if (admin) {
    bp.name = "Internal company dashboard";
    bp.description = "Manage company data and build internal dashboards in Directus on Postgres.";
    inputs.push({ key: "ADMIN_EMAIL", type: "email", label: "Administrator email", required: true });
    primary = {
      id: "dashboard", name: "Admin dashboard", role: "dashboard", port: 8055,
      source: docker("directus/directus:11"), healthCheck: check("/server/health"),
      env: {
        DB_CLIENT: "pg", DB_CONNECTION_STRING: "${{postgres.DATABASE_URL}}", SECRET: secret,
        ADMIN_EMAIL: "${{input.ADMIN_EMAIL}}", ADMIN_PASSWORD: secret,
        ...(cache ? { CACHE_ENABLED: "true", CACHE_STORE: "redis", CACHE_AUTO_PURGE: "true", REDIS: "${{redis.REDIS_URL}}" } : {}),
      },
      volumes: [volume("uploads", "/directus/uploads")],
    };
    connect("postgres", "dashboard", "Company data", "DB_CONNECTION_STRING", "postgres");
    if (cache) connect("redis", "dashboard", "Query cache", "REDIS", "redis");
    notes.push("Sign in with your email and ADMIN_PASSWORD from Variables. Create collections and an Insights dashboard, then limit staff access by role.");
  } else {
    bp.name = "Web site";
    bp.description = "Serve a static site over HTTPS with an HTTP health check.";
    primary = {
      id: "web", name: "Web", role: "web", source: docker("nginx:alpine"), port: 80, healthCheck: check("/"),
      volumes: [volume("site", "/usr/share/nginx/html")],
    };
    notes.push("Replace the Nginx welcome page in the site volume with the contents of your static build.");
  }
  services.push(primary);
  if (ai && (admin || api)) {
    primary.env!.AI_ENDPOINT = `\${{local-ai.${endpoint}}}`;
    connect("local-ai", primary.id, "Model endpoint", "AI_ENDPOINT");
    notes.push("Use AI_ENDPOINT from Variables for the app’s model connection. Add credentials directly in the app.");
  }
  if (publicRoute) {
    inputs.push({
      key: "DOMAIN", type: "domain", label: "HTTPS domain", required: true,
      placeholder: "app.example.com", ...(domain ? { default: domain } : {}),
    });
    primary.domains = [{ host: "${{input.DOMAIN}}", port: primary.port, https: true }];
    if (documents) primary.env!.PAPERLESS_URL = "https://${{input.DOMAIN}}";
    if (admin) primary.env!.PUBLIC_URL = "https://${{input.DOMAIN}}";
    if (api) primary.env!.WEBHOOK_URL = "https://${{input.DOMAIN}}/";
    if (home) notes.push("Set up trusted proxies for the exact Traefik address in Home Assistant before using the domain.");
    notes.push("Complete private setup before pointing DNS at the server. Check the certificate and HTTPS response.");
  }
  if (!api && (intake || alerts)) {
    services.push({
      id: "workflows", name: intake ? "Email and webhook intake" : "Alert workflows",
      role: intake ? "input" : "automation", port: 5678, source: docker(N8N_IMAGE), healthCheck: check("/healthz"),
      env: { ...workflowSettings, N8N_ENCRYPTION_KEY: secret, TARGET_URL: `\${{${primary.id}.BASE_URL}}` },
      volumes: [volume("workflows", "/home/node/.n8n")],
    });
    connect(primary.id, "workflows", "Workflow destination", "TARGET_URL");
    notes.push("Create the n8n owner account privately. Use TARGET_URL from Variables as the destination for HTTP requests.");
  }
  if (intake) notes.push(documents
    ? "Connect an authenticated n8n webhook or IMAP trigger to /api/documents/post_document/ with a limited Paperless API token."
    : "Create an authenticated webhook or IMAP trigger in n8n and test with a sample event.");
  if (alerts) {
    const channel = /\bslack\b/.test(text) ? "Slack" : /\be-?mail alerts?\b/.test(text) ? "email" : "Slack or email";
    notes.push(`Add an n8n error workflow. Connect ${channel} credentials, then verify delivery with a failed test run.`);
    if (documents) notes.push("Have n8n poll the Paperless tasks API for failed transfers and send a notification with the task ID.");
  }
  if (/\bplex\b/.test(text) && !/\b(no|without|skip) plex\b/.test(text)) {
    services.push({
      id: "plex", name: "Plex", role: "media", port: 32400, source: docker("lscr.io/linuxserver/plex:latest"),
      volumes: [volume("plex", "/config"), volume("media", "/media")],
    });
    if (home) {
      primary.env!.PLEX_URL = "${{plex.BASE_URL}}";
      connect("plex", "home-assistant", "Media controls", "PLEX_URL");
      notes.push("Add the Plex integration in Home Assistant using PLEX_URL from Variables.");
    }
    notes.push("Claim Plex privately and add a library under /media. Keep the management interface off the public internet.");
  }
  return bp;
}
