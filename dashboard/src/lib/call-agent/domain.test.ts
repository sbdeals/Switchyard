import { describe, expect, it } from "vitest";
import { compileFlow, isBusinessHours } from "./flow";
import { createPreset, examples } from "./presets";
import { redactCall } from "./redact";
import { simulate } from "./simulator";
import {
  dispositions, MAX_UTTERANCES, MAX_UTTERANCE_LENGTH, presetIds, type BusinessHours,
} from "./types";
import { parseAgent, parseDisposition, parseSimulation, ValidationError } from "./validation";

describe("call studio input boundaries", () => {
  const agent = createPreset("plumber");

  it("rebuilds the edited flow and ignores injected access, provider and result properties", () => {
    const parsed = parseSimulation({
      agent: {
        ...agent, name: `  ${agent.name} `, scope: "other-org", authToken: "private",
        hours: { ...agent.hours, org: "other-org" },
        escalation: { ...agent.escalation, transfer: "private" },
        fields: agent.fields.map(field => ({ ...field, value: "private" })),
      },
      afterHours: false, utterances: ["  Need help. "], disposition: "Resolved",
      transcript: [{ role: "agent", text: "fake" }], fields: { callSid: "fake" },
    });
    expect(parsed).toEqual({ agent, afterHours: false, utterances: ["Need help."] });
  });

  it("rejects unsupported presets, unsafe identifiers, invalid booleans and oversized prompts", () => {
    for (const patch of [
      { preset: "unknown" }, { id: "../org" }, { localOnly: "false" },
      { name: " " }, { greeting: "hello\0" }, { persona: "x".repeat(2001) },
      { escalation: { ...agent.escalation, keywords: [""] } },
      { escalation: { ...agent.escalation, keywords: ["!!!"] } },
      { escalation: { ...agent.escalation, keywords: ["burst pipe,gas leak"] } },
      { escalation: { ...agent.escalation, keywords: Array(25).fill("fire") } },
    ]) {
      expect(() => parseAgent({ ...agent, ...patch })).toThrow(ValidationError);
    }
  });

  it("rejects invalid hours instead of accidentally opening on the wrong day", () => {
    for (const patch of [
      { timeZone: "Mars/Phobos" }, { days: [] }, { days: [1, 1] }, { days: ["1"] }, { days: [7] },
      { open: "24:00" }, { close: "00:60" }, { open: agent.hours.close }, { afterHours: "drop" },
    ]) {
      expect(() => parseAgent({ ...agent, hours: { ...agent.hours, ...patch } })).toThrow(ValidationError);
    }
  });

  it("rejects inherited, colliding and ambiguous capture fields", () => {
    const field = { key: "site", label: "Location", required: true };
    for (const fields of [
      [], [{ ...field, key: "__proto__" }], [{ ...field, key: "constructor" }],
      [{ ...field, key: "toString" }], [field, { ...field, label: "Other" }],
      [field, { ...field, key: "venue", label: " location " }],
      [{ ...field, label: "Entrance: gate" }], [{ ...field, label: "First;Second" }],
    ]) {
      expect(() => parseAgent({ ...agent, fields })).toThrow(ValidationError);
    }
  });

  it("bounds caller input and keeps sensitive values out of validation errors", () => {
    const input = { agent, afterHours: false };
    const longest = "x".repeat(MAX_UTTERANCE_LENGTH);
    const utterances = Array(MAX_UTTERANCES).fill(longest);
    expect(parseSimulation({ ...input, utterances }).utterances).toEqual(utterances);
    for (const messages of [
      [longest + "secret"], [...utterances, "secret"], [" "], [{ role: "agent", text: "secret" }],
    ]) {
      const parse = () => parseSimulation({ ...input, utterances: messages });
      expect(parse).toThrow(ValidationError);
      expect(parse).not.toThrow("secret");
    }
    expect(() => parseSimulation({ ...input, afterHours: "false", utterances: [] })).toThrow(ValidationError);
  });

  it("accepts only board dispositions", () => {
    expect(dispositions.map(parseDisposition)).toEqual(["New", "Callback Scheduled", "Dispatched", "Resolved"]);
    expect(() => parseDisposition("escalate")).toThrow(ValidationError);
  });
});

