/** Dokploy's own ways back. They have to be typed at the computer itself, so nobody can do it from afar. */
const byDokploy = (program: string) => `docker exec -w /app $(docker ps -qf is-task=true -f label=com.docker.swarm.service.name=dokploy) node -r dotenv/config dist-server/${program}.mjs`;
/** Without the phone. */
export const WAY_BACK = byDokploy("reset-2fa");
/** A new password for the owner, or for the email behind it. */
export const NEW_PASSWORD = byDokploy("reset-password");
/** The owner's password as `switchyard up` knows it. */
export const SHOW_PASSWORD = "npx switchyard-cli@latest config get adminPassword";

/** Dokploy keeps them, and its own page takes them as well. So Switchyard only knows how many are left at most. */
export const spareWords = (left: number | undefined): string =>
  left === undefined || left > 9 ? "" : left ? `${left} of the ten ${left > 1 ? "are" : "is"} left. ` : "All ten are used up, so make new ones now. ";

/** What "Save as a file" writes. It has to make sense in a drawer, years later. */
export const spareCodesFile = ({ codes, email, address, day }: { codes: string[]; email: string; address: string; day: Date }): string => [
  "Spare codes for signing in to Switchyard",
  "",
  `Account: ${email}`,
  `Address: ${address}/login`,
  `Made on: ${day.toLocaleDateString("en-US", { day: "numeric", month: "long", year: "numeric" })}`,
  "",
  "Each code works once, instead of the code from your phone.",
  "Capital letters matter. Making new codes ends these.",
  "",
  ...codes,
  "",
  "No phone and no codes left? Open a terminal at the computer Switchyard runs on",
  "(on Windows: PowerShell) and type this as one line. On Linux, put sudo in front of",
  "both words “docker”. Then your password is enough:",
  "",
  WAY_BACK,
  "",
].join("\n");
