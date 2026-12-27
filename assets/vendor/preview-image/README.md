# Optional local preview codecs

These browser assets are used only by the dedicated photo preview worker after native decoding fails. No CDN, external endpoint, production npm dependency or build step is required. Do not load these in the workspace. The worker has a 15-second lifetime, 16 MiB compressed input limit and 16,777,216-pixel limit. It returns a PNG, never markup. This is a read-only preview; use the original file for fidelity.

## Provenance

Verify the registry tarball's SHA-512 SRI below before extracting. Keep the license files in this directory with the distribution. Local changes are marked at the top of the adapted files.

- [@stacksjs/ts-heic 0.0.4](https://github.com/stacksjs/ts-heic) · MIT · [license](LICENSE-ts-heic.md). Source: [npm](https://registry.npmjs.org/@stacksjs/ts-heic/-/ts-heic-0.0.4.tgz), package/dist/index.js → ts-heic.js. Added metadata, count and payload allocation limits; supports common 8-bit HEVC 4:2:0 still images, not every HEIF profile.
  - SRI: `sha512-NXKwUgXcUlTYzaUQumxOhJcGPvfv7vJZnLR5lvVJaq8dLfIg+bCp5NezYomsAgoQkyxCB2M6wZwziZ1tF0KAPw==`
  - Local SHA-256: `394fb80b0aaf93df26a1fda999a018c2f80a9f16c2fe105cc01f07084e0df460`
- [UTIF 3.1.0](https://github.com/photopea/UTIF.js) · MIT · [license](LICENSE-utif.txt). Source: [npm](https://registry.npmjs.org/utif/-/utif-3.1.0.tgz), package/UTIF.js. Removed replaceIMG and its DOM/XHR helpers; limited IFD traversal, metadata and decoding to the first page; removed trailing whitespace. Worker accepts a subset of classic strip-based TIFF, not BigTIFF, tiled or JPEG-in-TIFF files.
  - SRI: `sha512-WEo4D/xOvFW53K5f5QTaTbbiORcm2/pCL9P6qmJnup+17eYfKaEhDeX9PeQkuyEoIxlbGklDuGl8xwuXYMrrXQ==`
  - Local SHA-256: `608c13b424044e8255bbcba8e48a1c33f90044b8afad77080a2cddfb8223fc74`
- [pako 2.1.0](https://github.com/nodeca/pako) · MIT AND Zlib · [licenses](LICENSE-pako.txt). Source: [npm](https://registry.npmjs.org/pako/-/pako-2.1.0.tgz), package/dist/pako_inflate.min.js, unmodified. The worker adapts UTIF's inflate call to the bounded streaming API. The Zlib notice is from package/lib/zlib/inflate.js.
  - SRI: `sha512-w+eufiZ1WuJYgPXbV/PO3NCMEc3xqylkKHzp8bxp1uW4qaSNQUkwmLLEc3kKsfz8lpV1F8Ht3U1Cm+9Srog2ug==`
  - Local SHA-256: `fa226c8e1e3556993260e6a5c1fe94e225da59b3418a06811fdc51d308f8bb43`