describe("business hours in the agent’s time zone", () => {
  const hours: BusinessHours = {
    timeZone: "America/New_York", days: [1], open: "09:00", close: "17:00", afterHours: "callback",
  };

  it("includes opening, excludes closing and uses local days on either side of daylight saving", () => {
    expect(isBusinessHours(hours, new Date("2026-03-02T13:59:00Z"))).toBe(false);
    expect(isBusinessHours(hours, new Date("2026-03-02T14:00:00Z"))).toBe(true);
    expect(isBusinessHours(hours, new Date("2026-03-09T13:00:00Z"))).toBe(true);
    expect(isBusinessHours(hours, new Date("2026-03-09T21:00:00Z"))).toBe(false);
    expect(isBusinessHours(hours, new Date("2026-03-10T13:00:00Z"))).toBe(false);
  });

  it("attributes the early Sunday part of a Saturday night shift to Saturday", () => {
    const shift = { ...hours, days: [6], open: "22:00", close: "02:00" };
    expect(isBusinessHours(shift, new Date("2026-01-03T06:00:00Z"))).toBe(false);
    expect(isBusinessHours(shift, new Date("2026-01-04T03:00:00Z"))).toBe(true);
    expect(isBusinessHours(shift, new Date("2026-01-04T05:00:00Z"))).toBe(true);
    expect(isBusinessHours(shift, new Date("2026-01-04T07:00:00Z"))).toBe(false);
  });

  it("accepts both instances of a repeated local time", () => {
    const shift = { ...hours, days: [0], open: "01:00", close: "01:45" };
    expect(isBusinessHours(shift, new Date("2026-11-01T05:30:00Z"))).toBe(true);
    expect(isBusinessHours(shift, new Date("2026-11-01T06:30:00Z"))).toBe(true);
  });
});

describe("studio templates and compiled flow", () => {
  it.each(presetIds)("runs the %s example conversation through its own validated flow", preset => {
    const agent = createPreset(preset);
    const input = parseSimulation({ agent, afterHours: false, utterances: examples[preset] });
    expect(input.agent.localOnly).toBe(true);
    const result = simulate(input);
    expect(result.transcript[0]).toEqual({ role: "agent", text: agent.greeting });
    expect(result.transcript.filter(turn => turn.role === "caller").map(turn => turn.text)).toEqual(examples[preset]);
    expect(result.escalation).toBe(preset === "custom" ? "frustration" : "emergency");
    expect(result.activeNode).toBe("escalate");
    const nodes = compileFlow(agent);
    const ids = nodes.map(node => node.id);
    expect(new Set(ids).size).toBe(nodes.length);
    expect(ids).toContain(result.activeNode);
    for (const node of nodes) {
      for (const next of node.next) expect(ids).toContain(next);
    }
  });

  it("makes an isolated draft and recompiles branches after routing changes", () => {
    const agent = createPreset("plumber");
    const original = createPreset("plumber");
    agent.greeting = "Welcome to the repair line.";
    agent.hours.days.pop();
    agent.hours.afterHours = "transfer";
    agent.escalation.keywords.length = 0;
    agent.escalation.vip = agent.escalation.frustration = agent.escalation.voicemailFallback = false;
    agent.fields[0].required = false;
    expect(createPreset("plumber")).toEqual(original);
    const nodes = compileFlow(agent);
    expect(nodes.find(node => node.id === "greeting")?.detail).toBe(agent.greeting);
    expect(nodes.find(node => node.id === "hours")?.next).toContain("escalate");
    expect(nodes.find(node => node.id === "capture")?.next).toEqual(["complete"]);
    expect(nodes.find(node => node.id === "escalate")?.next).toEqual(["complete"]);
  });
});

