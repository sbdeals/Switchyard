import { presetIds, type CallAgent, type PresetId } from "./types";

const templates = {
  plumber: {
    name: "Plumber & HVAC dispatch",
    greeting: "Thanks for calling Northstar Plumbing & HVAC. What can we help you fix today?",
    persona: "Be a calm service dispatcher. Ask what broke, where the work is needed and how to reach the caller. Flag emergencies immediately. Never promise an arrival time.",
    keywords: ["emergency", "flood", "flooding", "burst pipe", "gas leak", "no heat"],
    examples: [
      "My water heater is leaking.",
      "I'm Sam Reed, call me at 202-555-0142.",
      "The address is 18 Willow Lane.",
      "A burst pipe is flooding the basement!",
    ],
  },
  clinic: {
    name: "Medical & dental intake",
    greeting: "Welcome to Meadow Clinic. Are you calling about an appointment or a message for the office?",
    persona: "Use a warm, discreet tone. Collect only scheduling details and a callback number. Do not request a medical history, diagnose symptoms or give treatment advice.",
    keywords: ["emergency", "urgent", "severe pain", "trouble breathing", "bleeding"],
    examples: [
      "I need to reschedule a dental cleaning for Monday.",
      "My name is Taylor Lane.",
      "Please call 202-555-0151 after lunch.",
      "I have an urgent message for the dentist.",
    ],
  },
  restaurant: {
    name: "Catering & reservations",
    greeting: "Thanks for calling Juniper Kitchen. How can we help with your reservation or catering plans?",
    persona: "Be a welcoming host. Record the event type, party size and preferred date. Ask for contact details so the team can confirm availability.",
    keywords: ["allergy", "emergency", "same day catering"],
    examples: [
      "I'd like a reservation for 6 on Friday.",
      "We need catering for 40 guests.",
      "This is Alex Park. Call 202-555-0109.",
      "One guest has a food allergy.",
    ],
  },
  cpa: {
    name: "CPA & bookkeeping receptionist",
    greeting: "Welcome to Cedar Books. What can our accounting team help you with?",
    persona: "Be clear and professional. Record the service and deadline, then arrange a callback. Never request bank details, tax IDs or account credentials.",
    keywords: ["audit notice", "deadline today", "fraud", "emergency"],
    examples: [
      "I need help with monthly bookkeeping.",
      "I'm Casey Bell. Call 202-555-0132.",
      "We have a payroll question due Friday.",
      "We received an audit notice today.",
    ],
  },
  custom: {
    name: "Custom receptionist",
    greeting: "Thanks for calling. How can I help you today?",
    persona: "Listen carefully. Ask one question at a time and collect enough detail for a follow-up.",
    keywords: ["emergency", "urgent"],
    examples: [
      "Can I schedule a consultation?",
      "My name is Robin Fox.",
      "You can reach me at 202-555-0103.",
      "I'm frustrated and need to speak to a manager.",
    ],
  },
};

export const examples = Object.fromEntries(
  presetIds.map(id => [id, templates[id].examples]),
) as Record<PresetId, string[]>;

export function createPreset(preset: PresetId): CallAgent {
  const template = templates[preset];
  const restaurant = preset === "restaurant";
  return {
    id: "",
    preset,
    name: template.name,
    greeting: template.greeting,
    persona: template.persona,
    hours: {
      timeZone: "America/New_York",
      days: restaurant ? [2, 3, 4, 5, 6, 0] : [1, 2, 3, 4, 5],
      open: restaurant ? "11:00" : "08:00",
      close: restaurant ? "22:00" : "17:00",
      afterHours: preset === "plumber" ? "callback" : "voicemail",
    },
    escalation: {
      keywords: [...template.keywords],
      frustration: true,
      vip: true,
      voicemailFallback: true,
    },
    fields: [
      { key: "jobType", label: preset === "plumber" ? "Job type" : "Reason for calling", required: true },
      { key: "name", label: "Caller name", required: true },
      { key: "callback", label: "Callback number", required: true },
      { key: "urgency", label: "Urgency", required: false },
      ...(preset === "plumber" ? [{ key: "address", label: "Service address", required: true }] : []),
      ...(restaurant ? [{ key: "partySize", label: "Party size", required: true }] : []),
      ...(restaurant || preset === "clinic" || preset === "cpa" ? [
        { key: "date", label: preset === "cpa" ? "Deadline" : "Preferred date", required: restaurant },
      ] : []),
      { key: "notes", label: "Notes", required: false },
    ],
    localOnly: true,
  };
}

export const presets = presetIds.map(createPreset);
