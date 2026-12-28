"use server";

import { loadComposeExportData } from "../lib/compose-export-data";
import type { ComposeExportInput } from "../lib/compose-export";
import { fail } from "../lib/session-action-error";

type ExportResult = { ok: true; data: ComposeExportInput } | { ok: false; error: string };

export async function loadComposeExportAction(id: string, includeValues = false): Promise<ExportResult> {
  try {
    return { ok: true, data: await loadComposeExportData(id, includeValues) };
  } catch (error) {
    return fail(error, "Could not export this application. Please try again.");
  }
}
