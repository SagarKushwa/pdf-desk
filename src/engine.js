// PDF engine: everything that touches the PDF itself. Runs in a worker (or in node for tests).
import * as mupdf from "mupdf";
import { shapeOps } from "./shapes.js";
import * as O from "./objects.js";
const { Matrix, ColorSpace } = mupdf;

// Looking inside something that isn't there gives "not there" again, instead of an error. Damaged files are full of this.
const lookIn = mupdf.PDFObject.prototype.get;
mupdf.PDFObject.prototype.get = function (...path) { return this._doc ? lookIn.apply(this, path) : this; };

const sources = new Map(); // id -> {id,name,bytes,password,doc,work,orig,lists}
let nextId = 1;

export class NeedPassword extends Error {}

const cat = (a, b) => Matrix.concat(a, b);
const pt = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const num = (n) => (Math.abs(n) < 1e-6 ? "0" : String(+n.toFixed(5)));
const cm = (m) => m.map(num).join(" ");
const norm = (r) => (((r % 360) + 360) % 360);

function openCopy(src) {
  const doc = new mupdf.PDFDocument(src.bytes);
  if (doc.needsPassword()) doc.authenticatePassword(src.password || "");
  if (src.flat) flatten(doc);
  return numberNotes(doc);
}
// The engine draws comments that bring no picture of their own, and keeps that drawing under a number that is free at the
// moment. A comment written right into the page's list holds on to that number after something else got it, and then shows
// the wrong thing or nothing. With a number of its own that can't happen.
function numberNotes(doc) {
  try {
    for (let i = 0, n = Math.min(doc.countPages(), 5000); i < n; i++) {
      const A = doc.findPage(i).get("Annots"); if (!A.isArray()) continue;
      for (let k = 0, m = A.length; k < m; k++) { const a = A.get(k); if (!a.isIndirect() && a.isDictionary() && a.get("AP").isNull()) A.put(k, doc.addObject(a)); }
    }
  } catch (e) { console.warn(e); } // a damaged list of pages is dealt with where it matters
  return doc;
}
// Writes the list of pages out afresh, for files whose own list is damaged, runs in circles or states a wrong number.
function flatten(doc) {
  const root = doc.getTrailer().get("Root"), kids = [], open = new Set(), KEEP = ["Resources", "MediaBox", "CropBox", "Rotate"];
  const walk = (o, had, depth) => {
    if (depth > 60 || kids.length >= 20000) return;
    if (!o.isDictionary()) { if (depth) kids.push({ lost: true }); return; }
    const id = o.isIndirect() ? o.asIndirect() : 0;
    if (id && open.has(id)) return;
    const now = { ...had };
    for (const k of KEEP) { const v = o.get(k); if (!v.isNull()) now[k] = v; }
    const list = o.get("Kids");
    if (!list.isArray()) {
      // A page listed twice needs two separate entries, or editing one would change the other.
      const used = id && kids.some((k) => k.from === id), page = used || !id ? doc.newDictionary() : o;
      if (page !== o) o.forEach((v, k) => page.put(k, v));
      for (const k of KEEP) if (now[k]) page.put(k, now[k]);
      page.put("Type", doc.newName("Page"));
      kids.push({ from: id, ref: page === o ? o : doc.addObject(page) });
      return;
    }
    open.add(id);
    list.forEach((k) => walk(k, now, depth + 1));
    open.delete(id);
  };
  if (!root.isDictionary()) return;
  walk(root.get("Pages"), {}, 0);
  // Entries that point nowhere: use pages the file holds but does not list, else an empty page keeps the numbering.
  const lost = kids.filter((k) => k.lost);
  if (lost.length || !kids.length) {
    const known = new Set(kids.map((k) => k.from));
    for (let i = 1, n = doc.countObjects(); i < n; i++) try {
      const o = doc.newIndirect(i), t = o.isDictionary() && !known.has(i) ? o.get("Type") : null;
      if (!t?.isName() || t.asName() !== "Page") continue;
      const to = lost.shift() || kids[kids.push({}) - 1];
      Object.assign(to, { from: i, ref: o, lost: false });
      if (o.getInheritable("MediaBox").isNull()) o.put("MediaBox", [0, 0, 612, 792]);
      for (const k of KEEP) { const v = o.getInheritable(k); if (!v.isNull()) o.put(k, v); }
    } catch { /* unreadable object */ }
    for (const k of lost) k.ref = doc.addObject({ Type: doc.newName("Page"), MediaBox: [0, 0, 612, 792], Resources: {} });
  }
  if (!kids.length) return;
  const all = doc.newArray(), tree = doc.addObject({ Type: doc.newName("Pages"), Count: kids.length });
  for (const { ref } of kids) { ref.put("Parent", tree); all.push(ref); }
  tree.put("Kids", all); root.put("Pages", tree);
}
// The app's own messages are sentences and go to the person as they are.
const ours = (e) => /^[A-Z][^]*[.!?]$/.test(e.message || "");

/* ---------- opening ---------- */

// The form's own flag only says that there is a place to sign. A signed file has a field with a signature in it.
function isSigned(form) {
  let left = 20000;
  const look = (list, sig, depth) => {
    if (!list.isArray() || depth > 20) return false;
    for (let i = 0; i < list.length && left-- > 0; i++) {
      const f = list.get(i);
      if (!f.isDictionary()) continue;
      const type = f.get("FT"), own = type.isName() ? type.asName() === "Sig" : sig, v = f.get("V");
      if (own && v.isDictionary() && v.get("ByteRange").isArray()) return true;
      if (look(f.get("Kids"), own, depth + 1)) return true;
    }
    return false;
  };
  return look(form.get("Fields"), false, 0);
}
export function open({ name, bytes, password, id }) {
  bytes = new Uint8Array(bytes);
  if (/\.(png|jpe?g)$/i.test(name)) try { bytes = imageToPdf(bytes); } catch (e) {
    throw new Error(/large|malloc|memory/i.test(e.message) ? "This picture is too large. Make it smaller first, under about 20,000 dots on each side." : "This is not a working PNG or JPG picture.");
  }
  let doc;
  try {
    doc = new mupdf.PDFDocument(bytes);
  } catch (e) {
    throw new Error("This file could not be read as a PDF. It may be damaged.");
  }
  let locked = false;
  if (doc.needsPassword()) {
    locked = true;
    if (!password || !doc.authenticatePassword(password)) throw new NeedPassword(password ? "wrong" : "needed");
  }
  numberNotes(doc);
  const list = () => {
    const n = doc.countPages(), pages = [];
    if (!n) throw new Error("This PDF has no pages.");
    for (let i = 0; i < n; i++) {
      if (!doc.findPage(i).isDictionary()) throw new Error("no page " + i);
      const p = doc.loadPage(i), b = p.getBounds();
      pages.push({ w: b[2] - b[0], h: b[3] - b[1] });
      p.destroy();
    }
    return pages;
  };
  let pages, flat = false;
  try { pages = list(); } catch (e) {
    try { flatten(doc); pages = list(); flat = true; } catch { throw ours(e) ? e : new Error("This file is too damaged to open. Its list of pages can't be read."); }
  }
  const form = doc.getTrailer().get("Root", "AcroForm");
  let signed = false, fields = false;
  if (form.isDictionary()) {
    signed = isSigned(form);
    const list = form.get("Fields");
    fields = list.isArray() && list.length > 0;
  }
  id ??= nextId; nextId = Math.max(nextId, id + 1);
  sources.set(id, { id, name, bytes, password, doc, flat, count: pages.length, work: null, orig: new Map(), applied: new Map(), lists: new Map(), fields });
  return { id, name, pages, signed, fields, locked, size: bytes.length };
}

export function close({ id }) {
  const s = sources.get(id);
  sources.delete(id);
  for (const d of [s?.doc, s?.work]) try { d?.destroy(); } catch { /* already gone */ }
}

function imageToPdf(bytes) {
  const img = new mupdf.Image(bytes);
  const doc = new mupdf.PDFDocument();
  const w = img.getWidth(), h = img.getHeight();
  const dpi = Math.max(img.getXResolution() || 96, Math.max(w, h) / 17);
  const W = (w * 72) / dpi, H = (h * 72) / dpi;
  const ref = doc.addImage(img);
  const page = doc.addPage([0, 0, W, H], 0, { XObject: { Im0: ref } }, `q ${num(W)} 0 0 ${num(H)} 0 0 cm /Im0 Do Q`);
  doc.insertPage(-1, page);
  return doc.saveToBuffer("compress").asUint8Array().slice();
}

/* ---------- drawing pages ---------- */

const hasEdits = (e) => e && Object.keys(e).length > 0;

// The document to read a page from, with its current edits and filled-in fields.
function currentDoc(src, index, edits, forms) {
  if (src.lost?.has(index)) throw new Error("This page is too damaged to show.");
  const doc = pageDoc(src, index, edits, forms), key = doc === src.doc ? "tame" : "tameWork";
  if (src[key]?.doc !== doc) {
    src[key] = { doc, done: new Set() };
    // Reading-order tags aren't needed to draw a page, and damaged ones can send the drawing round in circles.
    doc.getTrailer().get("Root").delete("StructTreeRoot");
  }
  if (!src[key].done.has(index)) { src[key].done.add(index); const res = doc.findPage(index).getInheritable("Resources"); if (careful) dropBroken(doc, res); tame(res); }
  return doc;
}
// A few drawn fonts hold "letters" thousands of times their stated size, used as fills. Drawn as letters they take
// gigabytes; marked as free drawings (d0 instead of d1) they look the same and are instant.
function tame(res, seen = new Set(), path = []) {
  if (!res.isDictionary()) return;
  const F = res.get("Font"), X = res.get("XObject");
  if (F.isDictionary()) F.forEach((f) => {
    if (!f.isDictionary() || !f.get("CharProcs").isDictionary() || !f.get("FontMatrix").isArray()) return;
    const id = f.isIndirect() ? "f" + f.asIndirect() : null;
    if (id && seen.has(id)) return;
    seen.add(id);
    const m = Math.abs(f.get("FontMatrix").get(3).asNumber()), bb = f.get("FontBBox");
    if (!bb.isArray() || Math.abs(bb.get(3).asNumber() - bb.get(1).asNumber()) * m < 50) return;
    f.get("CharProcs").forEach((c) => {
      if (!c.isStream()) return;
      const b = c.readStream().asUint8Array().slice(), head = String.fromCharCode(...b.subarray(0, 200));
      const k = head.match(/^\s*(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+d1(?=\s)/);
      if (!k || Math.max(Math.abs(k[6] - k[4]), Math.abs(k[5] - k[3])) * m < 50) return;
      const first = `${k[1]} ${k[2]} d0`, out = new Uint8Array(first.length + b.length - k[0].length);
      for (let i = 0; i < first.length; i++) out[i] = first.charCodeAt(i);
      out.set(b.subarray(k[0].length), first.length);
      c.writeStream(out);
    });
  });
  if (X.isDictionary()) {
    const loops = [];
    X.forEach((x, k) => {
      const id = x.isIndirect() ? "x" + x.asIndirect() : null;
      if (id && path.includes(id)) return loops.push(k);
      if (!x.isStream() || (id && seen.has(id)) || path.length > 60) return;
      seen.add(id); tame(x.get("Resources"), seen, [...path, id]);
    });
    // A drawing that contains itself never ends. The inner copy goes.
    for (const k of loops) X.delete(k);
  }
}
// Changes come in layers: "~" holds what was done before, and the rest is done on top of that. A layer changes either words
// (by paragraph number) or objects ("#"), because each of them numbers things as they are on the page below it.
function split(edits) {
  if (edits["#"]) return { own: {}, ops: edits["#"], base: hasEdits(edits["~"]) ? edits["~"] : null };
  const { "~": base, ...own } = edits;
  return { own, base: hasEdits(base) ? base : null };
}
// Reads the page below a layer beforehand, while it still looks like that.
function analyseFor(src, index, edits) { const { own, base } = split(edits); if (edits["#"]) thingsOf(src, index, base); else if (hasEdits(own)) analyse(src, index, base); }
function applyTop(doc, index, edits, src, o) {
  const moved = edits["#"] ? applyObjects(doc, index, edits, src) : applyEdits(doc, index, edits, src);
  if (o) o.moved = [...(o.moved || []), ...moved];
}
function applyAll(doc, index, edits, src, o) {
  const { own, base } = split(edits);
  if (base) applyAll(doc, index, base, src, o);
  if (edits["#"] || hasEdits(own)) applyTop(doc, index, edits, src, o);
}
function pageDoc(src, index, edits, forms) {
  const key = hasEdits(edits) ? JSON.stringify(edits) : "", filled = hasEdits(forms);
  if (!key && !filled) return src.doc;
  // Emptying a field again starts from a clean copy, so the page looks exactly like the original.
  if (src.work && Object.keys(src.filled).some((n) => !(n in (forms || {})))) { src.work = null; src.applied.clear(); src.orig.clear(); }
  if (!src.work) { src.work = openCopy(src); src.filled = {}; }
  if (JSON.stringify(src.filled) !== JSON.stringify(forms || {})) { fillForm(src.work, src, forms || {}, src.filled); src.filled = { ...forms }; }
  if ((src.applied.get(index) || "") !== key) {
    const obj = src.work.findPage(index);
    if (!src.orig.has(index)) src.orig.set(index, { c: obj.get("Contents"), r: obj.getInheritable("Resources") });
    const o = src.orig.get(index), { own, base } = split(edits || {});
    if (key && base) { pageDoc(src, index, base, forms); analyseFor(src, index, edits); }
    if (!key || !base || (src.applied.get(index) || "") !== JSON.stringify(base)) {
      src.applied.delete(index);
      for (const [an, r, k = "Rect"] of (o.moved || []).reverse()) an.put(k, r);
      o.moved = null;
      obj.put("Contents", o.c);
      obj.put("Resources", o.r);
      if (base) applyAll(src.work, index, base, src, o);
    }
    src.applied.delete(index);
    if (key) { if (hasEdits(own) || edits["#"]) applyTop(src.work, index, edits, src, o); src.applied.set(index, key); }
  }
  return src.work;
}

/* ---------- form fields ---------- */

const onState = (w) => { let v = "Yes"; const n = w.getObject().get("AP", "N"); if (n.isDictionary()) n.forEach((_x, k) => { if (k !== "Off") v = String(k); }); return v; };
const chosen = (w) => { const v = w.getObject().get("AS"); return v.isName() ? v.asName() : "Off"; };
function fieldsOf(src) {
  if (src.fieldList) return src.fieldList;
  const list = [];
  if (src.fields) for (let i = 0, n = src.doc.countPages(); i < n; i++) {
    const page = src.doc.loadPage(i), b = page.getBounds();
    let found = [];
    try { found = page.getWidgets(); } catch (e) { console.warn(e); } // a broken field must not hide the others
    found.forEach((w, at) => {
      if (w.isReadOnly() || w.isPushButton()) return;
      const type = w.isText() ? "text" : w.isCheckbox() ? "check" : w.isRadioButton() ? "radio" : w.isChoice() ? "choice" : null;
      if (!type) return;
      const r = w.getBounds(), f = { page: i, at, type, name: "f:" + w.getName(), label: w.getLabel(), rect: [r[0] - b[0], r[1] - b[1], r[2] - b[0], r[3] - b[1]], w: b[2] - b[0], h: b[3] - b[1] };
      if (type === "text") Object.assign(f, { value: w.getValue(), multi: w.isMultiline(), max: w.getMaxLen(), secret: w.isPassword() });
      else if (type === "choice") Object.assign(f, { value: w.getValue(), options: w.getOptions() });
      else Object.assign(f, { on: onState(w), value: chosen(w) });
      list.push(f);
    });
    page.destroy();
  }
  return (src.fieldList = list);
}
export function fields({ src, }) { return fieldsOf(sources.get(src)); }

// Puts values into the fields of a document. Names no longer in `forms` go back to their original value.
function fillForm(doc, src, forms, before = {}) {
  const all = fieldsOf(src), touched = new Set();
  const names = new Set([...Object.keys(forms), ...Object.keys(before)].filter((n) => forms[n] !== before[n]));
  for (const name of names) {
    const mine = all.filter((f) => f.name === name);
    if (!mine.length) continue;
    const box = mine[0].type === "check" || mine[0].type === "radio";
    const want = name in forms ? forms[name] : box ? (mine.find((f) => f.value !== "Off")?.value ?? "Off") : mine[0].value;
    mine.forEach((f) => touched.add(f.page));
    if (box) {
      const now = mine.map((f) => { const p = doc.loadPage(f.page), w = p.getWidgets()[f.at]; return { f, p, w, v: chosen(w) }; });
      const hit = want === "Off" ? now.find((x) => x.v !== "Off") : now.find((x) => x.f.on === want && x.v === "Off");
      if (hit) hit.w.toggle();
      for (const x of now) {
        // Some files forbid switching a radio group off by clicking; undo still has to be able to.
        const v = x.f.on === want ? want : "Off", o = x.w.getObject();
        if (chosen(x.w) !== v) o.put("AS", doc.newName(v));
      }
      if (want === "Off") { const o = now[0].w.getObject(), parent = o.get("Parent"), root = mine[0].type === "radio" && parent.isDictionary() ? parent : o; root.put("V", doc.newName("Off")); }
    } else {
      const p = doc.loadPage(mine[0].page), w = p.getWidgets()[mine[0].at];
      if (mine[0].type === "choice") w.setChoiceValue(want); else w.setTextValue(want);
    }
  }
  for (const i of touched) { const p = doc.loadPage(i); for (const w of p.getWidgets()) w.update(); p.update(); }
}

function displayList(src, index, edits, forms) {
  const key = [index, hasEdits(edits) ? JSON.stringify(edits) : "", hasEdits(forms) ? JSON.stringify(forms) : ""].join("|");
  let hit = src.lists.get(key);
  if (hit) { src.lists.delete(key); src.lists.set(key, hit); return hit; }
  const page = currentDoc(src, index, edits, forms).loadPage(index);
  const b = page.getBounds();
  hit = { list: page.toDisplayList(true), b };
  page.destroy();
  src.lists.set(key, hit);
  if (src.lists.size > 6) {
    const [k, old] = src.lists.entries().next().value;
    old.list.destroy(); src.lists.delete(k);
  }
  return hit;
}

// Source display space -> display space after turning the page by rot.
export function rotMatrix(rot, w, h) {
  switch (norm(rot)) {
    case 90: return [0, 1, -1, 0, h, 0];
    case 180: return [-1, 0, 0, -1, w, h];
    case 270: return [0, -1, 1, 0, 0, w];
    default: return [1, 0, 0, 1, 0, 0];
  }
}

// Some damage only shows after a while, when the list of pages turns out to be wrong. It is written afresh and the job repeated.
// One picture that can't be read must not take the whole page with it.
let careful = false;
function dropBroken(doc, res, depth = 0) {
  const X = res.get("XObject"), bad = [];
  if (!X.isDictionary() || depth > 8) return;
  X.forEach((x, k) => {
    if (!x.isStream()) return;
    const kind = x.get("Subtype");
    if (kind.isName() && kind.asName() === "Form") return dropBroken(doc, x.get("Resources"), depth + 1);
    try { doc.loadImage(x).destroy(); } catch { bad.push(k); }
  });
  for (const k of bad) X.delete(k);
}
function steady(id, job) {
  try { return job(); } catch (e) {
    const s = sources.get(id);
    if (s && !careful && !ours(e) && !(e instanceof WebAssembly.RuntimeError) && !/alloc|memory|page tree|page number|number of pages|not a dict/i.test(e.message)) {
      careful = true; s.tame = s.tameWork = undefined;
      try { return job(); } finally { careful = false; }
    }
    if (!s || s.steadied || !/page tree|page number|number of pages|not a dict/i.test(e.message)) throw e;
    s.flat = s.steadied = true;
    try { mend(s); } catch { s.doc = openCopy(s); Object.assign(s, { work: null, orig: new Map(), applied: new Map(), lists: new Map(), filled: {} }); }
    s.flow = undefined;
    return job();
  }
}
export const render = (args) => steady(args.src, () => paintPage(args));
export const text = (args) => steady(args.src, () => readPage(args));
function paintPage(args) {
  try { return draw(args); } catch (e) {
    if (!/alloc|memory/i.test(e.message)) throw e;
    // A few pages need far too much memory at one size but not at a larger one: draw it larger and shrink it.
    const k = Math.max(2, Math.ceil(3 / args.scale)), big = Math.min(k, 6);
    const one = draw({ ...args, scale: args.scale * big, clip: args.clip && args.clip.map((v) => v * big) });
    const width = Math.max(1, Math.round(one.width / big)), height = Math.max(1, Math.round(one.height / big)), data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) for (let c = 0; c < 4; c++) {
      let t = 0, n = 0;
      for (let j = y * big; j < Math.min(one.height, (y + 1) * big); j++) for (let i = x * big; i < Math.min(one.width, (x + 1) * big); i++) { t += one.data[(j * one.width + i) * 4 + c]; n++; }
      data[(y * width + x) * 4 + c] = n ? t / n : 255;
    }
    return { data, width, height };
  }
}
function draw({ src, index, rot = 0, edits, forms, scale, clip }) {
  const s = sources.get(src);
  const { list, b } = displayList(s, index, edits, forms);
  const w = b[2] - b[0], h = b[3] - b[1];
  let m = cat(cat(Matrix.translate(-b[0], -b[1]), rotMatrix(rot, w, h)), Matrix.scale(scale, scale));
  const turned = norm(rot) % 180 !== 0;
  const full = [0, 0, Math.max(1, Math.round((turned ? h : w) * scale)), Math.max(1, Math.round((turned ? w : h) * scale))];
  const box = clip ? [Math.max(0, clip[0]), Math.max(0, clip[1]), Math.min(full[2], clip[2]), Math.min(full[3], clip[3])].map(Math.round) : full;
  const pix = new mupdf.Pixmap(ColorSpace.DeviceRGB, box, true);
  pix.clear(255);
  const dev = new mupdf.DrawDevice(Matrix.identity, pix);
  list.run(dev, m);
  dev.close(); dev.destroy();
  const width = pix.getWidth(), height = pix.getHeight();
  const data = new Uint8ClampedArray(pix.getPixels()).slice();
  pix.destroy();
  return { data, width, height };
}

