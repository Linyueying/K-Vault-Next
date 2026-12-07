Vendored from figma-squircle 1.1.0, dist/index.js, from the npm release tarball (SHA-1 c058b8aa65b72bdd32bc181f2e2b4e5f7670e9b6).
The module is unmodified, with its original MIT license; the extension is .mjs for explicit ESM semantics.
Upstream: https://github.com/phamfoo/figma-squircle

The unmodified output remains available as `getSvgPath(options)`. The local
`getContinuousSvgPath(options)` variant preserves the span, arc, and tangent
but corrects both tangent handle separations so their curvature agrees with
the arc at the joins. It emits 12 decimal places and returns an empty path
when the edge budget cannot accommodate a nondegenerate transition.
