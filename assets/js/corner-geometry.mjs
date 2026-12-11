// Shared CSS-pixel geometry. There are no DOM, rendering or package dependencies.
export const DEFAULT_CORNER_SMOOTHING = 0.6;
const MIN_BLEND = 1e-4;
const number = value => String(Number(value.toFixed(12)));

// Construct one upper-right corner in a frame centered on its sharp vertex. The
// other half is its reflection in the diagonal. The circle stays centered at
// (-r,r); rotating the contact tangent by t fixes the circle contact (x,y).
// A cubic with its first three control points on the edge has k(0)=0. Its last
// handle h is the distance along the contact tangent back to the edge. The
// distance between the two middle controls must be 3h²/(2r sin(t)) for k(1)=1/r.
function quarter(r, s) {
  const t = Math.PI * s / 4;
  const sin = Math.sin(t);
  const h = r * Math.tan(t / 2);
  const p = r * (1 + s);
  const contact = [r * (sin - 1), h * sin];
  const c2 = h - r;
  const c1 = c2 - 1.5 * h * h / (r * sin);
  if (!(c1 > -p && c2 > c1 && contact[0] > c2 && contact[1] > 0)) return null;
  return { p, c1, c2, contact };
}

/**
 * SVG path in local (untransformed) CSS pixels; '' delegates to the author's CSS.
 * Radius order is TL, TR, BR, BL. Positive radii are never silently shrunk:
 * adjacent corners share the extra edge length in proportion to their radii.
 */
export function getContinuousSvgPath({
  width, height, cornerRadius = 0, topLeftCornerRadius = cornerRadius,
  topRightCornerRadius = cornerRadius, bottomRightCornerRadius = cornerRadius,
  bottomLeftCornerRadius = cornerRadius, cornerSmoothing = DEFAULT_CORNER_SMOOTHING,
} = {}) {
  const r = [topLeftCornerRadius, topRightCornerRadius, bottomRightCornerRadius, bottomLeftCornerRadius];
  if (![width, height].every(x => Number.isFinite(x) && x > 0 && x <= 1e7) ||
      !r.every(x => Number.isFinite(x) && x >= 0 && x <= 1e7) || !r.some(x => x > 0) ||
      !(Number.isFinite(cornerSmoothing) && cornerSmoothing >= MIN_BLEND && cornerSmoothing <= 1)) return '';
  const smooth = r.map(() => cornerSmoothing);
  const sides = [width, height, width, height];
  for (let i = 0; i < 4; i++) {
    const j = (i + 1) % 4, sum = r[i] + r[j];
    if (!sum) continue;
    const available = sides[i] / sum - 1;
    smooth[i] = Math.min(smooth[i], available);
    smooth[j] = Math.min(smooth[j], available);
  }
  const origins = [[0, 0], [width, 0], [width, height], [0, height]];
  const directions = [[0, -1], [1, 0], [0, 1], [-1, 0]];
  const commands = [];
  for (const i of [1, 2, 3, 0]) {
    const [ox, oy] = origins[i], [dx, dy] = directions[i];
    const point = (x, y) => number(ox + dx * x - dy * y) + ' ' + number(oy + dy * x + dx * y);
    const move = commands.length ? 'L' : 'M';
    if (!r[i]) {
      commands.push(move + ' ' + point(0, 0));
      continue;
    }
    if (smooth[i] < MIN_BLEND || r[i] < 1e-4) return '';
    const g = quarter(r[i], smooth[i]);
    if (!g) return '';
    const [x, y] = g.contact;
    commands.push(move + ' ' + point(-g.p, 0),
      'C ' + point(g.c1, 0) + ' ' + point(g.c2, 0) + ' ' + point(x, y));
    if (smooth[i] < 1) {
      const radius = number(r[i]);
      commands.push('A ' + radius + ' ' + radius + ' 0 0 1 ' + point(-y, -x));
    }
    commands.push('C ' + point(0, -g.c2) + ' ' + point(0, -g.c1) + ' ' + point(0, g.p));
  }
  return commands.join(' ') + ' Z';
}
