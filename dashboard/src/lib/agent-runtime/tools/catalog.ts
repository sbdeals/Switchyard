/** Shared by the tool picker, model adapters and server-side input checks. */
export interface ToolProperty {
  type: "string" | "integer" | "number" | "boolean" | "array" | "object";
  description: string;
  enum?: readonly string[];
  items?: { type: "string" };
  additionalProperties?: { type: "string" };
  maxLength?: number;
}

export interface ToolDefinition {
  name: string;
  title: string;
  group: string;
  description: string;
  risk: "look" | "change" | "danger";
  input: {
    type: "object";
    properties: Readonly<Record<string, ToolProperty>>;
    required?: readonly string[];
  };
}

function input<P extends Record<string, ToolProperty>>(
  properties: P, required?: readonly (keyof P & string)[],
): ToolDefinition["input"] {
  return required ? { type: "object", properties, required } : { type: "object", properties };
}

const text = (description: string, maxLength: number): ToolProperty => ({ type: "string", description, maxLength });
const choice = (description: string, ...values: string[]): ToolProperty => ({ type: "string", description, enum: values });
const flag = (description: string): ToolProperty => ({ type: "boolean", description });
const integer = (description: string): ToolProperty => ({ type: "integer", description });
const list = (description: string): ToolProperty => ({ type: "array", description, items: { type: "string" } });
const dictionary = (description: string): ToolProperty => ({ type: "object", description, additionalProperties: { type: "string" } });

const app = text("App name or ID from list_apps", 120);
const oneApp = input({ app }, ["app"]);
const name = text("Short name", 60);
const project = text("Current project name or ID", 80);
const variables = dictionary("Non-secret environment settings. Use ask_for_secret for credentials.");
const port = integer("Internal port the app listens on");
const deployOptions = { variables, project, private: flag("Skip creating a public address") };
const file = text("File path in a shared folder", 1_000);
const part = integer("Part number, starting at 1");
const paper = integer("Document number from papers_search");
const device = text("Device name from home_devices", 100);