/* ---------- reading text ---------- */

const near = (x, y) => Math.round(x * 8) + "," + Math.round(y * 8);

// Glyph ids and exact matrices as drawn, so text can be rewritten in its own font.
function readGlyphs(page) {
  const at = new Map(), byFont = new Map(), hidden = new Set();
  const visit = (to, stroke) => (text, ...rest) => {
    const ctm = rest.find((a) => Array.isArray(a) && a.length === 6);
    // Fully see-through words laid over a picture of the page can be found and copied, but not edited.
    const into = to || (rest.find((a) => typeof a === "number") === 0 ? hidden : null);
    text.walk({
      showGlyph(font, trm, gid, uni) {
        const m = cat(trm, ctm);
        if (into) { into.add(near(m[4], m[5])); return; }
        const sx = Math.hypot(m[0], m[1]), dx = m[0] / sx, dy = m[1] / sx, key = near(m[4], m[5]);
        const old = at.get(key);
        at.set(key, { gid, sx, sy: Math.abs(m[2] * dy - m[3] * dx), skew: m[2] * dx + m[3] * dy, stroke: stroke || (old && old.stroke) || false });
        if (gid >= 0 && uni > 0 && uni !== 0xfffd) {
          let f = byFont.get(font.pointer);
          if (!f) byFont.set(font.pointer, (f = new Map()));
          if (!f.has(uni)) f.set(uni, gid);
        }
      },
    });
  };
  const dev = new mupdf.Device({ fillText: visit(null), strokeText: visit(null, true), clipText: visit(null), ignoreText: visit(hidden) });
  page.runPageContents(dev, Matrix.identity);
  dev.close(); dev.destroy();
  return { at, byFont, hidden };
}

const fontKey = (f) => f.getName().replace(/^Type3.*/, "Type3");

// Splits the page into short runs of text that share a font, size and colour.
function readSegments(page) {
  const glyphs = readGlyphs(page);
  const segs = [], unseen = [];
  let cur = null, dir = [1, 0], join = false;
  const flush = () => {
    if (cur) {
      while (cur.chars.length && !cur.chars.at(-1).c.trim()) cur.chars.pop();
      if (cur.chars.length) (cur.hidden ? unseen : segs).push(cur);
    }
    cur = null;
  };
  const st = page.toStructuredText("preserve-whitespace");
  // If this page writes real spaces, a space that was never drawn means separate pieces (such as table cells).
  let real = 0, fake = 0;
  st.walk({ onChar(c, o) { if (!c.trim()) glyphs.at.has(near(o[0], o[1])) ? real++ : fake++; } });
  const splitFake = real >= fake;
  st.walk({
    beginLine(_b, wmode, d) { flush(); join = false; dir = wmode ? null : d; },
    endLine() { flush(); },
    onChar(c, o, font, size, quad, color) {
      if (!dir) return;
      const g = glyphs.at.get(near(o[0], o[1]));
      const col = color.map((v) => Math.round(v * 255));
      const adv = (quad[2] - quad[0]) * dir[0] + (quad[3] - quad[1]) * dir[1];
      const along = o[0] * dir[0] + o[1] * dir[1];
      const blank = !c.trim();
      if (cur) {
        const gap = along - cur.end;
        const same = blank || ((font.pointer === cur.font.pointer || fontKey(font) === fontKey(cur.font)) && Math.abs(size - cur.size) < 0.1 && col.join() === cur.color.join());
        const wide = !blank && along - cur.ink > size * (cur.fake ? (splitFake ? 0.12 : 0.6) : 1.1);
        const far = wide || gap > size * 1.2 || gap < -size * 0.8;
        if (!same || far) { flush(); join = !far; }
      }
      if (!cur) {
        if (blank) return;
        cur = { font, size, color: col, dir, origin: o, chars: [], sx: g ? g.sx : size, sy: g ? g.sy : size, skew: g && Math.abs(g.skew) > 0.02 * g.sy ? g.skew : 0, stroke: !!(g && g.stroke), join, hidden: glyphs.hidden.has(near(o[0], o[1])) };
      } else if (cur.chars.length && !blank && cur.chars.at(-1).c.trim() && along - cur.end > size * 0.18) {
        cur.chars.push({ c: " ", virtual: true, along: cur.end });
      }
      const prev = cur.chars.at(-1);
      const ch = { c: blank ? " " : c, at: near(o[0], o[1]), along, adv, g, brk: !prev || prev.c === " ", cx: (quad[0] + quad[2] + quad[4] + quad[6]) / 4, cy: (quad[1] + quad[3] + quad[5] + quad[7]) / 4 };
      // Fonts that claim giant letters: go by the baseline instead.
      if (Math.hypot(quad[4] - quad[0], quad[5] - quad[1]) > size * 2) { ch.cx = o[0] + dir[0] * adv / 2 + dir[1] * size * 0.3; ch.cy = o[1] + dir[1] * adv / 2 - dir[0] * size * 0.3; }
      if (prev) prev.next = ch;
      cur.chars.push(ch);
      cur.end = along + adv;
      if (!blank) { cur.ink = cur.end; cur.fake = false; } else if (!g) cur.fake = true;
    },
  });
  flush();
  st.destroy();
  // Letters all drawn on one spot, with no width, can't be seen.
  const flat = (s) => s.chars.length > 2 && s.chars.every((c) => c.adv < s.size * 0.002 && Math.abs(c.along - s.chars[0].along) < 0.01);
  for (let i = segs.length; i--; ) if (flat(segs[i])) segs.splice(i, 1);
  [...segs, ...unseen].forEach((s, i) => {
    s.id = i;
    s.text = s.chars.map((c) => c.c).join("");
    const last = s.chars.at(-1), first = s.chars[0];
    s.width = Math.max(1, last.along + last.adv - first.along);
  });
  return { segs, unseen, glyphs };
}

function runsOf(p) {
  const out = [];
  for (const c of p.chars) {
    const f = fallbackName(c.seg.font), k = (f.bold ? "b" : "") + (f.italic ? "i" : "") + (c.u ? "u" : ""), last = out.at(-1);
    if (last && (last[1] === k || (c.c === " " && !last[1].includes("u")))) last[0] += c.c; else out.push([c.c, k]);
  }
  return out;
}
const angleOf = (m, d) => (Math.atan2(m[1] * d[0] + m[3] * d[1], m[0] * d[0] + m[2] * d[1]) * 180) / Math.PI;

// Lines as they are on the page now (to select, copy and find), and paragraphs (to edit).
function readPage({ src, index, rot = 0, edits, forms, quick }) {
  const s = sources.get(src);
  const page = currentDoc(s, index, edits, forms).loadPage(index);
  const b = page.getBounds();
  const m = cat(Matrix.translate(-b[0], -b[1]), rotMatrix(rot, b[2] - b[0], b[3] - b[1]));
  // Words hidden behind a scan can still be found, selected and copied.
  const { segs, unseen } = readSegments(page), spots = new Set(segs.map((g) => g.text + near(g.origin[0] / 16, g.origin[1] / 16)));
  const lines = [...segs, ...unseen.filter((g) => !spots.has(g.text + near(g.origin[0] / 16, g.origin[1] / 16)))].map((g) => {
    const o = pt(m, ...g.origin), f = fallbackName(g.font);
    return { text: g.text, x: o[0], y: o[1], angle: angleOf(m, g.dir), width: g.width, size: g.sy, family: f.kind };
  });
  page.destroy();
  if (quick) return { lines };
  const { blocks } = layoutPage(s, index, edits || {});
  const paras = blocks.map((k) => {
    const p = k.p, z = p.size * (k.laid?.k || 1), top = k.top0 + k.shift - z * 0.12;
    const c = pt(m, ...xy(p.dir, k.u0, top));
    const seg = p.chars[0].seg;
    return { id: p.id, text: p.text, x: c[0], y: c[1] + (k.turn || 0), width: k.u1 - k.u0, height: k.bot + k.shift - top + z * 0.05, angle: angleOf(m, p.dir), size: p.size, color: seg.color, now: k.e || null, lines: p.lines.length, align: p.align, runs: runsOf(p),
      // What the screen needs to let words be typed over in place.
      family: fallbackName(seg.font).kind, lead: p.lead, indent: p.first - p.rest, room: (p.lines.length > 1 ? p.u1 : Math.max(p.u1, p.limit || 0)) - p.u0, line: p.lines.map((l) => ({ text: l.text, width: l.u1 - l.u0 })).sort((a, b) => b.width - a.width)[0] };
  });
  return { lines, paras };
}

/* ---------- changing text ---------- */

function fallbackName(font) {
  const n = font.getName();
  const bold = font.isBold() || /bold|black|heavy|semibold|demi/i.test(n);
  const italic = font.isItalic() || /italic|oblique/i.test(n);
  let kind = "sans";
  if (font.isMono() || /courier|mono|consol/i.test(n)) kind = "mono";
  else if (!/arial|helvet|sans|calibri|carlito|verdana|tahoma|inter|segoe|roboto|lato|myriad|univers|frutiger|swiss|trebuchet|franklin|gill|futura|gothic|poppins|montserrat|aptos|corbel|candara|nimbussan/i.test(n) && (font.isSerif() || /times|georgia|serif|garamond|cambria|roman/i.test(n))) kind = "serif";
  return { kind, bold, italic };
}
const BASE = {
  sans: ["Helvetica", "Helvetica-Bold", "Helvetica-Oblique", "Helvetica-BoldOblique"],
  serif: ["Times-Roman", "Times-Bold", "Times-Italic", "Times-BoldItalic"],
  mono: ["Courier", "Courier-Bold", "Courier-Oblique", "Courier-BoldOblique"],
};
const baseFonts = new Map();
function baseFont({ kind, bold, italic }) {
  const name = BASE[kind][(bold ? 1 : 0) + (italic ? 2 : 0)];
  if (!baseFonts.has(name)) baseFonts.set(name, new mupdf.Font(name));
  return baseFonts.get(name);
}

const inkCache = new Map();
// Trimmed-down fonts keep empty slots for letters they dropped; draw the glyph to see if it is really there.
function glyphHasInk(font, gid) {
  const key = font.pointer + ":" + gid;
  if (inkCache.has(key)) return inkCache.get(key).ok;
  let ok = false;
  try {
    const pix = new mupdf.Pixmap(ColorSpace.DeviceGray, [0, 0, 48, 48], false);
    pix.clear(255);
    const dev = new mupdf.DrawDevice(Matrix.identity, pix);
    const t = new mupdf.Text();
    t.showGlyph(font, [24, 0, 0, -24, 10, 34], gid, 65);
    dev.fillText(t, Matrix.identity, ColorSpace.DeviceGray, [0], 1);
    dev.close();
    ok = pix.getPixels().some((v) => v < 200);
    pix.destroy();
  } catch { ok = false; }
  inkCache.set(key, { ok, font });
  return ok;
}

// Look-alikes for special hyphens, spaces and dashes that most fonts don't carry.
const ALIKE = { "\u2010": "-", "\u2011": "-", "\u00ad": "-", "\u2012": "\u2013", "\u2212": "\u2013", "\u2015": "\u2014", "\u02bc": "\u2019", "\u2032": "'", "\u2033": '"' };
function encode(font, str, known) {
  const out = [];
  for (const ch of str) {
    const u = ch.codePointAt(0);
    let gid = known ? known.get(u) : undefined;
    if (gid === undefined) {
      gid = font.encodeCharacter(u);
      if (ch === " ") { if (!gid) gid = -1; }
      else if (!gid && ALIKE[ch] && (gid = font.encodeCharacter(ALIKE[ch].codePointAt(0)))) { /* looks the same */ }
      else if (!gid || !glyphHasInk(font, gid)) return { missing: ch };
    }
    out.push({ ch, gid, adv: gid < 0 ? 0.28 : font.advanceGlyph(gid) });
  }
  return { glyphs: out };
}

// A font that isn't inside the PDF is only a stand-in here: its letters can't be named by number in the new text.
const reuse = new Map();
let scratch = null;
function reusable(font) {
  if (!reuse.has(font.pointer)) {
    let ok = true;
    try { scratch ||= new mupdf.PDFDocument(); const D = scratch.addFont(font).get("DescendantFonts", 0), f = D.isDictionary() && D.get("FontDescriptor"); ok = !!f && ["FontFile", "FontFile2", "FontFile3"].some((k) => !f.get(k).isNull()); } catch { ok = false; }
    // Holding on to the font keeps its number from being given to another one.
    reuse.set(font.pointer, { ok, font });
  }
  return reuse.get(font.pointer).ok;
}

