import { parseVariables } from "./shared-variables";

/** Parse an optional container port, rejecting invalid explicit overrides. */
export function parseAppPort(value?: string | number | null): number | undefined {
  const text = String(value ?? "").trim();
  if (!text) return undefined;
  const port = validPort(text);
  if (port === undefined) throw new Error("Port must be a whole number between 1 and 65535.");
  return port;
}

function validPort(value: string): number | undefined {
  if (!/^\d+$/.test(value)) return undefined;
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined;
}

export function environmentAppPort(env?: string | null): number | undefined {
  const value = parseVariables(env ?? "").findLast((entry) => entry.key === "PORT")?.value;
  return value === undefined ? undefined : validPort(value.trim());
}

/** Port of the web page of images that also declare a lower one, by the last part of the image's name. */
const WEB_PAGE_PORTS: Record<string, number> = {
  mailhog: 8025,
  mailpit: 8025,
  portainer: 9000,
  "portainer-ce": 9000,
  "portainer-ee": 9000,
  rabbitmq: 15672, // Declared only by the images with the management page.
};

/** Resolve the container port for an application's generated public URL. */
export function resolveAppPort(input: {
  port?: string | number | null;
  image?: string | null;
  exposedPorts?: string[];
  env?: string | null;
}): number {
  // Precedence: explicit port > env PORT > exposed web page of a known image >
  // lowest exposed TCP port > known image default > HTTP (images) / 3000 (repo
  // builds). Sort EXPOSE for determinism.
  // Of the ports below 1024, only 80 and 443 are for web pages: Gitea also exposes 22 for SSH.
  const explicit = parseAppPort(input.port);
  if (explicit !== undefined) return explicit;

  const envPort = environmentAppPort(input.env);
  if (envPort !== undefined) return envPort;

  const exposed = (input.exposedPorts ?? [])
    .filter((key) => /^\d+\/tcp$/.test(key))
    .map((key) => validPort(key.split("/")[0]))
    .filter((port): port is number => port !== undefined)
    .sort((a, b) => a - b);
  const image = (input.image ?? "").trim().split("@")[0].replace(/:[^/]*$/, "");
  const webPage = WEB_PAGE_PORTS[image.split("/").at(-1)!];
  if (exposed.includes(webPage)) return webPage;
  if (exposed.length > 0) return exposed.find((port) => port === 80 || port === 443 || port >= 1024) ?? exposed[0];

  if (/^(?:(?:docker\.io|index\.docker\.io)\/)?(?:library\/)?(?:nginx|httpd)$/.test(image)) {
    return 80;
  }

  return image ? 80 : 3000;
}
