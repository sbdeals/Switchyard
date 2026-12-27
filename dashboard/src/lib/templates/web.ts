import { generated, nocodb, postgres } from "./services";
import type { CuratedTemplate } from "./types";

const analyticsDb = postgres("analytics-db", "UMAMI_DB_PASSWORD", "Umami sites, events and reports");
const signingDb = postgres("signing-db", "DOCUSEAL_DB_PASSWORD", "DocuSeal forms and submissions");
const portalDb = postgres("portal-db", "PORTAL_DB_PASSWORD", "NocoDB client records");
const portal = nocodb("portal-db", "PORTAL_DB_PASSWORD");

export const webTemplates: CuratedTemplate[] = [
  {
    id: "business-web-analytics",
    name: "Business Website & Privacy Analytics",
    category: "web-saas",
    useCase: "Publishing and private traffic reports",
    description: "Publish a company site and newsletter with Ghost. Add Umami’s tracking script to see which pages and campaigns bring in visitors.",
    tags: ["blog", "CMS", "newsletter", "traffic", "privacy", "marketing"],
    primaryService: { serviceName: "ghost", port: 2368 },
    services: [
      { name: "ghost", displayName: "Ghost", role: "Website and newsletter", image: "ghost:5.114.1-alpine", port: 2368 },
      { name: "mysql", displayName: "MySQL", role: "Ghost posts and members", image: "mysql:8.4.4", port: 3306, isDatabase: true },
      { name: "umami", displayName: "Umami", role: "Privacy analytics", image: "ghcr.io/umami-software/umami:postgresql-v2.17.0", port: 3000 },
      analyticsDb.service,
    ],
    composeFile: `services:
  ghost:
    image: ghost:5.114.1-alpine
    restart: unless-stopped
    expose: ["2368"]
    depends_on:
      mysql:
        condition: service_healthy
    environment:
      url: \${GHOST_URL}
      database__client: mysql
      database__connection__host: mysql
      database__connection__database: ghost
      database__connection__user: ghost
      database__connection__password: \${GHOST_DB_PASSWORD}
    volumes:
      - ghost-content:/var/lib/ghost/content
    healthcheck:
      test: ["CMD", "node", "-e", "require('http').get('http://127.0.0.1:2368/', r => process.exit(r.statusCode < 400 ? 0 : 1))"]
      interval: 30s
      timeout: 5s
      retries: 5
      start_period: 90s
  mysql:
    image: mysql:8.4.4
    restart: unless-stopped
    environment:
      MYSQL_ROOT_HOST: localhost
      MYSQL_ROOT_PASSWORD: \${MYSQL_ROOT_PASSWORD}
      MYSQL_DATABASE: ghost
      MYSQL_USER: ghost
      MYSQL_PASSWORD: \${GHOST_DB_PASSWORD}
    volumes:
      - mysql-data:/var/lib/mysql
    healthcheck:
      test: ["CMD", "mysqladmin", "ping", "-h", "127.0.0.1", "--silent"]
      interval: 10s
      timeout: 5s
      retries: 10
      start_period: 30s
  umami:
    image: ghcr.io/umami-software/umami:postgresql-v2.17.0
    restart: unless-stopped
    init: true
    expose: ["3000"]
    depends_on:
      analytics-db:
        condition: service_healthy
    environment:
      DATABASE_URL: postgresql://app:\${UMAMI_DB_PASSWORD}@analytics-db:5432/app
      APP_SECRET: \${UMAMI_APP_SECRET}
      UMAMI_ADMIN_PASSWORD: \${UMAMI_ADMIN_PASSWORD}
      DISABLE_TELEMETRY: "1"
    # Umami 2.17 seeds a public login during check-db. Replace it before
    # serving HTTP. The transaction preserves later changes across restarts.
    command:
      - /bin/sh
      - -ec
      - |
        yarn check-db
        node <<'JS'
        const { PrismaClient } = require('@prisma/client');
        const db = new PrismaClient();
        db.$$transaction(async tx => {
          await tx.$$executeRawUnsafe('CREATE TABLE IF NOT EXISTS switchyard_setup (name text PRIMARY KEY)');
          const firstRun = await tx.$$executeRawUnsafe("INSERT INTO switchyard_setup VALUES ('umami') ON CONFLICT DO NOTHING");
          if (!firstRun) return;
          const initial = process.env.UMAMI_ADMIN_PASSWORD;
          if (!initial || initial.length < 24) throw new Error();
          await tx.$$executeRawUnsafe('CREATE EXTENSION IF NOT EXISTS pgcrypto');
          const rows = await tx.$$executeRawUnsafe(
            \`UPDATE "user" SET password = crypt($$1, gen_salt('bf', 12)) WHERE username = 'admin'\`, initial
          );
          if (rows !== 1) throw new Error();
        }).catch(() => {
          console.error('Umami admin initialization failed.');
          process.exitCode = 1;
        }).finally(() => db.$$disconnect());
        JS
        unset UMAMI_ADMIN_PASSWORD
        yarn update-tracker
        exec node server.js
    healthcheck:
      test: ["CMD", "curl", "-fsS", "http://127.0.0.1:3000/api/heartbeat"]
      interval: 30s
      timeout: 5s
      retries: 5
      start_period: 90s
${analyticsDb.yaml}
volumes:
  ghost-content:
  mysql-data:
  analytics-db-data:
`,
    envSpec: [
      { key: "GHOST_URL", label: "Website URL", description: "Canonical URL for Ghost links and redirects, including the protocol.", defaultValue: "http://localhost:2368", required: true },
      generated("GHOST_DB_PASSWORD", "Ghost database password", "MySQL credentials for the Ghost user.", "alnum32"),
      generated("MYSQL_ROOT_PASSWORD", "MySQL root password", "Local database administration only.", "alnum32"),
      ...analyticsDb.env,
      generated("UMAMI_APP_SECRET", "Umami signing key", "Protects Umami sessions."),
      generated("UMAMI_ADMIN_PASSWORD", "Initial Umami login", "First login for the Umami admin account.", "alnum32"),
    ],
    setupChecklist: [
      "Apply security updates before publishing. Use private HTTPS domains for ghost (2368) and umami (3000) during setup.",
      "Set GHOST_URL in Variables to the full site URL, redeploy and create the owner account at /ghost/.",
      "Sign in to Umami as admin with UMAMI_ADMIN_PASSWORD from Variables and change it.",
      "Add your site in Umami, paste its script into Ghost’s site header under Code Injection and verify a visit.",
    ],
  },
  {
    id: "client-portal-docs",
    name: "Client Portal, Forms & E-Signatures",
    category: "web-saas",
    useCase: "Client onboarding and agreements",
    description: "Collect intake forms and track client records in NocoDB. Send agreements through DocuSeal and keep signed submissions in a separate database.",
    tags: ["clients", "onboarding", "contracts", "signing", "PDF", "no-code", "CRM"],
    primaryService: { serviceName: "docuseal", port: 3000 },
    services: [
      { name: "docuseal", displayName: "DocuSeal", role: "PDF forms and signatures", image: "docuseal/docuseal:1.9.3", port: 3000 },
      signingDb.service,
      portal.service,
      portalDb.service,
    ],
    composeFile: `services:
  docuseal:
    image: docuseal/docuseal:1.9.3
    restart: unless-stopped
    expose: ["3000"]
    depends_on:
      signing-db:
        condition: service_healthy
    environment:
      DATABASE_URL: postgresql://app:\${DOCUSEAL_DB_PASSWORD}@signing-db:5432/app
      SECRET_KEY_BASE: \${DOCUSEAL_SECRET_KEY_BASE}
      FORCE_SSL: "true"
    volumes:
      - docuseal-data:/data/docuseal
    healthcheck:
      test: ["CMD", "ruby", "-rnet/http", "-e", "exit(Net::HTTP.get_response(URI('http://127.0.0.1:3000/')).code.to_i < 400)"]
      interval: 30s
      timeout: 5s
      retries: 5
      start_period: 60s
${signingDb.yaml}
${portal.yaml}
${portalDb.yaml}
volumes:
  docuseal-data:
  signing-db-data:
  nocodb-data:
  portal-db-data:
`,
    envSpec: [
      ...signingDb.env,
      generated("DOCUSEAL_SECRET_KEY_BASE", "DocuSeal signing key", "Keep this Rails key with your encrypted backups."),
      ...portal.env,
      ...portalDb.env,
    ],
    setupChecklist: [
      "Apply security updates. Assign private HTTPS domains to docuseal (3000) and nocodb (8080) in Domains.",
      "Create the owner accounts before sharing access. Restrict signups in NocoDB.",
      "Configure outgoing mail in DocuSeal, upload an agreement and test a signature.",
      "Create a client table with an intake form and signing status in NocoDB. Verify access with a test client before inviting others.",
    ],
  },
];
