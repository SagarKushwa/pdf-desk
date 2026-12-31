// Finds what changed between two PDFs. Knows nothing about the screen: words and pictures of pages go in, differences come out.
// "a" is the older file, "b" the newer one. Places are in page points.

/* ---------- words ---------- */
// How a word is compared: the same letters count as the same, whatever kind of quote, dash or line break the program used.
export const plainWord = (t) => t.normalize("NFKC").replace(/[\u2018\u2019\u201a\u2032]/g, "'").replace(/[\u201c\u201d\u201e\u2033]/g, '"').replace(/[\u2010-\u2015\u2212]/g, "-").replace(/\u00ad/g, "").replace(/(?<=\p{L})-(?=\p{L})/gu, "");
// joined: the page's text and, for each character, the piece it is in. width(piece, from, count) gives {from, w} in points.
export function wordsOf({ text, at }, page, width) {
  const out = [];
  for (const m of text.matchAll(/\S+/g)) {
    const parts = [];
    let t = "";
    for (const c of at.slice(m.index, m.index + m[0].length)) {
      if (!c) continue;
      t += c[0].text[c[1]];
      const l = parts.at(-1);
      if (l && l.g === c[0]) l.n = c[1] - l.i + 1; else parts.push({ g: c[0], i: c[1], n: 1 });
    }
    const k = plainWord(t);
    // Letters without a meaning of their own (some fonts don't say) can't be read, so that spot is judged by its look.
    if (!k || (t.match(/[\ufffd\ue000-\uf8ff\u0000-\u0008]/g) || []).length > t.length * 0.3) continue;
    const boxes = parts.map(({ g, i, n }) => {
      const { from, w } = width(g, i, n), r = (g.angle * Math.PI) / 180, x = g.x + from * Math.cos(r), y = g.y + from * Math.sin(r);
      const up = g.size * 0.8, down = g.size * 0.25, c = Math.cos(r), s = Math.sin(r);
      const xs = [x + s * up, x + s * up + w * c, x - s * down, x - s * down + w * c], ys = [y - c * up, y - c * up + w * s, y + c * down, y + c * down + w * s];
      return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    });
    out.push({ k, t, page, x: boxes[0][0], y: boxes[0][3], boxes, mate: null });
  }
  return out;
}

