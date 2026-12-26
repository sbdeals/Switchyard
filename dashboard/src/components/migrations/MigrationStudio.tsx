"use client";

import { useState } from "react";
import { FileInput, ListChecks } from "lucide-react";
import { primary, secondary } from "@/components/planner-ui";
import { Cutover } from "./Cutover";
import { Importer } from "./Importer";

export function MigrationStudio() {
  const [cutover, setCutover] = useState(false);
  return (
    <>
      <div role="group" aria-label="Migration tools" className="mb-5 flex flex-wrap gap-2">
        <button type="button" aria-pressed={!cutover} aria-controls="provider-import"
          onClick={() => setCutover(false)} className={cutover ? secondary : primary}>
          <FileInput aria-hidden="true" className="size-4" /> Import services
        </button>
        <button type="button" aria-pressed={cutover} aria-controls="cutover"
          onClick={() => setCutover(true)} className={cutover ? primary : secondary}>
          <ListChecks aria-hidden="true" className="size-4" /> Cutover playbook
        </button>
      </div>
      {/* Switching tools keeps the plan and rehearsal checklist in this tab. */}
      <div id="provider-import" hidden={cutover}><Importer /></div>
      <div id="cutover" hidden={!cutover}><Cutover /></div>
    </>
  );
}
