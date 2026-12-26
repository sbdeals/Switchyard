import { N8N_IMAGE } from "../blueprint/images";
import type { Definition, Service, StackVariable } from "./types";

const zone: StackVariable = {
  name: "TZ", label: "Time zone", required: true, secret: false, default: "UTC",
  pattern: "^[A-Za-z_]{2,32}(?:/[A-Za-z_-]{1,32}){0,2}$",
  description: "Use your local time zone, for example America/New_York or Europe/Paris.",
};

function key(name: string, label: string, purpose: string): StackVariable {
  return {
    name, label, required: true, secret: true, pattern: "^[A-Za-z0-9_-]{32,128}$",
    description: `${purpose} Generate a unique random value of 32 to 128 letters, numbers, underscores or hyphens.`,
  };
}

const databaseKey = key("DB_PASSWORD", "Database password", "Protects saved records.");
const dbPassword = "${DB_PASSWORD:?Set DB_PASSWORD}";
const database: Service = {
  name: "db", image: "postgres:17.12-alpine@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325", description: "Stores records in a private database.",
  environment: { POSTGRES_DB: "records", POSTGRES_USER: "records", POSTGRES_PASSWORD: dbPassword },
  volumes: ["database:/var/lib/postgresql/data"],
  healthcheck: ["CMD", "pg_isready", "-U", "records", "-d", "records"],
};
const cache: Service = {
  name: "redis", image: "valkey/valkey:9@sha256:3add1a336a920ea54770a001ab6feb3da5fceea96a40373a3a2cd469b815f0b7",
  description: "Queues work for the background workers.",
  volumes: ["queue:/data"], healthcheck: ["CMD", "valkey-cli", "ping"],
};
const archiveKey = key("ARCHIVE_KEY", "Archive signing key", "Protects document sessions.");
const archive: Service = {
  name: "archive", image: "ghcr.io/paperless-ngx/paperless-ngx:3.6.3@sha256:51992fd0d2b070a52c55b389025ee13d80991f05828f3c07b360e15d6a58b517", port: 8000,
  description: "Indexes scanned documents for private full-text search.",
  environment: {
    PAPERLESS_DBHOST: "db", PAPERLESS_DBUSER: "records", PAPERLESS_DBNAME: "records",
    PAPERLESS_DBPASS: dbPassword, PAPERLESS_REDIS: "redis://redis:6379",
    PAPERLESS_SECRET_KEY: "${ARCHIVE_KEY:?Set ARCHIVE_KEY}", PAPERLESS_TIME_ZONE: "${TZ}",
  },
  volumes: [
    "index:/usr/src/paperless/data", "documents:/usr/src/paperless/media",
    "inbox:/usr/src/paperless/consume", "exports:/usr/src/paperless/export",
  ],
  dependsOn: ["db", "redis"],
};

const start = "Create a separate Compose project. Add the preview and set each required secret in its private environment. Start it on a trusted server.";
const access = "Keep web ports private. Connect your sign-in gateway to the project network and use HTTPS for the listed web apps.";
const close = "Back up the named storage and private settings separately. Restore a sample in a test project before going live.";

