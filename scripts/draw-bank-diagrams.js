/*
 * Draws the diagrams used by our own (original) diagram questions as SVG files.
 * The questions are in scripts/data/bank/subjects/diagram-*.js; each names its
 * picture by file name.
 *
 *   node scripts/draw-bank-diagrams.js [outDir]
 *
 * outDir defaults to ../Dolearnn-Frontend/public/question-images/bank.
 */
const fs = require('fs');
const path = require('path');
const out = process.argv[2] || path.join(__dirname, '..', '..', 'Dolearnn-Frontend', 'public', 'question-images', 'bank');
fs.mkdirSync(out, { recursive: true });

const INK = '#111';
const f = (n) => Math.round(n * 10) / 10;
const L = (x1, y1, x2, y2, dash) => `<line x1="${f(x1)}" y1="${f(y1)}" x2="${f(x2)}" y2="${f(y2)}"${dash ? ' stroke-dasharray="6 4"' : ''}/>`;
const P = (pts, extra = '') => `<polyline points="${pts.map((p) => p.map(f).join(',')).join(' ')}" ${extra}/>`;
const PATH = (d, extra = '') => `<path d="${d}" ${extra}/>`;
const R = (x, y, w, h, extra = 'fill="#fff"') => `<rect x="${f(x)}" y="${f(y)}" width="${f(w)}" height="${f(h)}" ${extra}/>`;
const C = (cx, cy, r, extra = 'fill="#fff"') => `<circle cx="${f(cx)}" cy="${f(cy)}" r="${r}" ${extra}/>`;
const DOT = (cx, cy, r = 3) => `<circle cx="${f(cx)}" cy="${f(cy)}" r="${r}" fill="${INK}"/>`;
const T = (x, y, s, anchor = 'middle', extra = '') =>
  `<text x="${f(x)}" y="${f(y)}" text-anchor="${anchor}" fill="${INK}" stroke="none" ${extra}>${s}</text>`;
// Arrowhead with its tip at (x, y), pointing along `deg` (0 = right, 90 = down).
const HEAD = (x, y, deg, s = 9) => {
  const a = (deg * Math.PI) / 180;
  const p = (d, w) => [x - d * Math.cos(a) + w * Math.sin(a), y - d * Math.sin(a) - w * Math.cos(a)];
  const [b1, b2] = [p(s, s * 0.42), p(s, -s * 0.42)];
  return `<polygon points="${f(x)},${f(y)} ${b1.map(f).join(',')} ${b2.map(f).join(',')}" fill="${INK}" stroke="none"/>`;
};
const ang = (x1, y1, x2, y2) => (Math.atan2(y2 - y1, x2 - x1) * 180) / Math.PI;
// Line with an arrowhead at its end.
const A = (x1, y1, x2, y2, dash) => L(x1, y1, x2, y2, dash) + HEAD(x2, y2, ang(x1, y1, x2, y2));
// Line with an arrowhead part-way along it.
const AM = (x1, y1, x2, y2, t = 0.55) => L(x1, y1, x2, y2) + HEAD(x1 + (x2 - x1) * t, y1 + (y2 - y1) * t, ang(x1, y1, x2, y2));
const polar = (x, y, r, deg) => [x + r * Math.cos((deg * Math.PI) / 180), y + r * Math.sin((deg * Math.PI) / 180)];
// Arc of radius r about (x, y) from angle a1 to a2 (screen degrees, clockwise positive).
const ARC = (x, y, r, a1, a2) => {
  const [sx, sy] = polar(x, y, r, a1);
  const [ex, ey] = polar(x, y, r, a2);
  return PATH(`M${f(sx)},${f(sy)} A${r},${r} 0 ${Math.abs(a2 - a1) > 180 ? 1 : 0} ${a2 > a1 ? 1 : 0} ${f(ex)},${f(ey)}`);
};
const RH = (cx, cy, w = 46, h = 14) => R(cx - w / 2, cy - h / 2, w, h);
const RV = (cx, cy, w = 14, h = 46) => R(cx - w / 2, cy - h / 2, w, h);
// Cell on a horizontal wire (long plate = positive, on the left) or a vertical one (long plate on top).
const CELLH = (cx, cy) => R(cx - 5, cy - 4, 10, 8, 'fill="#fff" stroke="none"') + L(cx - 4, cy - 14, cx - 4, cy + 14) + `<line x1="${cx + 4}" y1="${cy - 7}" x2="${cx + 4}" y2="${cy + 7}" stroke-width="3.5"/>`;
const CELLV = (cx, cy) => R(cx - 4, cy - 5, 8, 10, 'fill="#fff" stroke="none"') + L(cx - 14, cy - 4, cx + 14, cy - 4) + `<line x1="${cx - 7}" y1="${cy + 4}" x2="${cx + 7}" y2="${cy + 4}" stroke-width="3.5"/>`;
const CAPH = (cx, cy) => R(cx - 5, cy - 4, 10, 8, 'fill="#fff" stroke="none"') + L(cx - 5, cy - 14, cx - 5, cy + 14) + L(cx + 5, cy - 14, cx + 5, cy + 14);
const AC = (cx, cy, r = 16) => C(cx, cy, r) + PATH(`M${cx - 9},${cy} q4.5,-9 9,0 t9,0`);
const HATCH = (x1, x2, y, up = true) => {
  let s = L(x1, y, x2, y);
  for (let x = x1 + 8; x <= x2; x += 16) s += L(x, y, x + 10, y + (up ? -10 : 10));
  return s;
};


