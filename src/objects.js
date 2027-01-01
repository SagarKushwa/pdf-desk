// The things a page is made of: pictures, drawings, shadings and pieces of text. A page is a list of drawing
// instructions; this reads that list, remembers which instructions make which thing, and can write the list again
// with some things moved, resized or left out. Everything else is copied letter for letter.
import * as mupdf from "mupdf";
import { cat, inv, pt, span, pack, each } from "./sums.js";
const { Matrix } = mupdf;
const ONE = [1, 0, 0, 1, 0, 0], BIG = [-1e7, -1e7, 1e7, 1e7];
const flatM = (m) => { const d = Math.abs(m[0] * m[3] - m[1] * m[2]), s = Math.max(Math.abs(m[0]), Math.abs(m[1]), Math.abs(m[2]), Math.abs(m[3])); return !(d > 1e-10 * s * s) || !(s > 1e-9) || !Number.isFinite(d + m[4] + m[5]); };
const num = (v) => { const t = v === 0 ? "0" : Math.abs(v) >= 1 ? v.toFixed(5) : v.toFixed(Math.min(12, 7 - Math.floor(Math.log10(Math.abs(v))))); return t.includes(".") ? t.replace(/\.?0+$/, "") : t; };
const mat = (m) => m.map(num).join(" ");
const cut = (a, b) => [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];
const same = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 1e-6 * Math.max(1, Math.abs(v)));
const latin = (b) => { let t = ""; for (let i = 0; i < b.length; i += 8192) t += String.fromCharCode(...b.subarray(i, i + 8192)); return t; };
const LIMIT = 400000;

