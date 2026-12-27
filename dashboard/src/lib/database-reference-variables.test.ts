import { describe, expect, it } from "vitest";
import type { Engine } from "./dokploy";
import { buildDatabaseReferenceVariables } from "./database-reference-variables";

const database = (engine: Engine) => ({
  engine,
  appName: "database-private",
  databaseUser: "app_user",
  databaseName: "app_db",
  externalPort: null as number | null,
});

describe("buildDatabaseReferenceVariables", () => {
  it("exposes Postgres's internal URL and connection fields", () => {
    expect(buildDatabaseReferenceVariables(database("postgres"), "secret")).toEqual({
      DATABASE_URL: "postgresql://app_user:secret@database-private:5432/app_db",
      PGHOST: "database-private",
      PGPORT: "5432",
      PGUSER: "app_user",
      PGPASSWORD: "secret",
      PGDATABASE: "app_db",
    });
  });

  it.each(["mysql", "mariadb"] as const)("exposes MySQL-compatible variables for %s", (engine) => {
    expect(buildDatabaseReferenceVariables(database(engine), "secret")).toEqual({
      MYSQL_URL: "mysql://app_user:secret@database-private:3306/app_db",
      MYSQLHOST: "database-private",
      MYSQLPORT: "3306",
      MYSQLUSER: "app_user",
      MYSQLPASSWORD: "secret",
      MYSQLDATABASE: "app_db",
    });
  });

  it("exposes Mongo variables with the admin authentication source", () => {
    expect(buildDatabaseReferenceVariables(database("mongo"), "secret")).toEqual({
      MONGO_URL: "mongodb://app_user:secret@database-private:27017/app_db?authSource=admin",
      MONGOHOST: "database-private",
      MONGOPORT: "27017",
      MONGOUSER: "app_user",
      MONGOPASSWORD: "secret",
      MONGODATABASE: "app_db",
    });
  });

  it("defaults Mongo's missing database to admin", () => {
    const variables = buildDatabaseReferenceVariables({ ...database("mongo"), databaseName: null }, "secret");
    expect(variables.MONGODATABASE).toBe("admin");
    expect(variables.MONGO_URL).toBe(
      "mongodb://app_user:secret@database-private:27017/admin?authSource=admin",
    );
  });

  it("exposes Redis's private URL with the default user and database", () => {
    expect(buildDatabaseReferenceVariables(database("redis"), "secret")).toEqual({
      REDIS_URL: "redis://default:secret@database-private:6379/0",
      REDISHOST: "database-private",
      REDISPORT: "6379",
      REDISPASSWORD: "secret",
    });
  });

  it("preserves an empty Redis password without adding URL authentication", () => {
    const variables = buildDatabaseReferenceVariables(database("redis"), "");
    expect(variables.REDIS_URL).toBe("redis://database-private:6379/0");
    expect(variables.REDISPASSWORD).toBe("");
  });

  it.each([
    ["postgres", "DATABASE_URL", "PGUSER", "PGPASSWORD", "PGDATABASE"],
    ["mysql", "MYSQL_URL", "MYSQLUSER", "MYSQLPASSWORD", "MYSQLDATABASE"],
    ["mariadb", "MYSQL_URL", "MYSQLUSER", "MYSQLPASSWORD", "MYSQLDATABASE"],
    ["mongo", "MONGO_URL", "MONGOUSER", "MONGOPASSWORD", "MONGODATABASE"],
    ["redis", "REDIS_URL", null, "REDISPASSWORD", null],
  ] as const)("URI-encodes %s credentials and names, while preserving raw component values", (
    engine, urlKey, userKey, passwordKey, databaseKey,
  ) => {
    const value = "user@:/?#% !'()*$`\\\n日本";
    const variables = buildDatabaseReferenceVariables({
      ...database(engine), databaseUser: value, databaseName: value,
    }, value);
    const uri = variables[urlKey];
    const parsed = new URL(uri);
    expect(decodeURIComponent(parsed.password)).toBe(value);
    expect(decodeURIComponent(parsed.username)).toBe(engine === "redis" ? "default" : value);
    expect(decodeURIComponent(parsed.pathname.slice(1))).toBe(engine === "redis" ? "0" : value);
    expect(parsed.search).toBe(engine === "mongo" ? "?authSource=admin" : "");
    expect(parsed.hash).toBe("");
    expect(uri).toContain("%40%3A%2F%3F%23%25");
    expect(uri).toContain("%21%27%28%29%2A");
    expect(variables[passwordKey]).toBe(value);
    if (userKey) expect(variables[userKey]).toBe(value);
    if (databaseKey) expect(variables[databaseKey]).toBe(value);
  });

  it("adds a Postgres public URL only when its host and external port are available", () => {
    const db = { ...database("postgres"), externalPort: 15432 };
    const variables = buildDatabaseReferenceVariables(db, "p@ss", " public.example.test ");
    expect(variables.DATABASE_PUBLIC_URL).toBe(
      "postgresql://app_user:p%40ss@public.example.test:15432/app_db",
    );
    expect(variables.DATABASE_URL).toBe("postgresql://app_user:p%40ss@database-private:5432/app_db");
    expect(variables.PGHOST).toBe("database-private");
    expect(variables.PGPORT).toBe("5432");
  });

  it.each([undefined, null, "", "   "])("omits the public URL when the host is %s", (publicHost) => {
    const db = { ...database("postgres"), externalPort: 15432 };
    expect(buildDatabaseReferenceVariables(db, "secret", publicHost)).not.toHaveProperty("DATABASE_PUBLIC_URL");
  });

  it.each([undefined, null, 0, -1, 65536, 12.5, NaN])(
    "omits the public URL when the external port is %s",
    (externalPort) => {
      const db = { ...database("postgres"), externalPort };
      expect(buildDatabaseReferenceVariables(db, "secret", "public.example.test"))
        .not.toHaveProperty("DATABASE_PUBLIC_URL");
    },
  );

  it.each(["2001:db8::1", "[2001:db8::1]"])("supports an IPv6 public host %s", (publicHost) => {
    const db = { ...database("postgres"), externalPort: 15432 };
    expect(buildDatabaseReferenceVariables(db, "secret", publicHost).DATABASE_PUBLIC_URL).toBe(
      "postgresql://app_user:secret@[2001:db8::1]:15432/app_db",
    );
  });

  it("keeps empty SQL credentials explicit without converting them to null text", () => {
    const variables = buildDatabaseReferenceVariables({
      ...database("mysql"), databaseUser: null, databaseName: null,
    }, "");
    expect(variables.MYSQL_URL).toBe("mysql://database-private:3306/");
    expect(variables.MYSQLUSER).toBe("");
    expect(variables.MYSQLPASSWORD).toBe("");
    expect(variables.MYSQLDATABASE).toBe("");
  });

  it("reports a missing private endpoint without including credentials", () => {
    const db = { ...database("postgres"), appName: "" };
    expect(() => buildDatabaseReferenceVariables(db, "secret-error-sentinel"))
      .toThrow(/^Database endpoint is unavailable$/);
  });
});
