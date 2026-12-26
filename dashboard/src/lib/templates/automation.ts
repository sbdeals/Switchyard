import { intakeWorkflow } from "./intake-workflow";
import { N8N_IMAGE } from "../blueprint/images";
import { generated, nocodb, ollamaUrl, postgres, timezone, valkey } from "./services";
import type { CuratedTemplate, TemplateEnv, TemplateService } from "./types";

const n8n: TemplateService = {
  name: "n8n", role: "Workflow editor and scheduled jobs", image: N8N_IMAGE, port: 5678,
};
const n8nEnv: TemplateEnv[] = [
  generated("N8N_ENCRYPTION_KEY", "n8n encryption key", "Protects saved credentials. Keep this key with your backups."),
  timezone,
  {
    key: "WEBHOOK_URL", label: "Webhook URL", description: "Set to the HTTPS base URL for n8n after you assign a domain.",
    defaultValue: "http://localhost:5678/", required: true,
  },
];
const n8nSetup = "Keep n8n private. Upgrade it before use, set WEBHOOK_URL to its HTTPS address (port 5678), redeploy and create the owner account.";

// Companion stacks keep n8n's SQLite database on its private volume.
// The automation hub uses PostgreSQL as its primary workflow store.
const workflowService = `  n8n:
    image: ${n8n.image}
    restart: unless-stopped
    expose: ["5678"]
    volumes:
      - n8n-data:/home/node/.n8n
    healthcheck:
      test: ["CMD", "node", "-e", "require('http').get('http://127.0.0.1:5678/healthz', r => process.exit(r.statusCode === 200 ? 0 : 1))"]
      interval: 30s
      timeout: 5s
      retries: 5
      start_period: 60s
    environment:
      N8N_ENCRYPTION_KEY: \${N8N_ENCRYPTION_KEY}
      N8N_ENFORCE_SETTINGS_FILE_PERMISSIONS: "true"
      N8N_BLOCK_ENV_ACCESS_IN_NODE: "true"
      N8N_PROXY_HOPS: "1"
      WEBHOOK_URL: \${WEBHOOK_URL}
      GENERIC_TIMEZONE: \${TZ}
      TZ: \${TZ}`;

const localModels = `      OLLAMA_BASE_URL: \${OLLAMA_BASE_URL}
    extra_hosts:
      - "host.docker.internal:host-gateway"`;

const archiveDb = postgres("postgres", "PAPERLESS_DB_PASSWORD", "Document metadata and search records");
const crmDb = postgres("postgres", "CRM_DB_PASSWORD", "Customer and job records");
const crm = nocodb("postgres", "CRM_DB_PASSWORD");
const metricsDb = postgres("postgres", "METABASE_DB_PASSWORD", "Dashboard definitions and permissions");
const workflowsDb = postgres("postgres", "N8N_DB_PASSWORD", "Workflows, credentials and executions");

