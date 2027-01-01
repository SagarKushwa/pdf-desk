import { zipSync } from "fflate";
import { shapeOps, lengthText } from "./shapes.js";
import * as C from "./compare.js";
import { cat, inv, span as reachOf, pack, each } from "./sums.js";

const VERSION = "1.20";

/* ================= engine link ================= */
const $ = (s, r = document) => r.querySelector(s);
const el = (tag, props = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") n.className = v;
    else if (k === "style") Object.assign(n.style, v);
    else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else if (k in n && k !== "list") n[k] = v;
    else n.setAttribute(k, v);
  }
  n.append(...kids.flat().filter((x) => x != null && x !== false));
  return n;
};
const icon = (n) => { const t = document.createElement("template"); t.innerHTML = `<svg aria-hidden="true"><use href="#i-${n}"/></svg>`; return t.content.firstChild; };

let worker, seq = 0;
let noEngine = false;
const waiting = new Map();
const queue = [];
let running = 0;
async function unpack(id) {
  const b = Uint8Array.from(atob($("#" + id).textContent.trim()), (c) => c.charCodeAt(0));
  $("#" + id).remove();
  return new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
}
let parts; // the engine's own files, kept so it can be started again
async function startWorker() {
  // Pages opened straight from disk may only start classic workers, so a small one loads the engine module.
  const boot = `const go=WebAssembly.instantiate;WebAssembly.instantiate=async(...a)=>{const r=await go.apply(WebAssembly,a);globalThis.$sp=(r.instance||r).exports.sp;return r};
    self.onmessage=async({data})=>{globalThis.$libmupdf_wasm_Module={wasmBinary:data.wasm,locateFile:(f)=>f};
    try{await import(URL.createObjectURL(new Blob([data.js],{type:"text/javascript"})))}catch(e){self.postMessage({fatal:String(e&&e.message||e)})}}`;
  const url = URL.createObjectURL(new Blob([boot], { type: "text/javascript" })), w = new Worker(url);
  await new Promise((ok, no) => {
    w.onerror = (e) => no(new Error(e.message || "The PDF engine could not start."));
    w.onmessage = ({ data }) => (data.ready ? ok() : data.fatal ? no(new Error(data.fatal)) : 0);
    w.postMessage({ js: parts[0], wasm: parts[1] });
  });
  URL.revokeObjectURL(url);
  w.onmessage = ({ data }) => { if (w === worker) hear(data); };
  w.onerror = (e) => { e.preventDefault(); if (w === worker) restart("died"); };
  worker = w;
}
function hear(data) {
  const q = waiting.get(data.id);
  if (!q) return;
  if (data.note) return q.note && q.note(data.note);
  // Out of memory, or the engine broke inside: a fresh one gets a second try before the person hears about it.
  if (data.broken) return restart(q.tried ? "died" : "again");
  waiting.delete(data.id); running--; clearTimeout(q.timer);
  if (data.error) q.no(Object.assign(new Error(data.error), { password: data.password })); else q.ok(data.ok);
  pump();
}
const engineReady = (async () => { parts = await Promise.all([unpack("wjs"), unpack("wasm")]); await startWorker(); })();
// Some PDFs hold pages that would take hours to draw, by mistake or on purpose. The engine is then stopped and started
// again with the same files, and that page is left alone, so the rest of the work goes on.
const heavy = new Map(); // "source/page" -> times it was given up
const LIMIT = { render: 40e3, text: 40e3, checkEdit: 60e3, objects: 40e3, pick: 40e3, pickIn: 40e3, boxOf: 40e3, lift: 40e3, checkTwin: 40e3, checkText: 20e3, fields: 60e3, open: 180e3 };
const pageOf = (q) => (/^(render|text|checkEdit|objects|pick|pickIn|boxOf|lift|checkTwin)$/.test(q.op) ? q.args.src + "/" + q.args.index : null);
const STOPPED = { slow: "This page is too complex to work with here. It stays in your file unchanged.", died: "Something in this file broke the PDF engine, so it was started again. Your work is still here.", user: "You stopped it. Nothing was saved and your work is still here." };
let restarting = null;
function restart(why) {
  if (restarting) return restarting;
  worker.terminate(); worker = null;
  const [q] = [...waiting.values()];
  waiting.clear();
  if (q) {
    clearTimeout(q.timer);
    // A slow page that kept the person waiting gets its turn later.
    if (why === "yield") queue.push({ ...q, pri: 9, late: true });
    else if (why === "again") { q.tried = true; queue.push({ ...q, pri: Math.min(q.pri, 0) }); }
    else {
      const k = pageOf(q);
      if (k && !(q.args.edits && Object.keys(q.args.edits).length)) { heavy.set(k, (heavy.get(k) || 0) + 1); setTimeout(() => sheets.forEach((s) => (s.key = null)) ?? paint()); }
      q.no(Object.assign(new Error(q.op === "open" && why === "slow" ? "This file is too complex to open here." : STOPPED[why]), { gaveUp: true }));
    }
  }
  running = 1; // nothing else starts until the files are open again
  return (restarting = (async () => {
    try {
      await startWorker();
      for (const [id, s] of sources) {
        const bytes = await s.blob.arrayBuffer();
        await new Promise((ok) => {
          const n = seq++, end = () => { clearTimeout(t); waiting.delete(n); ok(); }, t = setTimeout(end, LIMIT.open);
          waiting.set(n, { op: "open", args: {}, tried: true, ok: end, no: end });
          running++; worker.postMessage({ id: n, op: "open", args: { name: s.name, bytes, password: s.password, id } });
        });
      }
    } catch (e) { console.error(e); toast("The PDF engine could not start again. Reload this page. You can then continue where you left off.", "bad", Infinity); return; }
    finally { restarting = null; }
    waiting.clear(); running = 0; pump();
  })());
}
// A long job the person is waiting for can be stopped.
let stopTimer;
const wanted = (q) => /^(build|open|check)/.test(q.op);
$("#stop").onclick = () => {
  const now = [...waiting.values()][0];
  for (let i = queue.length - 1; i >= 0; i--) if (wanted(queue[i])) queue.splice(i, 1)[0].no(new Error(STOPPED.user));
  if (now && wanted(now)) restart("user");
};
// Saving and opening don't wait long behind a page that is slow to draw.
function hurry() {
  const now = [...waiting.values()][0];
  if (!restarting && now && !wanted(now) && now.since && queue.some(wanted)) setTimeout(() => {
    if (!restarting && waiting.get(now.n) === now && queue.some(wanted)) restart(now.late ? "slow" : "yield");
  }, Math.max(0, now.since + 10e3 - Date.now()));
}
engineReady.catch((e) => {
  console.error(e);
  const framed = window.top !== window || !/^(file|https?):$/.test(location.protocol);
  $("#start .drop").replaceChildren(el("h1", {}, framed ? "Open this in your browser" : "PDF Desk could not start"),
    el("p", {}, framed ? "This is only a preview, and previews can't run the PDF engine. Find PDF Desk.html in its folder and double-click it. It opens in Chrome or Edge and works there."
      : "Update Chrome or Edge to the latest version, then open PDF Desk.html again."),
    el("p", { class: "fine", style: { marginTop: "20px" } }, "Details: " + e.message));
  noEngine = true;
});
// One job at a time; what the person is looking at goes before thumbnails.
function call(op, args, { pri = 1, note, stale } = {}) {
  return new Promise((ok, no) => {
    if (heavy.has(pageOf({ op, args }))) return no(Object.assign(new Error(STOPPED.slow), { gaveUp: true }));
    queue.push({ op, args, pri, note, stale, ok, no, n: seq++ });
    engineReady.then(() => { pump(); if (wanted({ op })) hurry(); }, no);
  });
}
function pump() {
  while (worker && !restarting && running < 1 && queue.length) {
    let best = 0;
    queue.forEach((q, i) => { const b = queue[best]; if (q.pri < b.pri || (q.pri === b.pri && q.n < b.n)) best = i; });
    const q = queue.splice(best, 1)[0];
    if (q.stale && q.stale()) { q.ok(null); continue; }
    if (heavy.has(pageOf(q))) { q.no(Object.assign(new Error(STOPPED.slow), { gaveUp: true })); continue; }
    running++;
    q.since = Date.now();
    if (!wanted(q) && queue.some(wanted)) setTimeout(hurry);
    if (LIMIT[q.op]) q.timer = setTimeout(() => restart("slow"), LIMIT[q.op] * (q.slowly || 1));
    waiting.set(q.n, q);
    worker.postMessage({ id: q.n, op: q.op, args: q.args });
  }
}

/* ================= state ================= */
const sources = new Map(); // id -> {name,size,signed,...}
const images = new Map(); // key -> {url, bytes, ar}
let state = { pages: [], forms: {} }; // forms: source id -> field name -> value
let past = [], future = [], savedState = state;
let mode = "select"; // select | edit | text | place
let view = "start"; // start | viewer | organize
let zoom = 1, fit = true, fitSide = 0, current = 0; // fit: false, true (width, but not huge), "width", "height" or "page"
let selItem = null, picked = new Set(), anchorPick = 0;
let placing = null, seqId = 1, outName = "";

const ownWindow = matchMedia("(display-mode: standalone)"); // the installed app, where the browser itself puts the app name in the title
const dirty = () => state !== savedState && state.pages.length > 0;
const turned = (p) => (((p.rot % 360) + 360) % 360) % 180 !== 0;
const pw = (p) => (turned(p) ? p.h : p.w);
const ph = (p) => (turned(p) ? p.w : p.h);
const mb = (n) => (n >= 1048576 ? (n / 1048576).toFixed(n < 10485760 ? 2 : 1) + " MB" : Math.max(1, Math.round(n / 1024)) + " KB");
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

function commit(pages, forms = state.forms) {
  past.push(state); if (past.length > 200) past.shift();
  future = []; state = { pages, forms }; refresh();
  if (find.q) runFind(find.q);
}
const setPage = (id, fn) => commit(state.pages.map((p) => (p.id === id ? { ...p, ...fn(p) } : p)));
function undo() { if (!past.length) return; closePop(); future.push(state); state = past.pop(); refresh(); }
function redo() { if (!future.length) return; closePop(); past.push(state); state = future.pop(); refresh(); }

/* ================= theme ================= */
const THEMES = [["light", "Light"], ["dark", "Dark"], ["system", "System", "Same as your device"]];
let theme = "system";
// pdTheme, at the top of the page, puts a choice into effect. Without a choice it reads the one kept from last time.
function setTheme(c) {
  theme = pdTheme(c);
  const name = THEMES.find((t) => t[0] === theme)[1];
  $("#themeBtn").replaceChildren(icon("t-" + theme)); $("#themeBtn").title = `Theme: ${name}`; $("#themeBtn").setAttribute("aria-label", `Theme: ${name}`);
}
const themeMenu = () => openMenu($("#themeBtn"), THEMES.map(([k, name, more]) => ({ name, more, pic: "t-" + k, on: k === theme, go: () => { setTheme(k); store("pd-theme", k); } })));

/* ---------- small menus under a button ---------- */
let menuOf = null; // the button whose menu is open
function closeMenu() {
  if (!menuOf) return;
  const b = menuOf, had = $("#menu").contains(document.activeElement); menuOf = null;
  $("#menu").hidden = true; b.setAttribute("aria-expanded", false);
  if (had) b.focus();
}
// items: { name, more, pic, on, go }, or null for a line
function openMenu(b, items) {
  const m = $("#menu"), same = menuOf === b;
  closeMenu(); if (same) return;
  menuOf = b; m.setAttribute("aria-label", b.title || b.getAttribute("aria-label")); b.setAttribute("aria-expanded", true);
  m.replaceChildren(...items.map((it) => it ? el("button", { type: "button", role: "menuitemradio", "aria-checked": !!it.on, onclick: () => { closeMenu(); it.go(); } }, it.pic ? icon(it.pic) : "", el("span", {}, it.name, it.more ? el("small", {}, it.more) : "")) : el("hr")));
  m.hidden = false;
  const r = b.getBoundingClientRect();
  m.style.top = r.bottom + 6 + "px"; m.style.left = Math.max(8, Math.min(r.left, innerWidth - m.offsetWidth - 8)) + "px";
  (m.querySelector("[aria-checked=true]") || m.querySelector("button")).focus();
}
$("#themeBtn").onclick = themeMenu;
$("#menu").onkeydown = (e) => {
  const all = [...$("#menu").querySelectorAll("button")], at = all.indexOf(document.activeElement), to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: -1 }[e.key];
  if (to !== undefined) { e.preventDefault(); all.at(to % all.length).focus(); }
  if (e.key === "Escape" || e.key === "Tab") { e.preventDefault(); closeMenu(); }
  e.stopPropagation();
};
addEventListener("pointerdown", (e) => { if (menuOf && !$("#menu").contains(e.target) && !menuOf.contains(e.target)) closeMenu(); }, true);
addEventListener("resize", closeMenu);
matchMedia("(prefers-color-scheme:dark)").addEventListener("change", () => setTheme(theme));
addEventListener("storage", (e) => { if (e.key === "pd-theme") setTheme(); }); // chosen in another window
setTheme();

/* ================= messages ================= */
function toast(msg, kind = "", ms) {
  const t = el("div", { class: "toast " + kind }, el("span", {}, msg), el("button", { "aria-label": "Close message", onclick: () => t.remove() }, icon("x")));
  for (const o of [...$("#toasts").children]) if (o.firstChild.textContent === msg) o.remove();
  $("#toasts").append(t);
  while ($("#toasts").children.length > 3) $("#toasts").firstChild.remove();
  // Every message leaves by itself, after long enough to read it. It waits while the mouse or keyboard is on it, or while this window is out of sight.
  let left = ms || Math.min(15000, Math.max(kind ? 8000 : 5000, 3000 + msg.length * 65));
  if (left === Infinity) return t;
  const tick = setInterval(() => {
    if (!t.isConnected) return clearInterval(tick);
    if (document.hidden || t.contains(document.activeElement) || (matchMedia("(hover:hover)").matches && t.matches(":hover"))) return;
    if ((left -= 250) <= 0) t.remove();
  }, 250);
  return t;
}
function busy(text) {
  if (!text !== $("#busy").hidden) { clearTimeout(stopTimer); $("#stop").hidden = true; if (text) stopTimer = setTimeout(() => { $("#stop").hidden = false; }, 8000); }
  $("#busy").hidden = !text; $("#busyText").textContent = text || "";
}
const fail = (what) => (e) => { busy(); console.error(e); toast(`${what} ${plain(e)}`, "bad"); };
// The app's own messages are sentences. Anything else is the engine talking to programmers.
const plain = (e) => {
  const m = String(e?.message || e);
  if (/^[A-Z“].*[.!?]$/s.test(m) && !/Error:|\b(null|undefined)\b/.test(m)) return m;
  return /alloc|memory/i.test(m) ? "There was not enough memory. Close other tabs and try again, or work on fewer pages at a time." : `Part of this file is damaged, or uses something PDF Desk does not know. (Detail: ${m.replace(/[.\s]+$/, "").slice(0, 120)}.)`;
};

let endDialog = null; // tells whoever asked that the dialog is closed
function dialog(build) {
  return new Promise((done) => {
    const d = $("#dlg");
    let result = null;
    const close = (v) => { result = v ?? null; d.close(); };
    const form = el("form", { method: "dialog", noValidate: true, onsubmit: (e) => e.preventDefault() });
    build(form, close);
    // The browser reports a closed dialog a moment later. The next one may be open by then, and must not be emptied by it.
    if (d.open) d.close();
    endDialog?.();
    d.replaceChildren(form);
    endDialog = () => { endDialog = null; d.replaceChildren(); done(result); };
    d.onclose = () => { if (!d.open) endDialog?.(); };
    d.showModal();
    const f = form.querySelector("[data-focus]"); if (f) { f.focus(); f.select && f.select(); }
  });
}
const actions = (...b) => el("div", { class: "acts" }, ...b);
const btn = (label, onclick, cls = "") => el("button", { class: "btn " + cls, type: "button", onclick }, label);
const submit = (form, label, fn) => { form.onsubmit = (e) => { e.preventDefault(); fn(); }; return el("button", { class: "btn primary", type: "submit" }, label); };

/* ================= opening ================= */
function usable(files) {
  if (noEngine) { toast("PDF Desk isn't running here. Open PDF Desk.html in Chrome or Edge.", "bad"); return []; }
  files = [...files];
  const good = files.filter((f) => /\.(pdf|png|jpe?g)$/i.test(f.name)), skipped = files.length - good.length;
  if (skipped) toast(`${plural(skipped, "file")} skipped. PDF Desk opens PDF, PNG and JPG files.`, "bad");
  return good;
}
// Gives the opened file to the engine, asking for a password where one is needed. Null when the person skips it.
async function openBytes(name, bytes, password) {
  let wrong = !!password;
  for (;;) {
    try {
      const r = await call("open", { name, bytes, password });
      sources.set(r.id, { ...r, size: bytes.byteLength, blob: new Blob([bytes]), password });
      return r;
    } catch (e) {
      if (!e.password) throw e;
      busy();
      password = await askPassword(name, wrong); wrong = true;
      if (password == null) return null;
      busy(`Opening ${name}`);
    }
  }
}
// Files the person picked or dropped. Each gets its own tab; several can also be joined.
async function openFiles(files) {
  const good = usable(files);
  if (!good.length) return;
  let join = false;
  if (good.length > 1) {
    const pics = good.every((f) => !/pdf$/i.test(f.name));
    const how = await dialog((f, close) => {
      const b = [btn("Join into one PDF", () => close("join"), pics ? "primary" : ""), btn("Open in separate tabs", () => close("tabs"), pics ? "" : "primary")];
      (pics ? b[0] : b[1]).dataset.focus = "";
      f.append(el("h2", {}, `Open ${good.length} files`), el("p", {}, "Open each file in a tab of its own, or join them all into one PDF?"), actions(btn("Cancel", () => close()), ...(pics ? b.reverse() : b)));
    });
    if (!how) return;
    join = how === "join";
  }
  if (join) { if (await freeTab()) await addFiles(good); return; }
  await openTabs(good);
}
async function openTabs(files) {
  let first = null;
  const from = tab;
  for (const f of files) {
    if (!(await freeTab())) return;
    await addFiles([f]);
    if (state.pages.length) first ||= tab;
  }
  if (!state.pages.length && first) await closeTab(tab);
  if (first) await showTab(first);
  else if (tab !== from) { const t = tab; if (await showTab(from)) await closeTab(t); }
}
// Puts files into the tab that is open: as its first pages, or joined to the ones it has.
async function addFiles(files, { at } = {}) {
  const good = usable(files);
  if (!good.length) return;
  const had = state.pages.length;
  let added = [];
  for (const f of good) {
    busy(`Opening ${f.name}`);
    try {
      const bytes = await f.arrayBuffer();
      const r = await openBytes(f.name, bytes);
      if (!r) continue;
      tab.srcs.push(r.id);
      keepSource(r, bytes);
      if (r.fields) await loadFields(r.id);
      added.push(...r.pages.map((p, i) => ({ id: seqId++, src: r.id, index: i, w: p.w, h: p.h, rot: 0, edits: {}, items: [] })));
      if (r.signed) toast(`${f.name} is digitally signed. Copies you save here lose that signature. Your original stays signed.`, "", 10000);
      if (had && r.fields) toast(`${f.name} has form fields. You can fill them in here. In the joined file you save, the answers become plain text.`, "", 8000);
      else if (sources.get(r.id).list?.length) toast("This PDF is a form. Click a field to fill it in, and press Tab for the next one.", "", 8000);
    } catch (e) { fail(`Could not open ${f.name}.`)(e); }
  }
  busy();
  if (!added.length) return;
  const list = [...state.pages];
  list.splice(at ?? list.length, 0, ...added);
  if (!had) {
    state = savedState = { pages: list, forms: {} }; past = []; future = [];
    outName = good[0].name.replace(/\.[^.]+$/, "");
    fit = true; fitSide = 0; current = 0; picked.clear(); scrollMain(0);
    if (good.length > 1) state = { pages: list.slice(), forms: {} }; // joining counts as a change to save
    setView(good.length > 1 ? "organize" : "viewer");
  } else {
    commit(list);
    picked = new Set(added.map((p) => p.id));
    setView("organize");
    toast(`Added ${plural(added.length, "page")}. Drag pages to change the order.`);
  }
}
const askPassword = (name, wrong) => dialog((f, close) => {
  const i = el("input", { type: "password", "data-focus": "" });
  f.append(el("h2", {}, "This PDF needs a password"), el("p", {}, `${name} is locked. The copy you save will not have a password.`),
    el("label", { class: "f" }, "Password", i), wrong ? el("p", { class: "err" }, "That password didn't work. Try again.") : "",
    actions(btn("Skip this file", () => close(null)), submit(f, "Unlock", () => close(i.value))));
});
let pickTarget = {};
// target.at: where to add the pages in the open file. Without it the files are opened in tabs.
function choose(target = {}) { pickTarget = target; $("#pick").value = ""; $("#pick").click(); }
$("#pick").onchange = (e) => (pickTarget.at == null ? openFiles(e.target.files) : addFiles(e.target.files, pickTarget));

/* ================= tabs ================= */
// The open tab lives in the variables above; the others wait in their own object until they are shown.
let kept = false, sid;
const tabs = [];
let tab = null, asking = false;
function blankTab() {
  const t = { sid: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), srcs: [], view: "start", zoom: 1, fit: true, fitSide: 0, current: 0, picked: new Set(), outName: "", past: [], future: [], kept: false, x: 0, y: 0 };
  t.state = t.savedState = { pages: [], forms: {} };
  // Held as long as the tab is open, so another window doesn't offer its work as left behind.
  navigator.locks?.request("pd-" + t.sid, () => new Promise((ok) => { t.unlock = ok; }));
  tabs.push(t);
  return t;
}
const putAway = () => Object.assign(tab, { sid, kept, state, savedState, past, future, outName, view, zoom, fit, fitSide, current, picked, x: viewer.scrollLeft, y: view === "organize" ? $("#grid").scrollTop : viewer.scrollTop });
function takeOut(t) {
  tab = t;
  ({ sid, kept, state, savedState, past, future, outName, view, zoom, fit, fitSide, current, picked } = t);
}
const tabDirty = (t) => (t === tab ? dirty() : t.state !== t.savedState && t.state.pages.length > 0);
const tabName = (t) => (t.cmp ? `${t.cmp.names[0]} / ${t.cmp.names[1]}` : (t === tab ? outName : t.outName) || "New tab");
const occupied = () => $("#dlg").open || !$("#busy").hidden || asking;
async function showTab(t) {
  if (t === tab || !tabs.includes(t)) return t === tab;
  if (occupied() || !(await settled())) return false;
  if (mode !== "select") setMode("select");
  if (!$("#find").hidden) closeFind();
  clearTimeout(keepTimer); keep();
  putAway(); selItem = null; live = null;
  takeOut(t);
  const { x, y, zoom: z } = t;
  setView(view);
  if (view === "organize") $("#grid").scrollTop = y;
  if (view === "viewer" && Math.abs(z - zoom) < 1e-3) { viewer.scrollTop = y; viewer.scrollLeft = x; paint(); }
  if (view === "start") offerLast();
  return true;
}
// An empty tab to open something in: this one if nothing is in it.
async function freeTab() {
  if (!state.pages.length && !tab.cmp) return true;
  return showTab(tabs.find((t) => t !== tab && !t.cmp && !t.state.pages.length) || blankTab());
}
async function closeTab(t) {
  if (occupied()) return;
  if (t === tab && !(await settled())) return;
  if (tabDirty(t)) {
    if (!(await showTab(t))) return;
    const how = await dialog((f, close) => f.append(el("h2", {}, `Close ${outName}?`), el("p", {}, "You have changes that haven't been saved."),
      actions(btn("Close without saving", () => close("drop"), "danger"), btn("Keep working", () => close()), btn(tab.copy ? "Save" : "Save a copy", () => close("save"), "primary"))));
    if (how === "save") await saveDialog(state.pages, "all");
    if (!how || (how === "save" && dirty())) return;
  }
  if (t.cmp) t.cmp.gone = true;
  if (t === tab) {
    const i = tabs.indexOf(t);
    if (mode !== "select") setMode("select");
    if (!$("#find").hidden) closeFind();
    savedState = state; clearTimeout(keepTimer);
    await showTab(tabs[i + 1] || tabs[i - 1] || blankTab());
  }
  tabs.splice(tabs.indexOf(t), 1);
  for (const id of t.srcs) { sources.delete(id); call("close", { id }); for (const k of heavy.keys()) if (k.startsWith(id + "/")) heavy.delete(k); }
  forget(t.sid); t.unlock?.();
  chrome();
}
function drawTabs() {
  const bar = $("#tabs");
  bar.hidden = tabs.length < 2 && !state.pages.length && !tab.cmp;
  if (bar.hidden) return;
  const key = tabs.map((t) => t.sid + tabName(t) + tabDirty(t) + (t === tab)).join("|");
  if (bar.key === key) return;
  bar.key = key;
  bar.replaceChildren(...tabs.map((t) => {
    const n = tabName(t), d = tabDirty(t);
    return el("div", { class: "dtab" + (t === tab ? " on" : ""), onauxclick: (e) => { if (e.button === 1) { e.preventDefault(); closeTab(t); } }, onmousedown: (e) => { if (e.button === 1) e.preventDefault(); } },
      el("button", { class: "name", title: n + (d ? " (not saved)" : ""), "aria-current": t === tab ? "page" : "false", onclick: () => showTab(t) }, t.cmp ? icon("compare") : "", d ? el("i", { "aria-label": "Not saved" }) : "", el("span", {}, n)),
      el("button", { class: "x", title: "Close this tab", "aria-label": `Close ${n}`, onclick: () => closeTab(t) }, icon("x")));
  }), el("button", { class: "ib more", title: "New tab", "aria-label": "New tab", onclick: freeTab }, icon("plus")));
  const on = bar.querySelector(".on"), v = bar.getBoundingClientRect(), k = on.getBoundingClientRect();
  if (k.left < v.left) bar.scrollLeft -= v.left - k.left; else if (k.right > v.right) bar.scrollLeft += k.right - v.right;
}

/* ================= views ================= */
const TOOLS = [
  ["select", "Select", "select"], ["edit", "Edit PDF", "editpdf"], ["text", "Add text", "text"], ["date", "Add date", "date"], ["sign", "Sign", "sign"], ["mark", "Mark up", "mark"], ["measure", "Measure", "measure"], null,
  ["organize", "Pages", "pages"], ["add", "Add files", "add"], ["split", "Split", "split"], ["compress", "Compress", "compress"], ["compare", "Compare", "compare"],
];
for (const t of TOOLS) $("#rail").append(t ? el("button", { id: "t-" + t[0], onclick: () => tool(t[0]) }, icon(t[2]), t[1]) : el("hr"));

