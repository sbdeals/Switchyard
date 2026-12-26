import type { FlowEvent, FlowSource } from "./types";

// Fixed UTC dates and a per-shop seed keep server rendering, hydration and
// downloaded examples in sync. All metrics come from the resulting events.
function sample(
  cases: number,
  seed: number,
  record: (step: (stage: string, hours: number) => void, random: () => number) => void,
): FlowEvent[] {
  const random = () => {
    seed = seed * 16807 % 2147483647;
    return seed / 2147483647;
  };
  const events: FlowEvent[] = [];
  for (let i = 0; i < cases; i++) {
    const id = `#${1001 + i}`;
    let at = Date.UTC(2026, 4, 1 + Math.floor(i * 26 / cases), 8, Math.floor(random() * 540));
    record((stage, hours) => {
      at += Math.round(hours * 60) * 60_000;
      events.push({ id, stage, at });
    }, random);
  }
  return events;
}

export const bikeShop: FlowSource = {
  kind: "demo",
  name: "Juniper Cycles",
  noun: "repairs",
  targetHours: 48,
  events: sample(1248, 1084, (step, random) => {
    const complexity = random();
    const job = complexity < 0.5 ? "Tune-up" : complexity < 0.85 ? "Repair" : "Rebuild";
    const parts = random() < (job === "Tune-up" ? 0.15 : job === "Repair" ? 0.59 : 0.81);
    const delivery = random() < 0.32;
    step("Checked in", 0);
    step(job, 1 + random() * 4);
    step(parts ? "Parts ordered" : "In stock", 0.5 + random() * 3);
    // Some suppliers can bring parts locally. Others take one to three days.
    if (parts) step("Workshop", random() < 0.28 ? 10 + random() * 10 : 24 + random() * 48);
    else step("Workshop", 1 + random() * 7);
    const work = job === "Tune-up" ? 3 : job === "Repair" ? 6 : 9;
    step(delivery ? "Delivered" : "Collected", work + (delivery ? 7 : 0) + random() * 14);
  }),
};

export const printShop: FlowSource = {
  kind: "demo",
  name: "Paper Kite",
  noun: "orders",
  targetHours: 72,
  events: sample(640, 932, (step, random) => {
    step("Order placed", 0);
    // A reprint skips proofing. A change sends the job back for another proof.
    if (random() < 0.8) {
      step("Proof sent", 3 + random() * 13);
      if (random() < 0.4) {
        step("Changes", 4 + random() * 28);
        step("Proof sent", 9 + random() * 32);
      }
    }
    step("Printed", 8 + random() * 26);
    if (random() < 0.6) step("Shipped", 2 + random() * 9);
    else step("Collected", 3 + random() * 24);
  }),
};
