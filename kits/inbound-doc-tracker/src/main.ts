import { once } from "node:events";
import { createTracker } from "./server.js";

async function start() {
  const host = process.env.HOST || "127.0.0.1";
  const port = Number(process.env.PORT || "3001");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid PORT");
  const app = await createTracker(process.env);
  try {
    app.server.listen(port, host);
    await once(app.server, "listening");
  } catch (error) {
    await app.close();
    throw error;
  }
  console.log("Inbound Document Tracker listening on port " + port);
  function stop() {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    app.close().catch(() => {
      console.error("Shutdown failed");
      process.exitCode = 1;
    });
  }
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

// Configuration, driver and filesystem exceptions may contain credentials.
start().catch(() => {
  console.error("Inbound Document Tracker could not start. Check API_TOKEN, bind address and service settings.");
  process.exitCode = 1;
});