let chosen = null, heldWords = []; // words selected before Mark up was opened
$("#rail").addEventListener("pointerdown", () => { heldWords = mode === "select" ? pickedWords() : []; }, true);
async function tool(name) {
  const words = heldWords.length ? heldWords : mode === "select" ? pickedWords() : []; heldWords = [];
  if (pop && !(await settled())) return;
  if (name === "organize") { setMode("select"); return setView(view === "organize" ? "viewer" : "organize"); }
  if (name === "add") return choose({ at: state.pages.length });
  if (name === "split") return splitDialog();
  if (name === "compress") return compressDialog();
  setFold("side", false);
  if (name === "compare") return compareDialog();
  if (view !== "viewer") setView("viewer");
  chosen = name === "mark" && words.length ? words : null;
  setMode(name === "edit" ? editing : name);
}
// Edit PDF holds two ways of editing. It opens with the one used last.
const EDITS = [["edit", "Edit text"], ["objects", "Edit objects"], ["erase", "Remove for good"]];
let editing = "edit";
const isEdit = (m) => EDITS.some(([k]) => k === m);
const TIPS = {
  edit: "Click any text to change it. Longer text wraps, and what is below moves down.",
  text: "Click on the page where the text should start.",
  objects: "Click a picture, drawing or text, then drag it. Drag a corner to resize, or press Delete to remove it.",
  erase: "Drag over words or pictures to take them out of the copy you save. Longer lines are only covered.",
};
function setMode(m) {
  if (isEdit(m) && m !== "erase") editing = m;
  mode = m; placing = null; stopDraw(); $(".ghost")?.remove(); document.body.classList.remove("placing");
  document.body.classList.toggle("addtext", m === "text"); document.body.classList.toggle("objects", m === "objects");
  if (m !== "select") selItem = null;
  letGo();
  tip(TIPS[m]);
  document.body.classList.toggle("drawing", drawing());
  side();
  chrome(); drawLayers();
}
function tip(text, action) {
  const t = $("#tip"); t.hidden = !text;
  const ways = isEdit(mode) && el("div", { class: "ways", role: "group", "aria-label": "What to edit" }, ...EDITS.map(([k, name]) => el("button", { id: "e-" + k, type: "button", "aria-pressed": mode === k, onclick: async () => {
    if (mode === k || (pop && !(await settled()))) return;
    setMode(k); $("#e-" + k)?.focus();
  } }, icon(k), name)));
  if (text) t.replaceChildren(...(ways ? [ways] : []), el("span", {}, text), action || el("button", { onclick: () => setMode("select") }, "Done"));
}
/* ---------- side bars that fold away ---------- */
// The tool bar shrinks to its pictures and the page list to a strip; both are kept for next time. The panel on the right opens again with the next tool.
const folds = { rail: false, thumbs: false, side: false, ...load("pd-folds", {}) };
$("#rail").prepend(el("button", { class: "fold", id: "foldRail", type: "button" }));
const FOLDS = { rail: ["#foldRail", "tool names"], thumbs: ["#foldThumbs", "page list"], side: ["#foldSide", "panel"] };
function setFold(k, shut) {
  folds[k] = shut;
  const [id, name] = FOLDS[k], b = $(id), say = `${shut ? "Show" : "Hide"} ${name}`;
  b.parentNode.classList.toggle("shut", shut); b.querySelector("svg")?.remove(); b.append(icon("fold"));
  b.title = say; b.setAttribute("aria-label", say); b.setAttribute("aria-expanded", !shut);
  if (k === "rail") for (const t of TOOLS) if (t) $("#t-" + t[0]).title = shut ? t[1] : "";
  if (k === "thumbs" && !shut) $("#thumbs").children[current]?.scrollIntoView({ block: "nearest" });
}
for (const k of ["rail", "thumbs", "side"]) { setFold(k, k !== "side" && folds[k] === true); $(FOLDS[k][0]).onclick = () => { setFold(k, !folds[k]); if (k !== "side") store("pd-folds", { rail: folds.rail, thumbs: folds.thumbs }); }; }

function setView(v) {
  view = v;
  $("#start").hidden = v !== "start"; $("#viewer").hidden = v !== "viewer"; $("#organize").hidden = v !== "organize"; $("#compare").hidden = v !== "compare";
  if (v !== "viewer") { closePop(); if (!$("#find").hidden) closeFind(); }
  const c = current;
  refresh(); side();
  if (v === "viewer") goTo(c);
  if (v === "compare") showCompare();
}
function chrome() {
  const has = state.pages.length > 0;
  $("#thumbs").hidden = view !== "viewer";
  for (const b of $("#rail").querySelectorAll("[id^=t-]")) {
    const id = b.id.slice(2);
    b.disabled = !has && id !== "compare";
    const on = id === "compare" ? view === "compare" : id === "organize" ? view === "organize" : view === "viewer" && (mode === id || (id === "edit" && isEdit(mode)) || (mode === "place" && placing?.from === id));
    b.setAttribute("aria-pressed", on);
  }
  $("#saveBtn").disabled = !has; $("#findBtn").hidden = $("#printBtn").hidden = !has; $("#histBtns").hidden = $("#zoomBtns").hidden = !has;
  $("#zoomBtns").hidden = view !== "viewer" && view !== "compare";
  $("#undo").disabled = !past.length; $("#redo").disabled = !future.length;
  $("#fname").textContent = has ? outName : tab.cmp ? "Compare" : "No file open";
  const size = [...new Set(state.pages.map((p) => p.src))].reduce((t, id) => t + sources.get(id).size, 0);
  $("#pgbox").hidden = !has || view !== "viewer"; $("#pcount").textContent = state.pages.length;
  showPage();
  const copy = has && tab.copy;
  $("#fmeta").textContent = has ? `${view === "viewer" ? "" : plural(state.pages.length, "page") + " · "}${mb(size)}${dirty() ? " · not saved" : copy ? ` · saved in ${copy.name}` : ""}` : tab.cmp ? tabName(tab) : "";
  $("#saveBtn").textContent = copy ? "Save" : "Save a copy"; $("#saveBtn").title = copy ? `Save to ${copy.name} (Ctrl+S)` : "Save a copy (Ctrl+S)";
  $("#saveMore").hidden = !copy;
  drawTabs();
  document.title = (dirty() ? "• " : "") + (has || tab.cmp ? tabName(tab) + (ownWindow.matches ? "" : " · PDF Desk") : "PDF Desk");
}
// The page number can be typed over to go to a page.
function showPage() { const i = $("#pnum"); i.style.width = String(state.pages.length).length + 2.4 + "ch"; if (document.activeElement !== i || !i.dirty) i.value = current + 1; }
{
  const i = $("#pnum"), use = () => { const n = Math.round(parseFloat(i.value)), go = i.dirty && n > 0; i.dirty = false; if (go && view === "viewer") { closePop(); goTo(Math.min(n, state.pages.length) - 1); } showPage(); };
  i.onfocus = () => i.select();
  i.onpointerdown = (e) => { if (document.activeElement !== i) { e.preventDefault(); i.focus(); } };
  i.oninput = () => { i.dirty = true; };
  i.onblur = use;
  i.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); use(); viewer.focus({ preventScroll: true }); } if (e.key === "Escape") { i.dirty = false; showPage(); viewer.focus({ preventScroll: true }); } };
}
function refresh() {
  if (!state.pages.length && view !== "start" && !tab.cmp) view = "start", $("#start").hidden = false, $("#viewer").hidden = $("#organize").hidden = true;
  current = Math.min(current, Math.max(0, state.pages.length - 1));
  for (const id of picked) if (!state.pages.some((p) => p.id === id)) picked.delete(id);
  if (selItem && !findItem(selItem)) selItem = null;
  chrome();
  if (view === "viewer") { layout(); drawThumbs(); }
  if (view === "organize") drawGrid();
  keepSoon();
}

/* ================= page viewer ================= */
const viewer = $("#viewer"), stack = $("#stack");
const sheets = new Map(); // page id -> {node, base, layer, key}
let tops = [];
const GAP = 18;
function layout() {
  let y = GAP, W = 0;
  tops = state.pages.map((p) => { const t = y; y += Math.round(ph(p) * zoom) + GAP; W = Math.max(W, Math.round(pw(p) * zoom)); return t; });
  const full = Math.max(W + GAP * 2, viewer.clientWidth);
  stack.style.width = full + "px"; stack.style.height = y + "px";
  state.pages.forEach((p, i) => { const s = sheets.get(p.id); if (s) position(s, p, i, full); });
  const live = new Set(state.pages.map((p) => p.id));
  for (const [id, s] of sheets) if (!live.has(id)) { s.node.remove(); sheets.delete(id); }
  showZoom(zoom);
  paint();
}
function position(s, p, i, full = stack.offsetWidth) {
  const w = Math.round(pw(p) * zoom), h = Math.round(ph(p) * zoom);
  Object.assign(s.node.style, { top: tops[i] + "px", left: Math.round((full - w) / 2) + "px", width: w + "px", height: h + "px" });
}
const pageKey = (p) => [p.src, p.index, p.rot, JSON.stringify(p.edits), formKey(p)].join("|");
const MAXPX = 14e6;
let detailTimer;
// While a text box is open, its page is drawn as it would look with the change.
let live = null; // {id, edits}
const shown = (p) => (live && live.id === p.id ? { ...p, edits: live.edits } : p);
function setLive(v) { if (!live && !v) return; live = v; if (view === "viewer") paint(); }
function paint() {
  if (view !== "viewer") return;
  const y0 = viewer.scrollTop, y1 = y0 + viewer.clientHeight;
  const dpr = Math.min(2, devicePixelRatio || 1);
  let best = 0, bestD = Infinity;
  state.pages.forEach((page, i) => {
    const p = shown(page), t = tops[i], b = t + ph(p) * zoom;
    const see = b > y0 && t < y1, close = b > y0 - viewer.clientHeight && t < y1 + viewer.clientHeight;
    const d = t <= y0 + viewer.clientHeight / 3 && b > y0 + viewer.clientHeight / 3 ? 0 : Math.min(Math.abs(t - y0), Math.abs(b - y0)) + 1;
    if (d < bestD) { bestD = d; best = i; }
    let s = sheets.get(p.id);
    if (!close) { if (s) { s.node.remove(); sheets.delete(p.id); } return; }
    if (!s) {
      s = { node: el("div", { class: "sheet" }), base: el("canvas", { class: "base" }), layer: el("div", { class: "layer" }) };
      s.node.dataset.page = p.id;
      s.node.append(s.base, s.layer); stack.append(s.node); sheets.set(p.id, s); position(s, p, i);
    }
    const area = pw(p) * ph(p);
    const scale = Math.min(zoom * dpr, Math.sqrt(MAXPX / area));
    const key = pageKey(p) + "|" + scale.toFixed(3);
    if (s.key !== key) {
      s.key = key;
      const fresh = () => sheets.get(p.id) !== s || s.key !== key;
      call("render", { src: p.src, index: p.index, rot: p.rot, edits: p.edits, forms: state.forms[p.src], scale }, { pri: see ? 0 : 2, stale: fresh })
        .then((r) => { if (r && !fresh()) { s.note?.remove(); put(s.base, r); s.detail?.remove(); s.detail = null; landed(s); detail(); } })
        .catch((e) => { landed(s); if (e.gaveUp) return tooHeavy(p, s); if (!s.bad) { s.bad = true; fail(`Page ${i + 1} could not be drawn.`)(e); } });
    }
    drawLayer(p, s);
  });
  if (best !== current) { current = best; chrome(); markThumb(); if (mode === "measure") side(); }
  detail();
}
function tooHeavy(p, s) {
  if (s.note?.isConnected) return;
  s.note = el("div", { class: "heavy" }, el("b", {}, "This page is too complex to draw here"), el("span", {}, "It stays in your file and is saved unchanged."),
    btn("Try once more", () => { s.note.remove(); heavy.delete(p.src + "/" + p.index); s.key = null; paint(); }));
  s.node.append(s.note);
}
function put(c, r) { c.width = r.width; c.height = r.height; c.getContext("2d").putImageData(new ImageData(r.data, r.width, r.height), 0, 0); }
// When zoomed far in, redraw only the visible part at full sharpness.
function detail() {
  clearTimeout(detailTimer);
  detailTimer = setTimeout(() => {
    const dpr = Math.min(2, devicePixelRatio || 1);
    state.pages.forEach((page, i) => {
      const p = shown(page), s = sheets.get(p.id);
      if (!s) return;
      if (zoom * dpr <= Math.sqrt(MAXPX / (pw(p) * ph(p))) * 1.02) { s.detail?.remove(); s.detail = null; return; }
      const x = viewer.scrollLeft - s.node.offsetLeft, y = viewer.scrollTop - s.node.offsetTop;
      const c = [Math.max(0, x), Math.max(0, y), Math.min(s.node.offsetWidth, x + viewer.clientWidth), Math.min(s.node.offsetHeight, y + viewer.clientHeight)].map(Math.round);
      if (c[2] <= c[0] || c[3] <= c[1]) return;
      const key = pageKey(p) + c + zoom;
      if (s.detail?.key === key) return;
      s.want = key;
      call("render", { src: p.src, index: p.index, rot: p.rot, edits: p.edits, forms: state.forms[p.src], scale: zoom * dpr, clip: c.map((v) => v * dpr) }, { pri: 1, stale: () => s.want !== key })
        .then((r) => {
          if (!r || s.want !== key || !s.node.isConnected) return;
          const n = el("canvas", { style: { left: c[0] + "px", top: c[1] + "px", width: c[2] - c[0] + "px", height: c[3] - c[1] + "px" } });
          put(n, r); n.key = key; s.detail?.remove(); s.detail = n; s.base.after(n);
        }).catch(console.error);
    });
  }, 140);
}
viewer.addEventListener("scroll", () => requestAnimationFrame(paint), { passive: true });
const scrollMain = (y) => { viewer.scrollTop = y; };
function goTo(i) {
  current = i;
  if (fit) { current = i; fitPage(); }
  const p = state.pages[i];
  if (p) {
    viewer.scrollTop = tops[i] - 10;
    // Pages of different widths share one centre line; bring this one into view.
    viewer.scrollLeft = pw(p) * zoom <= viewer.clientWidth ? (stack.offsetWidth - viewer.clientWidth) / 2 : (stack.offsetWidth - pw(p) * zoom) / 2 - 10;
  }
  chrome(); markThumb(); paint();
  if (mode === "measure") side();
}
function setZoom(z, cx, cy) {
  z = Math.min(8, Math.max(0.1, z)); if (Math.abs(z - zoom) < 1e-4) return;
  const r = viewer.getBoundingClientRect();
  cx = cx == null ? r.width / 2 : cx - r.left; cy = cy == null ? r.height / 3 : cy - r.top;
  closePop();
  if (!state.pages.length) return;
  const i = Math.min(state.pages.length - 1, Math.max(0, tops.findLastIndex((t) => t <= viewer.scrollTop + cy)));
  const p = state.pages[i];
  const fy = (viewer.scrollTop + cy - tops[i]) / (ph(p) * zoom);
  const left = (stack.offsetWidth - pw(p) * zoom) / 2;
  const fx = (viewer.scrollLeft + cx - left) / (pw(p) * zoom);
  zoom = z; layout();
  viewer.scrollTop = tops[i] + fy * ph(p) * zoom - cy;
  viewer.scrollLeft = (stack.offsetWidth - pw(p) * zoom) / 2 + fx * pw(p) * zoom - cx;
  paint();
}
// The size at which a page of w by h fills the room. A page that was just opened fills the width without getting huge.
function fitScale(how, roomW, roomH, w, h) {
  const across = roomW / w, down = roomH / h;
  return Math.min(8, Math.max(0.05, how === true ? Math.min(1.6, across) : how === "width" ? across : how === "height" ? down : Math.min(across, down)));
}
// The panel on the right takes room from the page without changing its size. fitSide: the panel's width when the fit was chosen.
const sideRoom = () => (innerWidth > 900 ? $("#side").parentNode.offsetWidth : 0);
function fitPage() {
  const p = state.pages[current]; if (!p) return;
  zoom = fitScale(fit, Math.max(120, viewer.clientWidth + sideRoom() - fitSide) - GAP * 2 - 14, viewer.clientHeight - GAP * 2, pw(p), ph(p)); layout();
}
// Shown the way other PDF programs do: at 100% a page has its real paper size (a screen has 96 dots to the inch, a PDF 72).
const REAL = 96 / 72, asShown = (z) => Math.round(z / REAL * 100);
function showZoom(z) { const i = $("#zval"); if (document.activeElement !== i || !i.dirty) i.value = asShown(z) + "%"; }
const zoomNow = () => (tab.cmp ? tab.cmp.scale : zoom);
function zoomTo(z) { if (tab.cmp) return zoomCompare(z, false); fit = false; setZoom(z); }
function fitTo(how) { if (tab.cmp) return zoomCompare(0, how); fit = how; fitSide = sideRoom(); const c = current; closePop(); goTo(c); }
$("#zin").onclick = () => zoomTo(zoomNow() * 1.25);
$("#zout").onclick = () => zoomTo(zoomNow() / 1.25);
{
  const i = $("#zval"), back = () => { i.dirty = false; showZoom(zoomNow()); };
  const use = () => { const n = parseFloat(i.value.replace(",", ".").replace(/[^\d.]/g, "")); const go = i.dirty && n > 0; i.dirty = false; if (go && n !== asShown(zoomNow())) zoomTo(n / 100 * REAL); showZoom(zoomNow()); };
  i.onfocus = () => i.select();
  i.onpointerdown = (e) => { if (!i.dirty) { e.preventDefault(); i.focus(); i.select(); } }; // a click marks the old number, so typing replaces it
  i.oninput = () => { i.dirty = true; };
  i.onblur = use;
  i.onkeydown = (e) => {
    if (e.key === "Enter") { e.preventDefault(); use(); i.select(); }
    if (e.key === "Escape") { back(); i.select(); }
    if (e.key === "ArrowDown") { e.preventDefault(); use(); zoomMenu(); }
  };
}
function zoomMenu() {
  const c = tab.cmp, how = c ? !c.zoom && (c.fit ?? true) : fit, n = asShown(zoomNow());
  const f = (k, name) => ({ name, on: how === k || (k === "width" && how === true && zoomNow() < 1.6), go: () => fitTo(k) });
  openMenu($("#zmenu"), [f("width", "Fit width"), f("height", "Fit height"), f("page", "Fit whole page"), null,
    ...[25, 50, 75, 100, 125, 150, 200, 300, 400].map((v) => ({ name: v + "%", more: v === 100 ? "Real paper size" : "", on: !how && n === v, go: () => zoomTo(v / 100 * REAL) }))]);
}
$("#zmenu").onclick = zoomMenu;
viewer.addEventListener("wheel", (e) => { if (!e.ctrlKey) return; e.preventDefault(); fit = false; setZoom(zoom * Math.exp(-e.deltaY / 300), e.clientX, e.clientY); }, { passive: false });
let lastRoom = 0, lastHeight = 0, lastTop = null, lastTab = null, lastInner = 0;
new ResizeObserver(() => {
  if (view !== "viewer" || !state.pages.length) { lastTop = null; return; }
  const room = viewer.clientWidth + sideRoom(), wide = room !== lastRoom; lastRoom = room;
  const tall = viewer.clientHeight !== lastHeight && (fit === "height" || fit === "page") && lastTop === null; lastHeight = viewer.clientHeight;
  const top = viewer.getBoundingClientRect().top, down = lastTab === tab && lastTop !== null ? top - lastTop : 0; lastTop = top; lastTab = tab;
  const resized = innerHeight !== lastInner; lastInner = innerHeight;
  // Only a new window or folded bar needs a new fit. A panel or a bar above the page leaves the page where it is.
  if (fit && !pop && (wide || tall || (resized && (fit === "height" || fit === "page")))) return goTo(current);
  const p = state.pages[current], left = (stack.offsetWidth - pw(p) * zoom) / 2 - viewer.scrollLeft;
  layout();
  viewer.scrollLeft = (stack.offsetWidth - pw(p) * zoom) / 2 - left;
  if (down) { viewer.scrollTop += down; paint(); }
  if (pop?.again) pop.again();
  if (pop?.reveal) { // a taller bar must not hide the very words it is for
    const [id, a, z] = pop.reveal, n = sheets.get(id)?.node; pop.reveal = null;
    if (n) { const t = n.offsetTop + a * zoom - 14, b = n.offsetTop + z * zoom + 14; if (t < viewer.scrollTop) viewer.scrollTop = t; else if (b > viewer.scrollTop + viewer.clientHeight) viewer.scrollTop = Math.min(t, b - viewer.clientHeight); paint(); }
  }
}).observe(viewer);

/* ---------- thumbnails ---------- */
const thumbCache = new Map(); // key -> canvas image
function thumb(p, box) {
  const k = box / Math.max(pw(p), ph(p));
  const w = Math.round(pw(p) * k), h = Math.round(ph(p) * k);
  const c = el("canvas");
  const n = el("div", { class: "pic", style: { width: w + "px", height: h + "px" } }, c);
  const key = pageKey(p);
  const hit = thumbCache.get(key);
  if (hit) copy(hit, c); else { n.dataset.lazy = "1"; n.load = () => {
    n.load = null;
    call("render", { src: p.src, index: p.index, rot: p.rot, edits: p.edits, forms: state.forms[p.src], scale: 340 / Math.max(pw(p), ph(p)) }, { pri: 3, stale: () => !n.isConnected })
      .then((r) => { if (!r) return; put(c, r); thumbCache.set(key, c); if (thumbCache.size > 400) thumbCache.delete(thumbCache.keys().next().value); }).catch(console.error);
  }; seen.observe(n); }
  for (const it of p.items) {
    const m = el("div", { class: "mini", style: { left: it.x * k + "px", top: it.y * k + "px", width: it.w * k + "px", height: it.h * k + "px", transform: `rotate(${it.angle || 0}deg)` } });
    if (it.type === "image") m.append(el("img", { src: images.get(it.key).url, style: { width: "100%", height: "100%" }, alt: "" })); else if (it.type === "shape") m.append(shapeSvg(it)); else m.style.background = "#17252b30";
    n.append(m);
  }
  return n;
}
function copy(a, b) { b.width = a.width; b.height = a.height; if (a.width) b.getContext("2d").drawImage(a, 0, 0); }
const seen = new IntersectionObserver((es) => { for (const e of es) if (e.isIntersecting) { seen.unobserve(e.target); e.target.load?.(); } }, { rootMargin: "300px" });
let thumbsFor = null;
function drawThumbs() {
  if (thumbsFor === state) return markThumb();
  thumbsFor = state;
  const y = $("#thumbs").scrollTop;
  $("#thumbs").replaceChildren(...state.pages.map((p, i) => el("button", { class: "th", onclick: () => { closePop(); goTo(i); } }, thumb(p, 104), String(i + 1))));
  $("#thumbs").scrollTop = y;
  markThumb();
}
function markThumb() {
  const kids = $("#thumbs").children;
  for (let i = 0; i < kids.length; i++) kids[i].classList.toggle("on", i === current);
  kids[current]?.scrollIntoView({ block: "nearest" });
}

/* ---------- things on top of a page ---------- */
const textCache = new Map();
function textOf(p, pri) {
  const k = pageKey(p);
  if (!textCache.has(k)) {
    const job = call("text", { src: p.src, index: p.index, rot: p.rot, edits: p.edits, forms: state.forms[p.src] }, { pri });
    job.catch(() => textCache.delete(k));
    textCache.set(k, job);
    if (textCache.size > 300) textCache.delete(textCache.keys().next().value);
  }
  return textCache.get(k);
}

// Only the words, without working out paragraphs. Much faster, which matters when searching long files.
const wordCache = new Map();
function linesOf(p) {
  const k = pageKey(p);
  if (textCache.has(k)) return textCache.get(k);
  if (!wordCache.has(k)) {
    const job = call("text", { src: p.src, index: p.index, rot: p.rot, edits: p.edits, forms: state.forms[p.src], quick: true }, { pri: 1 });
    job.catch(() => wordCache.delete(k));
    wordCache.set(k, job); if (wordCache.size > 1500) wordCache.delete(wordCache.keys().next().value);
  }
  return wordCache.get(k);
}