const UNREADABLE = "This PDF doesn't say which letters these are, so this text can't be rewritten. You can take it out with Edit PDF, Remove for good, and use Add text instead.";
let wideFont = null;
function chooseFont(str, own, known, style) {
  if (own && reusable(own)) {
    // Type 3 fonts are drawings, not font files, and can't be reused.
    const r = known && known.size ? encode(own, str, known) : { missing: "" };
    if (r.glyphs) return { font: own, glyphs: r.glyphs, own: true };
  }
  const font = baseFont(style);
  const r = encode(font, str, null);
  if (r.glyphs) return { font, glyphs: r.glyphs, own: false };
  // Chinese, Japanese, Korean and other letters the everyday fonts lack.
  wideFont ||= new mupdf.Font("zh-Hans");
  const w = encode(wideFont, str, null);
  if (w.glyphs) return { font: wideFont, glyphs: w.glyphs, own: false };
  throw new Error(r.missing === "\ufffd" ? UNREADABLE : `The character “${r.missing}” can't be written with the built-in fonts.`);
}

function resourcesOf(doc, obj) {
  let r = obj.get("Resources");
  if (!r.isDictionary()) {
    r = obj.getInheritable("Resources");
    r = r.isDictionary() ? r : doc.newDictionary();
    obj.put("Resources", r);
    r = obj.get("Resources");
  }
  return r;
}
let nameSeq = 0;
function addResource(doc, obj, kind, ref) {
  const r = resourcesOf(doc, obj);
  if (!r.get(kind).isDictionary()) r.put(kind, doc.newDictionary());
  const dict = r.get(kind);
  let name;
  do name = "PdW" + ++nameSeq; while (!dict.get(name).isNull());
  dict.put(name, ref);
  return name;
}
// True when a page's drawing stops in the middle of something, such as an unfinished list or string.
function unfinished(b) {
  let depth = 0, i = 0;
  const n = b.length, white = (c) => c === undefined || c <= 32;
  while (i < n) {
    const c = b[i++];
    if (c === 37) while (i < n && b[i] !== 10 && b[i] !== 13) i++; // % comment
    else if (c === 40) { // ( string )
      let k = 1;
      while (i < n && k) { const d = b[i++]; if (d === 92) i++; else if (d === 40) k++; else if (d === 41) k--; }
      if (k) return true;
    } else if (c === 91 || (c === 60 && b[i] === 60)) { depth++; if (c === 60) i++; }
    else if (c === 93 || (c === 62 && b[i] === 62)) { depth = Math.max(0, depth - 1); if (c === 62) i++; }
    else if (c === 60) { while (i < n && b[i] !== 62) i++; if (i >= n) return true; i++; }
    else if (c === 73 && b[i] === 68 && white(b[i + 1]) && white(b[i - 2])) { // picture data inside the page
      i += 2; while (i < n && !(b[i] === 69 && b[i + 1] === 73 && white(b[i - 1]) && white(b[i + 2]))) i++;
      if (i >= n) return true; i += 2; depth = 0;
    }
  }
  return depth > 0;
}
// Puts such a drawing in a box of its own, so nothing added after it gets swallowed.
function contain(doc, obj) {
  const c = obj.get("Contents"), parts = [];
  const take = (s) => { if (s.isStream()) parts.push(s.readStream().asUint8Array().slice(), new Uint8Array([10])); };
  if (c.isArray()) c.forEach(take); else take(c);
  const all = new Uint8Array(parts.reduce((n, b) => n + b.length, 0));
  let at = 0; for (const b of parts) { all.set(b, at); at += b.length; }
  if (!unfinished(all)) return;
  const res = obj.getInheritable("Resources"), form = makeForm(doc, obj, all, res.isNull() ? doc.newDictionary() : res);
  obj.put("Resources", doc.newDictionary());
  obj.put("Contents", doc.addStream(`/${addResource(doc, obj, "XObject", form)} Do\n`, {}));
}
function appendContent(doc, obj, body) {
  const old = obj.get("Contents");
  const arr = doc.newArray();
  arr.push(doc.addStream("q\n", {}));
  if (old.isArray()) old.forEach((o) => arr.push(o));
  else if (!old.isNull()) arr.push(old);
  arr.push(doc.addStream("\nQ\n" + body, {}));
  obj.put("Contents", arr);
}

const fontRefs = new WeakMap();
function fontRef(doc, font, glyphs) {
  let m = fontRefs.get(doc);
  if (!m) fontRefs.set(doc, (m = new Map()));
  if (!m.has(font.pointer)) {
    // Two copies of the same font end up as one font in the file, and so must share one letter list.
    const ref = doc.addFont(font), id = "o" + ref.asIndirect();
    if (!m.has(id)) m.set(id, { ref, keep: [], uni: new Map() });
    m.get(id).keep.push(font);
    m.set(font.pointer, m.get(id));
  }
  const f = m.get(font.pointer);
  // Trimmed fonts don't know which letter each shape is, so record it: keeps the text searchable and copyable.
  let grew = false;
  for (const g of glyphs) if (g.gid >= 0 && !f.uni.has(g.gid)) { f.uni.set(g.gid, g.ch); grew = true; }
  if (grew && f.used) {
    // The page may already be on screen with the shorter list, so start a fresh entry for the longer one.
    const n = doc.newDictionary();
    f.ref.forEach((v, k) => { if (k !== "ToUnicode") n.put(k, v); });
    f.ref = doc.addObject(n); f.cmap = null; f.used = false;
  }
  if (grew) {
    const hex = (n) => n.toString(16).padStart(4, "0");
    const rows = [...f.uni].map(([gid, ch]) => `<${hex(gid)}> <${[...Array(ch.length)].map((_, i) => hex(ch.charCodeAt(i))).join("")}>`);
    let body = "";
    for (let i = 0; i < rows.length; i += 100) { const part = rows.slice(i, i + 100); body += `${part.length} beginbfchar\n${part.join("\n")}\nendbfchar\n`; }
    const map = `/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <ffff>\nendcodespacerange\n${body}endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n`;
    if (f.cmap) f.cmap.writeStream(map); else f.ref.put("ToUnicode", (f.cmap = doc.addStream(map, {})));
  }
  return f.ref;
}

// PDF operators for one run of glyphs. `m` maps text space (1 unit = 1 em) to PDF space.
function showRun(fontName, glyphs, m, color, tc = 0, wordExtra = 0) {
  let tj = "[", w = 0;
  for (const g of glyphs) {
    if (g.gid >= 0) tj += "<" + g.gid.toString(16).padStart(4, "0") + ">";
    const extra = tc + (g.ch === " " ? wordExtra : 0) + (g.gid < 0 ? g.adv : 0);
    if (extra) tj += num(-extra * 1000);
    w += g.adv + tc + (g.ch === " " ? wordExtra : 0);
  }
  return { ops: `q BT ${color.map((c) => num(c / 255)).join(" ")} rg 0 Tr 0 Tc 0 Tw 100 Tz 0 Ts /${fontName} 1 Tf ${cm(m)} Tm ${tj}] TJ ET Q\n`, width: w };
}

const median = (a) => a.slice().sort((x, y) => x - y)[a.length >> 1];

/* ---------- paragraphs ----------
   Text is edited a paragraph at a time. Positions are kept as (u, v): u runs along the line of
   writing and v runs down the page from line to line, so turned text works the same way. */

const uv = (d, x, y) => [x * d[0] + y * d[1], y * d[0] - x * d[1]];
const xy = (d, u, v) => [u * d[0] - v * d[1], u * d[1] + v * d[0]];
const BULLET = /^\s*([•‣●○▪■◦·*–-]\s|\(?\d{1,3}[.)]\s|\(?[A-Za-z][.)]\s|\(?[ivx]{1,4}[.)]\s)/;

// Every straight edge and occupied band drawn on the page (table borders, boxes, pictures).
function readGraphics(page) {
  const lines = [], busy = [], images = [];
  const see = (path, ctm) => {
    let sx = 0, sy = 0, px = 0, py = 0;
    const seg = (x, y) => { lines.push([px, py, x, y]); px = x; py = y; };
    path.walk({
      moveTo(x, y) { [px, py] = pt(ctm, x, y); sx = px; sy = py; },
      lineTo(x, y) { seg(...pt(ctm, x, y)); },
      curveTo(a, b, c, d, x, y) {
        const p = [[px, py], pt(ctm, a, b), pt(ctm, c, d), pt(ctm, x, y)];
        busy.push([Math.min(...p.map((q) => q[0])), Math.min(...p.map((q) => q[1])), Math.max(...p.map((q) => q[0])), Math.max(...p.map((q) => q[1]))]);
        [px, py] = p[3];
      },
      closePath() { seg(sx, sy); },
    });
  };
  const mat = (a) => a.find((q) => Array.isArray(q) && q.length === 6);
  const image = (_i, ...r) => { const m = mat(r), p = [[0, 0], [1, 0], [0, 1], [1, 1]].map((q) => pt(m, ...q)); images.push([Math.min(...p.map((q) => q[0])), Math.min(...p.map((q) => q[1])), Math.max(...p.map((q) => q[0])), Math.max(...p.map((q) => q[1]))]); };
  const dev = new mupdf.Device({ fillPath: (p, ...r) => see(p, mat(r)), strokePath: (p, ...r) => see(p, mat(r)), fillImage: image, fillImageMask: image });
  page.runPageContents(dev, Matrix.identity);
  dev.close(); dev.destroy();
  return { lines, busy, images };
}

// Horizontal and vertical edges as seen by text written in direction d.
function rulesFor(g, d) {
  const H = [], V = [];
  const add = (x0, y0, x1, y1) => {
    const [a, b] = uv(d, x0, y0), [c, e] = uv(d, x1, y1);
    if (Math.abs(b - e) < 0.6 && Math.abs(a - c) > 6) H.push({ v: (b + e) / 2, a: Math.min(a, c), b: Math.max(a, c) });
    else if (Math.abs(a - c) < 0.6 && Math.abs(b - e) > 4) V.push({ u: a, a: Math.min(b, e), b: Math.max(b, e) });
  };
  for (const l of g.lines) add(...l);
  for (const [x0, y0, x1, y1] of g.images) {
    const h = H.length, v = V.length, c = [uv(d, x0, y0), uv(d, x1, y1)], pic = [Math.min(c[0][0], c[1][0]), Math.min(c[0][1], c[1][1]), Math.max(c[0][0], c[1][0]), Math.max(c[0][1], c[1][1])];
    add(x0, y0, x1, y0); add(x0, y1, x1, y1); add(x0, y0, x0, y1); add(x1, y0, x1, y1);
    for (const r of [...H.slice(h), ...V.slice(v)]) { r.pic = pic; r.box = [x0, y0, x1, y1]; }
  }
  return { H, V };
}

// A border under a line of text, as opposed to the text's own underline.
const isBorder = (r, v, z, u0, u1) => r.v > v + z * 0.32 || (r.v > v + z * 0.05 && r.a < u0 - 0.4 && r.b > u1 + 0.4);

const below = (index, base) => (base ? index + "|" + JSON.stringify(base) : index);
function analyse(src, index, base) {
  src.flow ||= new Map();
  const key = below(index, base);
  let A = src.flow.get(key);
  if (A) return A;
  const page = currentDoc(src, index, base, base ? src.filled : undefined).loadPage(index);
  const { segs, glyphs } = readSegments(page);
  const graphics = readGraphics(page);
  const b = page.getBounds();
  for (const s of segs) spacing(s, glyphs);
  const rules = new Map();
  const ruleOf = (d) => { const k = d.map((x) => x.toFixed(3)).join(); if (!rules.has(k)) rules.set(k, rulesFor(graphics, d)); return rules.get(k); };

  const lines = [];
  for (const s of segs) {
    const [u, v] = uv(s.dir, ...s.origin);
    s.u = u; s.v = v;
    let L = s.join && lines.at(-1);
    const M = lines.at(-1), ls = M?.chars.at(-1).seg;
    // Small raised or lowered marks (footnote numbers, squares) belong to the line, and so does what follows them.
    if (M && M.dir[0] === s.dir[0] && M.dir[1] === s.dir[1] && u - M.u1 > -s.sy * 0.15 && u - M.u1 < M.size * 0.35) {
      const dv = M.v - v, mark = s.sy < M.size * 0.85 && s.sy > M.size * 0.4 && dv > -M.size * 0.3 && dv < M.size * 0.6 && Math.abs(dv) > M.size * 0.08;
      if (mark || (ls.rise && Math.abs(dv) < s.sy * 0.05 && Math.abs(s.sy - M.size) < M.size * 0.06)) { L = M; if (mark) s.rise = dv; }
    }
    if (L && (s.rise || Math.abs(L.v - v) < s.sy * 0.4)) {
      if (u - L.u1 > s.sy * 0.12) L.chars.push({ c: " ", seg: s, virtual: true });
      L.u1 = u + s.width; L.size = Math.max(L.size, s.sy);
    } else lines.push((L = { u0: u, u1: u + s.width, v, size: s.sy, dir: s.dir, chars: [] }));
    s.chars.forEach((c, i) => { c.seg = s; L.chars.push(c); });
  }
  const paras = [];
  for (const L of lines) {
    L.text = L.chars.map((c) => c.c).join("");
    const P = paras.at(-1), last = P?.lines.at(-1);
    let ok = false;
    if (P && Math.abs(P.dir[0] - L.dir[0]) + Math.abs(P.dir[1] - L.dir[1]) < 0.01 && Math.abs(L.size - last.size) < last.size * 0.06 && !BULLET.test(L.text)) {
      const step = L.v - last.v, z = L.size;
      const lead = P.lines.length > 1 ? P.lead : step;
      const first = P.lines[0], rest = P.lines[1] || L;
      const left = P.lines.length > 1 ? Math.abs(L.u0 - rest.u0) < z * 0.6 : L.u0 < first.u0 + z * (BULLET.test(first.text) ? 3.5 : 0.6) && L.u0 > first.u0 - z * 4;
      const mid = (l) => (l.u0 + l.u1) / 2;
      const centred = P.lines.every((l) => Math.abs(mid(l) - mid(L)) < z * 0.4) && [...P.lines, L].some((l) => Math.abs(l.u0 - L.u0) > z * 0.8);
      const crossed = ruleOf(L.dir).H.some((r) => isBorder(r, last.v, z, last.u0, last.u1) && r.v < L.v - z * 0.5 && r.a < Math.min(last.u1, L.u1) && r.b > Math.max(last.u0, L.u0));
      ok = step > z * 0.9 && step < z * 1.8 && Math.abs(step - lead) < z * 0.12 && (left || centred) && !crossed;
    }
    if (ok) { P.lines.push(L); P.lead = (L.v - P.lines[0].v) / (P.lines.length - 1); }
    else paras.push({ dir: L.dir, lines: [L], lead: 0 });
  }
  // Lines that end early on purpose (addresses, lists, title blocks) are not one flowing paragraph.
  const out = [];
  for (const P of paras) {
    const wide = Math.max(...P.lines.map((l) => l.u1)), narrow = Math.min(...P.lines.map((l) => l.u0));
    let cur = [];
    const ends = P.lines.map((L, i) => {
      const next = P.lines[i + 1];
      return !next || wide - narrow < L.size * 12 || (() => {
        const w = next.chars.findIndex((c) => c.c === " ");
        const word = (w < 0 ? next.u1 : next.chars[w].along ?? next.u1) - next.u0;
        const room = Math.abs(L.u0 - narrow) > L.size * 0.8 && Math.abs((L.u0 + L.u1) / 2 - (wide + narrow) / 2) < L.size * 0.5 ? wide - narrow - (L.u1 - L.u0) : wide - L.u1;
        return room > word + L.size * 0.9;
      })();
    });
    // Mostly deliberate breaks: a list of short lines, so keep every line apart.
    const list = P.lines.length > 2 && ends.slice(0, -1).filter(Boolean).length * 2 >= P.lines.length - 1;
    P.lines.forEach((L, i) => {
      cur.push(L);
      if (list || ends[i]) { out.push(finish(cur, P)); cur = []; }
    });
  }
  function finish(ls, P) {
    const z = ls[0].size, d = P.dir, n = ls.length;
    const p = { dir: d, lines: ls, size: z, u0: Math.min(...ls.map((l) => l.u0)), u1: Math.max(...ls.map((l) => l.u1)), lead: n > 1 ? (ls[n - 1].v - ls[0].v) / (n - 1) : P.lead || z * 1.17 };
    p.first = ls[0].u0; p.rest = n > 1 ? Math.min(...ls.slice(1).map((l) => l.u0)) : ls[0].u0;
    p.top = ls[0].v - z * 0.8; p.bot = ls[n - 1].v + z * 0.22;
    const mids = ls.map((l) => (l.u0 + l.u1) / 2);
    p.centre = n > 1 && Math.max(...mids) - Math.min(...mids) < z * 0.5 && Math.max(...ls.map((l) => l.u0)) - p.u0 > z * 0.6 ? mids[0] : null;
    // Picking up after a footnote mark or another piece on the same line is not centring.
    if (p.centre != null && lines.some((l) => !ls.includes(l) && l.dir[0] === d[0] && l.dir[1] === d[1] && Math.abs(l.v - ls[0].v) < z * 0.6 && Math.abs(ls[0].u0 - l.u1) < z * 0.6)) p.centre = null;
    p.justify = p.centre == null && n > 2 && ls.slice(0, -1).every((l) => Math.abs(l.u1 - p.u1) < z * 0.12) && ls.slice(0, -1).filter((l) => {
      // Justified lines have stretched spaces; lines that merely end level do not.
      const i = l.chars.findIndex((c, n) => c.c === " " && !c.virtual && l.chars[n + 1]?.along != null && l.chars[n + 1].seg === c.seg);
      return i < 0 || Math.abs((l.chars[i + 1].along - l.chars[i].along) / l.chars[i].seg.sx - l.chars[i].seg.plainSpace) > 0.006;
    }).length * 2 >= n - 1;
    p.chars = [];
    ls.forEach((l, i) => {
      if (i && (!/[-‐/]$/.test(ls[i - 1].text) || l.text.startsWith("\ufffd"))) p.chars.push({ c: " ", seg: l.chars[0].seg, virtual: true });
      p.chars.push(...l.chars);
    });
    p.text = p.chars.map((c) => c.c).join("");
    p.id = l0id(ls[0]);
    return p;
  }
  function l0id(l) { return l.chars[0].seg.id; }
  // An underline is drawn as a separate thin line; tie it to its words so the two change together.
  for (const p of out) {
    p.under = [];
    for (const l of p.lines) for (const r of ruleOf(p.dir).H) {
      if (r.v < l.v + l.size * 0.02 || r.v > l.v + l.size * 0.32 || r.a < l.u0 - 1.5 || r.b > l.u1 + 1.5 || r.b - r.a < l.size * 0.8) continue;
      p.under.push(r);
      for (const c of l.chars) if (c.along != null && c.along >= r.a - 1 && c.along + c.adv <= r.b + 1.5) c.u = true;
    }
  }
  out.forEach((p) => (p.limit = rightLimit(p, out, ruleOf(p.dir), b)));
  out.forEach((p) => column(p, out, ruleOf(p.dir)));
  A = { segs, glyphs, graphics, paras: out, b, ruleOf, inv: Matrix.invert(page.getTransform()) };
  page.destroy();
  src.flow.set(key, A);
  if (src.flow.size > 8) src.flow.delete(src.flow.keys().next().value);
  return A;
}

