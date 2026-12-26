// Serializable domain shared by the studio, deterministic runner and API.
// Provider credentials and local service addresses live only on the server.
export const presetIds = ["plumber", "clinic", "restaurant", "cpa", "custom"] as const;
export type PresetId = typeof presetIds[number];
export const dispositions = ["New", "Callback Scheduled", "Dispatched", "Resolved"] as const;
export type Disposition = typeof dispositions[number];
export const afterHoursRoutes = ["voicemail", "callback", "transfer"] as const;
export type AfterHoursRoute = typeof afterHoursRoutes[number];

export interface BusinessHours {
  timeZone: string;
  days: number[]; // Sunday = 0
  open: string; // HH:mm, local to timeZone
  close: string;
  afterHours: AfterHoursRoute;
}

export interface CaptureField {
  key: string;
  label: string;
  required: boolean;
}

export interface CallAgent {
  id: string; // empty on unsaved drafts
  preset: PresetId;
  name: string;
  greeting: string;
  persona: string;
  hours: BusinessHours;
  escalation: {
    keywords: string[];
    frustration: boolean;
    vip: boolean;
    voicemailFallback: boolean;
  };
  fields: CaptureField[];
  localOnly: boolean;
}

export type FlowNodeId = "greeting" | "hours" | "capture" | "escalate" | "voicemail" | "complete";
export interface FlowNode {
  id: FlowNodeId;
  label: string;
  detail: string;
  next: FlowNodeId[];
}

export interface Turn {
  role: "caller" | "agent";
  text: string;
}

export const MAX_UTTERANCES = 30;
export const MAX_UTTERANCE_LENGTH = 1000;

export interface SimulationInput {
  agent: CallAgent;
  utterances: string[];
  afterHours: boolean;
}

export interface SimulationResult {
  transcript: Turn[];
  fields: Record<string, string>;
  activeNode: FlowNodeId;
  afterHours: boolean;
  escalation: "emergency" | "frustration" | "vip" | "after-hours" | null;
  missed: boolean;
}

export interface CallRecord extends SimulationResult {
  id: string;
  agentId: string;
  agentName: string;
  fieldLabels?: Record<string, string>;
  createdAt: string; // ISO 8601
  source: "simulator" | "twilio" | "sip";
  disposition: Disposition;
}
