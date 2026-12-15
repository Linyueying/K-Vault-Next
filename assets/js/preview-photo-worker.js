// @ts-check
(() => {
  "use strict";
  /** @type {any} Classic dedicated worker; vendor script globals are local to this file. */
  const scope = globalThis;
  const maxPixels = 16 * 1024 * 1024;
  /** @param {number} width @param {number} height */
  function checkPixels(width, height) {
    if (![width, height].every(n => Number.isInteger(n) && n > 0 && n <= 16384) || width * height > maxPixels) {
      throw new Error("Image dimensions exceed preview budget");
    }
  }

  /** @param {ArrayBuffer} bytes */
  async function decodeHeif(bytes) {
    const codec = await import("../vendor/preview-image/ts-heic.js");
    const source = new Uint8Array(bytes);
    const { grid, sps } = codec.getHeicMetadata(source);
    if (!sps || sps.log2CtbSize < 4 || sps.log2CtbSize > 6) throw new Error("Unsupported HEVC");
    checkPixels(sps.picWidthInLumaSamples, sps.picHeightInLumaSamples);
    checkPixels(sps.width, sps.height);
    if (grid) {
      checkPixels(grid.columns * grid.tileWidth, grid.rows * grid.tileHeight);
      checkPixels(grid.outputWidth, grid.outputHeight);
      if (grid.tileItemIds.length !== grid.rows * grid.columns || grid.tileItemIds.length > 512) throw new Error("Invalid grid");
    }
    return codec.decodeHeic(source);
  }

  /** @param {ArrayBuffer} bytes */
  function decodeTiff(bytes) {
    scope.importScripts("../vendor/preview-image/pako_inflate.min.js", "../vendor/preview-image/UTIF.js");
    const { UTIF, pako } = scope;
    const view = new DataView(bytes);
    const order = view.getUint16(0);
    if (![0x4949, 0x4d4d].includes(order) || view.getUint16(2, order === 0x4949) !== 42) throw new Error("Not TIFF");
    const [page] = UTIF.decode(bytes);
    const width = page.t256[0], height = page.t257[0];
    checkPixels(width, height);
    const samples = page.t258 || [1];
    const bits = samples[0];
    const type = page.t262?.[0];
    const compression = page.t259?.[0] || 1;
    const channels = page.t277?.[0] || 1;
    const allowed = (type === 0 && [1, 4, 8].includes(bits) && channels === 1) ||
      (type === 1 && [1, 2, 8, 16].includes(bits) && channels === 1) ||
      (type === 2 && [8, 16].includes(bits) && [3, 4].includes(channels)) ||
      (type === 3 && bits === 8 && channels === 1 && page.t320?.length >= 768) ||
      (type === 5 && bits === 8 && channels === 4);
    if (!allowed || samples.length !== channels || !samples.every((/** @type {number} */ x) => x === bits) ||
        ![1, 3, 4, 5, 8, 32773].includes(compression) || page.t284?.[0] === 2 || page.t322 ||
        !page.t273?.length || page.t273.length > height || page.t273.length !== page.t279?.length) {
      throw new Error("Unsupported TIFF layout");
    }
    const total = Math.ceil(width * bits * channels / 8) * height;
    if (total > 64 * 1024 * 1024) throw new Error("TIFF too large");
    for (let i = 0; i < page.t273.length; i++) {
      const start = page.t273[i], count = page.t279[i];
      if (!Number.isInteger(start) || !Number.isInteger(count) || start < 0 || count <= 0 ||
          start + count > bytes.byteLength) throw new Error("Truncated TIFF");
    }
    // The final strip may contain fewer rows than RowsPerStrip. Never permit a
    // declared strip size to drive unbounded predictor loops or inflation.
    page.t278 = [Math.min(page.t278?.[0] || height, height)];
    let remaining = total;
    pako.inflate = (/** @type {Uint8Array} */ src) => {
      const stream = new pako.Inflate();
      /** @type {Uint8Array[]} */
      const parts = [];
      stream.onData = (/** @type {Uint8Array} */ chunk) => {
        remaining -= chunk.length;
        if (remaining < 0) throw new Error("TIFF strip overflow");
        parts.push(chunk);
      };
      if (!stream.push(src, true) || stream.err || !stream.ended) throw new Error("Invalid TIFF strip");
      const out = new Uint8Array(parts.reduce((size, next) => size + next.length, 0));
      let at = 0;
      for (const chunk of parts) { out.set(chunk, at); at += chunk.length; }
      return out;
    };
    UTIF.decodeImage(bytes, page);
    if (page.data.length !== total) throw new Error("Incomplete TIFF image");
    return { width, height, data: UTIF.toRGBA8(page) };
  }

  scope.onmessage = async (/** @type {MessageEvent} */ event) => {
    try {
      const { bytes, tiff } = event.data;
      if (!(bytes instanceof ArrayBuffer) || bytes.byteLength > 16 * 1024 * 1024) throw new Error("Invalid image size");
      const { width, height, data } = tiff ? decodeTiff(bytes) : await decodeHeif(bytes);
      checkPixels(width, height);
      const canvas = new OffscreenCanvas(width, height);
      const context = canvas.getContext("2d");
      context.putImageData(new ImageData(new Uint8ClampedArray(data.buffer), width, height), 0, 0);
      scope.postMessage(await canvas.convertToBlob({ type: "image/png" }));
    } catch {
      scope.postMessage(null);
    }
  };
})();