// How far right a paragraph may run: the table border, the next column, or the page margin.
function rightLimit(p, all, rules, b) {
  const corners = [[b[0], b[1]], [b[2], b[1]], [b[0], b[3]], [b[2], b[3]]].map((c) => uv(p.dir, ...c)[0]);
  const lo = Math.min(...corners), hi = Math.max(...corners), z = p.size;
  const same = all.filter((q) => Math.abs(q.dir[0] - p.dir[0]) + Math.abs(q.dir[1] - p.dir[1]) < 0.01);
  const edge = Math.min(p.u0, ...same.map((q) => q.u0)) - lo;
  let R = Math.max(hi - Math.max(edge, 12), Math.min(hi - 12, Math.max(...same.map((q) => q.u1))));
  // Word saves the glow or shadow of a line of text as a small picture behind it. That picture is not a wall.
  const glow = (q) => q && q[3] - q[1] < z * 3 && p.lines.some((l) => q[0] > l.u0 - z * 1.2 && q[2] < l.u1 + z * 1.2 && q[1] < l.v - z * 0.4 && q[3] > l.v - z * 0.2 && q[1] > l.v - z * 2.4 && q[3] < l.v + z * 1.8);
  const beside = rules.V.filter((r) => r.a < p.bot - z * 0.3 && r.b > p.top + z * 0.3);
  p.glows = [...new Set(beside.filter((r) => glow(r.pic)).map((r) => r.box))];
  const crosses = (r) => r.a < p.bot - z * 0.3 && r.b > p.top + z * 0.3 && !glow(r.pic);
  const leftRule = Math.max(-1e9, ...rules.V.filter((r) => crosses(r) && r.u <= p.u0 + 1).map((r) => r.u));
  const pad = Math.min(8, Math.max(2, p.u0 - leftRule));
  for (const r of rules.V) if (crosses(r) && r.u > p.u1 - 1) R = Math.min(R, r.u - pad);
  for (const q of same) if (q !== p && q.top < p.bot - 1 && q.bot > p.top + 1 && q.u0 > p.u1) R = Math.min(R, q.u0 - z * 0.8);
  const n = p.lines.length;
  p.wide = Math.max(R, p.u1);
  if (p.justify) R = p.u1;
  else if (n > 1 && p.centre == null) {
    // Where the original broke its lines says how wide it really was.
    for (let i = 0; i + 1 < n; i++) {
      const nx = p.lines[i + 1], w = nx.chars.findIndex((c) => c.c === " ");
      const word = (w < 0 ? nx.u1 : nx.chars[w].along ?? nx.u1) - nx.u0;
      R = Math.min(R, p.lines[i].u1 + z * 0.25 + word - 0.1);
    }
  }
  return Math.max(R, p.u1);
}

// The column a paragraph sits in, and whether it is set left, centred, right or justified.
function column(p, all, rules) {
  const z = p.size, n = p.lines.length;
  let L = p.u0, R = p.justify ? p.u1 : p.wide;
  if (p.centre != null) L = Math.min(p.u0, 2 * p.centre - R);
  else if (n === 1) {
    const near = (q) => Math.abs(q.dir[0] - p.dir[0]) + Math.abs(q.dir[1] - p.dir[1]) < 0.01;
    const wall = Math.max(-1e9, ...rules.V.filter((r) => r.a < p.bot - z * 0.3 && r.b > p.top + z * 0.3 && r.u <= p.u0 + 1 && !p.glows.includes(r.box)).map((r) => r.u));
    const host = all.filter((q) => q !== p && near(q) && q.lines.length > 1 && q.u0 <= p.u0 + 1 && q.u1 >= p.u1 - 1).sort((a, b) => Math.abs(a.top - p.top) - Math.abs(b.top - p.top))[0];
    L = Math.min(p.u0, host && host.u0 > wall ? host.u0 : Math.min(...all.filter(near).filter((q) => q.u0 > wall).map((q) => q.u0)));
    if (wall > -1e9 && host == null && L - wall > z) L = Math.min(p.u0, wall + 5);
    for (const q of all) if (q !== p && near(q) && q.top < p.bot - 1 && q.bot > p.top + 1 && q.u1 < p.u0) L = Math.max(L, q.u1 + z * 0.8);
  }
  p.col = [L, R];
  p.align = p.justify ? "justify" : p.centre != null ? "center" : "left";
  if (n === 1 && p.u0 - L > z * 1.5) {
    if (Math.abs((p.u0 + p.u1) / 2 - (L + R) / 2) < z * 0.8) p.align = "center";
    else if (R - p.u1 < z * 0.6) p.align = "right";
  }
}

// Letter and word spacing as used in the original, in em.
function spacing(s, glyphs) {
  const known = glyphs.byFont.get(s.font.pointer);
  const extra = [], gaps = [];
  for (let i = 0; i + 1 < s.chars.length; i++) {
    const a = s.chars[i], b = s.chars[i + 1];
    if (a.virtual || b.virtual) continue;
    if (a.c === " ") { if (b.c !== " ") gaps.push((b.along - a.along) / s.sx); continue; }
    if (a.g) extra.push((b.along - a.along) / s.sx - s.font.advanceGlyph(a.g.gid));
  }
  const m = extra.length > 2 ? median(extra) : 0;
  s.tc = Math.abs(m) > 0.015 && Math.abs(m) < 1 ? m : 0;
  const sp = known?.get(32);
  const plain = sp !== undefined ? s.font.advanceGlyph(sp) + s.tc : 0.27;
  s.space = gaps.length ? Math.min(median(gaps), Math.max(plain * 2.2, 0.5)) : plain;
  s.plainSpace = sp !== undefined ? plain : Math.min(s.space, 0.3);
}

const styleOf = (s) => s.want || fallbackName(s.font);
const family = (n) => n.replace(/^[A-Z]{6}\+/, "").replace(/[-, ]?(bold|italic|oblique|regular|roman|medium|semi|demi|mt|ps)+/gi, "").toLowerCase();
// The same text style in bold or italic: from the PDF's own fonts when it has one, else a built-in match.
function variant(seg, bold, italic, A) {
  const own = styleOf(seg);
  if (own.bold === bold && own.italic === italic) return seg;
  seg.variants ||= {};
  const key = (bold ? "b" : "") + (italic ? "i" : "") + "_";
  if (!seg.variants[key]) {
    const name = family(seg.font.getName());
    const twin = A.segs.find((s) => { const f = fallbackName(s.font); return f.bold === bold && f.italic === italic && family(s.font.getName()) === name && reusable(s.font); });
    const want = { kind: own.kind, bold, italic };
    const font = twin ? twin.font : baseFont(want);
    const sp = twin ? A.glyphs.byFont.get(font.pointer)?.get(32) : font.encodeCharacter(32);
    const space = sp ? font.advanceGlyph(sp) : 0.27;
    seg.variants[key] = { ...seg, font, want, tc: 0, stroke: false, skew: 0, space, plainSpace: space };
  }
  return seg.variants[key];
}

const styleKey = (s) => [s.rise || 0, s.sx, s.sy, s.skew, s.stroke, s.color].join();

// One word -> glyphs in its own font where possible, else a close match for that word only.
function setWord(word, A, notes) {
  const cut = word.findIndex((c) => c.seg !== word[0].seg);
  // A word can change style half way: keep the original letters of every part that has them.
  if (cut > 0 && !word.every((c) => c.g && c.g.gid >= 0 && reusable(c.seg.font))) return [...setWord(word.slice(0, cut), A, notes), ...setWord(word.slice(cut), A, notes)];
  if (word.every((c) => c.g && c.g.gid >= 0 && reusable(c.seg.font))) {
    return word.map((c, i) => {
      const n = word[i + 1], s = c.seg, adv = s.font.advanceGlyph(c.g.gid);
      const exact = n && n.along != null && n.seg === s && (c.src || c).next === (n.src || n) ? (n.along - c.along) / s.sx : adv + s.tc;
      return { u: c.u, ch: c.c, font: s.font, gid: c.g.gid, adv, du: exact, seg: s };
    });
  }
  const out = [];
  for (let i = 0; i < word.length; ) { // a word can change style half way
    let j = i; while (j < word.length && word[j].seg === word[i].seg) j++;
    const s = word[i].seg;
    const r = chooseFont(word.slice(i, j).map((c) => c.c).join(""), s.font, A.glyphs.byFont.get(s.font.pointer), styleOf(s));
    if (!r.own) notes.swapped = true;
    out.push(...r.glyphs.map((g, n) => ({ u: word[i + n]?.u, ch: g.ch, font: r.font, gid: g.gid, adv: g.adv, du: g.adv + (r.own ? s.tc : 0), seg: s })));
    i = j;
  }
  return out;
}
function spaceGlyph(seg, A) {
  const own = reusable(seg.font) ? A.glyphs.byFont.get(seg.font.pointer)?.get(32) : undefined;
  if (own !== undefined) return { ch: " ", font: seg.font, gid: own, adv: seg.font.advanceGlyph(own), seg };
  const f = baseFont(styleOf(seg)), gid = f.encodeCharacter(32);
  return { ch: " ", font: f, gid, adv: f.advanceGlyph(gid), seg };
}

// Carries the original look of each word over to the new text.
function restyle(p, e, A) {
  const text = e.text;
  const flags = e.runs && e.runs.flatMap(([t, f]) => Array(t.length).fill(f));
  const words = (chars) => { const o = []; let w = []; for (const c of chars) { if (/\s/.test(c.c)) { if (w.length) o.push(w); w = []; } else w.push(c); } if (w.length) o.push(w); return o; };
  const old = words(p.chars), str = (w) => w.map((c) => c.c).join("");
  const olds = old.map(str);
  let from = 0;
  const starts = [];
  const rows = text.split("\n").map((r) => { const w = [...r.matchAll(/\S+/g)]; w.forEach((x) => starts.push(from + x.index)); from += r.length + 1; return w.map((x) => x[0]); });
  const news = rows.flat();
  const n = olds.length, m = news.length;
  let a = 0, z = 0;
  while (a < n && a < m && olds[a] === news[a]) a++;
  while (z < n - a && z < m - a && olds[n - 1 - z] === news[m - 1 - z]) z++;
  const map = new Array(m).fill(-1);
  for (let i = 0; i < a; i++) map[i] = i;
  for (let i = 0; i < z; i++) map[m - 1 - i] = n - 1 - i;
  const N = n - a - z, M = m - a - z;
  if (N && M && N * M < 4e6) {
    const T = Array.from({ length: N + 1 }, () => new Uint16Array(M + 1));
    for (let i = N - 1; i >= 0; i--) for (let j = M - 1; j >= 0; j--) T[i][j] = olds[a + i] === news[a + j] ? T[i + 1][j + 1] + 1 : Math.max(T[i + 1][j], T[i][j + 1]);
    for (let i = 0, j = 0; i < N && j < M; ) { if (olds[a + i] === news[a + j]) { map[a + j] = a + i; i++; j++; } else if (T[i + 1][j] >= T[i][j + 1]) i++; else j++; }
  }
  const used = new Set(map);
  let prev = -1, k = 0;
  // Bold, italic and underline chosen in the editor win over the look of the old word.
  const dress = (chars, at) => {
    if (!flags) return chars;
    let i = at;
    return chars.map((c) => {
      const f = flags[i] || ""; i += c.c.length;
      const seg = variant(c.seg, f.includes("b"), f.includes("i"), A), u = f.includes("u");
      return seg === c.seg ? { ...c, u, src: c.src || c } : { c: c.c, seg, u };
    });
  };
  return rows.map((r) => r.map((w) => {
    const pos = starts[k], at = map[k++];
    if (at >= 0) { prev = at; return dress(old[at], pos); }
    let like = prev + 1 < n && !used.has(prev + 1) ? prev + 1 : Math.max(0, prev);
    if (prev + 1 < n && !used.has(prev + 1)) prev++;
    const model = old[like] || [p.chars[0]];
    return dress([...w].map((c, i) => ({ c, seg: model[Math.min(i, model.length - 1)].seg })), pos);
  }));
}

// Breaks a paragraph into lines again. Returns lines of placed glyphs.
function setParagraph(p, e, A, notes) {
  const k = e.size ? e.size / p.size : 1;
  const rows = restyle(p, e, A);
  const align = e.align || p.align, kept = align === p.align;
  // Untouched alignment keeps the original's own edges; a new one uses the full column.
  let [L, R] = p.col, first = L, rest = L;
  if (kept && align === "center" && p.centre != null) { const half = Math.max((p.u1 - p.u0) / 2, Math.min(p.centre - L, R - p.centre)); L = first = rest = p.centre - half; R = p.centre + half; }
  else if (align === "left" || align === "justify") { if (p.align === "left" || p.align === "justify") { first = p.first; rest = p.rest; } if (kept || (p.align === "justify" && align === "left")) R = p.limit; }
  const just = align === "justify", lines = [], lead = p.lead * k;
  for (const row of rows) {
    let line = null;
    const begin = () => { line = { words: [], w: 0, first: !lines.length }; lines.push(line); };
    begin();
    for (const word of row) {
      let g = setWord(word, A, notes);
      const wide = (q) => q.reduce((t, x) => t + x.du * x.seg.sx * k, 0), room = R - Math.min(first, rest);
      // Longer than a whole line (a web address, Chinese or Japanese text): break it wherever the line is full.
      while (p.lines.length > 1 && g.length > 1 && room > p.size * 3 && wide(g) > room + p.size * 0.5) {
        if (line.words.length) { line.soft = true; begin(); }
        const from = line.first ? first : rest;
        let n = 1, t = g[0].du * g[0].seg.sx * k;
        while (n < g.length - 1 && t + g[n].du * g[n].seg.sx * k <= R - from) { t += g[n].du * g[n].seg.sx * k; n++; }
        line.words.push({ g: g.slice(0, n), w: t, gap: 0 }); line.w = t; begin();
        g = g.slice(n);
      }
      const w = wide(g);
      const last = line.words.at(-1);
      const s = last && last.g.at(-1).seg;
      const gap = last ? (just || p.justify ? s.plainSpace : s.space) * s.sx * k : 0;
      if (last && line.w + gap + w > R - (line.first ? first : rest) + p.size * 0.03) { line.soft = true; begin(); line.words.push({ g, w, gap: 0 }); line.w = w; }
      else { line.words.push({ g, w, gap }); line.w += gap + w; }
    }
  }
  while (lines.length > 1 && !lines.at(-1).words.length) lines.pop();
  lines.forEach((l, i) => {
    let u = l.first ? first : rest;
    if (align === "center") u = Math.max(Math.min(L, p.u0), (L + R) / 2 - l.w / 2);
    if (align === "right") u = Math.max(Math.min(L, p.u0), R - l.w);
    const gaps = l.words.length - 1;
    const add = just && l.soft && gaps ? (R - u - l.w) / gaps : 0;
    l.glyphs = []; l.u = u; l.v = p.lines[0].v + i * lead;
    l.words.forEach((w, n) => {
      l.glyphs.push(...w.g);
      const next = l.words[n + 1];
      if (next) { const sp = spaceGlyph(w.g.at(-1).seg, A); l.glyphs.push({ ...sp, u: w.g.at(-1).u && next.g[0].u, du: (next.gap + add) / (sp.seg.sx * k) }); }
    });
    l.end = u + l.w + add * gaps;
  });
  return { lines, k, lead };
}

