/**
 * The status bridge only works in the bundled wizard. On Windows the primary
 * dashboard has a separate, narrowly scoped bridge for Settings → About.
 */
import { contextBridge, ipcRenderer } from "electron";
import type { UpdateChannel } from "./main/settings.js";

contextBridge.exposeInMainWorld("switchyardDesktop", {
  getState: () => ipcRenderer.invoke("getState"),
  action: (id: string, payload?: unknown) => ipcRenderer.invoke("action", id, payload),
  onState: (cb: (state: unknown) => void) => {
    ipcRenderer.on("state", (_event, state) => cb(state));
  },
});

if (process.platform === "win32") {
  const getChannel = (): Promise<UpdateChannel | null> => ipcRenderer.invoke("updates:get");
  contextBridge.exposeInMainWorld("switchyardUpdates", {
    getChannel,
    getVersions: () => ipcRenderer.invoke("updates:versions"),
    setChannel: (channel: UpdateChannel) => ipcRenderer.invoke("updates:set", channel),
    check: () => ipcRenderer.invoke("updates:check"),
    onChange: (callback: (channel: UpdateChannel) => void) => {
      let active = true;
      const changed = () => void getChannel().then((channel) => {
        if (active && channel) callback(channel);
      }).catch(() => {});
      ipcRenderer.on("updates:changed", changed);
      return () => {
        active = false;
        ipcRenderer.removeListener("updates:changed", changed);
      };
    },
  });
}