/* ---------- find ---------- */
let find = { q: "", hits: [], at: 0 };
function hitBox(h) {
  const g = h.g, t = g.text;
  meas.font = "100px " + { serif: "Times New Roman, serif", mono: "Courier New, monospace", sans: "Arial, sans-serif" }[g.family];
  const all = meas.measureText(t).width || 1;
  return { from: (meas.measureText(t.slice(0, h.i)).width / all) * g.width, w: (meas.measureText(t.slice(h.i, h.i + h.n)).width / all) * g.width, size: g.size };
}
function drawHits(p, s) {
  find.hits.forEach((h, n) => {
    if (h.page !== p.id) return;
    for (const part of [h, ...h.more]) {
      const b = hitBox(part), rad = (part.g.angle * Math.PI) / 180, c = Math.cos(rad), i = Math.sin(rad), up = b.size * 0.9;
      s.layer.append(el("div", { class: "hit" + (n === find.at ? " on" : ""), style: { left: (part.g.x + b.from * c + i * up) * zoom + "px", top: (part.g.y + b.from * i - c * up) * zoom + "px", width: b.w * zoom + "px", height: b.size * 1.15 * zoom + "px", transform: `rotate(${part.g.angle}deg)` } }));
    }
  });
}
// A page's words as one string, so a phrase is found even when it runs on to the next line or changes style.
function joined(segs) {
  let text = "";
  const at = []; // for each character: [segment, position], or null for a space added between pieces
  segs.forEach((g, n) => {
    const p = segs[n - 1];
    if (p) {
      const a = (p.angle * Math.PI) / 180, dx = g.x - p.x, dy = g.y - p.y, along = dx * Math.cos(a) + dy * Math.sin(a) - p.width, off = Math.abs(dy * Math.cos(a) - dx * Math.sin(a));
      const line = off < p.size * 0.5 && Math.abs(along) < p.size * 3;
      if (!line && /\p{L}[-\u00ad\u2010]$/u.test(text) && /^\p{Ll}/u.test(g.text)) { text = text.slice(0, -1); at.pop(); } // word split over two lines
      else if (!(line && Math.abs(along) < p.size * 0.12) && !/\s$/.test(text) && !/^\s/.test(g.text)) { text += " "; at.push(null); }
    }
    for (let i = 0; i < g.text.length; i++) { const c = g.text[i].toLowerCase(); text += c.length === 1 ? c : g.text[i]; at.push([g, i]); }
  });
  return { text, at };
}
// Ctrl+A takes the words of the page in view, never the buttons around it.
function selectPage() {
  const p = state.pages[current], layer = p && sheets.get(p.id)?.layer;
  if (view === "compare" || mode !== "select" || !layer) return;
  const words = layer.querySelectorAll(".tl");
  if (!words.length) return textOf(p, 2).then(({ lines }) => { if (!lines.some((l) => l.text.trim())) toast("There is no text on this page to select. It may be a picture or a scan."); }).catch(() => {});
  const r = document.createRange(), s = getSelection();
  r.setStart(words[0].firstChild, 0); r.setEnd(words[words.length - 1].firstChild, words[words.length - 1].textContent.length);
  s.removeAllRanges(); s.addRange(r);
  if (state.pages.length > 1) toast(`The text of page ${current + 1} is selected. Press Ctrl+C to copy it.`);
}
// Copied words keep their lines: pieces on one line are joined with a space, not each put on a line of its own.
document.addEventListener("copy", (e) => {
  const s = getSelection();
  if (!s.rangeCount || s.isCollapsed || e.target.closest?.("input, textarea, [contenteditable]")) return;
  const r = s.getRangeAt(0), words = [...document.querySelectorAll(".tl")].filter((w) => w.seg && r.intersectsNode(w));
  if (!words.length) return;
  let out = "", last = null;
  for (const w of words) {
    const from = r.startContainer === w.firstChild ? r.startOffset : 0, to = r.endContainer === w.firstChild ? r.endOffset : w.textContent.length;
    const t = w.textContent.slice(from, to), g = w.seg;
    if (!t) continue;
    if (last) {
      const p = last.seg, a = (p.angle * Math.PI) / 180, dx = g.x - p.x, dy = g.y - p.y;
      const same = last.parentNode === w.parentNode && Math.abs(dy * Math.cos(a) - dx * Math.sin(a)) < p.size * 0.5, gap = dx * Math.cos(a) + dy * Math.sin(a) - p.width;
      out += !same ? "\n" : gap > p.size * 3 ? "\t" : gap > p.size * 0.12 && !/\s$/.test(out) ? " " : "";
    }
    out += t; last = w;
  }
  if (!out) return;
  e.clipboardData.setData("text/plain", out); e.preventDefault();
});
// The words that are selected now, page by page, with the places they take up.
function pickedWords() {
  const s = getSelection(), out = [];
  if (!s.rangeCount || s.isCollapsed || view !== "viewer") return out;
  const r = s.getRangeAt(0);
  for (const p of state.pages) {
    const sh = sheets.get(p.id); if (!sh || !r.intersectsNode(sh.node)) continue;
    const at = sh.node.getBoundingClientRect(), boxes = [], text = [];
    for (const w of sh.layer.querySelectorAll(".tl")) {
      if (!w.seg || !r.intersectsNode(w)) continue;
      const all = w.textContent; let a = r.startContainer === w.firstChild ? r.startOffset : 0, z = r.endContainer === w.firstChild ? r.endOffset : all.length;
      while (a < z && !all[a].trim()) a++; while (z > a && !all[z - 1].trim()) z--;
      if (a >= z) continue;
      const q = document.createRange(); q.setStart(w.firstChild, a); q.setEnd(w.firstChild, z);
      const b = q.getBoundingClientRect(), more = Math.abs(w.seg.angle) < 1 ? w.seg.size * 0.1 : 0;
      boxes.push([(b.left - at.left) / zoom - 1, (b.top - at.top) / zoom, (b.right - at.left) / zoom + 1, (b.bottom - at.top) / zoom + more]); text.push(all.slice(a, z));
    }
    if (boxes.length) out.push({ pid: p.id, boxes, text });
  }
  return out;
}
function highlightWords(words) {
  dropPop(); getSelection().removeAllRanges(); chosen = null;
  commit(state.pages.map((p) => {
    const w = words.find((q) => q.pid === p.id); if (!w) return p;
    const x = Math.min(...w.boxes.map((b) => b[0])), y = Math.min(...w.boxes.map((b) => b[1])), W = Math.max(...w.boxes.map((b) => b[2])) - x, H = Math.max(...w.boxes.map((b) => b[3])) - y;
    return { ...p, items: [...p.items, { id: seqId++, type: "shape", kind: "highlight", angle: 0, color: ink.marker, lw: ink.lw, x, y, w: W, h: H, rects: w.boxes.map((b) => [(b[0] - x) / W, (b[1] - y) / H, (b[2] - b[0]) / W, (b[3] - b[1]) / H]) }] };
  }));
}
async function editPicked({ pid, boxes, text }) {
  dropPop(); getSelection().removeAllRanges(); setMode("edit");
  const p = pageNow(pid), x = (boxes[0][0] + boxes[0][2]) / 2, y = (boxes[0][1] + boxes[0][3]) / 2;
  const g = (await textOf(p, 0).catch(() => ({ paras: [] }))).paras.find((q) => Math.abs(q.angle) < 1 ? x > q.x - 1 && x < q.x + q.width + 1 && y > q.y - 1 && y < q.y + q.height + 1 : Math.hypot(q.x - x, q.y - y) < q.width + q.height);
  if (g && mode === "edit" && !pop) editSeg(pageNow(pid), g, text.join(" "));
}
// What can be done with selected words, offered next to them as soon as the mouse is let go.
function offerWords() {
  if (mode !== "select" || pop || drag) return;
  const words = pickedWords(); if (!words.length) return;
  const w = words[0], p = pageNow(w.pid), b = w.boxes[0];
  const node = el("div", { class: "pop words", role: "toolbar", "aria-label": "Selected text", onmousedown: (e) => e.preventDefault() },
    btn("Copy", () => { const done = document.execCommand("copy"); dropPop(); toast(done ? "Copied." : "The browser did not allow copying. Press Ctrl+C.", done ? "" : "bad"); }),
    btn("Highlight", () => highlightWords(words)), words.length === 1 ? btn("Edit text", () => editPicked(w)) : "");
  openPop(p, b[0], b[1], Math.max(...w.boxes.map((q) => q[3])) - b[1], node);
  const over = sheets.get(p.id).node.offsetTop + b[1] * zoom - node.offsetHeight - 8; // above the first line when there is room
  if (over > viewer.scrollTop + 4) node.style.top = over + "px";
}
let findRun = 0;
async function runFind(q) {
  const me = ++findRun, note = $("#find span"), low = q.toLowerCase().replace(/\s+/g, " "), hits = [];
  if (!q.trim()) { find = { q: "", hits: [], at: 0 }; note.textContent = ""; return drawLayers(); }
  let anyText = false, early = false;
  find = { q, hits: [], at: 0 };
  for (const [n, p] of state.pages.entries()) {
    if (state.pages.length > 8) note.textContent = `Page ${n + 1}...`;
    const segs = (await linesOf(p).catch(() => ({ lines: [] }))).lines;
    if (me !== findRun) return;
    if (segs.length) {
      anyText = true;
      const { text: t, at } = joined(segs);
      for (let i = t.indexOf(low); i >= 0; i = t.indexOf(low, i + low.length)) {
        const parts = [];
        for (const c of at.slice(i, i + low.length)) { if (!c) continue; const l = parts.at(-1); if (l && l.g === c[0]) l.n = c[1] - l.i + 1; else parts.push({ g: c[0], i: c[1], n: 1 }); }
        if (parts.length) hits.push({ page: p.id, ...parts[0], more: parts.slice(1) });
      }
    }
    // Show the first match right away and keep counting.
    if (!early && n >= current && hits.length && hits.at(-1).page === p.id) { early = true; find = { q, hits, at: hits.findIndex((h) => h.page === p.id) }; showHit(); if (state.pages.length > 8) note.textContent = "Counting..."; }
  }
  if (early) { $("#find span").textContent = `${find.at + 1} of ${hits.length}`; return drawLayers(); }
  const first = hits.findIndex((h) => state.pages.findIndex((p) => p.id === h.page) >= current);
  find = { q, hits, at: Math.max(0, first) };
  if (!hits.length) { note.textContent = anyText ? "Not found" : "No text here"; note.title = anyText ? "" : "This PDF looks like a scan, so it has no text to search."; return drawLayers(); }
  showHit();
}
function showHit() {
  const h = find.hits[find.at], i = state.pages.findIndex((p) => p.id === h.page);
  $("#find span").textContent = `${find.at + 1} of ${find.hits.length}`;
  const p = state.pages[i], b = hitBox(h), rad = (h.g.angle * Math.PI) / 180;
  const x = (stack.offsetWidth - pw(p) * zoom) / 2 + (h.g.x + b.from * Math.cos(rad)) * zoom, y = tops[i] + (h.g.y + b.from * Math.sin(rad)) * zoom;
  if (y < viewer.scrollTop + 60 || y > viewer.scrollTop + viewer.clientHeight - 60) viewer.scrollTop = y - viewer.clientHeight / 2;
  if (x < viewer.scrollLeft + 20 || x + b.w * zoom > viewer.scrollLeft + viewer.clientWidth - 20) viewer.scrollLeft = x - viewer.clientWidth / 2;
  drawLayers(); paint();
}
const stepHit = (d) => { if (find.hits.length) { find.at = (find.at + d + find.hits.length) % find.hits.length; showHit(); } };
function openFind() {
  if (!state.pages.length) return;
  if (view !== "viewer") setView("viewer");
  const box = $("#find");
  if (box.hidden) {
    let t;
    const i = el("input", { type: "text", placeholder: "Find in this file", "aria-label": "Find in this file", oninput: () => { clearTimeout(t); t = setTimeout(() => runFind(i.value), 200); } });
    i.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); if (i.value !== find.q) { clearTimeout(t); runFind(i.value); } else stepHit(e.shiftKey ? -1 : 1); } if (e.key === "Escape") { e.stopPropagation(); closeFind(); } };
    const b = (ic, l, fn) => el("button", { class: "ib", title: l, "aria-label": l, onclick: fn }, icon(ic));
    box.replaceChildren(i, el("span", { role: "status" }), b("up", "Previous", () => stepHit(-1)), b("down", "Next", () => stepHit(1)), b("x", "Close find", closeFind));
    box.hidden = false;
  }
  $("#find input").focus(); $("#find input").select();
}
function closeFind() { findRun++; $("#find").hidden = true; find = { q: "", hits: [], at: 0 }; drawLayers(); }

/* ---------- print ---------- */
// Opens the print window straight away, from a hidden frame that holds the finished file. False where a browser can't do that.
async function printHere(url) {
  if (!navigator.pdfViewerEnabled || !/^https?:$/.test(location.protocol)) return false; // the Windows program has a print window of its own, and the page opened from the disk may not do this
  $("#printFrame")?.remove();
  const f = el("iframe", { id: "printFrame", title: "Print", tabIndex: -1 });
  const ready = new Promise((ok) => { f.onload = () => ok(true); setTimeout(() => ok(false), 15000); });
  f.src = url; document.body.append(f);
  try { if (!(await ready)) throw new Error("The print frame did not load."); f.contentWindow.focus(); f.contentWindow.print(); return true; }
  catch (e) { console.warn(e); f.remove(); return false; }
}
async function printFile() {
  if (!state.pages.length) return;
  if (!(await settled())) return;
  busy("Getting the pages ready to print");
  try {
    const r = await call("build", { forms: state.forms, pages: forEngine(state.pages) }, { pri: 0 });
    const url = URL.createObjectURL(new Blob([r.bytes], { type: "application/pdf" }));
    if (await printHere(url)) return busy();
    const w = open(url, "_blank");
    toast(w ? "The finished file opened in a new tab. Press Ctrl+P there to print." : "Your browser blocked the print tab. Allow pop-ups for PDF Desk and try again.", w ? "" : "bad", 8000);
  } catch (e) { fail("Could not get the file ready to print.")(e); }
  busy();
}
function drawLayers() { for (const p of state.pages) { const s = sheets.get(p.id); if (s) { s.lkey = null; drawLayer(shown(p), s); } } }
function drawLayer(p, s) {
  drawFields(p, s); drawFrame(p, s);
  const key = [mode === "edit" ? 1 : mode === "select" ? 2 : mode === "objects" ? 3 : 0, find.q, find.at, zoom, pageKey(p), selItem, JSON.stringify(p.items.map(({ image, ...r }) => r))].join("|");
  if (s.lkey === key || drag) return;
  s.lkey = key;
  s.layer.replaceChildren(...p.items.map((it) => itemNode(p, it)));
  if (find.hits.length) drawHits(p, s);
  if (mode === "select") textOf(p, 2).then(({ lines: segs }) => {
    if (s.lkey !== key) return;
    // Invisible words on top of the picture of the page, so text can be selected and copied.
    const f = document.createDocumentFragment();
    for (const g of segs) {
      const t = g.text;
      if (!t.trim()) continue;
      const h = g.size * zoom, rad = (g.angle * Math.PI) / 180, up = 0.85 * h;
      meas.font = "100px sans-serif";
      const k = (g.width * zoom) / Math.max(0.01, meas.measureText(t).width * (h / 100));
      const word = el("span", { class: "tl", style: { left: g.x * zoom + Math.sin(rad) * up + "px", top: g.y * zoom - Math.cos(rad) * up + "px", font: `${h}px/1 sans-serif`, transform: `rotate(${g.angle}deg) scaleX(${k})` } }, t);
      word.seg = g;
      f.append(word, el("br"));
    }
    s.layer.prepend(f);
  }).catch(() => {});
  if (mode === "objects") partsOf(p).then(({ list }) => {
    if (s.lkey !== key || mode !== "objects") return;
    if (list.length <= 700) s.layer.prepend(...list.map((b) => el("div", { class: "ob", style: boxStyle(b) })));
    if (state.pages[current]?.id === p.id) tip(list.length ? TIPS.objects : "There is nothing on this page to pick.");
  }).catch((e) => { if (s.lkey === key && state.pages[current]?.id === p.id) tip(plain(e)); });
  if (mode === "edit") {
    textOf(p, 0).then(({ paras: segs }) => {
      if (s.lkey !== key || mode !== "edit") return;
      const f = document.createDocumentFragment();
      for (const g of segs) {
        if (g.now && !g.now.text.trim()) continue;
        f.append(el("div", { class: "seg" + (g.now ? " changed" : ""), title: "Click to change",
          style: { left: g.x * zoom - 2 + "px", top: g.y * zoom + "px", width: g.width * zoom + 4 + "px", height: g.height * zoom + "px", transform: `rotate(${g.angle}deg)` },
          onclick: (e) => { e.stopPropagation(); if (!live) editSeg(p, g); } }));
      }
      s.layer.append(f);
      if (!segs.length && state.pages[current]?.id === p.id) tip("This page has no text to edit. It is probably a scan, or its letters are drawn as shapes. You can still use Add text.");
      else if (state.pages[current]?.id === p.id) tip(TIPS.edit);
    }).catch((e) => { fail("The text on this page could not be read.")(e); });
  }
}
function itemNode(p, it) {
  const n = el("div", { class: "item" + (it.type === "shape" ? " shape k-" + it.kind : "") + (selItem === it.id ? " sel" : ""), style: { left: it.x * zoom + "px", top: it.y * zoom + "px", width: it.w * zoom + "px", height: it.h * zoom + "px", transform: `rotate(${it.angle || 0}deg)` } });
  n.dataset.item = it.id;
  if (it.type === "image") n.append(el("img", { src: images.get(it.key).url, alt: it.label || "Signature", draggable: false }));
  else if (it.type === "shape") n.append(shapeSvg(it, true));
  else n.append(el("div", { class: "t", style: { fontSize: it.size + "px", color: rgb(it.color), fontWeight: it.bold ? 700 : 400, fontStyle: it.italic ? "italic" : "normal", textDecoration: it.underline ? "underline" : "none", textAlign: it.align || "left", width: it.w + "px", transform: `scale(${zoom})` } }, it.text));
  if (it.pts && it.kind !== "pen") { if (selItem === it.id) it.pts.forEach(([x, y], i) => { const d = el("div", { class: "pt", style: { left: x * 100 + "%", top: y * 100 + "%" } }); d.dataset.pt = i; n.append(d); }); }
  else n.append(el("div", { class: "hd" }));
  n.addEventListener("pointerdown", (e) => startDrag(e, p, it, n));
  n.addEventListener("dblclick", () => { if (it.type === "text") editItem(p.id, it.id); });
  return n;
}
const rgb = (c) => `rgb(${c.join(",")})`;
const hex = (c) => "#" + c.map((v) => v.toString(16).padStart(2, "0")).join("");
const unhex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
function findItem(id) { for (const p of state.pages) for (const it of p.items) if (it.id === id) return { p, it }; return null; }
const updateItem = (pid, id, fn) => setPage(pid, (p) => ({ items: p.items.map((i) => (i.id === id ? { ...i, ...fn(i) } : i)) }));

let drag = null;
function startDrag(e, p, it, n) {
  if (mode === "place" || drawing() || e.button) return;
  e.stopPropagation(); e.preventDefault(); viewer.focus({ preventScroll: true });
  if (mode !== "select") setMode("select");
  closePop();
  const size = e.target.classList.contains("hd"), pt = e.target.dataset.pt, shape = it.type === "shape";
  const corners = pt != null && pagePoints(it);
  if (selItem !== it.id) { selItem = it.id; drawLayers(); n = stack.querySelector(`[data-item="${it.id}"]`); }
  const x0 = e.clientX, y0 = e.clientY;
  let next = it, moved = false;
  drag = true;
  const a = ((it.angle || 0) * Math.PI) / 180;
  const move = (ev) => {
    const dx = (ev.clientX - x0) / zoom, dy = (ev.clientY - y0) / zoom;
    if (!moved && Math.hypot(dx, dy) * zoom < 3) return;
    moved = true;
    if (corners) {
      const q = corners.map((c, i) => (i === +pt ? [c[0] + dx, c[1] + dy] : c));
      next = { ...it, ...boxed(q) };
    } else if (size && shape && it.kind !== "stamp") {
      const lx = dx * Math.cos(a) + dy * Math.sin(a), ly = dy * Math.cos(a) - dx * Math.sin(a);
      const w = Math.max(3, it.w + lx), h = Math.max(3, it.h + ly);
      const cx = it.x + it.w / 2 + ((w - it.w) / 2) * Math.cos(a) - ((h - it.h) / 2) * Math.sin(a);
      const cy = it.y + it.h / 2 + ((w - it.w) / 2) * Math.sin(a) + ((h - it.h) / 2) * Math.cos(a);
      next = { ...it, w, h, x: cx - w / 2, y: cy - h / 2 };
    } else if (size) {
      const lx = dx * Math.cos(a) + dy * Math.sin(a);
      const k = Math.max(10 / it.w, 5 / it.h, (it.w + lx) / it.w);
      const w = it.w * k, h = it.h * k;
      // Keep the opposite corner still, also when the item is turned.
      const cx = it.x + it.w / 2 + ((w - it.w) / 2) * Math.cos(a) - ((h - it.h) / 2) * Math.sin(a);
      const cy = it.y + it.h / 2 + ((w - it.w) / 2) * Math.sin(a) + ((h - it.h) / 2) * Math.cos(a);
      next = { ...it, w, h, x: cx - w / 2, y: cy - h / 2, ...(it.type === "text" ? { size: it.size * k } : {}) };
    } else next = { ...it, ...keepOn(p, it, it.x + dx, it.y + dy) };
    if (shape) { const m = itemNode(p, next); n.replaceWith(m); n = m; return; }
    Object.assign(n.style, { left: next.x * zoom + "px", top: next.y * zoom + "px", width: next.w * zoom + "px", height: next.h * zoom + "px" });
    if (it.type === "text" && size) Object.assign(n.querySelector(".t").style, { fontSize: next.size + "px", width: next.w + "px" });
  };
  const up = () => {
    removeEventListener("pointermove", move); removeEventListener("pointerup", up); removeEventListener("pointercancel", up);
    drag = null;
    if (moved) { updateItem(p.id, it.id, () => next); if (size && next.sig) rememberWidth(next.sig, next.w); }
    const f = findItem(it.id); if (f) itemPop(f.p, f.it);
  };
  addEventListener("pointermove", move); addEventListener("pointerup", up); addEventListener("pointercancel", up);
}
// A placed item can hang over an edge a little but never get lost off the page.
const keepOn = (p, it, x, y) => ({ x: Math.min(pw(p) - it.w / 2, Math.max(-it.w / 2, x)), y: Math.min(ph(p) - it.h / 2, Math.max(-it.h / 2, y)) });

/* ---------- small panels next to things ---------- */
let pop = null;
function dropPop() { if (pop) { const f = pop.finish; pop.node.remove(); pop = null; $("#ebar").hidden = true; $("#ebar").replaceChildren(); f && f(); keepSoon(); } }
// While words are typed, their buttons stand in the bar above the page, so nothing on the page is covered.
// Very small or turned words can't be typed over, so for those the box stands in the bar too, and the page shows the result.
function openBar(...kids) { $("#ebar").replaceChildren(...kids); $("#ebar").hidden = false; }
const FACES = { sans: 'Helvetica, Arial, "Liberation Sans", sans-serif', serif: '"Times New Roman", "Liberation Serif", Times, serif', mono: '"Courier New", "Liberation Mono", monospace' };
// The colour of the paper behind a piece of the page: the one most of its dots have.
function paperAt(p, x, y, w, h) {
  const c = sheets.get(p.id)?.base, k = c?.width ? c.width / pw(p) : 0;
  if (!k) return [255, 255, 255];
  const t = el("canvas", { width: 120, height: 40 }), g = t.getContext("2d", { willReadFrequently: true }), n = new Map(); g.imageSmoothingEnabled = false;
  g.fillStyle = "#fff"; g.fillRect(0, 0, 120, 40);
  g.drawImage(c, x * k, y * k, Math.max(1, w * k), Math.max(1, h * k), 0, 0, 120, 40);
  const d = g.getImageData(0, 0, 120, 40).data; let best = 0, top = 0;
  for (let i = 0; i < d.length; i += 4) { const v = (d[i] << 16) | (d[i + 1] << 8) | d[i + 2], m = (n.get(v) || 0) + 1; n.set(v, m); if (m > top) { top = m; best = v; } }
  return [best >> 16, (best >> 8) & 255, best & 255];
}
// Clicking away, changing tools or saving keeps what was typed. Only Cancel and Escape throw it away.
let keeping = Promise.resolve();
// Before saving or printing: false when the open box holds something that can't be written.
async function settled() {
  settle(); await keeping;
  const take = pop?.take && pop.take();
  if (take && !take.sure) try { busy("Checking your text"); await take.check(); busy(); } catch (e) { busy(); toast(`Finish the text you are typing first. ${plain(e)}`, "bad"); return false; }
  closePop(); await keeping;
  return true;
}
function closePop() {
  if (!pop) return;
  const take = pop.take && pop.take();
  dropPop();
  if (!take) return;
  if (take.sure) return take.commit();
  keeping = take.check().then(() => take.commit(), (e) => toast(`Your last change could not be kept. ${plain(e)}`, "bad"));
}
function openPop(p, x, y, below, node, finish, take) {
  closePop();
  pop = { node, finish, take };
  node.addEventListener("pointerdown", (e) => e.stopPropagation());
  stack.append(node);
  placePop(p, x, y, below);
}
function placePop(p, x, y, below) {
  const node = pop.node, s = sheets.get(p.id)?.node;
  if (!s) return;
  const left = s.offsetLeft + x * zoom, top = s.offsetTop + y * zoom;
  const min = viewer.scrollLeft + 8, max = viewer.scrollLeft + viewer.clientWidth - node.offsetWidth - 8;
  node.style.left = Math.max(min, Math.min(max, left)) + "px";
  let ty = top + below * zoom + 10;
  if (ty + node.offsetHeight > viewer.scrollTop + viewer.clientHeight - 8) ty = Math.max(viewer.scrollTop + 8, top - node.offsetHeight - 10);
  node.style.top = ty + "px";
}
function itemPop(p, it) {
  const kids = [];
  if (it.type === "text") kids.push(btn("Edit", () => editItem(p.id, it.id)));
  if (it.type === "shape" && it.kind !== "white") {
    kids.push(...swatches(it.kind === "highlight" ? MARKER : PENS, it.color, (color) => { updateItem(p.id, it.id, () => ({ color })); reopen(); }));
    if (it.kind !== "highlight" && it.kind !== "stamp") kids.push(widths(it.lw, (lw) => { updateItem(p.id, it.id, () => ({ lw })); reopen(); }));
  }
  function reopen() { const f = findItem(it.id); if (f) itemPop(f.p, f.it); }
  if (state.pages.length > 1) kids.push(btn("Put on more pages", () => morePages(p, it)));
  kids.push(btn(it.kind === "white" ? "Bring back" : "Delete", () => removeItem(p.id, it.id), it.kind === "white" ? "" : "danger"));
  openPop(p, it.x, it.y, it.angle % 180 ? it.h / 2 + it.w / 2 : it.h, el("div", { class: "pop" }, ...kids));
}
function removeItem(pid, id) { dropPop(); selItem = null; setPage(pid, (p) => ({ items: p.items.filter((i) => i.id !== id) })); }

function parsePages(str, n) {
  const out = [];
  for (const part of str.split(",").map((s) => s.trim()).filter(Boolean)) {
    const m = part.match(/^(\d+)(?:\s*[-–]\s*(\d+))?$/);
    if (!m) throw new Error(`“${part}” isn't a page number. Write it like 2-5, 8.`);
    const a = +m[1], b = m[2] ? +m[2] : a;
    if (a < 1 || b > n || a > b) throw new Error(`“${part}” doesn't fit. This file has pages 1 to ${n}.`);
    out.push([a, b]);
  }
  if (!out.length) throw new Error("Write at least one page number.");
  return out;
}
async function morePages(p, it) {
  closePop();
  const here = state.pages.indexOf(state.pages.find((q) => q.id === p.id)) + 1;
  const list = await dialog((f, close) => {
    const err = el("p", { class: "err", role: "alert" });
    const i = el("input", { type: "text", value: `1-${state.pages.length}`, "data-focus": "" });
    f.append(el("h2", {}, "Put this on more pages"), el("p", {}, `It goes in the same spot on each page. It is on page ${here} now.`), el("label", { class: "f" }, "Pages", i), err,
      actions(btn("Cancel", () => close()), submit(f, "Add to pages", () => { try { close(parsePages(i.value, state.pages.length)); } catch (e) { err.textContent = e.message; } })));
  });
  if (!list) return;
  let n = 0;
  commit(state.pages.map((q, i) => {
    if (q.id === p.id || !list.some(([a, b]) => i + 1 >= a && i + 1 <= b)) return q;
    n++;
    return { ...q, items: [...q.items, { ...it, id: seqId++, ...keepOn(q, it, (it.x / pw(p)) * pw(q), (it.y / ph(p)) * ph(q)) }] };
  }));
  toast(n ? `Added to ${plural(n, "more page")}.` : "No other pages were in that list.");
}

