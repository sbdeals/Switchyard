export const targets = ["postgres-to-supabase", "postgres-to-postgres", "app"] as const;
export const methods = ["auto", "logical", "dump"] as const;
export const extensions = ["vector", "pg_stat_statements", "uuid-ossp", "pgcrypto", "postgis", "citext", "hstore"] as const;
export const poolers = ["direct", "pgbouncer", "supavisor"] as const;

export type Extension = typeof extensions[number];
export interface PlaybookProfile {
  target: typeof targets[number];
  method: typeof methods[number];
  sizeGiB: number;
  throughputMiBps: number;
  maxFreezeMinutes: number;
  sourceMajor: number;
  targetMajor: number;
  extensions: Extension[];
  availableExtensions: Extension[];
  logicalEnabled: boolean;
  replicaIdentityReady: boolean;
  schemaReady: boolean;
  rolesReady: boolean;
  rlsReady: boolean;
  bucketsReady: boolean;
  pooler: typeof poolers[number];
  poolerTested: boolean;
}

/** Example of a rehearsed, 64 GiB production database, never live discovery. */
export const sampleProfile: PlaybookProfile = {
  target: "postgres-to-supabase",
  method: "auto",
  sizeGiB: 64,
  throughputMiBps: 250,
  maxFreezeMinutes: 20,
  sourceMajor: 16,
  targetMajor: 17,
  extensions: ["vector", "pg_stat_statements", "uuid-ossp", "pgcrypto"],
  availableExtensions: [...extensions],
  logicalEnabled: true,
  replicaIdentityReady: true,
  schemaReady: true,
  rolesReady: true,
  rlsReady: true,
  bucketsReady: true,
  pooler: "supavisor",
  poolerTested: true,
};

export interface PreflightCheck {
  name: string;
  status: "pass" | "warning" | "blocker";
  guidance: string;
  sql?: string;
}

export interface Playbook {
  dryRun: true;
  profile: PlaybookProfile;
  method: "logical" | "dump" | "blue-green";
  ready: boolean;
  estimate: {
    transferMinutes: number;
    freezeMinutes: number;
    assumptions: string;
  };
  preflight: PreflightCheck[];
  phases: { title: string; steps: string[]; commands: string[] }[];
  verification: { title: string; instructions: string; sql: string }[];
  abortCriteria: string[];
  rollback: string[];
}
