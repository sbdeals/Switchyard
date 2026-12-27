import { json, platformRoute, readJson } from "@/lib/platform/api";
import { buildBlueprint, searchStacks, StackValidationError } from "@/lib/vertical-stacks";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return platformRoute(request, "catalog", async ({ role }) => {
    const params = new URL(request.url).searchParams;
    const query = params.get("q") ?? "";
    const category = params.get("category") ?? undefined;
    if (
      query.length > 128 || params.getAll("q").length > 1 || params.getAll("category").length > 1 ||
      (category !== undefined && category !== "Home" && category !== "Business" && category !== "Regulated")
    ) {
      return json({ error: "Check the search text and stack category." }, 400);
    }
    return json({
      stacks: searchStacks(query.trim(), category),
      canConfigure: role === "owner" || role === "admin",
    });
  });
}

export async function POST(request: Request) {
  return platformRoute(request, "manage", async () => {
    const input = await readJson(request);
    if (
      !input || typeof input !== "object" || Array.isArray(input) ||
      !("id" in input) || typeof input.id !== "string" ||
      Object.keys(input).some((key) => key !== "id" && key !== "values")
    ) {
      return json({ error: "Choose a stack and provide only its public settings." }, 400);
    }
    try {
      return json(buildBlueprint(input.id, "values" in input ? input.values : {}));
    } catch (error) {
      if (error instanceof StackValidationError) return json({ error: error.message }, 400);
      throw error;
    }
  });
}
