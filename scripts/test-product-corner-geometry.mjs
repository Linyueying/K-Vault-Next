import assert from 'node:assert/strict';
import test from 'node:test';
import { getContinuousSvgPath, getSvgPath } from '../assets/vendor/smoothed-corners/path.mjs';

const sub = ([a, b], [c, d]) => [a - c, b - d];
const add = ([a, b], [c, d]) => [a + c, b + d];
const mul = ([a, b], t) => [a * t, b * t];
const cross = ([a, b], [c, d]) => a * d - b * c;
const dot = ([a, b], [c, d]) => a * c + b * d;
const len = ([a, b]) => Math.hypot(a, b);
const rotate = ([a, b]) => [-b, a];
function sameDirection(a, b) {
  assert.ok(dot(a, b) > 0, 'tangents point in the same direction');
  assert.ok(Math.abs(cross(a, b) / (len(a) * len(b))) < 1e-8, 'tangents are parallel');
}
function cubic(points, t) {
  const [a, b, c] = points.slice(1).map((point, i) => sub(point, points[i]));
  const first = mul(add(add(mul(a, (1 - t) ** 2), mul(b, 2 * (1 - t) * t)), mul(c, t * t)), 3);
  const second = mul(add(mul(sub(b, a), 1 - t), mul(sub(c, b), t)), 6);
  return [first, cross(first, second) / (len(first) ** 3)];
}
function corners(path) {
  const result = [...path.matchAll(/c ([^ca]+) a ([^ca]+) c ([^caLZ]+)/g)].map(chunk => {
    const curve = value => {
      const [x1, y1, x2, y2, x3, y3] = value.trim().split(/\s+/).map(Number);
      return [[0, 0], [x1, y1], [x2, y2], [x3, y3]];
    };
    const [radius, otherRadius, rotation, large, sweep, x, y] = chunk[2].trim().split(/\s+/).map(Number);
    assert.equal(radius, otherRadius);
    assert.deepEqual([rotation, large, sweep], [0, 0, 1]);
    return [curve(chunk[1]), radius, [x, y], curve(chunk[3])];
  });
  assert.ok(result.length, 'path contains at least one cubic–arc–cubic corner');
  return result;
}

for (const [label, options] of [
  ['standard', { width: 240, height: 128, cornerRadius: 20 }],
  ['tight budget', { width: 100, height: 40, cornerRadius: 15 }],
  ['single and unequal corners', {
    width: 320, height: 146, topLeftCornerRadius: 20, topRightCornerRadius: 0,
    bottomRightCornerRadius: 12, bottomLeftCornerRadius: 31,
  }],
]) {
  test(label + ' corners reach G2 at flat edges and both arc joins', () => {
    const path = getContinuousSvgPath({ ...options, cornerSmoothing: .6 });
    for (const [before, r, delta, after] of corners(path)) {
      const halfChord = len(delta) / 2;
      const center = add(mul(delta, .5), mul(rotate(delta), Math.sqrt(r * r - halfChord * halfChord) / len(delta)));
      const arcStartTangent = rotate(mul(center, -1));
      const arcEndTangent = rotate(sub(delta, center));
      const [beforeEnd, k1] = cubic(before, 1);
      const [afterStart, k2] = cubic(after, 0);
      sameDirection(beforeEnd, arcStartTangent);
      sameDirection(afterStart, arcEndTangent);
      assert.ok(Math.abs(k1 * r - 1) < 1e-8, 'entry join matches curvature 1/R');
      assert.ok(Math.abs(k2 * r - 1) < 1e-8, 'exit join matches curvature 1/R');
      assert.ok(Math.abs(cubic(before, 0)[1]) < 1e-10, 'start matches straight-line curvature 0');
      assert.ok(Math.abs(cubic(after, 1)[1]) < 1e-10, 'end matches straight-line curvature 0');

      for (const curve of [before, after]) {
        for (let i = 0; i <= 32; i++) {
          const [tangent, k] = cubic(curve, i / 32);
          const displacement = curve[3];
          assert.ok(tangent.every((v, axis) => v * displacement[axis] >= -1e-10));
          assert.ok(k >= -1e-10, 'convex corner throughout');
        }
      }
    }
  });
}
test('the raw upstream curve remains reproducible; local fit keeps endpoints, tangent and arc', () => {
  const options = { width: 240, height: 128, cornerRadius: 20, cornerSmoothing: .6 };
  const upstream = getSvgPath(options);
  assert.match(upstream, /^M 208 0 c 11\.2011 0 16\.8016 0 21\.0798 2\.1799 a 20\.0000 /);
  const raw = corners(upstream), local = corners(getContinuousSvgPath(options));
  const near = (a, b) => assert.ok(len(sub(a, b)) < 0.0001);
  raw.forEach(([before, r, arc, after], i) => {
    const [otherBefore, otherR, otherArc, otherAfter] = local[i];
    near(before[3], otherBefore[3]); near(after[3], otherAfter[3]);
    near(sub(before[3], before[2]), sub(otherBefore[3], otherBefore[2]));
    near(arc, otherArc);
    assert.equal(r, otherR);
  });
  assert.ok(Math.abs(cubic(raw[0][0], 1)[1] * 20 - 1) > .4, 'raw reference is not curvature matched internally');
});

test('a saturated radius cannot claim a continuous transition', () => {
  assert.equal(getContinuousSvgPath({ width: 82, height: 44, cornerRadius: 9999, cornerSmoothing: .6 }), '');
  assert.equal(getContinuousSvgPath({ width: 82, height: 44, cornerRadius: 22, cornerSmoothing: .6 }), '');
  assert.equal(getContinuousSvgPath({ width: 82, height: 44, cornerRadius: 20, cornerSmoothing: 0 }), '');
});