const law: Definition = {
  id: "law-firm", name: "Law Firm Case & Discovery Vault", category: "Regulated",
  summary: "Keep matter files searchable and review selected excerpts with a model running inside your office.",
  hardLocalAiOnly: true,
  privacy: { ai: "local", egress: "No external connections. Every service uses an isolated network. Only local Ollama can answer model requests." },
  env: [zone, databaseKey, archiveKey, key("REVIEW_KEY", "Review signing key", "Protects the local review desk.")],
  services: [
    archive, database, cache,
    {
      name: "ollama", image: "ollama/ollama:0.40.26@sha256:668c3d617fb5909328accbb74eb435e2fde5573a6b8227636c6d90fa0abf52b5", description: "Runs preloaded models without cloud access.",
      volumes: ["models:/root/.ollama"], environment: { OLLAMA_NO_CLOUD: "1", OLLAMA_HOST: "0.0.0.0:11434" },
    },
    {
      name: "review", image: "ghcr.io/open-webui/open-webui:v0.14.3", port: 8080,
      description: "Provides a private review desk connected only to the local model.",
      environment: {
        OLLAMA_BASE_URL: "http://ollama:11434", ENABLE_OPENAI_API: "false", ENABLE_DIRECT_CONNECTIONS: "false",
        ENABLE_WEB_SEARCH: "false", ENABLE_PERSISTENT_CONFIG: "false", OFFLINE_MODE: "true",
        HF_HUB_OFFLINE: "1", RAG_EMBEDDING_MODEL_AUTO_UPDATE: "false", ENABLE_COMMUNITY_SHARING: "false",
        WEBUI_AUTH: "true", WEBUI_SECRET_KEY: "${REVIEW_KEY:?Set REVIEW_KEY}",
      },
      volumes: ["review:/app/backend/data"], dependsOn: ["ollama"],
    },
  ],
  guide: [
    "Ask your administrator for a dedicated offline server. Bring in the approved images and an Ollama model on checked media.",
    start,
    "Copy the approved model store into the models volume. Keep every service on the isolated network and disable web access on review workstations.",
    "Attach an inbound-only sign-in gateway to the private network for Archive and Review over HTTPS. Leave the vault and inference networks isolated. Never publish Ollama.",
    "Create the first administrator accounts in private. Grant each team access only to its own matters and turn off open registration.",
    "Try a sample file and a local question. Confirm outside connections fail before adding case material. Check all answers against the original.",
    close,
  ],
};

const finance: Definition = {
  id: "personal-finance", name: "Personal Finance & Receipt Vault", category: "Home",
  summary: "Match budget entries to scanned receipts without sending account activity to outside services.",
  hardLocalAiOnly: false, privacy: { ai: "none", egress: "Offline by default. Import statements from files. Bank syncing is unavailable." },
  env: [zone, databaseKey, archiveKey],
  services: [
    {
      name: "budget", image: "actualbudget/actual-server:26.12.0", port: 5006,
      description: "Hosts the household budget.", volumes: ["budget:/data"],
    },
    archive, database, cache,
  ],
  guide: [
    start, access,
    "Open Budget, set a password and create a household file. Enable its encryption and store the recovery key safely.",
    "Create the Archive administrator and limit receipt access to household members.",
    "Import one statement file. Scan its receipt into Archive, then add the document number to the matching budget entry.",
    "Check the amount and date before approving each match. Keep originals until you have tested recovery.",
    close,
  ],
};

const analytics: Definition = {
  id: "saas-analytics", name: "SaaS Analytics & Status Page", category: "Business",
  summary: "Count visits and give customers a status page that shows interruptions and service recovery.",
  hardLocalAiOnly: false,
  privacy: { ai: "none", egress: "Only the status monitor has internet access. Restrict its outbound traffic to approved public checks at the firewall." },
  env: [zone, databaseKey, key("APP_SECRET", "Analytics signing key", "Secures analytics sessions.")],
  services: [
    {
      name: "analytics", image: "ghcr.io/umami-software/umami:3.5.1@sha256:3a7d6bc4a873db874c0674fd38cddb2507d416dc7beccacd19e2d196d02222a0", port: 3000,
      description: "Measures visits with Umami.",
      environment: {
        DATABASE_URL: `postgresql://records:${dbPassword}@db:5432/records`,
        APP_SECRET: "${APP_SECRET:?Set APP_SECRET}", DISABLE_TELEMETRY: "1",
      },
      dependsOn: ["db"],
    },
    database,
    {
      name: "status", image: "louislam/uptime-kuma:2.5.13@sha256:d4cc60d8f4f2b103425ae4206ddbb2f2cc8f01b3280c7b9f9b4f1a5dc9eb279e", port: 3001,
      description: "Checks availability and publishes selected results.",
      internet: true, volumes: ["status:/app/data"],
    },
  ],
  guide: [
    start, access,
    "Change the default analytics password and create the status owner before granting access.",
    "Add your website in Analytics. Copy its tracking snippet to the site and confirm a test visit appears.",
    "Add a check for each public service in Status. Keep credentials, private addresses and customer details out of checks.",
    "Choose which checks customers can see. Route only the public status page and tracking paths through your gateway.",
    "Pause one test service, confirm the notice appears and verify that it clears when service returns.",
    close,
  ],
};

