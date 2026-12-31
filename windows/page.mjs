// Builds the PDF Desk page from the editor's own source, with the few sentences that speak of a browser reworded.
// node page.mjs [folder of the editor's source, else the one above]. That folder is only read: the work happens in a temporary copy.
import fs from "fs"; import os from "os"; import path from "path"; import { execFileSync } from "child_process";
const from = path.resolve(process.argv[2] || ".."), tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pd-page-"));
for (const f of ["src", "icons", "build.mjs", "openstack.mjs", "package.json", "package-lock.json"]) fs.cpSync(path.join(from, f), path.join(tmp, f), { recursive: true });
if (fs.existsSync(path.join(from, "node_modules"))) fs.symlinkSync(path.join(from, "node_modules"), path.join(tmp, "node_modules"), "junction");
else execFileSync("npm", ["ci"], { cwd: tmp, stdio: "inherit", shell: process.platform === "win32" });
const js = path.join(tmp, "src/main.js"); let s = fs.readFileSync(js, "utf8");
for (const [a, b] of [
  ["The finished file opened in a new tab. Press Ctrl+P there to print.", "The finished file opened in its own window. Click the printer there to print."],
  ["Your browser blocked the print tab. Allow pop-ups for PDF Desk and try again.", "The print window could not open. Save a copy and print that instead."],
  ["The signature works now, but this browser won't keep it for next time.", "The signature works now, but it could not be kept for next time."],
  ["That file isn't a picture this browser can read.", "That file isn't a picture PDF Desk can read."],
]) { if (s.split(a).length !== 2) throw new Error("The editor's text changed, so page.mjs needs an update: " + a); s = s.replace(a, () => b); }
fs.writeFileSync(js, s);
execFileSync(process.execPath, ["build.mjs"], { cwd: tmp, stdio: "inherit" });
fs.mkdirSync("app", { recursive: true }); fs.copyFileSync(path.join(tmp, "index.html"), "app/index.html");
// The first two numbers are the editor's. The third may differ, for a change to the Windows program alone.
const v = JSON.parse(fs.readFileSync(path.join(tmp, "package.json"), "utf8")).version, own = JSON.parse(fs.readFileSync("package.json", "utf8")).version;
const two = (s) => s.split(".").slice(0, 2).join(".");
if (two(v) !== two(own)) throw new Error(`The editor is version ${v} but package.json here says ${own}.`);
fs.rmSync(tmp, { recursive: true, force: true });
// The licences that go beside the program: the editor's, then those of the parts only the Windows program uses.
fs.mkdirSync("notices", { recursive: true });
const root = (f) => (fs.existsSync(path.join(from, f)) ? path.join(from, f) : f);
fs.copyFileSync(root("LICENSE"), "notices/LICENSE");
const lock = JSON.parse(fs.readFileSync("package-lock.json", "utf8")).packages;
const parts = Object.entries(lock).filter(([k, p]) => k && !p.dev && !p.devOptional).map(([k, p]) => {
  const f = fs.readdirSync(k).find((n) => /^licen[sc]e/i.test(n));
  return `## ${k.split("node_modules/").pop()} ${p.version} (${p.license})\n\n` + (f ? "```\n" + fs.readFileSync(path.join(k, f), "utf8").trim() + "\n```\n" : "See its page on npmjs.com.\n");
});
fs.writeFileSync("notices/THIRD-PARTY.md", fs.readFileSync(root("THIRD-PARTY.md"), "utf8").trim() + "\n\n# Used only by the Windows program\n\nElectron and Chromium: see LICENSE.electron.txt and LICENSES.chromium.html.\n\n" + parts.join("\n"));
