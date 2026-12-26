import { createTracker } from "./server.js";

const host = process.env.HOST || "127.0.0.1";
const port = Number(process.env.PORT || "3001");
const tracker = await createTracker(process.env);

tracker.server.listen(port, host, () => {
  console.log("Inbound Document Tracker listening on " + host + ":" + port);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => tracker.close().catch(() => { process.exitCode = 1; }));
}