// The original lines of a paragraph, as glyphs, for moving it without changing it.
function keepParagraph(p, A, notes) {
  return { k: 1, lead: p.lead, lines: p.lines.map((L) => {
    const glyphs = [];
    let word = [];
    const close = (next) => {
      if (!word.length) return;
      const g = setWord(word, A, {});
      const start = word[0].along, w = g.reduce((t, x) => t + x.du * x.seg.sx, 0);
      glyphs.push(...g);
      if (next) { const sp = spaceGlyph(word.at(-1).seg, A); glyphs.push({ ...sp, u: word.at(-1).u && next.u, du: (next.along - start - w) / sp.seg.sx }); }
      word = [];
    };
    for (const c of L.chars) { if (c.c === " ") continue; if (word.length && c.brk) close(c); word.push(c); }
    close(null);
    return { u: L.u0, v: L.v, end: L.u1, glyphs };
  }) };
}

// Works out the whole page after all edits: what to remove, what to write where, and what must make room.
function layoutPage(src, index, edits, noRoom) {
  const over = split(edits);
  const A = analyse(src, index, edits["#"] ? edits : over.base);
  edits = over.own;
  const notes = { swapped: false, full: false };
  const blocks = A.paras.map((p) => {
    const e = edits[p.id];
    const b = { p, e, top0: p.top, old: p.bot, bot: p.bot, u0: p.u0, u1: p.u1, shift: 0, laid: null };
    if (e) {
      if (e.text.trim()) {
        b.laid = setParagraph(p, e, A, notes);
        const z = p.size * b.laid.k;
        b.bot = b.laid.lines.at(-1).v + z * 0.22;
        b.u0 = Math.min(...b.laid.lines.map((l) => l.u)); b.u1 = Math.max(...b.laid.lines.map((l) => l.end));
        if (z > p.size) { const d = (z - p.size) * 0.8; b.bot += d; for (const l of b.laid.lines) l.v += d; }
      } else { b.laid = { lines: [], k: 1 }; b.bot = b.top0; }
    }
    return b;
  });
  const missing = Object.keys(edits).some((id) => !A.paras.some((p) => p.id === +id));
  if (missing) throw new Error("That text could not be found on the page any more.");
  const ops = [];
  const H = new Map();
  const rulesNow = (d) => { const k = d.map((x) => x.toFixed(3)).join(); if (!H.has(k)) H.set(k, A.ruleOf(d).H.map((r) => ({ ...r }))); return H.get(k); };
  const upright = (d) => Math.abs(d[0] - 1) < 0.001 && Math.abs(d[1]) < 0.001;
  // Vertical bands that hold something other than upright lines.
  const bands = [...A.graphics.lines.filter((l) => Math.abs(l[0] - l[2]) > 0.6).map((l) => [Math.min(l[1], l[3]), Math.max(l[1], l[3])]), ...A.graphics.busy.map((g) => [g[1], g[3]]), ...A.graphics.images.map((g) => [g[1], g[3]])];
  const top = (b) => b.top0 + b.shift, was = (b) => b.old + b.shift, now = (b) => b.bot + b.shift;

  for (const E of blocks.filter((b) => b.e && b.laid.lines.length && b.bot > b.old + 0.2).sort((a, b) => a.top0 - b.top0)) {
    const d = E.p.dir, z = E.p.size;
    const over = (a, b) => Math.min(a.u0, a.p.u0) < b.u1 - 1 && Math.max(a.u1, a.p.u1) > b.u0 + 1;
    const base = E.p.lines.at(-1).v + E.shift;
    const wall = Math.min(1e9, ...rulesNow(d).filter((r) => isBorder(r, base, z, E.p.lines.at(-1).u0, E.p.lines.at(-1).u1) && Math.min(r.b, E.u1) - Math.max(r.a, E.u0) > (E.u1 - E.u0) * 0.3).map((r) => r.v));
    const cell = blocks.filter((b) => b !== E && Math.abs(b.p.dir[0] - d[0]) + Math.abs(b.p.dir[1] - d[1]) < 0.01 && top(b) > was(E) - z * 0.35 && top(b) < wall && over(b, E)).sort((a, b) => top(a) - top(b));
    const inCell = new Set([E, ...cell]);
    const pageBottom = Math.max(...[[A.b[0], A.b[1]], [A.b[2], A.b[1]], [A.b[0], A.b[3]], [A.b[2], A.b[3]]].map((c) => uv(d, ...c)[1]));
    let floorWas = was(E), floor = now(E), lowest = was(E);
    const row = [];
    for (let i = 0; i < cell.length; ) {
      // Pieces side by side on one line move together.
      const group = [cell[i++]], t = top(group[0]);
      while (i < cell.length && top(cell[i]) < t + Math.min(group[0].p.size, cell[i].p.size) * 0.5 && group.every((g) => cell[i].p.u0 > g.p.u1 - 1 || cell[i].p.u1 < g.p.u0 + 1)) group.push(cell[i++]);
      const gap = Math.max(0, t - floorWas), keep = Math.min(gap, E.p.lead * 0.5), need = floor + keep - t;
      if (need <= 0.05) break;
      for (const b of group) { row.push([b, need]); lowest = Math.max(lowest, was(b)); }
      floorWas = Math.max(...group.map(was)); floor = Math.max(...group.map(now)) + need;
    }
    for (const [b, n] of row) b.shift += n;
    if (wall < 1e9) {
      const pad = Math.min(wall - lowest, z * 0.35), h = floor + pad - wall;
      if (h > 0.3 && !(upright(d) && !noRoom && makeRoom(wall, h, inCell))) notes.full = true;
    } else if (floor > pageBottom - 8) notes.full = true;
  }

  // The box is full: slide everything below it down, into the next empty band on the page.
  function makeRoom(wall, h, inCell) {
    let c1 = wall - 0.7;
    // Borders are often drawn as thin bars or double lines: cut above the whole bundle.
    for (let again = true; again; ) { again = false; for (const q of bands) if (q[1] - q[0] < 0.7 && q[0] < c1 + 0.5 && q[0] > c1 - 1.2) { c1 = q[0] - 0.7; again = true; } }
    if (bands.some((q) => q[0] < c1 - 0.2 && q[1] > c1 + 0.2)) return false;
    const taken = [...bands.map((q) => [q[0] - 0.8, q[1] + 0.8]), ...blocks.filter((b) => !inCell.has(b)).map((b) => { const p = b.p, c = [xy(p.dir, b.u0, top(b)), xy(p.dir, b.u1, now(b)), xy(p.dir, b.u0, now(b)), xy(p.dir, b.u1, top(b))].map((q) => q[1]); return [Math.min(...c), Math.max(...c)]; })].filter((q) => q[1] > c1).sort((a, b) => a[0] - b[0]);
    let c2 = c1 + 1.4, found = false;
    for (const q of taken) { if (q[0] - c2 > h + 1) { found = true; break; } c2 = Math.max(c2, q[1]); }
    if ((!found || c2 > A.b[3] - 10) && A.b[3] - 10 - c2 < h) return false;
    c2 += 0.4;
    for (const q of bands) if (q[0] > c1 && q[0] < c2) { q[0] += h; q[1] += h; }
    for (const b of blocks) if (!inCell.has(b)) {
      if (upright(b.p.dir)) { if (top(b) >= c1 - 1 && top(b) < c2) b.shift += h; }
      else { const y = xy(b.p.dir, b.u0, top(b))[1]; if (y >= c1 && y < c2) b.turn = (b.turn || 0) + h; }
    }
    for (const rs of H.values()) for (const r of rs) if (r.v > c1 && r.v < c2) r.v += h;
    ops.push({ c1, c2, h });
    return true;
  }
  return { A, blocks, ops, notes };
}

function writeBlock(doc, obj, b, A, inv) {
  const { p, e } = b, laid = b.laid || keepParagraph(p, A);
  let body = "";
  for (const l of laid.lines) {
    let u = l.u, i = 0;
    while (i < l.glyphs.length) {
      const f = l.glyphs[i], s = f.seg, key = styleKey(s);
      let j = i, tj = "[", start = u;
      const run = [];
      for (; j < l.glyphs.length && l.glyphs[j].font.pointer === f.font.pointer && styleKey(l.glyphs[j].seg) === key; j++) {
        const g = l.glyphs[j];
        run.push(g);
        tj += "<" + g.gid.toString(16).padStart(4, "0") + ">";
        const x = g.du - g.adv;
        if (Math.abs(x) > 0.0005) tj += num(-x * 1000);
        u += g.du * s.sx * laid.k;
      }
      const name = addResource(doc, obj, "Font", fontRef(doc, f.font, run));
      const [x, y] = xy(p.dir, start, l.v + b.shift - (s.rise || 0) * laid.k), [dx, dy] = p.dir, sx = s.sx * laid.k, sy = s.sy * laid.k, sk = (s.skew || 0) * laid.k;
      const m = cat([sx * dx, sx * dy, sy * dy + sk * dx, -sy * dx + sk * dy, x, y + (b.turn || 0)], inv);
      const col = (e?.color || s.color).map((c) => num(c / 255)).join(" ");
      body += `q BT ${col} rg ${s.stroke ? `${col} RG ${num(0.03)} w 2` : "0"} Tr 0 Tc 0 Tw 100 Tz 0 Ts /${name} 1 Tf ${cm(m)} Tm ${tj}] TJ ET Q\n`;
      i = j;
    }
    // Underlines
    u = l.u;
    let from = null, thick = 0, drop = 0, paint = null;
    const line = () => {
      if (from == null) return;
      const v = l.v + b.shift + drop, q = [[from, v], [u, v], [u, v + thick], [from, v + thick]].map(([a, c]) => { const [x, y] = xy(p.dir, a, c); return pt(inv, x, y + (b.turn || 0)).map(num).join(" "); });
      body += `q ${paint} rg ${q[0]} m ${q[1]} l ${q[2]} l ${q[3]} l h f Q\n`;
      from = null;
    };
    for (const g of l.glyphs) {
      const col = (e?.color || g.seg.color).map((c) => num(c / 255)).join(" ");
      if (from != null && (!g.u || col !== paint)) line();
      if (g.u && from == null) { const sy = g.seg.sy * laid.k; from = u; paint = col; thick = sy * (styleOf(g.seg).bold ? 0.09 : 0.06); drop = sy * 0.1; }
      u += g.du * g.seg.sx * laid.k;
    }
    line();
  }
  return body;
}

// Copies the page's own drawing into a reusable form, keeping either only its text or only its graphics.
function layerOf(doc, obj, keepText) {
  const copy = doc.newDictionary();
  copy.put("Type", doc.newName("Page"));
  for (const k of ["MediaBox", "CropBox", "Rotate", "Resources"]) { const v = obj.getInheritable(k); if (!v.isNull()) copy.put(k, v); }
  copy.put("Contents", obj.get("Contents"));
  const at = doc.countPages();
  doc.insertPage(-1, doc.addObject(copy));
  try {
    const page = doc.loadPage(at), b = page.getBounds();
    const a = page.createAnnotation("Redact");
    a.setRect([b[0] - 500, b[1] - 500, b[2] + 500, b[3] + 500]);
    if (keepText) page.applyRedactions(false, 1, 2, 1); else page.applyRedactions(false, 0, 0, 0);
    page.destroy();
    const o = doc.findPage(at), c = o.get("Contents");
    let bytes = "";
    const read = (s) => { const v = s.readStream().asUint8Array().slice(); let t = ""; for (let i = 0; i < v.length; i += 8192) t += String.fromCharCode(...v.subarray(i, i + 8192)); return t; };
    if (c.isArray()) c.forEach((s) => (bytes += read(s) + "\n")); else if (!c.isNull()) bytes = read(c);
    const box = o.getInheritable("MediaBox");
    return doc.addStream(Uint8Array.from(bytes, (x) => x.charCodeAt(0)), { Type: doc.newName("XObject"), Subtype: doc.newName("Form"), BBox: box, Resources: o.getInheritable("Resources") });
  } finally { doc.deletePage(at); }
}
const makeForm = (doc, obj, parts, res) => doc.addStream(parts, { Type: doc.newName("XObject"), Subtype: doc.newName("Form"), BBox: obj.getInheritable("MediaBox"), Resources: res });

function snapshot(doc, index) {
  const page = doc.loadPage(index), pix = page.toPixmap(Matrix.scale(0.7, 0.7), ColorSpace.DeviceGray, false, false);
  const d = pix.getPixels().slice(); pix.destroy(); page.destroy();
  return d;
}