const GREY = 'fill="#d9d9d9" stroke="none"';
const POLY = (pts, extra = 'fill="#fff"') => `<polygon points="${pts.map((p) => p.map(f).join(',')).join(' ')}" ${extra}/>`;
const GL = (x1, y1, x2, y2) => `<line x1="${f(x1)}" y1="${f(y1)}" x2="${f(x2)}" y2="${f(y2)}" stroke="#c4c4c4" stroke-width="0.8"/>`;
const BOLD = 'stroke-width="2.6"';
// Smooth curve through the points (Catmull-Rom).
const SMOOTH = (pts, extra = '') => {
  let d = `M${f(pts[0][0])},${f(pts[0][1])}`;
  for (let i = 0; i < pts.length - 1; i += 1) {
    const [p0, p1, p2, p3] = [pts[Math.max(i - 1, 0)], pts[i], pts[i + 1], pts[Math.min(i + 2, pts.length - 1)]];
    d += ` C${f(p1[0] + (p2[0] - p0[0]) / 6)},${f(p1[1] + (p2[1] - p0[1]) / 6)} ${f(p2[0] - (p3[0] - p1[0]) / 6)},${f(p2[1] - (p3[1] - p1[1]) / 6)} ${f(p2[0])},${f(p2[1])}`;
  }
  return PATH(d, extra);
};
// Axes with ticks. Returns the drawing and the functions that place a value.
const graph = ({ ox = 62, oy = 195, kx, ky, xmax, ymax, xt = [], yt = [], xl, yl, grid, zero = true }) => {
  const X = (v) => ox + v * kx;
  const Y = (v) => oy - v * ky;
  let s = '';
  for (const t of xt) {
    const [v, label] = Array.isArray(t) ? t : [t, String(t)];
    if (grid) s += GL(X(v), oy, X(v), Y(ymax));
    s += L(X(v), oy, X(v), oy + 5) + (label ? T(X(v), oy + 19, label) : '');
  }
  for (const t of yt) {
    const [v, label] = Array.isArray(t) ? t : [t, String(t)];
    if (grid) s += GL(ox, Y(v), X(xmax), Y(v));
    s += L(ox - 5, Y(v), ox, Y(v)) + (label ? T(ox - 9, Y(v) + 4.5, label, 'end') : '');
  }
  s += A(ox, oy, X(xmax) + 20, oy) + A(ox, oy, ox, Y(ymax) - 20);
  if (zero) s += T(ox - 8, oy + 16, '0', 'end');
  if (xl) s += T((ox + X(xmax)) / 2, oy + 38, xl);
  if (yl) s += T(ox - 30, Y(ymax) - 30, yl, 'start');
  return { s, X, Y };
};
const range = (from, to, step) => Array.from({ length: Math.round((to - from) / step) + 1 }, (_, i) => +(from + i * step).toFixed(6));
const LAMP = (cx, cy, r = 14) => C(cx, cy, r) + L(cx - r * 0.7, cy - r * 0.7, cx + r * 0.7, cy + r * 0.7) + L(cx - r * 0.7, cy + r * 0.7, cx + r * 0.7, cy - r * 0.7);

const D = {};
const add = (name, body, w = 380, h = 240) => {
  D[name] =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${Math.round(w * 1.4)}" height="${Math.round(h * 1.4)}" ` +
    `font-family="Arial, Helvetica, sans-serif" font-size="13" fill="none" stroke="${INK}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">` +
    `<rect width="${w}" height="${h}" fill="#fff" stroke="none"/>` +
    `<text x="${w / 2}" y="${h / 2 + 12}" text-anchor="middle" font-size="36" font-weight="700" letter-spacing="1" fill="#0b4a7a" fill-opacity="0.11" stroke="none">dolearnn.com</text>${body}</svg>\n`;
};

// ───────────── Physics ─────────────

