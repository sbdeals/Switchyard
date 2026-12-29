/** A port of this computer that leads straight to an app, past its address and its wall. */
export interface Door {
  /** null: it uses the computer's own network, so each port that it opens is one. */
  port: number | null;
  /** Only programs on this computer get in there. */
  here: boolean;
}

/** What the pages and the assistant see of the walls between projects. */
export interface ProjectWall {
  id: string;
  name: string;
  /** `partly`: some of it is behind the wall. `empty`: nothing in it was ever started. */
  state: "walled" | "open" | "partly" | "empty";
  /** How many apps and databases it has. */
  apps: number;
  /** What is added next starts behind the wall. */
  joins: boolean;
  /** Apps in other projects reach these. */
  outside: string[];
  /** No wall holds these: they use the computer's own network, may tell Docker what to do, or run on another computer. A `guest` is an app of another project. */
  gaps: { app: string; free: "network" | "docker" | "remote" | "guest" }[];
  /** Opened by the owner. */
  doors: (Door & { app: string; id: string })[];
}
