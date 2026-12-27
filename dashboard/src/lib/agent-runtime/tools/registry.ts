import "server-only";
import type { ToolName } from "./catalog";
import type { ToolContext, ToolHandler, ToolHandlers, ToolInput } from "./contract";

// Keep loaders literal for the server bundler. In particular, loading the task
// scheduler eagerly would pull the session API back into the supervisor.
function group<Name extends ToolName>(load: () => Promise<ToolHandlers>, ...names: Name[]) {
  return { load, names };
}

const groups = [
  group(async () => (await import("./inspect")).inspectTools,
    "list_apps", "app_details", "read_logs", "check_app", "find_in_catalogue",
    "recent_activity", "check_request", "app_numbers"),
  group(async () => (await import("./lifecycle")).lifecycleTools,
    "app_power", "deploy_again", "roll_back", "delete_app", "make_project", "delete_project"),
  group(async () => (await import("./configuration")).configurationTools,
    "connect", "set_variables", "ask_for_secret", "make_public", "add_storage"),
  group(async () => (await import("./shell")).shellTools, "run_in_app"),
  group(async () => (await import("./add")).addTools,
    "add_app", "add_from_catalogue", "add_database", "add_stack"),
  group(async () => (await import("./files")).fileTools,
    "list_owner_files", "find_owner_files", "read_owner_file", "copy_owner_file",
    "save_owner_file", "tidy_owner_files", "ask_for_access"),
  group(async () => (await import("./publish")).publishTools,
    "publish_page", "publish_folder", "deploy_folder"),
  group(async () => (await import("./coder")).coderTools, "give_to_coder"),
  group(async () => (await import("./tasks")).taskTools, "plan_task", "planned_tasks", "cancel_task"),
  group(async () => (await import("./backups")).backupTools, "list_backups", "backup_now", "restore_backup"),
  group(async () => (await import("./machine")).machineTools, "machine_status", "open_problems", "wall_project"),
  group(async () => (await import("./home")).homeTools, "home_devices", "home_switch", "home_set", "home_door"),
  group(async () => (await import("./papers")).paperTools,
    "papers_search", "papers_read", "papers_to_pay", "papers_file", "papers_add"),
  group(async () => (await import("./films")).filmTools,
    "films_find", "films_screens", "films_play", "films_let_in"),
];

type RegisteredName = (typeof groups)[number]["names"][number];
const handlers: Record<RegisteredName, ToolHandler> = Object.create(null);
for (const { load, names } of groups) {
  for (const name of names) {
    if (Object.hasOwn(handlers, name)) throw new Error(`Duplicate tool handler: ${name}`);
    handlers[name] = async (input, ctx) => {
      const tools = await load();
      ctx.signal.throwIfAborted();
      return tools[name](input, ctx);
    };
  }
}

export const toolHandlers: Readonly<Record<ToolName, ToolHandler>> = Object.freeze(handlers);

/** Re-read resources outside the workspace graph at both review and dispatch. */
export async function toolStamp(name: ToolName, input: ToolInput, ctx: ToolContext): Promise<string | undefined> {
  switch (name) {
    case "home_door":
    case "home_switch":
    case "home_set":
      return (await import("./home")).homeStamp(name, input, ctx);
    case "publish_page":
    case "publish_folder":
    case "deploy_folder":
      return (await import("./publish")).publicationStamp(name, input, ctx);
    case "wall_project":
      return (await import("./machine")).wallFingerprint(input, ctx);
    case "backup_now":
      return (await import("./backups")).backupStamp(ctx);
    case "run_in_app":
      return (await import("./shell")).shellFingerprint(input, ctx);
    case "app_power":
    case "deploy_again":
      return (await import("./lifecycle")).lifecycleStamp(name, input, ctx);
    case "roll_back":
      return (await import("./lifecycle")).rollbackStamp(input, ctx);
    case "connect":
    case "set_variables":
    case "ask_for_secret":
    case "add_storage":
      return (await import("./configuration")).configurationStamp(name, input, ctx);
    case "add_app":
    case "add_from_catalogue":
    case "add_database":
    case "add_stack":
      return (await import("./add")).addStamp(name, input, ctx);
    case "copy_owner_file":
    case "save_owner_file":
    case "tidy_owner_files":
      return (await import("./files")).ownerFileStamp(name, input, ctx);
    case "give_to_coder":
      return (await import("./coder")).coderStamp(input, ctx);
    case "cancel_task":
      return (await import("./tasks")).taskStamp(input, ctx);
    case "papers_add":
    case "papers_file":
      return (await import("./papers")).paperStamp(name, input, ctx);
    case "films_play":
    case "films_let_in":
      return (await import("./films")).filmStamp(name, input, ctx);
    default:
      return undefined;
  }
}
