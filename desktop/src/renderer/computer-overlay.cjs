// Bundled, isolated preload. No page script or desktop bridge.
const { ipcRenderer } = require("electron");

window.addEventListener("DOMContentLoaded", () => {
  const stop = document.querySelector("button");
  stop.addEventListener("click", () => ipcRenderer.send("controller:stop"));
  ipcRenderer.once("controller:show", (_event, name) => {
    document.getElementById("name").textContent = name;
    requestAnimationFrame(() => requestAnimationFrame(() => ipcRenderer.send("controller:painted")));
  });
  ipcRenderer.once("controller:stopping", () => {
    document.querySelector(".line").textContent = "Stopping computer control…";
    document.querySelector(".hint").textContent = "Waiting for Switchyard";
    stop.disabled = true;
  });
});
