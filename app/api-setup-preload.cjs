const { contextBridge, ipcRenderer } = require("electron");
if (process.isMainFrame)
  contextBridge.exposeInMainWorld("privateApiSetup", {
    read: () => ipcRenderer.invoke("provider-setup", null),
    claude: (input) => ipcRenderer.invoke("provider-preview", input),
    preview: (input) => ipcRenderer.invoke("provider-preview", input),
    save: (change) => ipcRenderer.invoke("provider-setup", change),
  });
