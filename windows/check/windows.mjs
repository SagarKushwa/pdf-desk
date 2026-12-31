// The real thing on real Windows: installs one version, uses it the way a person does, lets it update itself to the
// next one from a server on this computer, then uninstalls. node check/windows.mjs <old setup> <folder of the new setup> <old setup that asks GitHub>
import { chromium } from "playwright-core"; import { execFileSync, spawn } from "child_process"; import fs from "fs"; import http from "http"; import os from "os"; import path from "path";
const [oldSetup, newDir, realSetup] = process.argv.slice(2), PORT = 8765, CDP = 9333, SHOTS = path.resolve("shots"); fs.mkdirSync(SHOTS, { recursive: true });
const HOME = path.join(process.env.LOCALAPPDATA, "Programs", "pdf-desk"), EXE = path.join(HOME, "PDF Desk.exe"), DOCS = fs.mkdtempSync(path.join(os.tmpdir(), "pd-"));
const nap = (t) => new Promise((r) => setTimeout(r, t)); let bad = 0;
const check = (n, ok, more = "") => { if (!ok) bad++; console.log((ok ? "ok    " : "FAIL  ") + n + (more === "" ? "" : "   " + more)); };
const ps = (c) => { try { return execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", c], { encoding: "utf8", timeout: 60000 }).trim(); } catch (e) { return "ERR " + (e.stderr || e.message).slice(0, 300); } };
const until = async (f, ms = 60000) => { for (const end = Date.now() + ms; Date.now() < end; await nap(500)) { try { const v = await f(); if (v) return v; } catch {} } return null; };
const shot = (n) => { const r = ps(`Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b=[Windows.Forms.SystemInformation]::VirtualScreen; $i=New-Object Drawing.Bitmap $b.Width,$b.Height; [Drawing.Graphics]::FromImage($i).CopyFromScreen($b.Location,[Drawing.Point]::Empty,$b.Size); $i.Save('${path.join(SHOTS, n)}.png')`); if (r) console.log("no picture " + n, r); };
// Brings the window with this title to the front and types into it, in one go so nothing comes between.
const type = (title, ...k) => { const r = ps(`Add-Type -AssemblyName System.Windows.Forms; $w=New-Object -ComObject WScript.Shell; if (-not $w.AppActivate('${title}')) { throw 'no window' }; Start-Sleep -Milliseconds 500; ${k.map((x) => `[Windows.Forms.SendKeys]::SendWait('${x}'); Start-Sleep -Milliseconds 500`).join("; ")}`); if (r) console.log("typing into", title, r); return !r; };
// Finds things in a window the way a screen reader does, which works where typed keys don't arrive.
const inside = (title, c) => ps(`Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes; $A=[Windows.Automation.AutomationElement]; $T=[Windows.Automation.TreeScope]; function By($p,$v){ New-Object Windows.Automation.PropertyCondition $p,$v }; $w=$null; foreach($x in Get-Process 'PDF Desk'){ foreach($k in $A::RootElement.FindAll($T::Children,(By $A::ProcessIdProperty $x.Id))){ if($k.Current.Name -eq '${title}'){$w=$k}; $s=$k.FindFirst($T::Children,(By $A::NameProperty '${title}')); if($s){$w=$s} } }; if(-not $w){ throw 'no window' }; ${c}`);
const PRESS = "$b.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()";
const running = () => +ps(`@(Get-Process 'PDF Desk' -ErrorAction SilentlyContinue).Count`), version = () => ps(`(Get-Item '${EXE}').VersionInfo.ProductVersion`);
const reg = (k) => ps(`(Get-ItemProperty -LiteralPath 'Registry::HKEY_CURRENT_USER\\Software\\${k}' -ErrorAction SilentlyContinue | Out-String -Width 400)`);
// Asks every window to close, as the X does.
const closeAll = () => ps(`Get-Process 'PDF Desk' -ErrorAction SilentlyContinue | Where-Object MainWindowHandle -ne 0 | ForEach-Object { [void]$_.CloseMainWindow() }`);
let b; const errs = [];
async function start(...files) {
  spawn(EXE, [`--remote-debugging-port=${CDP}`, ...files], { detached: true, stdio: "ignore" }).unref();
  b = await until(() => chromium.connectOverCDP(`http://127.0.0.1:${CDP}`, { timeout: 5000 }), 40000); if (!b) { shot("no-start"); throw new Error("The program did not start."); }
  const p = await until(() => b.contexts()[0].pages().find((p) => p.url() === "app://pdf-desk/"), 20000); p.on("pageerror", (e) => errs.push(e.message)); return p;
}
const F = path.join(DOCS, "con tract é.pdf"); fs.copyFileSync("check/pdf/contract.pdf", F); const G = path.join(DOCS, "fields.pdf"); fs.copyFileSync("check/pdf/fields.pdf", G);
// Small copies of some pictures go into the log, for whoever reads only that.
const show = (...n) => { for (const f of n) { const j = ps(`Add-Type -AssemblyName System.Drawing; $i=[Drawing.Image]::FromFile('${path.join(SHOTS, f)}.png'); $s=New-Object Drawing.Bitmap $i,800,([int](800*$i.Height/$i.Width)); $m=New-Object IO.MemoryStream; $s.Save($m,[Drawing.Imaging.ImageFormat]::Jpeg); [Convert]::ToBase64String($m.ToArray())`); console.log(`PICTURE ${f}`); for (const l of j.match(/.{1,4000}/g) || []) console.log("PIC " + l); } };
const asked = []; const srv = http.createServer((q, r) => {
  const f = path.join(newDir, decodeURIComponent(q.url.split("?")[0])); asked.push(q.url.split("?")[0] + (q.headers.range ? " (part)" : ""));
  if (!fs.existsSync(f)) { r.statusCode = 404; return r.end(); } const d = fs.readFileSync(f), m = /^bytes=(\d+)-(\d+)$/.exec(q.headers.range || "");
  if (m) { r.writeHead(206, { "content-range": `bytes ${m[1]}-${m[2]}/${d.length}`, "content-length": m[2] - m[1] + 1 }); r.end(d.subarray(+m[1], +m[2] + 1)); } else { r.writeHead(200, { "content-length": d.length }); r.end(d); } });
try {
  execFileSync(oldSetup, ["/S"], { timeout: 180000 }); const v1 = version(); check("installs", fs.existsSync(EXE), v1);
  check("Open with", /PDF Desk\.exe" "%1"/.test(reg("Classes\\PDFDesk.pdf\\shell\\open\\command")) && /PDFDesk\.pdf/.test(reg("Classes\\.pdf\\OpenWithProgids")));
  // Nobody serves the update yet, so this is also a start without internet.
  let p = await start(F); check("opens a PDF", await until(async () => /con tract é/.test(await p.title())), await p.title()); await nap(1500); shot("1-open");
  await p.click("#t-text"); const m = await p.locator("main").first().boundingBox(); await p.mouse.click(m.x + m.width / 2, m.y + 300); await p.keyboard.type("Added on Windows"); await p.keyboard.press("Control+Enter"); await nap(1500);
  await p.click("#saveBtn"); await p.click("dialog .primary"); await nap(4000); shot("2-save");
  const S = path.join(ps("[Environment]::GetFolderPath('MyDocuments')"), "con tract é-edited.pdf"); fs.rmSync(S, { force: true });
  const did = ps("& ./check/save.ps1"); check("save window", did === "done", did);
  check("saves through the Windows save window", await until(() => fs.existsSync(S) && fs.statSync(S).size > 10000, 15000)); await nap(2000); shot("3-saved"); check("nothing left unsaved", !(await p.title()).startsWith("•"), await p.title());
  await p.click("#printBtn"); const pr = await until(() => ps(`Get-Process 'PDF Desk' | Where-Object MainWindowTitle -eq 'Print' | Select-Object -Expand MainWindowTitle`) === "Print", 20000); await nap(2500); shot("4-print"); check("print window", !!pr);
  const prn = inside("Print", `$n=0; do { $b=$w.FindAll($T::Descendants,(By $A::NameProperty 'Print')) | Where-Object { $_.Current.ControlType -eq [Windows.Automation.ControlType]::Button } | Select-Object -First 1; Start-Sleep 1; $n++ } while(-not $b -and $n -lt 8); if(-not $b){ throw 'no button' }; ${PRESS}; 'done'`); console.log("print button:", prn); await nap(6000); shot("5-print-dialog"); type("Print", "{ESC}"); await nap(1500);
  spawn(EXE, [G], { detached: true, stdio: "ignore" }).unref(); check("second PDF opens in a tab of the running window", await until(async () => /fields/.test(await p.title()) && (await p.locator("#tabs .dtab").count()) === 2, 20000), await p.title()); shot("6-second");
  for (let i = 0; i < 6 && running(); i++) { closeAll(); await nap(1500); } check("closes", !running(), "processes " + running());
  // Ended with unsaved work, then the same PDF again.
  p = await start(F); await until(async () => /con tract/.test(await p.title())); await nap(1500); await p.click("#t-text"); await p.mouse.click(m.x + m.width / 2, m.y + 300); await p.keyboard.type("Never saved"); await p.keyboard.press("Control+Enter"); await nap(2500);
  closeAll(); await nap(2000); shot("7-close-question"); check("asks before closing unsaved work", running() > 0); ps(`Stop-Process -Name 'PDF Desk' -Force`); await nap(2000);
  await new Promise((k) => srv.listen(PORT, "127.0.0.1", k)); // from here on there is an update
  p = await start(F); check("offers the unsaved work", await until(() => p.isVisible("text=Continue where you left off?"), 15000)); shot("8-offer"); await p.click("#dlg .primary"); await nap(2500); check("brings it back", (await p.locator(".item").count()) === 1); 
  const dlg = () => ps("(New-Object -ComObject WScript.Shell).AppActivate('Update PDF Desk')") === "True", told = path.join(process.env.APPDATA, "PDF Desk", "update.json"), got = () => asked.some((u) => u.endsWith(".exe") || u.includes(".exe "));
  check("asks about the new version", await until(dlg, 30000)); shot("8b-ask"); await nap(6000); check("fetches nothing before the answer", !got(), JSON.stringify(asked)); type("Update PDF Desk", "{ESC}");
  check("Not now is kept", await until(() => JSON.parse(fs.readFileSync(told)).yes === false, 8000)); await nap(3000); check("fetches nothing after Not now", !got());
  for (let i = 0; i < 3 && running(); i++) { ps(`Stop-Process -Name 'PDF Desk' -Force`); await nap(1500); }
  p = await start(); check("does not ask again the same day", !(await until(dlg, 14000))); for (let i = 0; i < 6 && running(); i++) { closeAll(); await nap(1500); } check("Not now installs nothing", version() === v1, version());
  fs.rmSync(told); p = await start(F); await until(() => p.isVisible("text=Continue where you left off?"), 15000); await p.click("#dlg .primary"); // as on a later day
  check("asks again later", await until(dlg, 30000)); type("Update PDF Desk", "{ENTER}"); await nap(1000); shot("8c-yes");
  const pend = path.join(process.env.LOCALAPPDATA, "pdf-desk-updater", "pending", "update-info.json"); check("fetches the update after a yes", await until(() => fs.existsSync(pend), 120000), JSON.stringify([...new Set(asked)])); check("still the old version while in use", version() === v1, version());
  ps(`Stop-Process -Name 'PDF Desk' -Force`); await nap(2000); check("a crash installs nothing", version() === v1); // the update must wait for a normal close
  p = await start(); await nap(14000); check("a yes is not asked twice", !dlg()); for (let i = 0; i < 6 && running(); i++) { closeAll(); await nap(1500); }
  const v2 = await until(() => { const v = version(); return v !== v1 && /^\d/.test(v) && v; }, 90000); check("installs it after closing", !!v2, `${v1} -> ${version()}`); await until(() => !+ps(`@(Get-Process | Where-Object Path -like '*pdf-desk-updater*').Count`), 60000); await nap(3000);
  check("one entry in the list of programs", +ps(`@(Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*' | Where-Object DisplayName -like 'PDF Desk*').Count`) === 1); check("Open with is still there", /PDF Desk\.exe" "%1"/.test(reg("Classes\\PDFDesk.pdf\\shell\\open\\command")));
  p = await start(F); check("the new version starts and still has the unsaved work", await until(() => p.isVisible("text=Continue where you left off?"), 20000)); shot("9b-dark", "10-github"); await p.click("text=Discard changes"); await nap(1500); await p.click("#themeBtn"); await nap(300); await p.getByText("Dark", { exact: true }).first().click(); await nap(1000); shot("9b-dark");
  for (let i = 0; i < 6 && running(); i++) { closeAll(); await nap(1500); }
  execFileSync(path.join(HOME, "Uninstall PDF Desk.exe"), ["/S"], { timeout: 60000 }); check("uninstalls", await until(() => !fs.existsSync(EXE), 40000)); await nap(2000); check("Open with is gone", !/PDFDesk\.pdf/.test(reg("Classes\\.pdf\\OpenWithProgids")));
  // An old version that looks at the real releases on GitHub has to find the newest one there and fetch it.
  fs.rmSync(path.join(process.env.APPDATA, "PDF Desk"), { recursive: true, force: true }); fs.rmSync(path.join(process.env.LOCALAPPDATA, "pdf-desk-updater"), { recursive: true, force: true });
  execFileSync(realSetup, ["/S"], { timeout: 180000 }); await start(); check("finds the release on GitHub and asks", await until(dlg, 40000)); shot("10-github"); type("Update PDF Desk", "{ENTER}");
  check("fetches it from GitHub", await until(() => fs.existsSync(pend), 180000), await until(() => fs.readFileSync(pend, "utf8").replace(/\s+/g, " "), 1000) || "");
} catch (e) { bad++; console.log("FAIL  stopped:", e.message.split("\n").slice(0, 3).join(" ")); shot("stopped"); }
check("no errors on the page", !errs.length, JSON.stringify(errs)); ps(`Stop-Process -Name 'PDF Desk' -Force -ErrorAction SilentlyContinue`); srv.close(); show("3-saved", "6-second", "7-close-question", "8b-ask", "9b-dark", "10-github"); console.log(bad ? `${bad} FAILED` : "ALL OK"); process.exit(bad ? 1 : 0);
