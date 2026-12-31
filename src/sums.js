// Small sums with places and lists of numbers, used by the page and by the engine.
// A move is six numbers [a, b, c, d, e, f], as in a PDF; cat(a, b) does a first, then b.
const cat = (a, b) => [a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3], a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3], a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5]];
const inv = (m) => { const d = m[0] * m[3] - m[1] * m[2]; return [m[3] / d, -m[1] / d, -m[2] / d, m[0] / d, (m[2] * m[5] - m[3] * m[4]) / d, (m[1] * m[4] - m[0] * m[5]) / d]; };
const pt = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const span = (m, r) => { const q = [pt(m, r[0], r[1]), pt(m, r[2], r[1]), pt(m, r[0], r[3]), pt(m, r[2], r[3])], x = q.map((c) => c[0]), y = q.map((c) => c[1]); return [Math.min(...x), Math.min(...y), Math.max(...x), Math.max(...y)]; };
// Lists of numbers as text: 3-7,12
const pack = (ids) => { const s = [...ids].sort((a, b) => a - b), out = []; for (let i = 0; i < s.length; i++) { const a = s[i]; while (s[i + 1] === s[i] + 1) i++; out.push(a === s[i] ? a : a + "-" + s[i]); } return out.join(); };
const each = (r, fn) => { for (const p of r.split(",")) { const [a, b = a] = p.split("-"); for (let i = +a; i <= +b; i++) fn(i); } };
export { cat, inv, pt, span, pack, each };
