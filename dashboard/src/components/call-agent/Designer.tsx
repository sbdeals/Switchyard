import { useLayoutEffect, useRef, useState } from "react";
import { ArrowUp, ChevronDown, Clock3, ClipboardList, MessagesSquare, PhoneForwarded, Settings2, X } from "lucide-react";
import { presets } from "@/lib/call-agent/presets";
import type { BusinessHours, CallAgent, CaptureField, PresetId } from "@/lib/call-agent/types";
import styles from "./Studio.module.css";

const sections = [
  { id: "greeting", title: "Greeting & persona", icon: MessagesSquare },
  { id: "hours", title: "Business hours", icon: Clock3 },
  { id: "capture", title: "Capture fields", icon: ClipboardList },
  { id: "escalate", title: "Escalation rules", icon: PhoneForwarded },
] as const;
export type Section = typeof sections[number]["id"];

interface DesignerProps {
  agent: CallAgent;
  disabled: boolean;
  section: Section;
  onSection: (section: Section) => void;
  onChange: (agent: CallAgent) => void;
  onPreset: (id: PresetId) => void;
}

export function Designer({ agent, disabled, section, onSection, onChange, onPreset }: DesignerProps) {
  return (
    <section className={styles.panel} aria-labelledby="designer-title">
      <h2 className={styles.heading} id="designer-title" tabIndex={-1}><Settings2 size={17} /> Agent settings</h2>
      <fieldset disabled={disabled} className={styles.settings}>
        <label className={styles.preset}>Business preset
          <select value={agent.id ? "" : agent.preset} onChange={(event) => onPreset(event.target.value as PresetId)}>
            {agent.id && <option value="" disabled>Start a new agent…</option>}
            {presets.map((preset) => <option key={preset.preset} value={preset.preset}>{preset.name}</option>)}
          </select>
        </label>
        {sections.map(({ id, title, icon: Icon }) => (
          <div key={id} className={styles.section}>
            <h3>
              <button
                type="button" id={"settings-" + id}
                aria-expanded={section === id} aria-controls={"editor-" + id} aria-disabled={section === id}
                onClick={() => onSection(id)}
              >
                <Icon size={16} /> {title}
                <ChevronDown size={15} />
              </button>
            </h3>
            <div hidden={section !== id} id={"editor-" + id} className={styles.editor}>
              {id === "greeting" && (
                <>
                  <label>Agent name
                    <input value={agent.name} maxLength={80} required onChange={(event) => onChange({ ...agent, name: event.target.value })} />
                  </label>
                  <label>Opening greeting
                    <textarea rows={3} value={agent.greeting} maxLength={500} required onChange={(event) => onChange({ ...agent, greeting: event.target.value })} />
                  </label>
                  <label>Persona prompt
                    <textarea rows={5} value={agent.persona} maxLength={2000} required onChange={(event) => onChange({ ...agent, persona: event.target.value })} />
                  </label>
                </>
              )}
              {id === "hours" && <Schedule hours={agent.hours} onChange={(hours) => onChange({ ...agent, hours })} />}
              {id === "capture" && <Fields fields={agent.fields} onChange={(fields) => onChange({ ...agent, fields })} />}
              {id === "escalate" && <Rules rules={agent.escalation} onChange={(escalation) => onChange({ ...agent, escalation })} />}
            </div>
          </div>
        ))}
      </fieldset>
    </section>
  );
}

function Schedule({ hours, onChange }: { hours: BusinessHours; onChange: (hours: BusinessHours) => void }) {
  const [zones, setZones] = useState<string[]>([]);
  return (
    <>
      <fieldset>
        <legend>Open days</legend>
        <div className={styles.days}>
          {["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((name, day) => {
            const open = hours.days.includes(day);
            return (
              <button
                key={day} type="button" aria-pressed={open}
                onClick={() => onChange({ ...hours, days: open ? hours.days.filter((value) => value !== day) : [...hours.days, day] })}
              >{name}</button>
            );
          })}
        </div>
      </fieldset>
      <div className="grid grid-cols-2 gap-2">
        <label>Opens
          <input type="time" required value={hours.open} onChange={(event) => onChange({ ...hours, open: event.target.value })} />
        </label>
        <label>Closes
          <input type="time" required value={hours.close} onChange={(event) => onChange({ ...hours, close: event.target.value })} />
        </label>
      </div>
      <label>Time zone
        <input
          list="call-agent-zones" value={hours.timeZone} required maxLength={80}
          onFocus={() => { if (!zones.length) setZones(["UTC", ...Intl.supportedValuesOf("timeZone")]); }}
          onChange={(event) => onChange({ ...hours, timeZone: event.target.value })}
        />
      </label>
      <datalist id="call-agent-zones">{zones.map((zone) => <option key={zone} value={zone} />)}</datalist>
      <label>After hours
        <select
          value={hours.afterHours}
          onChange={(event) => onChange({ ...hours, afterHours: event.target.value as BusinessHours["afterHours"] })}
        >
          <option value="callback">Collect callback details</option>
          <option value="voicemail">Take voicemail</option>
          <option value="transfer">Transfer to on-call staff</option>
        </select>
      </label>
    </>
  );
}