/* ---------- reading the instructions ---------- */
const SPACE = new Uint8Array(256), STOP = new Uint8Array(256);
for (const c of [0, 9, 10, 12, 13, 32]) SPACE[c] = STOP[c] = 1;
for (const c of "()<>[]{}/%") STOP[c.charCodeAt(0)] = 1;
const names = new Map();
// Calls on(op, args, start, end). Numbers come as numbers, names as "/name", all else as { s, e }, a stretch of the bytes.
function read(b, on) {
  const n = b.length; let i = 0, args = [], from = -1;
  const string = () => { let k = 1; i++; while (i < n && k) { const c = b[i++]; if (c === 92) i++; else if (c === 40) k++; else if (c === 41) k--; } };
  const comment = () => { while (i < n && b[i] !== 10 && b[i] !== 13) i++; };
  while (i < n) {
    const c = b[i];
    if (SPACE[c]) { i++; continue; }
    if (c === 37) { comment(); continue; }
    if (from < 0) from = i;
    const s = i;
    if (c === 40) { string(); args.push({ s, e: i }); }
    else if (c === 47) { i++; while (i < n && !STOP[b[i]]) i++; args.push("/" + latin(b.subarray(s + 1, i)).replace(/#([0-9a-fA-F]{2})/g, (_m, h) => String.fromCharCode(parseInt(h, 16)))); }
    else if (c === 91 || (c === 60 && b[i + 1] === 60)) {
      let d = 0;
      do {
        const k = b[i];
        if (k === 40) { string(); continue; }
        if (k === 37) { comment(); continue; }
        if (k === 91) d++; else if (k === 93) d--; else if (k === 60 && b[i + 1] === 60) { d++; i++; } else if (k === 62 && b[i + 1] === 62) { d--; i++; } else if (k === 60) { while (i < n && b[i] !== 62) i++; }
        i++;
      } while (i < n && d > 0);
      args.push({ s, e: i, list: c === 91 });
    } else if (c === 60) { while (i < n && b[i] !== 62) i++; i++; args.push({ s, e: i }); }
    else if (STOP[c]) { i++; }
    else {
      while (i < n && !STOP[b[i]]) i++;
      if ((c >= 48 && c <= 57) || c === 45 || c === 43 || c === 46) {
        let v = 0, neg = false, k = s, f = 0;
        for (; k < i; k++) { const q = b[k]; if (q === 45) { if (k > s && b[k - 1] !== 45) break; neg = true; } else if (q === 43) continue; else if (q === 46) { if (f) break; f = 1; } else if (q >= 48 && q <= 57) { if (f) { f /= 10; v += (q - 48) * f; } else v = v * 10 + q - 48; } else break; }
        args.push(neg ? -v : v); continue;
      }
      let key = b[s]; for (let k = s + 1; k < i && k < s + 6; k++) key = key * 256 + b[k];
      let op = names.get(key); if (op === undefined) names.set(key, (op = latin(b.subarray(s, Math.min(i, s + 7)))));
      if (op === "true" || op === "false" || op === "null") { args.push(op); continue; }
      if (op === "BI") {
        // A picture written right into the page: its settings, ID, the data, EI.
        let k = i; while (k < n && !(b[k] === 73 && b[k + 1] === 68 && SPACE[b[k - 1]] && SPACE[b[k + 2]])) k++;
        let q = k + 3; while (q < n && !(b[q] === 69 && b[q + 1] === 73 && SPACE[b[q - 1]] && (q + 2 >= n || SPACE[b[q + 2]]) && calm(b, q + 2))) q++;
        i = Math.min(n, q + 2);
      }
      on(op, args, from, i);
      args = []; from = -1;
    }
  }
}
// After the end of such a picture come ordinary instructions, not more picture data.
function calm(b, i) { for (let k = i; k < Math.min(b.length, i + 12); k++) if (b[k] > 126 || (b[k] < 32 && !SPACE[b[k]])) return false; return true; }

function contents(obj) {
  const c = obj.get("Contents"), parts = [], take = (s) => { if (s.isStream()) try { parts.push(s.readStream().asUint8Array().slice()); } catch { /* a part that can't be read draws nothing */ } };
  if (c.isArray()) c.forEach(take); else take(c);
  const all = new Uint8Array(parts.reduce((n, b) => n + b.length + 1, 0));
  let at = 0; for (const b of parts) { all.set(b, at); at += b.length; all[at++] = 10; }
  return all;
}
const numbers = (a, n) => { if (!a.isArray() || a.length < n) return null; const v = []; for (let i = 0; i < n; i++) { const x = a.get(i); v.push(x.isNumber() ? x.asNumber() : 0); } return v; };

/* ---------- going through a page ---------- */
// The settings in force at one moment. Kept as the instructions that made them, so they can be made again elsewhere.
class State {
  constructor() { this.ctm = ONE; this.clips = null; this.box = BIG; this.square = true; this.set = []; this.tf = 0; this.tz = 1; this.tl = 0; this.tr = 0; this.ca = 1; this.CA = 1; this.bm = "Normal"; this.sm = false; this.lost = false; this.fill = ""; this.stroke = ""; this.lw = 1; }
  copy() { return Object.assign(new State(), this); }
  put(key, str, more) { const s = this.set.filter((e) => e.key !== key); s.push({ key, str, ...more }); this.set = s; }
}
const SETS = { J: 1, j: 1, M: 1, d: 1, ri: 1, i: 1, Tc: 1, Tw: 1, Ts: 1 };
// What holds when nothing was said. Needed where a later setting must not reach an earlier piece of text.
const PLAIN = { fill: "0 g", stroke: "0 G", w: "1 w", J: "0 J", j: "0 j", M: "10 M", d: "[] 0 d", Tc: "0 Tc", Tw: "0 Tw", Tz: "100 Tz", TL: "0 TL", Tr: "0 Tr", Ts: "0 Ts" };
const SHAPE = Object.fromEntries("m l c v y h re W W* f F f* S s B B* b b* n".split(" ").map((k) => [k, 1]));
const PAINT = { f: "f", F: "f", "f*": "f", S: "s", s: "s", B: "b", "B*": "b", b: "b", "b*": "b", n: "" };

/*
  way: "list"  notes every thing (needs far: how far each piece of text moves on, from measure())
       "test"  writes the page with each piece of text in a colour of its own; twice: each piece written double
       "write" writes the page with edits: what(n) gives undefined, "gone" or a matrix; parts: the drawings to open up
*/
function walk(doc, obj, { way, twice, far, what, parts, P = ONE }) {
  const out = [], things = [], forms = [], writes = way !== "list", fresh = {};
  const say = (s) => { if (writes) out.push(s); };
  let S = new State(), stack = [], n = 0, texts = 0, seq = 0, formNo = 0;
  // Text
  let inText = false, tm = ONE, tlm = ONE, run = 0, waiting = [], extra = false;
  // Resources of the page to be: what was there, plus what comes out of opened drawings.
  const pageRes = obj.getInheritable("Resources"), res2 = doc.newDictionary(), used = new Set();
  if (writes && pageRes.isDictionary()) pageRes.forEach((v, k) => {
    if (!v.isDictionary() || v.isStream()) return res2.put(k, v);
    const d = doc.newDictionary(); v.forEach((x, y) => d.put(y, x)); res2.put(k, d);
  });
  const add = (kind, ref, id) => {
    const key = kind + id;
    if (id && fresh[key]) return fresh[key];
    let D = res2.get(kind); if (!D.isDictionary()) { res2.put(kind, doc.newDictionary()); D = res2.get(kind); }
    let name; do name = "PdO" + ++seq; while (!D.get(name).isNull());
    D.put(name, ref); if (id) fresh[key] = name;
    return name;
  };
  const esc = (s) => "/" + s.replace(/[^!-~]|[#()<>[\]{}/%]/g, (c) => "#" + c.charCodeAt(0).toString(16).padStart(2, "0"));
  const rel = (to, from) => cat(to, inv(from));
  // A pattern stays where the page is, not where the thing is. For a moved thing it gets a moved copy.
  const patternAt = (pat, M) => {
    if (same(M, ONE) && !pat.inner) return pat.name;
    const old = numbers(pat.obj.get("Matrix"), 6) || ONE, m = cat(old, M), key = (pat.obj.isIndirect() ? pat.obj.asIndirect() : "x" + seq) + ":" + mat(m);
    if (fresh["Pattern" + key]) return fresh["Pattern" + key];
    const list = doc.newArray(); for (const v of m) list.push(v);
    let c;
    const P = pat.obj;
    if (P.isStream()) { c = doc.addStream(P.readRawStream().asUint8Array().slice(), {}); P.forEach((v, k) => { if (k !== "Length") c.put(k, v); }); c.writeRawStream(P.readRawStream().asUint8Array().slice()); }
    else { c = doc.addObject(doc.newDictionary()); P.forEach((v, k) => c.put(k, v)); }
    c.put("Matrix", list);
    return add("Pattern", c, key);
  };
  const settings = (St, T) => St.set.filter((e) => !e.at).map((e) => (e.pat ? e.str + " " + esc(patternAt(e.pat, T ? cat(e.pat.base, T) : e.pat.base)) + (e.key === "fill" ? " scn" : " SCN") : e.str)).join("\n");
  // Everything in force, from a clean start. T moves it all.
  const replay = (St, T, base) => {
    let cur = base || ONE, t = T ? mat(T) + " cm\n" : "";
    const go = (m) => { if (!same(m, cur)) { t += mat(rel(m, cur)) + " cm\n"; cur = m; } };
    const list = []; for (let c = St.clips; c; c = c.up) list.push(c);
    out.push(t); t = "";
    for (const c of list.reverse()) { go(c.ctm); out.push(t, c.path, "\n" + c.rule + " n\n"); t = ""; }
    for (const e of St.set) if (e.at) { go(e.at); t += e.str + "\n"; }
    go(St.ctm);
    out.push(t, settings(St, T), "\n");
  };
  // Puts one moved thing on the page. St: what was in force when it was drawn.
  const place = (St, T, box, inner) => {
    const to = span(T, box), room = S.box, plain = S.square && St.clips === S.clips && !St.set.some((e) => e.at);
    if (plain && !flatM(S.ctm) && [box, to].every((b) => b[0] >= room[0] - 0.01 && b[1] >= room[1] - 0.01 && b[2] <= room[2] + 0.01 && b[3] <= room[3] + 0.01)) {
      out.push(`\nq ${mat(rel(cat(St.ctm, T), S.ctm))} cm\n`, S.set === St.set ? "" : S.set.filter((e) => PLAIN[e.key] && !St.set.some((x) => x.key === e.key)).map((e) => PLAIN[e.key]).join(" ") + "\n", settings(St, T), "\n", ...inner, "\nQ\n");
      return;
    }
    // Something crops it here. Step out to the bare page, draw it there with its own crop, and step back in.
    const all = [...stack, S];
    out.push("\n" + "Q ".repeat(all.length) + "\nq ");
    replay(St, T); out.push(...inner, "\nQ\n");
    all.forEach((L, i) => { out.push("q\n"); if (i) back(all[i - 1], L); else replay(L); });
  };
  // From one level to the next inside it.
  const back = (up, L) => {
    let cur = up.ctm, t = "";
    const go = (m) => { if (!same(m, cur)) { t += mat(rel(m, cur)) + " cm\n"; cur = m; } };
    const list = []; for (let c = L.clips; c && c !== up.clips; c = c.up) list.push(c);
    for (const c of list.reverse()) { go(c.ctm); out.push(t, c.path, "\n" + c.rule + " n\n"); t = ""; }
    for (const e of L.set) if (e.at && !up.set.includes(e)) { go(e.at); t += e.str + "\n"; }
    go(L.ctm);
    const had = new Set(up.set);
    out.push(t, L.set.every((e) => had.has(e)) ? "" : settings(L), "\n");
  };
  const note = (kind, box, more) => { // one more thing; gives what should happen to it
    const id = n++;
    if (way === "list") {
      if (n > LIMIT) throw new Error("This page has too many parts to pick them one by one.");
      const seen = cut(box, S.box);
      things.push({ id, kind, box, seen, lost: S.lost || flatM(S.ctm), ...more });
    }
    return way === "write" && !S.lost ? what(id) : undefined;
  };

  function run1(b, res, base, inner, depth, path) {
    let copied = 0; // up to here the bytes are written
    const flush = (to) => { if (writes && to > copied) out.push(b.subarray(copied, to), "\n"); copied = to; };
    const swap = (s, e, str) => { flush(s); if (str) say(str + "\n"); copied = e; };
    const find = (kind, name) => { const d = res.isDictionary() ? res.get(kind) : null; return d && d.isDictionary() ? d.get(name.slice(1)) : null; };
    const local = new Map();
    const named = (kind, name) => { // the name a resource has on the page
      if (!inner) return name.slice(1);
      const k = kind + name; if (local.has(k)) return local.get(k);
      const o = find(kind, name), v = !writes || !o || o.isNull() ? name.slice(1) : add(kind, o, o.isIndirect() ? "#" + o.asIndirect() : "");
      local.set(k, v); return v;
    };
    const text = (s, e) => latin(b.subarray(s, e));
    let pStart = -1, pieces = null, raw = null, pBox = null, pRect = true, pSubs = 0, px = 0, py = 0, sx = 0, sy = 0, clip = null, clipAt = 0, lines = 0, bends = 0;
    const see = (x, y) => { raw = raw ? [Math.min(raw[0], x), Math.min(raw[1], y), Math.max(raw[2], x), Math.max(raw[3], y)] : [x, y, x, y]; const q = pt(S.ctm, x, y); if (!pBox) pBox = [q[0], q[1], q[0], q[1]]; else { if (q[0] < pBox[0]) pBox[0] = q[0]; if (q[1] < pBox[1]) pBox[1] = q[1]; if (q[0] > pBox[2]) pBox[2] = q[0]; if (q[1] > pBox[3]) pBox[3] = q[1]; } };
    const begin = (s) => { if (pStart >= 0) return; pStart = s; if (pieces) return; pBox = raw = null; pRect = true; pSubs = 0; clip = null; lines = bends = 0; };
    // Some files change settings between a shape and its painting. The shape is then written in one go, just before it is painted.
    const interrupt = (s) => { flush(pStart); (pieces ||= []).push(b.subarray(pStart, clip ? clipAt : s)); copied = s; pStart = -1; };
    const level = stack.length;
    const push = () => { stack.push(S); S = S.copy(); };
    const colour = (key, op, args, s, e) => {
      const last = args.at(-1), cs = S[key];
      if (typeof last === "string" && last[0] === "/") {
        const o = find("Pattern", last);
        if (o && o.isDictionary() || o && o.isStream()) {
          const pat = { obj: o, name: last.slice(1), base, inner }, head = [cs, args.length > 1 ? args.slice(0, -1).map((v) => (typeof v === "number" ? num(v) : "")).join(" ") : ""].filter(Boolean).join(" ");
          S.put(key, head, { pat });
          if (inner && writes) swap(s, e, `${args.slice(0, -1).map((v) => (typeof v === "number" ? num(v) : "")).join(" ")} ${esc(patternAt(pat, base))} ${op}`);
          return;
        }
      }
      S.put(key, cs + " " + text(s, e));
    };
    const line = (x, y) => { tlm = cat([1, 0, 0, 1, x, y], tlm); tm = tlm; run = 0; };
    const settle = () => { const w = waiting; waiting = []; for (const k of w) place(k.St, k.T, k.box, k.inner); return w.length; };
    const endText = () => { inText = false; settle(); if (S.tr > 3) S.lost = true; };
    // One piece of text. str: the instruction as a plain Tj or TJ; before: what else the instruction does.
    const show = (arg, s, e, before) => {
      const k = texts++, str = text(arg.s, arg.e) + (arg.list ? " TJ" : " Tj");
      if (way === "test") {
        const c = k + 1; n++;
swap(s, e, `${before} 0 Tr ${num((c >> 16 & 255) / 255)} ${num((c >> 8 & 255) / 255)} ${num((c & 255) / 255)} rg ${str} ${twice ? str : ""}`);
        return;
      }
      const f = far?.[k], at = tm;
      let box = f?.box || null, act;
      if (S.tr === 3 || S.tr === 7 || !f) { act = note("words", box || [0, 0, 0, 0], { hidden: true }); act = undefined; }
      else act = note("text", box, { size: f.size, at: f.at });
      let step = 0;
      if (f) { const m = cat(cat(tm, S.ctm), P), l = m[0] * m[0] + m[1] * m[1]; step = l ? (f.d[0] * m[0] + f.d[1] * m[1]) / l : 0; }
      else if (arg.list) { let z = 0; read(join([b.subarray(arg.s + 1, arg.e - 1), " x"]), (_op, q) => { for (const v of q) if (typeof v === "number") z += v; }); step = (-z / 1000) * S.tf * S.tz; } // only a jump, no letters
      if (act !== undefined) {
        const w = S.tf * S.tz;
        run += step;
        swap(s, e, `${before} ${w ? `[${num((-step * 1000) / w)}] TJ` : ""}`);
        if (act !== "gone") waiting.push({ St: S.copy(), T: act, box, inner: [`BT ${mat(at)} Tm ${str} ET`] });
      } else run += step;
      tm = cat([1, 0, 0, 1, step, 0], tm);
    };
    const paint = (op, s, e) => {
      const kind = PAINT[op]; let from = pStart, end = clip ? clipAt : s, src = b;
      if (pieces) {
        if (from >= 0) { flush(from); if (!clip || clipAt >= from) pieces.push(b.subarray(from, end)); copied = s; } else flush(s);
        src = join(pieces.flatMap((x) => [x, "\n"])); from = 0; end = src.length; pieces = null; pBox = raw && span(S.ctm, raw);
        const act = shape1(kind, src, from, end);
        copied = e;
        if (act === undefined) { if (writes) out.push(src, (clip ? ` ${clip} ` : " ") + op + "\n"); } else { if (act !== "gone") place(S, act, wide, [src, " " + op]); if (clip) out.push(src, ` ${clip} n\n`); }
        return crop(src, from, end);
      }
      const act = shape1(kind, b, from, end);
      if (act !== undefined) {
        flush(from);
        const shape = b.subarray(from, end);
        if (act !== "gone") place(S, act, wide, [shape, " " + op]);
        if (clip) out.push(shape, ` ${clip} n\n`);
        copied = e;
      }
      crop(b, from, end);
    };
    let wide = null;
    const shape1 = (kind, src, from, end) => {
      if (from < 0 || !kind) return;
      if (!pBox) { n++; return; } // nothing to see, but it keeps its number
      const lw = kind === "f" ? 0 : (S.lw * Math.sqrt(Math.abs(S.ctm[0] * S.ctm[3] - S.ctm[1] * S.ctm[2]))) / 2;
      wide = [pBox[0] - lw, pBox[1] - lw, pBox[2] + lw, pBox[3] + lw];
      return note("path", wide, { fill: kind !== "s", line: kind !== "f", half: lw, white: kind === "f" && /^\S*(\s*\/\S+ cs)?\s*(1 g|1 1 1 rg|0 0 0 0 k|1(\.0+)? scn?|1 1 1 scn?)$/.test((S.set.find((q) => q.key === "fill")?.str || "").replace(/\b([01])\.0+\b/g, "$1").trim()), bytes: src, s: from, e: end, ctm: S.ctm });
    };
    const crop = (src, from, end) => {
      if (clip && from >= 0) {
        S.clips = { up: S.clips, ctm: S.ctm, path: writes ? src.subarray(from, end) : null, rule: clip };
        S.box = pBox ? cut(S.box, pBox) : [0, 0, 0, 0];
        if (!(pRect && pSubs === 1 && !bends && (Math.abs(S.ctm[1]) + Math.abs(S.ctm[2]) < 1e-6 * (Math.abs(S.ctm[0]) + Math.abs(S.ctm[3])) || Math.abs(S.ctm[0]) + Math.abs(S.ctm[3]) < 1e-6 * (Math.abs(S.ctm[1]) + Math.abs(S.ctm[2]))))) S.square = false;
      }
      pStart = -1; clip = null;
    };

    read(b, (op, a, s, e) => {
      const nums = (k) => a.length >= k && a.slice(-k).every((v) => typeof v === "number") ? a.slice(-k) : null;
      let v;
      if (pStart >= 0 && !SHAPE[op]) interrupt(s);
      switch (op) {
        case "m": if ((v = nums(2))) { begin(s); [px, py] = [sx, sy] = v; see(px, py); pSubs++; pRect = false; } return;
        case "l": if ((v = nums(2))) { begin(s); [px, py] = v; see(px, py); lines++; } return;
        case "c": if ((v = nums(6))) { begin(s); see(v[0], v[1]); see(v[2], v[3]); see((px = v[4]), (py = v[5])); bends++; } return;
        case "v": case "y": if ((v = nums(4))) { begin(s); see(v[0], v[1]); see((px = v[2]), (py = v[3])); bends++; } return;
        case "h": px = sx; py = sy; return;
        case "re": if ((v = nums(4))) { begin(s); see(v[0], v[1]); see(v[0] + v[2], v[1]); see(v[0], v[1] + v[3]); see(v[0] + v[2], v[1] + v[3]); [px, py] = [sx, sy] = v; pSubs++; lines += 4; } return;
        case "W": case "W*": if (pStart >= 0 || pieces) { if (!clip) clipAt = s; clip = op; } return;
        case "f": case "F": case "f*": case "S": case "s": case "B": case "B*": case "b": case "b*": case "n": return paint(op, s, e);
        case "q": push(); return;
        case "Q":
          if (stack.length > level) S = stack.pop(); else swap(s, e, ""); // one too many: every reader ignores it
          return;
        case "cm": if ((v = nums(6))) S.ctm = cat(v, S.ctm); return;
        case "w": if ((v = nums(1))) { S.lw = v[0]; S.put(op, text(s, e)); } return;
        case "g": case "rg": case "k": S.fill = ""; S.put("fill", text(s, e)); return;
        case "G": case "RG": case "K": S.stroke = ""; S.put("stroke", text(s, e)); return;
        case "cs": case "CS": {
          const key = op === "cs" ? "fill" : "stroke", nm = a.at(-1); if (typeof nm !== "string") return;
          const own = find("ColorSpace", nm), str = own && !own.isNull() ? `${esc(named("ColorSpace", nm))} ${op}` : text(s, e);
          S[key] = str; S.put(key, str); if (inner && own && !own.isNull()) swap(s, e, str);
          return;
        }
        case "sc": case "scn": return colour("fill", op, a, s, e);
        case "SC": case "SCN": return colour("stroke", op, a, s, e);
        case "gs": {
          const nm = a.at(-1), g = typeof nm === "string" ? find("ExtGState", nm) : null;
          if (!g || !g.isDictionary()) return;
          const str = `${esc(named("ExtGState", nm))} gs`, val = (k) => { const x = g.get(k); return x.isNumber() ? x.asNumber() : null; };
          if (val("ca") !== null) S.ca = val("ca"); if (val("CA") !== null) S.CA = val("CA"); if (val("LW") !== null) S.lw = val("LW");
          let bm = g.get("BM"); if (bm.isArray()) bm = bm.get(0); if (bm.isName()) S.bm = bm.asName();
          const sm = g.get("SMask"); if (sm.isName()) S.sm = false; else if (sm.isDictionary()) S.sm = true;
          if (g.get("Font").isArray()) { const z = g.get("Font").get(1); if (z.isNumber()) S.tf = z.asNumber(); }
          // A see-through mask is laid out by the place it is switched on at.
          if (sm.isName()) S.set = S.set.filter((x) => !x.at || !x.pure);
          S.put("gs" + str, str, sm.isDictionary() ? { at: S.ctm, pure: g.length <= 2 } : null);
          if (inner) swap(s, e, str);
          return;
        }
        case "BT": inText = true; tm = tlm = ONE; run = 0; return;
        case "ET": if (!inText) return; flush(e); endText(); return;
        case "Tf": {
          const z = a.at(-1), nm = a.at(-2); if (typeof z !== "number" || typeof nm !== "string") return;
          S.tf = z; const str = `${esc(named("Font", nm))} ${num(z)} Tf`; S.put("Tf", str); if (inner) swap(s, e, str);
          return;
        }
        case "Tz": if ((v = nums(1))) { S.tz = v[0] / 100; S.put(op, text(s, e)); } return;
        case "TL": if ((v = nums(1))) { S.tl = v[0]; S.put(op, text(s, e)); } return;
        case "Tr": if ((v = nums(1))) { S.tr = v[0]; S.put(op, text(s, e)); } if (way === "test") swap(s, e, ""); return;
        case "Td": if ((v = nums(2))) line(...v); return;
        case "TD": if ((v = nums(2))) { S.tl = -v[1]; S.put("TL", num(-v[1]) + " TL"); line(...v); } return;
        case "Tm": if ((v = nums(6))) { tm = tlm = v; run = 0; } return;
        case "T*": line(0, -S.tl); return;
        case "Tj": case "TJ": if (a.length && typeof a.at(-1) === "object") show(a.at(-1), s, e, ""); return;
        case "'": if (a.length && typeof a.at(-1) === "object") { line(0, -S.tl); show(a.at(-1), s, e, "T*"); } return;
        case '"': if (a.length > 2 && typeof a.at(-1) === "object" && typeof a[0] === "number" && typeof a[1] === "number") { S.put("Tw", num(a[0]) + " Tw"); S.put("Tc", num(a[1]) + " Tc"); line(0, -S.tl); show(a.at(-1), s, e, `${num(a[0])} Tw ${num(a[1])} Tc T*`); } return;
        case "sh": {
          const nm = a.at(-1); if (typeof nm !== "string") return;
          const str = `${esc(named("Shading", nm))} sh`, act = note("shade", S.box, {});
          if (act === undefined) { if (inner) swap(s, e, str); } else { swap(s, e, ""); if (act !== "gone") place(S, act, S.box, [str]); }
          return;
        }
        case "BI": {
          const act = note("image", span(S.ctm, [0, 0, 1, 1]), { ctm: S.ctm, look: e - s });
          if (act !== undefined) { const pic = b.subarray(s, e); swap(s, e, ""); if (act !== "gone") place(S, act, span(S.ctm, [0, 0, 1, 1]), [pic]); }
          return;
        }
        case "BDC": case "DP": {
          const nm = a.at(-1);
          if (inner && typeof nm === "string" && a.length > 1 && typeof a[0] === "string") { const o = find("Properties", nm); if (o && !o.isNull()) swap(s, e, `${esc(a[0].slice(1))} ${esc(named("Properties", nm))} ${op}`); }
          return;
        }
        case "Do": {
          const nm = a.at(-1), x = typeof nm === "string" ? find("XObject", nm) : null;
          if (!x || !x.isStream()) return;
          const kind = x.get("Subtype"), form = kind.isName() && kind.asName() === "Form";
          if (form && open(x, path)) return enter(x, nm, s, e);
          const str = `${esc(named("XObject", nm))} Do`;
          let box = span(S.ctm, [0, 0, 1, 1]);
          if (form) { const M = numbers(x.get("Matrix"), 6) || ONE, B = numbers(x.get("BBox"), 4); box = B ? span(cat(M, S.ctm), B) : S.box; }
          else if (!kind.isName() || kind.asName() !== "Image") return;
          const act = note(form ? "form" : "image", box, { ctm: S.ctm, look: ["Width", "Height", "Length"].map((k) => x.get(k)).map((v) => (v.isNumber() ? v.asNumber() : 0)).join() });
          if (act === undefined) { used.add(named("XObject", nm)); if (inner) swap(s, e, str); return; }
          swap(s, e, "");
          if (act !== "gone") { used.add(named("XObject", nm)); place(S, act, box, [str]); }
          return;
        }
        default: if (SETS[op]) S.put(op, text(s, e));
      }
    });
    if (inText && waiting.length) { flush(b.length); say("ET\n"); endText(); } else { flush(b.length); if (inText && inner) say("ET\n"); }
    inText = false;
    while (stack.length > level) { S = stack.pop(); say("Q\n"); }

    // Whether a drawing made of parts can be opened up without looking different.
    function open(x, path) {
      if (depth > 12 || S.ca !== 1 && x.get("Group").isDictionary() || x.get("Group").isDictionary() && (S.bm !== "Normal" && S.bm !== "Compatible" || S.sm || S.CA !== 1) || !x.get("OC").isNull()) return false;
      if (x.isIndirect() && path.includes(x.asIndirect())) return false;
      if (x.get("Group").isDictionary()) {
        const E = x.get("Resources", "ExtGState"); let mixes = false;
        if (E.isDictionary()) E.forEach((g) => { if (g.isDictionary()) { let m = g.get("BM"); if (m.isArray()) m = m.get(0); if (m.isName() && !/^(Normal|Compatible)$/.test(m.asName())) mixes = true; } });
        if (mixes || (x.get("Group", "K").isBoolean() && x.get("Group", "K").asBoolean())) return false;
      }
      return true;
    }
    function enter(x, nm, s, e) {
      const f = formNo++, known = parts?.[f];
      if (known && !known.open) { n = known.to; texts = known.texts; formNo = known.forms; used.add(named("XObject", nm)); if (inner) swap(s, e, `${esc(named("XObject", nm))} Do`); return; }
      const M = numbers(x.get("Matrix"), 6) || ONE, B = numbers(x.get("BBox"), 4), me = { f, from: n, to: n, texts: 0, forms: 0 };
      forms[f] = me;
      let bytes; try { bytes = x.readStream().asUint8Array().slice(); } catch { bytes = new Uint8Array(0); }
      swap(s, e, "");
      push(); S.ctm = cat(M, S.ctm);
      say(`q ${mat(M)} cm\n`);
      if (B) {
        const p = `${num(Math.min(B[0], B[2]))} ${num(Math.min(B[1], B[3]))} ${num(Math.abs(B[2] - B[0]))} ${num(Math.abs(B[3] - B[1]))} re`;
        S.clips = { up: S.clips, ctm: S.ctm, path: p, rule: "W" }; const c = span(S.ctm, B); S.box = cut(S.box, c); if (Math.abs(S.ctm[1]) + Math.abs(S.ctm[2]) > 1e-6 * (Math.abs(S.ctm[0]) + Math.abs(S.ctm[3])) && Math.abs(S.ctm[0]) + Math.abs(S.ctm[3]) > 1e-6 * (Math.abs(S.ctm[1]) + Math.abs(S.ctm[2]))) S.square = false;
        say(p + " W n\n");
      }
      const was = [inText, tm, tlm, run, waiting]; [inText, waiting] = [false, []];
      const own = x.get("Resources");
      run1(bytes, own.isDictionary() ? own : res, S.ctm, true, depth + 1, x.isIndirect() ? [...path, x.asIndirect()] : path);
      [inText, tm, tlm, run, waiting] = was;
      S = stack.pop(); say("Q\n");
      me.to = n; me.texts = texts; me.forms = formNo; me.box = cut(B ? span(cat(M, S.ctm), B) : S.box, S.box);
    }
  }
  if (writes) out.push("q\n");
  const all = contents(obj);
  run1(all, pageRes, ONE, false, 0, []);
  if (writes) out.push("\nQ\n");
  return { things, forms, texts, out, res: res2, used };
}
function join(parts) {
  const enc = parts.map((p) => (typeof p === "string" ? Uint8Array.from(p, (c) => c.charCodeAt(0)) : p)), all = new Uint8Array(enc.reduce((n, p) => n + p.length, 0));
  let at = 0; for (const p of enc) { all.set(p, at); at += p.length; }
  return all;
}

/* ---------- where the text is ---------- */
// MuPDF draws the page twice for a listener: once as it is, with a colour per piece, and once with each piece doubled,
// so the start of the double tells how far the piece moves on.
function measure(doc, index, obj) {
  const far = [], U = inv(pageMatrix(doc, index));
  const go = (twice) => {
    const w = walk(doc, obj, { way: "test", twice });
    if (!w.texts) return null;
    // The page itself holds the marked text for a moment. (Adding a page of its own made some comments vanish.)
    const got = [], KEYS = ["Resources", "Contents", "Annots"], had = KEYS.map((k) => obj.get(k));
    obj.put("Resources", w.res); obj.put("Contents", doc.addStream(join(w.out), {})); obj.delete("Annots");
    try {
      const page = doc.loadPage(index);
      const hear = (t, ctm, _cs, c) => {
        if (!c || c.length < 3) return;
        const k = (Math.round(c[0] * 255) << 16) + (Math.round(c[1] * 255) << 8) + Math.round(c[2] * 255) - 1, L = (got[k] ||= []);
        t.walk({ showGlyph(font, trm, gid) { L.push({ m: cat(trm, ctm), w: gid >= 0 ? font.advanceGlyph(gid) : 0 }); } });
      };
      const dev = new mupdf.Device({ fillText: hear });
      page.runPageContents(dev, Matrix.identity); dev.close(); dev.destroy(); page.destroy();
    } finally { KEYS.forEach((k, i) => (had[i].isNull() ? obj.delete(k) : obj.put(k, had[i]))); }
    return got;
  };
  const one = go(false); if (!one) return far;
  const two = go(true);
  one.forEach((L, k) => {
    const D = two[k]; if (!L.length || !D || D.length !== L.length * 2) return;
    const g = L[0].m, a = D[0].m, z = D[L.length].m, d = [z[4] - a[4], z[5] - a[5]];
    let box = null, size = 0;
    for (const { m, w } of L) for (const [x, y] of [[0, -0.22], [w || 0.5, -0.22], [0, 0.85], [w || 0.5, 0.85]]) { const q = pt(cat(m, U), x, y); box = box ? [Math.min(box[0], q[0]), Math.min(box[1], q[1]), Math.max(box[2], q[0]), Math.max(box[3], q[1])] : [...q, ...q]; }
    size = Math.hypot(g[2], g[3]);
    far[k] = { d, g, box, size, at: L.map((q) => [q.m[4], q.m[5]]) };
  });
  return far;
}
const pageMatrix = (doc, index) => { const p = doc.loadPage(index), m = p.getTransform(); p.destroy(); return m; };

/* ---------- which parts belong together ---------- */
// A logo is often dozens of little shapes. Parts drawn one after another that touch are taken as one thing.
function group(L, forms, page, paraOf) {
  const up = L.map((_t, i) => i), box = L.map((t) => t.seen.slice()), top = (i) => { while (up[i] !== i) i = up[i] = up[up[i]]; return i; };
  const area = (b) => Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]), all = area(page), W = page[2] - page[0], H = page[3] - page[1];
  const fits = (b) => area(b) < all * 0.25 && (b[2] - b[0] < W * 0.7 || b[3] - b[1] < H * 0.1);
  const mix = (i, j, any) => { i = top(i); j = top(j); if (i === j) return true; const a = box[i], b = box[j], u = [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])]; if (!any && !fits(u)) return false; up[Math.max(i, j)] = Math.min(i, j); box[Math.min(i, j)] = u; return true; };
  const inForm = new Uint8Array(L.length);
  for (let f = 0; f < forms.length; f++) {
    const F = forms[f]; if (!F || F.to <= F.from || !F.box || inForm[F.from] || area(F.box) > all * 0.35) continue;
    for (let i = F.from; i < F.to; i++) { inForm[i] = 1; if (i > F.from) mix(F.from, i, true); }
  }
  const near = [], paras = new Map();
  L.forEach((t, i) => {
    if (inForm[i] || t.hidden || t.lost || !(t.seen[2] >= t.seen[0] && t.seen[3] >= t.seen[1])) return;
    if (t.kind === "text") {
      for (const o of t.at) { const p = paraOf(o); if (p === undefined) continue; if (paras.has(p)) mix(paras.get(p), i, true); else paras.set(p, i); }
      return;
    }
    const b = t.seen, w = b[2] - b[0], h = b[3] - b[1];
    if (area(b) > all * 0.12 || ((w > W * 0.25 || h > H * 0.25) && Math.min(w, h) < 3)) return;
    for (let k = near.length - 1; k >= 0 && k >= near.length - 60; k--) {
      const j = near[k]; if (i - j > 90) break;
      const c = L[j].seen, gap = 1.5;
      if (c[0] > b[2] + gap || c[2] < b[0] - gap || c[1] > b[3] + gap || c[3] < b[1] - gap) continue;
      // Pictures only join when they are strips of one picture.
      if (t.kind === "image" || L[j].kind === "image") { if (t.kind !== L[j].kind || !((Math.abs(c[0] - b[0]) < 0.7 && Math.abs(c[2] - b[2]) < 0.7) || (Math.abs(c[1] - b[1]) < 0.7 && Math.abs(c[3] - b[3]) < 0.7)) || Math.min(c[2], b[2]) - Math.max(c[0], b[0]) > 0.7 && Math.min(c[3], b[3]) - Math.max(c[1], b[1]) > 0.7) continue; }
      mix(i, j);
    }
    near.push(i);
  });
  return L.map((_t, i) => top(i));
}

/* ---------- what is under the pointer ---------- */
// How far a point (in page units) is from a drawn path: 0 inside a filled shape.
function reach(t, x, y) {
  const segs = []; let px = 0, py = 0, sx = 0, sy = 0;
  const to = (a, b) => { const p = pt(t.ctm, px, py), q = pt(t.ctm, a, b); segs.push([p[0], p[1], q[0], q[1]]); px = a; py = b; };
  const bend = (a, b, c, d, e, f) => { const [u, v] = [px, py]; for (let k = 1; k <= 8; k++) { const s = k / 8, r = 1 - s; to(r * r * r * u + 3 * r * r * s * a + 3 * r * s * s * c + s * s * s * e, r * r * r * v + 3 * r * r * s * b + 3 * r * s * s * d + s * s * s * f); } };
  const shut = () => { if (px !== sx || py !== sy) to(sx, sy); };
  read(t.bytes.subarray(t.s, t.e + 1), (op, a) => {
    if (op === "m") { if (t.fill) shut(); [px, py] = [sx, sy] = a.slice(-2); } else if (op === "l") to(...a.slice(-2)); else if (op === "h") shut();
    else if (op === "c") bend(...a.slice(-6)); else if (op === "v") bend(px, py, ...a.slice(-4)); else if (op === "y") bend(...a.slice(-4), ...a.slice(-2));
    else if (op === "re") { if (t.fill) shut(); const [X, Y, w, h] = a.slice(-4); [px, py] = [sx, sy] = [X, Y]; to(X + w, Y); to(X + w, Y + h); to(X, Y + h); to(X, Y); }
  });
  if (t.fill) shut();
  let turns = 0, best = Infinity;
  for (const [x0, y0, x1, y1] of segs) {
    if (t.fill && (y0 <= y) !== (y1 <= y) && x0 + ((y - y0) / (y1 - y0)) * (x1 - x0) > x) turns++;
    const dx = x1 - x0, dy = y1 - y0, l = dx * dx + dy * dy, k = l ? Math.max(0, Math.min(1, ((x - x0) * dx + (y - y0) * dy) / l)) : 0;
    best = Math.min(best, Math.hypot(x0 + k * dx - x, y0 + k * dy - y));
  }
  return t.fill && turns % 2 ? 0 : Math.max(0, best - (t.half || 0));
}

/* ---------- lists of numbers as text: 3-7,12 ---------- */
// What a list of changes comes to for each thing: "gone", or how it is moved in all.
function sum(ops, n) {
  const acts = new Map();
  for (const { r, m } of ops) each(r, (i) => { if (i >= n) return; const was = acts.get(i); if (was !== "gone") acts.set(i, m ? (was ? cat(was, m) : m) : "gone"); });
  return acts;
}

export { walk, measure, join, pageMatrix, contents, group, reach, pack, each, sum, cat, inv, pt, span, cut, ONE };
