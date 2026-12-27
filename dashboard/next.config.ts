import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Startup must leave developer-authored instructions alone.
  agentRules: false,
  // The CLI opens the dashboard via numeric loopback. Next dev otherwise
  // blocks /_next assets from that origin when started as localhost.
  allowedDevOrigins: ["127.0.0.1", "[::1]"],
  // Self-contained server bundle (.next/standalone) — what the Docker image runs.
  output: "standalone",
  // The data volume holds project receipts and other runtime state. Never
  // package a builder's workspace data into a standalone deployment.
  outputFileTracingExcludes: {
    "/**": ["./data/**/*"],
  },
  // Use the installed TypeScript compiler API. This keeps type checking active
  // in offline builders where child-process stdio cannot carry tsc --showConfig.
  // A device commit can include 16 MiB of compressed data and a 4 MiB
  // reply, both base64 encoded. Keep the normal login gate on this route.
  // Handlers still enforce their own stream limits (128 KiB for device actions).
  experimental: {
    useTypeScriptCli: false,
    proxyClientMaxBodySize: "27mb",
    agentFeedback: false,
    agentUpgrade: false,
  },
  // dockerode pulls in docker-modem -> ssh2, which ships a native asset that
  // Turbopack can't bundle. We only use the local Docker socket, so keep these
  // as runtime-external Node modules instead of bundling them. `pg` similarly
  // has optional native deps (pg-native/pg-cloudflare) it require()s lazily.
  serverExternalPackages: ["dockerode", "ssh2", "docker-modem", "cpu-features", "pg"],
};

export default nextConfig;