/* ---------- editing existing text ---------- */
const sameRuns = (r) => { const o = []; for (const [t, f] of r) { if (!t) continue; const l = o.at(-1); if (l && l[1] === f) l[0] += t; else o.push([t, f]); } return o; };
const joinRuns = (r) => r.map((x) => x[0]).join("");
const ALIGNS = [["left", "Align left"], ["center", "Centre"], ["right", "Align right"]];
// The row of formatting buttons. `on` gives the current look, `act` changes it.
function formatBar({ on, act, size, col, justify }) {
  const b = (id, label, tip, ...kid) => el("button", { type: "button", class: "fb f-" + id, title: tip, "aria-label": tip, "aria-pressed": "false", onmousedown: (e) => e.preventDefault(), onclick: () => { act(id); mark(); } }, ...(kid.length ? kid : [label]));
  const set = {
    b: b("b", "B", "Bold (Ctrl+B)"), i: b("i", "I", "Italic (Ctrl+I)"), u: b("u", "U", "Underline (Ctrl+U)"),
    ...Object.fromEntries([...ALIGNS, ...(justify ? [["justify", "Justify"]] : [])].map(([k, t]) => [k, b(k, "", t, icon("al-" + k))])),
    c: b("c", "AA", "ALL CAPS (click again to undo)"), l: b("l", "aa", "all small (click again to undo)"),
  };
  const mark = () => { const s = on(); for (const k in set) set[k].setAttribute("aria-pressed", !!s[k]); };
  const gap = () => el("i", { class: "sep" });
  const node = el("div", { class: "row fmt", role: "toolbar", "aria-label": "Formatting" }, set.b, set.i, set.u, gap(), set.left, set.center, set.right, set.justify, gap(), set.c, set.l, gap(), el("label", { class: "row" }, "Size", size), col);
  return { node, mark };
}

// Letters as they will be printed: "c" shows capitals and "l" small letters, while the typed text is kept.
// Pasted text can carry unseen control letters. They print as nothing, or turn the words around, so they go.
const seenOnly = (t) => t.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, "").replace(/\t/g, "    ");
const cased = (t, f) => { const u = f.includes("c") ? t.toUpperCase() : f.includes("l") ? t.toLowerCase() : t; return u.length === t.length ? u : [...t].map((x) => { const y = f.includes("c") ? x.toUpperCase() : x.toLowerCase(); return y.length === x.length ? y : x; }).join(""); };
const printed = (runs) => sameRuns(runs.map(([t, f]) => [cased(t, f), f.replace(/[cl]/g, "")]));
// Shows size, colour and alignment inside the edit box; pale text gets a dark backing so it stays readable.
function dressBox(box, { size, base, color, align }) {
  const [r, g, b] = color, pale = r * 0.3 + g * 0.6 + b * 0.1 > 190;
  Object.assign(box.style, { textAlign: align, color: rgb(color), caretColor: rgb(color), background: pale ? "#3a474c" : "#fff", fontSize: Math.min(48, Math.max(9, 15 * (size / base || 1))) + "px" });
}

// A small editor that keeps formatting per letter. Runs are [text, flags], flags being b, i, u, c and l.
function richBox(runs, onChange) {
  const box = el("div", { class: "rich", role: "textbox", "aria-multiline": "true", "aria-label": "Text", spellcheck: false });
  box.contentEditable = "plaintext-only";
  if (box.contentEditable !== "plaintext-only") box.contentEditable = "true";
  const has = (f, k) => f.includes(k);
  const draw = (r) => box.replaceChildren(...sameRuns(r).map(([t, f]) => { const n = el("span", { style: { fontWeight: has(f, "b") ? 700 : 400, fontStyle: has(f, "i") ? "italic" : "normal", textDecoration: has(f, "u") ? "underline" : "none", textTransform: has(f, "c") ? "uppercase" : has(f, "l") ? "lowercase" : "none" } }, t); n.dataset.f = f; return n; }));
  const read = () => {
    const out = [];
    (function walk(n, f) {
      for (const c of n.childNodes) {
        if (c.nodeType === 3) out.push([c.data, f ?? out.at(-1)?.[1] ?? runs[0]?.[1] ?? ""]);
        else if (c.tagName === "BR") out.push(["\n", f ?? out.at(-1)?.[1] ?? ""]);
        else walk(c, c.dataset?.f ?? f);
      }
    })(box, null);
    return sameRuns(out);
  };
  const range = () => {
    const s = getSelection();
    if (!s.rangeCount || !box.contains(s.anchorNode)) return last;
    const r = s.getRangeAt(0), at = (n, o) => { const q = document.createRange(); q.selectNodeContents(box); q.setEnd(n, o); return q.toString().length; };
    return (last = [at(r.startContainer, r.startOffset), at(r.endContainer, r.endOffset)]);
  };
  let last = [0, 0];
  const select = (a, z) => {
    last = [a, z];
    const find = (o) => { const w = document.createTreeWalker(box, 4); let n, l = null; while ((n = w.nextNode())) { l = n; if (o <= n.length) return [n, o]; o -= n.length; } return l ? [l, l.length] : [box, 0]; };
    const r = document.createRange(); r.setStart(...find(a)); r.setEnd(...find(z));
    const s = getSelection(); s.removeAllRanges(); s.addRange(r);
  };
  const cells = () => read().flatMap(([t, f]) => t.split("").map((c) => [c, f]));
  // Nothing selected means the whole text.
  const target = (n) => { const [a, z] = range(); return a === z ? [0, n] : [a, z]; };
  const past = [], next = [];
  let seen = sameRuns(runs);
  const note = () => { const now = read(); if (JSON.stringify(now) === JSON.stringify(seen)) return; past.push(seen); next.length = 0; seen = now; };
  const change = (fn) => {
    const c = cells(), [a, z] = target(c.length), keep = range();
    draw(fn(c, a, z)); select(...keep); note(); onChange();
  };
  const step = (from, to) => { if (!from.length) return; to.push(seen); seen = from.pop(); draw(seen); const n = joinRuns(seen).length; select(n, n); onChange(); };
  box.addEventListener("input", () => { note(); onChange(); });
  box.addEventListener("keydown", (e) => {
    const c = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
    if (c && "biu".includes(k) && k.length === 1) { e.preventDefault(); api.toggle(k); }
    if (c && k === "z") { e.preventDefault(); e.shiftKey ? step(next, past) : step(past, next); }
    if (c && k === "y") { e.preventDefault(); step(next, past); }
  });
  const api = {
    box, read, select, range,
    text: () => joinRuns(read()),
    state() { const c = cells(), [a, z] = target(c.length), part = c.slice(a, z).filter((x) => x[0].trim()); return Object.fromEntries(["b", "i", "u", "c", "l"].map((k) => [k, part.length > 0 && part.every((x) => has(x[1], k))])); },
    toggle(k) { const on = api.state()[k]; change((c, a, z) => c.map(([t, f], i) => [t, i < a || i >= z ? f : ["b", "i", "u", "c", "l"].filter((q) => (q === k ? !on : (k === "c" && q === "l") || (k === "l" && q === "c") ? false : has(f, q))).join("")])); },
  };
  draw(runs);
  return api;
}

function editSeg(p, g, words) {
  const e = g.now, here = Math.abs(g.angle) < 1 && g.size * zoom >= 10;
  const start = e ? e.raw || e.runs || [[e.text, g.runs[0]?.[1] || ""]] : g.runs;
  let align = e?.align || g.align;
  const round = (v) => Math.round(v * 10) / 10;
  const size = el("input", { type: "number", min: 1, max: 400, step: 0.5, value: round(e?.size || g.size), "aria-label": "Size" });
  const col = el("input", { type: "color", value: hex(e?.color || g.color), "aria-label": "Colour" });
  const err = el("div", { class: "err", role: "alert", hidden: true });
  const rich = richBox(start, () => { bar.mark(); look(); });
  const bar = formatBar({
    size, col, justify: true,
    on: () => ({ ...rich.state(), [align]: true }),
    act: (k) => { if (k.length === 1) rich.toggle(k); else { align = k; look(); } rich.box.focus({ preventScroll: true }); },
  });
  // Lays the box exactly over the words on the page, in the same size and nearly the same letters.
  const face = FACES[g.family] || FACES.sans, paper = here ? paperAt(p, g.x, g.y, g.width, g.height) : null;
  meas.font = `${g.runs[0]?.[1].includes("i") ? "italic " : ""}${g.runs[0]?.[1].includes("b") ? 700 : 400} 100px ${face}`;
  // Spread lines tell nothing about the letters themselves.
  const wide0 = meas.measureText(g.line.text), tight = g.align === "justify" ? 0 : Math.max(-0.06, Math.min(0.06, (g.line.width / g.size - wide0.width / 100) / Math.max(1, g.line.text.length)));
  const up = wide0.fontBoundingBoxAscent / 100 || 0.9, low = wide0.fontBoundingBoxDescent / 100 || 0.22;
  const dress = (now = g) => {
    const color = unhex(col.value), z = (+size.value || g.size) * zoom, lead = Math.max(1, g.lead / g.size);
    if (!here) return dressBox(rich.box, { size: +size.value, base: g.size, color, align });
    const off = (0.92 - (lead - up - low) / 2 - up) * z, s = sheets.get(p.id)?.node;
    Object.assign(rich.box.style, { textAlign: align, color: rgb(color), caretColor: rgb(color), background: rgb(paper), fontFamily: face, fontSize: z + "px", lineHeight: lead * z + "px", letterSpacing: tight * z + "px",
      paddingTop: Math.max(0, off) + "px", textIndent: g.lines > 1 ? g.indent * zoom + "px" : "0", minWidth: Math.max(now.width, now === g ? 0 : 4) * zoom + "px", minHeight: now.height * zoom + "px", maxWidth: Math.max(g.room, g.width) * zoom + 3 + "px", width: g.lines > 1 ? g.room * zoom + 3 + "px" : "max-content" });
    if (s) Object.assign(node.style, { left: s.offsetLeft + now.x * zoom + "px", top: s.offsetTop + now.y * zoom + Math.min(0, off) + "px" });
  };
  let working = false, warned = null;
  const draft = (gone) => {
    let raw = gone ? [] : sameRuns(rich.read().map(([t, f]) => [seenOnly(t), f]));
    if (raw.length) { const l = raw.at(-1); l[0] = l[0].replace(/\s+$/, ""); raw = sameRuns(raw); }
    const runs = printed(raw), text = joinRuns(runs);
    const edit = { text, runs, raw };
    const sz = +size.value;
    if (sz > 0 && sz !== round(g.size)) edit.size = sz;
    if (col.value !== hex(g.color)) edit.color = unhex(col.value);
    if (align !== g.align) edit.align = align;
    const same = text === g.text && !edit.size && !edit.color && !edit.align && JSON.stringify(runs) === JSON.stringify(sameRuns(g.runs));
    const was = state.pages.find((q) => q.id === p.id).edits;
    let edits = was["#"] ? { "~": was } : { ...was }; // words go on top of what was moved before
    if (same) delete edits[g.id]; else edits[g.id] = edit;
    if (edits["~"] && Object.keys(edits).length === 1) edits = edits["~"];
    return { edit, edits, same };
  };
  // Redraw the page shortly after each change, so it shows what Apply will give.
  let timer, turn = 0, open = true, passed = "", seen = g;
  const look = () => {
    dress(seen);
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const me = ++turn, { edits } = draft();
      const late = () => !open || working || me !== turn;
      try {
        await call("checkEdit", { src: p.src, index: p.index, edits }, { pri: 0, stale: late });
        if (late()) return;
        err.hidden = true; warned = null; passed = JSON.stringify(edits); keepSoon();
        setLive({ id: p.id, edits });
        const now = (await textOf({ ...p, edits }, 0)).paras.find((q) => q.id === g.id);
        if (!late() && now) dress((seen = now));
      } catch (x) { if (!late()) { err.hidden = false; err.textContent = x.message; } }
    }, 160);
  };
  size.addEventListener("input", look); col.addEventListener("input", look);
  const apply = async (gone) => {
    if (working) return;
    const { edit, edits, same } = draft(gone);
    if (same && !e) return dropPop();
    working = true;
    try {
      const chk = await call("checkEdit", { src: p.src, index: p.index, edits }, { pri: 0 });
      if (chk.full && !same && warned !== JSON.stringify(edit)) {
        warned = JSON.stringify(edit); working = false; err.hidden = false;
        err.textContent = "There isn't enough empty space below for this, so it would overlap. Shorten it or use a smaller size, or press Apply again to keep it anyway.";
        return;
      }
      dropPop();
      setPage(p.id, () => ({ edits }));
      if (chk.swapped && !same) toast("This PDF doesn't include every letter or style you used, so a close matching font fills in.", "", 7000);
    } catch (x) { working = false; err.hidden = false; err.textContent = x.message; }
  };
  rich.box.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && !ev.shiftKey) { ev.preventDefault(); apply(); }
    if (ev.key === "Escape") { ev.stopPropagation(); dropPop(); }
  });
  const watch = () => { if (document.activeElement === rich.box) bar.mark(); };
  document.addEventListener("selectionchange", watch);
  const node = el("div", { class: here ? "onpage" : "", hidden: !here }, here ? rich.box : "");
  openPop(p, g.x, g.y, 0, node, () => { open = false; clearTimeout(timer); document.removeEventListener("selectionchange", watch); setLive(null); }, () => {
    const { edits, same } = draft();
    if (JSON.stringify(edits) === JSON.stringify(state.pages.find((q) => q.id === p.id)?.edits ?? edits) || (same && !e)) return null;
    return { sure: passed === JSON.stringify(edits), check: () => call("checkEdit", { src: p.src, index: p.index, edits }, { pri: 0 }), commit: () => setPage(p.id, () => ({ edits })), pages: () => state.pages.map((q) => (q.id === p.id ? { ...q, edits } : q)) };
  });
  openBar(el("div", { class: "row" }, bar.node, el("small", { class: "grow" }, "Select words to format only those. Shift+Enter starts a new line."),
    btn("Remove", () => apply(true), "danger"), btn("Cancel", dropPop), btn("Apply", () => apply(), "primary")), here ? "" : rich.box, err);
  const turn0 = (g.angle * Math.PI) / 180, ys = [0, g.width * Math.sin(turn0), g.height * Math.cos(turn0), g.width * Math.sin(turn0) + g.height * Math.cos(turn0)];
  pop.reveal = [p.id, g.y + Math.min(...ys), g.y + Math.max(...ys)];
  pop.again = () => dress(seen); dress();
  rich.box.focus({ preventScroll: true });
  const n = g.lines > 1 || e ? joinRuns(start).length : 0;
  rich.select(n, joinRuns(start).length);
  const i = words ? joinRuns(start).indexOf(words) : -1; if (i >= 0) rich.select(i, i + words.length);
  bar.mark();
}

/* ---------- moving, resizing and deleting what is already on the page ---------- */
const KINDS = { image: "Picture", text: "Text", note: "Comment", mixed: "Several parts" };
let thing = null; // what is chosen: {pid, r: numbers of its parts, box, kind, turn, base, key, hole, up}
let hover = null, lastDown = { t: 0 }, lastNudge = 0;
const ask = (op, p, more, pri = 0) => call(op, { src: p.src, index: p.index, rot: p.rot, edits: p.edits, forms: state.forms[p.src], ...more }, { pri });
const partsCache = new Map();
function partsOf(p) {
  const k = pageKey(p);
  if (!partsCache.has(k)) { const job = ask("objects", p); job.catch(() => partsCache.delete(k)); partsCache.set(k, job); if (partsCache.size > 30) partsCache.delete(partsCache.keys().next().value); }
  return partsCache.get(k);
}
const boxStyle = (b) => ({ left: b[0] * zoom + "px", top: b[1] * zoom + "px", width: (b[2] - b[0]) * zoom + "px", height: (b[3] - b[1]) * zoom + "px" });
const pageNow = (id) => state.pages.find((q) => q.id === id);
// The numbers of the parts hold as long as the page below the moves stays the same.
const below = (edits) => JSON.stringify(edits["#"] ? edits["~"] || {} : edits);
// One more move (or 0: away) on top of what was done to a page.
function reshape(cur, r, m) {
  const ops = [...(cur["#"] || [])], base = cur["#"] ? cur["~"] : Object.keys(cur).length ? cur : null, last = ops.at(-1);
  if (last?.r === r && last.m) { ops.pop(); if (m) m = cat(last.m, m); }
  if (m) m = m.map((v, i) => +v.toFixed(i < 4 ? 7 : 4));
  if (!m || m.some((v, i) => Math.abs(v - (i === 0 || i === 3 ? 1 : 0)) > 1e-5)) ops.push({ r, m });
  return ops.length ? { ...(base ? { "~": base } : {}), "#": ops } : base || {};
}
function letGo() {
  hover = null; for (const n of stack.querySelectorAll(".over,.frame,.lasso")) n.remove();
  if (thing && !thing.held) { thing.hole?.remove(); thing.up?.remove(); }
  thing = null;
}
function hold(p, q) {
  letGo(); if (!q) return;
  thing = { ...q, pid: p.id, base: below(p.edits), key: JSON.stringify(p.edits) };
  const s = sheets.get(p.id); if (s) drawFrame(p, s);
  carry(p);
}
// Two pictures for moving: the page without the thing, and the thing alone.
async function carry(p) {
  const t = thing, pad = 3, W = pw(p), H = ph(p), b = [Math.max(0, t.box[0] - pad), Math.max(0, t.box[1] - pad), Math.min(W, t.box[2] + pad), Math.min(H, t.box[3] + pad)];
  if (b[2] <= b[0] || b[3] <= b[1]) return;
  const scale = Math.min(zoom * Math.min(2, devicePixelRatio || 1), Math.sqrt(MAXPX / ((b[2] - b[0]) * (b[3] - b[1])))), clip = [Math.floor(b[0] * scale), Math.floor(b[1] * scale), Math.ceil(b[2] * scale), Math.ceil(b[3] * scale)];
  const make = (r, cls) => { const x = clip[0] / scale * zoom, y = clip[1] / scale * zoom, n = el("canvas", { class: cls, style: { left: x + "px", top: y + "px", width: r.width / scale * zoom + "px", height: r.height / scale * zoom + "px", transformOrigin: `${-x}px ${-y}px` } }); put(n, r); return n; };
  try {
    const [up, hole] = await Promise.all([ask("lift", p, { r: t.r, scale, clip }), ask("render", { ...p, edits: reshape(p.edits, t.r, 0) }, { scale, clip })]);
    if (thing !== t || t.held || JSON.stringify(pageNow(p.id)?.edits) !== t.key) return;
    t.hole?.remove(); t.up?.remove(); t.hole = make(hole, "hole"); t.up = make(up, "up"); t.at = zoom;
    if (t.M) showMove(p, t.M);
  } catch (e) { console.warn(e); } // without them only the frame moves
}
// The new page is drawn: the carried picture can go.
function landed(s) { for (const n of s.node.querySelectorAll(".held")) n.remove(); }
function drawFrame(p, s) {
  s.node.querySelector(".frame")?.remove();
  const t = thing; if (!t || t.pid !== p.id || t.M) return;
  if (t.key !== JSON.stringify(p.edits)) follow(p); // draws it once more when its place is known
  else if (t.at && t.at !== zoom) { t.hole.remove(); t.up.remove(); t.hole = t.up = null; t.at = 0; carry(p); }
  if (thing === t) s.node.append(frameNode(t.box));
}
function frameNode(b) {
  const w = b[2] - b[0], h = b[3] - b[1], n = el("div", { class: "frame", style: boxStyle(b) });
  // Small things keep their middle free to grab: fewer handles, and those a little outside.
  const W = w * zoom, H = h * zoom, flat = H < 6, thin = W < 6, out = Math.min(W, H) < 30 ? 6 : 0;
  for (const y of [0, 0.5, 1]) for (const x of [0, 0.5, 1]) {
    const mx = x === 0.5, my = y === 0.5;
    if (flat && thin ? !(x === 1 && y === 1) : flat ? !my || mx : thin ? !mx || my : (mx && my) || ((mx || my) && Math.min(W, H) < 40)) continue;
    const d = el("i", { style: { left: `calc(${x * 100}% + ${(x - 0.5) * 2 * out}px)`, top: `calc(${y * 100}% + ${(y - 0.5) * 2 * out}px)`, cursor: x === 0.5 ? "ns-resize" : y === 0.5 ? "ew-resize" : x === y ? "nwse-resize" : "nesw-resize" } }); d.dataset.h = x + " " + y; n.append(d);
  }
  return n;
}
// After a change or an undo: the same parts, where they are now.
async function follow(p) {
  const t = thing, key = JSON.stringify(p.edits); t.key = key;
  if (t.base !== below(p.edits)) return letGo();
  if (!t.held) { t.hole?.remove(); t.up?.remove(); } t.hole = t.up = null; t.at = 0;
  const q = await ask("boxOf", p, { r: t.r }).catch(() => null);
  if (thing !== t || t.key !== key) return;
  if (!q) return letGo();
  Object.assign(t, q, { held: false });
  const s = sheets.get(p.id); if (s) drawFrame(p, s);
  if (!drag) carry(p);
}
function showMove(p, M) {
  const s = sheets.get(p.id), t = thing; if (!s || !t) return;
  t.M = M;
  const f = s.node.querySelector(".frame"); if (f) Object.assign(f.style, boxStyle(reachOf(M, t.box)));
  if (!t.up) return;
  if (!t.up.isConnected) s.node.append(t.hole, t.up);
  t.up.style.transform = `matrix(${M.slice(0, 4).join()},${M[4] * zoom},${M[5] * zoom})`;
}
// Puts the move into the page. M is as seen on the screen; the page keeps it as if it weren't turned.
function moveThing(M) {
  const t = thing, p = pageNow(t.pid);
  const m = cat(cat(t.turn, M), inv(t.turn)), edits = reshape(p.edits, t.r, m);
  t.M = null; t.box = reachOf(M, t.box);
  if (t.up?.isConnected) { t.held = true; for (const n of [t.hole, t.up]) n.classList.add("held"); }
  commit(state.pages.map((q) => (q.id === t.pid ? { ...q, edits } : onTwin(t, q, m))));
}
function removeThing() { const t = thing; closePop(); letGo(); commit(state.pages.map((q) => (q.id === t.pid ? { ...q, edits: reshape(q.edits, t.r, 0) } : onTwin(t, q, 0)))); }
// The same change for the same thing on another page, if it was asked for.
function onTwin(t, q, m) { const w = t.twins?.get(q.id); return w && w.base === below(q.edits) ? { ...q, edits: reshape(q.edits, w.r, m) } : q; }
// Looks for the thing on the other pages. From then on a change happens on all of them.
async function findTwins() {
  const t = thing, p = pageNow(t.pid), found = new Map(), others = state.pages.filter((q) => q.id !== p.id), now = state; let like = null;
  closePop(); busy("Looking at the other pages");
  try {
    like = await ask("checkTwin", p, { r: t.r });
    let n = 0;
    if (like) for (const q of others) {
      busy(`Looking at the other pages: ${++n} of ${others.length}`);
      const r = await ask("checkTwin", q, { like }).catch((e) => { if (e.message === STOPPED.user) throw e; return null; });
      if (r) found.set(q.id, { r, base: below(q.edits) });
    }
  } catch (e) { if (e.message !== STOPPED.user) toast(plain(e), "bad"); return; } finally { busy(); }
  if (thing !== t || state !== now) return;
  if (!found.size) { toast("It isn't in the same place on any other page."); return thingPop(); }
  t.twins = found;
  if (like.m) commit(state.pages.map((q) => (q.id === p.id ? q : onTwin(t, q, like.m))));
  toast(`Found on ${plural(found.size, "other page")}. ${like.m ? "They now match this page, and what" : "What"} you do next happens on all ${found.size + 1}.`);
  thingPop();
}
// From a block of text to its words.
async function editWords(p, x, y) {
  closePop(); setMode("edit");
  const { paras } = await textOf(pageNow(p.id), 0).catch(() => ({ paras: [] }));
  if (mode !== "edit" || pop || pageNow(p.id)?.src !== p.src) return;
  const off = (g) => Math.max(0, g.x - x, x - g.x - g.width) + Math.max(0, g.y - y, y - g.y - g.height), best = paras.filter((g) => !g.now || g.now.text.trim()).sort((a, b) => off(a) - off(b))[0];
  if (best && off(best) < 20) editSeg(pageNow(p.id), best);
}
function nudge(dx, dy) {
  closePop(); const t = thing, again = Date.now() - lastNudge < 900 && t.nudged === past.length;
  moveThing(keepNear(pageNow(t.pid), t.box, dx, dy));
  if (again) past.pop(); // a row of arrow presses is one step to undo
  lastNudge = Date.now(); t.nudged = past.length;
}
// A corner of it always stays on the page, so it can't get lost.
function keepNear(p, b, dx, dy) {
  const k = (lo, hi, size, d) => { const m = Math.min(12, hi - lo); return Math.max(m - hi, Math.min(size - m - lo, d)); };
  return [1, 0, 0, 1, k(b[0], b[2], pw(p), dx), k(b[1], b[3], ph(p), dy)];
}
function thingPop() {
  const t = thing; if (!t) return;
  const p = pageNow(t.pid), kids = [el("small", {}, (KINDS[t.kind] || "Drawing") + (t.twins ? ` on ${t.twins.size + 1} pages` : ""))], b = t.box, cx = (b[0] + b[2]) / 2, cy = (b[1] + b[3]) / 2;
  if (t.kind === "text" && !t.twins) kids.push(btn("Edit text", () => editWords(p, cx, cy)));
  if (!t.note) kids.push(btn("Turn", () => { closePop(); moveThing([0, 1, -1, 0, cx + cy, cy - cx]); thingPop(); }));
  if (!t.note && !t.twins && state.pages.length > 1) kids.push(btn("Same on other pages", findTwins));
  if (t.twins) kids.push(btn("Only this page", () => { t.twins = null; thingPop(); }));
  kids.push(btn(t.twins ? "Delete on all" : "Delete", removeThing, "danger"));
  openPop(p, b[0], b[1], b[3] - b[1], el("div", { class: "pop" }, ...kids));
}
function fieldAt(p, x, y) {
  const r = ((p.rot % 360) + 360) % 360, [u, v] = r === 90 ? [y, p.h - x] : r === 180 ? [p.w - x, p.h - y] : r === 270 ? [p.w - y, x] : [x, y];
  return fieldsOn(p).some((f) => within(f.rect, u, v));
}
const within = (b, x, y, d = 0) => x >= b[0] - d && x <= b[2] + d && y >= b[1] - d && y <= b[3] + d;
function grab(e, p, sheet, x, y) {
  const mine = thing?.pid === p.id ? thing : null, h = mine && e.target.dataset?.h, add = e.shiftKey || e.ctrlKey || e.metaKey;
  const deep = e.timeStamp - lastDown.t < 450 && Math.hypot(e.clientX - lastDown.x, e.clientY - lastDown.y) < 6;
  lastDown = { t: e.timeStamp, x: e.clientX, y: e.clientY };
  if (thing && !mine) letGo();
  hover = null; sheet.querySelector(".over")?.remove();
  let how = h ? "size" : mine && !add && within(mine.box, x, y, 3 / zoom) ? "move" : "", down = true, moved = false, last = e, box = null, M = null;
  drag = true;
  const spot = (ev) => { const r = sheet.getBoundingClientRect(); return [(ev.clientX - r.left) / zoom, (ev.clientY - r.top) / zoom]; };
  const look = (more) => ask("pick", p, { x, y, tol: 4 / zoom, ...more }, -1).catch((er) => { toast(plain(er), "bad"); return null; });
  const move = (ev) => {
    last = ev;
    const [qx, qy] = spot(ev), dx = qx - x, dy = qy - y;
    if (!how || (!moved && Math.hypot(dx, dy) * zoom < 3)) return;
    moved = true;
    if (how === "box") {
      box = [Math.min(x, qx), Math.min(y, qy), Math.max(x, qx), Math.max(y, qy)];
      const n = sheet.querySelector(".lasso") || el("div", { class: "lasso" }); if (!n.isConnected) sheet.append(n);
      return Object.assign(n.style, boxStyle(box));
    }
    const b = thing.box, w = b[2] - b[0], t = b[3] - b[1];
    if (how === "move") M = keepNear(p, b, ev.shiftKey && Math.abs(dx) < Math.abs(dy) ? 0 : dx, ev.shiftKey && Math.abs(dx) >= Math.abs(dy) ? 0 : dy);
    else {
      const [hx, hy] = h.split(" ").map(Number), one = (at, size, d) => (at === 0.5 || size < 0.5 ? 1 : Math.max(Math.min(1, 4 / size), (size + (at ? d : -d)) / size));
      let sx = one(hx, w, dx), sy = one(hy, t, dy);
      // A corner keeps the shape; with Shift it stretches freely.
      if (hx !== 0.5 && hy !== 0.5 && !ev.shiftKey) sx = sy = w < 0.5 ? sy : t < 0.5 ? sx : (sx * w * w + sy * t * t) / (w * w + t * t);
      const ax = hx ? b[0] : b[2], ay = hy ? b[1] : b[3];
      M = [sx, 0, 0, sy, ax * (1 - sx), ay * (1 - sy)];
    }
    showMove(p, M);
  };
  const up = async (ev) => {
    if (!down) return;
    last = ev; down = false; drag = null;
    removeEventListener("pointermove", move); removeEventListener("pointerup", up); removeEventListener("pointercancel", up);
    sheet.querySelector(".lasso")?.remove();
    if (ev.type === "pointercancel") { if (thing?.M) { thing.M = null; thing.hole?.remove(); thing.up?.remove(); drawLayers(); } return; }
    if (how === "box" && moved) { const q = await ask("pickIn", p, { box }).catch(() => null); if (mode !== "objects" || drag) return; hold(p, q); return thingPop(); }
    if ((how === "move" || how === "size") && moved) { moveThing(M); return thingPop(); }
    // A click inside the frame can mean something smaller in there, and a double click one single part.
    if (how === "move" && mine && deep && mine.kind === "text") return editWords(p, x, y);
    if (how === "move" && mine) { const q = await look({ deep }); if (mode !== "objects" || drag || thing !== mine) return; if (q && q.r !== mine.r) hold(p, q); }
    fixed(how === "move");
    // Text that was picked while the button was still down.
    if (how === "move" && deep && thing?.kind === "text") return editWords(p, x, y);
    if (how) thingPop();
  };
  const fixed = (q) => { if (fieldAt(p, x, y)) toast(q ? "The form field here can't be moved, only what is drawn behind it." : "Form fields can't be moved. To fill one in, click Done first."); };
  const far = () => Math.hypot(last.clientX - e.clientX, last.clientY - e.clientY) >= 3;
  addEventListener("pointermove", move); addEventListener("pointerup", up); addEventListener("pointercancel", up);
  if (how) return;
  look({}).then(async (q) => {
    if (mode !== "objects" || pageNow(p.id) !== p) return;
    if (add && mine && thing === mine) {
      if (q) {
        const all = new Set(), more = []; each(mine.r, (i) => all.add(i)); each(q.r, (i) => more.push(i));
        const off = more.every((i) => all.has(i)); for (const i of more) off ? all.delete(i) : all.add(i);
        q = all.size ? await ask("boxOf", p, { r: pack(all) }).catch(() => null) : null;
        if (mode !== "objects" || thing !== mine) return;
        hold(p, q); if (!down) thingPop();
      }
      return;
    }
    if (deep && q?.kind === "text" && !down && !far()) return editWords(p, x, y);
    if (!down && !far()) fixed(q);
    if (deep && q && !down && !far()) q = (await look({ deep })) || q;
    if (mode !== "objects" || pageNow(p.id) !== p) return;
    hold(p, q);
    if (!down && (!far() || last.type === "pointercancel")) return thingPop();
    how = q ? "move" : "box"; move(last);
    if (!down) { down = true; up(last); } // let go before it was known what is there
  });
}
// Shows what a click would take.
let looking = false, nextLook = null;
viewer.addEventListener("pointermove", (e) => {
  if (mode !== "objects" || e.buttons || e.pointerType === "touch") return;
  nextLook = e; if (looking) return;
  looking = true;
  (async () => {
    while (nextLook) {
      const ev = nextLook, sh = ev.target.closest?.(".sheet"), p = sh && pageNow(+sh.dataset.page); nextLook = null;
      const show = (q) => {
        if (hover?.r === q?.r && hover?.pid === p?.id && (!q || stack.querySelector(".over"))) return;
        for (const n of stack.querySelectorAll(".over")) n.remove();
        hover = q && { r: q.r, pid: p.id }; if (q) sh.append(el("div", { class: "over", style: boxStyle(q.box) }));
      };
      if (!p || ev.target.closest(".item,.frame,.pop")) { show(null); continue; }
      const r = sh.getBoundingClientRect(), q = await ask("pick", p, { x: (ev.clientX - r.left) / zoom, y: (ev.clientY - r.top) / zoom, tol: 4 / zoom }).catch(() => null);
      if (mode !== "objects" || drag || !sh.isConnected || pageNow(p.id) !== p) { hover = null; continue; }
      show(thing?.pid === p.id && q?.r === thing.r ? null : q);
    }
  })().finally(() => { looking = false; });
});

