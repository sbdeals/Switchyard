// The Agent drawer has the same editor, service-scope and redaction rules
// as the dashboard. Use the same handler for both URLs.
export { POST } from "@/app/api/services/postgres/route";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
