import type { CSSProperties } from "react";
import {
  Clock3, GitBranch, ClipboardList, MessagesSquare, PhoneForwarded, TicketCheck, Voicemail,
} from "lucide-react";
import { compileFlow } from "@/lib/call-agent/flow";
import type { CallAgent, FlowNodeId } from "@/lib/call-agent/types";
import styles from "./Studio.module.css";
import s from "./Flow.module.css";

const icons = {
  greeting: MessagesSquare, hours: Clock3, capture: ClipboardList,
  escalate: PhoneForwarded, voicemail: Voicemail, complete: TicketCheck,
};

export function Flow({ agent, active, onSelect }: {
  agent: CallAgent;
  active: FlowNodeId;
  onSelect: (node: FlowNodeId) => void;
}) {
  const steps = compileFlow(agent);
  return (
    <section className={styles.panel} aria-labelledby="flow-title">
      <h2 className={styles.heading} id="flow-title" tabIndex={-1}><GitBranch size={17} aria-hidden /> Call flow</h2>
      <ol className={s.canvas}>
        {steps.map(({ id, label, detail, next }, index) => {
          const Icon = icons[id];
          const destinations = steps.filter((item) => next.includes(item.id));
          return (
            <li key={id} className={s.step} data-step={id}>
              <button
                type="button" className={s.node}
                aria-current={active === id ? "step" : undefined}
                onClick={() => onSelect(id)}
              >
                <span className={s.icon}><Icon aria-hidden size={18} /></span>
                <span className={s.body}>
                  <span className={s.label}>{label}
                    {active === id && <span className={s.active}>In simulator</span>}
                  </span>
                  <span className={s.detail} title={detail}>{detail}</span>
                </span>
                <span className="sr-only">{id === "complete" ? "Open the call board" : "Edit settings"}</span>
              </button>
              {destinations.length > 0 && (
                <span className="sr-only">Next steps include {destinations.map(item => item.label).join(" or ")}.</span>
              )}
              {destinations.map((item) => {
                const distance = steps.indexOf(item) - index;
                return (
                  <span
                    key={item.id} aria-hidden
                    className={distance === 1 ? s.down : s.branch}
                    style={{ "--distance": distance } as CSSProperties}
                  />
                );
              })}
            </li>
          );
        })}
      </ol>
      <p className={s.caption}>Select a step to edit its settings or open the call board.</p>
    </section>
  );
}
