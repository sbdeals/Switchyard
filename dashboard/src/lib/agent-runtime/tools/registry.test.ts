import { afterEach, describe, expect, it, vi } from "vitest";
import * as add from "./add";
import * as backups from "./backups";
import { toolCatalog, type ToolName } from "./catalog";
import * as coder from "./coder";
import * as configuration from "./configuration";
import type { ToolContext } from "./contract";
import * as files from "./files";
import * as films from "./films";
import * as home from "./home";
import { inspectTools } from "./inspect";
import * as lifecycle from "./lifecycle";
import * as machine from "./machine";
import * as papers from "./papers";
import * as publish from "./publish";
import { toolHandlers, toolStamp } from "./registry";
import * as shell from "./shell";
import * as tasks from "./tasks";

vi.mock("server-only", () => ({}));

const modules = [
  add.addTools, backups.backupTools, coder.coderTools, configuration.configurationTools, files.fileTools,
  films.filmTools, home.homeTools, inspectTools, lifecycle.lifecycleTools, machine.machineTools,
  papers.paperTools, publish.publishTools, shell.shellTools, tasks.taskTools,
];
const catalog = toolCatalog.map(tool => tool.name).sort();
const input = { reference: "reviewed input" };
const ctx = { signal: new AbortController().signal, expectedStamp: "reviewed" } as ToolContext;
afterEach(() => vi.restoreAllMocks());

describe("server tool registry", () => {
  it("registers each catalog tool and each module export exactly once", () => {
    expect(catalog).toHaveLength(57);
    expect(Object.keys(toolHandlers).sort()).toEqual(catalog);
    expect(modules.flatMap(group => Object.keys(group)).sort()).toEqual(catalog);
    expect(Object.getPrototypeOf(toolHandlers)).toBeNull();
  });

  it("dispatches every tool to its own module with the original input and context", async () => {
    const implementations = modules.flatMap(group => Object.keys(group).map(name => ({
      name: name as ToolName,
      handler: vi.spyOn(group, name).mockResolvedValue({ text: name }),
    })));
    for (const { name } of toolCatalog) {
      await expect(toolHandlers[name](input, ctx)).resolves.toEqual({ text: name });
    }
    for (const { name, handler } of implementations) {
      expect(handler, name).toHaveBeenCalledExactlyOnceWith(input, ctx);
    }
  });

  it("does not start the handler if cancelled while its module loads", async () => {
    const handler = vi.spyOn(inspectTools, "list_apps").mockResolvedValue({ text: "unexpected" });
    const controller = new AbortController();
    const pending = toolHandlers.list_apps(input, { ...ctx, signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(handler).not.toHaveBeenCalled();
  });
});

describe("approval resource binding", () => {
  it("reads just the relevant resource for each tool and forwards the original arguments", async () => {
    const routes = [
      [["home_switch", "home_set", "home_door"], vi.spyOn(home, "homeStamp"), 3],
      [["publish_page", "publish_folder", "deploy_folder"], vi.spyOn(publish, "publicationStamp"), 3],
      [["wall_project"], vi.spyOn(machine, "wallFingerprint"), 2],
      [["backup_now"], vi.spyOn(backups, "backupStamp"), 1],
      [["run_in_app"], vi.spyOn(shell, "shellFingerprint"), 2],
      [["app_power", "deploy_again"], vi.spyOn(lifecycle, "lifecycleStamp"), 3],
      [["roll_back"], vi.spyOn(lifecycle, "rollbackStamp"), 2],
      [["connect", "set_variables", "ask_for_secret", "add_storage"], vi.spyOn(configuration, "configurationStamp"), 3],
      [["add_app", "add_from_catalogue", "add_database", "add_stack"], vi.spyOn(add, "addStamp"), 3],
      [["copy_owner_file", "save_owner_file", "tidy_owner_files"], vi.spyOn(files, "ownerFileStamp"), 3],
      [["give_to_coder"], vi.spyOn(coder, "coderStamp"), 2],
      [["cancel_task"], vi.spyOn(tasks, "taskStamp"), 2],
      [["papers_file", "papers_add"], vi.spyOn(papers, "paperStamp"), 3],
      [["films_play", "films_let_in"], vi.spyOn(films, "filmStamp"), 3],
    ] as const;
    for (const [names, stamp] of routes) stamp.mockResolvedValue(names[0]);

    const stamped = new Set<ToolName>();
    for (const [names, stamp, arity] of routes) {
      for (const name of names) {
        await expect(toolStamp(name, input, ctx)).resolves.toBe(names[0]);
        expect(stamp).toHaveBeenLastCalledWith(...[name, input, ctx].slice(-arity));
        stamped.add(name);
      }
    }
    for (const name of catalog) {
      if (!stamped.has(name)) await expect(toolStamp(name, input, ctx)).resolves.toBeUndefined();
    }
    for (const [names, stamp] of routes) expect(stamp).toHaveBeenCalledTimes(names.length);
  });

  it("rechecks at dispatch and propagates a failed check instead of reusing a prior stamp", async () => {
    const stamp = vi.spyOn(home, "homeStamp")
      .mockResolvedValueOnce("reviewed")
      .mockRejectedValueOnce(new Error("Device no longer available"));
    await expect(toolStamp("home_door", input, ctx)).resolves.toBe("reviewed");
    await expect(toolStamp("home_door", input, ctx)).rejects.toThrow("Device no longer available");
    expect(stamp).toHaveBeenCalledTimes(2);
  });
});