export const automationTemplates: CuratedTemplate[] = [
  {
    id: "inbound-document-pipeline",
    name: "Inbound Document Pipeline",
    category: "accounting-docs",
    useCase: "Accounting & client intake",
    description: "Archive and search scanned documents with Paperless-ngx OCR. Import the n8n workflow to collect files by email or webhook and alert staff about missing documents.",
    tags: ["accounting", "bookkeeping", "invoices", "OCR", "email", "alerts", "webhook", "Ollama"],
    services: [
      { name: "paperless", displayName: "Paperless-ngx", role: "OCR and document archive", image: "ghcr.io/paperless-ngx/paperless-ngx:2.14.7", port: 8000 },
      n8n, archiveDb.service, valkey.service,
    ],
    primaryService: { serviceName: "paperless", port: 8000 },
    workflow: { filename: "switchyard-document-intake.json", json: JSON.stringify(intakeWorkflow, null, 2) },
    composeFile: `services:
  paperless:
    image: ghcr.io/paperless-ngx/paperless-ngx:2.14.7
    restart: unless-stopped
    expose: ["8000"]
    depends_on:
      postgres:
        condition: service_healthy
      valkey:
        condition: service_healthy
    environment:
      PAPERLESS_REDIS: redis://:\${VALKEY_PASSWORD}@valkey:6379/0
      PAPERLESS_DBHOST: postgres
      PAPERLESS_DBNAME: app
      PAPERLESS_DBUSER: app
      PAPERLESS_DBPASS: \${PAPERLESS_DB_PASSWORD}
      PAPERLESS_SECRET_KEY: \${PAPERLESS_SECRET_KEY}
      PAPERLESS_ADMIN_USER: \${PAPERLESS_ADMIN_USER}
      PAPERLESS_ADMIN_PASSWORD: \${PAPERLESS_ADMIN_PASSWORD}
      PAPERLESS_URL: \${PAPERLESS_URL}
      PAPERLESS_TIME_ZONE: \${TZ}
    volumes:
      - archive-data:/usr/src/paperless/data
      - archive-media:/usr/src/paperless/media
      - archive-inbox:/usr/src/paperless/consume
      - archive-export:/usr/src/paperless/export
    healthcheck:
      test: ["CMD", "curl", "-fsS", "http://127.0.0.1:8000/"]
      interval: 30s
      timeout: 5s
      retries: 5
      start_period: 90s
${workflowService}
${localModels}
${archiveDb.yaml}
${valkey.yaml}
volumes:
  archive-data:
  archive-media:
  archive-inbox:
  archive-export:
  n8n-data:
  postgres-data:
  valkey-data:
`,
    envSpec: [
      ...archiveDb.env, ...valkey.env, ...n8nEnv, ollamaUrl,
      generated("PAPERLESS_SECRET_KEY", "Paperless signing key", "Signs archive sessions and tokens."),
      generated("PAPERLESS_ADMIN_PASSWORD", "Archive login", "Initial Paperless administrator password.", "alnum24"),
      { key: "PAPERLESS_ADMIN_USER", label: "Archive administrator", description: "First Paperless username.", defaultValue: "archivist", required: true },
      { key: "PAPERLESS_URL", label: "Archive URL", description: "Full HTTPS origin for the archive, without a trailing slash.", defaultValue: "http://localhost:8000", required: true },
    ],
    setupChecklist: [
      n8nSetup,
      "Set PAPERLESS_URL for paperless (8000) and OLLAMA_BASE_URL for local classification. Redeploy and sign in with the Paperless credentials in Variables.",
      "Import the catalog’s n8n workflow. Add the Paperless API token, webhook header, IMAP and SMTP credentials, then set the alert addresses.",
      "Test a PDF and a missing-file alert privately before activating.",
    ],
  },
  {
    id: "smb-ai-backoffice",
    name: "Service Business AI Back-Office",
    category: "smb-ops",
    useCase: "Local SMB back-office",
    description: "For service firms with $1M–$2M in revenue, track leads and jobs in NocoDB, automate follow-ups with n8n and local AI, and monitor availability with Uptime Kuma.",
    tags: ["CRM", "sales", "leads", "scheduling", "follow-ups", "monitoring", "Ollama"],
    services: [
      crm.service, n8n,
      { name: "uptime-kuma", displayName: "Uptime Kuma", role: "Availability checks and notifications", image: "louislam/uptime-kuma:1.23.16", port: 3001 },
      crmDb.service,
    ],
    primaryService: { serviceName: "nocodb", port: 8080 },
    composeFile: `services:
${crm.yaml}
${workflowService}
${localModels}
  uptime-kuma:
    image: louislam/uptime-kuma:1.23.16
    restart: unless-stopped
    expose: ["3001"]
    volumes:
      - monitoring-data:/app/data
    healthcheck:
      test: ["CMD", "/app/extra/healthcheck"]
      interval: 60s
      timeout: 15s
      retries: 5
      start_period: 90s
${crmDb.yaml}
volumes:
  nocodb-data:
  n8n-data:
  monitoring-data:
  postgres-data:
`,
    envSpec: [...crmDb.env, ...crm.env, ...n8nEnv, ollamaUrl],
    setupChecklist: [
      n8nSetup,
      "Assign private HTTPS domains to nocodb (8080) and uptime-kuma (3001). Claim both accounts and restrict NocoDB signups.",
      "Create a leads table and intake form. Connect n8n to http://nocodb:8080 with an API token and add follow-ups. Use OLLAMA_BASE_URL for local AI.",
      "Monitor /api/v1/health on NocoDB and /healthz on n8n from Kuma.",
    ],
  },
  {
    id: "internal-ops-bi",
    name: "Internal Ops Dashboard & BI",
    category: "smb-ops",
    useCase: "Operational KPIs & reporting",
    description: "Connect operational databases to Metabase and share KPI dashboards with the team. Schedule n8n checks to flag unexpected changes.",
    tags: ["business intelligence", "KPIs", "analytics", "alerts", "metrics", "reports"],
    services: [
      { name: "metabase", displayName: "Metabase", role: "Visual queries and KPI dashboards", image: "metabase/metabase:v0.53.8", port: 3000 },
      n8n, metricsDb.service,
    ],
    primaryService: { serviceName: "metabase", port: 3000 },
    composeFile: `services:
  metabase:
    image: metabase/metabase:v0.53.8
    restart: unless-stopped
    expose: ["3000"]
    depends_on:
      postgres:
        condition: service_healthy
    environment:
      MB_DB_TYPE: postgres
      MB_DB_HOST: postgres
      MB_DB_PORT: "5432"
      MB_DB_DBNAME: app
      MB_DB_USER: app
      MB_DB_PASS: \${METABASE_DB_PASSWORD}
      MB_ENCRYPTION_SECRET_KEY: \${MB_ENCRYPTION_SECRET_KEY}
    healthcheck:
      test: ["CMD", "curl", "-fsS", "http://127.0.0.1:3000/api/health"]
      interval: 30s
      timeout: 10s
      retries: 5
      start_period: 120s
${workflowService}
${metricsDb.yaml}
volumes:
  postgres-data:
  n8n-data:
`,
    envSpec: [
      ...metricsDb.env, ...n8nEnv,
      generated("MB_ENCRYPTION_SECRET_KEY", "Metabase encryption key", "Protects credentials for connected databases.", "base64_32"),
    ],
    setupChecklist: [
      n8nSetup,
      "In Domains, route a private HTTPS address to metabase (3000). Create the first admin account.",
      "Connect your operational database with a read-only account and save a KPI question.",
      "Schedule a check in n8n against http://metabase:3000/api using scoped credentials. Test a threshold alert.",
    ],
  },
  {
    id: "ai-workflow-hub",
    name: "AI Workflow Automation Hub",
    category: "ai-agents",
    useCase: "AI agents & vector memory",
    description: "Build agent workflows with n8n and store embeddings in Qdrant. Connect a local Mac Mini running Ollama or an OpenAI-compatible endpoint.",
    tags: ["agents", "AI", "RAG", "vectors", "embeddings", "OpenAI", "Ollama", "Mac Mini"],
    services: [
      n8n, workflowsDb.service,
      { name: "qdrant", displayName: "Qdrant", role: "Vector search and memory", image: "qdrant/qdrant:v1.13.4", port: 6333, isDatabase: true },
    ],
    primaryService: { serviceName: "n8n", port: 5678 },
    composeFile: `services:
${workflowService}
      DB_TYPE: postgresdb
      DB_POSTGRESDB_HOST: postgres
      DB_POSTGRESDB_DATABASE: app
      DB_POSTGRESDB_USER: app
      DB_POSTGRESDB_PASSWORD: \${N8N_DB_PASSWORD}
      OPENAI_API_BASE: \${OPENAI_API_BASE}
${localModels}
    depends_on:
      postgres:
        condition: service_healthy
      qdrant:
        condition: service_healthy
${workflowsDb.yaml}
  qdrant:
    image: qdrant/qdrant:v1.13.4
    restart: unless-stopped
    environment:
      QDRANT__SERVICE__API_KEY: \${QDRANT_API_KEY}
    volumes:
      - qdrant-data:/qdrant/storage
      - qdrant-snapshots:/qdrant/snapshots
    # The slim image includes Bash but no curl or wget.
    healthcheck:
      test: ["CMD", "bash", "-ec", "exec 3<>/dev/tcp/127.0.0.1/6333"]
      interval: 10s
      timeout: 5s
      retries: 10
volumes:
  n8n-data:
  postgres-data:
  qdrant-data:
  qdrant-snapshots:
`,
    envSpec: [
      ...workflowsDb.env, ...n8nEnv, ollamaUrl,
      generated("QDRANT_API_KEY", "Qdrant API key", "Authenticates vector reads and writes."),
      { key: "OPENAI_API_BASE", label: "OpenAI API base", description: "Base URL for an OpenAI-compatible provider.", defaultValue: "https://api.openai.com/v1", required: true },
    ],
    setupChecklist: [
      n8nSetup,
      "In n8n, add a Qdrant credential for http://qdrant:6333 using QDRANT_API_KEY from Variables.",
      "Set OLLAMA_BASE_URL to your Mac Mini or OPENAI_API_BASE to your provider. Use that URL in the n8n model credential and keep API keys there.",
      "Create a collection matching the embedding dimensions, then test a write and retrieval.",
    ],
  },
];
