// The real program is ended with unsaved work, then the same PDF is opened again from Windows.
import { _electron } from "playwright-core"; import fs from "fs"; import path from "path";
const O = "/tmp/lb", F = O + "/con tract é.pdf"; fs.mkdirSync(O, { recursive: true }); fs.copyFileSync("check/pdf/contract.pdf", F); fs.rmSync(O + "/cfg", { recursive: true, force: true });
const env = { ...process.env, XDG_CONFIG_HOME: O + "/cfg" }, exe = path.resolve("node_modules/electron/dist/electron"), errs = [];
const nap = (t) => new Promise((r) => setTimeout(r, t)), say = (n, v) => console.log(n.padEnd(40), v);
setTimeout(() => { console.log("TIMED OUT"); process.exit(1); }, 75000).unref();
let a, p;
const open = async () => { a = await _electron.launch({ executablePath: exe, args: ["--no-sandbox", ".", F], env }); p = await a.firstWindow(); p.on("pageerror", (e) => errs.push(e.message)); await nap(3500); };
const end = async () => { const c = a.process(), gone = new Promise((r) => c.once("exit", r)); c.kill("SIGKILL"); await gone; await nap(700); };
const asked = () => p.isVisible("#dlg[open] >> text=Continue where you left off?"), items = () => p.locator(".item").count();
await open(); say("first time, asked", await asked()); say("version", await p.locator("#ver").textContent());
await p.click("#t-text"); const m = await p.locator("main").first().boundingBox(); await p.mouse.click(m.x + m.width / 2, m.y + 300); await p.keyboard.type("Hello unsaved"); await p.keyboard.press("Control+Enter"); await nap(2500); say("with changes", (await p.title()) + " items " + await items()); await end();
await open(); say("after ending the program, asked", await asked()); await p.screenshot({ path: O + "/ask.png" }); await p.click("text=Open without them"); await nap(1500); say("without", (await p.title()) + " items " + await items()); await end();
await open(); say("asked again", await asked()); await p.click("#dlg .primary"); await nap(2500); say("continued", (await p.title()) + " items " + await items()); await p.screenshot({ path: O + "/cont.png" }); await end();
await open(); say("asked after continuing and ending", await asked()); await p.click("text=Discard changes"); await nap(1500); say("discarded", (await p.title()) + " items " + await items()); await end();
await open(); say("after discarding, asked", await asked()); await a.close(); say("errors", JSON.stringify(errs)); process.exit(0);
