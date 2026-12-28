/**
 * Switchyard's own Dockerfiles for the usual small programs. Dokploy's general
 * builder makes them as well, but it downloads many times as much for each of
 * them and starts Node programs with an old Node. What isn't usual goes there.
 */
import { Refusal } from "../core/route";

type Files = ReadonlyMap<string, Buffer>;

export interface Recipe {
  dockerfile: string;
  /** Where it answers. Without it, the program listens on the port in PORT. */
  port?: number;
  /** For the owner: how the folder is built. */
  words: string;
}

/** The oldest one that still gets repairs for a good while. */
const USUAL_NODE = 24;
const NEWEST_NODE = 26;
/**
 * The first program in a container doesn't notice that it should stop, and is
 * killed after ten seconds. So a shell is the first, and hands it on.
 */
const run = (command: string) => `CMD ${JSON.stringify(["sh", "-c", `trap 'kill -TERM $!; wait $!; exit 143' TERM; { ${command}\n} & wait $!`])}`;
const file = (lines: readonly (string | false)[]) => `${lines.filter(Boolean).join("\n")}\n`;

/** "20.x" and "^22.4" name one. ">=18" is content with a newer one. */
function nodeFor(wish: string): number {
  const wanted = Number(/\d+/.exec(wish)?.[0] ?? 0);
  if (wanted < 18 || wanted > NEWEST_NODE) return USUAL_NODE;
  return /^\s*>=?[^<]*$/.test(wish) ? Math.max(wanted, USUAL_NODE) : wanted;
}

interface About { main?: unknown; scripts?: Record<string, unknown>; engines?: { node?: unknown } }

function readAbout(source: Buffer): About | null {
  let about: unknown;
  try {
    about = JSON.parse(source.toString("utf8"));
  } catch (error) {
    throw new Refusal(`The package.json can't be read: ${error instanceof Error ? error.message : "it isn't JSON"}.`);
  }
  return about && typeof about === "object" && !Array.isArray(about) ? about : null;
}

const NGINX = "server { listen 80; root /usr/share/nginx/html; location / { try_files $uri $uri/ $uri.html /index.html; } }";

function forNode(files: Files): Recipe | null {
  if (["bun.lock", "bun.lockb"].some((name) => files.has(name))) return null;
  const about = readAbout(files.get("package.json")!);
  if (!about) return null;
  const { scripts = {}, main } = about;
  const entry = [typeof main === "string" ? main.replace(/^\.\//, "") : "", "server.js", "index.js"].find((name) => files.has(name));
  // npm runs "prestart" first. Without one there is no need to keep npm in memory beside the program.
  const start = scripts.prestart || scripts.poststart ? "npm start" : typeof scripts.start === "string" ? scripts.start : entry && `node ${entry}`;
  if (!start && !scripts.build) return null;

  const node = nodeFor(typeof about.engines?.node === "string" ? about.engines.node : files.get(".nvmrc")?.toString("utf8") ?? "");
  const corepack = node > 24 ? "npm install -g corepack && corepack enable" : "corepack enable";
  const install = files.has("pnpm-lock.yaml") ? `RUN ${corepack} && pnpm install --frozen-lockfile`
    : files.has("yarn.lock") ? `RUN ${corepack} && yarn install`
      : `RUN --mount=type=cache,target=/root/.npm ${files.has("package-lock.json") ? "npm ci" : "npm install"}`;
  const built = [`FROM node:${node}-slim${start ? "" : " AS build"}`, "WORKDIR /app", "COPY . .", install, !!scripts.build && "RUN npm run build"];
  if (start) return { dockerfile: file([...built, "ENV NODE_ENV=production PORT=3000", "ENV PATH=/app/node_modules/.bin:$PATH", "EXPOSE 3000", run(start)]), words: "as a Node program" };
  return {
    port: 80, words: "as a website, after its build",
    dockerfile: file([
      ...built,
      'RUN for place in dist dist/*/browser build out _site .output/public public; do if [ -f "$place/index.html" ]; then mv "$place" /site; exit 0; fi; done; echo "The build left no index.html in dist, build, out, _site or public, and package.json has no start script."; exit 1',
      "", "FROM nginx:alpine", "COPY --from=build /site /usr/share/nginx/html",
      `RUN echo '${NGINX}' > /etc/nginx/conf.d/default.conf`, "EXPOSE 80",
    ]),
  };
}

function forPython(files: Files): Recipe | null {
  const entry = ["main.py", "app.py", "server.py"].find((name) => files.has(name));
  if (!entry || ["pyproject.toml", "Pipfile", "manage.py"].some((name) => files.has(name))) return null;
  const code = files.get(entry)!.toString("utf8");
  const list = files.get("requirements.txt")?.toString("utf8");
  const program = entry.replace(/\.py$/, "");
  // Written for a server that somebody else starts.
  const api = /^(\w+)\s*=\s*FastAPI\(/m.exec(code)?.[1];
  const site = /^(\w+)\s*=\s*Flask\(/m.exec(code)?.[1];
  const server = api && !/uvicorn\.run\(/.test(code) ? `uvicorn ${program}:${api} --host 0.0.0.0 --port $PORT`
    : site && !new RegExp(`\\b${site}\\.run\\(`).test(code) ? `flask --app ${program} run --host 0.0.0.0 --port $PORT` : null;
  const missing = server?.startsWith("uvicorn") && !/^uvicorn\b/m.test(list ?? "") ? " uvicorn" : "";
  return {
    words: "as a Python program",
    dockerfile: file([
      "FROM python:3.13-slim", "WORKDIR /app", "COPY . .",
      list !== undefined && `RUN --mount=type=cache,target=/root/.cache/pip pip install -r requirements.txt${missing}`,
      "ENV PYTHONUNBUFFERED=1 PORT=3000", "EXPOSE 3000", run(server ?? `python ${entry}`),
    ]),
  };
}

/** Null: nothing usual. */
export function recipeFor(files: Files): Recipe | null {
  if (files.has("Procfile")) return null;
  return files.has("package.json") ? forNode(files) : forPython(files);
}
