// The bundled CLI selects the default dashboard image. Local installers
// need the same version check as tagged releases before tsup builds either entry.
export function versionDefines(desktop, cli) {
  if (typeof desktop !== "string" || !desktop.trim() || desktop !== cli) {
    throw new Error(
      `Desktop (${desktop}) and bundled CLI (${cli}) must match. Set the same version in desktop/package.json and cli/package.json.`,
    );
  }
  const version = JSON.stringify(desktop);
  return { __DESKTOP_VERSION__: version, __CLI_VERSION__: version };
}