/* ---------- added text ---------- */
const meas = document.createElement("canvas").getContext("2d");
function measure(text, size, bold, italic) {
  meas.font = `${italic ? "italic " : ""}${bold ? 700 : 400} 100px Helvetica, Arial, "Liberation Sans", sans-serif`;
  const lines = text.split("\n");
  return { w: Math.max(4, ...lines.map((l) => meas.measureText(l).width * (size / 100))), h: lines.length * size * 1.2 };
}
const textStyle = like({ size: 12, color: [0, 0, 0], bold: false, italic: false, underline: false, align: "left", case: "" }, load("pd-text", {}));
function load(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } }
// Only takes a remembered setting when it is the kind of value it should be.
function like(d, v) {
  if (!v || typeof v !== "object") return d;
  const fits = (a, b) => typeof a === typeof b && Array.isArray(a) === Array.isArray(b) && (!Array.isArray(a) || (a.length === b.length && b.every((x) => x >= 0 && x <= 255))) && (typeof b !== "number" || (b > 0 && b < 1000));
  return Object.fromEntries(Object.entries(d).map(([k, a]) => [k, fits(a, v[k]) ? v[k] : a]));
}
function store(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch { return false; } }

function textPop(p, x, y, it) {
  const st = it || textStyle, here = !it?.angle && st.size * zoom >= 10;
  const area = el("textarea", { rows: 2, value: it ? it.text : "", placeholder: "Type here", "aria-label": "Text", spellcheck: false });
  const size = el("input", { type: "number", min: 4, max: 400, step: 0.5, value: Math.round(st.size * 10) / 10, "aria-label": "Size" });
  const col = el("input", { type: "color", value: hex(st.color), "aria-label": "Colour" });
  const look = { b: !!st.bold, i: !!st.italic, u: !!st.underline, c: st.case === "c", l: st.case === "l", align: st.align || "left" };
  if (it?.raw) area.value = it.raw;
  const draft = () => {
    const raw = seenOnly(area.value).replace(/\s+$/, ""), kase = look.c ? "c" : look.l ? "l" : "", text = cased(raw, kase);
    const s = { size: Math.max(4, +size.value || 12), color: unhex(col.value), bold: look.b, italic: look.i, underline: look.u, case: kase, align: look.align };
    return { text, raw, s, m: measure(text || " ", s.size, s.bold, s.italic) };
  };
  let tested;
  const test = () => call("checkText", { text: draft().text }, { pri: 0 }).then(() => { err.hidden = true; }, (e) => { err.hidden = false; err.textContent = e.message; });
  // The text appears on the page while it is being typed.
  let ghost = null;
  const show = () => {
    const { text, s, m } = draft();
    Object.assign(area.style, { fontWeight: look.b ? 700 : 400, fontStyle: look.i ? "italic" : "normal", textDecoration: look.u ? "underline" : "none", textTransform: look.c ? "uppercase" : look.l ? "lowercase" : "none" });
    const sheet = sheets.get(p.id);
    if (!here) dressBox(area, { size: s.size, base: 12, color: s.color, align: s.align });
    ghost?.remove();
    if (!pop || !sheet) return;
    const old = it && sheet.node.querySelector(`[data-item="${it.id}"]`); if (old) old.style.visibility = "hidden";
    const g = { ...(it || { type: "text", angle: 0, x, y: y - s.size * 0.6 }), id: -1, text, ...s, ...m };
    if (here) { // the box is the text: same place, same letters
      const z = s.size * zoom, empty = area.value ? 0 : measure("Type here", s.size, s.bold, s.italic).w;
      Object.assign(area.style, { font: `${look.i ? "italic " : ""}${look.b ? 700 : 400} ${z}px/1.2 ${FACES.sans}`, color: rgb(s.color), caretColor: rgb(s.color), textAlign: s.align, width: Math.max(m.w, empty) * zoom + 3 + "px", height: Math.max(1, area.value.split("\n").length) * z * 1.2 + 1 + "px" });
      Object.assign(pop.node.style, { left: sheet.node.offsetLeft + g.x * zoom + "px", top: sheet.node.offsetTop + g.y * zoom + "px" });
      return;
    }
    ghost = itemNode(p, g); ghost.classList.remove("sel"); ghost.style.pointerEvents = "none"; sheet.node.append(ghost);
  };
  const act = (k) => {
    if (k.length === 1) { look[k] = !look[k]; if (k === "c") look.l = false; if (k === "l") look.c = false; } else look.align = k;
    show(); area.focus({ preventScroll: true });
  };
  const bar = formatBar({ size, col, act, on: () => ({ ...look, [look.align]: true }) });
  bar.mark();
  for (const n of [area, size, col]) n.addEventListener("input", () => { show(); keepSoon(); clearTimeout(tested); tested = setTimeout(test, 250); });
  const err = el("div", { class: "err", role: "alert", hidden: true });
  const apply = async () => {
    const { text, raw, s, m } = draft();
    if (!text) { if (it) removeItem(p.id, it.id); else dropPop(); return; }
    try { await call("checkText", { text }, { pri: 0 }); } catch (e) { err.hidden = false; err.textContent = e.message; return; }
    Object.assign(textStyle, s); store("pd-text", textStyle);
    dropPop();
    if (it) { updateItem(p.id, it.id, () => ({ text, raw, ...s, ...m })); }
    else { const n = { id: seqId++, type: "text", angle: 0, x, y: y - s.size * 0.6, text, raw, ...s, ...m }; addItem(p.id, n); }
  };
  area.onkeydown = (e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); apply(); } if (e.key === "Escape") { e.stopPropagation(); dropPop(); } if ((e.ctrlKey || e.metaKey) && ["b", "i", "u"].includes(e.key.toLowerCase())) { e.preventDefault(); act(e.key.toLowerCase()); bar.mark(); } };
  openPop(p, x, y, 0, el("div", { class: here ? "onpage" : "", hidden: !here }, here ? area : ""), () => { ghost?.remove(); ghost = null; drawLayers(); }, () => {
    const { text, raw, s, m } = draft(), was = it && findItem(it.id)?.it;
    if (!text || (was && was.text === text && Object.keys(s).every((k) => JSON.stringify(s[k] || "") === JSON.stringify(was[k] || "")))) return null;
    const n = { ...(was || { id: seqId++, type: "text", angle: 0, x, y: y - s.size * 0.6 }), text, raw, ...s, ...m };
    const pages = () => state.pages.map((q) => (q.id !== p.id ? q : { ...q, items: was ? q.items.map((k) => (k.id === was.id ? n : k)) : [...q.items, n] }));
    return { check: () => call("checkText", { text }, { pri: 0 }), commit: () => commit(pages()), pages };
  });
  openBar(el("div", { class: "row" }, bar.node, el("small", { class: "grow" }, it ? "Ctrl+Enter keeps it" : "Ctrl+Enter adds it"), btn("Cancel", dropPop), btn(it ? "Apply" : "Add", apply, "primary")), here ? "" : area, err);
  pop.reveal = [p.id, it ? it.y : y - st.size, it ? it.y + it.h : y + st.size]; pop.again = show; show(); area.focus({ preventScroll: true });
}
function editItem(pid, id) { const f = findItem(id); if (f) textPop(f.p, f.it.x, f.it.y, f.it); }
function addItem(pid, it) { setMode("select"); selItem = it.id; setPage(pid, (p) => ({ items: [...p.items, it] })); }

addEventListener("pointerup", (e) => { if (!e.button && mode === "select" && view === "viewer" && !$("#dlg").open && !pop?.node.contains(e.target) && !e.target.closest?.(".rail,.top,.side,.ebar")) setTimeout(offerWords); });
viewer.addEventListener("pointerdown", (e) => {
  if (chosen) { chosen = null; if (mode === "mark") side(); }
  if (e.button || pop?.node.contains(e.target)) return;
  const sh = e.target.closest(".sheet");
  // Words that can't be written yet stay in their box, with the reason, instead of being lost.
  if (pop?.take && $("#ebar .err:not([hidden])") && pop.take()) return;
  const hadPop = !!pop; closePop();
  if (sh) {
    const p = state.pages.find((q) => q.id === +sh.dataset.page), r = sh.getBoundingClientRect();
    const x = (e.clientX - r.left) / zoom, y = (e.clientY - r.top) / zoom;
    if (mode === "place" && placing) { e.preventDefault(); return drop(p, x, y); }
    if (drawing()) { e.preventDefault(); viewer.focus({ preventScroll: true }); return startDraw(e, p, sh, x, y); }
    if (mode === "text" && !hadPop) { e.preventDefault(); return textPop(p, x, y); }
    if (mode === "objects") { e.preventDefault(); viewer.focus({ preventScroll: true }); return grab(e, p, sh, x, y); }
  }
  if (thing) letGo();
  if (selItem) { selItem = null; drawLayers(); }
});

/* ---------- placing signatures and dates ---------- */
function place(what) {
  setMode(what.from); mode = "place"; placing = what;
  document.body.classList.add("placing");
  const g = el("div", { class: "ghost", style: { width: what.w * zoom + "px", height: what.h * zoom + "px", left: "-999px" } });
  g.append(what.type === "image" ? el("img", { src: images.get(what.key).url, style: { width: "100%", height: "100%" }, alt: "" })
    : what.type === "shape" ? shapeSvg(what) : el("div", { style: { font: `${what.size * zoom}px/1.2 Helvetica, Arial, sans-serif`, whiteSpace: "pre", color: rgb(what.color) } }, what.text));
  document.body.append(g);
  tip(`Click on the page to place the ${what.type === "shape" ? "stamp" : what.label}.`, el("button", { onclick: () => setMode(what.from) }, "Cancel"));
  chrome();
}
addEventListener("pointermove", (e) => { const g = $(".ghost"); if (g) Object.assign(g.style, { left: e.clientX + "px", top: e.clientY + "px" }); });
function drop(p, x, y) {
  const { from, ...w } = placing;
  const it = { ...w, id: seqId++, angle: 0 };
  Object.assign(it, keepOn(p, it, x - it.w / 2, y - it.h / 2));
  addItem(p.id, it);
  const f = findItem(it.id); itemPop(f.p, f.it);
}

let sigs = [].concat(load("pd-sigs", [])).filter((s) => s && s.id && s.ar > 0 && /^data:image\/png;base64,[\w+/=]+$/.test(s.png) && typeof s.kind === "string");
function rememberWidth(id, w) { const s = sigs.find((x) => x.id === id); if (s) { s.width = w; store("pd-sigs", sigs); } }
function sigImage(s) {
  if (!images.has(s.id)) { const b = Uint8Array.from(atob(s.png.split(",")[1]), (c) => c.charCodeAt(0)); images.set(s.id, { url: s.png, bytes: b }); }
  return s.id;
}
function useSig(s) { const w = s.width || (s.kind === "Initials" ? 50 : 150); place({ from: "sign", type: "image", key: sigImage(s), sig: s.id, w, h: w / s.ar, label: s.kind.toLowerCase() }); }

const DATES = [
  (d) => d.toLocaleDateString("en-US", { month: "2-digit", day: "2-digit", year: "numeric" }),
  (d) => d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }),
  (d) => d.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" }),
  (d) => d.toLocaleDateString("en-GB", { day: "2-digit", month: "2-digit", year: "numeric" }),
];
function side() {
  const s = $("#side");
  $("#foldSide span").textContent = view === "compare" ? "Differences" : "Options";
  if (view === "compare") { s.hidden = false; return compareSide(s); }
  s.hidden = !(view === "viewer" && (mode === "sign" || mode === "date" || mode === "mark" || mode === "measure"));
  if (s.hidden) return;
  if (mode === "mark") return markSide(s);
  if (mode === "measure") return measureSide(s);
  if (mode === "date") {
    const now = new Date();
    s.replaceChildren(el("h2", {}, "Add today's date"), el("p", {}, "Pick a style, then click on the page."),
      ...DATES.map((f, i) => { const t = f(now); return el("button", { class: "opt", onclick: () => place({ from: "date", type: "text", text: t, size: textStyle.size, color: textStyle.color, bold: false, ...measure(t, textStyle.size, false), label: "date" }) }, t, i === 0 ? el("small", { style: { color: "var(--soft)" } }, "  month first") : i === 3 ? el("small", { style: { color: "var(--soft)" } }, "  day first") : ""); }));
    return;
  }
  s.replaceChildren(el("h2", {}, "Your signatures"), el("p", {}, sigs.length ? "Pick one, then click on the page." : "Make a signature once and it stays here for next time, on this computer only."),
    ...sigs.map((g) => el("div", { class: "sig" },
      el("button", { class: "use", title: `Use this ${g.kind.toLowerCase()}`, onclick: () => useSig(g) }, el("img", { src: g.png, alt: g.kind })),
      el("button", { class: "ib", "aria-label": `Delete this ${g.kind.toLowerCase()} from the list`, title: "Delete from list", onclick: () => {
        const old = sigs; sigs = sigs.filter((x) => x !== g); store("pd-sigs", sigs); side();
        const t = toast(`${g.kind} deleted from your list.`); t.lastChild.before(el("button", { style: { textDecoration: "underline" }, onclick: () => { sigs = old; store("pd-sigs", sigs); side(); t.remove(); } }, "Undo"));
      } }, icon("trash")))),
    btn(sigs.length ? "Make another" : "Make a signature", makeSig, sigs.length ? "" : "primary"));
}

const FONTS = ["Dancing Script", "Great Vibes", "Caveat", "Homemade Apple"];
const INKS = [["Black", "#111111"], ["Blue", "#1b3a9c"]];
function trim(c) {
  const g = c.getContext("2d"), { width: w, height: h } = c, d = g.getImageData(0, 0, w, h).data;
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (d[(y * w + x) * 4 + 3] > 12) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  if (x1 < 0) return null;
  const o = el("canvas"); o.width = x1 - x0 + 9; o.height = y1 - y0 + 9;
  o.getContext("2d").drawImage(c, 4 - x0, 4 - y0);
  return o;
}
async function makeSig() {
  const res = await dialog((f, close) => {
    let tab = "Type", font = FONTS[0], ink = INKS[0][1], strokes = [], pic = null, clean = true, name = String(load("pd-name", "") || "");
    const kind = el("input", { type: "checkbox" });
    const err = el("p", { class: "err", role: "alert" });
    const body = el("div");
    const tabs = el("div", { class: "tabs", role: "tablist" }, ...["Type", "Draw", "Upload"].map((t) => el("button", { type: "button", role: "tab", onclick: () => { tab = t; show(); } }, t)));
    let pad, picBox, stylesBox;
    const inks = el("div", { class: "inkrow" }, "Ink", ...INKS.map(([n, v], i) => el("label", {}, el("input", { type: "radio", name: "ink", checked: !i, onchange: () => { ink = v; paintAll(); } }), n)));
    const drawPad = () => {
      if (!pad) return;
      const g = pad.getContext("2d"); g.clearRect(0, 0, pad.width, pad.height);
      g.strokeStyle = g.fillStyle = ink; g.lineWidth = 6.5; g.lineCap = g.lineJoin = "round";
      for (const s of strokes) {
        g.beginPath(); g.moveTo(...s[0]);
        if (s.length < 3) { g.lineTo(s.at(-1)[0] + 0.1, s.at(-1)[1]); }
        else for (let i = 1; i < s.length - 1; i++) g.quadraticCurveTo(...s[i], (s[i][0] + s[i + 1][0]) / 2, (s[i][1] + s[i + 1][1]) / 2);
        g.stroke();
      }
    };
    const cleaned = () => {
      const k = Math.min(1, 1200 / Math.max(pic.width, pic.height));
      const c = el("canvas"); c.width = Math.round(pic.width * k); c.height = Math.round(pic.height * k);
      const g = c.getContext("2d"); g.drawImage(pic, 0, 0, c.width, c.height);
      if (clean) {
        const im = g.getImageData(0, 0, c.width, c.height), d = im.data;
        // The paper is the most common brightness; anything clearly darker is ink.
        const hist = new Uint32Array(256), lum = (i) => (d[i] * 3 + d[i + 1] * 6 + d[i + 2]) / 10;
        for (let i = 0; i < d.length; i += 4) hist[lum(i) | 0]++;
        let paper = 255; for (let v = 90; v < 256; v++) if (hist[v] > hist[paper] || paper === 255 && v === 90) paper = v;
        const hi = paper - 28, lo = paper - 85;
        for (let i = 0; i < d.length; i += 4) d[i + 3] = Math.min(d[i + 3], 255 * Math.min(1, Math.max(0, (hi - lum(i)) / (hi - lo))));
        g.putImageData(im, 0, 0);
      }
      return c;
    };
    const paintAll = () => {
      drawPad();
      if (stylesBox) stylesBox.replaceChildren(...FONTS.map((n) => el("button", { type: "button", "aria-pressed": n === font, style: { fontFamily: `"${n}"`, color: ink, fontSize: n === "Homemade Apple" ? "22px" : "30px" }, onclick: () => { font = n; paintAll(); } }, name || "Your name")));
      if (picBox && pic) picBox.replaceChildren(el("img", { src: cleaned().toDataURL(), alt: "Your signature" }));
    };
    const show = () => {
      err.textContent = ""; pad = picBox = stylesBox = null;
      for (const t of tabs.children) t.setAttribute("aria-selected", t.textContent === tab);
      inks.hidden = tab === "Upload";
      if (tab === "Type") {
        stylesBox = el("div", { class: "styles" });
        const i = el("input", { type: "text", value: name, "data-focus": "", oninput: () => { name = i.value; paintAll(); } });
        body.replaceChildren(el("label", { class: "f" }, "Name or initials", i), stylesBox);
        i.focus();
      } else if (tab === "Draw") {
        pad = el("canvas", { class: "pad", width: 1476, height: 570 });
        const at = (e) => { const r = pad.getBoundingClientRect(); return [((e.clientX - r.left) / r.width) * pad.width, ((e.clientY - r.top) / r.height) * pad.height]; };
        pad.onpointerdown = (e) => { pad.setPointerCapture(e.pointerId); strokes.push([at(e)]); drawPad(); };
        pad.onpointermove = (e) => { if (!pad.hasPointerCapture(e.pointerId)) return; for (const c of e.getCoalescedEvents?.() || [e]) strokes.at(-1).push(at(c)); drawPad(); };
        body.replaceChildren(pad, el("div", { class: "inkrow" }, btn("Clear", () => { strokes = []; drawPad(); }), "Draw with your mouse, pen or finger."));
      } else {
        picBox = el("div", { class: "upl" }, "No picture chosen yet");
        const file = el("input", { type: "file", accept: "image/*", hidden: true, onchange: async () => { try { pic = await createImageBitmap(file.files[0]); err.textContent = ""; paintAll(); } catch { err.textContent = "That file isn't a picture this browser can read. Try a PNG or JPG."; } } });
        body.replaceChildren(picBox, file, el("div", { class: "inkrow" }, btn("Choose picture", () => file.click()), el("label", {}, el("input", { type: "checkbox", checked: clean, onchange: (e) => { clean = e.target.checked; paintAll(); } }), "Remove the paper background")));
      }
      paintAll();
    };
    const save = async () => {
      let c = null;
      if (tab === "Type") {
        if (!name.trim()) return (err.textContent = "Type your name first.");
        await document.fonts.load(`200px "${font}"`, name);
        c = el("canvas"); const g = c.getContext("2d");
        g.font = `200px "${font}"`; c.width = Math.min(6000, g.measureText(name).width + 300); c.height = 560;
        g.font = `200px "${font}"`; g.fillStyle = ink; g.fillText(name.trim(), 150, 330);
        store("pd-name", name.trim());
      } else if (tab === "Draw") { if (!strokes.length) return (err.textContent = "Draw your signature in the box first."); c = pad; }
      else { if (!pic) return (err.textContent = "Choose a picture first."); c = cleaned(); }
      c = trim(c);
      if (!c) return (err.textContent = "No ink was found in that picture. Try turning off background removal.");
      if (c.width > 1000) { const k = 1000 / c.width, o = el("canvas"); o.width = 1000; o.height = Math.max(1, Math.round(c.height * k)); const g = o.getContext("2d"); g.imageSmoothingQuality = "high"; g.drawImage(c, 0, 0, o.width, o.height); c = o; }
      close({ id: "s" + Date.now(), png: c.toDataURL("image/png"), ar: c.width / c.height, kind: kind.checked ? "Initials" : "Signature" });
    };
    f.append(el("h2", {}, "Make a signature"), tabs, body, inks, el("div", { class: "inkrow" }, el("label", {}, kind, "These are initials (placed smaller)")), err,
      actions(btn("Cancel", () => close()), submit(f, "Save and place", save)));
    show();
  });
  if (!res) return;
  sigs = [...sigs, res];
  if (!store("pd-sigs", sigs)) toast("The signature works now, but this browser won't keep it for next time.", "bad");
  useSig(res);
}