describe("deterministic caller turns", () => {
  const plumber = createPreset("plumber");
  const run = (utterances: string[], agent = plumber, afterHours = false) =>
    simulate({ agent, utterances, afterHours });

  it("advances on required fields, preserves turn order and accepts a later emergency", () => {
    const turns = examples.plumber.slice(0, 3);
    const initial = structuredClone({ plumber, turns });
    expect(run([]).activeNode).toBe("greeting");
    expect(run(turns.slice(0, 2)).activeNode).toBe("capture");
    const result = run(turns);
    expect(result).toMatchObject({
      activeNode: "complete", missed: false, escalation: null,
      fields: { jobType: "water heater", name: "Sam Reed", callback: "202-555-0142", address: "18 Willow Lane" },
    });
    expect(result.transcript.map(turn => turn.role)).toEqual([
      "agent", "caller", "agent", "caller", "agent", "caller", "agent",
    ]);
    expect(run(turns)).toEqual(result);
    expect({ plumber, turns }).toEqual(initial);
    expect(run(examples.plumber)).toMatchObject({
      activeNode: "escalate", escalation: "emergency", fields: { urgency: "urgent" },
    });
  });

  it("uses an edited capture schema, including labels containing regular expression characters", () => {
    const agent = createPreset("custom");
    agent.fields = [
      { key: "unit", label: "Unit (suite)", required: true },
      { key: "access", label: "Entry instructions", required: true },
    ];
    const first = "Unit (suite): 7B";
    expect(run([first], agent)).toMatchObject({ activeNode: "capture", fields: { unit: "7B" } });
    const result = run([first, "Use side door"], agent);
    expect(result.fields).toEqual({ unit: "7B", access: "Use side door" });
    expect(result.activeNode).toBe("complete");
  });

  it("uses the verified number before requesting callback details and prefers a spoken correction", () => {
    const agent = createPreset("clinic");
    const input = { agent, afterHours: false, utterances: examples.clinic.slice(0, 2) };
    for (const caller of [undefined, "anonymous", "sip:somebody@example.com", "+1202"]) {
      const missing = simulate(input, caller);
      expect(missing.fields.callback).toBeUndefined();
      expect(missing.transcript.at(-1)?.text).toContain("number");
    }
    const from = "+12025550144";
    expect(simulate(input, from)).toMatchObject({
      activeNode: "complete", fields: { callback: from, jobType: "dental cleaning", date: "Monday" },
    });
    const changed = simulate({ ...input, utterances: [...input.utterances, "Call +44 20 7946 0958."] }, from);
    expect(changed.fields.callback).toBe("+44 20 7946 0958");
    expect(redactCall(changed).fields.callback).toBe("[phone]");
    agent.fields = agent.fields.filter(field => field.key !== "callback");
    expect(simulate(input, from).fields.callback).toBeUndefined();
  });

  it("does not accept invalid callback answers or the final digits of a payment card", () => {
    const agent = createPreset("custom");
    const result = run([
      "Consultation", "My name is Robin Fox.", "Callback number: later", "4111111111111111",
    ], agent);
    expect(result.fields.callback).toBeUndefined();
    expect(result.transcript.at(-1)?.text).toContain("number");
  });

  it("captures a caller’s name with their number without treating a birth date as an appointment", () => {
    const intake = run([
      "Appointment", "Zoë Li, (202) 555-0109", "DOB: 1995-12-22",
    ], createPreset("clinic"));
    expect(intake.fields).toMatchObject({ name: "Zoë Li", callback: "(202) 555-0109" });
    expect(intake.fields.date).toBeUndefined();
    expect(JSON.stringify(redactCall(intake))).not.toMatch(/Zoë|0109|1995/);
  });

  it("distinguishes event time from party size and keeps CPA deadline and urgency separate", () => {
    const restaurant = createPreset("restaurant");
    const booking = ["Reservation for 6 pm on Friday", "Alex Park", "202-555-0109", "Party size: 0"];
    expect(run(booking, restaurant).fields.partySize).toBeUndefined();
    expect(run([...booking, "18"], restaurant)).toMatchObject({
      activeNode: "complete", fields: { partySize: "18", date: "Friday" },
    });
    const cpa = createPreset("cpa");
    const call = run(["Payroll due 2026-04-15. It is not urgent."], cpa);
    expect(redactCall(call).fields).toMatchObject({ date: "2026-04-15", urgency: "routine", jobType: "payroll" });
  });

  it("preserves masking for corrected answers, custom labels and removed fields", () => {
    const agent = createPreset("custom");
    agent.fields = [{ key: "field1", label: "Customer name", required: true }];
    const result = run([
      "Customer name: Ana Moss", "Customer name: Jo Noon", "I'm Lou Fox at 12 Water Road.",
    ], agent);
    expect(result.fields).toEqual({ field1: "Jo Noon" });
    expect(JSON.stringify(redactCall(result))).not.toMatch(/Moss|Noon|Fox|Water Road/);
  });

  it("uses the last correction and masks all names and addresses in a single turn", () => {
    const turns = [
      "I'm ana moss. Actually my name is J\u200bo Noon. Repair the furnace at 14 Pine Road, Apt 3B, actually 16 Main St.",
    ];
    const intake = run(turns);
    expect(intake.fields).toMatchObject({ name: "Jo Noon", address: "16 Main St", jobType: "furnace" });
    const custom = createPreset("custom");
    custom.fields = custom.fields.filter(field => field.key !== "name");
    for (const call of [intake, run(turns, custom)]) {
      const masked = redactCall(call);
      expect(JSON.stringify(masked)).not.toMatch(/Moss|Noon|Pine|3B|Main St/i);
      expect(masked.fields.jobType).toBe("furnace");
      expect(masked.transcript[1].text).toContain("furnace");
    }
  });

  it("does not save telephone prefixes as party sizes", () => {
    for (const number of ["202-555-0134", "202.555.0134", "202 555 0134"]) {
      const intake = run(["Reservation for " + number], createPreset("restaurant"));
      expect(intake.fields.partySize).toBeUndefined();
      expect(JSON.stringify(redactCall(intake))).not.toContain("202");
    }
  });

  it("keeps emergency priority through invisible separators and conflicting labeled answers", () => {
    expect(run(["Gas le\u200bak!", "Urgency: routine"])).toMatchObject({
      escalation: "emergency", fields: { urgency: "urgent" },
    });
  });

  it("keeps the most urgent reason for transfer across turns", () => {
    const agent = createPreset("plumber");
    agent.hours.afterHours = "transfer";
    const vip = ["I'm a VIP."];
    const upset = [...vip, "I'm frustrated."];
    expect(run(vip, agent, true).escalation).toBe("vip");
    expect(run(upset, agent, true).escalation).toBe("frustration");
    expect(run([...upset, "A BURST PIPE!", "Thanks."], agent, true).escalation).toBe("emergency");
  });

  it("matches configured terms on word boundaries and respects disabled rules", () => {
    const agent = createPreset("custom");
    agent.escalation = { keywords: ["heat"], frustration: false, vip: false, voicemailFallback: false };
    expect(run(["I'm a frustrated VIP with a heater."], agent).escalation).toBeNull();
    expect(run(["Lost HEAT!"], agent).escalation).toBe("emergency");
  });

  it.each([
    ["callback", "capture", null, false],
    ["voicemail", "voicemail", null, true],
    ["transfer", "escalate", "after-hours", false],
  ] as const)("applies the %s route only when closed, while keeping emergency escalation", (route, node, reason, missed) => {
    const agent = createPreset("plumber");
    agent.hours.afterHours = route;
    const request = ["I need a repair."];
    expect(run(request, agent)).toMatchObject({ afterHours: false, activeNode: "capture", missed: false });
    expect(run(request, agent, true)).toMatchObject({
      afterHours: true, activeNode: node, escalation: reason, missed,
    });
    expect(run(["There is a gas leak."], agent, true)).toMatchObject({
      afterHours: true, activeNode: "escalate", escalation: "emergency",
    });
  });
});