{ // Velocity–time graph
  const g = graph({ kx: 20, ky: 6.2, xmax: 14, ymax: 20, xt: range(2, 14, 2), yt: [5, 10, 15, 20], xl: 'Time (s)', yl: 'Velocity (m/s)' });
  add('phy-velocity-time.svg', g.s + L(g.X(0), g.Y(20), g.X(4), g.Y(20), true) + L(g.X(4), g.Y(20), g.X(4), g.Y(0), true) + L(g.X(10), g.Y(20), g.X(10), g.Y(0), true) +
    P([[g.X(0), g.Y(0)], [g.X(4), g.Y(20)], [g.X(10), g.Y(20)], [g.X(14), g.Y(0)]], BOLD));
}
{ // Distance–time graph
  const g = graph({ kx: 28, ky: 2.1, xmax: 10, ymax: 60, xt: range(2, 10, 2), yt: [20, 40, 60], xl: 'Time (s)', yl: 'Distance (m)' });
  add('phy-distance-time.svg', g.s + L(g.X(0), g.Y(40), g.X(4), g.Y(40), true) + L(g.X(4), g.Y(40), g.X(4), g.Y(0), true) + L(g.X(8), g.Y(40), g.X(8), g.Y(0), true) +
    L(g.X(0), g.Y(60), g.X(10), g.Y(60), true) + L(g.X(10), g.Y(60), g.X(10), g.Y(0), true) +
    P([[g.X(0), g.Y(0)], [g.X(4), g.Y(40)], [g.X(8), g.Y(40)], [g.X(10), g.Y(60)]], BOLD));
}
{ // Metre rule balanced on a pivot (3 px per cm)
  const x = (cm) => 40 + cm * 3;
  add('phy-metre-rule.svg', [
    R(x(0), 70, 300, 12), ...[0, 10, 50, 80, 100].map((cm) => L(x(cm), 62, x(cm), 70) + T(x(cm), 54, String(cm))),
    T(190, 28, 'Scale marks in cm'),
    POLY([[x(50), 82], [x(50) - 14, 108], [x(50) + 14, 108]], 'fill="#d9d9d9"'), T(x(50), 126, 'pivot'),
    L(x(10), 82, x(10), 130), R(x(10) - 24, 130, 48, 30), T(x(10), 150, '30 N'),
    L(x(80), 82, x(80), 130), R(x(80) - 24, 130, 48, 30), T(x(80), 150, 'W'),
  ].join(''), 380, 180);
}
{ // Block on a smooth inclined plane
  const top = 180 - 250 * Math.tan(Math.PI / 6);
  add('phy-inclined-plane.svg', [
    P([[60, 180], [310, 180], [310, top], [60, 180]]),
    `<g transform="translate(190,${f(180 - 130 * Math.tan(Math.PI / 6))}) rotate(-30)">${R(-28, -34, 56, 34)}${T(0, -12, '5 kg')}</g>`,
    ARC(60, 180, 44, -30, 0), T(122, 173, '30°'), T(245, 162, 'smooth plane'),
  ].join(''), 370, 210);
}
{ // Two masses over a smooth pulley
  add('phy-pulley.svg', [
    HATCH(110, 250, 22), L(180, 22, 180, 70), C(180, 70, 30), DOT(180, 70, 3),
    L(150, 70, 150, 170), R(125, 170, 50, 36), T(150, 193, '3 kg'),
    L(210, 70, 210, 130), R(185, 130, 50, 36), T(210, 153, '2 kg'),
    T(232, 62, 'smooth pulley', 'start'),
  ].join(''), 360, 225);
}
{ // Projectile
  const R0 = 270, H = (R0 * Math.tan(Math.PI / 6)) / 4;
  add('phy-projectile.svg', [
    L(30, 170, 350, 170), PATH(`M50,170 Q${50 + R0 / 2},${f(170 - 2 * H)} ${50 + R0},170`, 'stroke-dasharray="6 4"'),
    A(50, 170, 50 + 78 * Math.cos(Math.PI / 6), 170 - 78 * Math.sin(Math.PI / 6)), T(96, 118, '40 m/s'),
    ARC(50, 170, 40, -30, 0), T(108, 163, '30°'), DOT(50, 170, 3),
    T(190, 190, 'level ground'),
  ].join(''), 380, 205);
}
{ // 4 Ω in series with 6 Ω and 3 Ω in parallel
  add('phy-series-parallel.svg', [
    P([[50, 70], [190, 70]]), L(190, 45, 190, 95), L(190, 45, 300, 45), L(190, 95, 300, 95), L(300, 45, 300, 95),
    P([[300, 70], [335, 70], [335, 180], [50, 180], [50, 70]]),
    RH(115, 70), T(115, 54, '4 Ω'), RH(245, 45), T(245, 30, '6 Ω'), RH(245, 95), T(245, 119, '3 Ω'),
    CELLV(50, 125), T(72, 129.5, '12 V', 'start'),
  ].join(''), 370, 205);
}
{ // Cell with internal resistance, ammeter and voltmeter
  add('phy-internal-resistance.svg', [
    P([[50, 55], [320, 55], [320, 140], [50, 140], [50, 55]]),
    R(85, 30, 140, 50, 'stroke-dasharray="6 4"'), CELLH(120, 55), RH(180, 55), T(180, 44, '1 Ω'), T(155, 22, 'cell, e.m.f. 6 V'),
    C(320, 98, 14), T(320, 102.5, 'A'),
    RH(185, 140), T(185, 127, '5 Ω'),
    P([[130, 140], [130, 190], [240, 190], [240, 140]]), C(185, 190, 14), T(185, 194.5, 'V'), DOT(130, 140), DOT(240, 140),
  ].join(''), 370, 220);
}
{ // Current–voltage graph for conductors P and Q
  const g = graph({ kx: 34, ky: 50, xmax: 8, ymax: 2.5, xt: [2, 4, 6, 8], yt: [[0.5, '0.5'], [1, '1.0'], [1.5, '1.5'], [2, '2.0'], [2.5, '2.5']], xl: 'Potential difference (V)', yl: 'Current (A)' });
  add('phy-current-voltage.svg', g.s + L(g.X(0), g.Y(2), g.X(8), g.Y(2), true) + L(g.X(4), g.Y(2), g.X(4), g.Y(0), true) + L(g.X(8), g.Y(2), g.X(8), g.Y(0), true) +
    L(g.X(0), g.Y(0), g.X(5), g.Y(2.5)).replace('/>', ` ${BOLD}/>`) + L(g.X(0), g.Y(0), g.X(8), g.Y(2)).replace('/>', ` ${BOLD}/>`) +
    T(g.X(5) + 10, g.Y(2.5) + 4, 'P') + T(g.X(8) + 12, g.Y(2) + 4, 'Q'));
}
{ // Displacement–distance graph of a wave
  const X = (v) => 62 + v * 36, Y = (v) => 115 - v * 10;
  add('phy-wave.svg', [
    A(62, 115, X(8) + 22, 115), L(62, 190, 62, 60), A(62, 60, 62, 38),
    ...[2, 4, 6, 8].map((v) => L(X(v), 111, X(v), 119) + T(X(v) + 10, v % 4 === 2 ? 107 : 133, String(v))),
    L(57, Y(5), 62, Y(5)), T(53, Y(5) + 4.5, '5', 'end'), L(57, Y(-5), 62, Y(-5)), T(53, Y(-5) + 4.5, '−5', 'end'), T(53, 119.5, '0', 'end'),
    P(range(0, 8, 0.1).map((v) => [X(v), Y(5 * Math.sin((2 * Math.PI * v) / 4))]), BOLD),
    T(70, 26, 'Displacement (cm)', 'start'), T(212, 212, 'Distance (m)'),
  ].join(''), 390, 225);
}
{ // Object in front of a converging lens (2.5 px per cm)
  add('phy-converging-lens.svg', [
    L(15, 115, 365, 115), PATH('M150,52 Q168,115 150,178 Q132,115 150,52', 'fill="#eee"'),
    A(75, 115, 75, 72), T(75, 62, 'object'),
    DOT(100, 115), T(100, 104, 'F'), DOT(200, 115), T(200, 104, 'F'),
    A(112, 198, 76, 198), A(112, 198, 149, 198), T(112, 216, '30 cm'),
    A(175, 198, 151, 198), A(175, 198, 199, 198), T(175, 216, '20 cm'),
    L(75, 122, 75, 204, true), L(150, 182, 150, 204, true), L(200, 122, 200, 204, true),
    T(150, 38, 'converging lens'),
  ].join(''), 380, 228);
}
{ // Ray through a rectangular glass block
  add('phy-glass-block.svg', [
    R(90, 80, 200, 80, 'fill="#eee"'), T(300, 124, 'glass', 'start'), T(300, 60, 'air', 'start'),
    AM(89.4, 45, 150, 80), AM(150, 80, 196.2, 160), AM(196.2, 160, 256.8, 195, 0.6),
    L(150, 30, 150, 130, true), L(196.2, 115, 196.2, 205, true),
    ARC(150, 80, 26, -150, -90), T(127, 50, '60°'), ARC(150, 80, 44, 60, 90), T(168, 142, '30°'),
  ].join(''), 370, 220);
}
{ // Heating curve of a solid
  const g = graph({ kx: 0.56, ky: 1.15, xmax: 500, ymax: 110, xt: range(100, 500, 100), yt: [20, 40, 60, 80, 100], xl: 'Time (s)', yl: 'Temperature (°C)', zero: false });
  add('phy-heating-curve.svg', g.s + T(g.X(0), 211, '0') + L(g.X(0), g.Y(80), g.X(100), g.Y(80), true) + L(g.X(100), g.Y(80), g.X(100), g.Y(0), true) + L(g.X(400), g.Y(80), g.X(400), g.Y(0), true) +
    P([[g.X(0), g.Y(20)], [g.X(100), g.Y(80)], [g.X(400), g.Y(80)], [g.X(500), g.Y(110)]], BOLD));
}
{ // Step-down transformer with a lamp
  add('phy-transformer.svg', [
    R(140, 50, 110, 120, 'fill="#e4e4e4"'), R(162, 72, 66, 76),
    ...range(84, 136, 8.6).map((y) => L(134, y, 168, y + 5)), P([[70, 84], [134, 84]]), P([[70, 141], [168, 141]]),
    C(66, 84, 4), C(66, 141, 4), T(52, 117, '240 V', 'middle'), T(52, 132, 'a.c.'),
    ...[85, 105, 125, 145].map((y) => L(222, y, 256, y + 5)), P([[256, 90], [330, 90], [330, 106]]), P([[256, 150], [330, 150], [330, 134]]),
    LAMP(330, 120), T(352, 124.5, 'lamp', 'start'),
    T(120, 192, '1000 turns'), T(262, 192, '50 turns'), T(195, 38, 'soft-iron core'),
  ].join(''), 400, 210);
}
{ // Capacitors: 2 μF and 4 μF in parallel, in series with 3 μF
  add('phy-capacitors.svg', [
    P([[50, 75], [90, 75]]), L(90, 50, 90, 100), L(90, 50, 190, 50), L(90, 100, 190, 100), L(190, 50, 190, 100),
    P([[190, 75], [325, 75], [325, 170], [50, 170], [50, 75]]),
    CAPH(140, 50), T(140, 28, '2 μF'), CAPH(140, 100), T(140, 130, '4 μF'), CAPH(255, 75), T(255, 53, '3 μF'),
    CELLH(188, 170), T(188, 200, '12 V'),
  ].join(''), 370, 215);
}
{ // Radioactive decay curve
  const g = graph({ kx: 13.5, ky: 0.16, xmax: 20, ymax: 800, xt: [5, 10, 15, 20], yt: [200, 400, 600, 800], xl: 'Time (days)', yl: 'Activity (counts per minute)' });
  add('phy-decay-curve.svg', g.s + L(g.X(0), g.Y(400), g.X(5), g.Y(400), true) + L(g.X(5), g.Y(400), g.X(5), g.Y(0), true) + L(g.X(0), g.Y(200), g.X(10), g.Y(200), true) + L(g.X(10), g.Y(200), g.X(10), g.Y(0), true) +
    P(range(0, 20, 0.5).map((t) => [g.X(t), g.Y(800 * 2 ** (-t / 5))]), BOLD));
}
{ // Hydraulic press
  add('phy-hydraulic-press.svg', [
    POLY([[60, 100], [90, 100], [90, 150], [220, 150], [220, 100], [320, 100], [320, 185], [60, 185]], GREY),
    P([[60, 50], [60, 185], [320, 185], [320, 50]]), P([[90, 50], [90, 150], [220, 150], [220, 50]]),
    R(60, 92, 30, 9, 'fill="#555"'), R(220, 92, 100, 9, 'fill="#555"'),
    A(75, 40, 75, 89), T(75, 32, '40 N'), R(240, 58, 60, 34), T(270, 80, 'load'),
    T(75, 205, '0.01 m²'), T(270, 205, '0.50 m²'), T(150, 174, 'oil'),
    T(190, 225, 'Areas of the pistons are shown below each one'),
  ].join(''), 380, 235);
}
{ // Force–extension graph of a spring
  const g = graph({ kx: 2600, ky: 6.3, xmax: 0.1, ymax: 20, xt: [[0.02, '0.02'], [0.04, '0.04'], [0.06, '0.06'], [0.08, '0.08'], [0.1, '0.10']], yt: [5, 10, 15, 20], xl: 'Extension (m)', yl: 'Force (N)' });
  add('phy-spring-graph.svg', g.s + L(g.X(0), g.Y(20), g.X(0.1), g.Y(20), true) + L(g.X(0.1), g.Y(20), g.X(0.1), g.Y(0), true) + L(g.X(0), g.Y(0), g.X(0.1), g.Y(20)).replace('/>', ` ${BOLD}/>`));
}
{ // AND gate followed by a NOT gate
  add('phy-logic-gates.svg', [
    L(40, 80, 110, 80), L(40, 120, 110, 120), T(30, 84.5, 'A'), T(30, 124.5, 'B'),
    PATH('M110,60 L150,60 A40,40 0 0 1 150,140 L110,140 Z', 'fill="#fff"'),
    L(190, 100, 235, 100), POLY([[235, 78], [235, 122], [273, 100]]), C(279, 100, 6), L(285, 100, 335, 100), T(346, 104.5, 'X'),
  ].join(''), 370, 190);
}
{ // Photoelectric effect: maximum kinetic energy against frequency
  const g = graph({ kx: 23, ky: 31, xmax: 12, ymax: 4, xt: range(1, 12, 1), yt: [1, 2, 3, 4], xl: 'Frequency (× 10¹⁴ Hz)', yl: 'Maximum kinetic energy of electrons (× 10⁻¹⁹ J)' });
  add('phy-photoelectric.svg', g.s + L(g.X(5), g.Y(0), g.X(11), g.Y(3.96)).replace('/>', ` ${BOLD}/>`) + DOT(g.X(5), g.Y(0), 3.5), 390, 240);
}