/* ================= filling in forms ================= */
async function loadFields(id) { try { sources.get(id).list = await call("fields", { src: id }, { pri: 0 }); } catch (e) { console.error(e); } }
const fieldsOn = (p) => (sources.get(p.src)?.list || []).filter((f) => f.page === p.index);
function formKey(p) {
  const v = state.forms[p.src];
  return v ? JSON.stringify([...new Set(fieldsOn(p).map((f) => f.name))].filter((n) => n in v).map((n) => [n, v[n]])) : "";
}
// Text typed into a field counts once the field is left; saving leaves it first.
const settle = () => { const a = document.activeElement; if (a?.classList.contains("ff")) a.blur(); };
function setField(src, f, value) {
  const now = { ...state.forms[src] };
  const first = f.type === "check" || f.type === "radio" ? sources.get(src).list.filter((q) => q.name === f.name).find((q) => q.value !== "Off")?.value ?? "Off" : f.value;
  if (value === (f.name in now ? now[f.name] : first)) return;
  if (value === first) delete now[f.name]; else now[f.name] = value;
  commit(state.pages, { ...state.forms, [src]: now });
  if (f.type === "text" && value) call("checkText", { text: value }).catch((e) => toast(e.message, "bad"));
}
function drawFields(p, s) {
  const mine = mode === "select" ? fieldsOn(p) : [], key = mine.length ? [zoom, p.rot].join("|") : "";
  if (s.fkey !== key) {
    s.fkey = key; s.fields?.remove(); s.fields = null;
    if (mine.length) {
      s.fields = el("div", { class: "fields" }, ...mine.map((f) => {
const [x0, y0, x1, y1] = f.rect, turns = (((p.rot % 360) + 360) % 360) / 90;
        // On a turned page the field turns with it, about its centre.
        let mx = (x0 + x1) / 2, my = (y0 + y1) / 2;
        for (let r = 0, W = f.w, H = f.h; r < turns; r++, [W, H] = [H, W]) [mx, my] = [H - my, mx];
        const tip = f.label || f.name.slice(2), style = { left: (mx - (x1 - x0) / 2) * zoom + "px", top: (my - (y1 - y0) / 2) * zoom + "px", width: (x1 - x0) * zoom + "px", height: (y1 - y0) * zoom + "px", transform: `rotate(${turns * 90}deg)` };
        const props = { class: "ff " + f.type, title: tip, "aria-label": tip, style };
        let n;
        if (f.type === "text") {
          n = el(f.multi ? "textarea" : "input", { ...props, ...(f.multi ? {} : { type: f.secret ? "password" : "text" }), autocomplete: "off", spellcheck: false, onchange: () => setField(p.src, f, n.value) });
          if (f.max > 0) n.maxLength = f.max;
          n.style.fontSize = Math.max(8, Math.min(f.multi ? 12 * zoom : 100, (y1 - y0) * zoom * 0.62)) + "px";
        } else if (f.type === "choice") {
          n = el("select", { ...props, onchange: () => setField(p.src, f, n.value) }, ...[...new Set(["", ...f.options])].map((o) => el("option", { value: o }, o)));
        } else n = el("button", { ...props, type: "button", role: f.type === "check" ? "checkbox" : "radio", onclick: () => setField(p.src, f, n.getAttribute("aria-checked") === "true" ? (f.type === "check" ? "Off" : f.on) : f.on) });
        n.field = f;
        return n;
      }));
      s.node.append(s.fields);
    }
  }
  for (const n of s.fields?.children || []) {
    const f = n.field, v = state.forms[p.src]?.[f.name];
    if (f.type === "check" || f.type === "radio") n.setAttribute("aria-checked", v === undefined ? f.value !== "Off" : v === f.on);
    else if (n !== document.activeElement) n.value = v ?? f.value;
  }
}

/* ================= markup and measuring ================= */
const PENS = [["Red", [208, 32, 32]], ["Blue", [24, 84, 184]], ["Green", [18, 122, 70]], ["Orange", [222, 110, 0]], ["Black", [20, 20, 20]]];
const MARKER = [["Yellow", [255, 224, 40]], ["Green", [130, 230, 110]], ["Pink", [255, 150, 190]], ["Blue", [130, 205, 255]], ["Orange", [255, 180, 80]]];
const MARKS = [["highlight", "Highlight", "Drag over the words to highlight them."], ["box", "Box", "Drag to draw a box. Hold Shift for a square."], ["cloud", "Cloud", "Drag around the area to cloud."], ["ellipse", "Circle", "Drag to draw. Hold Shift for a perfect circle."], ["arrow", "Arrow", "Drag from the tail to the point of the arrow."], ["line", "Line", "Drag to draw a line. Hold Shift to keep it straight."], ["pen", "Pen", "Draw freely on the page."]];
const STAMPS = [["APPROVED", 2], ["REVIEWED", 1], ["REVISED", 3], ["REJECTED", 0], ["DRAFT", 4], ["AS BUILT", 1], ["NOT FOR CONSTRUCTION", 0]];
const GAUGES = [["dist", "Distance", "Drag, or click the start and the end. Hold Shift to keep it straight."], ["run", "Path length", "Click each corner. Double-click or press Enter to finish."], ["area", "Area", "Click each corner. Double-click or press Enter to finish."]];
const ink = like({ color: PENS[0][1], marker: MARKER[0][1], lw: 2 }, load("pd-ink", {}));
let tool2 = { mark: "highlight", measure: null, erase: "white" }, sketch = null; // sketch: what is being drawn right now
const drawing = () => (mode === "mark" || mode === "measure" || mode === "erase") && !!tool2[mode];

const svgEsc = (t) => t.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
function shapeSvg(it, hit) {
  const t = document.createElement("template"), r = (v) => Math.round(v * 100) / 100;
  let body = "";
  for (const o of shapeOps(it)) {
    if (o.text) {
      const w = measure(o.text, o.size, o.bold).w;
      if (o.back) body += `<rect class="on" x="${r(o.x - w / 2 - 2)}" y="${r(o.y - o.size * 0.62)}" width="${r(w + 4)}" height="${r(o.size * 1.24)}" style="fill:#fff;stroke:none"/>`;
      body += `<text x="${r(o.x)}" y="${r(o.y + o.size * 0.36)}" text-anchor="middle" style="fill:${rgb(o.color)};stroke:none;font:${o.bold ? 700 : 400} ${r(o.size)}px Helvetica,Arial,'Liberation Sans',sans-serif">${svgEsc(o.text)}</text>`;
      continue;
    }
    const d = o.d.map(([k, ...v]) => k + v.map(r).join(" ")).join("");
    body += `<path d="${d}" style="fill:${o.fill ? rgb(o.fill) : "none"};stroke:${o.stroke ? rgb(o.stroke) : "none"};stroke-width:${o.lw || 0};opacity:${o.alpha || 1}"/>`;
    // A wider unseen line makes thin shapes easy to grab.
    if (hit) body += `<path class="on" d="${d}" style="fill:${o.fill || it.kind === "stamp" ? "#0000" : "none"};stroke:#0000;stroke-width:${o.stroke ? Math.max(o.lw, 10 / zoom) : 0}"/>`;
  }
  t.innerHTML = `<svg class="shp" viewBox="0 0 ${it.w} ${it.h}" preserveAspectRatio="none" aria-hidden="true">${body}</svg>`;
  return t.content.firstChild;
}
// Turns points on the page into a box plus points relative to that box.
function boxed(q) {
  const xs = q.map((c) => c[0]), ys = q.map((c) => c[1]), x = Math.min(...xs), y = Math.min(...ys);
  const w = Math.max(0.5, Math.max(...xs) - x), h = Math.max(0.5, Math.max(...ys) - y);
  return { x, y, w, h, angle: 0, pts: q.map((c) => [(c[0] - x) / w, (c[1] - y) / h]) };
}
function pagePoints(it) {
  const a = ((it.angle || 0) * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a), mx = it.x + it.w / 2, my = it.y + it.h / 2;
  return it.pts.map(([x, y]) => { const dx = (x - 0.5) * it.w, dy = (y - 0.5) * it.h; return [mx + dx * c - dy * s, my + dx * s + dy * c]; });
}
const MULTI = { run: 1, area: 1 }, LINES = { line: 1, arrow: 1, dist: 1, known: 1, run: 1, area: 1 };
function straight(a, b) { const d = Math.hypot(b[0] - a[0], b[1] - a[1]), t = (Math.round(Math.atan2(b[1] - a[1], b[0] - a[0]) / (Math.PI / 4)) * Math.PI) / 4; return [a[0] + d * Math.cos(t), a[1] + d * Math.sin(t)]; }

function sketchItem(final) {
  const k = sketch, p = state.pages.find((q) => q.id === k.pid), base = { id: -1, type: "shape", kind: k.kind, angle: 0, color: k.kind === "highlight" ? ink.marker : ink.color, lw: ink.lw };
  if (LINES[k.kind]) {
    const q = final || !k.tip ? k.pts : [...k.pts, k.tip];
    if (q.length < 2) return null;
    const sc = p.scale, m = k.kind === "known" ? { kind: "line" } : mode === "measure" ? { per: sc.per, unit: sc.unit, size: Math.max(8, Math.min(24, Math.max(p.w, p.h) / 90)) } : {};
    return { ...base, ...m, ...boxed(q) };
  }
  if (k.kind === "pen") return { ...base, ...boxed(k.pts) };
  let [a, b] = [k.pts[0], k.tip || k.pts[0]];
  if (k.shift) { const d = Math.max(Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1])); b = [a[0] + d * Math.sign(b[0] - a[0]), a[1] + d * Math.sign(b[1] - a[1])]; }
  if (k.kind === "highlight" && k.lines) { const h = marked(k.lines, a, b); if (h) return { ...base, ...h }; }
  const x = Math.min(a[0], b[0]), y = Math.min(a[1], b[1]);
  return { ...base, x, y, w: Math.max(1, Math.abs(a[0] - b[0])), h: Math.max(1, Math.abs(a[1] - b[1])) };
}
// Highlighting follows the words: whole words, line by line, like selecting text.
function marked(lines, a, b) {
  const [x0, x1] = [Math.min(a[0], b[0]), Math.max(a[0], b[0])], [y0, y1] = [Math.min(a[1], b[1]), Math.max(a[1], b[1])];
  const hit = lines.filter((g) => Math.abs(g.angle) < 1 && g.text.trim() && g.y - g.size * 0.75 < y1 && g.y + g.size * 0.15 > y0 && g.x < x1 && g.x + g.width > x0).sort((m, n) => m.y - n.y || m.x - n.x);
  if (!hit.length) return null;
  const top = hit[0].y, low = hit.at(-1).y, many = low - top > hit[0].size * 0.5, down = b[1] >= a[1], [s, e] = down ? [a, b] : [b, a];
  const out = [];
  for (const g of hit) {
    let from = x0, to = x1;
    if (many) { from = Math.abs(g.y - top) < 2 ? s[0] : -1e9; to = Math.abs(g.y - low) < 2 ? e[0] : 1e9; }
    meas.font = "100px " + { serif: "Times New Roman, serif", mono: "Courier New, monospace", sans: "Arial, sans-serif" }[g.family];
    const k = g.width / (meas.measureText(g.text).width || 1), at = (i) => g.x + meas.measureText(g.text.slice(0, i)).width * k;
    let l = null, r = null;
    for (const m of g.text.matchAll(/\S+/g)) { const u = at(m.index), v = at(m.index + m[0].length); if (v > from && u < to) { l ??= u; r = v; } }
    if (l != null) out.push([l - 1, g.y - g.size * 0.86, r + 1, g.y + g.size * 0.26]);
  }
  if (!out.length) return null;
  const x = Math.min(...out.map((r) => r[0])), y = Math.min(...out.map((r) => r[1])), w = Math.max(...out.map((r) => r[2])) - x, h = Math.max(...out.map((r) => r[3])) - y;
  return { x, y, w, h, rects: out.map((r) => [(r[0] - x) / w, (r[1] - y) / h, (r[2] - r[0]) / w, (r[3] - r[1]) / h]) };
}
function showSketch() {
  if (!sketch) return;
  sketch.node?.remove();
  const it = sketchItem(), s = sheets.get(sketch.pid);
  if (!it || !s) return;
  sketch.node = itemNode(null, it); sketch.node.classList.add("live"); s.node.append(sketch.node);
}
function stopDraw() { if (!sketch) return; sketch.node?.remove(); sketch.off(); sketch = null; }
function backDraw() { sketch.pts.pop(); if (!sketch.pts.length) stopDraw(); else showSketch(); }
function startDraw(e, p, sheet, x, y) {
  const kind = tool2[mode];
  if (mode === "measure" && kind !== "known" && !p.scale) { toast("Choose this page's scale first."); return; }
  if (sketch && sketch.pid !== p.id) return toast("Finish on the page where you started, or press Esc.");
  if (sketch) { // another corner
    const at = e.shiftKey ? straight(sketch.pts.at(-1), [x, y]) : [x, y], near = (c) => Math.hypot(c[0] - at[0], c[1] - at[1]) * zoom < 6;
    if (MULTI[sketch.kind] && (near(sketch.pts.at(-1)) || (sketch.kind === "area" && sketch.pts.length > 2 && near(sketch.pts[0])))) return finishDraw();
    sketch.pts.push(at);
    if (!MULTI[sketch.kind]) return finishDraw();
    return showSketch();
  }
  const x0 = e.clientX, y0 = e.clientY;
  let down = true;
  const spot = (ev) => { const r = sheet.getBoundingClientRect(); return [Math.min(pw(p), Math.max(0, (ev.clientX - r.left) / zoom)), Math.min(ph(p), Math.max(0, (ev.clientY - r.top) / zoom))]; };
  const move = (ev) => {
    if (!sketch) return;
    if (sketch.kind === "pen") { for (const c of ev.getCoalescedEvents?.() || [ev]) { const q = spot(c), l = sketch.pts.at(-1); if (Math.hypot(q[0] - l[0], q[1] - l[1]) * zoom > 2) sketch.pts.push(q); } }
    else { const q = spot(ev); sketch.shift = ev.shiftKey; sketch.tip = ev.shiftKey && LINES[sketch.kind] ? straight(sketch.pts.at(-1), q) : q; }
    showSketch();
  };
  const up = (ev) => {
    if (!sketch || !down) return;
    down = false;
    const far = Math.hypot(ev.clientX - x0, ev.clientY - y0) > 4;
    if (MULTI[sketch.kind]) return;
    if (LINES[sketch.kind]) { if (far && sketch.tip) { sketch.pts.push(sketch.tip); finishDraw(); } return; } // a plain click: the next click ends it
    if (far) finishDraw(); else stopDraw();
  };
  const off = () => { removeEventListener("pointermove", move); removeEventListener("pointerup", up); removeEventListener("pointercancel", up); };
  addEventListener("pointermove", move); addEventListener("pointerup", up); addEventListener("pointercancel", up);
  const me = (sketch = { kind, pid: p.id, pts: [[x, y]], tip: null, off });
  if (kind === "highlight") textOf(p, 0).then((t) => { me.lines = t.lines; if (sketch === me && me.tip) showSketch(); }).catch(() => {});
}
async function finishDraw() {
  const k = sketch, need = k.kind === "area" ? 3 : 2;
  if (LINES[k.kind] && k.pts.length < need) { toast(k.kind === "area" ? "An area needs at least three corners." : "Click where the line should end."); return; }
  if (k.kind === "highlight" && !k.lines) { const p = state.pages.find((q) => q.id === k.pid); k.off(); k.lines = (await textOf(p, 0).catch(() => ({ lines: [] }))).lines; if (sketch !== k) return; }
  const it = sketchItem(true); stopDraw();
  if (k.kind === "known") return knownLength(k.pid, it);
  setPage(k.pid, (p) => ({ items: [...p.items, { ...it, id: seqId++ }] }));
}

const swatches = (list, now, fn) => list.map(([n, c]) => el("button", { type: "button", class: "sw", title: n, "aria-label": n, "aria-pressed": rgb(c) === rgb(now), style: { background: rgb(c) }, onclick: () => fn(c) }));
const widths = (now, fn) => el("span", { class: "wd" }, ...[1, 2, 3.5, 6].map((w, i) => el("button", { type: "button", title: ["Thin", "Normal", "Thick", "Extra thick"][i], "aria-label": ["Thin", "Normal", "Thick", "Extra thick"][i], "aria-pressed": w === now, onclick: () => fn(w) }, el("i", { style: { height: Math.max(1, w) + "px" } }))));
function pickTool(k) {
  stopDraw(); tool2[mode] = k; if (placing) setMode("mark");
  tip([...MARKS, ...GAUGES, ["known", "", "Drag along something whose real length you know."]].find((m) => m[0] === k)?.[2]);
  document.body.classList.toggle("drawing", drawing()); side(); drawLayers();
}
const toolGrid = (list, off) => el("div", { class: "tg" }, ...list.map(([k, n]) => el("button", { type: "button", "aria-pressed": tool2[mode] === k, disabled: !!off, onclick: () => pickTool(k) }, icon("m-" + k), n)));
function markSide(s) {
  const hl = tool2.mark === "highlight", set = (o) => { Object.assign(ink, o); store("pd-ink", ink); side(); };
  tip(MARKS.find((m) => m[0] === tool2.mark)?.[2]);
  s.replaceChildren(el("h2", {}, "Mark up"), el("p", {}, "Pick a tool and draw. Use Select to move or change marks."), chosen ? btn("Highlight the selected words", () => { highlightWords(chosen); side(); }, "primary wide") : "", toolGrid(MARKS),
    el("h3", {}, "Colour"), el("div", { class: "sws" }, ...swatches(hl ? MARKER : PENS, hl ? ink.marker : ink.color, (c) => set(hl ? { marker: c } : { color: c }))),
    hl ? "" : el("h3", {}, "Thickness"), hl ? "" : widths(ink.lw, (lw) => set({ lw })),
    el("h3", {}, "Stamps"), ...STAMPS.map(([t, c]) => el("button", { class: "stp", style: { color: rgb(PENS[c][1]), borderColor: rgb(PENS[c][1]) }, onclick: () => { const h = 34; place({ from: "mark", type: "shape", kind: "stamp", label: t, color: PENS[c][1], lw: 2, h, w: measure(t, h * 0.52, true).w + h * 0.9 }); } }, t)));
}

const inch = (v) => 1 / 72 / v;
const SCALES = [
  ["Architectural (US building plans)", [['1/16" = 1\'-0"', inch(1 / 16)], ['3/32" = 1\'-0"', inch(3 / 32)], ['1/8" = 1\'-0"', inch(1 / 8)], ['3/16" = 1\'-0"', inch(3 / 16)], ['1/4" = 1\'-0"', inch(1 / 4)], ['3/8" = 1\'-0"', inch(3 / 8)], ['1/2" = 1\'-0"', inch(1 / 2)], ['3/4" = 1\'-0"', inch(3 / 4)], ['1" = 1\'-0"', inch(1)], ['1 1/2" = 1\'-0"', inch(1.5)], ['3" = 1\'-0"', inch(3)]], "ft"],
  ["Engineering (US site plans and roads)", [10, 20, 30, 40, 50, 60, 100].map((n) => [`1" = ${n}'`, n / 72]), "ft"],
  ["Metric (plans in metres)", [20, 25, 50, 75, 100, 200, 250, 500, 1000].map((n) => [`1:${n}`, (n * 0.0254) / 72]), "m"],
];
const setScale = (ids, sc) => commit(state.pages.map((p) => (ids && !ids.includes(p.id) ? p : { ...p, scale: sc, items: p.items.map((i) => (i.per ? { ...i, per: sc.per, unit: sc.unit } : i)) })));
// Paper sizes people know by name, in inches, short side first.
const PAPERS = [["Letter", 8.5, 11], ["Legal", 8.5, 14], ["Tabloid", 11, 17], ["ANSI C", 17, 22], ["ANSI D", 22, 34], ["ANSI E", 34, 44], ["Arch A", 9, 12], ["Arch B", 12, 18], ["Arch C", 18, 24], ["Arch D", 24, 36], ["Arch E1", 30, 42], ["Arch E", 36, 48],
  ...[["A5", 148, 210], ["A4", 210, 297], ["A3", 297, 420], ["A2", 420, 594], ["A1", 594, 841], ["A0", 841, 1189]].map(([n, a, b]) => [n, a / 25.4, b / 25.4])];
