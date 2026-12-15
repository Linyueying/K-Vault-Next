# Mozilla PDF.js · 6.5.438

Unmodified files from the official [Mozilla PDF.js](https://github.com/mozilla/pdf.js) distribution
[`pdfjs-dist@6.5.438`](https://registry.npmjs.org/pdfjs-dist/-/pdfjs-dist-6.5.438.tgz).
Tarball integrity (npm): `sha512-vg8Pw1x+AFKy4AMDvhuWl5cOYV8d698UoEANoFFhc79hqXDnZQqnOXoxw3HG907WHOg1JYOvLhP756boddFxpA==`.

- `legacy/build/`: browser ES modules with compatibility polyfills (Apache-2.0; see LICENSE).
- `cmaps/`: packed Adobe character maps, including Chinese (see cmaps/LICENSE).
- `standard_fonts/`: fallback fonts (see LICENSE_FOXIT and LICENSE_LIBERATION in that directory).
- `wasm/`: only the JavaScript JPEG 2000 and JBIG2 fallback decoders and their license notices.
  No WASM, QuickJS, scripting sandbox or interactive PDF viewer is distributed here.

For verification, run `sha256sum -c SHA256SUMS` in this directory or in the corresponding
extracted package root. Update core and worker together, preserve licenses and regenerate
the checksums from the verified tarball. These are static resources; no installation,
build step or third-party CDN is needed when deploying or viewing documents.
