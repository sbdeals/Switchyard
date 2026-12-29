import { variablesEditorReducer } from "./variables-editor";
import { parseDotenvRaw, removeDotenvKey, setDotenvValue } from "./dotenv-raw";
import { removeManagedAppPortMarker } from "./app-port-env";

/** Strip app-owned provenance before the row editor preserves inline comments. */
export function editVariableRow(text: string, key: string, value: string | null, application: boolean): string {
  const source = application && key === "PORT" ? removeManagedAppPortMarker(text) : text;
  return value === null ? removeDotenvKey(source, key) : setDotenvValue(source, key, value);
}

export type EditorMode = "rows" | "raw";
export type ExportKind = "copy" | "download";

export interface EditorState {
  text: string;
  baseline: string | null;
  loadError: string | null;
  mode: EditorMode;
  review: string | null;
  exporting: ExportKind | null;
}

export type EditorAction =
  | { type: "loaded"; env: string }
  | { type: "failed"; error: string }
  | { type: "edit"; text: string }
  | { type: "mode"; mode: EditorMode }
  | { type: "review" }
  | { type: "cancelReview" }
  | { type: "export"; kind: ExportKind }
  | { type: "cancelExport" }
  | { type: "saved"; text: string; savedText?: string };

export function createEditorState(env: string | null): EditorState {
  const text = env ?? "";
  const parsed = parseDotenvRaw(text);
  return {
    text,
    baseline: env,
    loadError: null,
    mode: parsed.errors.length ? "raw" : "rows",
    review: null,
    exporting: null,
  };
}

/** Keep drafts and confirmation snapshots local until the existing save succeeds. */
export function dotenvEditorReducer(state: EditorState, action: EditorAction): EditorState {
  const variables = { value: state.text, baseline: state.baseline, loadError: state.loadError };
  const loaded = state.baseline !== null && state.loadError === null;
  switch (action.type) {
    case "loaded":
      return createEditorState(variablesEditorReducer(variables, action).baseline);
    case "failed":
      return { ...state, loadError: variablesEditorReducer(variables, action).loadError, review: null, exporting: null };
    case "edit":
      if (!loaded) return state;
      return { ...state, text: variablesEditorReducer(variables, { type: "edited", value: action.text }).value, review: null, exporting: null };
    case "mode":
      if (!loaded) return state;
      if (action.mode === "rows" && parseDotenvRaw(state.text).errors.length) return state;
      return { ...state, mode: action.mode };
    case "review": {
      if (!loaded) return state;
      const parsed = parseDotenvRaw(state.text);
      if (parsed.errors.length) return state;
      return { ...state, review: state.text, exporting: null };
    }
    case "cancelReview":
      return { ...state, review: null };
    case "export":
      if (!loaded) return state;
      if (parseDotenvRaw(state.text).errors.length) return state;
      return { ...state, exporting: action.kind };
    case "cancelExport":
      return { ...state, exporting: null };
    case "saved": {
      // Preserve edits made while the submitted review snapshot was saving.
      // The server can add a managed PORT; adopt that canonical text only if the
      // draft still matches the submitted snapshot.
      const savedText = action.savedText ?? action.text;
      return {
        ...state,
        text: state.text === action.text ? savedText : state.text,
        baseline: variablesEditorReducer(variables, { type: "saved", submittedValue: savedText }).baseline,
        review: null,
        exporting: null,
      };
    }
  }
}
