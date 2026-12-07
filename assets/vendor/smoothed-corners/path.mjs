// Local changes: optional curvature-matched cubic controls and precision formatter.
// getSvgPath(options) keeps upstream output for reference; product uses getContinuousSvgPath.
// src/distribute.ts
function distributeAndNormalize({
  topLeftCornerRadius,
  topRightCornerRadius,
  bottomRightCornerRadius,
  bottomLeftCornerRadius,
  width,
  height
}) {
  const roundingAndSmoothingBudgetMap = {
    topLeft: -1,
    topRight: -1,
    bottomLeft: -1,
    bottomRight: -1
  };
  const cornerRadiusMap = {
    topLeft: topLeftCornerRadius,
    topRight: topRightCornerRadius,
    bottomLeft: bottomLeftCornerRadius,
    bottomRight: bottomRightCornerRadius
  };
  Object.entries(cornerRadiusMap).sort(([, radius1], [, radius2]) => {
    return radius2 - radius1;
  }).forEach(([cornerName, radius]) => {
    const corner = cornerName;
    const adjacents = adjacentsByCorner[corner];
    const budget = Math.min(
      ...adjacents.map((adjacent) => {
        const adjacentCornerRadius = cornerRadiusMap[adjacent.corner];
        if (radius === 0 && adjacentCornerRadius === 0) {
          return 0;
        }
        const adjacentCornerBudget = roundingAndSmoothingBudgetMap[adjacent.corner];
        const sideLength = adjacent.side === "top" || adjacent.side === "bottom" ? width : height;
        if (adjacentCornerBudget >= 0) {
          return sideLength - roundingAndSmoothingBudgetMap[adjacent.corner];
        } else {
          return radius / (radius + adjacentCornerRadius) * sideLength;
        }
      })
    );
    roundingAndSmoothingBudgetMap[corner] = budget;
    cornerRadiusMap[corner] = Math.min(radius, budget);
  });
  return {
    topLeft: {
      radius: cornerRadiusMap.topLeft,
      roundingAndSmoothingBudget: roundingAndSmoothingBudgetMap.topLeft
    },
    topRight: {
      radius: cornerRadiusMap.topRight,
      roundingAndSmoothingBudget: roundingAndSmoothingBudgetMap.topRight
    },
    bottomLeft: {
      radius: cornerRadiusMap.bottomLeft,
      roundingAndSmoothingBudget: roundingAndSmoothingBudgetMap.bottomLeft
    },
    bottomRight: {
      radius: cornerRadiusMap.bottomRight,
      roundingAndSmoothingBudget: roundingAndSmoothingBudgetMap.bottomRight
    }
  };
}
var adjacentsByCorner = {
  topLeft: [
    {
      corner: "topRight",
      side: "top"
    },
    {
      corner: "bottomLeft",
      side: "left"
    }
  ],
  topRight: [
    {
      corner: "topLeft",
      side: "top"
    },
    {
      corner: "bottomRight",
      side: "right"
    }
  ],
  bottomLeft: [
    {
      corner: "bottomRight",
      side: "bottom"
    },
    {
      corner: "topLeft",
      side: "left"
    }
  ],
  bottomRight: [
    {
      corner: "bottomLeft",
      side: "bottom"
    },
    {
      corner: "topRight",
      side: "right"
    }
  ]
};