export const toolCatalog = [
  {
    name: "list_apps", title: "List apps", group: "Apps", risk: "look",
    description: "List apps and databases in scope with their names, status and addresses.",
    input: input({}),
  },
  {
    name: "app_details", title: "Inspect an app", group: "Apps", risk: "look",
    description: "Show an app’s configuration, variable names and dependencies.",
    input: oneApp,
  },
  {
    name: "read_logs", title: "Read logs", group: "Apps", risk: "look",
    description: "Read recent app or deployment logs.",
    input: input({
      app,
      kind: choice("Log source, default app", "app", "deployment"),
      lines: integer("Line count, 10 to 200, default 60"),
    }, ["app"]),
  },
  {
    name: "check_app", title: "Check app health", group: "Apps", risk: "look",
    description: "Check the primary address or report runtime status if there is no address.",
    input: oneApp,
  },
  {
    name: "find_in_catalogue", title: "Search the app catalog", group: "Apps", risk: "look",
    description: "Find installable apps and their catalog IDs by name or purpose.",
    input: input({ words: text("App name or search words", 80) }, ["words"]),
  },
  {
    name: "recent_activity", title: "View recent deployments", group: "Apps", risk: "look",
    description: "Show recent deployments, triggers and commit authors where recorded.",
    input: input({ app }),
  },
  {
    name: "check_request", title: "Check a request", group: "Apps", risk: "look",
    description: "Check the status of a previous request in this chat.",
    input: input({ id: text("Request ID", 80) }, ["id"]),
  },
  {
    name: "app_numbers", title: "View app metrics", group: "Apps", risk: "look",
    description: "Compare HTTP traffic across apps or see hourly traffic, CPU and memory for one app.",
    input: input({ app, time: choice("Today from server midnight, last hour or last 24 hours", "today", "hour", "day") }),
  },
  {
    name: "publish_page", title: "Publish a web page", group: "Deployment", risk: "danger",
    description: "Deploy or replace a static site from HTML and optional text files.",
    input: input({
      name,
      html: text("Complete HTML page", 400_000),
      files: { ...dictionary("Additional file paths and text contents"), maxLength: 400_000 },
      project,
    }, ["name", "html"]),
  },
  {
    name: "publish_folder", title: "Publish a shared folder", group: "Deployment", risk: "danger",
    description: "Deploy or replace an app from a specified shared folder or subfolder.",
    input: input({ name, folder: text("Shared folder or subfolder", 400), ...deployOptions }, ["name", "folder"]),
  },
  {
    name: "deploy_folder", title: "Deploy the project folder", group: "Deployment", risk: "danger",
    description: "Deploy the project’s only shared folder or the one matching the app name.",
    input: input({ name, ...deployOptions }, ["name"]),
  },
  {
    name: "add_app", title: "Add an app", group: "Deployment", risk: "danger",
    description: "Create an app from a Docker image or public Git repository.",
    input: input({ source: text("Docker image or public Git URL", 400), name, port, ...deployOptions }, ["source"]),
  },
  {
    name: "add_from_catalogue", title: "Install from the catalog", group: "Deployment", risk: "danger",
    description: "Install a ready-made app using its catalog ID.",
    input: input({ id: text("ID from find_in_catalogue", 120), project }, ["id"]),
  },
  {
    name: "add_database", title: "Add a database", group: "Deployment", risk: "change",
    description: "Create a database that apps can use through connect.",
    input: input({
      kind: choice("Database engine", "postgres", "mysql", "mariadb", "mongo", "redis"),
      name, project,
    }, ["kind", "name"]),
  },
  {
    name: "add_stack", title: "Deploy a Compose stack", group: "Deployment", risk: "danger",
    description: "Deploy a Docker Compose file. Supply both service and port for a public address.",
    input: input({
      name,
      file: text("Complete Compose YAML", 60_000),
      service: text("Web service in the file", 80),
      port, variables, project,
    }, ["name", "file"]),
  },
  {
    name: "connect", title: "Connect a database", group: "Configuration", risk: "change",
    description: "Link an app to a database using a variable reference and deploy the app.",
    input: input({
      app,
      database: text("Database name or ID", 120),
      variable: text("Connection variable name", 80),
    }, ["app", "database"]),
  },
  {
    name: "set_variables", title: "Edit environment variables", group: "Configuration", risk: "change",
    description: "Set non-secret values or references, remove variables and deploy the app.",
    input: input({ app, set: variables, remove: list("Variable names to remove") }, ["app"]),
  },
  {
    name: "ask_for_secret", title: "Request a secret", group: "Configuration", risk: "change",
    description: "Ask for a credential in a private field. Keep its value out of chat and tool arguments.",
    input: input({
      app,
      name: text("Environment variable name", 80),
      why: text("What the app needs it for", 300),
    }, ["app", "name", "why"]),
  },
  {
    name: "app_power", title: "Start, stop or restart an app", group: "Apps", risk: "danger",
    description: "Change the running state of an app. Stopping or restarting can interrupt users.",
    input: input({ app, action: choice("Power action", "start", "stop", "restart") }, ["app", "action"]),
  },
  {
    name: "deploy_again", title: "Redeploy an app", group: "Deployment", risk: "change",
    description: "Trigger a fresh deployment from the configured source.",
    input: oneApp,
  },
  {
    name: "roll_back", title: "Roll back an app", group: "Deployment", risk: "change",
    description: "Restore an earlier successful release from its saved image.",
    input: oneApp,
  },
  {
    name: "make_public", title: "Expose an app on a domain", group: "Configuration", risk: "danger",
    description: "Route a custom domain to an app. Check DNS and reachability separately.",
    input: input({ app, domain: text("Host name without a URL scheme", 253), port }, ["app", "domain"]),
  },
  {
    name: "add_storage", title: "Add persistent storage", group: "Configuration", risk: "change",
    description: "Mount a named volume without migrating existing files. A deployment may be needed.",
    input: input({ app, path: text("Mount path inside the app", 400) }, ["app", "path"]),
  },
  {
    name: "run_in_app", title: "Run a shell command", group: "Apps", risk: "danger",
    description: "Run one sh command for up to a minute in a running local app container. It can change data or access secrets.",
    input: input({ app, command: text("Shell command to execute", 2_000) }, ["app", "command"]),
  },
  {
    name: "delete_app", title: "Delete an app", group: "Apps", risk: "danger",
    description: "Permanently remove an app or database.",
    input: oneApp,
  },
  {
    name: "make_project", title: "Create a project", group: "Projects", risk: "change",
    description: "Create an empty project for apps and databases.",
    input: input({ name }, ["name"]),
  },
  {
    name: "delete_project", title: "Delete a project", group: "Projects", risk: "danger",
    description: "Remove the selected empty project as an owner or admin.",
    input: input({ project }, ["project"]),
  },
  {
    name: "list_backups", title: "List backups", group: "Backups", risk: "look",
    description: "List configured database backups and copy IDs from database-specific folders.",
    input: input({}),
  },
  {
    name: "backup_now", title: "Back up now", group: "Backups", risk: "change",
    description: "Run enabled database backup schedules in scope now.",
    input: input({}),
  },
  {
    name: "restore_backup", title: "Restore a database", group: "Backups", risk: "danger",
    description: "Overwrite an existing database. Choose a copy ID if there are multiple backups. Later changes can be lost.",
    input: input({
      app, copy: text("Copy ID from list_backups. Required if there are multiple copies", 40),
      with_database: flag("Only database restores are supported. Leave blank or set to true."),
    }, ["app"]),
  },
  {
    name: "machine_status", title: "Check system resources", group: "Monitoring", risk: "look",
    description: "Inspect processor, memory and disk usage.",
    input: input({ details: choice("Resource to inspect in detail", "memory", "disk") }),
  },
  {
    name: "open_problems", title: "View open problems", group: "Monitoring", risk: "look",
    description: "List current health and availability issues.",
    input: input({}),
  },
  {
    name: "wall_project", title: "Change project isolation", group: "Projects", risk: "danger",
    description: "Changing isolation can restart apps, lose unsaved data and break or reopen connections. Public ports stay public.",
    input: input({ project, walled: flag("Enable isolation when true, remove it when false") }, ["project", "walled"]),
  },
  {
    name: "list_owner_files", title: "Browse shared folders", group: "Files", risk: "look",
    description: "List shared folders or the contents of one folder.",
    input: input({ folder: text("Shared folder and optional subfolder", 1_000) }),
  },
  {
    name: "find_owner_files", title: "Find files", group: "Files", risk: "look",
    description: "Search shared files by name or contents.",
    input: input({ words: text("Search words", 200), folder: text("Limit the search to this folder", 1_000) }, ["words"]),
  },
  {
    name: "read_owner_file", title: "Read a file", group: "Files", risk: "look",
    description: "Read a shared file or workspace copy, one part at a time for long documents.",
    input: input({ file, part }, ["file"]),
  },
  {
    name: "copy_owner_file", title: "Copy into the workspace", group: "Files", risk: "look",
    description: "Keep a temporary copy of a shared file or folder in this chat for up to 15 minutes.",
    input: input({ file: text("Shared file or folder path", 1_000) }, ["file"]),
  },
  {
    name: "save_owner_file", title: "Save a file", group: "Files", risk: "danger",
    description: "Create or replace a shared file using text or a workspace file.",
    input: input({
      file,
      text: text("Complete file contents", 400_000),
      copy_of: text("Workspace source path instead of text", 1_000),
    }, ["file"]),
  },
  {
    name: "tidy_owner_files", title: "Move, rename or trash files", group: "Files", risk: "danger",
    description: "Move or rename shared items or send them to the trash.",
    input: input({ move: dictionary("Source paths mapped to destination paths"), trash: list("Paths to move to trash") }),
  },
  {
    name: "ask_for_access", title: "Request access", group: "Files", risk: "danger",
    description: "Request permission to use the internet or a folder.",
    input: input({
      to: choice("Requested resource", "internet", "folder"),
      folder: text("Folder path supplied by the owner", 1_000),
      change: flag("Request write access as well as read access"),
    }, ["to"]),
  },
  {
    name: "plan_task", title: "Schedule a task", group: "Tasks", risk: "change",
    description: "Schedule a one-time or repeating task in UTC. Runs require a current sign-in.",
    input: input({
      title: name, task: text("Complete task instructions", 2_000),
      every: choice("Frequency, with workdays Monday through Friday", "once", "hour", "day", "workday", "week", "month"),
      at: text("HH:MM UTC", 5), on: text("Weekday, day of the month or YYYY-MM-DD for a one-time task", 10),
    }, ["title", "task", "every", "at"]),
  },
  {
    name: "planned_tasks", title: "List scheduled tasks", group: "Tasks", risk: "look",
    description: "Show scheduled tasks and when they run.",
    input: input({}),
  },
  {
    name: "cancel_task", title: "Cancel a task", group: "Tasks", risk: "change",
    description: "Remove a scheduled task to prevent future runs.",
    input: input({ task: text("Task name or ID", 80) }, ["task"]),
  },
  {
    name: "give_to_coder", title: "Delegate a coding task", group: "Tasks", risk: "danger",
    description: "Let Claude Code or Codex edit a copy of a shared folder and save changes back. Its provider may receive the job and files.",
    input: input({
      folder: text("Granted folder or subfolder, such as Projects/shop", 80),
      job: text("Self-contained coding instructions", 20_000),
      who: choice("Coding assistant", "Claude Code", "Codex"),
    }, ["folder", "job"]),
  },
  {
    name: "home_devices", title: "List home devices", group: "Smart home", risk: "look",
    description: "Show smart devices, rooms and current states.",
    input: input({ room: text("Room name", 100), search: text("Device name or type", 100) }),
  },
  {
    name: "home_switch", title: "Switch devices on or off", group: "Smart home", risk: "change",
    description: "Switch one device or a group in a room on or off. Specify a device or room.",
    input: input({
      device,
      room: text("Room name", 100),
      kind: choice("Device type for a room, default lamp", "lamp", "plug", "fan", "heating"),
      on: flag("True turns devices on, false turns them off"),
    }, ["on"]),
  },
  {
    name: "home_set", title: "Adjust a device", group: "Smart home", risk: "change",
    description: "Adjust a light, blind, fan or thermostat. Specify a value or light color.",
    input: input({
      device,
      value: { type: "number", description: "Level from 0 to 100, or thermostat temperature" },
      warmth: choice("Light color", "warm", "neutral", "cool"),
    }, ["device"]),
  },
  {
    name: "home_door", title: "Control doors and locks", group: "Smart home", risk: "danger",
    description: "Open, close, lock or unlock a door, gate or garage.",
    input: input({ device, action: choice("Door action", "open", "close", "lock", "unlock") }, ["device", "action"]),
  },
  {
    name: "papers_search", title: "Find documents", group: "Documents", risk: "look",
    description: "Search filed documents by words or dates, or list the newest ones.",
    input: input({
      search: text("Words, names or amounts", 300),
      from: text("First date in YYYY-MM-DD format", 10),
      until: text("Last date in YYYY-MM-DD format", 10),
    }),
  },
  {
    name: "papers_read", title: "Read a document", group: "Documents", risk: "look",
    description: "Read a document by its number, one part at a time.",
    input: input({ paper, part }, ["paper"]),
  },
  {
    name: "papers_to_pay", title: "List unpaid bills", group: "Documents", risk: "look",
    description: "Show filed bills awaiting payment with amounts and due dates.",
    input: input({ until: text("Include bills due by this date", 20) }),
  },
  {
    name: "papers_file", title: "File a document", group: "Documents", risk: "change",
    description: "Update document details and payment status using the information on the document.",
    input: input({
      paper,
      title: text("Document title", 200),
      sender: text("Sender name", 200),
      kind: text("Document type", 100),
      date: text("Document date in YYYY-MM-DD format", 10),
      amount: { type: "number", description: "Bill amount" },
      currency: text("Three-letter currency code", 3),
      pay_by: text("Due date in YYYY-MM-DD format", 10),
      paid: flag("Whether the bill has been paid"),
    }, ["paper"]),
  },
  {
    name: "papers_add", title: "Import a document", group: "Documents", risk: "change",
    description: "Add a shared file to the document archive.",
    input: input({ file }, ["file"]),
  },
  {
    name: "films_find", title: "Find films and series", group: "Media", risk: "look",
    description: "Search the media library by title, description, genre or viewing history.",
    input: input({
      search: text("Title or keywords", 200),
      genre: text("Genre name", 60),
      unseen: flag("Only include unwatched titles"),
    }),
  },
  {
    name: "films_screens", title: "List screens", group: "Media", risk: "look",
    description: "Show connected screens and what is playing on each one.",
    input: input({}),
  },
  {
    name: "films_play", title: "Control playback", group: "Media", risk: "change",
    description: "Play a title, pause, resume or stop playback on a connected screen.",
    input: input({
      action: choice("Playback command", "play", "pause", "resume", "stop"),
      film: text("Title to play", 200),
      screen: text("Screen name from films_screens", 100),
    }, ["action"]),
  },
  {
    name: "films_let_in", title: "Authorize a screen", group: "Media", risk: "danger",
    description: "Sign a device into Jellyfin as Family using its Quick Connect code.",
    input: input({ code: text("Six-digit code shown on the device", 20) }, ["code"]),
  },
] as const satisfies readonly ToolDefinition[];

