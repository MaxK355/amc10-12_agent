// Turns a tutor's structured description of a figure into an SVG image.
// The tutor cannot see the image, so problems with the description are reported in words:
// a DiagramError for what it must fix, warnings for what may look wrong, and the computed
// coordinates of every named point so that it can reason about the figure it described.

const DEG = Math.PI / 180;
const MAX_ELEMENTS = 40;
const WIDTH = 560; // px
const MAX_HEIGHT = 460; // px
const LABEL_GAP = 18; // px: two labels closer than this are hard to tell apart

export class DiagramError extends Error {
  constructor(message) {
    super(message);
    this.name = "DiagramError";
  }
}

const num = (v, what) => {
  if (typeof v !== "number" || !Number.isFinite(v)) throw new DiagramError(`${what} must be a number.`);
  return v;
};
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const round = (n) => (Math.abs(n) < 1e-9 ? 0 : +n.toFixed(2)); // no negative zero
const plain = (text) => String(text ?? "").replace(/\$+/g, "").trim().slice(0, 40);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]);

/** Where two lines AB and CD meet, or null when they are parallel. */
function lineIntersection(a, b, c, d) {
  const den = (a.x - b.x) * (c.y - d.y) - (a.y - b.y) * (c.x - d.x);
  if (Math.abs(den) < 1e-9) return null;
  return {
    x: ((a.x * b.y - a.y * b.x) * (c.x - d.x) - (a.x - b.x) * (c.x * d.y - c.y * d.x)) / den,
    y: ((a.x * b.y - a.y * b.x) * (c.y - d.y) - (a.y - b.y) * (c.x * d.y - c.y * d.x)) / den,
  };
}

/** Centre of the circle through three points, or null when they are collinear. */
function circumcenter(p1, p2, p3) {
  const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  const shift = (m, a, b) => ({ x: m.x - (b.y - a.y), y: m.y + (b.x - a.x) }); // a point on the perpendicular bisector
  const [a, b] = [mid(p1, p2), mid(p2, p3)];
  return lineIntersection(a, shift(a, p1, p2), b, shift(b, p2, p3));
}

export const HELPER_TYPES = ["triangle", "regular_polygon", "parallel_lines", "tangents", "midpoint", "foot", "intersection"];
export const ELEMENT_TYPES = [
  "point", "segment", "line", "polygon", "circle", "arc", "angle", "label", "axes", "shade", ...HELPER_TYPES,
];

/** Element reference for the tutor: one line per element type. */
export const DIAGRAM_REFERENCE = `Each element is {"type": "...", ...fields}. Points are named points. A helper creates named points, so list it before the elements that use them.
Elements:
- point {name, x, y}: defines a named point; a dot and its name are drawn.
- segment {from, to, dashed?, label?, length?}: joins two named points. label (or length) is written beside the middle of the segment, clear of the line: use it for a side length.
- line {from, to, dashed?}: the straight line through two named points, extended past both.
- polygon {points: [names], fill?, dashed?, labels?}: closed polygon through named points. labels like {"AB": "7", "BC": "24"} writes each value beside that side (name the side by its two points). Use it for the side lengths; do not put length labels at a vertex.
- circle {center, radius | through: [3 names], fill?, dashed?}: center is a named point.
- arc {center, from, to}: arc centred at a named point from one named point to another.
- angle {points: [A, B, C], label?, right?}: marks the angle with its vertex at B. right draws a square mark.
- label {text, at, dx?, dy?}: extra text at a named point, shifted by dx, dy pixels. Points are already labelled with their names, so never add a label repeating a point's own name.
- axes {xmin?, xmax?, ymin?, ymax?, grid?}: coordinate plane, default -5 to 5. List it before anything drawn on it.
- shade {polygon: [names]} or {circle: name}: fills a region with colour.
Helpers (they create points from measures):
- triangle {names?: [A, B, C], angles?: {A, B, C} in degrees, sides?: {a, b, c}, right_at?: "C"}: give two angles, or one angle and right_at, or all three sides. One side sets the scale (default 4). a is the side opposite A. C sits above AB.
- regular_polygon {sides, radius?, center?: {x, y}, start_angle?, names?}: vertices are named clockwise from the top.
- parallel_lines {separation?, angle?, length?, second?, names?}: two horizontal parallel lines cut by a transversal at the given angle (default 60). Names default to [A, B, C, D]: A and B on the lower line, C above B, D above A.
- tangents {radius, point: {x, y}, names?: [T, U], center?: name, external?: name}: the two tangents from an outside point to a circle centred at the origin.
- midpoint {name, of: [A, B]}.
- foot {name, from: P, to: [A, B]}: the foot of the perpendicular from P to the line AB.
- intersection {name, lines: [[A, B], [C, D]]}: where two lines meet.`;