/* ---------- which page belongs to which ---------- */
function bag(words) { const m = new Map(); for (const w of words) m.set(w.k, (m.get(w.k) || 0) + 1); return m; }
function alike(p, q) {
  // Pages with hardly any words are judged by how they look.
  if (p.words.length < 12 || q.words.length < 12) {
    if (Math.min(p.words.length, q.words.length) >= 3) { const s = common(p, q); if (s > 0.6) return s; }
    return p.look && q.look ? Math.max(0, likeness(p.look, q.look)) : 0.3;
  }
  return common(p, q);
}
function common(p, q) {
  p.bag ||= bag(p.words); q.bag ||= bag(q.words);
  let n = 0;
  for (const [k, c] of p.bag) n += Math.min(c, q.bag.get(k) || 0);
  return (2 * n) / (p.words.length + q.words.length || 1);
}
function likeness(u, v) {
  let a = 0, b = 0; const n = u.length;
  for (let i = 0; i < n; i++) { a += u[i]; b += v[i]; }
  a /= n; b /= n;
  let ab = 0, aa = 0, bb = 0;
  for (let i = 0; i < n; i++) { const x = u[i] - a, y = v[i] - b; ab += x * y; aa += x * x; bb += y * y; }
  if (aa < 1 && bb < 1) return 0.95; // both empty
  return aa < 1 || bb < 1 ? 0 : ab / Math.sqrt(aa * bb);
}
// Rows of {a, b, moved}: page numbers, or null where one file has no such page. In the order of the newer file.
export function pairPages(A, B) {
  const n = A.length, m = B.length, band = Math.abs(n - m) + 30, NO = 0.3;
  const sim = new Map(), s = (i, j) => { const k = i * m + j; let v = sim.get(k); if (v === undefined) sim.set(k, (v = Math.abs(i - j) > band ? 0 : alike(A[i], B[j]))); return v; };
  const best = Array.from({ length: n + 1 }, () => new Float64Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
    const v = s(i, j);
    // Of two pages that fit equally well the nearer one is taken.
    best[i][j] = Math.max(best[i + 1][j], best[i][j + 1], v > NO ? best[i + 1][j + 1] + v - 1e-4 * Math.min(20, Math.abs(i - j)) : 0);
  }
  const mateA = new Array(n).fill(null), mateB = new Array(m).fill(null), moved = new Set();
  for (let i = 0, j = 0; i < n && j < m; ) {
    const v = s(i, j);
    if (v > NO && Math.abs(best[i][j] - (best[i + 1][j + 1] + v - 1e-4 * Math.min(20, Math.abs(i - j)))) < 1e-9) { mateA[i] = j; mateB[j] = i; i++; j++; }
    else if (best[i + 1][j] >= best[i][j + 1]) i++; else j++;
  }
  // A page that went somewhere else in the file.
  for (let i = 0; i < n; i++) if (mateA[i] == null) for (let j = 0; j < m; j++) if (mateB[j] == null && A[i].words.length >= 12 && B[j].words.length >= 12 && common(A[i], B[j]) > 0.85) { mateA[i] = j; mateB[j] = i; moved.add(j); break; }
  // As many pages gone as came, in one place: those are rewritten pages, best seen next to each other.
  for (let i = 0; i <= n; ) {
    let e = i; while (e < n && mateA[e] == null) e++;
    if (e > i) {
      const from = i ? mateA[i - 1] + 1 : 0, to = e < n ? mateA[e] : m;
      let free = to - from === e - i && !(i && moved.has(mateA[i - 1])) && !(e < n && moved.has(mateA[e]));
      for (let j = from; free && j < to; j++) free = mateB[j] == null;
      if (free) for (let k = 0; k < e - i; k++) { mateA[i + k] = from + k; mateB[from + k] = i + k; }
    }
    i = e + 1;
  }
  const rows = [];
  let i = 0;
  for (let j = 0; j <= m; j++) {
    const stop = j < m && mateB[j] != null && !moved.has(j) ? mateB[j] : j === m ? n : i;
    for (; i < stop; i++) if (mateA[i] == null) rows.push({ a: i, b: null });
    if (j < m) { rows.push({ a: mateB[j], b: j, moved: moved.has(j) }); if (stop > i - 1 && mateB[j] != null && !moved.has(j)) i = mateB[j] + 1; }
  }
  return rows;
}