const media: Definition = {
  id: "family-media", name: "Family Photo & Media Cloud", category: "Home",
  summary: "Back up phone photos with Immich and give each family member a Jellyfin library.",
  hardLocalAiOnly: false, privacy: { ai: "local", egress: "Internal network only. Preload search models and media artwork offline." },
  env: [zone, databaseKey],
  services: [
    {
      name: "immich-server", image: "ghcr.io/immich-app/immich-server:v4.0.1", port: 2283,
      description: "Receives phone backups and manages albums.",
      environment: { DB_HOSTNAME: "database", DB_USERNAME: "records", DB_PASSWORD: dbPassword, DB_DATABASE_NAME: "records", REDIS_HOSTNAME: "redis" },
      volumes: ["photos:/data", "thumbnails:/cache"], dependsOn: ["database", "redis", "immich-machine-learning"],
    },
    {
      name: "immich-machine-learning", image: "ghcr.io/immich-app/immich-machine-learning:v4.0.1",
      description: "Indexes photos on your own machine.", volumes: ["search:/cache"],
    },
    {
      ...database, name: "database",
      image: "ghcr.io/immich-app/postgres:19-vectorchord1.5.0@sha256:863f1c5e9c787db7f8f3e3317eec2207d64d56e4798ef66b5cc7462f11e5cef4",
      environment: { ...database.environment, POSTGRES_INITDB_ARGS: "--data-checksums" },
    },
    cache,
    {
      name: "jellyfin", image: "jellyfin/jellyfin:10.11.8", port: 8096,
      description: "Streams a separate media library with read-only access.",
      volumes: ["jellyfin:/config", "transcode:/cache", "movies:/media:ro"],
    },
  ],
  guide: [
    "Check that the server has room for the phone library, video collection and a second backup.", start, access,
    "Create a private Immich owner account and invite each family member separately. Turn off smart search until a local model is loaded into search storage.",
    "Connect one phone and upload a test album. Confirm other accounts cannot see it until you share it.",
    "Copy movies into the movies volume. Add /media as a Jellyfin library and choose viewing limits for each profile.",
    "Keep phone originals until you can restore photos and the database from the same backup.",
    close,
  ],
};

const homeNetwork: Definition = {
  id: "home-network", name: "Home Network & Ad-Block/VPN Stack", category: "Home",
  summary: "Filter unwanted domains with AdGuard Home and use the same protection away from home through WireGuard.",
  hardLocalAiOnly: false,
  privacy: { ai: "none", egress: "The filter can fetch lists and look up names. VPN clients can reach the internet. Only WireGuard UDP port 51820 is published." },
  env: [zone, {
    name: "VPN_PORT", label: "Private management port", description: "Use an unused internal port between 51000 and 51999 for the VPN settings page.",
    required: true, secret: false, default: "51821", pattern: "^51[0-9]{3}$",
  }],
  services: [
    {
      name: "filter", image: "adguard/adguardhome:v1.0.3", port: 3000, internet: true,
      description: "Filters DNS requests from trusted devices.",
      volumes: ["filter-work:/opt/adguardhome/work", "filter-settings:/opt/adguardhome/conf"],
    },
    {
      name: "vpn", image: "ghcr.io/wg-easy/wg-easy:15.5.0@sha256:071f79a639e9361123a5e57733107320207b844ddbbd92dfa6962f541fe8aac8", port: 51821, internet: true,
      description: "Connects remote devices to your home network.",
      environment: { PORT: "${VPN_PORT}", INSECURE: "false" },
      volumes: ["vpn:/etc/wireguard"], dependsOn: ["filter"],
    },
  ],
  guide: [
    "Ask your administrator to enable WireGuard on the Linux server and check that 10.42.42.0/24 is unused. Save your existing router settings.",
    start, access,
    "Open Filter on port 3000, create an administrator and keep that management port. Choose an upstream provider and turn on a blocking list.",
    "Open the VPN settings on the chosen private port. Create the owner and set client DNS to the filter at 10.42.42.42.",
    "Forward only UDP 51820 from the router. Keep DNS and both management pages private.",
    "Add one VPN profile per device. Test a blocked domain over mobile data and remove a test profile to verify revocation.",
    "For local devices, point the router's private DNS relay at the filter. Keep your saved settings handy to undo the change.",
    close,
  ],
};

