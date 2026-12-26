import type { Provider } from "./import-types";

/** Offline exercises. Environment entries use references or request operator input. */
export const migrationSamples: Record<Provider, { filename: string; content: string }> = {
  railway: {
    filename: "railway.json",
    // Bundle the per-service Railway configurations for one inventory pass.
    content: JSON.stringify({
      services: {
        web: {
          build: { builder: "NIXPACKS", buildCommand: "npm run build" },
          deploy: { startCommand: "npm start", healthcheckPath: "/healthz", numReplicas: 2 },
          variables: {
            PORT: "3000",
            DATABASE_URL: "${{Postgres.DATABASE_URL}}",
            QUEUE_HOST: "${{queue.RAILWAY_PRIVATE_DOMAIN}}",
          },
        },
        worker: {
          build: { builder: "DOCKERFILE", dockerfilePath: "Dockerfile" },
          deploy: { startCommand: "node worker.js", numReplicas: 2 },
          variables: { DATABASE_URL: "${{Postgres.DATABASE_URL}}" },
        },
      },
    }, null, 2),
  },
  render: {
    filename: "render.yaml",
    content: `services:
  - type: web
    name: orders
    runtime: node
    buildCommand: npm run build
    startCommand: npm start
    healthCheckPath: /healthz
    numInstances: 2
    envVars:
      - key: DATABASE_URL
        fromDatabase:
          name: orders-db
          property: connectionString
      - key: SESSION_SECRET
        sync: false
  - type: worker
    name: invoices
    runtime: docker
    dockerfilePath: ./Dockerfile
    dockerCommand: node worker.js
    disk:
      name: pending
      mountPath: /var/invoices
      sizeGB: 10
    envVars:
      - key: DATABASE_URL
        fromDatabase:
          name: orders-db
          property: connectionString
  - type: cron
    name: digest
    runtime: node
    schedule: "0 8 * * *"
    buildCommand: npm ci
    startCommand: node digest.js
databases:
  - name: orders-db
    postgresMajorVersion: "16"
`,
  },
  vercel: {
    filename: "vercel.json",
    content: JSON.stringify({
      framework: "nextjs",
      buildCommand: "npm run build",
      functions: { "api/middleware.ts": { runtime: "edge" } },
      crons: [{ path: "/api/reindex", schedule: "0 1 * * *" }],
      env: { KV_REST_API_URL: "@kv-url", BLOB_READ_WRITE_TOKEN: "@blob-token" },
    }, null, 2),
  },
  heroku: {
    filename: "Procfile",
    content: `web: node server.js
worker: node worker.js
release: npm run migrate
`,
  },
  compose: {
    filename: "docker-compose.yml",
    content: `services:
  web:
    build: .
    command: npm start
    ports:
      - "127.0.0.1:3000:3000"
    environment:
      DATABASE_URL: \${DATABASE_URL:?required}
      LOG_LEVEL: \${LOG_LEVEL:-info}
    healthcheck:
      test: ["CMD", "curl", "-f", "http://localhost:3000/healthz"]
      interval: 30s
    depends_on: [db]
  worker:
    build: .
    command: node worker.js
    environment:
      - DATABASE_URL
    volumes:
      - ./exports:/app/exports
    deploy:
      replicas: 2
  db:
    image: postgres:16
    environment:
      POSTGRES_PASSWORD: \${POSTGRES_PASSWORD:?required}
    volumes:
      - pgdata:/var/lib/postgresql/data
volumes:
  pgdata: {}
`,
  },
};
