// PDF Desk as a Windows program: its own window around the same page the website uses.
const { app, BrowserWindow, Menu, dialog, ipcMain, nativeTheme, protocol, screen, session, shell } = require("electron");
const fs = require("fs"), path = require("path");

const HOME = "app://pdf-desk/", SOURCE = "https://github.com/SagarKushwa/pdf-desk";
// A fixed address of its own, so signatures and unsaved work are found again after an update.
protocol.registerSchemesAsPrivileged([{ scheme: "app", privileges: { standard: true, secure: true } }]);
// Only the address of the updates is ever found. Everything else, such as Chromium's own errands, leads nowhere.
const UPDATE_HOSTS = require("./package.json").updateHosts;
app.commandLine.appendSwitch("host-rules", ["MAP * ~NOTFOUND", ...UPDATE_HOSTS.map((h) => "EXCLUDE " + h)].join(","));
app.commandLine.appendSwitch("no-proxy-server");
app.setAppUserModelId("io.github.sagarkushwa.pdfdesk");

const filesIn = (args) => args.filter((a) => !a.startsWith("-")).map((a) => path.resolve(a)).filter((f) => { try { return fs.statSync(f).isFile(); } catch { return false; } });
const mine = filesIn(process.argv.slice(app.isPackaged ? 1 : 2));
// One program: opening another PDF hands it to the window already open, which shows it in a new tab.
if (!app.requestSingleInstanceLock({ files: mine })) app.exit(0);
else {
  app.on("second-instance", (e, argv, cwd, data) => app.whenReady().then(() => handOver(data?.files || [])));
  app.on("window-all-closed", () => app.quit());
  app.whenReady().then(start);
}

