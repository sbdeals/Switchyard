import { expect, test } from "vitest";
import { moveAddresses } from "./template-address";

const OLD = "shop-ghost-1a2b3c-203-0-113-5.sslip.io";
const local = (port = "") => new Map([[OLD, { host: "ghost.localhost", origin: `http://ghost.localhost${port}` }]]);

// How the apps of the catalogue write their own address.
test.each([
  {
    app: "n8n",
    env: `N8N_HOST=${OLD}\nN8N_PORT=5678`, compose: "- N8N_HOST=${N8N_HOST}\n- WEBHOOK_URL=https://${N8N_HOST}/",
    newEnv: "N8N_HOST=ghost.localhost\nN8N_PORT=5678", newCompose: "- N8N_HOST=${N8N_HOST}\n- WEBHOOK_URL=http://${N8N_HOST}:8080/",
  },
  {
    app: "Ghost",
    env: `GHOST_HOST=${OLD}`, compose: "url: http://${GHOST_HOST}\n",
    newEnv: "GHOST_HOST=ghost.localhost", newCompose: "url: http://${GHOST_HOST}:8080\n",
  },
  {
    app: "Vaultwarden",
    env: `SIGNUPS_ALLOWED=true\nDOMAIN=https://${OLD}`, compose: "DOMAIN: ${DOMAIN}",
    newEnv: "SIGNUPS_ALLOWED=true\nDOMAIN=http://ghost.localhost:8080", newCompose: "DOMAIN: ${DOMAIN}",
  },
  {
    app: "with quotes, a default and a path",
    env: `HOST="${OLD}"\nCORS='https://${OLD}/api,wss://${OLD}'`, compose: 'A: "https://${HOST:-localhost}/x" B: http://$HOST C: ${HOST}',
    newEnv: `HOST="ghost.localhost"\nCORS='http://ghost.localhost:8080/api,ws://ghost.localhost:8080'`,
    newCompose: 'A: "http://${HOST:-localhost}:8080/x" B: http://$HOST:8080 C: ${HOST}',
  },
  {
    app: "with another port, and other variables",
    env: `HOST=${OLD}\nHOST_IP=1.2.3.4\nS3=https://${OLD}:9000`, compose: "- https://${HOST}:9000\n- http://${HOST_IP}\n- http://$HOST_IP",
    newEnv: "HOST=ghost.localhost\nHOST_IP=1.2.3.4\nS3=https://ghost.localhost:9000", newCompose: "- https://${HOST}:9000\n- http://${HOST_IP}\n- http://$HOST_IP",
  },
])("$app", ({ env, compose, newEnv, newCompose }) => {
  const move = moveAddresses(local(":8080"), env);
  expect(move(env)).toBe(newEnv);
  expect(move(compose)).toBe(newCompose);
});

test("on the usual port no number is needed, and what isn't about the address stays as it is", () => {
  const env = `DOMAIN=https://${OLD}\nKEY=a+/=$1`;
  const move = moveAddresses(local(), env);
  expect(move(env)).toBe("DOMAIN=http://ghost.localhost\nKEY=a+/=$1");
  expect(move("services: {}\n")).toBe("services: {}\n");
});

test("on a server, only the address changes, and each of several gets its own", () => {
  const other = OLD.replace("1a2b3c", "9f8e7d");
  const env = `A=https://${OLD}\nB=${other}`;
  const move = moveAddresses(new Map([[OLD, { host: "a.example.test" }], [other, { host: "b.example.test" }]]), env);
  expect(move(env)).toBe("A=https://a.example.test\nB=b.example.test");
  expect(move("http://${B} https://${A}")).toBe("http://${B} https://${A}");
});