// src/draw.ts
function getPathParamsForCorner({
  cornerRadius,
  cornerSmoothing,
  preserveSmoothing,
  roundingAndSmoothingBudget,
  continuousJoin
}) {
  if (continuousJoin && cornerRadius === 0) return { p: 0, cornerRadius: 0 };
  let p = (1 + cornerSmoothing) * cornerRadius;
  if (!preserveSmoothing) {
    const maxCornerSmoothing = roundingAndSmoothingBudget / cornerRadius - 1;
    cornerSmoothing = Math.min(cornerSmoothing, maxCornerSmoothing);
    p = Math.min(p, roundingAndSmoothingBudget);
  }
  const arcMeasure = 90 * (1 - cornerSmoothing);
  const arcSectionLength = Math.sin(toRadians(arcMeasure / 2)) * cornerRadius * Math.sqrt(2);
  const angleAlpha = (90 - arcMeasure) / 2;
  const p3ToP4Distance = cornerRadius * Math.tan(toRadians(angleAlpha / 2));
  const angleBeta = 45 * cornerSmoothing;
  const c = p3ToP4Distance * Math.cos(toRadians(angleBeta));
  const d = c * Math.tan(toRadians(angleBeta));
  let b = (p - arcSectionLength - c - d) / 3;
  let a = 2 * b;
  if (preserveSmoothing && p > roundingAndSmoothingBudget) {
    const p1ToP3MaxDistance = roundingAndSmoothingBudget - d - arcSectionLength - c;
    const minA = p1ToP3MaxDistance / 6;
    const maxB = p1ToP3MaxDistance - minA;
    b = Math.min(b, maxB);
    a = p1ToP3MaxDistance - b;
    p = Math.min(p, roundingAndSmoothingBudget);
  }
  if (continuousJoin) {
    // For P0=(0,0), P1=(a,0), P2=(a+b,0), P3=(a+b+c,d):
    // curvature at P3 is 2*b*d/(3*hypot(c,d)^3). Keep P3 and the
    // tangent vector (c,d) fixed; set curvature to the arc's 1/R.
    // The straight end has zero curvature because its first three points are collinear.
    if (!(cornerSmoothing > 1e-4 && d > 0 && cornerRadius >= 1e-4)) return null;
    b = (1.5 * Math.hypot(c, d) ** 3) / (cornerRadius * d);
    a = p - arcSectionLength - c - d - b;
    // Positive tangential differences keep the curve monotone and convex.
    // A saturated radius has no transition room; use native fallback instead.
    if (!(a > 0 && b > 0 && c > 0) || !Number.isFinite(a + b + c + d)) return null;
  }
  return {
    a,
    b,
    c,
    d,
    p,
    arcSectionLength,
    cornerRadius
  };
}
function getSVGPathFromPathParams({
  width,
  height,
  topLeftPathParams,
  topRightPathParams,
  bottomLeftPathParams,
  bottomRightPathParams,
  continuousJoin
}) {
  if (![topLeftPathParams, topRightPathParams, bottomLeftPathParams, bottomRightPathParams].every(Boolean)) return '';
  const format = continuousJoin ? precisePath : rounded;
  return `
    M ${width - topRightPathParams.p} 0
    ${drawTopRightPath(topRightPathParams, format)}
    L ${width} ${height - bottomRightPathParams.p}
    ${drawBottomRightPath(bottomRightPathParams, format)}
    L ${bottomLeftPathParams.p} ${height}
    ${drawBottomLeftPath(bottomLeftPathParams, format)}
    L 0 ${topLeftPathParams.p}
    ${drawTopLeftPath(topLeftPathParams, format)}
    Z
  `.replace(/[\t\s\n]+/g, " ").trim();
}
function drawTopRightPath({
  cornerRadius,
  a,
  b,
  c,
  d,
  p,
  arcSectionLength
}, format) {
  if (cornerRadius) {
    return format`
    c ${a} 0 ${a + b} 0 ${a + b + c} ${d}
    a ${cornerRadius} ${cornerRadius} 0 0 1 ${arcSectionLength} ${arcSectionLength}
    c ${d} ${c}
        ${d} ${b + c}
        ${d} ${a + b + c}`;
  } else {
    return format`l ${p} 0`;
  }
}
function drawBottomRightPath({
  cornerRadius,
  a,
  b,
  c,
  d,
  p,
  arcSectionLength
}, format) {
  if (cornerRadius) {
    return format`
    c 0 ${a}
      0 ${a + b}
      ${-d} ${a + b + c}
    a ${cornerRadius} ${cornerRadius} 0 0 1 -${arcSectionLength} ${arcSectionLength}
    c ${-c} ${d}
      ${-(b + c)} ${d}
      ${-(a + b + c)} ${d}`;
  } else {
    return format`l 0 ${p}`;
  }
}
function drawBottomLeftPath({
  cornerRadius,
  a,
  b,
  c,
  d,
  p,
  arcSectionLength
}, format) {
  if (cornerRadius) {
    return format`
    c ${-a} 0
      ${-(a + b)} 0
      ${-(a + b + c)} ${-d}
    a ${cornerRadius} ${cornerRadius} 0 0 1 -${arcSectionLength} -${arcSectionLength}
    c ${-d} ${-c}
      ${-d} ${-(b + c)}
      ${-d} ${-(a + b + c)}`;
  } else {
    return format`l ${-p} 0`;
  }
}
function drawTopLeftPath({
  cornerRadius,
  a,
  b,
  c,
  d,
  p,
  arcSectionLength
}, format) {
  if (cornerRadius) {
    return format`
    c 0 ${-a}
      0 ${-(a + b)}
      ${d} ${-(a + b + c)}
    a ${cornerRadius} ${cornerRadius} 0 0 1 ${arcSectionLength} -${arcSectionLength}
    c ${c} ${-d}
      ${b + c} ${-d}
      ${a + b + c} ${-d}`;
  } else {
    return format`l 0 ${-p}`;
  }
}
function toRadians(degrees) {
  return degrees * Math.PI / 180;
}
function formatPath(decimals, strings, values) {
  return strings.reduce((acc, str, i) => {
    const value = values[i];
    if (typeof value === "number") {
      return acc + str + value.toFixed(decimals);
    } else {
      return acc + str + (value ?? "");
    }
  }, "");
}

