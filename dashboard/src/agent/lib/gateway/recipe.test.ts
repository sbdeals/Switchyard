import { execFileSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { recipeFor } from "./recipe";

const files = (all: Record<string, string>) => new Map(Object.entries(all).map(([name, text]) => [name, Buffer.from(text)]));
const node = (about: object, more: Record<string, string> = {}) => recipeFor(files({ "package.json": JSON.stringify(about), ...more }));
/** The command that starts it, out of the shell that hands on "stop". */
const startOf = (recipe: ReturnType<typeof recipeFor>) => {
  const [shell, option, line] = JSON.parse(/\nCMD (.*)\n$/.exec(recipe!.dockerfile)![1]) as string[];
  expect([shell, option]).toEqual(["sh", "-c"]);
  return /^trap 'kill -TERM \$!; wait \$!; exit 143' TERM; \{ (.*)\n\} & wait \$!$/.exec(line)![1];
};

describe("a recipe for a Node program", () => {
  it("installs, builds and starts it as its package.json says", () => {
    const recipe = node({ scripts: { start: "node server.js", build: "tsc" } }, { "package-lock.json": "{}" })!;
    const { dockerfile, words } = recipe;
    expect(words).toBe("as a Node program");
    expect(startOf(recipe)).toBe("node server.js");
    expect(dockerfile).toMatch(/^FROM node:24-slim\n/);
    expect(dockerfile).toMatch(/npm ci\n[^]*npm run build\n[^]*CMD /);
    expect(dockerfile).toContain("ENV NODE_ENV=production PORT=3000");
    // Only what is needed to build it is missing in production, so this comes after the build.
    expect(dockerfile.indexOf("NODE_ENV")).toBeGreaterThan(dockerfile.indexOf("npm run build"));
  });

  it("takes the package manager whose list is there", () => {
    const start = { scripts: { start: "x" } };
    expect(node(start)!.dockerfile).toContain(" npm install\n");
    expect(node(start, { "pnpm-lock.yaml": "" })!.dockerfile).toMatch(/corepack enable[^]*pnpm install --frozen-lockfile/);
    expect(node(start, { "yarn.lock": "" })!.dockerfile).toMatch(/corepack enable[^]*yarn install/);
    expect(node(start, { "bun.lock": "" })).toBeNull();
  });

  it("finds the start of a program that has no start script", () => {
    expect(startOf(node({ main: "./app.js" }, { "app.js": "" }))).toBe("node app.js");
    expect(startOf(node({}, { "server.js": "" }))).toBe("node server.js");
    // npm runs what stands before and after a start, so it has to do it then.
    expect(startOf(node({ scripts: { prestart: "node seed.js", start: "node ." } }))).toBe("npm start");
  });

  it("makes a line that a shell understands, also with a comment in it", () => {
    for (const start of ["node server.js", "node migrate.js && node server.js", "PORT=80 node . # the page"]) {
      const [, , line] = JSON.parse(/\nCMD (.*)\n$/.exec(node({ scripts: { start } })!.dockerfile)![1]) as string[];
      expect(() => execFileSync("sh", ["-n", "-c", line], { stdio: "pipe" })).not.toThrow();
    }
  });

  it("uses the Node it was written for", () => {
    const from = (wish: string) => /^FROM node:(\d+)/.exec(node({ scripts: { start: "x" }, engines: { node: wish } })!.dockerfile)![1];
    expect([from("20.x"), from("^22.4.0"), from(">=18"), from(">= 26"), from("8"), from("*"), from("99")]).toEqual(["20", "22", "24", "26", "24", "24", "24"]);
    expect(node({ scripts: { start: "x" } }, { ".nvmrc": "v22.1.0\n" })!.dockerfile).toMatch(/^FROM node:22-slim/);
  });

  it("serves the finished pages of a site that is only built", () => {
    const { dockerfile, port, words } = node({ scripts: { dev: "vite", build: "vite build", preview: "vite preview" } }, { "index.html": "" })!;
    expect(words).toBe("as a website, after its build");
    expect(port).toBe(80);
    expect(dockerfile).toMatch(/npm run build[^]*FROM nginx:alpine[^]*try_files[^]*EXPOSE 80\n$/);
  });

  it("leaves everything else to somebody else", () => {
    expect(node({}, { "index.html": "" })).toBeNull();
    expect(node({ name: "a library" })).toBeNull();
    expect(node({ scripts: { start: "x" } }, { Procfile: "web: node x" })).toBeNull();
    expect(recipeFor(files({ "go.mod": "" }))).toBeNull();
    expect(recipeFor(files({ "package.json": "[]" }))).toBeNull();
    expect(() => recipeFor(files({ "package.json": "{ scripts: }" }))).toThrow(/package\.json/);
  });
});

describe("a recipe for a Python program", () => {
  it("installs its list and starts its main file", () => {
    const { dockerfile, words } = recipeFor(files({ "requirements.txt": "flask", "main.py": "", "app.py": "" }))!;
    expect(words).toBe("as a Python program");
    expect(dockerfile).toMatch(/^FROM python:3\.13-slim\n[^]*pip install -r requirements\.txt\n[^]*python main\.py/);
    expect(recipeFor(files({ "app.py": "" }))!.dockerfile).not.toContain("pip install");
  });

  it("starts a program that needs its server for it", () => {
    const start = (name: string, code: string, list: string) => startOf(recipeFor(files({ "requirements.txt": list, [name]: code })));
    expect(start("main.py", "from fastapi import FastAPI\napi = FastAPI(title='x')", "fastapi\nuvicorn[standard]==0.30")).toBe("uvicorn main:api --host 0.0.0.0 --port $PORT");
    expect(start("app.py", "from flask import Flask\napp = Flask(__name__)", "Flask>=3")).toBe("flask --app app run --host 0.0.0.0 --port $PORT");
    expect(start("app.py", "app = Flask(__name__)\nif __name__ == '__main__':\n    app.run(host='0.0.0.0')", "flask")).toBe("python app.py");
  });

  it("leaves bigger ones to somebody else", () => {
    for (const name of ["pyproject.toml", "Pipfile", "manage.py", "Procfile"]) expect(recipeFor(files({ "requirements.txt": "", "main.py": "", [name]: "" }))).toBeNull();
    expect(recipeFor(files({ "requirements.txt": "" }))).toBeNull();
  });
});
