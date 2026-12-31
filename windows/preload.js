// Hands the page the PDFs that Windows opened it with, the same way an installed web app gets them (launchQueue).
// The page gets nothing else: no access to the disk and no Electron.
const { contextBridge, ipcRenderer } = require("electron");
if (location.origin === "app://pdf-desk") contextBridge.executeInMainWorld({
  func: (take, onMore) => {
    const queue = { setConsumer(use) {
      const hand = () => take().then((files) => { if (files.length) use({ files: files.map((f) => ({ kind: "file", name: f.name, getFile: async () => {
        if (!f.bytes) throw new Error("The file could not be read.");
        return new File([f.bytes], f.name, { type: "application/pdf", lastModified: f.time });
      } })) }); });
      onMore(hand); hand();
    } };
    Object.defineProperty(window, "launchQueue", { value: queue, configurable: true });
  },
  args: [() => ipcRenderer.invoke("opened-with"), (hand) => { ipcRenderer.on("more-files", () => hand()); }],
});

// Tells the program which theme is picked, so its title bar matches.
if (location.origin === "app://pdf-desk") {
  const tell = () => { let t = null; try { t = JSON.parse(localStorage.getItem("pd-theme")); } catch {} ipcRenderer.send("theme", t); };
  new MutationObserver(tell).observe(document, { subtree: true, childList: false, attributes: true, attributeFilter: ["data-theme"] });
}
