export const ENGINES = ["postgres", "mysql", "mariadb", "mongo", "redis"] as const;
export type Engine = (typeof ENGINES)[number];

export interface EngineMeta {
  id: Engine;
  label: string;
  /** Compact label for tight spots like the engine picker tabs. */
  short: string;
  /** Docker image base; full tag is `${image}:${version}`. */
  image: string;
  versions: string[];
  accent: string; // hex accent color for the engine
  /** Whether this engine takes a database name / user (redis takes neither). */
  hasDatabaseName: boolean;
  hasUser: boolean;
  defaultPort: number;
}

export const ENGINE_META: Record<Engine, EngineMeta> = {
  postgres: {
    id: "postgres",
    label: "PostgreSQL",
    short: "Postgres",
    image: "postgres",
    versions: ["18", "17", "16", "15"],
    accent: "#4f9bd9",
    hasDatabaseName: true,
    hasUser: true,
    defaultPort: 5432,
  },
  mysql: {
    id: "mysql",
    label: "MySQL",
    short: "MySQL",
    image: "mysql",
    versions: ["8.4", "8.0"],
    accent: "#e8a13a",
    hasDatabaseName: true,
    hasUser: true,
    defaultPort: 3306,
  },
  mariadb: {
    id: "mariadb",
    label: "MariaDB",
    short: "MariaDB",
    image: "mariadb",
    versions: ["11", "10"],
    accent: "#c0765a",
    hasDatabaseName: true,
    hasUser: true,
    defaultPort: 3306,
  },
  mongo: {
    id: "mongo",
    label: "MongoDB",
    short: "MongoDB",
    image: "mongo",
    versions: ["8", "7", "6"],
    accent: "#3ecf8e",
    hasDatabaseName: false,
    hasUser: true,
    defaultPort: 27017,
  },
  redis: {
    id: "redis",
    label: "Redis",
    short: "Redis",
    image: "redis",
    versions: ["7", "6"],
    accent: "#ff5c5c",
    hasDatabaseName: false,
    hasUser: false,
    defaultPort: 6379,
  },
};

export const ENGINE_LIST = Object.values(ENGINE_META);

/** MongoDB can't skip one of these. The newest 8 only opens the data of 8.0 and later. */
const MONGO_STEPS = ["6", "7", "8.0", "8"];

/** The versions that can open the data of this one. An older version can't: it doesn't start. */
export function newerVersions(engine: Engine, current: string): string[] {
  // "8" stands for the newest 8, "latest" for the newest of all.
  const parts = (version: string) => (/^\d+(\.\d+)*/.exec(version)?.[0].split(".").map(Number) ?? []);
  const versions = engine === "mongo" ? MONGO_STEPS : ENGINE_META[engine].versions;
  const newer = versions.filter((version) => {
    const [one, other] = [parts(version), parts(current)];
    for (let i = 0; i < Math.max(one.length, other.length); i++) {
      const difference = (one[i] ?? Infinity) - (other[i] ?? Infinity);
      if (difference) return difference > 0;
    }
    return false;
  });
  return engine === "mongo" ? newer.slice(0, 1) : newer;
}

/** What to say when Docker went back to the old version. */
export const newVersionDidNotStart = (engine: Engine) =>
  `The new version didn't start with this database's data, so the old one runs again.${engine === "mongo"
    ? " MongoDB first needs setFeatureCompatibilityVersion for the version that runs now." : ""}`;

/**
 * Every major version has its own files and, from 18 on, its own folder. Dokploy
 * keeps only the folder of the version that the database was created with, so
 * after a change it looks empty, and each restart deletes what was written since.
 */
export const POSTGRES_KEEPS_ITS_VERSION =
  "PostgreSQL can't open the data of another version. To move to a newer one, create a new database with that version in Dokploy, then restore a backup into it.";
