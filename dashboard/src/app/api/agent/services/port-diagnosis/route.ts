import { unstable_rethrow } from "next/navigation";
import { apiSessionFailure } from "@/agent/lib/api-auth";
import { PortDiagnosisError, readApplicationPortDiagnosis } from "@/agent/lib/runtime-port-diagnosis.server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const headers = { "Cache-Control": "private, no-store" };

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  if (params.getAll("applicationId").length !== 1 || [...params.keys()].some((key) => key !== "applicationId")) {
    return Response.json({ error: "Invalid application diagnosis request." }, { status: 400, headers });
  }
  try {
    const diagnoses = await readApplicationPortDiagnosis(params.get("applicationId") ?? "");
    return Response.json({ diagnoses }, { headers });
  } catch (error) {
    const denied = apiSessionFailure(error);
    if (denied) return denied;
    unstable_rethrow(error);
    if (error instanceof PortDiagnosisError) {
      return Response.json({ error: error.message }, { status: error.status, headers });
    }
    return Response.json({ error: "Runtime port diagnosis unavailable.", code: "unavailable" }, { status: 503, headers });
  }
}