export type ToolName = (typeof toolCatalog)[number]["name"];

const byName = new Map<string, ToolDefinition>(toolCatalog.map(tool => [tool.name, tool]));

export function isToolName(name: unknown): name is ToolName {
  return typeof name === "string" && byName.has(name);
}

export function getTool(name: ToolName): ToolDefinition {
  const tool = byName.get(name);
  if (!tool) throw new Error("Unknown tool.");
  return tool;
}

/** Only enumerable data properties belong in a JSON call. Avoid invoking getters. */
function dataValue(value: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) throw new Error("Invalid tool input.");
  return descriptor.value;
}

function entries(value: unknown): [string, unknown][] {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected an object.");
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw new Error("Expected a plain object.");
  return Reflect.ownKeys(value).map(key => {
    if (typeof key !== "string" || key === "__proto__" || key === "constructor" || key === "prototype") {
      throw new Error("Invalid tool input key.");
    }
    return [key, dataValue(value, key)];
  });
}

function checkedValue(field: string, schema: ToolProperty, value: unknown): unknown {
  switch (schema.type) {
    case "string":
      if (typeof value === "string" && value.length <= (schema.maxLength ?? 4_000) &&
          (!schema.enum || schema.enum.includes(value))) return value;
      break;
    case "boolean":
      if (typeof value === "boolean") return value;
      break;
    case "integer":
      if (Number.isSafeInteger(value)) return value;
      break;
    case "number":
      if (Number.isFinite(value)) return value;
      break;
    case "array": {
      if (!Array.isArray(value) || value.length > 200 || Reflect.ownKeys(value).length !== value.length + 1) break;
      const items = Array.from({ length: value.length }, (_, index) => dataValue(value, String(index)));
      if (items.every(item => typeof item === "string")) return items;
      break;
    }
    case "object": {
      const pairs = entries(value);
      if (pairs.some(([, item]) => typeof item !== "string")) break;
      const copy = Object.fromEntries(pairs);
      if (JSON.stringify(copy).length <= (schema.maxLength ?? 50_000)) return copy;
      break;
    }
  }
  throw new Error(`Invalid value for ${field}.`);
}

/** Validate and copy the complete call before it is displayed, approved or run. */
export function validateToolInput(name: ToolName, value: unknown): Record<string, unknown> {
  const { properties, required } = getTool(name).input;
  const result: Record<string, unknown> = {};
  for (const [field, raw] of entries(value)) {
    if (!Object.hasOwn(properties, field)) throw new Error("Unexpected tool input field.");
    result[field] = checkedValue(field, properties[field], raw);
  }
  for (const field of required ?? []) {
    const item = result[field];
    if (!Object.hasOwn(result, field) || (typeof item === "string" && !item.trim())) {
      throw new Error(`Missing required field ${field}.`);
    }
  }
  return result;
}
