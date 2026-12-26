import { Activity, Boxes, Globe, Layers, Route, ShieldCheck } from "lucide-react";

export const destinations = {
  "/": { label: "Workspace", title: "Services", icon: Boxes },
  "/workflows": { label: "Automations", title: "Workflow studio", icon: Route },
  "/publisher": { label: "Website", title: "Website publisher", icon: Globe },
  "/stacks": { label: "Stacks & AI", title: "Stack catalog", icon: Layers },
  "/ops": { label: "Health", title: "Service health", icon: Activity },
  "/backups": { label: "Backups", title: "Backups and recovery", icon: ShieldCheck },
} as const;

export type PlatformPath = keyof typeof destinations;
export const primaryPaths = ["/", "/workflows", "/publisher", "/stacks"] as const;
export const healthPaths = ["/ops", "/backups"] as const;