function start() {
  Menu.setApplicationMenu(null);
  const page = fs.readFileSync(path.join(__dirname, "app", "index.html"));
  protocol.handle("app", (q) => (q.url.split(/[?#]/)[0] === HOME ? new Response(page, { headers: { "content-type": "text/html; charset=utf-8" } }) : new Response("", { status: 404 })));
  const s = session.defaultSession;
  // Nothing the page or a PDF asks for reaches a server. The update check below has a session of its own.
  s.webRequest.onBeforeRequest((d, done) => done({ cancel: !/^(app|blob|data|chrome|chrome-extension|devtools):/.test(d.url) }));
  s.setSpellCheckerEnabled(false); // it would fetch word lists from a server
  if (process.platform !== "darwin") s.setSpellCheckerLanguages([]);
  const may = (what) => what === "fileSystem" || what === "clipboard-sanitized-write";
  s.setPermissionRequestHandler((w, what, done) => done(may(what)));
  s.setPermissionCheckHandler((w, what) => may(what));
  // Browsers refuse some folders, such as AppData. Here the person chose the file in Windows' own window, so it counts.
  s.on("file-system-access-restricted", (e, d, done) => done(d.isDirectory ? "deny" : "allow"));
  try { setLook(JSON.parse(fs.readFileSync(placeFile(), "utf8")).theme); } catch {}
  nativeTheme.on("updated", () => { for (const w of windows) w.setBackgroundColor(desk()); });
  openWindow(mine);
  if (app.isPackaged) setTimeout(() => update().catch((e) => console.warn("No update:", e.message)), 5000);
}

/* ---------- updates ---------- */
// Looks for a new version once per start and asks. Only after a yes is it fetched, and it goes in when PDF Desk is closed,
// so work is never interrupted. It sends nothing about the person or their PDFs.
const answerFile = () => path.join(app.getPath("userData"), "update.json"); // { version, yes, t }
function lastAnswer(version) { try { const a = JSON.parse(fs.readFileSync(answerFile(), "utf8")); return a.version === version ? a : null; } catch { return null; } }
const anyWindow = () => lastUsed || [...windows][0];
async function update() {
  const { autoUpdater } = require("electron-updater");
  autoUpdater.logger = null;
  autoUpdater.autoDownload = autoUpdater.allowDowngrade = autoUpdater.allowPrerelease = false;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on("error", (e) => console.warn("No update:", e?.message));
  let found; try { found = await autoUpdater.checkForUpdates(); } catch { return; } // no internet: it looks again at the next start
  if (!found?.isUpdateAvailable || !anyWindow()) return;
  const { version } = found.updateInfo, before = lastAnswer(version);
  if (!before?.yes) { // a yes still counts if PDF Desk was ended before the update went in
    if (before && Math.abs(Date.now() - before.t) < 864e5) return; // after "Not now" it waits a day
    const { response } = await dialog.showMessageBox(anyWindow(), { type: "question", title: "Update PDF Desk", message: `PDF Desk ${version} is available. Do you want to update?`, detail: `You have version ${app.getVersion()}. The update downloads while you work and is installed when you close PDF Desk.`, buttons: ["Update", "Not now"], defaultId: 0, cancelId: 1, noLink: true });
    try { fs.writeFileSync(answerFile(), JSON.stringify({ version, yes: response === 0, t: Date.now() })); } catch {}
    if (response !== 0) return;
  }
  const bar = (v) => { for (const w of BrowserWindow.getAllWindows()) w.setProgressBar(v); };
  autoUpdater.on("download-progress", (p) => bar(p.percent / 100));
  try { await autoUpdater.downloadUpdate(); bar(-1); }
  catch { bar(-1); if (!before?.yes && anyWindow()) dialog.showMessageBox(anyWindow(), { type: "warning", title: "Update PDF Desk", message: "The update could not be downloaded.", detail: "You can keep working. PDF Desk tries again the next time you start it.", buttons: ["OK"], noLink: true }); }
}

/* ---------- windows ---------- */
const waiting = new Map(); // window id -> the PDFs it was opened with
const placeFile = () => path.join(app.getPath("userData"), "window.json");
// The theme picked in the page also goes for the title bar and for what shows before the page is drawn.
const desk = () => (nativeTheme.shouldUseDarkColors ? "#0f1617" : "#dde4e4");
const setLook = (t) => { nativeTheme.themeSource = t === "light" || t === "dark" ? t : "system"; };
ipcMain.on("theme", (e, t) => { if (e.senderFrame?.origin === "app://pdf-desk" && !e.senderFrame.parent) setLook(t); });
function lastPlace() {
  try {
    const p = JSON.parse(fs.readFileSync(placeFile(), "utf8")), a = screen.getDisplayMatching(p).workArea;
    const width = Math.min(Math.max(p.width, 480), a.width), height = Math.min(Math.max(p.height, 400), a.height);
    // Each further window sits a little lower, so it does not hide the one before.
    const step = 28 * (BrowserWindow.getAllWindows().length % 6), fit = (v, lo, room) => Math.round(Math.min(Math.max(v, lo), lo + room));
    return { x: fit(p.x + step, a.x, a.width - width), y: fit(p.y + step, a.y, a.height - height), width: Math.round(width), height: Math.round(height), max: !!p.max };
  } catch { return { width: 1360, height: 860, max: true }; }
}
let lastUsed = null;
function handOver(files) {
  const w = lastUsed && !lastUsed.isDestroyed() ? lastUsed : [...windows][0];
  if (!w) return openWindow(files);
  if (w.isMinimized()) w.restore();
  w.show(); w.focus();
  if (!files.length) return;
  const id = w.webContents.id;
  waiting.set(id, [...(waiting.get(id) || []), ...files]);
  w.webContents.send("more-files"); // a page still starting misses this, and collects them itself when it is ready
}
const windows = new Set(); // the editor's own windows, not the print window
function openWindow(files) {
  const { max, ...place } = lastPlace();
  const w = new BrowserWindow({ ...place, minWidth: 480, minHeight: 400, show: false, title: "PDF Desk", backgroundColor: desk(),
    webPreferences: { preload: path.join(__dirname, "preload.js"), sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false, devTools: !app.isPackaged } });
  const id = w.webContents.id;
  waiting.set(id, files); windows.add(w); lastUsed = w;
  w.on("focus", () => { lastUsed = w; });
  if (max) w.maximize();
  w.once("ready-to-show", () => { w.show(); w.focus(); });
  w.on("close", () => { try { fs.writeFileSync(placeFile(), JSON.stringify({ ...w.getNormalBounds(), max: w.isMaximized(), theme: nativeTheme.themeSource })); } catch {} });
  w.on("closed", () => { waiting.delete(id); windows.delete(w); if (lastUsed === w) lastUsed = null; });
  w.webContents.on("will-prevent-unload", (e) => {
    const go = dialog.showMessageBoxSync(w, { type: "warning", title: "PDF Desk", message: "Close without saving?", detail: "You have changes that haven't been saved.", buttons: ["Keep working", "Close without saving"], defaultId: 0, cancelId: 0, noLink: true });
    if (go === 1) e.preventDefault();
  });
  w.webContents.on("render-process-gone", (e, d) => {
    if (d.reason === "clean-exit" || w.isDestroyed()) return;
    const again = dialog.showMessageBoxSync(w, { type: "error", title: "PDF Desk", message: "PDF Desk stopped working", detail: "Your files on the disk are safe. Start again, and it offers to bring back work that wasn't saved.", buttons: ["Start again", "Close"], defaultId: 0, cancelId: 1, noLink: true });
    if (again === 0) w.webContents.reload(); else w.destroy();
  });
  w.loadURL(HOME);
  return w;
}
ipcMain.handle("opened-with", async (e) => {
  if (e.senderFrame?.origin !== "app://pdf-desk" || e.senderFrame.parent) return [];
  const files = waiting.get(e.sender.id) || [];
  waiting.delete(e.sender.id); // given once, so starting again after a crash does not open them on top
  return Promise.all(files.map(async (f) => {
    try { const [bytes, st] = await Promise.all([fs.promises.readFile(f), fs.promises.stat(f)]); app.addRecentDocument(f); return { name: path.basename(f), bytes, time: st.mtimeMs }; }
    catch (x) { console.warn(x); return { name: path.basename(f) }; }
  }));
});

app.on("web-contents-created", (e, c) => {
  // Only the print window goes anywhere, and only to the finished PDF.
  c.on("will-navigate", (ev) => { if (c.getURL() || !ev.url.startsWith("blob:" + HOME)) ev.preventDefault(); });
  c.on("did-create-window", (w) => { w.setMenu(null); w.on("page-title-updated", (ev) => ev.preventDefault()); });
  c.on("will-attach-webview", (ev) => ev.preventDefault());
  c.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("blob:app://pdf-desk/")) return { action: "allow", overrideBrowserWindowOptions: { width: 1000, height: 860, title: "Print", autoHideMenuBar: true, webPreferences: { preload: undefined, plugins: true, sandbox: true, contextIsolation: true, nodeIntegration: false } } };
    if (url === SOURCE) shell.openExternal(url);
    return { action: "deny" };
  });
  c.on("before-input-event", (ev, k) => {
    if (k.type !== "keyDown") return;
    const w = BrowserWindow.fromWebContents(c), key = k.key.toLowerCase(), ctrl = k.control && !k.alt && !k.shift;
    if (!w) return;
    if (key === "f11") { ev.preventDefault(); w.setFullScreen(!w.isFullScreen()); }
    else if (ctrl && key === "w") {
      ev.preventDefault();
      // Closes the tab in front, as a browser does, and the window when there is no tab.
      if (!windows.has(w)) return w.close();
      c.executeJavaScript(`(() => { if (document.querySelector("dialog[open]")) return true; const x = document.querySelector("#tabs:not([hidden]) .dtab.on .x"); x?.click(); return !!x; })()`).then((tab) => tab || w.close(), () => {});
    }
    else if (ctrl && key === "n") { ev.preventDefault(); openWindow([]); }
  });
  // The right-click menu a browser would give.
  c.on("context-menu", (ev, p) => {
    const items = p.isEditable ? [{ role: "undo" }, { role: "redo" }, { type: "separator" }, { role: "cut", enabled: p.editFlags.canCut }, { role: "copy", enabled: p.editFlags.canCopy }, { role: "paste", enabled: p.editFlags.canPaste }, { role: "selectAll" }]
      : p.selectionText.trim() ? [{ role: "copy" }] : [];
    if (items.length) Menu.buildFromTemplate(items).popup({ window: BrowserWindow.fromWebContents(c) || undefined });
  });
});
