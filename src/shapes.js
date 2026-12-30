// Shapes for markup and measuring, described once and drawn both on screen (SVG) and into the PDF.
// Every shape lives in a box of w x h points; its own points are fractions of that box.

const round = (v, n) => Math.round(v * n) / n;
export function lengthText(v, unit) {
  if (unit === "ft") {
    let inches = round(v * 12, 2);
    const ft = Math.floor(inches / 12 + 1e-9); inches = round(inches - ft * 12, 2);
    const half = inches % 1 ? " 1/2" : "", whole = Math.floor(inches);
    return ft ? `${ft}' ${whole}${half}"` : `${whole}${half}"`;
  }
  return `${v < 10 ? round(v, 100) : round(v, 10)} ${unit}`;
}
export const areaText = (v, unit) => `${(v < 100 ? round(v, 100) : round(v, 10)).toLocaleString("en-US")} ${unit === "m" ? "m²" : "sq " + unit}`;

const real = (it) => (it.pts || []).map(([x, y]) => [x * it.w, y * it.h]);
export function measureOf(it) {
  const p = real(it), dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]) * it.per;
  if (it.kind === "area") { let s = 0; p.forEach((a, i) => { const b = p[(i + 1) % p.length]; s += a[0] * b[1] - b[0] * a[1]; }); return areaText((Math.abs(s) / 2) * it.per * it.per, it.unit); }
  let t = 0; for (let i = 0; i + 1 < p.length; i++) t += dist(p[i], p[i + 1]);
  return lengthText(t, it.unit);
}

const K = 0.5523;
function cloud(w, h, r) {
  const side = (n, len) => Math.max(1, Math.round(len / (r * 1.7)));
  const nx = side(0, w), ny = side(0, h), pts = [];
  for (let i = 0; i < nx; i++) pts.push([(w * i) / nx, 0]);
  for (let i = 0; i < ny; i++) pts.push([w, (h * i) / ny]);
  for (let i = nx; i > 0; i--) pts.push([(w * i) / nx, h]);
  for (let i = ny; i > 0; i--) pts.push([0, (h * i) / ny]);
  const d = [["M", ...pts[0]]];
  pts.forEach((a, i) => {
    const b = pts[(i + 1) % pts.length], ux = b[0] - a[0], uy = b[1] - a[1], ox = uy * 0.62, oy = -ux * 0.62;
    d.push(["C", a[0] + ox - ux * 0.08, a[1] + oy - uy * 0.08, b[0] + ox + ux * 0.08, b[1] + oy + uy * 0.08, b[0], b[1]]);
  });
  d.push(["Z"]);
  return d;
}

// Returns a list of { d, fill, stroke, lw, alpha, mult } and { text, x, y, size, color, back }.
export function shapeOps(it) {
  const { w, h, color, lw = 1.5 } = it, p = real(it), out = [];
  const rect = (x, y, a, b) => [["M", x, y], ["L", x + a, y], ["L", x + a, y + b], ["L", x, y + b], ["Z"]];
  const poly = (q, shut) => [["M", ...q[0]], ...q.slice(1).map((c) => ["L", ...c]), ...(shut ? [["Z"]] : [])];
  switch (it.kind) {
    case "highlight": out.push({ d: (it.rects || [[0, 0, 1, 1]]).flatMap(([x, y, a, b]) => rect(x * w, y * h, a * w, b * h)), fill: color, alpha: 0.5, mult: true }); break;
    case "white": out.push({ d: rect(0, 0, w, h), fill: [255, 255, 255] }); break;
    case "box": out.push({ d: rect(0, 0, w, h), stroke: color, lw }); break;
    case "ellipse": { const a = w / 2, b = h / 2; out.push({ d: [["M", w, b], ["C", w, b + b * K, a + a * K, h, a, h], ["C", a - a * K, h, 0, b + b * K, 0, b], ["C", 0, b - b * K, a - a * K, 0, a, 0], ["C", a + a * K, 0, w, b - b * K, w, b], ["Z"]], stroke: color, lw }); break; }
    case "cloud": out.push({ d: cloud(w, h, 7 + lw * 3), stroke: color, lw }); break;
    case "line": out.push({ d: poly(p), stroke: color, lw }); break;
    case "arrow": {
      const [a, b] = p, len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1, ux = (b[0] - a[0]) / len, uy = (b[1] - a[1]) / len, s = Math.min(len, 6 + lw * 3.2);
      const base = [b[0] - ux * s, b[1] - uy * s];
      out.push({ d: poly([a, [b[0] - ux * s * 0.8, b[1] - uy * s * 0.8]]), stroke: color, lw });
      out.push({ d: poly([b, [base[0] - uy * s * 0.42, base[1] + ux * s * 0.42], [base[0] + uy * s * 0.42, base[1] - ux * s * 0.42]], true), fill: color });
      break;
    }
    case "pen": {
      const d = [["M", ...p[0]]];
      if (p.length < 3) d.push(["L", ...p.at(-1)]);
      else for (let i = 1; i < p.length - 1; i++) {
        const a = i === 1 ? p[0] : [(p[i - 1][0] + p[i][0]) / 2, (p[i - 1][1] + p[i][1]) / 2], c = p[i], b = i === p.length - 2 ? p[i + 1] : [(c[0] + p[i + 1][0]) / 2, (c[1] + p[i + 1][1]) / 2];
        d.push(["C", a[0] + ((c[0] - a[0]) * 2) / 3, a[1] + ((c[1] - a[1]) * 2) / 3, b[0] + ((c[0] - b[0]) * 2) / 3, b[1] + ((c[1] - b[1]) * 2) / 3, ...b]);
      }
      out.push({ d, stroke: color, lw });
      break;
    }
    case "stamp": {
      const k = h * 0.07;
      out.push({ d: rect(k / 2, k / 2, w - k, h - k), stroke: color, lw: k });
      out.push({ text: it.label, x: w / 2, y: h * 0.5, size: h * 0.52, color, bold: true });
      break;
    }
    case "dist": {
      const [a, b] = p, len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1, nx = -(b[1] - a[1]) / len, ny = (b[0] - a[0]) / len, t = 4 + lw;
      out.push({ d: [...poly(p), ["M", a[0] - nx * t, a[1] - ny * t], ["L", a[0] + nx * t, a[1] + ny * t], ["M", b[0] - nx * t, b[1] - ny * t], ["L", b[0] + nx * t, b[1] + ny * t]], stroke: color, lw });
      out.push({ text: measureOf(it), x: (a[0] + b[0]) / 2, y: (a[1] + b[1]) / 2, size: it.size || 10, color, back: true });
      break;
    }
    case "area": case "run": {
      const shut = it.kind === "area";
      if (shut && p.length > 2) out.push({ d: poly(p, true), fill: color, alpha: 0.14 });
      out.push({ d: poly(p, shut), stroke: color, lw });
      const c = shut ? p.reduce((s, q) => [s[0] + q[0] / p.length, s[1] + q[1] / p.length], [0, 0]) : p[Math.floor(p.length / 2)];
      if (p.length > (shut ? 2 : 1)) out.push({ text: measureOf(it), x: c[0], y: c[1], size: it.size || 10, color, back: true });
      break;
    }
  }
  return out;
}
