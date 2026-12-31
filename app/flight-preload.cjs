// Visual-only window. No event object or page-to-main IPC is exposed.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("onFlight", (callback) => {
  ipcRenderer.removeAllListeners("flight:frame");
  if (typeof callback === "function")
    ipcRenderer.on("flight:frame", (_event, frame) => {
      callback(frame);
      document.body.style.visibility = "";
    });
});
// Prevent a previous label from flashing when the hidden surface is reused.
ipcRenderer.on("flight:hide", () => {
  document.body.style.visibility = "hidden";
});
