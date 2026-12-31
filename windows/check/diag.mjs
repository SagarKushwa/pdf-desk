// The real thing on real Windows: installs one version, uses it the way a person does, lets it update itself to the
// next one from a server on this computer, then uninstalls. node check/windows.mjs <old setup> <folder of the new setup>
import { chromium } from "playwright-core"; import { execFileSync, spawn } from "child_process"; import fs from "fs"; import http from "http"; import os from "os"; import path from "path";
const newDir="x", PORT = 8765, CDP = 9333, SHOTS = path.resolve("shots"); fs.mkdirSync(SHOTS, { recursive: true });
const HOME = path.join(process.env.LOCALAPPDATA, "Programs", "pdf-desk"), EXE = path.resolve("dist-diag/win-unpacked/PDF Desk.exe"), DOCS = fs.mkdtempSync(path.join(os.tmpdir(), "pd-"));
const nap = (t) => new Promise((r) => setTimeout(r, t)); let bad = 0;
const check = (n, ok, more = "") => { if (!ok) bad++; console.log((ok ? "ok    " : "FAIL  ") + n + (more === "" ? "" : "   " + more)); };
const ps = (c) => { try { return execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", c], { encoding: "utf8", timeout: 60000 }).trim(); } catch (e) { return "ERR " + (e.stderr || e.message).slice(0, 300); } };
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
  spawn(EXE, [`--remote-debugging-port=${CDP}`, "--enable-logging", ...files], { stdio: ["ignore", "inherit", "inherit"] });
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

const list = () => ps(`Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes; $A=[Windows.Automation.AutomationElement]; $T=[Windows.Automation.TreeScope]; foreach($x in Get-Process 'PDF Desk'){ foreach($k in $A::RootElement.FindAll($T::Children,(New-Object Windows.Automation.PropertyCondition $A::ProcessIdProperty,$x.Id))){ 'top ' + $k.Current.Name; foreach($c in $k.FindAll($T::Children,[Windows.Automation.Condition]::TrueCondition)){ '  child ' + $c.Current.Name + ' | ' + $c.Current.ClassName + ' | ' + $c.Current.AutomationId } } }`);
const edits = () => inside("Save As", `$w.FindAll($T::Descendants,(By $A::ControlTypeProperty ([Windows.Automation.ControlType]::Edit))) | ForEach-Object { $_.Current.Name + ' | ' + $_.Current.ClassName + ' | ' + $_.Current.AutomationId + ' | ' + $_.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current.Value }`);
let p = await start(F); await until(async () => /con tract/.test(await p.title()));
await p.evaluate(() => { const o = window.showSaveFilePicker; window.showSaveFilePicker = async (x) => { console.log("PICK start", JSON.stringify(x)); try { const h = await o.call(window, x); console.log("PICK got", h.name); return h; } catch (e) { console.log("PICK error", e.name, e.message); throw e; } }; });
p.on("console", (m) => console.log("page:", m.text()));
const docs = ps("[Environment]::GetFolderPath('MyDocuments')"); console.log("docs", docs);
for (const S of [path.join(docs, "saved.pdf"), path.join(DOCS, "saved.pdf")]) {
  console.log("==== ", S); await p.click("#saveBtn"); await p.click("dialog .primary"); await nap(3500); console.log(list()); console.log(edits());
  console.log("set", inside("Save As", `$e=$w.FindAll($T::Descendants,(By $A::AutomationIdProperty '1001')) | Where-Object { $_.Current.ClassName -eq 'Edit' } | Select-Object -First 1; $e.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).SetValue('${S}'); 'done'`)); console.log(edits());
  console.log("press", inside("Save As", `$b=$w.FindFirst($T::Children,(By $A::AutomationIdProperty '1')); $b.Current.Name; ${PRESS}; 'done'`)); await nap(3000);
  console.log(list()); console.log("exists", fs.existsSync(S), fs.existsSync(S) && fs.statSync(S).size, await p.title()); shot("d" + S.length); show("d" + S.length);
  if (/Save As/.test(list())) { console.log("still open"); inside("Save As", `$b=$w.FindFirst($T::Children,(By $A::AutomationIdProperty '2')); ${PRESS}`); await nap(1500); }
}
ps(`Stop-Process -Name 'PDF Desk' -Force`); process.exit(0);