const git: Definition = {
  id: "git-ci", name: "Self-Hosted Git + CI Runner", category: "Business",
  summary: "Keep source code in Gitea and test trusted changes on a dedicated, offline runner.",
  hardLocalAiOnly: false,
  privacy: { ai: "none", egress: "The runner can reach Gitea only. No Docker socket, external downloads or public registration." },
  env: [zone, databaseKey, {
    name: "RUNNER_TOKEN", label: "Runner registration token", secret: true, required: false, pattern: "^[A-Za-z0-9_-]{16,256}$",
    description: "Create this in the private repository settings when adding the optional runner.",
  }],
  services: [
    {
      name: "git", image: "gitea/gitea:28.5.0@sha256:619803f3608fee9d3689e7747343f09ca341230a0c32122740802609b097fa3d", port: 3000, description: "Hosts private repositories and reviews.",
      environment: {
        GITEA__database__DB_TYPE: "postgres", GITEA__database__HOST: "db:5432", GITEA__database__NAME: "records",
        GITEA__database__USER: "records", GITEA__database__PASSWD: dbPassword, GITEA__actions__ENABLED: "true",
        GITEA__service__DISABLE_REGISTRATION: "true", GITEA__service__REQUIRE_SIGNIN_VIEW: "true",
      },
      volumes: ["git:/data"], dependsOn: ["db"],
    },
    database,
    {
      name: "runner", image: "gitea/runner:6.2.1@sha256:cb9bf40fc1909f1443920a6970ebfa084a1285f2df0cbef884018a373ef0bbf0", description: "Runs shell checks for one trusted repository inside its own container.",
      environment: {
        GITEA_INSTANCE_URL: "http://git:3000", GITEA_RUNNER_REGISTRATION_TOKEN: "${RUNNER_TOKEN:-}",
        GITEA_RUNNER_LABELS: "private-checks:host",
      },
      volumes: ["runner:/data"], dependsOn: ["git"],
    },
  ],
  guide: [
    start, access,
    "Finish private Gitea setup. Create your administrator, turn on two-step sign-in and invite only your team.",
    "Create a private repository and protect its main branch. Add a repository runner in Actions and store its token as RUNNER_TOKEN.",
    "Enable the ci Compose profile and start the runner. After registration revoke the token, clear it from settings and recreate the runner with its saved storage.",
    "Choose private-checks as the job label. Use simple shell checks with local tools. Keep untrusted submissions and outside actions off this runner.",
    "Push a sample change and confirm a failed check prevents merging.",
    close,
  ],
};