/**
 * Builds the diagram. Returns { svg, warnings, points, summary }; throws DiagramError when the
 * description cannot be drawn.
 */
export function renderDiagram(spec) {
  const elements = spec?.elements;
  if (!Array.isArray(elements) || !elements.length) throw new DiagramError("Pass an 'elements' array with at least one element.");
  if (elements.length > MAX_ELEMENTS) throw new DiagramError(`At most ${MAX_ELEMENTS} elements.`);

  const points = new Map();
  const shapes = [];
  const warnings = [];
  const drawn = [];

  const definePoint = (name, x, y) => {
    const key = String(name);
    if (!/^[A-Za-z][A-Za-z0-9]{0,2}$/.test(key)) throw new DiagramError(`Point name '${key}' must be 1-3 letters or digits.`);
    points.set(key, { x, y });
    return points.get(key);
  };
  /** Resolves a named point, or a literal {x, y}. */
  const get = (ref, what) => {
    if (Array.isArray(ref) && ref.length === 2) ref = { x: ref[0], y: ref[1] };
    if (typeof ref === "object" && ref !== null) {
      return { x: num(ref.x, `The x of a point used by ${what}`), y: num(ref.y, `The y of a point used by ${what}`) };
    }
    const p = points.get(String(ref));
    if (!p) throw new DiagramError(`Point '${ref}' used by ${what} is not defined. Define it first with a point element or a helper.`);
    return p;
  };
  const pair = (list, what) => {
    if (!Array.isArray(list) || list.length !== 2) throw new DiagramError(`${what} needs exactly two named points.`);
    return list.map((n) => get(n, what));
  };

  const helpers = {
    triangle(e) {
      const names = e.names ?? ["A", "B", "C"];
      if (names.length !== 3) throw new DiagramError("triangle names must list three names, e.g. [A, B, C].");
      const angles = {};
      for (const k of ["A", "B", "C"]) if (e.angles?.[k] != null) angles[k] = num(e.angles[k], `Angle ${k}`);
      if (e.right_at && angles[e.right_at] == null) angles[e.right_at] = 90;
      const given = Object.keys(angles);
      for (const [k, v] of Object.entries(angles)) if (v <= 0 || v >= 180) throw new DiagramError(`Angle ${k} must be between 0 and 180 degrees.`);
      if (given.length === 2) {
        const third = ["A", "B", "C"].find((k) => angles[k] == null);
        angles[third] = 180 - given.reduce((s, k) => s + angles[k], 0);
        if (angles[third] <= 0) throw new DiagramError(`Angles ${given.join(" and ")} add up to ${round(given.reduce((s, k) => s + angles[k], 0))} degrees, so the third angle would not be positive and no such triangle exists.`);
      }
      const sides = {};
      for (const k of ["a", "b", "c"]) if (e.sides?.[k] != null) sides[k] = num(e.sides[k], `Side ${k}`);
      for (const [k, v] of Object.entries(sides)) if (v <= 0) throw new DiagramError(`Side ${k} must be positive.`);
      // A right triangle given by two sides: the third follows from Pythagoras.
      const missing = ["a", "b", "c"].find((k) => sides[k] == null);
      const hypotenuse = { A: "a", B: "b", C: "c" }[e.right_at];
      if (e.right_at && missing && Object.keys(sides).length === 2) {
        const legs = ["a", "b", "c"].filter((k) => k !== hypotenuse);
        sides[missing] = missing === hypotenuse ? Math.hypot(sides[legs[0]], sides[legs[1]])
          : Math.sqrt(sides[hypotenuse] ** 2 - sides[legs.find((k) => k !== missing)] ** 2);
        if (!(sides[missing] > 0)) throw new DiagramError("In a right triangle the hypotenuse is the longest side; check the side lengths.");
      }
      const allSides = ["a", "b", "c"].every((k) => sides[k] != null);
      if (!allSides && Object.keys(angles).length < 2) {
        throw new DiagramError("triangle needs two angles (or one angle and right_at), or all three sides a, b, c.");
      }
      if (!allSides) {
        // Law of sines: a side that is given sets the scale.
        const opposite = { a: "A", b: "B", c: "C" };
        const known = ["a", "b", "c"].find((k) => sides[k] != null);
        const scale = known ? sides[known] / Math.sin(angles[opposite[known]] * DEG) : 4 / Math.sin(angles.C * DEG);
        for (const k of ["a", "b", "c"]) sides[k] = scale * Math.sin(angles[opposite[k]] * DEG);
      }
      const { a, b, c } = sides;
      // Angles from the sides (law of cosines), so that they are known however the triangle was described.
      const cos = (adj1, adj2, opp) => Math.min(1, Math.max(-1, (adj1 * adj1 + adj2 * adj2 - opp * opp) / (2 * adj1 * adj2)));
      const measured = { A: Math.acos(cos(b, c, a)) / DEG, B: Math.acos(cos(a, c, b)) / DEG, C: Math.acos(cos(a, b, c)) / DEG };
      const x = (b * b + c * c - a * a) / (2 * c);
      const h2 = b * b - x * x;
      if (h2 <= 1e-9 * c * c) throw new DiagramError("These side lengths do not form a triangle: the two shorter sides cannot meet.");
      const h = Math.sqrt(h2);
      if (h < 0.02 * c) warnings.push(`Triangle ${names.join("")} is almost flat; check its angles and sides.`);
      definePoint(names[0], 0, 0);
      definePoint(names[1], c, 0);
      definePoint(names[2], x, h);
      shapes.push({ kind: "polygon", pts: names.map((n) => points.get(n)), fill: !!e.fill });
      return `triangle ${names.join("")}, ${names[0]} at the origin, ${names[2]} above ${names[0]}${names[1]}, with sides a=${round(a)}, b=${round(b)}, c=${round(c)} and angles ${names[0]}=${round(measured.A)}, ${names[1]}=${round(measured.B)}, ${names[2]}=${round(measured.C)} degrees`;
    },

    regular_polygon(e) {
      const sides = Math.round(num(e.sides, "regular_polygon sides"));
      if (sides < 3 || sides > 12) throw new DiagramError("regular_polygon sides must be between 3 and 12.");
      const radius = e.radius == null ? 2 : num(e.radius, "regular_polygon radius");
      if (radius <= 0) throw new DiagramError("regular_polygon radius must be positive.");
      const center = e.center ? { x: num(e.center.x, "center x"), y: num(e.center.y, "center y") } : { x: 0, y: 0 };
      const start = (e.start_angle == null ? 90 : num(e.start_angle, "start_angle")) * DEG;
      const names = e.names ?? "ABCDEFGHIJKL".slice(0, sides).split("");
      if (names.length !== sides) throw new DiagramError(`regular_polygon names must list exactly ${sides} names.`);
      const pts = names.map((n, i) => {
        const t = start - (i * 2 * Math.PI) / sides; // clockwise from the top
        return definePoint(n, center.x + radius * Math.cos(t), center.y + radius * Math.sin(t));
      });
      shapes.push({ kind: "polygon", pts, fill: !!e.fill });
      return `regular ${sides}-gon ${names.join("")}, ${names[0]} at the top, with circumradius ${round(radius)}`;
    },

    parallel_lines(e) {
      const h = (e.separation == null ? 2 : num(e.separation, "separation")) / 2;
      if (h <= 0) throw new DiagramError("separation must be positive.");
      const theta = (e.angle == null ? 60 : num(e.angle, "angle")) * DEG;
      if (theta <= 0 || theta >= Math.PI) throw new DiagramError("angle must be between 0 and 180 degrees.");
      const length = e.length == null ? 6 : num(e.length, "length");
      if (length <= 0) throw new DiagramError("length must be positive.");
      const w = Math.abs(Math.cos(theta)) < 1e-9 ? 0 : (2 * h) / Math.tan(theta);
      const single = e.second === false;
      const names = e.names ?? (single ? ["A", "C"] : ["A", "B", "C", "D"]);
      if (names.length !== (single ? 2 : 4)) throw new DiagramError(`parallel_lines names must list ${single ? 2 : 4} names.`);
      definePoint(names[0], -w / 2, -h); // A: lower line, left crossing
      definePoint(names[1], w / 2, -h); // B: lower line, right crossing
      definePoint(names[2], w / 2, h); // C: upper line, above B
      definePoint(names[3], -w / 2, h); // D: upper line, above A
      for (const y of [-h, h]) shapes.push({ kind: "segment", a: { x: -length / 2, y }, b: { x: length / 2, y } });
      const transversal = (p, q) => {
        const len = dist(p, q) || 1;
        const u = { x: (q.x - p.x) / len, y: (q.y - p.y) / len };
        shapes.push({ kind: "segment", a: { x: p.x - 1.2 * u.x, y: p.y - 1.2 * u.y }, b: { x: q.x + 1.2 * u.x, y: q.y + 1.2 * u.y } });
      };
      transversal(points.get(names[0]), points.get(names[2])); // A to C
      if (!single) transversal(points.get(names[1]), points.get(names[3])); // B to D
      return `two parallel lines ${round(2 * h)} apart, cut by ${single ? "a transversal through A and C" : "transversals through A and C and through B and D"} at ${round(theta / DEG)} degrees; A and B are on the lower line, C is above B, D is above A`;
    },

    tangents(e) {
      const radius = num(e.radius, "tangents radius");
      if (radius <= 0) throw new DiagramError("tangents radius must be positive.");
      const p = get(e.point ?? { x: 3, y: 0 }, "tangents");
      const d = Math.hypot(p.x, p.y);
      if (d <= radius) throw new DiagramError(`The point (${round(p.x)}, ${round(p.y)}) is not outside the circle of radius ${round(radius)}, so it has no tangent lines.`);
      const names = e.names ?? ["T", "U"];
      if (names.length !== 2) throw new DiagramError("tangents names must list two names.");
      const phi = Math.atan2(p.y, p.x);
      const alpha = Math.acos(radius / d);
      names.forEach((n, i) => {
        const t = phi + (i === 0 ? alpha : -alpha);
        const q = definePoint(n, radius * Math.cos(t), radius * Math.sin(t));
        shapes.push({ kind: "segment", a: p, b: q });
      });
      if (e.center) definePoint(e.center, 0, 0);
      if (e.external) definePoint(e.external, p.x, p.y);
      shapes.push({ kind: "circle", center: { x: 0, y: 0 }, radius, name: e.center, fill: !!e.fill });
      return `circle of radius ${round(radius)} centred at the origin, with tangent lines from (${round(p.x)}, ${round(p.y)}) touching it at ${names[0]} and ${names[1]}`;
    },

    midpoint(e) {
      const [a, b] = pair(e.of, "midpoint 'of'");
      definePoint(e.name, (a.x + b.x) / 2, (a.y + b.y) / 2);
      return `${e.name} is the midpoint of ${e.of.join("")}`;
    },

    foot(e) {
      const p = get(e.from, "foot 'from'");
      const [a, b] = pair(e.to, "foot 'to'");
      const dx = b.x - a.x, dy = b.y - a.y;
      const len2 = dx * dx + dy * dy;
      if (len2 < 1e-12) throw new DiagramError("foot: the two points of the line are the same.");
      const t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2;
      definePoint(e.name, a.x + t * dx, a.y + t * dy);
      return `${e.name} is the foot of the perpendicular from ${e.from} to the line ${e.to.join("")}`;
    },

    intersection(e) {
      if (!Array.isArray(e.lines) || e.lines.length !== 2) throw new DiagramError("intersection needs 'lines' with two pairs of named points.");
      const [[a, b], [c, d]] = e.lines.map((l) => pair(l, "intersection 'lines'"));
      const p = lineIntersection(a, b, c, d);
      if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) throw new DiagramError("intersection: the two lines are parallel, so they never meet.");
      definePoint(e.name, p.x, p.y);
      return `${e.name} is where the line ${e.lines[0].join("")} meets the line ${e.lines[1].join("")}`;
    },
  };

  for (const e of elements) {
    if (!e || typeof e !== "object" || typeof e.type !== "string") throw new DiagramError("Every element needs a 'type'.");
    if (!ELEMENT_TYPES.includes(e.type)) throw new DiagramError(`Unknown element type '${e.type}'.`);
    if (helpers[e.type]) {
      drawn.push(helpers[e.type](e));
      continue;
    }
    switch (e.type) {
      case "point": {
        if (e.x != null || e.y != null) definePoint(e.name, num(e.x, `The x of point ${e.name}`), num(e.y, `The y of point ${e.name}`));
        const p = get(e.name, "point");
        shapes.push({ kind: "point", p, name: String(e.name), label: e.label ?? e.name, show: e.show !== false });
        drawn.push(`point ${e.name} at (${round(p.x)}, ${round(p.y)})`);
        break;
      }
      case "segment": {
        const [a, b] = pair([e.from, e.to], "segment");
        if (dist(a, b) < 1e-9) throw new DiagramError("segment: the two ends are the same point.");
        shapes.push({ kind: "segment", a, b, dashed: !!e.dashed, label: e.length ?? e.label });
        drawn.push(`segment from ${e.from} to ${e.to} of length ${round(dist(a, b))}`);
        break;
      }
      case "line": {
        const [a, b] = pair([e.from, e.to], "line");
        const len = dist(a, b);
        if (len < 1e-9) throw new DiagramError("line: the two points are the same, so its direction is undefined.");
        const u = { x: (b.x - a.x) / len, y: (b.y - a.y) / len };
        const ext = (e.extend ?? 0.25) * len;
        shapes.push({ kind: "segment", a: { x: a.x - u.x * ext, y: a.y - u.y * ext }, b: { x: b.x + u.x * ext, y: b.y + u.y * ext }, dashed: !!e.dashed });
        drawn.push(`line through ${e.from} and ${e.to}`);
        break;
      }
      case "polygon": {
        if (!Array.isArray(e.points) || e.points.length < 3) throw new DiagramError("polygon needs at least three named points.");
        const pts = e.points.map((n) => get(n, "polygon"));
        // Side labels: keys name the side by its two points, e.g. "AB".
        const edgeLabels = [];
        for (const [edge, text] of Object.entries(e.labels ?? {})) {
          const key = String(edge);
          let cut;
          for (let i = 1; i < key.length && cut === undefined; i++) if (points.has(key.slice(0, i)) && points.has(key.slice(i))) cut = i;
          if (cut === undefined) throw new DiagramError(`polygon labels: key '${edge}' must be a side written as its two point names, e.g. "AB".`);
          edgeLabels.push({ a: points.get(edge.slice(0, cut)), b: points.get(edge.slice(cut)), text });
        }
        shapes.push({ kind: "polygon", pts, fill: !!e.fill, dashed: !!e.dashed, edgeLabels });
        drawn.push(`polygon ${e.points.join("")}`);
        break;
      }
      case "circle": {
        const center = get(e.center ?? { x: 0, y: 0 }, "circle 'center'");
        let radius = e.radius == null ? null : num(e.radius, "circle radius");
        let c = center;
        if (radius == null) {
          if (!Array.isArray(e.through) || e.through.length !== 3) throw new DiagramError("circle needs a radius, or 'through' with three named points.");
          const [p1, p2, p3] = e.through.map((n) => get(n, "circle"));
          const k = circumcenter(p1, p2, p3);
          if (!k || !Number.isFinite(k.x)) throw new DiagramError("The three points are collinear, so no circle passes through them.");
          c = k;
          radius = dist(k, p1);
        }
        if (radius <= 0) throw new DiagramError("circle radius must be positive.");
        shapes.push({ kind: "circle", center: c, radius, name: typeof e.center === "string" ? e.center : null, fill: !!e.fill, dashed: !!e.dashed });
        drawn.push(`circle centred at (${round(c.x)}, ${round(c.y)}) with radius ${round(radius)}`);
        break;
      }
      case "arc": {
        const center = get(e.center, "arc 'center'");
        const [from, to] = pair([e.from, e.to], "arc");
        const radius = e.radius == null ? dist(center, from) : num(e.radius, "arc radius");
        if (radius <= 0) throw new DiagramError("arc radius must be positive.");
        shapes.push({ kind: "arc", center, from, to, radius });
        drawn.push(`arc centred at ${e.center} from ${e.from} to ${e.to}`);
        break;
      }
      case "angle": {
        if (!Array.isArray(e.points) || e.points.length !== 3) throw new DiagramError("angle needs 'points' with three named points [A, B, C]; the vertex is B.");
        const [a, b, c] = e.points.map((n) => get(n, "angle"));
        const cross = (a.x - b.x) * (c.y - b.y) - (a.y - b.y) * (c.x - b.x);
        if (!e.right && Math.abs(cross) < 1e-9) throw new DiagramError(`The three points of angle ${e.points.join("")} lie on one line, so there is no angle to mark.`);
        if (!e.right && Math.abs(cross) < 0.05 * dist(a, b) * dist(b, c)) warnings.push(`Angle ${e.points.join("")} is very thin and may be hard to see.`);
        shapes.push({ kind: "angle", a, b, c, radius: e.radius ?? 0.5, label: e.label, right: !!e.right });
        drawn.push(`angle mark at ${e.points[1]}`);
        break;
      }
      case "label": {
        if (plain(e.text) === "") throw new DiagramError("label needs 'text'.");
        shapes.push({ kind: "label", p: get(e.at ?? { x: 0, y: 0 }, "label 'at'"), text: e.text, dx: e.dx ?? 0, dy: e.dy ?? 0 });
        break;
      }
      case "axes": {
        const box = { xmin: e.xmin ?? -5, xmax: e.xmax ?? 5, ymin: e.ymin ?? -5, ymax: e.ymax ?? 5 };
        for (const k of Object.keys(box)) num(box[k], `axes ${k}`);
        if (box.xmax <= box.xmin || box.ymax <= box.ymin) throw new DiagramError("axes: each maximum must be greater than its minimum.");
        if (shapes.some((s) => s.kind === "axes")) throw new DiagramError("Only one axes element is allowed.");
        shapes.push({ kind: "axes", box, grid: !!e.grid });
        drawn.push(`coordinate axes from ${box.xmin} to ${box.xmax} and from ${box.ymin} to ${box.ymax}`);
        break;
      }
      case "shade": {
        if (Array.isArray(e.polygon)) {
          if (e.polygon.length < 3) throw new DiagramError("shade polygon needs at least three named points.");
          shapes.push({ kind: "polygon", pts: e.polygon.map((n) => get(n, "shade")), fill: true, shadeOnly: true });
        } else if (e.circle) {
          const c = shapes.find((s) => s.kind === "circle" && s.name === e.circle);
          if (!c) throw new DiagramError(`shade: no circle is centred at '${e.circle}'. Draw the circle first, naming its centre.`);
          shapes.push({ kind: "circle", center: c.center, radius: c.radius, fill: true, shadeOnly: true });
        } else throw new DiagramError("shade needs 'polygon' or 'circle'.");
        break;
      }
      default:
        throw new DiagramError(`Unknown element type '${e.type}'.`);
    }
  }
  if (!shapes.length) throw new DiagramError("Nothing to draw: add a point, a line, a polygon, a circle or a helper.");

  // Points created by a helper are vertices too: give each one a dot and its name unless it already has them.
  const labelled = new Set(shapes.filter((s) => s.kind === "point").map((s) => s.name));
  for (const [name, p] of points) if (!labelled.has(name)) shapes.push({ kind: "point", p, name, label: name, show: false, auto: true });

  // ---- Frame: fit every shape, with equal scale on both axes.
  const axes = shapes.find((s) => s.kind === "axes");
  const xs = [], ys = [];
  const add = (x, y) => { xs.push(x); ys.push(y); };
  for (const s of shapes) {
    if (s.kind === "axes") { add(s.box.xmin, s.box.ymin); add(s.box.xmax, s.box.ymax); }
    if (s.kind === "segment") { add(s.a.x, s.a.y); add(s.b.x, s.b.y); }
    if (s.kind === "polygon") s.pts.forEach((p) => add(p.x, p.y));
    if (s.kind === "circle") { add(s.center.x - s.radius, s.center.y - s.radius); add(s.center.x + s.radius, s.center.y + s.radius); }
    if (s.kind === "arc") { add(s.from.x, s.from.y); add(s.to.x, s.to.y); }
    if (s.kind === "angle") { add(s.a.x, s.a.y); add(s.c.x, s.c.y); }
    if (s.kind === "point") add(s.p.x, s.p.y);
  }
  if (axes) {
    const outside = [...points.values()].filter((p) => p.x < axes.box.xmin - 1e-9 || p.x > axes.box.xmax + 1e-9 || p.y < axes.box.ymin - 1e-9 || p.y > axes.box.ymax + 1e-9).length;
    if (outside) warnings.push(`${outside} point(s) lie outside the axes; widen the axes with xmin, xmax, ymin, ymax.`);
  }
  const spanX = Math.max(...xs) - Math.min(...xs), spanY = Math.max(...ys) - Math.min(...ys);
  const pad = Math.max(spanX * 0.12, spanY * 0.12, 0.4);
  const x0 = Math.min(...xs) - pad, y0 = Math.min(...ys) - pad;
  const width = Math.max(spanX, 1e-6) + 2 * pad, height = Math.max(spanY, 1e-6) + 2 * pad;
  let scale = WIDTH / width;
  if (height * scale > MAX_HEIGHT) scale = MAX_HEIGHT / height;
  const W = Math.round(width * scale), H = Math.round(height * scale);
  const X = (x) => +((x - x0) * scale).toFixed(1), Y = (y) => +(H - (y - y0) * scale).toFixed(1);

  // ---- Labels. A point is labelled away from the centre of the figure.
  const all = [...points.values()];
  const cx = all.length ? all.reduce((s, p) => s + p.x, 0) / all.length : 0;
  const cy = all.length ? all.reduce((s, p) => s + p.y, 0) / all.length : 0;
  const labels = [];
  const addLabel = (px, py, text, italic) => {
    const t = plain(text);
    if (!t) return;
    labels.push({ x: px, y: py, text: t, w: Math.max(12, t.length * 8.5), italic });
  };
  const away = (p, gap) => {
    let dx = p.x - cx, dy = p.y - cy;
    const len = Math.hypot(dx, dy);
    if (len < 1e-6) { dx = 0; dy = 1; } else { dx /= len; dy /= len; }
    return { x: X(p.x) + dx * gap, y: Y(p.y) - dy * gap };
  };
  /** Where a length label goes: beside the middle of a-b, offset perpendicular to it, on the side away from `from`. */
  const beside = (a, b, from, gap) => {
    const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2, len = dist(a, b) || 1;
    let nx = -(b.y - a.y) / len, ny = (b.x - a.x) / len;
    if ((mx - from.x) * nx + (my - from.y) * ny < 0) { nx = -nx; ny = -ny; }
    return { x: X(mx + (nx * gap) / scale), y: Y(my + (ny * gap) / scale) };
  };
  // A point is labelled automatically, so an explicit label element repeating that name at the same point replaces it instead of doubling it.
  const explicitPointNames = new Set();
  for (const e of elements) {
    if (e.type !== "label" || typeof e.at !== "string") continue;
    const pointEl = elements.find((x) => x.type === "point" && String(x.name) === e.at);
    const own = pointEl ? plain(pointEl.label ?? pointEl.name) : plain(e.at);
    if (plain(e.text) === own) explicitPointNames.add(e.at);
  }

  // ---- Drawing, back to front.
  const INK = "#1f2328", SOFT = "#8c959f", PALE = "rgba(9,105,218,0.16)";
  const dash = (s) => (s.dashed ? ' stroke-dasharray="6 5"' : "");
  const line = (a, b, extra) => `<line x1="${X(a.x)}" y1="${Y(a.y)}" x2="${X(b.x)}" y2="${Y(b.y)}"${extra}/>`;
  const seg = (s) => line(s.a, s.b, ` stroke="${INK}" stroke-width="2"${dash(s)}`);
  const poly = (s) => s.pts.map((p) => `${X(p.x)},${Y(p.y)}`).join(" ");
  const disc = (s, attrs) => `<circle cx="${X(s.center.x)}" cy="${Y(s.center.y)}" r="${(s.radius * scale).toFixed(1)}"${attrs}/>`;

  const parts = [];
  if (axes) {
    const b = axes.box;
    parts.push(`<rect x="${X(b.xmin)}" y="${Y(b.ymax)}" width="${((b.xmax - b.xmin) * scale).toFixed(1)}" height="${((b.ymax - b.ymin) * scale).toFixed(1)}" fill="#fff" stroke="${SOFT}"/>`);
    if (axes.grid) {
      for (let g = Math.ceil(b.xmin); g <= b.xmax; g++) parts.push(line({ x: g, y: b.ymin }, { x: g, y: b.ymax }, ' stroke="#eaeef2"'));
      for (let g = Math.ceil(b.ymin); g <= b.ymax; g++) parts.push(line({ x: b.xmin, y: g }, { x: b.xmax, y: g }, ' stroke="#eaeef2"'));
    }
    if (b.xmin <= 0 && 0 <= b.xmax) parts.push(line({ x: 0, y: b.ymin }, { x: 0, y: b.ymax }, ` stroke="${SOFT}"`));
    if (b.ymin <= 0 && 0 <= b.ymax) parts.push(line({ x: b.xmin, y: 0 }, { x: b.xmax, y: 0 }, ` stroke="${SOFT}"`));
  }
  for (const s of shapes) {
    if (s.kind === "polygon" && s.fill) parts.push(`<polygon points="${poly(s)}" fill="${PALE}"${s.shadeOnly ? "" : ` stroke="${INK}" stroke-width="2"${dash(s)}`}/>`);
    if (s.kind === "circle" && s.fill) parts.push(disc(s, ` fill="${PALE}"${s.shadeOnly ? "" : ` stroke="${INK}" stroke-width="2"${dash(s)}`}`));
  }
  for (const s of shapes) {
    if (s.kind === "circle" && !s.fill) parts.push(disc(s, ` fill="none" stroke="${INK}" stroke-width="2"${dash(s)}`));
    if (s.kind === "polygon" && !s.fill) parts.push(`<polygon points="${poly(s)}" fill="none" stroke="${INK}" stroke-width="2"${dash(s)}/>`);
    if (s.kind === "arc") {
      const r = (s.radius * scale).toFixed(1);
      parts.push(`<path d="M ${X(s.from.x)} ${Y(s.from.y)} A ${r} ${r} 0 0 ${arcSweep(s)} ${X(s.to.x)} ${Y(s.to.y)}" fill="none" stroke="${INK}" stroke-width="2"/>`);
    }
    if (s.kind === "segment") {
      parts.push(seg(s));
      if (s.label != null) { const m = beside(s.a, s.b, { x: cx, y: cy }, 15); addLabel(m.x, m.y, s.label, false); }
    }
    if (s.kind === "angle") parts.push(angleMark(s));
    if (s.kind === "polygon" && s.edgeLabels?.length) {
      const g = { x: s.pts.reduce((t, p) => t + p.x, 0) / s.pts.length, y: s.pts.reduce((t, p) => t + p.y, 0) / s.pts.length };
      for (const e of s.edgeLabels) { const m = beside(e.a, e.b, g, 16); addLabel(m.x, m.y, e.text, false); }
    }
  }
  for (const s of shapes) {
    if (s.kind === "point" && (s.show || s.auto)) parts.push(`<circle cx="${X(s.p.x)}" cy="${Y(s.p.y)}" r="3.4" fill="${INK}"/>`);
  }
  for (const s of shapes) {
    if (s.kind === "point" && (s.show || s.auto) && s.label != null && !explicitPointNames.has(s.name)) { const l = away(s.p, 13); addLabel(l.x, l.y, s.label, true); }
    if (s.kind === "angle" && s.label != null) {
      // On the bisector, just outside the arc.
      const u = unit(s.a, s.b), v = unit(s.c, s.b);
      const len = Math.hypot(u.x + v.x, u.y + v.y) || 1;
      const r = Math.min(42, Math.max(14, s.radius * scale)) + 13;
      addLabel(X(s.b.x) + ((u.x + v.x) / len) * r, Y(s.b.y) - ((u.y + v.y) / len) * r, s.label, false);
    }
    if (s.kind === "label") addLabel(X(s.p.x) + (s.dx ?? 0), Y(s.p.y) + (s.dy ?? 0), s.text, false);
  }

  function unit(from, vertex) {
    const len = dist(from, vertex) || 1;
    return { x: (from.x - vertex.x) / len, y: (from.y - vertex.y) / len };
  }
  /** Direction of the shorter arc from one arm to the other, as an SVG sweep flag. */
  function arcSweep(s) {
    const a = Math.atan2(s.from.y - s.center.y, s.from.x - s.center.x);
    const b = Math.atan2(s.to.y - s.center.y, s.to.x - s.center.x);
    return ((b - a + 2 * Math.PI) % (2 * Math.PI) + Math.PI) % (2 * Math.PI) < Math.PI ? 1 : 0;
  }
  function angleMark(s) {
    const r = Math.min(42, Math.max(14, s.radius * scale));
    const u = unit(s.a, s.b), v = unit(s.c, s.b);
    if (s.right) {
      const p = (w) => ({ x: X(s.b.x) + (u.x + w.x) * r, y: Y(s.b.y) - (u.y + w.y) * r });
      const q1 = { x: X(s.b.x) + u.x * r, y: Y(s.b.y) - u.y * r }, q3 = { x: X(s.b.x) + v.x * r, y: Y(s.b.y) - v.y * r };
      const q2 = p(v);
      return `<path d="M ${q1.x.toFixed(1)} ${q1.y.toFixed(1)} L ${q2.x.toFixed(1)} ${q2.y.toFixed(1)} L ${q3.x.toFixed(1)} ${q3.y.toFixed(1)}" fill="none" stroke="${INK}" stroke-width="1.6"/>`;
    }
    const p1 = { x: X(s.b.x) + u.x * r, y: Y(s.b.y) - u.y * r };
    const p2 = { x: X(s.b.x) + v.x * r, y: Y(s.b.y) - v.y * r };
    return `<path d="M ${p1.x.toFixed(1)} ${p1.y.toFixed(1)} A ${r.toFixed(1)} ${r.toFixed(1)} 0 0 ${arcSweep({ ...s, center: s.b, from: s.a, to: s.c })} ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}" fill="none" stroke="${INK}" stroke-width="1.6"/>`;
  }

  // The same text twice on one spot is one label too many; drop the repeat. Different labels that overlap are reported.
  for (let j = labels.length - 1; j >= 0; j--) {
    const b = labels[j];
    if (labels.some((a, i) => i < j && a.text === b.text && Math.abs(a.x - b.x) < 14 && Math.abs(a.y - b.y) < 14)) labels.splice(j, 1);
  }
  let overlaps = 0;
  for (let i = 0; i < labels.length; i++) for (let j = i + 1; j < labels.length; j++) {
    const a = labels[i], b = labels[j];
    if (Math.abs(a.x - b.x) < (a.w + b.w) / 2 && Math.abs(a.y - b.y) < LABEL_GAP) {
      if (overlaps++ < 5) warnings.push(`The labels '${a.text}' and '${b.text}' overlap; move one with dx, dy.`);
    }
  }

  const text = labels.map((l) => `<text x="${l.x.toFixed(1)}" y="${l.y.toFixed(1)}" text-anchor="middle" dominant-baseline="middle" font-family="Georgia, 'Times New Roman', serif" font-size="16"${l.italic ? ' font-style="italic"' : ""} fill="${INK}" stroke="#ffffff" stroke-width="4" stroke-linejoin="round" paint-order="stroke">${esc(l.text)}</text>`).join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Geometry diagram">${parts.join("")}${text}</svg>`;
  const summary = drawn.join("; ");
  return {
    svg,
    warnings,
    summary,
    points: Object.fromEntries([...points].map(([name, p]) => [name, [round(p.x), round(p.y)]])),
  };
}
