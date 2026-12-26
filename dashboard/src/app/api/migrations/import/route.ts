import { importMigration } from "@/lib/migrations/importer";
import { MAX_IMPORT_BYTES, providers } from "@/lib/migrations/import-types";
import { plannerPost, PlannerPayloadTooLarge } from "@/lib/planner-api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  return plannerPost(request, ["content", "filename", "provider"], "Check the file syntax, name and provider.",
    ({ content, filename, provider }) => {
      if (typeof content !== "string" || (filename !== undefined && typeof filename !== "string")) throw new Error();
      if (Buffer.byteLength(content) > MAX_IMPORT_BYTES) throw new PlannerPayloadTooLarge();
      const selected = providers.find((name) => name === provider);
      if (provider !== undefined && !selected) throw new Error();
      return importMigration({ content, filename, provider: selected });
    });
}
