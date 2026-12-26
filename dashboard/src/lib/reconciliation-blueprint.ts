// The dashboard Docker build context excludes kits/. A parity test checks this
// bundled copy against kits/reconciliation-bot/switchyard.blueprint.yaml.
export const reconciliationBlueprint = `services:
  reconciliation-bot:
    build:
      context: "\${RECONCILIATION_CONTEXT:-https://github.com/sbdeals/Switchyard.git#:kits/reconciliation-bot}"
    restart: unless-stopped
    expose: ["8080"]
    environment:
      BOT_PASSWORD: "\${BOT_PASSWORD:?Set BOT_PASSWORD}"
      PUBLIC_ORIGIN: "\${PUBLIC_ORIGIN:-}"
      LOCAL_AI_ONLY: "\${LOCAL_AI_ONLY:-true}"
      SWITCHYARD_AI_BASE_URL: "\${SWITCHYARD_AI_BASE_URL:-}"
      SWITCHYARD_AI_MODEL: "\${SWITCHYARD_AI_MODEL:-llama3.2}"
    volumes:
      - ledger:/app/data
    read_only: true
    cap_drop: [ALL]
    security_opt:
      - no-new-privileges:true
    healthcheck:
      test: ["CMD", "wget", "-qO", "/dev/null", "http://127.0.0.1:8080/health"]
      interval: 30s
      timeout: 5s
      start_period: 10s
      retries: 3

volumes:
  ledger:
`;

/** Release images carry the semver from their v* tag. Keep the kit on that
 * release across redeploys unless an operator overrides the Git context. */
export function reconciliationBlueprintForVersion(version: string | undefined) {
  return version && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)
    ? reconciliationBlueprint.replace(".git#:", `.git#v${version}:`)
    : reconciliationBlueprint;
}