function Rules({ rules, onChange }: { rules: CallAgent["escalation"]; onChange: (rules: CallAgent["escalation"]) => void }) {
  // Preserve separators while typing. Switching presets or saving the
  // redacted configuration replaces the keywords and clears the local draft.
  const [draft, setDraft] = useState<{ text: string; keywords: string[] } | null>(null);
  const phrases = draft?.keywords === rules.keywords ? draft.text : rules.keywords.join(", ");
  return (
    <>
      <label>Emergency keywords (comma-separated)
        <textarea rows={3} value={phrases} maxLength={1488} onChange={(event) => {
          const text = event.target.value;
          const keywords = text.split(/[,\n]/).map((word) => word.trim()).filter(Boolean);
          setDraft({ text, keywords });
          onChange({ ...rules, keywords });
        }} />
      </label>
      <p className={styles.muted}>Transfer the call when a phrase matches.</p>
      {([
        ["frustration", "Transfer frustrated callers"],
        ["vip", "Transfer VIP callers"],
        ["voicemailFallback", "Take voicemail if transfer fails"],
      ] as const).map(([key, title]) => (
        <label key={key} className={styles.check}>
          <input type="checkbox" checked={rules[key]} onChange={(event) => onChange({ ...rules, [key]: event.target.checked })} />
          {title}
        </label>
      ))}
    </>
  );
}

const fieldOptions = new Map(presets.flatMap((agent) => agent.fields.map((field) => [field.key, field] as const)));

function Fields({ fields, onChange }: { fields: CaptureField[]; onChange: (fields: CaptureField[]) => void }) {
  // Removing a row or disabling the first row's move button can otherwise
  // drop keyboard focus onto the body. Focus the resulting row after commit.
  const labels = useRef<(HTMLInputElement | null)[]>([]);
  const focusRow = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (focusRow.current === null) return;
    labels.current[focusRow.current]?.focus();
    focusRow.current = null;
  }, [fields]);

  function add(key: string) {
    focusRow.current = fields.length;
    const option = fieldOptions.get(key);
    if (option) return onChange([...fields, option]);
    let index = 1;
    while (fields.some((field) => field.key === "field" + index)) index++;
    onChange([...fields, { key: "field" + index, label: "Custom field " + index, required: false }]);
  }

  function update(index: number, patch: Partial<CaptureField>) {
    onChange(fields.map((field, i) => i === index ? { ...field, ...patch } : field));
  }

  return (
    <>
      <p className={styles.muted}>Check the details the agent must collect. Move a field up to ask for it sooner.</p>
      {fields.map((field, index) => (
        <div className={styles.field} key={field.key}>
          <input
            type="checkbox" checked={field.required} aria-label={`Require ${field.label || "field " + (index + 1)}`}
            onChange={(event) => update(index, { required: event.target.checked })}
          />
          <input
            ref={(input) => { labels.current[index] = input; }}
            aria-label={`Field ${index + 1} label`} value={field.label} maxLength={60} required
            onChange={(event) => update(index, { label: event.target.value })}
          />
          <button
            type="button" disabled={index === 0} aria-label={`Move ${field.label || "field " + (index + 1)} up`}
            title="Move field up"
            onClick={() => {
              const next = [...fields];
              [next[index], next[index - 1]] = [next[index - 1], next[index]];
              focusRow.current = index - 1;
              onChange(next);
            }}
          ><ArrowUp size={15} /></button>
          <button type="button" disabled={fields.length <= 1} aria-label={`Remove ${field.label || "field " + (index + 1)}`}
            title="Remove field"
            onClick={() => {
              focusRow.current = Math.min(index, fields.length - 2);
              onChange(fields.filter((item) => item.key !== field.key));
            }}
          ><X size={16} /></button>
        </div>
      ))}
      <select aria-label="Add capture field" value="" disabled={fields.length >= 16} onChange={(event) => add(event.target.value)}>
        <option disabled value="">+ Add field</option>
        <option value="custom">Custom field</option>
        {Array.from(fieldOptions.values()).map((field) => !fields.some((item) => item.key === field.key) && (
          <option key={field.key} value={field.key}>{field.label}</option>
        ))}
      </select>
    </>
  );
}
