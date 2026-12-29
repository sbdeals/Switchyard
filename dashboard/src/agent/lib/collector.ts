// Both entry points must reach the same process-wide collector. It checks service
// ownership, redacts credentials before persistence and records replay evidence.
export { ensureCollector } from "@/lib/collector";
