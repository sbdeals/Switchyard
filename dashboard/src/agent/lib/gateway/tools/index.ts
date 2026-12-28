/**
 * Every tool there is. A source is asked each time, so a kit's tools are there
 * as soon as it is installed. That is also why nothing is listed outside of a
 * function: some tools need parts that need this list.
 */
import "server-only";
import { coderTools } from "../../assistant/coder-tools";
import { folderTools } from "../../assistant/folder-tools";
import { assistantTools } from "../../assistant/tools";
import { backupTools } from "../../backup/tools";
import { kitsTools } from "../../kits/tools";
import { wallsTools } from "../../walls/tools";
import { watchTools } from "../../watch/tools";
import { addTools as register } from "../registry";
import { addTools } from "./add";
import { changeTools } from "./change";
import { deployFolder, publishFolder } from "./folder";
import { lookTools } from "./look";
import { numberTools } from "./numbers";
import { publishPage } from "./pages";

register("switchyard", () => [...lookTools, ...numberTools, publishPage, publishFolder, deployFolder, ...addTools, ...changeTools]);
register("assistant", () => [...assistantTools, ...folderTools]);
register("coders", coderTools);
register("walls", () => wallsTools);
register("watch", () => watchTools);
register("backup", () => backupTools);
register("kits", () => kitsTools());