/* ---------- which word belongs to which ---------- */
function link(x, y) { x.mate = y; y.mate = x; }
function runs(A, B) { // longest common order of words, with rare words as anchors when there is much of it
  const todo = [[0, A.length, 0, B.length]];
  while (todo.length) {
    let [a0, a1, b0, b1] = todo.pop();
    while (a0 < a1 && b0 < b1 && A[a0].k === B[b0].k) link(A[a0++], B[b0++]);
    while (a0 < a1 && b0 < b1 && A[a1 - 1].k === B[b1 - 1].k) link(A[--a1], B[--b1]);
    const n = a1 - a0, m = b1 - b0;
    if (!n || !m) continue;
    if (n * m <= 400000) {
      const W = m + 1, t = new Uint16Array((n + 1) * W);
      for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) t[i * W + j] = A[a0 + i].k === B[b0 + j].k ? t[(i + 1) * W + j + 1] + 1 : Math.max(t[(i + 1) * W + j], t[i * W + j + 1]);
      for (let i = 0, j = 0; i < n && j < m; ) if (A[a0 + i].k === B[b0 + j].k) link(A[a0 + i++], B[b0 + j++]); else if (t[(i + 1) * W + j] >= t[i * W + j + 1]) i++; else j++;
      continue;
    }
    const seen = new Map();
    for (let i = a0; i < a1; i++) { const e = seen.get(A[i].k); if (e) e.na++; else seen.set(A[i].k, { na: 1, nb: 0, i }); }
    for (let j = b0; j < b1; j++) { const e = seen.get(B[j].k); if (e) { e.nb++; e.j = j; } }
    const once = [...seen.values()].filter((e) => e.na === 1 && e.nb === 1).sort((p, q) => p.i - q.i);
    if (!once.length) continue; // nothing to hold on to; the search for moved text may still find it
    const ends = [], back = once.map(() => -1);
    once.forEach((e, x) => {
      let lo = 0, hi = ends.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (once[ends[mid]].j < e.j) lo = mid + 1; else hi = mid; }
      if (lo) back[x] = ends[lo - 1];
      ends[lo] = x;
    });
    const line = []; for (let x = ends.at(-1); x >= 0; x = back[x]) line.unshift(once[x]);
    let pa = a0, pb = b0;
    for (const e of line) { link(A[e.i], B[e.j]); todo.push([pa, e.i, pb, e.j]); pa = e.i + 1; pb = e.j + 1; }
    todo.push([pa, a1, pb, b1]);
  }
}
const loose = (ws) => ws.filter((w) => !w.mate);
const spot = (x, y) => Math.round(x / 2) + "," + Math.round(y / 2);
function atOffset(A, B, dx, dy) { // same word, same place on the page (after shifting by dx, dy)
  const m = new Map();
  for (const w of B) if (!w.mate) { const k = w.k + "|" + spot(w.x, w.y); m.has(k) ? m.get(k).push(w) : m.set(k, [w]); }
  if (!m.size) return;
  for (const w of A) {
    if (w.mate) continue;
    look: for (const ox of [0, -2, 2]) for (const oy of [0, -2, 2]) {
      const c = m.get(w.k + "|" + spot(w.x + dx + ox, w.y + dy + oy))?.find((v) => !v.mate && Math.abs(v.x - w.x - dx) < 2 && Math.abs(v.y - w.y - dy) < 2);
      if (c) { link(w, c); break look; }
    }
  }
}
// The shifts most words of a page made, so what moved along with them isn't taken for a change.
export function shifts(words, onto, most = 6) {
  const m = new Map();
  for (const w of words) if (w.mate && w.mate.page === onto) { const k = Math.round(w.mate.x - w.x) + "," + Math.round(w.mate.y - w.y), e = m.get(k); if (e) { e.n++; } else m.set(k, { n: 1, dx: w.mate.x - w.x, dy: w.mate.y - w.y }); }
  return [...m.values()].sort((p, q) => q.n - p.n).slice(0, most);
}
export function matchWords(A, B, rows) {
  const pairs = rows.filter((r) => r.a != null && r.b != null);
  for (const r of pairs) {
    const a = A[r.a].words, b = B[r.b].words;
    atOffset(a, b, 0, 0);
    // A word whose neighbours don't fit is there by chance, and may belong elsewhere.
    b.forEach((w, j) => (w.i = j));
    const lone = a.filter((w, i) => { const j = w.mate?.i; return w.mate && !(a[i - 1]?.mate && a[i - 1].mate === b[j - 1]) && !(a[i + 1]?.mate && a[i + 1].mate === b[j + 1]); });
    for (const w of lone) { w.mate.mate = null; w.mate = null; }
  }
  for (const r of pairs) if (r.moved) runs(loose(A[r.a].words), loose(B[r.b].words));
  // Text can run over to the next page, so the rest is compared as one long text.
  const still = new Set(pairs.filter((r) => r.moved).flatMap((r) => ["a" + r.a, "b" + r.b]));
  runs(A.flatMap((p, i) => (still.has("a" + i) ? [] : loose(p.words))), B.flatMap((p, i) => (still.has("b" + i) ? [] : loose(p.words))));
  for (const r of pairs) for (const s of shifts(A[r.a].words, r.b)) atOffset(A[r.a].words, B[r.b].words, s.dx, s.dy);
  // Four or more words in a row that only stand elsewhere were moved, not changed.
  const a = A.flatMap((p) => p.words), b = B.flatMap((p) => p.words), N = 4, idx = new Map();
  const key = (w, i) => { let k = ""; for (let n = 0; n < N; n++) { const v = w[i + n]; if (!v || v.mate) return null; k += v.k + "\n"; } return k; };
  for (let i = 0; i < b.length; i++) { const k = key(b, i); if (k) idx.has(k) ? idx.get(k).push(i) : idx.set(k, [i]); }
  if (idx.size) for (let i = 0; i < a.length; i++) {
    const k = !a[i].mate && key(a, i), j = k && idx.get(k)?.find((q) => key(b, q) === k);
    if (j == null || j === false) continue;
    let n = 0; while (a[i + n] && b[j + n] && !a[i + n].mate && !b[j + n].mate && a[i + n].k === b[j + n].k) { link(a[i + n], b[j + n]); n++; }
    i += n - 1;
  }
}

