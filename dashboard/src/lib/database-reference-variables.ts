import type { Database } from "./dokploy";
import { buildDatabaseConnection, databaseConnectionDetails } from "./db-connect";

type ReferenceDatabase = Pick<
  Database,
  "engine" | "appName" | "databaseUser" | "databaseName"
> & Partial<Pick<Database, "externalPort">>;

/**
 * Server-side reference values for a managed database. Callers must authorize
 * access before fetching the password and must not send this map to the client.
 * Internal URLs always use the private appName endpoint, even with a public port.
 */
export function buildDatabaseReferenceVariables(
  db: ReferenceDatabase,
  password: string,
  publicHost?: string | null,
): Record<string, string> {
  const { host, port, user, database } = databaseConnectionDetails(db);
  const { uri } = buildDatabaseConnection(db, password);

  switch (db.engine) {
    case "postgres": {
      const variables: Record<string, string> = {
        DATABASE_URL: uri,
        PGHOST: host,
        PGPORT: String(port),
        PGUSER: user,
        PGPASSWORD: password,
        PGDATABASE: database,
      };
      const externalHost = publicHost?.trim();
      const externalPort = db.externalPort;
      if (externalHost && typeof externalPort === "number"
        && Number.isInteger(externalPort) && externalPort > 0 && externalPort <= 65535) {
        variables.DATABASE_PUBLIC_URL = buildDatabaseConnection(db, password, {
          host: externalHost,
          port: externalPort,
        }).uri;
      }
      return variables;
    }
    case "redis":
      return {
        REDIS_URL: uri,
        REDISHOST: host,
        REDISPORT: String(port),
        REDISPASSWORD: password,
      };
    case "mysql":
    case "mariadb":
      return {
        MYSQL_URL: uri,
        MYSQLHOST: host,
        MYSQLPORT: String(port),
        MYSQLUSER: user,
        MYSQLPASSWORD: password,
        MYSQLDATABASE: database,
      };
    case "mongo":
      return {
        MONGO_URL: uri,
        MONGOHOST: host,
        MONGOPORT: String(port),
        MONGOUSER: user,
        MONGOPASSWORD: password,
        MONGODATABASE: database,
      };
  }
}