// Gets a page ready for the engine's own rewriting, which has two gaps: parts that borrow the page's
// fonts and pictures lose them, and the thickness of outlined letters is forgotten.
function prepare(doc, obj, res, seen = new Set()) {
  if (!res.isDictionary()) return;
  calmFonts(doc, res);
  const X = res.get("XObject");
  if (X.isDictionary()) X.forEach((x) => {
    if (!x.isStream() || !x.get("Subtype").isName() || x.get("Subtype").asName() !== "Form") return;
    const id = x.isIndirect() ? x.asIndirect() : 0;
    if (seen.has(id)) return;
    seen.add(id);
    if (!x.get("Resources").isDictionary()) x.put("Resources", res);
    prepare(doc, x, x.get("Resources"), seen);
    const now = keepWidths(doc, x.readStream().asUint8Array().slice(), x.get("Resources"));
    if (now) x.writeStream(now);
  });
}
// Some fonts, Cambria among them, claim letters several lines tall. Removing one letter would then also
// take its neighbours above and below, so such a font gets a twin with sensible heights.
// The true heights go back once the page is done, so the saved file keeps its fonts as they were.
let calmed = [];
function uncalm() { for (const back of calmed) back(); calmed = []; }
function calmFonts(doc, res) {
  const F = res.get("Font");
  if (!F.isDictionary()) return;
  const clone = (o) => { const n = doc.newDictionary(); o.forEach((v, k) => n.put(k, v)); return n; }, swap = [];
  F.forEach((font, name) => {
    if (!font.isDictionary()) return;
    const box = font.get("FontBBox"), fm = font.get("FontMatrix");
    if (box.isArray() && fm.isArray() && Math.abs((box.get(3).asNumber() - box.get(1).asNumber()) * fm.get(3).asNumber()) > 1.9) {
      const f = clone(font); const em = 1 / fm.get(3).asNumber();
      f.put("FontBBox", em > 0 ? [0, -0.25 * em, em, 0.95 * em] : [0, 0.95 * em, -em, -0.25 * em]);
      calmed.push(() => f.put("FontBBox", box));
      swap.push([name, doc.addObject(f)]); return;
    }
    const kids = font.get("DescendantFonts"), low = kids.isArray() ? kids.get(0) : font, D = low.get("FontDescriptor");
    if (!D.isDictionary()) return;
    const v = (k) => { const x = D.get(k); return x.isNumber() ? x.asNumber() : 0; };
    if (v("Ascent") <= 1250 && v("Descent") >= -650 && v("Descent") <= 0) return;
    const d = clone(D), up = D.get("Ascent"), down = D.get("Descent"); d.put("Ascent", 950); d.put("Descent", -250);
    calmed.push(() => { d.put("Ascent", up); d.put("Descent", down); });
    const f = clone(font);
    if (low === font) f.put("FontDescriptor", doc.addObject(d));
    else { const l = clone(low); l.put("FontDescriptor", doc.addObject(d)); const a = doc.newArray(); a.push(doc.addObject(l)); f.put("DescendantFonts", a); }
    swap.push([name, doc.addObject(f)]);
  });
  for (const [n, f] of swap) F.put(n, f);
}
function preparePage(doc, obj) {
  if (!obj.getInheritable("Resources").isDictionary()) obj.put("Resources", doc.newDictionary());
  const res = obj.getInheritable("Resources");
  if (careful) dropBroken(doc, res);
  tame(res);
  prepare(doc, obj, res);
  const c = obj.get("Contents"), parts = [];
  if (c.isArray()) c.forEach((s) => { if (s.isStream()) parts.push(s.readStream().asUint8Array().slice()); }); else if (c.isStream()) parts.push(c.readStream().asUint8Array().slice());
  const all = new Uint8Array(parts.reduce((n, b) => n + b.length + 1, 0));
  let at = 0; for (const b of parts) { all.set(b, at); at += b.length; all[at++] = 10; }
  const now = keepWidths(doc, all, res);
  if (now) obj.put("Contents", doc.addStream(now, {}));
}
// The shadow of a line of text goes when the text is changed, or the old words would still show.
function dropGlows(doc, obj, boxes, inv) {
  const X = obj.getInheritable("Resources").get("XObject"), c = obj.get("Contents");
  if (!boxes.length || !X.isDictionary()) return;
  const parts = [];
  if (c.isArray()) c.forEach((s) => { if (s.isStream()) parts.push(s.readStream().asUint8Array().slice()); }); else if (c.isStream()) parts.push(c.readStream().asUint8Array().slice());
  let t = ""; for (const b of parts) { for (let i = 0; i < b.length; i += 8192) t += String.fromCharCode(...b.subarray(i, i + 8192)); t += "\n"; }
  const want = boxes.map(([x0, y0, x1, y1]) => { const p = [pt(inv, x0, y0), pt(inv, x1, y1)]; return [Math.min(p[0][0], p[1][0]), Math.min(p[0][1], p[1][1]), Math.max(p[0][0], p[1][0]), Math.max(p[0][1], p[1][1])]; });
  // A shadow fades out to nothing at its border. A button or a label with solid edges stays.
  const fades = (x) => {
    if (!x.isStream() || !x.get("SMask").isStream()) return false;
    let img, mask, pix;
    try {
      img = doc.loadImage(x); mask = img.getMask(); if (!mask) return false;
      pix = mask.toPixmap();
      const w = pix.getWidth(), h = pix.getHeight(), n = pix.getNumberOfComponents(), s = pix.getStride(), d = pix.getPixels();
      let sum = 0;
      for (let i = 0; i < w; i++) sum += d[i * n] + d[(h - 1) * s + i * n];
      for (let i = 0; i < h; i++) sum += d[i * s] + d[i * s + (w - 1) * n];
      return sum / (2 * (w + h)) < 16;
    } catch { return false; } finally { pix?.destroy(); mask?.destroy(); img?.destroy(); }
  };
  const N = "(-?[\\d.]+)\\s+";
  const now = t.replace(new RegExp(`${N.repeat(6)}cm\\s*/([^\\s/<>()[\\]]+)\\s+Do\\b`, "g"), (m, a, b, c2, d, e, f, name) => {
    [a, b, c2, d, e, f] = [a, b, c2, d, e, f].map(Number);
    const box = [Math.min(e, e + a), Math.min(f, f + d), Math.max(e, e + a), Math.max(f, f + d)];
    return !b && !c2 && want.some((q) => q.every((v, i) => Math.abs(v - box[i]) < 0.5)) && fades(X.get(name)) ? "" : m;
  });
  if (now !== t) obj.put("Contents", doc.addStream(Uint8Array.from(now, (x) => x.charCodeAt(0)), {}));
}
// Writes "0.4 w" as a named setting, which survives the rewriting. Only for pages with outlined letters.
function keepWidths(doc, b, res) {
  let t = ""; for (let i = 0; i < b.length; i += 8192) t += String.fromCharCode(...b.subarray(i, i + 8192));
  // Notes such as "read this as a tab" make the rewriting drop the letters around them, so they go.
  const plain = t.replace(/\/ActualText\s*(?:<[0-9A-Fa-f\s]*>|\((?:\\[^]|[^\\()])*\))/g, ""), changed = plain !== t;
  t = plain;
  const bytes = () => Uint8Array.from(t, (x) => x.charCodeAt(0));
  if (!/[1256]\s+Tr\b/.test(t) || !res.isDictionary()) return changed ? bytes() : null;
  // Skips strings, comments and pictures, so only real instructions are touched.
  const re = /%[^\r\n]*|\((?:\\[^]|[^\\()]|\((?:\\[^]|[^\\()]|\((?:\\[^]|[^\\()])*\))*\))*\)|\bBI\b[^]*?\bID\s[^]*?\sEI(?=\s|$)|<[0-9A-Fa-f\s]*>|(?<![\w./#-])(\d*\.?\d+)\s+w(?![\w*'"])/g;
  const names = new Map();
  t = t.replace(re, (m, v) => {
    if (v === undefined) return m;
    if (!names.has(v)) {
      let E = res.get("ExtGState"); if (!E.isDictionary()) { res.put("ExtGState", doc.newDictionary()); E = res.get("ExtGState"); }
      const n = "PdL" + ++nameSeq; E.put(n, doc.addObject({ Type: doc.newName("ExtGState"), LW: +v })); names.set(v, n);
    }
    return `/${names.get(v)} gs `;
  });
  return names.size || changed ? bytes() : null;
}

// Really replaces text: the old letters are removed from the page, then the new ones are written in place.
// Returns links and fields that were moved, with their old places.
function applyEdits(doc, index, edits, src) {
  let L = layoutPage(src, index, edits);
  const obj = doc.findPage(index);
  // Work without the page's own annotations, so removing text never touches its links or comments.
  const annots = obj.get("Annots"), moved = [];
  for (const f of fontRefs.get(doc)?.values() || []) f.used = true;
  preparePage(doc, obj);
  dropGlows(doc, obj, L.blocks.filter((b) => b.e || Math.abs(b.shift) > 0.01 || b.turn).flatMap((b) => b.p.glows || []), L.A.inv);
  obj.delete("Annots");
  try {
    // Take away the old underlines of text that is about to be written again.
    const lines = L.blocks.filter((b) => b.e || Math.abs(b.shift) > 0.01).flatMap((b) => b.p.under.map((r) => { const q = [[r.a - 1.5, r.v - 1.3], [r.b + 1.5, r.v - 1.3], [r.a - 1.5, r.v + 1.3], [r.b + 1.5, r.v + 1.3]]; return q.flatMap((c) => xy(b.p.dir, ...c)); }));
    if (lines.length) {
      const page = doc.loadPage(index), a = page.createAnnotation("Redact");
      a.setQuadPoints(lines);
      page.applyRedactions(false, 0, 1, 1);
      page.destroy();
    }
    let layers = null;
    if (L.ops.length) {
      // Separate text from graphics, and only trust the split if the page still looks identical.
      const c0 = obj.get("Contents"), r0 = obj.getInheritable("Resources"), before = snapshot(doc, index);
      const G = layerOf(doc, obj, false), T = layerOf(doc, obj, true);
      const res = { XObject: { G, T } };
      obj.put("Contents", doc.addStream("/G Do /T Do", {}));
      obj.put("Resources", res);
      const after = snapshot(doc, index);
      let diff = 0;
      for (let i = 0; i < before.length; i++) if (Math.abs(before[i] - after[i]) > 40) diff++;
      obj.put("Contents", c0); obj.put("Resources", r0);
      if (diff > before.length * 0.0002) L = layoutPage(src, index, edits, true); else layers = { G };
    }
    const { A, blocks, ops } = L;
    const page = doc.loadPage(index);
    const inv = A.inv, T = Matrix.invert(inv);
    const quads = [], write = [], going = new Map(), stay = [];
    for (const b of blocks) {
      if (!b.e && !(Math.abs(b.shift) > 0.01) && !b.turn) continue;
      write.push(b);
      for (const c of b.p.chars) {
        if (c.virtual) continue;
        going.set(c.at, { c, own: null });
      }
    }
    // Touch each letter where no staying letter reaches, or tall neighbours would go with it.
    const st = page.toStructuredText("preserve-whitespace");
    st.walk({ onChar(ch, o, _f, _s, q) {
      const box = [Math.min(q[0], q[2], q[4], q[6]), Math.min(q[1], q[3], q[5], q[7]), Math.max(q[0], q[2], q[4], q[6]), Math.max(q[1], q[3], q[5], q[7])];
      const g = going.get(near(o[0], o[1]));
      if (g) g.own = box; else if (ch.trim()) stay.push(box);
    } });
    st.destroy();
    const rows = new Map(), H = 40; // staying letters by height on the page, to look up quickly
    for (const k of stay) for (let i = Math.floor(Math.max(k[1], -5e3) / H); i <= Math.floor(Math.min(k[3], 2e4) / H); i++) { if (!rows.has(i)) rows.set(i, []); rows.get(i).push(k); }
    const nearby = (o) => { const f = []; for (let i = Math.floor(o[1] / H); i <= Math.floor(o[3] / H) && f.length < 5000; i++) for (const k of rows.get(i) || []) if (k[0] < o[2] && k[2] > o[0] && k[1] < o[3] && k[3] > o[1]) f.push(k); return f; };
    for (const { c, own } of going.values()) {
      let x = c.cx, y = c.cy, r = Math.max(0.05, c.seg.size * 0.04);
      const hits = (px, py) => close.some((k) => px + r > k[0] && px - r < k[2] && py + r > k[1] && py - r < k[3]);
      const close = own ? nearby(own) : [];
      if (close.length && hits(x, y)) r = 0.1;
      if (close.length && hits(x, y)) find: for (const fy of [0.5, 0.4, 0.6, 0.3, 0.7, 0.2, 0.8, 0.1, 0.9, 0.05, 0.95]) for (const fx of [0.5, 0.3, 0.7]) {
        const px = own[0] + (own[2] - own[0]) * fx, py = own[1] + (own[3] - own[1]) * fy;
        if (!hits(px, py)) { x = px; y = py; break find; }
      }
      quads.push([x - r, y - r, x + r, y - r, x - r, y + r, x + r, y + r]);
    }
    const a = page.createAnnotation("Redact");
    a.setQuadPoints(quads);
    page.applyRedactions(false, 0, 0, 0);
    page.destroy();

    if (layers) {
      const text = layerOf(doc, obj, true);
      const [x0, , x1] = [A.b[0] - 50, 0, A.b[2] + 50];
      const clip = (y0, y1) => { const q = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map((c) => pt(inv, ...c).map(num).join(" ")); return `${q[0]} m ${q[1]} l ${q[2]} l ${q[3]} l h W n `; };
      const move = (m) => `${cm(cat(cat(T, m), inv))} cm `;
      let g = layers.G;
      for (const { c1, c2, h } of ops) {
        const k = (h + 1) / 0.3; // stretch a hair-thin slice to fill the gap, so table borders stay joined
        g = makeForm(doc, obj, `q ${clip(c1 - 0.5, c1 + h + 0.5)}${move([1, 0, 0, k, 0, c1 - 0.5 - (c1 - 0.15) * k])}/G Do Q\nq ${clip(A.b[1] - 50, c1)}/G Do Q\nq ${clip(c1 + h, c2 + h)}${move([1, 0, 0, 1, 0, h])}/G Do Q\nq ${clip(c2 + h, A.b[3] + 50)}/G Do Q\n`, { XObject: { G: g } });
      }
      obj.put("Resources", doc.addObject({ XObject: { PdG: g, PdT: text } }));
      obj.put("Contents", doc.addStream("/PdG Do\n/PdT Do\n", {}));
      if (annots.isArray()) annots.forEach((an) => {
        const r = an.get("Rect"); if (!r.isArray()) return;
        const v = [0, 1, 2, 3].map((i) => r.get(i).asNumber());
        const p = [pt(T, v[0], v[1]), pt(T, v[2], v[3])];
        let y = Math.min(p[0][1], p[1][1]), by = 0;
        for (const o of ops) if (y + by >= o.c1 - 1 && y + by < o.c2) by += o.h;
        if (!by) return;
        moved.push([an, v]);
        const q = p.map((c) => pt(inv, c[0], c[1] + by));
        an.put("Rect", [Math.min(q[0][0], q[1][0]), Math.min(q[0][1], q[1][1]), Math.max(q[0][0], q[1][0]), Math.max(q[0][1], q[1][1])]);
      });
    }
    contain(doc, obj);
    let body = "";
    for (const b of write) body += writeBlock(doc, obj, b, A, inv);
    appendContent(doc, obj, body);
  } finally {
    uncalm();
    if (annots.isNull()) obj.delete("Annots"); else obj.put("Annots", annots);
  }
  return moved;
}

// Try the page with one more edit and report anything the person should know before it is drawn.
export function checkEdit({ src, index, edits }) {
  const s = sources.get(src);
  const { notes, ops } = layoutPage(s, index, edits);
  return { ...notes, ops: ops.length };
}

export function checkText({ text }) {
  for (const line of text.split("\n")) chooseFont(line, null, null, { kind: "sans" });
  return true;
}

/* ---------- moving, resizing and deleting what is on the page ---------- */
function thingsOf(src, index, base) {
  src.things ||= new Map();
  const key = below(index, base);
  let R = src.things.get(key);
  if (R) return R;
  const doc = currentDoc(src, index, base, base ? src.filled : undefined), obj = doc.findPage(index);
  if (unfinished(O.contents(obj))) throw new Error("This page is damaged, so its parts can't be picked one by one.");
  const page = doc.loadPage(index), b = page.getBounds(), P = page.getTransform(); page.destroy();
  const far = O.measure(doc, index, obj), w = O.walk(doc, obj, { way: "list", far, P });
  const D = cat(P, Matrix.translate(-b[0], -b[1])), view = [0, 0, b[2] - b[0], b[3] - b[1]];
  for (const t of w.things) { t.ctm &&= cat(t.ctm, D); t.seen = O.cut(O.span(D, t.seen[2] >= t.seen[0] && t.seen[3] >= t.seen[1] ? t.seen : [0, 0, -1, -1]), view); if (!(t.box[2] >= t.box[0] && t.box[3] >= t.box[1])) t.seen = [0, 0, -1, -1]; }
  for (const f of w.forms) if (f?.box) f.box = O.span(D, f.box);
  // Which paragraph a letter belongs to, so a click on a word takes the whole block of text.
  const para = new Map(), letter = new Map(), A = analyse(src, index, base);
  for (const p of A.paras) for (const c of p.chars) if (c.at) { para.set(c.at, p.id); letter.set(c.at, c.c); }
  for (const t of w.things) if (t.at) t.words = t.at.map((o) => letter.get(near(o[0], o[1])) || "").join("");
  // A white sheet with nothing under it can't be seen, so it can't be picked either. White over something else can: it hides that.
  const seenYet = (t) => t.seen[2] >= t.seen[0] && !t.hidden && !t.lost, hits = (a, b) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
  for (let i = 0; i < w.things.length; i++) { const t = w.things[i]; if (!t.white || !seenYet(t)) continue; let on = i > 20000; for (let k = i - 1; k >= 0 && !on; k--) on = seenYet(w.things[k]) && hits(w.things[k].seen, t.seen); if (!on) t.hidden = true; }
  // Comments and stamps lie on top of the page, each a thing of its own. Links and form fields can't be picked.
  const own = w.things.length, A2 = obj.get("Annots");
  if (A2.isArray()) for (let i = 0; i < A2.length; i++) {
    const an = A2.get(i), q = an.isDictionary() ? numbersOf(an.get("Rect")) : null, sub = q && an.get("Subtype").isName() ? an.get("Subtype").asName() : "", F = q && an.get("F").isNumber() ? an.get("F").asNumber() : 0;
    const box = q && q.length === 4 ? O.span(D, q) : [0, 0, -1, -1];
    w.things.push({ id: own + i, kind: "note", box, seen: O.cut(box, view), hidden: !sub || /^(Link|Widget|Popup|TrapNet|PrinterMark)$/.test(sub) || (F & 0x62) !== 0, link: sub === "Link" });
  }
  R = { own, things: w.things, forms: w.forms, far, P, D, view, of: O.group(w.things, w.forms, view, (o) => para.get(near(o[0], o[1]))), sums: new Map() };
  R.sets = new Map(); R.of.forEach((g, i) => { if (!R.sets.has(g)) R.sets.set(g, []); R.sets.get(g).push(i); });
  src.things.set(key, R);
  if (src.things.size > 4) src.things.delete(src.things.keys().next().value);
  return R;
}
function applyObjects(doc, index, edits, src) {
  const { ops, base } = split(edits), R = thingsOf(src, index, base), acts = O.sum(ops, R.things.length), obj = doc.findPage(index);
  if (!acts.size) return [];
  const count = new Uint32Array(R.things.length + 1); // changed things up to each number
  for (let i = 0; i < R.things.length; i++) count[i + 1] = count[i] + (acts.has(i) ? 1 : 0);
  const back = O.inv(R.D), user = new Map(), what = (n) => { const a = acts.get(n); if (!a || a === "gone") return a; const k = a.join(); if (!user.has(k)) user.set(k, cat(cat(R.D, a), back)); return user.get(k); };
  const moved = moveNotes(doc, obj, R, acts, (a) => cat(cat(R.D, a), back));
  if (!count[R.own]) return moved;
  const w = O.walk(doc, obj, { way: "write", far: R.far, P: R.P, what, parts: R.forms.map((f) => ({ ...f, open: count[f.to] > count[f.from] })) });
  // A deleted picture leaves the file too, not only the page.
  const X = w.res.get("XObject");
  if (X.isDictionary()) { const idle = []; X.forEach((_x, k) => { if (!w.used.has(k)) idle.push(k); }); for (const k of idle) X.delete(k); }
  obj.put("Resources", w.res); obj.put("Contents", doc.addStream(O.join(w.out), {})); obj.delete("Thumb");
  return moved;
}
const numbersOf = (a) => { if (!a.isArray()) return null; const v = []; for (let i = 0; i < a.length; i++) { const x = a.get(i); if (!x.isNumber()) return null; v.push(x.asNumber()); } return v; };
// Comments go by their own places. A link goes with what it lies on, such as a logo that opens a website.
function moveNotes(doc, obj, R, acts, user) {
  const A = obj.get("Annots"), moved = [], gone = new Set(), n = R.things.length - R.own;
  if (!n || !A.isArray()) return moved;
  const size = (b) => (b[2] - b[0]) * (b[3] - b[1]), inside = (b, q) => (b[0] + b[2]) / 2 >= q[0] && (b[0] + b[2]) / 2 <= q[2] && (b[1] + b[3]) / 2 >= q[1] && (b[1] + b[3]) / 2 <= q[3];
  const under = (t) => {
    let on = []; for (let i = 0; i < R.own; i++) if (pickable(R.things[i]) && size(R.things[i].seen) < size(t.box) * 4 + 100 && inside(R.things[i].seen, t.box)) on.push(i);
    if (!on.length) { let best = -1; for (let i = 0; i < R.own; i++) if (pickable(R.things[i]) && inside(t.box, R.things[i].seen) && size(R.things[i].seen) < size(t.box) * 12 && (best < 0 || size(R.things[i].seen) < size(R.things[best].seen))) best = i; if (best >= 0) on = [best]; }
    const a = on.length ? acts.get(on[0]) : undefined;
    return a && on.every((i) => String(acts.get(i)) === String(a)) ? a : undefined;
  };
  for (let i = 0; i < n; i++) {
    const t = R.things[R.own + i], a = t.link ? under(t) : acts.get(R.own + i); if (!a) continue;
    if (a === "gone") { gone.add(i); continue; }
    const an = A.get(i), m = user(a);
    for (const k of ["Rect", "QuadPoints", "Vertices", "L", "CL", "InkList"]) {
      const old = an.get(k); if (!old.isArray()) continue;
      const list = (from) => { const v = numbersOf(from), to = doc.newArray(); if (!v) return null; for (let j = 0; j + 1 < v.length; j += 2) for (const c of O.pt(m, v[j], v[j + 1])) to.push(c); return to; };
      let to;
      if (k === "Rect") { const v = numbersOf(old); if (!v || v.length < 4) continue; to = doc.newArray(); for (const c of O.span(m, v)) to.push(c); }
      else if (k === "InkList") { to = doc.newArray(); let fine = true; old.forEach((x) => { const y = list(x); if (y) to.push(y); else fine = false; }); if (!fine) continue; }
      else to = list(old);
      if (to) { moved.push([an, old, k]); an.put(k, to); }
    }
  }
  if (gone.size) { const to = doc.newArray(); for (let i = 0; i < n; i++) if (!gone.has(i)) to.push(A.get(i)); moved.push([obj, A, "Annots"]); obj.put("Annots", to); }
  return moved;
}
// The state of the objects on a page for the screen: rot turns it all like the page is shown.
function objectsNow({ src, index, rot = 0, edits = {}, forms }) {
  const s = sources.get(src), { ops, base } = edits["#"] ? split(edits) : { ops: [], base: hasEdits(edits) ? edits : null };
  if (forms && hasEdits(forms)) currentDoc(s, index, edits, forms);
  const R = thingsOf(s, index, base), V = rotMatrix(rot, R.view[2], R.view[3]);
  return { s, R, V, acts: O.sum(ops, R.things.length) };
}
const pickable = (t, act) => !t.hidden && !t.lost && act !== "gone" && t.seen[2] >= t.seen[0] && t.seen[3] >= t.seen[1];
function outline({ R, V, acts }, ids) {
  let box = null; const kinds = new Set();
  for (const i of ids) {
    const t = R.things[i], a = acts.get(i); if (!pickable(t, a)) continue;
    const q = O.span(a ? cat(a, V) : V, t.seen); kinds.add(t.kind);
    box = box ? [Math.min(box[0], q[0]), Math.min(box[1], q[1]), Math.max(box[2], q[2]), Math.max(box[3], q[3])] : q;
  }
  return box && { r: O.pack(ids), box, kind: kinds.size > 1 ? "mixed" : [...kinds][0], note: kinds.has("note"), n: ids.length, turn: V };
}
const whole = (N, i) => N.R.sets.get(N.R.of[i]).filter((k) => pickable(N.R.things[k], N.acts.get(k)));
export const objects = (args) => steady(args.src, () => {
  const N = objectsNow(args), list = [];
  for (const [g, ids] of N.R.sets) { if (list.length >= 3000) break; const o = outline(N, ids.filter((i) => pickable(N.R.things[i], N.acts.get(i)))); if (o && !(/path|shade/.test(o.kind) && (o.box[2] - o.box[0]) * (o.box[3] - o.box[1]) > N.R.view[2] * N.R.view[3] * 0.9)) list.push(o.box); }
  return { list, n: N.R.things.length };
});
// What is at a point. deep: only that one part, not everything it belongs to.
export const pick = (args) => steady(args.src, () => {
  const N = objectsNow(args), { R, V, acts } = N, p = O.pt(O.inv(V), args.x, args.y), all = R.view[2] * R.view[3];
  let best = null, far = args.tol;
  for (let i = R.things.length - 1; i >= 0; i--) {
    const t = R.things[i], a = acts.get(i); if (!pickable(t, a)) continue;
    const q = a ? O.pt(O.inv(a), ...p) : p, k = a ? Math.sqrt(Math.abs(a[0] * a[3] - a[1] * a[2])) || 1 : 1, tol = args.tol / k, b = t.seen;
    if (q[0] < b[0] - tol || q[0] > b[2] + tol || q[1] < b[1] - tol || q[1] > b[3] + tol) continue;
    const inside = q[0] >= b[0] && q[0] <= b[2] && q[1] >= b[1] && q[1] <= b[3];
    // The coloured sheet behind a page is not a thing to grab.
    if ((t.kind === "path" || t.kind === "shade") && (b[2] - b[0]) * (b[3] - b[1]) > all * 0.9) continue;
    const d = t.kind === "path" ? O.reach({ ...t, half: t.half * Math.sqrt(Math.abs(R.D[0] * R.D[3] - R.D[1] * R.D[2])) }, ...q) * k : inside ? 0 : Infinity;
    if (d < 0.01) { best = i; break; }
    if (d < far) { far = d; best = i; }
  }
  if (best === null) return null;
  return outline(N, args.deep ? [best] : whole(N, best));
});
export const pickIn = (args) => steady(args.src, () => {
  const N = objectsNow(args), r = args.box, ids = [];
  N.R.things.forEach((t, i) => { const a = N.acts.get(i); if (!pickable(t, a)) return; const q = O.span(a ? cat(a, N.V) : N.V, t.seen); if (q[0] >= r[0] && q[1] >= r[1] && q[2] <= r[2] && q[3] <= r[3]) ids.push(i); });
  return ids.length ? outline(N, ids) : null;
});
// The same thing on another page, such as a logo at the top of each. Without `like` it says what to look for; with it, it
// gives the parts that look the same in the same place, or null. Numbers in text may differ, as in "Page 3".
export const checkTwin = (args) => steady(args.src, () => {
  const { R, acts } = objectsNow(args), side = (b, t) => [Math.min(b[0], t[0]), Math.min(b[1], t[1]), Math.max(b[2], t[2]), Math.max(b[3], t[3])];
  const about = (ids) => {
    const L = ids.map((i) => R.things[i]), words = L.map((t) => t.words || "").join("").replace(/\s+/g, "").replace(/\d+/g, "#"), drawn = L.filter((t) => t.kind !== "text");
    return { box: L.reduce((b, t) => (b ? side(b, t.seen) : t.seen), null), words, drawn: drawn.map((t) => t.kind + (t.look ?? (t.bytes ? t.e - t.s : ""))).join("|") };
  };
  if (!args.like) {
    const ids = []; O.each(args.r, (i) => { if (i < R.own && pickable(R.things[i], acts.get(i))) ids.push(i); });
    if (!ids.length) return null;
    const m = acts.get(ids[0]);
    return ids.every((i) => String(acts.get(i)) === String(m)) ? { ...about(ids), m: m || null } : null;
  }
  const { box: b, words, drawn } = args.like, ids = [], wide = /#/.test(words) ? 15 : 1.5;
  for (let i = 0; i < R.own; i++) { const t = R.things[i], q = t.seen; if (pickable(t) && !acts.has(i) && q[0] >= b[0] - (t.words ? wide : 1.5) && q[2] <= b[2] + (t.words ? wide : 1.5) && q[1] >= b[1] - 1.5 && q[3] <= b[3] + 1.5 && (t.kind === "text" ? words : drawn)) ids.push(i); }
  if (!ids.length) return null;
  const a = about(ids), off = (k) => Math.abs(a.box[k] - b[k]);
  return a.words === words && a.drawn === drawn && off(1) < 1.5 && off(3) < 1.5 && Math.min(off(0), off(2), Math.abs(a.box[0] + a.box[2] - b[0] - b[2]) / 2) < 1.5 && (words || off(0) + off(2) < 3) ? O.pack(ids) : null;
});
// A picture of only the chosen things, on see-through ground, to carry under the pointer.
export const lift = (args) => steady(args.src, () => {
  const { s, R, V } = objectsNow(args), keep = new Set(), rest = []; O.each(args.r, (i) => keep.add(i));
  for (let i = 0; i < R.things.length; i++) if (!keep.has(i)) rest.push(i);
  const { ops, base } = args.edits["#"] ? split(args.edits) : { ops: [], base: hasEdits(args.edits) ? args.edits : null };
  const edits = { ...(base ? { "~": base } : {}), "#": rest.length ? [...ops, { r: O.pack(rest), m: 0 }] : ops };
  const page = currentDoc(s, args.index, edits["#"].length ? edits : base, args.forms).loadPage(args.index), b = page.getBounds();
  const pix = new mupdf.Pixmap(ColorSpace.DeviceRGB, args.clip.map(Math.round), true); pix.clear();
  const dev = new mupdf.DrawDevice(cat(cat(Matrix.translate(-b[0], -b[1]), V), Matrix.scale(args.scale, args.scale)), pix);
  page.runPageContents(dev, Matrix.identity); page.runPageAnnots(dev, Matrix.identity); dev.close(); dev.destroy(); page.destroy();
  const width = pix.getWidth(), height = pix.getHeight(), data = new Uint8ClampedArray(pix.getPixels()).slice(); pix.destroy();
  for (let i = 0; i < data.length; i += 4) { const a = data[i + 3]; if (a && a < 255) for (let c = 0; c < 3; c++) data[i + c] = (data[i + c] * 255) / a; }
  return { data, width, height };
});
export const boxOf = (args) => steady(args.src, () => { const N = objectsNow(args), ids = []; O.each(args.r, (i) => { if (i < N.R.things.length && pickable(N.R.things[i], N.acts.get(i))) ids.push(i); }); return ids.length ? outline(N, ids) : null; });

/* ---------- placed items: signatures, dates, added text ---------- */

// Fields and comments are always painted above the page. Where something was placed on top of one,
// that field becomes part of the page, so a signature or mark never ends up hidden behind it.
function settleUnder(doc, index, items) {
  const gone = new Set();
  const obj = doc.findPage(index), annots = obj.get("Annots");
  if (!annots.isArray() || !annots.length) return;
  const page = doc.loadPage(index), b = page.getBounds(), T = page.getTransform();
  const boxes = items.map((it) => {
    const a = ((it.angle || 0) * Math.PI) / 180, c = Math.abs(Math.cos(a)), s = Math.abs(Math.sin(a));
    const w = (it.w * c + it.h * s) / 2, h = (it.w * s + it.h * c) / 2, x = it.x + it.w / 2 + b[0], y = it.y + it.h / 2 + b[1];
    return [x - w, y - h, x + w, y + h];
  });
  page.destroy();
  let body = "";
  for (let i = annots.length - 1; i >= 0; i--) {
    const an = annots.get(i), kind = an.get("Subtype"), flags = an.get("F");
    if (!kind.isName() || /^(Link|Popup)$/.test(kind.asName()) || (flags.isNumber() && flags.asNumber() & 2)) continue;
    let ap = an.get("AP", "N");
    if (ap.isDictionary() && !ap.isStream()) { const st = an.get("AS"); ap = st.isName() ? ap.get(st.asName()) : ap; }
    if (!ap.isStream()) continue;
    const R = an.get("Rect"), B = ap.get("BBox"), M = ap.get("Matrix");
    if (!R.isArray() || !B.isArray()) continue;
    const nums = (a, n) => Array.from({ length: n }, (_x, k) => a.get(k).asNumber());
    const span = (r, m) => { const q = [[r[0], r[1]], [r[2], r[1]], [r[2], r[3]], [r[0], r[3]]].map(([x, y]) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]), xs = q.map((c) => c[0]), ys = q.map((c) => c[1]); return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]; };
    const rect = span(nums(R, 4), [1, 0, 0, 1, 0, 0]), at = span(rect, T);
    if (!boxes.some((q) => q[0] < at[2] && q[2] > at[0] && q[1] < at[3] && q[3] > at[1])) continue;
    const from = span(nums(B, 4), M.isArray() ? nums(M, 6) : [1, 0, 0, 1, 0, 0]);
    const kx = (rect[2] - rect[0]) / (from[2] - from[0] || 1), ky = (rect[3] - rect[1]) / (from[3] - from[1] || 1);
    if (!ap.get("Subtype").isName()) ap.put("Subtype", doc.newName("Form"));
    body = `q ${cm([kx, 0, 0, ky, rect[0] - from[0] * kx, rect[1] - from[1] * ky])} cm /${addResource(doc, obj, "XObject", ap)} Do Q\n` + body;
    annots.delete(i);
    const id = an.isIndirect() ? an.asIndirect() : -1; gone.add(id);
    const up = an.get("Parent"), list = up.isDictionary() ? up.get("Kids") : doc.getTrailer().get("Root", "AcroForm", "Fields");
    if (list.isArray()) for (let k = list.length - 1; k >= 0; k--) { const o = list.get(k); if (id > 0 && o.isIndirect() && o.asIndirect() === id) list.delete(k); }
  }
  // The pop-up note of a comment that is gone would still carry its words.
  for (let i = annots.length - 1; i >= 0; i--) { const up = annots.get(i).get("Parent"); if (up.isIndirect() && gone.has(up.asIndirect())) annots.delete(i); }
  if (body) appendContent(doc, obj, body);
}