/* ---------- a list a person can read ---------- */
export function textChanges(A, B, rows) {
  const flat = (P) => { const f = P.flatMap((p) => p.words); f.forEach((w, i) => (w.at = i)); return f; };
  const a = flat(A), b = flat(B), whole = new Set();
  // A page that exists in one file only is one change, unless its words come from a neighbour.
  for (const r of rows) for (const [side, P] of [["a", A], ["b", B]]) {
    const other = side === "a" ? "b" : "a";
    if (r[side] == null || r[other] != null) continue;
    const w = P[r[side]].words; r.spill = w.length > 0 && loose(w).length < w.length * 0.4;
    if (!r.spill) whole.add(side + r[side]);
  }
  const groups = (f, side) => {
    const out = [];
    for (const w of f) {
      if (w.mate || whole.has(side + w.page)) continue;
      const g = out.at(-1), l = g?.at(-1);
      if (l && l.at === w.at - 1 && l.page === w.page) g.push(w); else out.push([w]);
    }
    return out;
  };
  const del = groups(a, "a"), ins = groups(b, "b"), after = new Map(), before = new Map();
  for (const g of ins) { const p = b[g[0].at - 1], n = b[g.at(-1).at + 1]; if (p?.mate) after.set(p.mate, g); else if (!p) after.set(null, g); if (n?.mate) before.set(n.mate, g); }
  const list = [], used = new Set();
  for (const g of del) {
    const p = a[g[0].at - 1], n = a[g.at(-1).at + 1];
    let o = after.get(p || null) || (n && before.get(n));
    if (o && used.has(o)) o = null;
    if (o) used.add(o);
    // The same letters with a space more or less, as when another program saved the file.
    if (o && plainWord(g.map((w) => w.t).join("")) === plainWord(o.map((w) => w.t).join(""))) continue;
    list.push({ del: g, ins: o || [] });
  }
  for (const g of ins) if (!used.has(g)) list.push({ del: [], ins: g });
  const rowA = new Map(rows.map((r, i) => [r.a, i])), rowB = new Map(rows.map((r, i) => [r.b, i]));
  const some = (f, from, to) => { const page = f[from]?.page, o = []; for (let i = from; i !== to && f[i]?.page === page; i += Math.sign(to - from)) o.push(f[i].t); return to < from ? o.reverse() : o; };
  const text = (g) => g.map((w) => w.t).join(" ");
  const res = list.map(({ del: d, ins: n }) => {
    const main = n.length ? n : d, f = n.length ? b : a, s = main[0].at, e = main.at(-1).at;
    return { kind: d.length && n.length ? "changed" : n.length ? "added" : "removed", row: n.length ? rowB.get(n[0].page) : rowA.get(d[0].page), was: text(d), now: text(n), y: main[0].y,
      before: f[s - 1]?.page === main[0].page ? some(f, s - 1, Math.max(-1, s - 5)).join(" ") : "", after: f[e + 1]?.page === main.at(-1).page ? some(f, e + 1, Math.min(f.length, e + 5)).join(" ") : "",
      a: marks(d), b: marks(n), words: [...d, ...n] };
  });
  return { list: res, whole };
}
// One box per line of words rather than one per word.
export function marks(words) {
  const out = [];
  for (const w of words) for (const b of w.boxes) {
    const l = out.at(-1);
    if (l && l.page === w.page && Math.abs(l.box[3] - b[3]) < 3 && b[0] - l.box[2] < (b[3] - b[1]) * 1.2 && b[0] >= l.box[0]) l.box = [l.box[0], Math.min(l.box[1], b[1]), Math.max(l.box[2], b[2]), Math.max(l.box[3], b[3])];
    else out.push({ page: w.page, box: [...b] });
  }
  return out;
}