function pageSize(p) {
  const w = pw(p) / 72, h = ph(p) / 72, [a, b] = [Math.min(w, h), Math.max(w, h)], r = (v) => +v.toFixed(2);
  const name = PAPERS.find(([, x, y]) => Math.abs(x - a) < 0.06 && Math.abs(y - b) < 0.06)?.[0];
  return el("div", { class: "psize" }, el("b", {}, `${r(w)} × ${r(h)} in`), name ? el("span", {}, name) : "", el("small", {}, `${Math.round(w * 25.4)} × ${Math.round(h * 25.4)} mm, width × height`),
    p.scale ? el("small", {}, `Real size: ${lengthText(pw(p) * p.scale.per, p.scale.unit)} × ${lengthText(ph(p) * p.scale.per, p.scale.unit)}`) : "");
}
// Says in plain words what the chosen scale means.
function scaleNote(sc) {
  const box = (...k) => el("div", { class: "snote", role: "status" }, ...k);
  if (!sc) return box("A drawing scale says how much smaller the plan is than real life. Pick the one printed on your plan. It is not a unit.");
  const [, a, n] = sc.label.match(/^(?:(.+)" = 1'-0"|1:(\d+))$/) || [], big = sc.label.match(/^1" = (\d+)'$/);
  const eg = sc.unit === "m" ? ["5 cm", (50 / 25.4) * 72] : ["2 inches", 144];
  const means = a ? `${a} ${a === "3" || a === "1 1/2" ? "inches" : "inch"} on the page is 1 foot in real life.` : n ? `1 cm on the page is ${n < 100 ? `${n} cm` : `${n / 100} m`} in real life.` : big ? `1 inch on the page is ${big[1]} feet in real life.` : "Worked out from the length you gave.";
  return box(el("b", {}, means), ` So a line ${eg[0]} long on the page is really ${lengthText(eg[1] * sc.per, sc.unit)}.`);
}
function measureSide(s) {
  const p = state.pages[current]; if (!p) return;
  const now = p.scale, many = state.pages.length > 1;
  if (!now && tool2.measure !== "known") tool2.measure = null;
  document.body.classList.toggle("drawing", drawing());
  const sel = el("select", { "aria-label": "Scale", onchange: () => { const [g, i] = sel.value.split("|").map(Number); if (sel.value === "") return; const [label, per] = SCALES[g][1][i]; if (!tool2.measure || tool2.measure === "known") tool2.measure = "dist"; setScale([p.id], { label, per, unit: SCALES[g][2] }); pickTool(tool2.measure); } },
    el("option", { value: "" }, now ? now.label : "Choose the scale"), ...SCALES.map(([n, list], g) => el("optgroup", { label: n }, ...list.map(([l], i) => el("option", { value: g + "|" + i, selected: now?.label === l }, l)))));
  s.replaceChildren(el("h2", {}, "Measure"), el("p", {}, now ? "Check one known dimension first, because a plan printed at half size measures wrong." : "Get real distances from a plan. First choose its scale, which is usually printed in the title block."),
    el("h3", {}, `Size of page ${current + 1}`), pageSize(p),
    el("h3", {}, `Scale of page ${current + 1}`), sel, scaleNote(now),
    btn("Set from a known length", () => pickTool("known"), tool2.measure === "known" ? "on" : ""),
    now && many ? btn("Use this scale on all pages", () => { setScale(null, now); side(); toast(`All pages now use ${now.label}.`); }) : "",
    el("h3", {}, "Measure"), toolGrid(GAUGES, !now), now ? el("p", {}, "Use Select to move an end point. The number updates.") : el("p", {}, "Choose the scale to turn these on."));
  tip([...GAUGES, ["known", "", "Drag along something whose real length you know."]].find((m) => m[0] === tool2.measure)?.[2] || "Choose the scale of this page, or set it from a length you know.");
}
function parseLength(t, unit) {
  t = t.trim().replace(/[′’]/g, "'").replace(/[″”]/g, '"');
  const num = (v) => { let n = 0; for (const b of v.trim().split(/[\s-]+/).filter(Boolean)) { const [a, c] = b.split("/"); n += c ? a / c : +a; } return n; };
  if (/['"]/.test(t)) { const m = t.match(/^(?:([\d.\s/]+)')?\s*-?\s*(?:([\d.\s/-]+)")?$/); return m ? { v: num(m[1] || "0") + num(m[2] || "0") / 12, unit: "ft" } : null; }
  const v = num(t);
  return v > 0 ? { ft: { v, unit: "ft" }, in: { v: v / 12, unit: "ft" }, m: { v, unit: "m" }, mm: { v: v / 1000, unit: "m" } }[unit] : null;
}
async function knownLength(pid, it) {
  const res = await dialog((f, close) => {
    const i = el("input", { type: "text", "data-focus": "", placeholder: "For example 20 or 12' 6\"" }), u = el("select", { "aria-label": "Unit" }, ...[["ft", "feet"], ["in", "inches"], ["m", "metres"], ["mm", "millimetres"]].map(([v, l]) => el("option", { value: v }, l))), err = el("p", { class: "err", role: "alert" });
    f.append(el("h2", {}, "How long is this line really?"), el("p", {}, "PDF Desk works out the page's scale from it."), el("label", { class: "f" }, "Length", i), u, err,
      actions(btn("Cancel", () => close()), submit(f, "Set scale", () => { const r = parseLength(i.value, u.value); r && r.v > 0 && isFinite(r.v) ? close(r) : (err.textContent = "Write a length, such as 20 or 12' 6\"."); })));
  });
  if (!res) return;
  const len = Math.hypot((it.pts[1][0] - it.pts[0][0]) * it.w, (it.pts[1][1] - it.pts[0][1]) * it.h);
  tool2.measure = "dist";
  setScale([pid], { label: `Set from ${lengthText(res.v, res.unit)}`, per: res.v / len, unit: res.unit });
  if (mode === "measure") pickTool("dist");
}

/* ================= picking up after a crash or a closed tab ================= */
const dbase = new Promise((ok, no) => { const r = indexedDB.open("pdf-desk", 1); r.onupgradeneeded = () => r.result.createObjectStore("kv"); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
dbase.catch(() => {});
async function db(how, fn) { const t = (await dbase).transaction("kv", how), r = fn(t.objectStore("kv")); return new Promise((ok, no) => { t.oncomplete = () => ok(r?.result); t.onerror = t.onabort = () => no(t.error); }); }
const span = (id) => IDBKeyRange.bound(id + "/", id + "/\uffff");
let keepTimer;
// The database answers later, when another tab may be open, so everything is looked up before it is asked.
function keepSource(r, bytes) { const key = `${sid}/src/${r.id}`; if (!r.locked) db("readwrite", (s) => s.put({ name: r.name, bytes, t: Date.now() }, key)).catch(console.warn); }
function keepSoon() { clearTimeout(keepTimer); keepTimer = setTimeout(keep, 800); }
async function keep() {
  try {
    const at = tab, typing = pop?.take && pop.take();
    if (typing && !typing.sure) try { await typing.check(); } catch { return; }
    if (tab !== at) return; // the tab was changed, and that kept it
    const key = sid + "/state", pages = typing ? typing.pages() : state.pages, ids = [...new Set(state.pages.map((p) => p.src))];
    if (!(dirty() || typing) || ids.some((i) => sources.get(i).locked)) { if (kept) { kept = false; await db("readwrite", (s) => s.delete(key)); } return; }
    kept = true;
    const keys = new Set(pages.flatMap((p) => p.items.map((i) => i.key)).filter(Boolean));
    const all = { t: Date.now(), name: outName, pages, forms: state.forms, images: [...keys].map((k) => [k, images.get(k)]) };
    await db("readwrite", (s) => s.put(all, key));
  } catch (e) { console.warn(e); }
}
function forget(id = sid) { if (id === sid) { clearTimeout(keepTimer); kept = false; } return db("readwrite", (s) => s.delete(span(id))).catch(console.warn); }
const when = (t) => new Date(t).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
// Unsaved work left behind by windows that are no longer open, newest first.
async function leftBehind() {
  const keys = await db("readonly", (s) => s.getAllKeys());
  const busyTabs = new Set(((await navigator.locks?.query())?.held || []).map((l) => l.name.slice(3)));
  const found = [];
  for (const id of new Set(keys.map((k) => k.split("/")[0]))) {
    if (id === sid || busyTabs.has(id) || tabs.some((t) => t.sid === id)) continue;
    const st = keys.includes(id + "/state") && (await db("readonly", (s) => s.get(id + "/state")));
    if (!st || Date.now() - st.t > 14 * 864e5) forget(id); else found.push({ id, st });
  }
  return found.sort((a, b) => b.st.t - a.st.t);
}
async function offerLast() {
  try {
    const found = await leftBehind();
    $("#start .last")?.remove();
    if (state.pages.length || !found.length) return;
    const box = el("div", { class: "last" }, el("h2", {}, "Continue where you left off"), ...found.slice(0, 6).map(({ id, st }) => {
      const row = el("div", {}, el("span", {}, el("b", {}, st.name), el("small", {}, `${plural(st.pages.length, "page")}, not saved, ${when(st.t)}`)),
        btn("Continue", () => bringBack(id, st).catch(fail("Could not bring it back.")), "primary"), btn("Discard", () => { forget(id); row.remove(); offerLast(); }));
      return row;
    }));
    if (found.length > 1) box.append(el("div", {}, el("span"), btn("Continue all", async () => { for (const { id, st } of found.slice(0, 6)) if (await freeTab()) await bringBack(id, st).catch(fail(`Could not bring ${st.name} back.`)); })));
    $("#start .drop").append(box);
  } catch (e) { console.warn(e); }
}
async function bringBack(id, st) {
  busy(`Opening ${st.name}`);
  const map = new Map();
  for (const old of new Set(st.pages.map((p) => p.src))) {
    const f = await db("readonly", (s) => s.get(`${id}/src/${old}`));
    if (!f) throw new Error("The original file is missing.");
    const r = await call("open", { name: f.name, bytes: f.bytes });
    sources.set(r.id, { ...r, size: f.bytes.byteLength, blob: new Blob([f.bytes]) }); map.set(old, r.id); tab.srcs.push(r.id); keepSource(r, f.bytes);
    if (r.fields) await loadFields(r.id);
  }
  for (const [k, v] of st.images) images.set(k, v);
  savedState = { pages: [], forms: {} };
  state = { pages: st.pages.map((p) => ({ ...p, id: seqId++, src: map.get(p.src), items: p.items.map((i) => ({ ...i, id: seqId++ })) })), forms: Object.fromEntries(Object.entries(st.forms).filter(([k]) => map.has(+k)).map(([k, v]) => [map.get(+k), Object.fromEntries(Object.entries(v).map(([n, x]) => [/^f:/.test(n) ? n : "f:" + n, x]))])) };
  past = []; future = []; outName = st.name; fit = true; fitSide = 0; current = 0; $("#start .last")?.remove();
  busy(); setView("viewer"); await keep(); if (kept) await forget(id);
}

/* ================= organize ================= */
function drawBar() {
  const n = picked.size;
  const act = (ic, label, fn, need = true, cls = "") => { const b = btn("", fn, cls); b.append(icon(ic), label); b.disabled = need && !n; return b; };
  $("#obar").replaceChildren(el("span", { class: "n" }, n ? `${plural(n, "page")} selected` : "Click pages to select"),
    act("left", "Turn left", () => turn(-90)), act("right", "Turn right", () => turn(90)),
    act("split", "Extract", extract), act("trash", "Delete", removePages, true, "danger"),
    el("div", { class: "end" }, btn(n === state.pages.length ? "Clear selection" : "Select all", () => { picked = n === state.pages.length ? new Set() : new Set(state.pages.map((p) => p.id)); drawGrid(); }),
    act("add", n ? "Add files after selection" : "Add files", () => { const last = n ? Math.max(...state.pages.map((p, i) => (picked.has(p.id) ? i : -1))) + 1 : state.pages.length; choose({ at: last }); }, false),
    btn("Done", () => setView("viewer"), "primary")));
}
function drawGrid() {
  const many = new Set(state.pages.map((p) => p.src)).size > 1;
  const grid = $("#grid"), y = grid.scrollTop;
  drawBar();
  grid.replaceChildren(...state.pages.map((p, i) => {
    const c = el("div", { class: "card" + (picked.has(p.id) ? " sel" : ""), draggable: true, tabindex: 0, role: "button", "aria-pressed": picked.has(p.id), title: "Click to select, drag to move, double-click to open" },
      el("div", { class: "hold" }, thumb(p, 160)), el("div", { class: "lab" }, `Page ${i + 1}`), many ? el("div", { class: "from" }, sources.get(p.src).name) : "");
    c.onclick = (e) => {
      if (e.shiftKey) { const [a, b] = [Math.min(anchorPick, i), Math.max(anchorPick, i)]; state.pages.slice(a, b + 1).forEach((q) => picked.add(q.id)); }
      else { picked.has(p.id) ? picked.delete(p.id) : picked.add(p.id); anchorPick = i; }
      markCards();
    };
    c.ondblclick = () => { current = i; picked.clear(); setView("viewer"); };
    c.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); c.onclick(e); grid.children[i]?.focus(); } };
    c.ondragstart = (e) => { if (!picked.has(p.id)) { picked = new Set([p.id]); anchorPick = i; setTimeout(markCards); } e.dataTransfer.setData("text/pd", "1"); e.dataTransfer.effectAllowed = "move"; dragPages = true; setTimeout(() => c.classList.add("drag")); };
    c.ondragend = () => { dragPages = false; clearMarks(); c.classList.remove("drag"); };
    c.ondragover = (e) => { if (!dragPages) return; e.preventDefault(); clearMarks(); const r = c.getBoundingClientRect(); c.classList.add(e.clientX < r.left + r.width / 2 ? "before" : "after"); };
    c.ondrop = (e) => { if (!dragPages) return; e.preventDefault(); e.stopPropagation(); const r = c.getBoundingClientRect(); movePages(i + (e.clientX < r.left + r.width / 2 ? 0 : 1)); };
    return c;
  }));
  grid.scrollTop = y;
}
let dragPages = false;
const clearMarks = () => document.querySelectorAll(".before,.after").forEach((c) => c.classList.remove("before", "after"));
function markCards() {
  const cards = $("#grid").children;
  state.pages.forEach((p, i) => { cards[i].classList.toggle("sel", picked.has(p.id)); cards[i].setAttribute("aria-pressed", picked.has(p.id)); });
  drawBar();
}
function movePages(to) {
  const mine = state.pages.filter((p) => picked.has(p.id));
  const before = state.pages.slice(0, to).filter((p) => !picked.has(p.id)), after = state.pages.slice(to).filter((p) => !picked.has(p.id));
  const next = [...before, ...mine, ...after];
  if (next.some((p, i) => p !== state.pages[i])) commit(next); else clearMarks();
}
function turn(d) {
  commit(state.pages.map((p) => {
    if (!picked.has(p.id)) return p;
    const W = pw(p), H = ph(p);
    return { ...p, rot: (p.rot + d + 360) % 360, items: p.items.map((it) => {
      const cx = it.x + it.w / 2, cy = it.y + it.h / 2;
      const [nx, ny] = d > 0 ? [H - cy, cx] : [cy, W - cx];
      return { ...it, x: nx - it.w / 2, y: ny - it.h / 2, angle: (((it.angle || 0) + d) % 360 + 360) % 360 };
    }) };
  }));
}
function removePages() {
  if (picked.size === state.pages.length) return toast("A PDF needs at least one page, so you can't delete them all.", "bad");
  const n = picked.size;
  commit(state.pages.filter((p) => !picked.has(p.id)));
  toast(`Deleted ${plural(n, "page")}. Undo brings ${n === 1 ? "it" : "them"} back.`);
}
const extract = () => saveDialog(state.pages.filter((p) => picked.has(p.id)), "pages");

/* ================= saving ================= */
const forEngine = (pages) => pages.map((p) => ({ src: p.src, index: p.index, rot: p.rot, edits: p.edits, items: p.items.map((it) => (it.type === "image" ? { ...it, image: images.get(it.key).bytes } : it)) }));
const cleanName = (s, ext) => (seenOnly(s).trim().slice(0, 150).replace(/[\\/:*?"<>|]+/g, "-").replace(new RegExp("\\." + ext + "$", "i"), "") || "document") + "." + ext;
// Opens the system's own Save window, so a finished save is certain and never overwrites by surprise.
async function askWhere(name, ext) {
  if (!window.showSaveFilePicker) return { name };
  const type = ext === "zip" ? { description: "ZIP folder", accept: { "application/zip": [".zip"] } } : { description: "PDF", accept: { "application/pdf": [".pdf"] } };
  asking = true;
  try { return { handle: await showSaveFilePicker({ suggestedName: name, types: [type] }), name }; }
  catch (e) { if (e.name === "AbortError") return null; return { name }; }
  finally { asking = false; }
}
async function write(where, bytes, type, more = "") {
  if (where.handle) {
    const w = await where.handle.createWritable();
    await w.write(bytes); await w.close();
    const f = await where.handle.getFile();
    if (f.size !== bytes.length) throw new Error("The file on disk is not complete. Please save again.");
    toast(`Saved ${f.name} (${mb(f.size)}).${more}`, "good");
  } else {
    const a = el("a", { href: URL.createObjectURL(new Blob([bytes], { type })), download: where.name });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    toast(`${where.name} (${mb(bytes.length)}) was sent to your browser's downloads.`, "good");
  }
}
// Where the system's own Save window exists it asks for the name and the place, so nothing is asked twice.
const canPick = () => !!window.showSaveFilePicker;
// The first save of a file makes a copy. Later ones go to that same copy, until "Save as a new copy" makes another.
async function saveDialog(pages, what, fresh) {
  if (!(await settled())) return;
  pages = what === "all" ? state.pages : pages.map((p) => state.pages.find((q) => q.id === p.id) || p);
  const all = what === "all", items = pages.reduce((n, p) => n + p.items.length, 0), t = tab, old = all && !fresh ? t.copy : null;
  const like = outName + (all ? "-edited" + (t.copies ? "-" + (t.copies + 1) : "") : "-pages");
  let where;
  if (old) {
    try { where = (await old.handle.queryPermission?.({ mode: "readwrite" }) ?? "granted") === "granted" || (await old.handle.requestPermission({ mode: "readwrite" })) === "granted" ? old : null; } catch { where = old; }
    if (!where) return toast(`Not saved. The browser needs your permission to change ${old.name}.`, "bad");
  } else {
    const name = canPick() ? like : await dialog((f, close) => {
      const i = el("input", { type: "text", value: like, "data-focus": "" });
      f.append(el("h2", {}, all ? "Save a copy" : `Save ${plural(pages.length, "page")} as a new PDF`),
        el("p", {}, all ? "This makes a new file. Your original stays as it was." : "The pages also stay in the file you have open."),
        el("label", { class: "f" }, "File name", i),
        items ? el("p", { class: "warn" }, `What you added on top (${plural(items, "item")}) becomes a permanent part of the new file. You can still move ${items === 1 ? "it" : "things"} here and save again.`) : "",
        actions(btn("Cancel", () => close()), submit(f, "Save", () => close(i.value))));
    });
    if (name == null) return;
    where = await askWhere(cleanName(name, "pdf"), "pdf");
  }
  if (!where) return;
  const at = state;
  busy("Saving");
  try {
    const r = await call("build", { forms: state.forms, pages: forEngine(pages) }, { pri: 0, note: busy });
    try { await write(where, r.bytes, "application/pdf", !old && items ? " What you added is now a permanent part of it. You can still change it here and save again." : ""); }
    catch (e) { if (!old) throw e; console.warn(e); t.copy = null; chrome(); busy(); return toast(`Not saved. ${old.name} could not be changed. It may be open in another program, or moved. Close it there, or press Save a copy and pick another place.`, "bad", 12000); }
    if (all) {
      savedState = at;
      if (!old) {
        t.copies = (t.copies || 0) + 1;
        // Only a file made here is written to again. If the original itself was picked, the Save window asks every time.
        const name = where.handle?.name, own = new Set(state.pages.map((p) => sources.get(p.src).name));
        t.copy = name && !own.has(name) ? { handle: where.handle, name } : null;
      }
      chrome(); keepSoon();
    }
  } catch (e) { fail("Not saved.")(e); }
  busy();
}
const saveMenu = () => openMenu($("#saveMore"), [{ name: `Save to ${tab.copy.name}`, more: "Ctrl+S", go: () => saveDialog(state.pages, "all") }, { name: "Save as a new copy", more: "Ctrl+Shift+S", go: () => saveDialog(state.pages, "all", true) }]);

async function compressDialog() {
  if (!(await settled())) return;
  const before = await (async () => { busy("Measuring the file"); try { return (await call("build", { forms: state.forms, pages: forEngine(state.pages) }, { pri: 0 })).bytes.length; } finally { busy(); } })().catch(fail("Could not measure the file."));
  if (!before) return;
  const pick = await dialog((f, close) => {
    // A file that is already under the usual limit gets a goal of about half its size.
    const usual = +load("pd-limit", 10) || 10, goal = usual * 1048576 < before ? usual : Math.max(0.1, Math.round(before / 1048576 * 5) / 10);
    const lim = el("input", { type: "number", class: "in", min: 0.1, step: "any", value: goal });
    const opts = [["target", el("span", {}, "Fit under ", lim, " MB"), "Tries the gentlest setting first and stops as soon as it fits."], ["light", "Keep full quality", "Tidies the file without touching pictures."], ["medium", "Balanced", "Pictures at 200 dpi. Good for printing."], ["strong", "Small", "Pictures at 144 dpi. Good for email and screens."], ["max", "Smallest", "Pictures at 96 dpi. Small print in scans may blur."]];
    f.append(el("h2", {}, "Compress"), el("p", {}, `The file is ${mb(before)} now. Text and line drawings stay sharp. Only pictures and scans lose detail.`),
      ...opts.map(([v, t, d], i) => el("label", { class: "choice" }, el("input", { type: "radio", name: "lv", value: v, checked: v === (goal * 1048576 < before ? "target" : "light") }), el("span", {}, el("b", {}, t), el("small", {}, d)))),
      actions(btn("Cancel", () => close()), submit(f, "Compress", () => { const v = f.elements.lv.value, m = +lim.value; if (v === "target") { if (!(m > 0)) return lim.focus(); if (m !== goal) store("pd-limit", m); } close({ level: v, limit: m }); })));
  });
  if (!pick) return;
  busy("Compressing");
  let r;
  try { r = await call("build", { forms: state.forms, pages: forEngine(state.pages), compress: pick.level, targetBytes: pick.limit * 1048576 }, { pri: 0, note: busy }); }
  catch (e) { return fail("Could not compress.")(e); }
  busy();
  const at = state, after = r.bytes.length, over = pick.level === "target" && after > pick.limit * 1048576;
  const saved = Math.round((1 - after / before) * 100);
  const name = await dialog((f, close) => {
    const i = el("input", { type: "text", value: outName + "-small", "data-focus": "" }), named = canPick();
    f.append(el("h2", {}, over ? `Still over ${pick.limit} MB` : saved > 1 ? "Ready to save" : "Already about as small as it gets"),
      el("div", { class: "sizes" }, el("div", {}, mb(before), " ", el("span", {}, "before")), el("div", {}, mb(after), " ", el("span", {}, saved > 1 ? `after, ${saved}% smaller` : "after"))),
      over ? el("p", { class: "warn" }, "Even the strongest setting wasn't enough. Splitting the file into two is the next best option.")
        : r.images ? el("p", { class: "warn" }, `${plural(r.images, "picture")} lost some detail (${({ medium: "200", strong: "144", max: "96" })[r.level]} dpi). Check fine lines and small text in scans before you send it.`)
        : el("p", {}, "No picture quality was lost."),
      named ? "" : el("label", { class: "f" }, "File name", i), actions(btn("Cancel", () => close()), submit(f, "Save", () => close(i.value))));
  });
  if (name == null) return;
  const where = await askWhere(cleanName(name, "pdf"), "pdf");
  if (!where) return;
  try { await write(where, r.bytes, "application/pdf"); savedState = at; chrome(); keepSoon(); } catch (e) { fail("Not saved.")(e); }
}

async function splitDialog() {
  if (!(await settled())) return;
  const n = state.pages.length;
  if (n < 2) return toast("This file has one page, so there is nothing to split.");
  const groups = await dialog((f, close) => {
    const every = el("input", { type: "number", class: "in", min: 1, max: n - 1, value: Math.min(n - 1, 5) });
    const ranges = el("input", { type: "text", value: `1-${Math.ceil(n / 2)}, ${Math.ceil(n / 2) + 1}-${n}`, "aria-label": "Page ranges" });
    const err = el("p", { class: "err", role: "alert" });
    const opt = (v, t, d, on) => el("label", { class: "choice" }, el("input", { type: "radio", name: "how", value: v, checked: on }), el("span", {}, el("b", {}, t), d));
    f.append(el("h2", {}, "Split into several PDFs"), el("p", {}, `${n} pages. The new files are saved together in one ZIP folder.`),
      opt("ranges", "By page ranges", el("span", {}, ranges, el("br"), el("small", {}, "One file for each range.")), true), opt("every", el("span", {}, "Every ", every, " pages"), "", false), opt("each", "One file per page", "", false), err,
      actions(btn("Cancel", () => close()), submit(f, "Split", () => {
        const how = f.elements.how.value;
        try {
          if (how === "ranges") return close(parsePages(ranges.value, n));
          const k = how === "each" ? 1 : Math.floor(+every.value);
          if (!(k >= 1)) throw new Error("Write how many pages each file should have.");
          const g = []; for (let i = 1; i <= n; i += k) g.push([i, Math.min(n, i + k - 1)]);
          close(g);
        } catch (e) { err.textContent = e.message; }
      })));
    for (const i of [every, ranges]) i.onfocus = () => { i.closest(".choice").querySelector("[type=radio]").checked = true; };
  });
  if (!groups) return;
  const where = await askWhere(cleanName(outName + "-split", "zip"), "zip");
  if (!where) return;
  try {
    const files = {};
    for (const [i, [a, b]] of groups.entries()) {
      busy(`Making file ${i + 1} of ${groups.length}`);
      const r = await call("build", { pages: forEngine(state.pages.slice(a - 1, b)) }, { pri: 0 });
      let nm = `${cleanName(outName, "pdf").slice(0, -4)} p${a}${b > a ? "-" + b : ""}`; while (files[nm + ".pdf"]) nm += " copy";
      files[nm + ".pdf"] = [r.bytes, { level: 0 }];
    }
    await write(where, zipSync(files), "application/zip");
  } catch (e) { fail("Not saved.")(e); }
  busy();
}

/* ================= comparing two files ================= */
// The two files open as sources of their own in a tab of its own, so nothing here can change the person's work.
async function compareDialog() {
  if (occupied() || !(await settled())) return;
  if (noEngine) return usable([]);
  const opts = [];
  for (const t of tabs) {
    const s = t === tab ? { state, past, savedState } : t, ids = [...new Set(s.state.pages.map((p) => p.src))];
    if (!s.state.pages.length) continue;
    opts.push({ name: tabName(t), label: tabName(t), t });
    if (ids.length === 1 && (s.past.length || tabDirty(t))) opts.push({ name: tabName(t) + " (as opened)", label: tabName(t) + ", as it was before your changes", src: ids[0], from: t });
  }
  const mine = opts.find((o) => o.t === tab);
  let b = mine || null, a = opts.find((o) => o.t && o !== b && b) || opts.find((o) => o.from === tab) || null;
  if (a?.t && b && tabs.indexOf(a.t) > tabs.indexOf(b.t)) [a, b] = [b, a]; // the file opened first counts as the older one
  const got = await dialog((f, close) => {
    const err = el("p", { class: "err", role: "alert" }), box = el("div");
    const file = el("input", { type: "file", accept: ".pdf,.png,.jpg,.jpeg,application/pdf,image/png,image/jpeg", multiple: true, hidden: true });
    let forA = true;
    file.onchange = () => {
      const add = usable(file.files).slice(0, 2).map((x) => ({ name: x.name.replace(/\.[^.]+$/, ""), label: x.name, file: x }));
      file.value = ""; if (!add.length) return;
      opts.push(...add);
      // Two files at once: the one saved earlier is taken as the older one.
      if (add.length === 2) { add.sort((x, y) => x.file.lastModified - y.file.lastModified); [a, b] = add; } else if (forA) a = add[0]; else b = add[0];
      draw();
    };
    const row = (label, now, set, first) => {
      const s = el("select", { "aria-label": label, onchange: () => { set(opts[s.value] || null); err.textContent = ""; } }, el("option", { value: "" }, "Not chosen yet"), ...opts.map((o, i) => el("option", { value: i }, o.label)));
      s.value = now ? opts.indexOf(now) : "";
      return el("div", { class: "side2 " + (first ? "old" : "new") }, el("b", {}, label), el("div", {}, s, btn("Choose a file", () => { forA = first; file.click(); })));
    };
    const draw = () => box.replaceChildren(row("Older file", a, (v) => { a = v; }, true), row("Newer file", b, (v) => { b = v; }, false), el("button", { class: "link", type: "button", onclick: () => { [a, b] = [b, a]; draw(); } }, "Swap older and newer"));
    draw();
    f.append(el("h2", {}, "Compare two PDFs"), el("p", {}, "See what was added, removed or changed from one to the other. Neither file is changed."), box, file, err,
      actions(btn("Cancel", () => close()), submit(f, "Compare", () => { if (!a || !b) err.textContent = "Choose two files first."; else if (a === b) err.textContent = "Choose two different files."; else close([a, b]); })));
  });
  if (got) await compare(got[0], got[1]);
}
async function bytesOf(o) {
  if (o.file) return { bytes: await o.file.arrayBuffer(), name: o.file.name };
  if (o.src != null) { const s = sources.get(o.src); return { bytes: await s.blob.arrayBuffer(), name: s.name, password: s.password }; }
  const s = o.t === tab ? { state, past } : o.t, ids = [...new Set(s.state.pages.map((p) => p.src))];
  if (ids.length === 1 && !s.past.length && !tabDirty(o.t)) return bytesOf({ src: ids[0] });
  return { bytes: (await call("build", { forms: s.state.forms, pages: forEngine(s.state.pages) }, { pri: 0 })).bytes, name: o.name + ".pdf" };
}
async function compare(a, b) {
  const ids = [], drop = () => { for (const id of ids) { sources.delete(id); call("close", { id }); } };
  const files = [];
  try {
    for (const o of [a, b]) {
      busy(`Opening ${o.name}`);
      const { bytes, name, password } = await bytesOf(o), r = await openBytes(name, bytes, password);
      if (!r) { busy(); return drop(); }
      ids.push(r.id); files.push(r);
    }
  } catch (e) { drop(); return fail("Could not compare these files.")(e); }
  busy();
  if (!(await freeTab())) return drop();
  tab.srcs.push(...ids);
  const c = (tab.cmp = { names: [a.name, b.name], files, list: [], rows: [], status: "Reading the files", at: null, mode: "side", zoom: 0, x: 0, y: 0 });
  view = "compare"; setView("compare");
  analyse(c).catch((e) => { if (c.gone) return; console.error(e); c.status = ""; c.failed = plain(e); if (tab.cmp === c) side(); });
}
const LOOK = 24;
async function analyse(c) {
  const say = (t) => { c.status = t; if (tab.cmp === c) { const n = $("#cstat"); if (n) n.textContent = t; } };
  const width = (g, i, n) => { const h = hitBox({ g, i, n }); return { from: h.from, w: h.w }; };
  const all = c.files[0].pages.length + c.files[1].pages.length, sides = [[], []];
  let done = 0;
  c.skipped = 0;
  for (const [n, f] of c.files.entries()) for (let i = 0; i < f.pages.length; i++) {
    if (all > 6) say(`Reading page ${++done} of ${all}`);
    const { lines } = await call("text", { src: f.id, index: i, rot: 0, edits: {}, quick: true }, { pri: 1 }).catch(() => ({ lines: [] }));
    if (c.gone) return;
    const p = { ...f.pages[i], words: C.wordsOf(joined(lines), i, width) };
    if (p.words.length < 12) p.look = await call("render", { src: f.id, index: i, rot: 0, edits: {}, scale: LOOK / Math.max(p.w, p.h) }, { pri: 1 }).then((r) => {
      const o = new Float32Array(LOOK * LOOK);
      for (let y = 0; y < Math.min(LOOK, r.height); y++) for (let x = 0; x < Math.min(LOOK, r.width); x++) { const k = (y * r.width + x) * 4; o[y * LOOK + x] = 255 - (r.data[k] + r.data[k + 1] + r.data[k + 2]) / 3; }
      return o;
    }).catch(() => null);
    sides[n].push(p);
    if (c.gone) return;
  }
  say("Comparing the words"); await new Promise((k) => setTimeout(k));
  const [A, B] = sides, rows = C.pairPages(A, B);
  C.matchWords(A, B, rows);
  c.sides = sides; c.rows = rows;
  const { list } = C.textChanges(A, B, rows);
  rows.forEach((r, row) => {
    if (r.b == null) list.push({ kind: "removed", page: true, row, y: -1, title: `Page ${r.a + 1} was removed`, note: r.spill ? "Its text is now on other pages." : "", a: [], b: [] });
    else if (r.a == null) list.push({ kind: "added", page: true, row, y: -1, title: `Page ${r.b + 1} is new`, note: r.spill ? "Its text comes from other pages." : "", a: [], b: [] });
    else {
      if (r.moved) list.push({ kind: "moved", page: true, row, y: -1, title: `Page ${r.a + 1} moved to page ${r.b + 1}`, a: [], b: [] });
      const p = A[r.a], q = B[r.b];
      if (Math.abs(p.w - q.w) > 2 || Math.abs(p.h - q.h) > 2) list.push({ kind: "changed", page: true, row, y: -0.5, title: "The page size changed", note: `${inches(p)} before, ${inches(q)} now`, a: [], b: [] });
    }
  });
  const order = () => list.sort((x, y) => x.row - y.row || x.y - y.y);
  c.list = order();
  if (tab.cmp === c) { drawCompare(); side(); }
  for (const [n, r] of rows.entries()) {
    if (r.a == null || r.b == null) continue;
    say(`Checking drawings and pictures, ${n + 1} of ${rows.length}`);
    const p = A[r.a], q = B[r.b], scale = Math.min(2, 1500 / Math.max(p.w, p.h, q.w, q.h));
    const shot = (f, i) => call("render", { src: f.id, index: i, rot: 0, edits: {}, scale }, { pri: 2 });
    let P, Q;
    try { P = await shot(c.files[0], r.a); Q = await shot(c.files[1], r.b); } catch { c.skipped++; continue; }
    if (c.gone) return;
    const v = C.lookChanges(P, Q, p.words, q.words, scale);
    r.shift = v.shift;
    const add = [];
    if (v.all) add.push({ kind: "changed", look: true, row: n, y: 0, title: "This page looks different all over", note: "It may be a scan or another drawing. Compare it by eye, or try On top of each other.", a: [], b: [] });
    if (v.fonts) add.push({ kind: "changed", look: true, row: n, y: 0, title: "The lettering of this page looks different", note: "The words themselves are compared above.", a: [], b: [] });
    for (const g of C.groupBoxes(v.a, v.b)) add.push({ kind: g.a.length && g.b.length ? "changed" : g.b.length ? "added" : "removed", look: true, row: n, y: Math.min(...[...g.a, ...g.b].map((x) => x[1])),
      title: `Drawing or picture ${g.a.length && g.b.length ? "changed" : g.b.length ? "added" : "removed"}`, a: g.a.map((box) => ({ page: r.a, box })), b: g.b.map((box) => ({ page: r.b, box })) });
    for (let i = 0; i < v.odd.length; ) {
      let e = i + 1; while (e < v.odd.length && v.odd[e].at === v.odd[e - 1].at + 1) e++;
      const ws = v.odd.slice(i, e); i = e;
      add.push({ kind: "changed", look: true, row: n, y: ws[0].y, title: `“${short(ws.map((w) => w.t).join(" "), 80)}” looks different`, note: "Same words, but crossed out, marked, or in another colour or style.", a: C.marks(ws), b: C.marks(ws.map((w) => w.mate)) });
    }
    // What reads differently but looks the same is no difference.
    if (v.ghosts.length) { const g = new Set(v.ghosts), was = list.length; for (let i = list.length - 1; i >= 0; i--) if (list[i].words?.every((w) => g.has(w))) { if (c.at === list[i]) c.at = null; list.splice(i, 1); } if (list.length < was && !add.length) { if (tab.cmp === c) { drawMarks(n); side(); } } }
    if (add.length) { list.push(...add); order(); if (tab.cmp === c) { drawMarks(n); side(); } }
    await new Promise((k) => setTimeout(k));
  }
  c.status = ""; c.done = true;
  if (tab.cmp === c) side();
}
const short = (t, n) => (t.length > n ? t.slice(0, n - 1).trimEnd() + "…" : t);
const inches = (p) => [p.w, p.h].map((v) => Math.round((v / 72) * 10) / 10).join(" × ") + " in";

function compareSide(s) {
  const c = tab.cmp; if (!c) return;
  const y = s.of === c ? s.scrollTop : 0, n = c.list.length;
  s.of = c;
  const what = (m) => (m.title ? [el("span", {}, m.title), m.note ? el("small", {}, m.note) : ""] : el("span", {}, m.before ? el("em", {}, short(m.before, 60) + " ") : "", m.was ? el("del", {}, short(m.was, 220)) : "", m.was && m.now ? " " : "", m.now ? el("ins", {}, short(m.now, 220)) : "", m.after ? el("em", {}, " " + short(m.after, 60)) : ""));
  const kids = [];
  c.list.slice(0, 500).forEach((m, i) => {
    const r = c.rows[m.row];
    if (!i || c.list[i - 1].row !== m.row) kids.push(el("h3", {}, r.b != null ? `Page ${r.b + 1}` : `Page ${r.a + 1} of the older file`));
    const b = el("button", { class: "chg " + m.kind + (c.at === m ? " on" : ""), onclick: () => goChange(m) }, el("b", {}, { added: "Added", removed: "Removed", changed: "Changed", moved: "Moved" }[m.kind]), ...[what(m)].flat());
    b.change = m; kids.push(b);
  });
  if (n > 500) kids.push(el("p", {}, `Only the first 500 of ${n} differences are listed. All are marked on the pages.`));
  s.replaceChildren(el("h2", {}, n ? plural(n, "difference") : c.failed ? "Could not compare" : c.done ? "No differences found" : "Comparing"),
    el("p", { id: "cstat", role: "status" }, c.failed || c.status || (n ? "Words that only moved to another place are not listed." : "The words, drawings and pictures of both files match.")),
    c.done && c.skipped ? el("p", { class: "warn" }, `${plural(c.skipped, "page")} could not be drawn, so only the words were compared there.`) : "",
    el("div", { id: "clist" }, ...kids));
  s.scrollTop = y;
  countChanges();
}
function countChanges() {
  const c = tab.cmp, i = c.list.indexOf(c.at), t = $("#ccount"); if (!t) return;
  t.textContent = c.list.length ? (i < 0 ? plural(c.list.length, "difference") : `${i + 1} of ${c.list.length}`) : "";
  $("#cprev").disabled = $("#cnext").disabled = !c.list.length;
}
function stepChange(d) { const c = tab.cmp, n = c.list.length; if (n) goChange(c.list[c.at ? (c.list.indexOf(c.at) + d + n) % n : d > 0 ? 0 : n - 1]); }
function goChange(m) {
  const c = tab.cmp, box = $("#cscroll"), r = c.rows[m.row], mark = m.b[0] || m.a[0];
  c.at = m;
  for (const b of document.querySelectorAll(".chg")) { b.classList.toggle("on", b.change === m); if (b.change === m) { const o = $("#side"), v = o.getBoundingClientRect(), k = b.getBoundingClientRect(); if (k.top < v.top + 8) o.scrollTop -= v.top + 8 - k.top; else if (k.bottom > v.bottom - 8) o.scrollTop += k.bottom - v.bottom + 8; } }
  countChanges();
  const y = r.top + (mark ? CLAB + mark.box[1] * c.scale - box.clientHeight / 3 : 0);
  if (!mark || y > box.scrollTop + box.clientHeight / 3 || y < box.scrollTop - box.clientHeight / 2 || y < box.scrollTop) box.scrollTop = Math.max(0, y);
  if (mark) { const x = mark.box[0] * c.scale, w = c.mode === "side" ? box.clientWidth / 2 : box.clientWidth; if (x < box.scrollLeft + 20 || x > box.scrollLeft + w - 80) box.scrollLeft = x - w / 3; }
  for (const n of document.querySelectorAll(".cm")) n.classList.toggle("on", n.change === m);
  paintCompare();
}
const CLAB = 30, CGAP = 16;
function showCompare() {
  const c = tab.cmp, bar = $("#cbar"), way = (m, t) => el("button", { class: "btn", "aria-pressed": c.mode === m, onclick: () => { keepPlace(() => { c.mode = m; }); showCompare(); } }, t);
  bar.replaceChildren(el("div", { class: "ways", role: "group", "aria-label": "How to show the pages" }, way("side", "Side by side"), way("over", "On top of each other")),
    el("span", { class: "keyb" }, el("i", { class: "old" }), "Only in the older file", el("i", { class: "new" }), "Only in the newer file"),
    el("div", { class: "end" }, el("span", { id: "ccount" }), el("button", { class: "ib", id: "cprev", title: "Previous difference (P)", "aria-label": "Previous difference", onclick: () => stepChange(-1) }, icon("up")), el("button", { class: "ib", id: "cnext", title: "Next difference (N)", "aria-label": "Next difference", onclick: () => stepChange(1) }, icon("down"))));
  drawCompare();
  const box = $("#cscroll"); box.scrollTop = c.y; box.scrollLeft = c.x;
  countChanges(); paintCompare();
}
function keepPlace(fn) { // keeps the same part of the pages in view when their size changes
  const c = tab.cmp, box = $("#cscroll"), i = Math.max(0, c.rows.findLastIndex((r) => r.top <= box.scrollTop + 1)), r = c.rows[i], f = r ? (box.scrollTop - r.top) / (r.high || 1) : 0;
  fn(); layCompare();
  if (r) c.y = r.top + f * r.high;
}
function zoomCompare(z, how) {
  const c = tab.cmp, x = $("#cscroll").scrollLeft / c.scale;
  keepPlace(() => { c.zoom = z ? Math.min(8, Math.max(0.1, z)) : 0; c.fit = how || undefined; });
  c.x = x * c.scale; showCompare();
}
function layCompare() {
  const c = tab.cmp, box = $("#cscroll"), [A, B] = c.sides || [[], []];
  const wide = Math.max(1, ...A.map((p) => p.w), ...B.map((p) => p.w)), room = (c.mode === "side" ? (box.clientWidth - CGAP) / 2 : box.clientWidth) - CGAP * 2;
  const tall = Math.max(1, ...A.map((p) => p.h), ...B.map((p) => p.h));
  c.scale = c.zoom || fitScale(c.fit ?? true, room, box.clientHeight - CLAB - CGAP, wide, tall);
  let y = 0;
  for (const r of c.rows) { r.top = y; r.high = Math.round(Math.max(r.a != null ? A[r.a].h : 0, r.b != null ? B[r.b].h : 0) * c.scale) + CLAB + CGAP; y += r.high; }
  c.high = y; c.over = Math.max(0, wide * c.scale - room);
}
let cnodes = [];
function drawCompare() {
  const c = tab.cmp, box = $("#cscroll"), [A, B] = c.sides || [[], []];
  layCompare();
  const col = (r, side) => {
    const i = r[side], p = i == null ? null : (side === "a" ? A : B)[i];
    return el("div", { class: "ccol" }, el("div", { class: "clab " + (side === "a" ? "old" : "new") }, p ? `${c.names[side === "a" ? 0 : 1]}, page ${i + 1}` : side === "a" ? "Not in the older file" : "Not in the newer file"),
      p ? page(r, side, p) : el("div", { class: "cnone" }));
  };
  const page = (r, side, p) => { const n = el("div", { class: "cpage", style: { width: Math.round(p.w * c.scale) + "px", height: Math.round(p.h * c.scale) + "px" } }, el("canvas"), el("div", { class: "cmarks" })); n.side = side; return n; };
  cnodes = c.rows.map((r) => {
    const n = el("div", { class: "crow m-" + c.mode, style: { height: r.high + "px" } });
    if (c.mode === "side") n.append(col(r, "a"), col(r, "b"));
    else {
      const p = r.a != null ? A[r.a] : B[r.b], q = r.b != null ? B[r.b] : p;
      n.append(el("div", { class: "ccol" }, el("div", { class: "clab" }, r.a != null && r.b != null ? `Page ${r.a + 1} of the older file and page ${r.b + 1} of the newer one` : r.a != null ? `Page ${r.a + 1}, only in the older file` : `Page ${r.b + 1}, only in the newer file`),
        page(r, "both", { w: Math.max(p.w, q.w), h: Math.max(p.h, q.h) })));
    }
    return n;
  });
  $("#cwide").style.width = box.clientWidth + c.over + "px";
  $("#cwide").replaceChildren(el("div", { class: "cin", style: { width: box.clientWidth + "px" } }, ...cnodes));
  c.rows.forEach((r, i) => drawMarks(i));
  showZoom(c.scale);
  paintCompare();
}
function drawMarks(i) {
  const c = tab.cmp, r = c.rows[i];
  for (const pg of cnodes[i]?.querySelectorAll(".cpage") || []) {
    const out = [];
    for (const m of c.list) for (const side of pg.side === "both" ? ["a", "b"] : [pg.side]) for (const k of m[side]) if (k.page === r[side]) {
      const [dx, dy] = pg.side === "both" && side === "b" && r.shift ? r.shift : [0, 0], b = k.box, s = c.scale;
      const n = el("div", { class: `cm ${side === "a" ? "old" : "new"}${m.look ? " look" : ""}${c.at === m ? " on" : ""}`, title: { added: "Added", removed: "Removed", changed: "Changed", moved: "Moved" }[m.kind], style: { left: (b[0] - dx) * s - 2 + "px", top: (b[1] - dy) * s - 1 + "px", width: (b[2] - b[0]) * s + 4 + "px", height: (b[3] - b[1]) * s + 2 + "px" }, onclick: () => goChange(m) });
      n.change = m; out.push(n);
    }
    pg.lastChild.replaceChildren(...out);
  }
}
// The picture of one page, or of both on top of each other: red is only in the older one, blue only in the newer one.
async function comparePic(c, r, side, scale, clip, opt) {
  const get = async (k) => { const f = c.files[k === "a" ? 0 : 1], [dx, dy] = k === "b" && side === "both" && r.shift ? r.shift : [0, 0];
    const cl = clip || (side === "both" ? [0, 0, clipW, clipH] : null);
    return r[k] == null ? null : call("render", { src: f.id, index: r[k], rot: 0, edits: {}, scale, clip: cl && cl.map((v, i) => Math.round(v + (i % 2 ? dy : dx) * scale)) }, opt); };
  if (side !== "both") return get(side);
  const [A, B] = c.sides, P = r.a != null ? A[r.a] : B[r.b], Q = r.b != null ? B[r.b] : P, clipW = Math.ceil(Math.max(P.w, Q.w) * scale), clipH = Math.ceil(Math.max(P.h, Q.h) * scale);
  const p = await get("a"), q = await get("b"), z = p || q;
  if (!z || (r.a != null && !p) || (r.b != null && !q)) return null;
  const out = new Uint8ClampedArray(z.width * z.height * 4), grey = (s, x, y) => { if (!s || x >= s.width || y >= s.height) return 255; const i = (y * s.width + x) * 4; return s.data[i] * 0.3 + s.data[i + 1] * 0.59 + s.data[i + 2] * 0.11; };
  for (let y = 0, i = 0; y < z.height; y++) for (let x = 0; x < z.width; x++, i += 4) {
    const o = grey(p, x, y), n = grey(q, x, y), low = Math.min(o, n);
    // ink of both: black. Only the older one: red. Only the newer one: blue.
    const d = o - n; // above 0: more ink in the newer page
    out[i] = low + (d < 0 ? -d * 0.82 : d * 0.05); out[i + 1] = low + (d < 0 ? -d * 0.12 : d * 0.36); out[i + 2] = low + (d < 0 ? -d * 0.1 : d * 0.85); out[i + 3] = 255;
  }
  return { width: z.width, height: z.height, data: out };
}
let cdetail;
function paintCompare() {
  const c = tab.cmp, box = $("#cscroll");
  if (view !== "compare" || !c) return;
  box.style.setProperty("--x", -Math.round(box.scrollLeft) + "px");
  c.x = box.scrollLeft; c.y = box.scrollTop;
  const y0 = box.scrollTop, y1 = y0 + box.clientHeight, dpr = Math.min(2, devicePixelRatio || 1);
  c.rows.forEach((r, i) => {
    const see = r.top < y1 && r.top + r.high > y0, close = r.top < y1 + box.clientHeight && r.top + r.high > y0 - box.clientHeight;
    for (const pg of cnodes[i]?.querySelectorAll(".cpage") || []) {
      if (!close) { if (pg.key) { pg.key = null; pg.firstChild.width = 0; pg.querySelector(".cdet")?.remove(); } continue; }
      const scale = Math.min(c.scale * dpr, Math.sqrt(MAXPX / ((pg.offsetWidth / c.scale) * (pg.offsetHeight / c.scale)))), key = scale.toFixed(3) + (pg.side === "both" ? r.shift : "");
      if (pg.key === key) continue;
      pg.key = key;
      comparePic(c, r, pg.side, scale, null, { pri: see ? 0 : 2, stale: () => !pg.isConnected || pg.key !== key }).then((v) => { if (v && pg.key === key) put(pg.firstChild, v); }).catch((e) => { if (!pg.querySelector(".heavy")) pg.append(el("div", { class: "heavy" }, el("b", {}, "This page could not be drawn"), el("span", {}, plain(e)))); });
    }
  });
  clearTimeout(cdetail);
  cdetail = setTimeout(() => { // zoomed far in: the part in view at full sharpness
    if (tab.cmp !== c) return;
    const v = box.getBoundingClientRect();
    for (const [i, r] of c.rows.entries()) for (const pg of cnodes[i]?.querySelectorAll(".cpage") || []) {
      if (!pg.key) continue;
      const full = c.scale * dpr, old = pg.querySelector(".cdet");
      if (full <= Math.sqrt(MAXPX / ((pg.offsetWidth / c.scale) * (pg.offsetHeight / c.scale))) * 1.02) { old?.remove(); continue; }
      const p = pg.getBoundingClientRect(), h = pg.parentNode.getBoundingClientRect();
      const k = [Math.max(p.left, h.left, v.left) - p.left, Math.max(p.top, v.top) - p.top, Math.min(p.right, h.right, v.right) - p.left, Math.min(p.bottom, v.bottom) - p.top].map(Math.round);
      if (k[2] <= k[0] || k[3] <= k[1]) continue;
      const key = k + "|" + full + r.shift;
      if (old?.key === key) continue;
      pg.want = key;
      comparePic(c, r, pg.side, full, k.map((n) => Math.round(n * dpr)), { pri: 1, stale: () => pg.want !== key || !pg.isConnected }).then((q) => {
        if (!q || pg.want !== key || !pg.isConnected) return;
        const n = el("canvas", { class: "cdet", style: { left: k[0] + "px", top: k[1] + "px", width: k[2] - k[0] + "px", height: k[3] - k[1] + "px" } });
        put(n, q); n.key = key; pg.querySelector(".cdet")?.remove(); pg.firstChild.after(n);
      }).catch(console.error);
    }
  }, 140);
}
$("#cscroll").addEventListener("scroll", () => requestAnimationFrame(paintCompare), { passive: true });
$("#cscroll").addEventListener("wheel", (e) => { if (!e.ctrlKey) return; e.preventDefault(); zoomTo(zoomNow() * Math.exp(-e.deltaY / 300)); }, { passive: false });
let cwas = 0;
new ResizeObserver(() => { const w = $("#cscroll").clientWidth; if (view === "compare" && tab.cmp && w && w !== cwas) { cwas = w; keepPlace(() => {}); showCompare(); } }).observe($("#cscroll"));

/* ================= keys, drops, start ================= */
$("#openBtn").onclick = () => choose(); $("#startOpen").onclick = () => choose(); $("#startCompare").onclick = () => tool("compare");
$("#saveBtn").onclick = () => saveDialog(state.pages, "all"); $("#saveMore").onclick = saveMenu;
$("#findBtn").onclick = openFind; $("#printBtn").onclick = printFile;
$("#undo").onclick = undo; $("#redo").onclick = redo;
addEventListener("keydown", (e) => {
  if ($("#dlg").open || !$("#busy").hidden) return;
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName) || document.activeElement?.isContentEditable;
  const c = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
  if (c && k === "s") { e.preventDefault(); if (state.pages.length) saveDialog(state.pages, "all", e.shiftKey); return; }
  if (c && k === "o") { e.preventDefault(); return choose(); }
  if (c && k === "f") { e.preventDefault(); return openFind(); }
  if (c && k === "p") { e.preventDefault(); return printFile(); }
  if (c && k === "g" && !$("#pgbox").hidden) { e.preventDefault(); return $("#pnum").focus(); }
  if (typing) return;
  if (c && k === "z") { e.preventDefault(); return e.shiftKey ? redo() : undo(); }
  if (c && k === "y") { e.preventDefault(); return redo(); }
  if (c && (k === "=" || k === "+")) { e.preventDefault(); return $("#zin").click(); }
  if (c && k === "-") { e.preventDefault(); return $("#zout").click(); }
  if (c && k === "0") { e.preventDefault(); return fitTo("width"); }
  if (c && k === "a" && view !== "organize") { e.preventDefault(); return selectPage(); }
  if (view === "compare") { if (!c && (k === "n" || k === "p")) stepChange(k === "n" ? 1 : -1); return; }
  // Page keys move the page wherever the focus is, such as on the tool just clicked.
  const room = { viewer, compare: $("#cscroll"), organize: $("#grid") }[view];
  if (!c && !e.altKey && !e.shiftKey && room && !room.contains(document.activeElement)) {
    const to = { pagedown: room.clientHeight * 0.9, pageup: room.clientHeight * -0.9, home: -1e9, end: 1e9 }[k];
    if (to) { e.preventDefault(); room.scrollTop += to; return; }
    if (document.activeElement === document.body && !thing && !selItem && /^arrow(up|down)$/.test(k)) { e.preventDefault(); room.scrollTop += k === "arrowdown" ? 60 : -60; return; }
  }
  if (view === "organize") {
    if (c && k === "a") { e.preventDefault(); picked = new Set(state.pages.map((p) => p.id)); return markCards(); }
    if ((k === "delete" || k === "backspace") && picked.size) { e.preventDefault(); return removePages(); }
    if (k === "escape") { picked.clear(); return markCards(); }
    return;
  }
  if (sketch) {
    if (k === "escape") return stopDraw();
    if (k === "enter") { e.preventDefault(); return finishDraw(); }
    if (k === "backspace") { e.preventDefault(); return backDraw(); }
  }
  if (k === "escape" && thing) { closePop(); return letGo(); }
  if (thing) {
    if (k === "delete" || k === "backspace") { e.preventDefault(); return removeThing(); }
    const d = { arrowleft: [-1, 0], arrowright: [1, 0], arrowup: [0, -1], arrowdown: [0, 1] }[k], n = e.shiftKey ? 10 : 1;
    if (d) { e.preventDefault(); return nudge(d[0] * n, d[1] * n); }
  }
  if (k === "escape") { if (pop) dropPop(); else if (mode !== "select") setMode(placing ? placing.from : "select"); else if (selItem) { selItem = null; drawLayers(); } return; }
  const f = selItem && findItem(selItem);
  if (f) {
    if (k === "delete" || k === "backspace") { e.preventDefault(); return removeItem(f.p.id, f.it.id); }
    const d = { arrowleft: [-1, 0], arrowright: [1, 0], arrowup: [0, -1], arrowdown: [0, 1] }[k];
    if (d) { e.preventDefault(); closePop(); const s = e.shiftKey ? 10 : 1; return updateItem(f.p.id, f.it.id, (i) => keepOn(f.p, i, i.x + d[0] * s, i.y + d[1] * s)); }
  }
});
let depth = 0;
const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
addEventListener("dragenter", (e) => { if (hasFiles(e)) { depth++; $("#dropover").hidden = false; $("#dropover").textContent = view === "organize" ? "Drop to add these pages at the end" : "Drop to open"; } });
addEventListener("dragleave", (e) => { if (hasFiles(e) && --depth <= 0) { depth = 0; $("#dropover").hidden = true; } });
addEventListener("dragover", (e) => { if (hasFiles(e)) e.preventDefault(); });
addEventListener("drop", (e) => { if (!hasFiles(e)) return; e.preventDefault(); depth = 0; $("#dropover").hidden = true; if (!occupied()) (view === "organize" ? addFiles : openFiles)(e.dataTransfer.files); });
addEventListener("beforeunload", (e) => { if (tabs.some(tabDirty) || (pop?.take && pop.take())) e.preventDefault(); });
takeOut(blankTab());
chrome();
$("#ver").textContent = `Version ${VERSION}`;
offerLast();

/* ================= installing from the website ================= */
// The file on disk has no server behind it, so all of this is only for the website.
let offer = null, copying = false, launching = 0, turnOf = Promise.resolve();
// "Open with PDF Desk" in Windows: the browser hands the files to the installed app, and each opens in a tab.
window.launchQueue?.setConsumer(({ files }) => { if (files?.length) { launching++; turnOf = turnOf.then(() => handed(files)); } });
async function handed(files) {
  try {
    let got;
    try { got = await Promise.all(files.map((h) => h.getFile())); }
    catch (e) { console.warn(e); return toast(e.name === "NotAllowedError" ? "The browser was not allowed to open that file. Click Choose files and pick it there." : "That file could not be read. It may have been moved or renamed. Click Choose files and pick it there.", "bad"); }
    if (occupied()) toast(`${got.length > 1 ? plural(got.length, "file") : got[0].name} will open when you finish here.`);
    while (occupied()) await new Promise((k) => setTimeout(k, 250));
    // This way skips the start screen, so work left on the same file has to be offered here.
    const left = got.length === 1 && (await leftBehind().catch(() => [])).find((x) => x.st.name === got[0].name.replace(/\.[^.]+$/, ""));
    const pick = left && (await dialog((f, close) => f.append(el("h2", {}, "Continue where you left off?"),
      el("p", {}, `You have changes to ${left.st.name} from ${when(left.st.t)} that were never saved.`),
      actions(btn("Discard changes", () => close("discard"), "danger"), btn("Open without them", () => close()), el("button", { class: "btn primary", type: "button", "data-focus": "", onclick: () => close("continue") }, "Continue")))));
    if (pick === "continue") { if (await freeTab()) await bringBack(left.id, left.st); return; }
    if (pick === "discard") forget(left.id);
    await openTabs(got);
  } catch (e) { fail("Could not open that file.")(e); }
  finally { launching--; }
}
addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); offer = e; $("#install").hidden = false; });
addEventListener("appinstalled", () => { offer = null; $("#install").hidden = true; toast("PDF Desk is installed. Open it from your desktop or Start menu, or right-click a PDF and choose Open with.", "good"); });
$("#install button").onclick = async () => {
  const e = offer; if (!e) return;
  offer = null; $("#install").hidden = true; // the browser lets each offer be used once and makes a new one later
  try { await e.prompt(); } catch (x) { console.warn(x); }
};
if (/^https?:$/.test(location.protocol) && window.top === window) {
  document.head.append(el("link", { rel: "manifest", href: "manifest.webmanifest" }), el("link", { rel: "apple-touch-icon", href: "icons/maskable-512.png" }));
  addEventListener("load", keepCopy);
  if (document.readyState === "complete") keepCopy();
}
async function keepCopy() {
  if (copying || !navigator.serviceWorker) return;
  copying = true;
  const idle = () => !launching && tabs.length === 1 && !state.pages.length && !tab.cmp && $("#busy").hidden && !$("#dlg").open;
  let had = !!navigator.serviceWorker.controller, asked = false;
  // A new version takes over only while nothing is open, so work is never interrupted.
  navigator.serviceWorker.addEventListener("controllerchange", () => { if (had && asked && idle()) location.reload(); had = true; });
  const ready = (w) => {
    if (!navigator.serviceWorker.controller) return;
    if (idle()) { asked = true; w.postMessage("use-new-version"); } else toast("A new version of PDF Desk is ready. You get it the next time you open the app.", "", 8000);
  };
  try {
    const reg = await navigator.serviceWorker.register("sw.js");
    if (reg.waiting) ready(reg.waiting);
    reg.addEventListener("updatefound", () => { const w = reg.installing; w?.addEventListener("statechange", () => { if (w.state === "installed") ready(w); }); });
  } catch (e) { console.warn(e); }
}