// Takes the words, pictures and links under an erased area out of the page itself, then checks that no words are left there.
function eraseUnder(doc, index, it) {
  const obj = doc.findPage(index);
  let page = doc.loadPage(index);
  const b = page.getBounds(), T = page.getTransform(), side = norm(it.angle || 0) % 180 !== 0;
  const w = side ? it.h : it.w, h = side ? it.w : it.h, x = it.x + it.w / 2 - w / 2 + b[0], y = it.y + it.h / 2 - h / 2 + b[1];
  const annots = obj.get("Annots");
  if (annots.isArray()) for (let i = annots.length - 1; i >= 0; i--) {
    const R = annots.get(i).get("Rect");
    if (!R.isArray()) continue;
    const c = [pt(T, R.get(0).asNumber(), R.get(1).asNumber()), pt(T, R.get(2).asNumber(), R.get(3).asNumber())];
    if (Math.min(c[0][0], c[1][0]) < x + w && Math.max(c[0][0], c[1][0]) > x && Math.min(c[0][1], c[1][1]) < y + h && Math.max(c[0][1], c[1][1]) > y) {
      // A form field is also listed for the whole file, answer included.
      const an = annots.get(i), up = an.get("Parent"), id = an.isIndirect() ? an.asIndirect() : -1;
      annots.delete(i);
      if (!an.get("Subtype").isName() || an.get("Subtype").asName() !== "Widget") continue;
      const drop = (list) => { if (list.isArray()) for (let k = list.length - 1; k >= 0; k--) if (list.get(k).isIndirect() && list.get(k).asIndirect() === id) list.delete(k); };
      const fields = doc.getTrailer().get("Root", "AcroForm", "Fields");
      drop(fields);
      if (up.isDictionary()) { drop(up.get("Kids")); if (up.get("Kids").isArray() && !up.get("Kids").length && up.isIndirect()) { up.delete("V"); up.delete("DV"); } }
    }
  }
  page.destroy(); preparePage(doc, obj); page = doc.loadPage(index);
  // Letters go when their middle is inside the box, so a letter that only touches the edge stays, as it does on screen.
  const dots = [];
  page.toStructuredText("preserve-whitespace").walk({ onChar(_c, _o, _f, _s, q) { const mx = (q[0] + q[6]) / 2, my = (q[1] + q[7]) / 2, d = 0.05; if (mx > x && mx < x + w && my > y && my < y + h) dots.push([mx - d, my - d, mx + d, my - d, mx - d, my + d, mx + d, my + d]); } });
  const ix = Math.min(3, w / 4), iy = Math.min(3, h / 4), quad = (x0, y0, x1, y1) => [x0, y0, x1, y0, x0, y1, x1, y1];
  const wipe = (quads, ...how) => { const a = page.createAnnotation("Redact"); a.setQuadPoints(quads); page.applyRedactions(false, ...how); page.destroy(); page = doc.loadPage(index); };
  wipe([...dots, quad(x + ix, y + iy, x + w - ix, y + h - iy)], 0, 0, 0); // words
  wipe([quad(x, y, x + w, y + h)], 2, 1, 1); // pictures and drawings
  page.destroy();
  obj.delete("Thumb");
  page = doc.loadPage(index);
  let left = 0;
  page.toStructuredText("preserve-whitespace").walk({ onChar(c, _o, _f, _s, q) { const mx = (q[0] + q[6]) / 2, my = (q[1] + q[7]) / 2; if (c.trim() && mx > x && mx < x + w && my > y && my < y + h) left++; } });
  page.destroy();
  uncalm();
  if (left) throw new Error(`Page ${index + 1} has text under an erased area that can't be taken out of this PDF. Delete that white box to save the rest.`);
}