function rounded(strings, ...values) {
  return formatPath(4, strings, values);
}
function precisePath(strings, ...values) {
  return formatPath(12, strings, values);
}

// src/index.ts
function getSvgPath({
  cornerRadius = 0,
  topLeftCornerRadius,
  topRightCornerRadius,
  bottomRightCornerRadius,
  bottomLeftCornerRadius,
  cornerSmoothing,
  width,
  height,
  preserveSmoothing = false
}, continuousJoin = false) {
  topLeftCornerRadius = topLeftCornerRadius ?? cornerRadius;
  topRightCornerRadius = topRightCornerRadius ?? cornerRadius;
  bottomLeftCornerRadius = bottomLeftCornerRadius ?? cornerRadius;
  bottomRightCornerRadius = bottomRightCornerRadius ?? cornerRadius;
  if (topLeftCornerRadius === topRightCornerRadius && topRightCornerRadius === bottomRightCornerRadius && bottomRightCornerRadius === bottomLeftCornerRadius && bottomLeftCornerRadius === topLeftCornerRadius) {
    const roundingAndSmoothingBudget = Math.min(width, height) / 2;
    const cornerRadius2 = Math.min(
      topLeftCornerRadius,
      roundingAndSmoothingBudget
    );
    const pathParams = getPathParamsForCorner({
      cornerRadius: cornerRadius2,
      cornerSmoothing,
      preserveSmoothing,
      roundingAndSmoothingBudget,
      continuousJoin
    });
    return getSVGPathFromPathParams({
      width,
      height,
      topLeftPathParams: pathParams,
      topRightPathParams: pathParams,
      bottomLeftPathParams: pathParams,
      bottomRightPathParams: pathParams,
      continuousJoin
    });
  }
  const { topLeft, topRight, bottomLeft, bottomRight } = distributeAndNormalize(
    {
      topLeftCornerRadius,
      topRightCornerRadius,
      bottomRightCornerRadius,
      bottomLeftCornerRadius,
      width,
      height
    }
  );
  return getSVGPathFromPathParams({
    width,
    height,
    continuousJoin,
    topLeftPathParams: getPathParamsForCorner({
      cornerSmoothing,
      preserveSmoothing,
      cornerRadius: topLeft.radius,
      continuousJoin,
      roundingAndSmoothingBudget: topLeft.roundingAndSmoothingBudget
    }),
    topRightPathParams: getPathParamsForCorner({
      cornerSmoothing,
      preserveSmoothing,
      cornerRadius: topRight.radius,
      continuousJoin,
      roundingAndSmoothingBudget: topRight.roundingAndSmoothingBudget
    }),
    bottomRightPathParams: getPathParamsForCorner({
      cornerSmoothing,
      preserveSmoothing,
      cornerRadius: bottomRight.radius,
      continuousJoin,
      roundingAndSmoothingBudget: bottomRight.roundingAndSmoothingBudget
    }),
    bottomLeftPathParams: getPathParamsForCorner({
      cornerSmoothing,
      preserveSmoothing,
      cornerRadius: bottomLeft.radius,
      continuousJoin,
      roundingAndSmoothingBudget: bottomLeft.roundingAndSmoothingBudget
    })
  });
}
function getContinuousSvgPath(options) {
  return getSvgPath(options, true);
}
export {
  getSvgPath,
  getContinuousSvgPath
};