function inbox(
  id: string, name: string, summary: string, tasks: string[], dueHours: number, instructions: string[],
): Definition {
  const medical = id === "medical-intake";
  return {
    id, name, summary, category: medical ? "Regulated" : "Business", hardLocalAiOnly: false,
    privacy: {
      ai: "none",
      egress: "Offline by default. Staff use a protected form. Only reference numbers, task types and due times go to the board.",
    },
    env: [zone, databaseKey, key("CREDENTIAL_KEY", "Automation encryption key", "Keep this key to unlock saved connections.")],
    inbox: { tasks, dueHours },
    services: [
      {
        name: "automation", image: N8N_IMAGE, port: 5678,
        description: `Creates due dates and routes ${tasks.join(", ").toLowerCase()} tasks.`,
        volumes: ["automation:/home/node/.n8n"], dependsOn: ["db", "board"],
        environment: {
          N8N_ENCRYPTION_KEY: "${CREDENTIAL_KEY:?Set CREDENTIAL_KEY}", GENERIC_TIMEZONE: "${TZ}",
          DB_TYPE: "postgresdb", DB_POSTGRESDB_HOST: "db", DB_POSTGRESDB_DATABASE: "records",
          DB_POSTGRESDB_USER: "records", DB_POSTGRESDB_PASSWORD: dbPassword,
          N8N_ENFORCE_SETTINGS_FILE_PERMISSIONS: "true",
          N8N_BLOCK_ENV_ACCESS_IN_NODE: "true", N8N_DIAGNOSTICS_ENABLED: "false", N8N_VERSION_NOTIFICATIONS_ENABLED: "false",
          N8N_COMMUNITY_PACKAGES_ENABLED: "false", EXECUTIONS_DATA_SAVE_ON_SUCCESS: "none",
          EXECUTIONS_DATA_SAVE_ON_ERROR: "none", EXECUTIONS_DATA_SAVE_MANUAL_EXECUTIONS: "false",
        },
      },
      database,
      {
        name: "board", image: "kanboard/kanboard:v1.2.60", port: 80,
        description: "Shows staff assignments, deadlines and completed work.",
        volumes: ["board:/var/www/app/data"],
      },
    ],
    guide: [
      start, access,
      "Create the automation owner. Change the default Kanboard password and create a private project numbered 1. For a different number edit project_id in the workflow.",
      "Save the workflow preview as a JSON file and import it into n8n. Set Basic Auth for the staff form. Use a separate Kanboard account and its API token for the board step.",
      ...instructions,
      "Submit a sample reference. Confirm a matching card and due time appear on the board before publishing the workflow. Keep the form behind staff sign-in.",
      close,
    ],
  };
}

export const definitions: Definition[] = [
  inbox("medical-intake", "Medical/Dental Intake & Reminder Bot",
    "Turn appointment references into private staff reminders. Keep clinical details in your existing patient system.",
    ["Intake review", "Reminder call", "Reschedule"], 2, [
      "Give the reception team access. Use a reference from your scheduling system. Leave names and health details out of the form.",
      "Submit reminders during the daily appointment review. Check the board for calls due in the next two hours. Verify consent before contacting anyone.",
      "Ask your privacy lead to review access, records handling and retention before use.",
    ]),
  law,
  inbox("real-estate", "Real Estate Lead & Showing Router",
    "Route buyer and seller inquiries by task type and give agents a one-hour follow-up target.",
    ["Buyer inquiry", "Seller inquiry", "Showing request"], 1, [
      "Assign a lead agent and a showing agent. In Kanboard add automatic actions that assign each task tag to the right agent.",
      "Enter the lead number and task type. Confirm the property is available before offering a time. Close the card after updating your calendar.",
    ]),
  inbox("ecommerce", "E-Commerce Order & Support Desk",
    "Track orders, delivery problems and returns with an owner and a four-hour response deadline.",
    ["Order review", "Delivery issue", "Return request"], 4, [
      "Set up Incoming, Waiting for store and Resolved columns. Assign returns and shipping tags to separate team members.",
      "Submit an order number only. Leave payment data in the checkout system. Match the number against the store before approving a refund.",
    ]),
  inbox("restaurant", "Restaurant/Cafe Catering & Review Responder",
    "Sort catering inquiries and review replies into a shift queue with a six-hour follow-up deadline.",
    ["Catering quote", "Review reply", "Manager follow-up"], 6, [
      "Set up Kitchen, Front desk and Manager review columns. Assign catering quotes to the kitchen lead.",
      "Use the booking or review reference. Check availability before offering a quote. Draft replies privately and ask a manager to approve them before posting.",
    ]),
  analytics, finance, media, homeNetwork, git,
];