function stampItems(doc, index, items) {
  const obj = doc.findPage(index);
  contain(doc, obj);
  const page = doc.loadPage(index);
  const b = page.getBounds();
  const inv = Matrix.invert(page.getTransform());
  const images = stampItems.images;
  let body = "";
  for (const it of items) {
    // Item box -> page as displayed, turned about its centre.
    const cx = it.x + it.w / 2 + b[0], cy = it.y + it.h / 2 + b[1];
    const place = cat(cat(Matrix.translate(-it.w / 2, -it.h / 2), Matrix.rotate(it.angle || 0)), Matrix.translate(cx, cy));
    if (it.type === "image") {
      let ref = images.get(it.image);
      if (!ref) images.set(it.image, (ref = doc.addImage(new mupdf.Image(it.image))));
      const name = addResource(doc, obj, "XObject", ref);
      body += `q ${cm(cat(cat([it.w, 0, 0, -it.h, 0, it.h], place), inv))} cm /${name} Do Q\n`;
    } else if (it.type === "shape") {
      for (const o of shapeOps(it)) {
        if (o.text) {
          const pick = chooseFont(o.text, null, null, { kind: "sans", bold: o.bold });
          const wide = pick.glyphs.reduce((t, g) => t + g.adv, 0) * o.size, x = o.x - wide / 2;
          if (o.back) body += `q 1 1 1 rg ${cm(cat(place, inv))} cm ${num(x - 2)} ${num(o.y - o.size * 0.62)} ${num(wide + 4)} ${num(o.size * 1.24)} re f Q\n`;
          const name = addResource(doc, obj, "Font", fontRef(doc, pick.font, pick.glyphs));
          body += showRun(name, pick.glyphs, cat(cat([o.size, 0, 0, -o.size, x, o.y + o.size * 0.36], place), inv), o.color).ops;
          continue;
        }
        const c = (o.fill || o.stroke).map((v) => num(v / 255)).join(" ");
        const path = o.d.map(([k, ...v]) => (k === "Z" ? "h" : v.map(num).join(" ") + " " + k.toLowerCase())).join(" ");
        let gs = "";
        if (o.alpha) gs = `/${addResource(doc, obj, "ExtGState", doc.addObject({ Type: doc.newName("ExtGState"), ca: o.alpha, BM: doc.newName(o.mult ? "Multiply" : "Normal") }))} gs `;
        body += `q ${gs}${cm(cat(place, inv))} cm 1 J 1 j ${o.fill ? `${c} rg ${path} f` : `${c} RG ${num(o.lw)} w ${path} S`} Q\n`;
      }
    } else {
      it.text.split("\n").forEach((line, i) => {
        if (!line.trim()) return;
        const pick = chooseFont(line, null, null, { kind: "sans", bold: it.bold, italic: it.italic });
        const wide = pick.glyphs.reduce((t, g) => t + g.adv, 0) * it.size;
        const x = it.align === "center" ? (it.w - wide) / 2 : it.align === "right" ? it.w - wide : 0, y = it.size * (0.93 + i * 1.2);
        const name = addResource(doc, obj, "Font", fontRef(doc, pick.font, pick.glyphs));
        const m = cat(cat([it.size, 0, 0, -it.size, x, y], place), inv);
        body += showRun(name, pick.glyphs, m, it.color).ops;
        if (it.underline) body += `q ${it.color.map((c) => num(c / 255)).join(" ")} rg ${cm(cat(place, inv))} cm ${num(x)} ${num(y + it.size * 0.1)} ${num(wide)} ${num(it.size * (it.bold ? 0.09 : 0.06))} re f Q\n`;
      });
    }
  }
  page.destroy();
  appendContent(doc, obj, body);
}

/* ---------- saving ---------- */

export const LEVELS = {
  light: null,
  medium: { dpi: 200, q: 80 },
  strong: { dpi: 144, q: 62 },
  max: { dpi: 96, q: 42 },
};

// Some files hide damage that only shows while saving, and the repair would quietly undo every change.
// Then each source is written out clean first and the save starts again.
class Damaged extends Error {}
function mend(src) {
  const whole = (bytes) => { const d = new mupdf.PDFDocument(bytes); for (let i = 0; i < src.count; i++) if (!d.findPage(i).isDictionary()) throw new Error("a page is missing"); return [bytes, d]; };
  const out = (d) => d.saveToBuffer("garbage=compact,encrypt=none").asUint8Array().slice();
  let done;
  try { const doc = openCopy(src); doc.saveToBuffer(""); done = whole(out(doc)); } catch {
    // Too broken to write out: carry the pages over one by one into a new file. One that can't be read is remembered, so it is never shown or saved as if it were empty.
    const from = openCopy({ ...src, flat: true }), to = new mupdf.PDFDocument(), map = to.newGraftMap();
    for (let i = 0; i < src.count; i++) try { map.graftPage(i, from, i); } catch { to.insertPage(i, to.addPage([0, 0, 612, 792], 0, {}, "")); (src.lost ||= new Set()).add(i); }
    done = whole(out(to)); src.flat = false;
  }
  [src.bytes, src.doc] = done;
  src.password = undefined;
  Object.assign(src, { work: null, orig: new Map(), applied: new Map(), lists: new Map(), filled: {} });
}
export function build(args, progress = () => {}) {
  const sp = globalThis.$sp, rest = sp?.value; // see openstack.mjs: a failed try costs the engine some of its stack
  const again = () => { if (sp) sp.value = rest; progress("Repairing the file"); for (const id of new Set(args.pages.map((p) => p.src))) { const src = sources.get(id); try { mend(src); } catch { Object.assign(src, { work: null, orig: new Map(), applied: new Map(), lists: new Map(), filled: {} }); } } };
  const stop = (e) => (ours(e) && !(e instanceof Damaged)) || (typeof WebAssembly !== "undefined" && e instanceof WebAssembly.RuntimeError) || /alloc|memory/i.test(e.message);
  try { return assemble(args, progress); } catch (e) { if (stop(e)) throw e; }
  // First a clean copy of the file as it is, then one with its page list written afresh, then only the pages themselves.
  again();
  careful = true;
  try { return assemble(args, progress); } catch (e) { if (stop(e)) throw e; } finally { careful = false; }
  for (const id of new Set(args.pages.map((p) => p.src))) { const src = sources.get(id); src.flat = true; }
  again();
  try { return assemble(args, progress); } catch (e) { if (stop(e)) throw e; }
  if (sp) sp.value = rest;
  return assemble({ ...args, fresh: true }, progress);
}
// Files made for screen readers hold a second, unseen copy of the words, and some apps leave notes of their own.
// On pages where something was erased or rewritten, those copies would still tell what was there.
function forgetWords(doc, list) {
  const root = doc.getTrailer().get("Root"), at = new Set(list.map((i) => doc.findPage(i)).map((o) => { o.delete("Thumb"); o.delete("PieceInfo"); return o.isIndirect() ? o.asIndirect() : -1; }));
  root.delete("PieceInfo");
  if (!root.get("StructTreeRoot").isDictionary()) return;
  const clean = (o, depth) => {
    if (!o.isDictionary() || depth > 20) return;
    const pg = o.get("Pg");
    if (pg.isIndirect() && !at.has(pg.asIndirect())) return;
    for (const k of ["Alt", "ActualText", "E", "T"]) if (!o.get(k).isNull()) o.delete(k);
    const K = o.get("K");
    if (K.isArray()) K.forEach((k) => { if (!k.isIndirect()) clean(k, depth + 1); }); else if (!K.isIndirect()) clean(K, depth + 1);
  };
  for (let i = 1, n = doc.countObjects(); i < n; i++) try {
    const r = doc.newIndirect(i); // not .resolve(): after that, pictures can go missing when the file is written
    if (r.isDictionary() && !r.isStream() && r.get("S").isName() && !r.get("P").isNull() && r.get("Subtype").isNull()) clean(r, 0);
  } catch { /* a free or broken place in the file */ }
}
// Bookmarks that point round in a circle stop pages from being moved or removed.
function dropLoopedBookmarks(doc) {
  const root = doc.getTrailer().get("Root"), seen = new Set(), todo = [root.get("Outlines")];
  let bad = false;
  while (todo.length && !bad) for (let o = todo.pop(); o.isDictionary(); o = o.get("Next")) {
    const id = o.isIndirect() ? o.asIndirect() : 0;
    if (id && seen.has(id)) { bad = true; break; }
    seen.add(id);
    if (!id && seen.size > 1e5) { bad = true; break; }
    todo.push(o.get("First"));
  }
  if (bad) root.delete("Outlines");
}
// Layers switched off in an added file stay off in the combined one.
function mergeLayers(out, doc, map) {
  const from = doc.getTrailer().get("Root", "OCProperties");
  if (!from.isDictionary() || !from.get("OCGs").isArray()) return;
  const root = out.getTrailer().get("Root"), add = map.graftObject(from), D = add.get("D");
  const list = (o, k) => { const v = o.get(k), a = []; if (v.isArray()) v.forEach((x) => a.push(x)); return a; };
  const key = (x) => x.asIndirect(), all = list(add, "OCGs"), base = D.isDictionary() ? D.get("BaseState") : D;
  const on = new Set(D.isDictionary() ? list(D, "ON").map(key) : []), off = new Set(D.isDictionary() ? list(D, "OFF").map(key) : []);
  const dark = base.isName() && base.asName() === "OFF";
  const hidden = all.filter((x) => (dark ? !on.has(key(x)) : off.has(key(x))));
  if (!root.get("OCProperties").isDictionary()) root.put("OCProperties", { OCGs: [], D: { ON: [], OFF: [], Order: [] } });
  const mine = root.get("OCProperties");
  if (!mine.get("D").isDictionary()) mine.put("D", out.newDictionary());
  const d = mine.get("D");
  const put = (o, k, xs) => { if (!xs.length) return; if (!o.get(k).isArray()) o.put(k, out.newArray()); const a = o.get(k); xs.forEach((x) => a.push(x)); };
  put(mine, "OCGs", all); put(d, "OFF", hidden); put(d, "ON", all.filter((x) => !hidden.includes(x))); put(d, "Order", all);
}
function assemble({ pages, forms = {}, compress, targetBytes, fresh }, progress) {
  if (!pages.length) throw new Error("There are no pages to save.");
  const gone = pages.findIndex((p) => sources.get(p.src).lost?.has(p.index));
  if (gone >= 0) throw new Error(`Page ${gone + 1} is too damaged to save. Remove it under Pages, then save again.`);
  stampItems.images = new Map();
  const baseSrc = fresh ? { id: -1 } : sources.get(pages[0].src);
  const out = fresh ? new mupdf.PDFDocument() : openCopy(baseSrc);
  if (hasEdits(forms[baseSrc.id])) fillForm(out, baseSrc, forms[baseSrc.id]);
  const editsFor = (id) => pages.filter((p) => p.src === id && hasEdits(p.edits));
  for (const p of editsFor(baseSrc.id)) applyAll(out, p.index, p.edits, baseSrc);
  const mine = pages.filter((p) => p.src === baseSrc.id).map((p) => p.index);
  if (!fresh) if (mine.length !== out.countPages() || mine.some((v, i) => v !== i)) { dropLoopedBookmarks(out); out.rearrangePages(mine); }

  const others = new Map();
  pages.forEach((p, i) => {
    if (p.src === baseSrc.id) return;
    let o = others.get(p.src);
    if (!o) {
      const src = sources.get(p.src);
      const doc = openCopy(src);
      if (hasEdits(forms[p.src])) fillForm(doc, src, forms[p.src]);
      for (const q of editsFor(p.src)) applyAll(doc, q.index, q.edits, src);
      try { doc.bake(true, true); } catch (e) { if (!fresh) throw e; } // keep filled fields and comments visible once merged
      others.set(p.src, (o = { doc, map: out.newGraftMap() }));
    }
    o.map.graftPage(i, o.doc, p.index);
  });

  for (const o of others.values()) mergeLayers(out, o.doc, o.map);

  const wiped = [];
  pages.forEach((p, i) => {
    if (hasEdits(p.edits) || p.items?.some((it) => it.kind === "white")) wiped.push(i);
    progress(`Writing page ${i + 1} of ${pages.length}`);
    const obj = out.findPage(i);
    if (norm(p.rot || 0)) {
      const r = obj.getInheritable("Rotate");
      obj.put("Rotate", norm((r.isNumber() ? r.asNumber() : 0) + p.rot));
    }
    if (p.items && p.items.length) { 
      settleUnder(out, i, p.items);
      let from = 0;
      p.items.forEach((it, k) => {
        if (it.kind !== "white") return;
        if (k > from) stampItems(out, i, p.items.slice(from, k));
        eraseUnder(out, i, it); from = k;
      });
      stampItems(out, i, p.items.slice(from));
    }
  });

  if (wiped.length) forgetWords(out, wiped);
  const save = (doc, small) => doc.saveToBuffer(small
    ? "garbage=deduplicate,compress,compress-fonts,compress-images,objstms,encrypt=none"
    : "garbage=compact,compress,encrypt=none").asUint8Array().slice();
  const whole = [out, ...[...others.values()].map((o) => o.doc)].map((d) => [d, d.wasRepaired()]);
  let bytes = save(out, !!compress);
  if (whole.some(([d, was]) => !was && d.wasRepaired())) throw new Damaged("The file is damaged and could not be saved.");
  let level = compress ? "light" : null, images = 0;
  if (compress) {
    const steps = compress === "target" ? ["medium", "strong", "max"] : LEVELS[compress] ? [compress] : [];
    const plain = bytes;
    for (const lv of steps) {
      if (compress === "target" && bytes.length <= targetBytes) break;
      progress("Shrinking pictures");
      const doc = new mupdf.PDFDocument(plain);
      images = shrinkImages(doc, LEVELS[lv], progress);
      const b = save(doc, true);
      if (b.length < bytes.length) bytes = b;
      level = lv;
    }
  }
  // Read the result back, so "Saved" is only ever said about a file that opens.
  progress("Checking the file");
  const check = new mupdf.PDFDocument(bytes);
  if (check.countPages() !== pages.length) throw new Error("The finished file did not pass its check, so it was not saved.");
  check.loadPage(0).getBounds();
  return { bytes, level, images };
}

/* ---------- compressing pictures ---------- */

function shrinkImages(doc, { dpi, q }, progress) {
  const sp = globalThis.$sp, rest = sp?.value; // each picture that fails would cost the engine some of its stack
  // Largest size each picture is shown at, in inches.
  const shown = new Map();
  const n = doc.countPages();
  for (let i = 0; i < n; i++) {
    const page = doc.loadPage(i);
    const see = (img, m) => {
      const k = img.getWidth() + "x" + img.getHeight();
      const s = [Math.hypot(m[0], m[1]) / 72, Math.hypot(m[2], m[3]) / 72];
      const o = shown.get(k);
      shown.set(k, o ? [Math.max(o[0], s[0]), Math.max(o[1], s[1])] : s);
    };
    const dev = new mupdf.Device({ fillImage: (img, m) => see(img, m) });
    page.run(dev, Matrix.identity);
    dev.close(); dev.destroy(); page.destroy();
  }
  let changed = 0;
  const count = doc.countObjects();
  for (let i = 1; i < count; i++) {
    const o = doc.newIndirect(i);
    try {
      if (!o.isStream() || !o.get("Subtype").isName() || o.get("Subtype").asName() !== "Image") continue;
      if (o.get("ImageMask").valueOf() === true || o.get("Mask").isArray() || o.get("Decode").isArray()) continue;
      const bpc = o.get("BitsPerComponent");
      if (bpc.isNumber() && bpc.asNumber() < 8) continue; // black-and-white scans are already compact
      const w = o.get("Width").asNumber(), h = o.get("Height").asNumber();
      const size = shown.get(w + "x" + h);
      if (!size || w * h < 10000) continue;
      const rawLen = o.readRawStream().getLength();
      if (rawLen < 8000) continue;
      const k = Math.min(1, Math.max((size[0] * dpi) / w, (size[1] * dpi) / h));
      progress(`Shrinking picture ${changed + 1}`);
      let pix = doc.loadImage(o).toPixmap();
      const cs = pix.getColorSpace();
      const gray = cs && cs.isGray();
      if (!gray && !(cs && cs.isRGB() && !cs.isIndexed())) pix = pix.convertToColorSpace(ColorSpace.DeviceRGB, false);
      if (pix.getAlpha()) continue;
      const small = k < 0.9 ? downscale(pix, Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k)), gray ? 1 : 3) : pix;
      const jpg = small.asJPEG(q, false);
      const nw = small.getWidth(), nh = small.getHeight();
      if (jpg.length < rawLen * 0.92) {
        o.writeRawStream(jpg);
        o.put("Filter", doc.newName("DCTDecode"));
        o.delete("DecodeParms");
        o.put("Width", nw); o.put("Height", nh);
        o.put("BitsPerComponent", 8);
        o.put("ColorSpace", doc.newName(gray ? "DeviceGray" : "DeviceRGB"));
        changed++;
      }
      if (small !== pix) small.destroy();
      pix.destroy();
    } catch (e) { if (sp) sp.value = rest; /* leave any picture we can't read exactly as it was */ }
  }
  return changed;
}

function downscale(pix, W, H, n) {
  const w = pix.getWidth(), h = pix.getHeight(), st = pix.getStride(), src = pix.getPixels().slice();
  const out = new mupdf.Pixmap(n === 1 ? ColorSpace.DeviceGray : ColorSpace.DeviceRGB, [0, 0, W, H], false);
  const ost = out.getStride(), dst = new Uint8Array(ost * H);
  for (let y = 0; y < H; y++) {
    const y0 = Math.floor((y * h) / H), y1 = Math.max(y0 + 1, Math.floor(((y + 1) * h) / H));
    for (let x = 0; x < W; x++) {
      const x0 = Math.floor((x * w) / W), x1 = Math.max(x0 + 1, Math.floor(((x + 1) * w) / W));
      const c = (x1 - x0) * (y1 - y0);
      for (let k = 0; k < n; k++) {
        let t = 0;
        for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) t += src[yy * st + xx * n + k];
        dst[y * ost + x * n + k] = t / c;
      }
    }
  }
  out.getPixels().set(dst);
  return out;
}
