import { RecoveryError } from "@/lib/dr-backups";
import { json, platformRoute, readJson } from "@/lib/platform/api";

/** All recovery data, including the audit log, requires a verified manager. */
export function recoveryRoute(
  request: Request,
  run: (scope: string) => Promise<unknown>,
) {
  return platformRoute(request, "manage", async ({ scope }) => {
    try {
      return json(await run(scope));
    } catch (error) {
      // RecoveryError contains only fixed guidance. The platform handles all
      // other failures without reflecting parser, database or provider errors.
      if (error instanceof RecoveryError) return json({ error: error.message }, 400);
      throw error;
    }
  });
}

/** Never accept scope or actor overrides, or silently choose a duplicate ID. */
export function recoveryParams(request: Request, allowed: string[]) {
  const params = new URL(request.url).searchParams;
  for (const key of params.keys()) {
    if (!allowed.includes(key) || params.getAll(key).length !== 1) {
      throw new RecoveryError("Invalid recovery query.");
    }
  }
  return params;
}

export function recoveryMutation(
  request: Request,
  run: (scope: string, input: unknown) => Promise<unknown>,
) {
  return recoveryRoute(request, async (scope) => {
    recoveryParams(request, []);
    return run(scope, await readJson(request));
  });
}
