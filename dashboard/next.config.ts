import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // The CLI opens numeric loopback URLs even when Next dev starts on localhost.
  allowedDevOrigins: ["127.0.0.1", "[::1]"],
  poweredByHeader: false,
  headers: () => [{
    source: "/:path*",
    headers: [
      { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
      { key: "X-Frame-Options", value: "DENY" },
      { key: "X-Content-Type-Options", value: "nosniff" },
      { key: "Referrer-Policy", value: "same-origin" },
    ],
  }],
  // Self-contained server bundle (.next/standalone) — what the Docker image runs.
  output: "standalone",
  // The data volume holds project receipts and other runtime state. Never
  // package a builder's workspace data into a standalone deployment.
  outputFileTracingExcludes: {
    "/**": ["./data/**/*"],
  },
  // Use the installed TypeScript compiler API. This keeps type checking active
  // in offline builders where child-process stdio cannot carry tsc --showConfig.
  experimental: { useTypeScriptCli: false, proxyClientMaxBodySize: "48mb", agentUpgrade: false },
  logging: { serverFunctions: false },
  // The Agent launches these programs inside its helper containers.
  outputFileTracingIncludes: { "/*": ["./door/door.mjs", "./door/folder.mjs", "./door/kit.mjs", "./door/films.mjs", "./backup/backup.sh", "./backup/README.txt"] },
  // dockerode pulls in docker-modem -> ssh2, which ships a native asset that
  // Turbopack can't bundle. We only use the local Docker socket, so keep these
  // as runtime-external Node modules instead of bundling them. `pg` similarly
  // has optional native deps (pg-native/pg-cloudflare) it require()s lazily.
  serverExternalPackages: ["dockerode", "ssh2", "docker-modem", "cpu-features", "pg"],
};

export default nextConfig;
