const { contextBridge, ipcRenderer } = require("electron");
if (process.isMainFrame) {
  contextBridge.exposeInMainWorld("claudeTrial", {
    read: () => ipcRenderer.invoke("claude-trial"),
    change: (input) => ipcRenderer.invoke("claude-trial", input),
  });
}