// ───────────── Chemistry ─────────────

{ // Fractional distillation
  const n = [-0.362 * 9, 0.932 * 9];
  add('chem-fractional-distillation.svg', [
    PATH('M52,205 A34,34 0 0 0 108,205 Z', GREY), C(80, 190, 34, 'fill="none"'), R(70, 132, 20, 28, 'fill="#fff" stroke="none"'), L(70, 158, 70, 132), L(90, 158, 90, 132),
    R(66, 56, 28, 76), ...[86, 98, 110, 122].flatMap((y) => [C(74, y, 3.2), C(86, y - 6, 3.2)]),
    L(80, 18, 80, 62), C(80, 64, 3.5, 'fill="#111"'), T(92, 24, 'thermometer', 'start'),
    L(94, 70, 300, 150), POLY([[145.5 + n[0], 90 + n[1]], [258.8 + n[0], 134 + n[1]], [258.8 - n[0], 134 - n[1]], [145.5 - n[0], 90 - n[1]]], 'fill="#eee"'), L(145.5, 90, 258.8, 134),
    A(236, 176, 246, 141), T(226, 192, 'water in'), A(151, 81, 151, 52), T(151, 44, 'water out'),
    P([[283, 160], [283, 222], [335, 222], [335, 160]]), R(284, 198, 50, 23, GREY), T(309, 240, 'distillate'),
    A(80, 258, 80, 232), T(96, 256, 'heat', 'start'),
    T(36, 100, 'P'), L(44, 96, 64, 96), T(215, 92, 'Q'), L(212, 97, 205, 108),
  ].join(''), 400, 268);
}
{ // Filtration
  add('chem-filtration.svg', [
    POLY([[166, 100], [194, 100], [183, 118], [177, 118]], 'fill="#777" stroke="none"'),
    L(130, 50, 176, 120), L(230, 50, 184, 120), L(176, 120, 176, 152), L(184, 120, 184, 152), L(130, 50, 230, 50),
    L(137, 54, 178, 116, true), L(223, 54, 182, 116, true), L(146, 68, 214, 68),
    P([[130, 160], [130, 222], [230, 222], [230, 160]]), R(131, 195, 98, 26, GREY), L(180, 160, 180, 170), L(180, 176, 180, 184),
    T(70, 108, 'X'), L(80, 104, 170, 108), T(288, 212, 'Y'), L(278, 208, 222, 208),
    T(292, 74, 'filter paper', 'start'), L(288, 70, 222, 62), T(60, 62, 'mixture', 'end'), L(64, 58, 160, 62),
  ].join(''), 380, 240);
}
{ // Paper chromatogram (13 px per cm)
  const y = (cm) => 190 - cm * 13;
  const spot = (x, cm) => `<ellipse cx="${x}" cy="${y(cm)}" rx="9" ry="6" fill="#555" stroke="none"/>`;
  add('chem-chromatogram.svg', [
    R(110, 30, 200, 190), L(110, y(0), 310, y(0)), L(110, y(10), 310, y(10), true),
    L(80, y(0), 80, y(10)), ...range(0, 10, 1).map((cm) => L(74, y(cm), 80, y(cm))), ...range(0, 10, 2).map((cm) => T(68, y(cm) + 4.5, String(cm), 'end')), T(70, 46, 'cm'),
    ...[['A', 145], ['B', 190], ['C', 235], ['M', 280]].map(([name, x]) => T(x, 210, name) + `<circle cx="${x}" cy="${y(0)}" r="2" fill="#111" stroke="none"/>`),
    spot(145, 5), spot(190, 8), spot(235, 2), spot(280, 5), spot(280, 2),
    T(318, y(10) + 4, 'solvent front', 'start'), T(318, y(0) + 4, 'start line', 'start'),
  ].join(''), 410, 235);
}
{ // Solubility curve
  const g = graph({ kx: 3.4, ky: 0.64, xmax: 80, ymax: 200, xt: [20, 40, 60, 80], yt: range(20, 200, 20).map((v) => [v, v % 40 === 0 ? String(v) : '']), xl: 'Temperature (°C)', yl: 'Solubility (g per 100 g of water)', grid: true });
  const pts = [[0, 20], [20, 40], [40, 80], [60, 140], [80, 200]].map(([x, y]) => [g.X(x), g.Y(y)]);
  add('chem-solubility-curve.svg', g.s + SMOOTH(pts, BOLD) + pts.map(([x, y]) => DOT(x, y, 3.2)).join('') + T(g.X(62), g.Y(170), 'X', 'end'), 390, 245);
}
{ // Energy profile, exothermic
  const Y = (v) => 195 - v * 0.75;
  add('chem-energy-profile.svg', [
    A(62, 195, 350, 195), A(62, 195, 62, 30), T(32, 20, 'Energy (kJ)', 'start'), T(205, 220, 'Reaction path'),
    ...[40, 100, 180].map((v) => L(57, Y(v), 62, Y(v)) + T(53, Y(v) + 4.5, String(v), 'end')),
    L(62, Y(180), 195, Y(180), true), L(62, Y(40), 255, Y(40), true),
    PATH(`M75,${Y(100)} L135,${Y(100)} C170,${Y(100)} 170,${Y(180)} 195,${Y(180)} C222,${Y(180)} 222,${Y(40)} 255,${Y(40)} L325,${Y(40)}`, BOLD),
    T(105, Y(100) - 8, 'reactants'), T(292, Y(40) - 8, 'products'),
  ].join(''), 380, 232);
}
{ // Energy profile with and without a catalyst, endothermic
  const Y = (v) => 200 - v * 0.75;
  add('chem-energy-catalyst.svg', [
    A(62, 200, 350, 200), A(62, 200, 62, 26), T(32, 16, 'Energy (kJ)', 'start'), T(205, 225, 'Reaction path'),
    ...[50, 120, 160, 200].map((v) => L(57, Y(v), 62, Y(v)) + T(53, Y(v) + 4.5, String(v), 'end')),
    L(62, Y(200), 195, Y(200), true), L(62, Y(160), 195, Y(160), true), L(62, Y(120), 255, Y(120), true),
    PATH(`M75,${Y(50)} L135,${Y(50)} C170,${Y(50)} 170,${Y(200)} 195,${Y(200)} C222,${Y(200)} 222,${Y(120)} 255,${Y(120)} L325,${Y(120)}`, BOLD),
    PATH(`M135,${Y(50)} C170,${Y(50)} 170,${Y(160)} 195,${Y(160)} C222,${Y(160)} 222,${Y(120)} 255,${Y(120)}`, BOLD),
    T(105, Y(50) - 8, 'reactants'), T(292, Y(120) - 8, 'products'), T(210, Y(200) - 6, 'I', 'start'), T(195, Y(160) + 17, 'II'),
  ].join(''), 380, 236);
}
{ // Volume of gas against time for two experiments
  const g = graph({ kx: 2.3, ky: 1.8, xmax: 120, ymax: 70, xt: range(20, 120, 20), yt: [20, 40, 60], xl: 'Time (s)', yl: 'Volume of gas (cm³)' });
  const curve = (tau) => P(range(0, 120, 2).map((t) => [g.X(t), g.Y(60 * (1 - Math.exp(-t / tau)))]), BOLD);
  add('chem-rate-curves.svg', g.s + L(g.X(0), g.Y(60), g.X(120), g.Y(60), true) + curve(26) + curve(9) + T(g.X(36), g.Y(31), 'I', 'start') + T(g.X(9), g.Y(53), 'II', 'end'));
}
{ // Electrolysis of dilute tetraoxosulphate(VI) acid
  add('chem-electrolysis.svg', [
    R(111, 118, 158, 91, GREY), P([[110, 90], [110, 210], [270, 210], [270, 90]]),
    R(150, 70, 11, 115, 'fill="#888"'), R(220, 70, 11, 115, 'fill="#888"'),
    P([[155.5, 70], [155.5, 38], [225.5, 38], [225.5, 70]]), CELLH(190, 38), T(172, 28, '+'), T(208, 28, '−'),
    T(134, 150, 'X'), T(248, 150, 'Y'), T(190, 230, 'dilute H₂SO₄'), T(300, 84, 'platinum electrodes', 'start'), L(296, 80, 233, 92),
  ].join(''), 420, 242);
}
{ // Zinc–copper cell
  const bridge = 'M140,172 L140,96 L240,96 L240,172';
  add('chem-daniell-cell.svg', [
    R(61, 135, 98, 74, GREY), R(221, 135, 98, 74, GREY), P([[60, 115], [60, 210], [160, 210], [160, 115]]), P([[220, 115], [220, 210], [320, 210], [320, 115]]),
    PATH(bridge, 'stroke-width="12"'), PATH(bridge, 'stroke="#fff" stroke-width="8.5"'),
    R(90, 78, 13, 112, 'fill="#999"'), R(277, 78, 13, 112, 'fill="#999"'),
    P([[96.5, 78], [96.5, 38], [283.5, 38], [283.5, 78]]), C(190, 38, 14), T(190, 42.5, 'V'),
    T(74, 100, 'Zn'), T(307, 100, 'Cu'), T(110, 228, 'ZnSO₄(aq)'), T(270, 228, 'CuSO₄(aq)'), T(190, 82, 'salt bridge'),
  ].join(''), 380, 240);
}
{ // pH curve: sodium hydroxide run into hydrochloric acid
  const g = graph({ kx: 6.8, ky: 9, xmax: 40, ymax: 14, xt: [10, 20, 30, 40], yt: range(2, 14, 2), xl: 'Volume of NaOH added (cm³)', yl: 'pH' });
  const pH = (v) => {
    const excess = (2.5 - 0.125 * v) / (25 + v);
    if (Math.abs(excess) < 1e-9) return 7;
    return excess > 0 ? -Math.log10(excess) : 14 + Math.log10(-excess);
  };
  add('chem-ph-curve.svg', g.s + L(g.X(20), g.Y(0), g.X(20), g.Y(14), true) + P([...range(0, 19.9, 0.1), 19.99, 20, 20.01, ...range(20.1, 40, 0.1)].map((v) => [g.X(v), g.Y(pH(v))]), BOLD));
}
{ // Three ways of collecting a gas
  add('chem-gas-collection.svg', [
    P([[45, 150], [45, 45], [95, 45], [95, 150]]), P([[15, 185], [70, 185], [70, 80]]), HEAD(70, 80, -90), T(70, 212, 'I'),
    P([[170, 45], [170, 150], [220, 150], [220, 45]]), P([[140, 22], [195, 22], [195, 120]]), HEAD(195, 120, 90), T(195, 212, 'II'),
    R(291, 135, 118, 49, GREY), R(331, 90, 38, 75, GREY), P([[290, 118], [290, 185], [410, 185], [410, 118]]), P([[330, 166], [330, 50], [370, 50], [370, 166]]),
    P([[262, 88], [308, 88], [308, 176], [350, 176], [350, 152]]), C(350, 138, 2.5), C(346, 122, 2.5), C(353, 108, 2.5), T(416, 150, 'water', 'start'), L(413, 146, 400, 150), T(350, 212, 'III'),
    T(16, 176, 'gas', 'start'), T(140, 14, 'gas', 'start'), T(262, 80, 'gas', 'start'),
  ].join(''), 460, 225);
}
{ // Four sketch graphs
  const box = (x, name, line) => A(x, 150, x + 82, 150) + A(x, 150, x, 58) + line + T(x + 38, 180, name);
  add('chem-gas-law-sketches.svg', [
    box(30, 'I', PATH('M38,70 C42,118 66,138 104,142', BOLD)),
    box(140, 'II', L(140, 150, 212, 78).replace('/>', ` ${BOLD}/>`)),
    box(250, 'III', L(250, 105, 325, 105).replace('/>', ` ${BOLD}/>`)),
    box(360, 'IV', L(360, 125, 432, 80).replace('/>', ` ${BOLD}/>`)),
  ].join(''), 470, 200);
}
{ // Electron arrangement of an atom
  const ring = (r, count, start = -90) => C(190, 118, r, 'fill="none"') + range(0, count - 1, 1).map((i) => DOT(...polar(190, 118, r, start + (360 / count) * i), 4.2)).join('');
  add('chem-atom-shells.svg', [ring(92, 7), ring(68, 8, -67.5), ring(44, 2), C(190, 118, 24, 'fill="#eee"'), T(190, 114, '17 p'), T(190, 129, '18 n')].join(''), 380, 236);
}
{ // Part of the Periodic Table
  const x = (group) => 84 + group * 38, y = (period) => 56 + (period - 2) * 38;
  const cells = { '2-3': 'L', '2-5': 'M', '2-7': 'X', '3-0': 'Q', '3-1': 'R', '3-6': 'T' };
  add('chem-periodic-table.svg', [
    ...['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', '0'].map((name, i) => T(x(i) + 19, 46, name)), T(84 + 152, 24, 'Group'),
    ...[2, 3].flatMap((period) => [T(76, y(period) + 24, `Period ${period}`, 'end'), ...range(0, 7, 1).map((g) => R(x(g), y(period), 38, 38) + (cells[`${period}-${g}`] ? T(x(g) + 19, y(period) + 24, cells[`${period}-${g}`], 'middle', 'font-size="15" font-weight="700"') : ''))]),
    T(210, 160, 'The letters are not the usual symbols of the elements.'),
  ].join(''), 410, 175);
}
// A chain of groups joined by single (1) or double (2) bonds.
const chain = (x, y, groups, bonds) => {
  const half = (g) => g.length * 4.6 + 5;
  return groups.map((g, i) => {
    const gx = x + i * 54;
    let s = T(gx, y, g);
    if (i < groups.length - 1) {
      const [x1, x2] = [gx + half(g), gx + 54 - half(groups[i + 1])];
      s += bonds[i] === 2 ? L(x1, y - 7, x2, y - 7) + L(x1, y - 2, x2, y - 2) : L(x1, y - 4.5, x2, y - 4.5);
    }
    return s;
  }).join('');
};
add('chem-organic-structures.svg', [
  chain(40, 50, ['CH₃', 'CH₂', 'CH₂', 'CH₃'], [1, 1, 1]), T(121, 110, 'I'),
  chain(275, 50, ['CH₃', 'CH', 'CH₃'], [1, 1]), L(329, 56, 329, 72), T(329, 88, 'CH₃'), T(329, 110, 'II'),
  chain(40, 160, ['CH₃', 'CH', 'CH', 'CH₃'], [1, 2, 1]), T(121, 195, 'III'),
  chain(275, 160, ['CH₃', 'CH₂', 'CH₂', 'OH'], [1, 1, 1]), T(356, 195, 'IV'),
].join(''), 470, 212);
add('chem-ester.svg', [chain(60, 95, ['CH₃', 'C', 'O', 'CH₂', 'CH₃'], [1, 1, 1, 1]), L(111, 80, 111, 60), L(117, 80, 117, 60), T(114, 52, 'O')].join(''), 340, 130);
{ // Blast furnace
  add('chem-blast-furnace.svg', [
    POLY([[134.5, 197], [225.5, 197], [220, 215], [140, 215]], 'fill="#777" stroke="none"'), POLY([[130.5, 184], [229.5, 184], [225.5, 197], [134.5, 197]], GREY),
    POLY([[150, 45], [210, 45], [240, 150], [220, 215], [140, 215], [120, 150]], 'fill="none"'),
    A(180, 12, 180, 42), T(192, 22, 'iron ore, coke and limestone', 'start'),
    A(70, 160, 121, 160), T(66, 164.5, 'hot air', 'end'), A(290, 160, 239, 160), T(294, 164.5, 'hot air', 'start'),
    L(132, 190, 88, 190), T(78, 194.5, 'X'), L(223, 207, 268, 207), T(279, 211.5, 'Y'),
  ].join(''), 380, 235);
}
{ // pH scale with five solutions
  const x = (pH) => 42 + pH * 24;
  add('chem-ph-scale.svg', [
    R(x(0), 85, 336, 22, 'fill="#eee"'), ...range(0, 14, 1).map((v) => L(x(v), 107, x(v), 113) + T(x(v), 128, String(v))), T(210, 150, 'pH'),
    ...[['P', 1], ['Q', 5], ['R', 7], ['S', 9], ['T', 13]].map(([name, v]) => A(x(v), 50, x(v), 83) + T(x(v), 40, name, 'middle', 'font-size="15" font-weight="700"')),
  ].join(''), 420, 165);
}
{ // Concentration against time for a reversible reaction
  add('chem-equilibrium.svg', [
    A(62, 195, 350, 195), A(62, 195, 62, 40), T(32, 28, 'Concentration', 'start'), T(205, 232, 'Time'), T(54, 211, '0', 'end'),
    ...[['t₁', 122], ['t₂', 226], ['t₃', 296]].map(([name, x]) => L(x, 195, x, 200) + T(x, 214, name)), L(226, 195, 226, 60, true),
    PATH('M62,70 C120,140 160,145 226,145 L330,145', BOLD), PATH('M62,195 C110,125 160,120 226,120 L330,120', BOLD),
    T(336, 149, 'reactant', 'start'), T(336, 117, 'product', 'start'),
  ].join(''), 400, 240);
}
{ // Radiations passing between charged plates
  add('chem-radiation-deflection.svg', [
    R(25, 95, 50, 30, 'fill="#ddd"'), T(50, 142, 'source'), R(150, 38, 150, 9, 'fill="#555"'), R(150, 172, 150, 9, 'fill="#555"'),
    T(225, 30, '+  +  +  +  +'), T(225, 198, '−  −  −  −  −'),
    L(75, 110, 150, 110), A(150, 110, 340, 110), PATH('M150,110 Q240,110 336,138'), HEAD(336, 138, 16), PATH('M150,110 Q215,110 326,62'), HEAD(326, 62, -23),
    T(350, 144, 'X', 'start'), T(350, 114.5, 'Y', 'start'), T(338, 60, 'Z', 'start'),
  ].join(''), 380, 215);
}

for (const [name, svg] of Object.entries(D)) fs.writeFileSync(path.join(out, name), svg);
console.log(`${Object.keys(D).length} diagrams written to ${out}`);
