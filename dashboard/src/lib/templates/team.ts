import { generated, postgres, valkey } from "./services";
import type { CuratedTemplate } from "./types";

const wikiDb = postgres("postgres", "WIKI_DB_PASSWORD", "Wiki pages, history and users");

export const teamHub: CuratedTemplate = {
  id: "team-knowledge-hub",
  name: "Team Knowledge & Ticketing Hub",
  category: "smb-ops",
  useCase: "Team handbooks & support queues",
  description: "Document procedures in Wiki.js and turn support requests into assigned Vikunja tasks. Both tools support local accounts on a small server.",
  tags: ["knowledge base", "wiki", "documentation", "help desk", "tickets", "tasks", "kanban"],
  primaryService: { serviceName: "wiki", port: 3000 },
  services: [
    { name: "wiki", displayName: "Wiki.js", role: "Shared documentation", image: "ghcr.io/requarks/wiki:2.5", port: 3000 },
    { name: "vikunja", displayName: "Vikunja", role: "Ticket boards and assignments", image: "vikunja/vikunja:0.24.6", port: 3456 },
    wikiDb.service, valkey.service,
    { name: "prepare-tasks", displayName: "Storage setup", role: "One-time permissions for Vikunja", image: valkey.service.image },
  ],
  composeFile: `services:
  wiki:
    image: ghcr.io/requarks/wiki:2.5
    restart: unless-stopped
    expose: ["3000"]
    depends_on:
      postgres:
        condition: service_healthy
    environment:
      DB_TYPE: postgres
      DB_HOST: postgres
      DB_PORT: "5432"
      DB_USER: app
      DB_PASS: \${WIKI_DB_PASSWORD}
      DB_NAME: app
    healthcheck:
      test: ["CMD", "node", "-e", "require('http').get('http://127.0.0.1:3000/', r => process.exit(r.statusCode < 400 ? 0 : 1))"]
      interval: 30s
      timeout: 5s
      retries: 5
      start_period: 60s
  vikunja:
    image: vikunja/vikunja:0.24.6
    restart: unless-stopped
    expose: ["3456"]
    depends_on:
      prepare-tasks:
        condition: service_completed_successfully
      valkey:
        condition: service_healthy
    environment:
      VIKUNJA_SERVICE_PUBLICURL: \${VIKUNJA_PUBLIC_URL}
      VIKUNJA_SERVICE_JWTSECRET: \${VIKUNJA_JWT_SECRET}
      VIKUNJA_SERVICE_ENABLEREGISTRATION: \${VIKUNJA_REGISTRATION}
      VIKUNJA_DATABASE_TYPE: sqlite
      VIKUNJA_DATABASE_PATH: /data/tasks.db
      VIKUNJA_FILES_BASEPATH: /data/files
      VIKUNJA_REDIS_ENABLED: "true"
      VIKUNJA_REDIS_HOST: valkey:6379
      VIKUNJA_REDIS_PASSWORD: \${VALKEY_PASSWORD}
      VIKUNJA_KEYVALUE_TYPE: redis
    volumes:
      - tasks-data:/data
  # Vikunja's scratch image runs as UID 1000. Reuse Valkey's Alpine tools
  # to prepare the SQLite and attachment paths before starting Vikunja.
  prepare-tasks:
    image: ${valkey.service.image}
    network_mode: none
    user: "0:0"
    read_only: true
    cap_drop: [ALL]
    cap_add: [CHOWN, DAC_OVERRIDE]
    entrypoint: ["sh", "-ec", "mkdir -p /data/files && chown 1000:1000 /data /data/files"]
    volumes:
      - tasks-data:/data
${wikiDb.yaml}
${valkey.yaml}
volumes:
  postgres-data:
  valkey-data:
  tasks-data:
`,
  envSpec: [
    ...wikiDb.env, ...valkey.env,
    generated("VIKUNJA_JWT_SECRET", "Vikunja signing key", "Protects task board sessions."),
    { key: "VIKUNJA_PUBLIC_URL", label: "Task board URL", description: "Full URL for Vikunja including the trailing slash.", required: true, defaultValue: "http://localhost:3456/" },
    { key: "VIKUNJA_REGISTRATION", label: "Allow signups", description: "Enable registration only while onboarding trusted team members.", required: true, defaultValue: "false" },
  ],
  setupChecklist: [
    "Assign private HTTPS domains in Domains for wiki (3000) and vikunja (3456). Complete the Wiki.js setup wizard.",
    "In Variables, set VIKUNJA_PUBLIC_URL with a trailing slash. Set VIKUNJA_REGISTRATION to true and redeploy privately.",
    "Create team accounts, disable registration and redeploy. Create a support board and link it from your handbook.",
  ],
};
