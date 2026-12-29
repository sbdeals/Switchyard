// The dashboard, CLI, MCP and Agent edit the same Dokploy environment.
// Its v1 checksums track edits to values stored alongside the marker.
export { linkedAppNames, readReferenceEnvironment, ReferenceVariableError, storeReferenceEnvironment } from "@/lib/reference-environment";
