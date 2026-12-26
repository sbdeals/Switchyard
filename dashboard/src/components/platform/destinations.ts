import { Activity, Boxes, Globe, Layers, Route, ShieldCheck } from "lucide-react";

export const destinations = {
  "/": { label: "Services", title: "Services", icon: Boxes },
  "/workflows": { label: "Workflows", title: "Workflow studio", icon: Route },
  "/publisher": { label: "Publisher", title: "Website publisher", icon: Globe },
  "/ops": { label: "Health", title: "Service health", icon: Activity },
  "/backups": { label: "Backups", title: "Backups and recovery", icon: ShieldCheck },
  "/stacks": { label: "Stacks", title: "Stack catalog", icon: Layers },
} as const;

export type PlatformPath = keyof typeof destinations;