/* ---------- drawings, pictures and how words look ---------- */
const INK = 40, FAR = 48;
const ink = (d, i) => 255 - d[i] > INK || 255 - d[i + 1] > INK || 255 - d[i + 2] > INK;
// A thin line may fall on one dot or be shared by two, so softened pictures are compared, each dot averaged with its neighbours.
export function soften({ width: w, height: h, data: d }) {
  const t = new Uint16Array(w * h * 3), o = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = y * w + x, a = (x ? i - 1 : i) * 4, b = (x < w - 1 ? i + 1 : i) * 4; for (let c = 0; c < 3; c++) t[i * 3 + c] = d[a + c] + d[i * 4 + c] + d[b + c]; }
  const W = w * 3;
  for (let y = 0; y < h; y++) for (let x = 0, i = y * W; x < W; x++, i++) o[i] = (t[y ? i - W : i] + t[i] + t[y < h - 1 ? i + W : i]) / 9;
  return o;
}
function same(p, i, q, j) {
  const a = p[i], b = p[i + 1], c = p[i + 2], x = q[j], y = q[j + 1], z = q[j + 2];
  return Math.abs(a - x) < FAR && Math.abs(b - y) < FAR && Math.abs(c - z) < FAR && 765 - x - y - z >= (765 - a - b - c) * 0.35;
}
function finder(P, Q) { // is this dot of P also in Q, give or take r dots, after shifting?
  const pw = P.width, qw = Q.width, qh = Q.height, p = (P.soft ||= soften(P)), q = (Q.soft ||= soften(Q));
  return (x, y, list, r) => {
    const i = (y * pw + x) * 3;
    for (const [dx, dy] of list) {
      const X = x + dx, Y = y + dy;
      if (X >= 0 && Y >= 0 && X < qw && Y < qh && same(p, i, q, (Y * qw + X) * 3)) return true;
    }
    for (const [dx, dy] of list) for (let v = -r; v <= r; v++) for (let u = -r; u <= r; u++) {
      const X = x + dx + u, Y = y + dy + v;
      if (X >= 0 && Y >= 0 && X < qw && Y < qh && same(p, i, q, (Y * qw + X) * 3)) return true;
    }
    return false;
  };
}
// Scans and re-printed drawings often sit a little higher or lower. This finds by how much.
export function drift(P, Q, reach = 24) {
  const pts = [], { width: w, height: h, data: d } = P, step = Math.max(1, Math.floor((w * h) / 400000));
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x += step) { const i = (y * w + x) * 4; if (ink(d, i) && !(ink(d, i - 4) && ink(d, i + 4) && ink(d, i - w * 4) && ink(d, i + w * 4))) pts.push(x, y); }
  if (pts.length < 100) return [0, 0];
  const each = Math.max(1, Math.ceil(pts.length / 2 / 1500)), near = new Uint8Array(Q.width * Q.height), wide = new Uint8Array(Q.width * Q.height);
  for (let y = 0; y < Q.height; y++) for (let x = 0; x < Q.width; x++) if (ink(Q.data, (y * Q.width + x) * 4)) {
    near[y * Q.width + x] = 1;
    for (let v = -2; v <= 2; v++) for (let u = -2; u <= 2; u++) { const X = x + u, Y = y + v; if (X >= 0 && Y >= 0 && X < Q.width && Y < Q.height) wide[Y * Q.width + X] = 1; }
  }
  const score = (map, dx, dy) => { let n = 0; for (let k = 0; k < pts.length; k += 2 * each) { const X = pts[k] + dx, Y = pts[k + 1] + dy; if (X >= 0 && Y >= 0 && X < Q.width && Y < Q.height) n += map[Y * Q.width + X]; } return n; };
  let best = [0, 0], top = score(wide, 0, 0) * 1.02;
  for (let dy = -reach; dy <= reach; dy += 3) for (let dx = -reach; dx <= reach; dx += 3) { const s = score(wide, dx, dy); if (s > top) { top = s; best = [dx, dy]; } }
  const [cx, cy] = best; top = score(near, 0, 0) * 1.02; best = [0, 0];
  for (let dy = cy - 3; dy <= cy + 3; dy++) for (let dx = cx - 3; dx <= cx + 3; dx++) { const s = score(near, dx, dy); if (s > top) { top = s; best = [dx, dy]; } }
  return best;
}
// P and Q are pictures of the two pages at "scale" dots per point. Gives boxes in points, and words that look different.
export function lookChanges(P, Q, wa, wb, scale) {
  const px = (v) => Math.round(v * scale), rowB = wb[0]?.page, moves = [[0, 0]];
  const add = (dx, dy) => { if (!moves.some((m) => m[0] === dx && m[1] === dy)) moves.push([dx, dy]); };
  for (const s of shifts(wa, rowB)) add(px(s.dx), px(s.dy));
  let slid = [0, 0];
  if (wa.length < 12 || wb.length < 12) add(...(slid = drift(P, Q)));
  const backs = moves.map(([x, y]) => [-x, -y]);
  const one = (I, O, words, list, others) => {
    const { width: w, height: h, data: d } = I, taken = new Uint8Array(w * h), has = finder(I, O), odd = [], ghosts = [];
    let matched = 0;
    // The longest line drawn through or under a word, as a share of its width.
    const stroke = (t, W, H, D) => {
      const [x0, y0, x1, y1] = [px(t.boxes[0][0]), px(t.boxes[0][1]), px(t.boxes[0][2]), px(t.boxes[0][3])]; let top = 0;
      if (x1 - x0 < 10) return 0;
      for (let y = Math.max(0, y0); y <= Math.min(H - 1, y1); y++) { let n = 0; for (let x = Math.max(0, x0); x < Math.min(W, x1); x++) if (ink(D, (y * W + x) * 4)) n++; top = Math.max(top, n / (x1 - x0)); }
      return top;
    };
    for (const t of words) {
      let n = 0, bad = 0;
      const own = t.mate && t.mate.page === (O === Q ? rowB : wa[0]?.page) ? [[px(t.mate.boxes[0][0]) - px(t.boxes[0][0]), px(t.mate.boxes[0][3]) - px(t.boxes[0][3])], ...list] : null; // where a word stands inside its line is partly a guess, so the page's own shifts count too
      for (const b of t.boxes) for (let y = Math.max(0, px(b[1]) - 1); y <= Math.min(h - 1, px(b[3]) + 1); y++) for (let x = Math.max(0, px(b[0]) - 1); x <= Math.min(w - 1, px(b[2]) + 1); x++) {
        taken[y * w + x] = 1;
        if (own && ink(d, (y * w + x) * 4)) { n++; if (!has(x, y, own, 2)) bad++; }
      }
      // Text one file has and the other only shows, such as a form answer or the hidden words of a scan: nothing changed to the eye.
      if (!t.mate) {
        const box = t.boxes[0], rival = others.some((o) => o.boxes.some((q) => near(q, box, -1)));
        let m = 0, miss = 0;
        if (!rival) for (let y = Math.max(0, px(box[1])); y <= Math.min(h - 1, px(box[3])); y++) for (let x = Math.max(0, px(box[0])); x <= Math.min(w - 1, px(box[2])); x++) if (ink(d, (y * w + x) * 4)) { m++; if (!has(x, y, list.slice(0, 1), 2)) miss++; }
        if (!rival && miss <= m * 0.12) ghosts.push(t);
      }
      if (own && n > 8 && px(t.boxes[0][3]) - px(t.boxes[0][1]) > 8) { matched++; if (bad > Math.max(12, n * 0.35) || (t.k.length > 1 && stroke(t, w, h, d) > 0.97 && stroke(t.mate, O.width, O.height, O.data) < 0.72)) odd.push(t); }
    }
    const C = 8, gw = Math.ceil(w / C), gh = Math.ceil(h / C), cell = new Uint16Array(gw * gh);
    let all = 0, off = 0;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      if (taken[y * w + x] || !ink(d, (y * w + x) * 4)) continue;
      all++;
      if (!has(x, y, list, 1)) { off++; cell[((y / C) | 0) * gw + ((x / C) | 0)]++; }
    }
    return { cell, gw, gh, C, all, off, odd, ghosts, matched };
  };
  const u = one(P, Q, wa, moves, wb), v = one(Q, P, wb, backs, wa), pt = (n) => n / scale;
  const boxes = (g) => {
    const seen = new Uint8Array(g.gw * g.gh), out = [];
    for (let s = 0; s < seen.length; s++) {
      if (seen[s] || g.cell[s] < 5) continue;
      let q = [s], n = 0, x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1; seen[s] = 1;
      while (q.length) {
        const c = q.pop(), cx = c % g.gw, cy = (c / g.gw) | 0; n += g.cell[c]; x0 = Math.min(x0, cx); y0 = Math.min(y0, cy); x1 = Math.max(x1, cx); y1 = Math.max(y1, cy);
        for (let j = -2; j <= 2; j++) for (let i = -2; i <= 2; i++) { const X = cx + i, Y = cy + j, k = Y * g.gw + X; if (X >= 0 && Y >= 0 && X < g.gw && Y < g.gh && !seen[k] && g.cell[k] >= 3) { seen[k] = 1; q.push(k); } }
      }
      if (n >= 14) out.push([pt(x0 * g.C), pt(y0 * g.C), pt((x1 + 1) * g.C), pt((y1 + 1) * g.C)]);
    }
    return out;
  };
  // Nearly everything differs: two scans, or another picture altogether. One note says more than hundreds of boxes.
  const all = Math.max(u.all, 1) > 400 && u.off > u.all * 0.45 && v.off > v.all * 0.45;
  const fonts = u.odd.length > 8 && u.odd.length > u.matched * 0.4;
  const oddA = new Set(fonts ? [] : u.odd); if (!fonts) for (const w of v.odd) if (w.mate) oddA.add(w.mate);
  return { all, fonts, shift: slid.map(pt), a: all ? [] : boxes(u), b: all ? [] : boxes(v), odd: wa.filter((w) => oddA.has(w)), ghosts: [...u.ghosts, ...v.ghosts] };
}
const near = (p, q, g = 6) => p[0] < q[2] + g && q[0] < p[2] + g && p[1] < q[3] + g && q[1] < p[3] + g;
// Boxes of both pages that lie together become one change.
export function groupBoxes(a, b) {
  const items = [...a.map((box) => ({ side: "a", box })), ...b.map((box) => ({ side: "b", box }))], out = [];
  for (const it of items) {
    const hit = out.filter((g) => g.some((o) => near(o.box, it.box)));
    const g = [it, ...hit.flat()];
    for (const h of hit) out.splice(out.indexOf(h), 1);
    out.push(g);
  }
  return out.map((g) => ({ a: g.filter((i) => i.side === "a").map((i) => i.box), b: g.filter((i) => i.side === "b").map((i) => i.box) }));
}
