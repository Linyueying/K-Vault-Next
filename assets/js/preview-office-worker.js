// @ts-check
/// <reference path="../../types/office-preview-worker.d.ts" />
// One local document per classic worker. The host transfers bytes only (never a file URL,
// password or cookie) and terminates this worker after completion, cancellation or timeout.
"use strict";

const officeWorker = /** @type {typeof self & OfficePreviewWorker} */ (self);
const MiB = 1024 * 1024;
const limits = { maxEntries: 8192, maxEntryBytes: 16 * MiB, maxTotalBytes: 48 * MiB, maxCompressionRatio: 500 };
const MAX_ROWS = 200;
const MAX_COLS = 32;
const MAX_SHEETS = 5;
const MAX_SLIDES = 30;

/** @param {Uint8Array} bytes @returns {boolean} */
function isCompound(bytes) {
  if (bytes.length < 512 || ![208, 207, 17, 224, 161, 177, 26, 225].every((b, i) => bytes[i] === b)) return false;
  // Reject malformed CFB sector sizes and impossible allocation counts before legacy readers.
  const header = new DataView(bytes.buffer);
  const shift = header.getUint16(30, true);
  const sectors = bytes.length / (2 ** shift);
  return [9, 12].includes(shift) && header.getUint16(32, true) === 6 &&
    [40, 44, 64, 72].every(offset => header.getUint32(offset, true) <= sectors);
}

/**
 * Render static, non-interactive slides. Map only the raster images created here;
 * never fetch URLs found in a document. Objects, audio/video, links and macros are not run.
 * @param {Uint8Array} bytes @returns {Promise<object>}
 */
async function presentation(bytes) {
  const ppt = await import("../vendor/office/web-ppt/core.js");
  /** @type {Map<string,Blob>} */
  const images = new Map();
  const create = URL.createObjectURL.bind(URL);
  URL.createObjectURL = blob => {
    const id = create(blob);
    if (blob instanceof Blob && /^image\/(png|jpeg|gif|webp)$/i.test(blob.type) && blob.size <= 6 * MiB) images.set(id, blob);
    return id;
  };
  const deck = await ppt.parse(bytes, { zip: limits, embeddedFonts: "source" });
  let budget = 24 * MiB;
  const slides = [];
  for (const slide of deck.slides.slice(0, MAX_SLIDES)) {
    let svg = ppt.renderSlideToSvg(deck, slide, { textMode: "svg", media: "badge" });
    budget -= svg.length;
    if (budget < 0) break;
    svg = svg.replace(/blob:[^"'\s<>]+/g, key => {
      const blob = images.get(key);
      if (!blob || (budget -= Math.ceil(blob.size / 3) * 4) < 0) return "";
      return new officeWorker.FileReaderSync().readAsDataURL(blob);
    });
    if (budget < 0) break;
    slides.push({ svg, text: ppt.slideText(slide).slice(0, 16000) });
  }
  deck.dispose?.();
  if (!slides.length) throw new Error();
  return { slides, total: deck.slides.length };
}

/**
 * No HTML/CSS, object streams or file attachments from the DOC parser.
 * @param {Uint8Array} bytes @returns {Promise<object>}
 */
async function legacyWord(bytes) {
  const { parseMsDoc } = await import("../vendor/office/msdoc/msdoc/parser.js");
  const parsed = parseMsDoc(bytes);
  const blocks = [];
  let cells = 12000, remaining = 2 * MiB;
  for (const item of parsed.blocks) {
    if (blocks.length >= 3000 || cells <= 0 || remaining <= 0) break;
    if (item.type === "paragraph") {
      blocks.push({ text: item.text.slice(0, remaining) });
      remaining -= item.text.length;
    } else if (item.type === "table") {
      // The vendored parser assembles table rows after block creation, so its
      // inferred paragraph type doesn't include them. Reject an invalid table.
      const tableRows = "rows" in item ? item.rows : null;
      if (!Array.isArray(tableRows)) throw new Error();
      const rows = [];
      for (const row of tableRows.slice(0, MAX_ROWS)) {
        if (cells <= 0 || remaining <= 0) break;
        rows.push(row.cells.slice(0, Math.min(MAX_COLS, cells)).map(cell => {
          const value = cell.paragraphs.map(p => p.text).join("\n").slice(0, Math.min(4096, Math.max(0, remaining)));
          cells--;
          remaining -= value.length;
          return value;
        }));
      }
      blocks.push({ rows });
    }
  }
  return { blocks, partial: parsed.blocks.length > blocks.length || remaining <= 0 || cells <= 0 };
}

/**
 * SheetJS receives either a vetted CFB or bounded, already inflated entries.
 * Never pass an arbitrary file to the generic text/HTML or nested-ZIP autodetector.
 * @param {Uint8Array} bytes @param {boolean} cfb @returns {Promise<object>}
 */
async function spreadsheet(bytes, cfb) {
  officeWorker.importScripts("../vendor/office/sheetjs/xlsx.full.min.js");
  /** @type {OfficeSheetOptions} */
  const options = {
    type: "array", cellFormula: false, cellHTML: false, bookVBA: false, bookDeps: false,
    sheetRows: MAX_ROWS, sheets: [0, 1, 2, 3, 4]
  };
  let book;
  if (cfb) {
    book = officeWorker.XLSX.read(bytes, options);
  } else {
    const { safeUnzipSync } = await import("../vendor/office/web-ppt/zip.js");
    const parts = safeUnzipSync(bytes, { limits, filter: ({ name }) =>
      /^(?:\[Content_Types\]\.xml|_rels\/|xl\/(?:workbook\.|sharedStrings\.|styles\.|metadata\.|worksheets\/|theme\/|_rels\/|comments\d*\.)|Index\/.*\.iwa$)/i.test(name) });
    if (!parts["[Content_Types].xml"] && !parts["Index/Document.iwa"]) throw new Error();
    // Modern Numbers files contain a second (Snappy) compression layer.
    if (parts["Index/Document.iwa"] && Object.values(parts).reduce((n, part) => n + part.byteLength, 0) > 2 * MiB) {
      throw new Error();
    }
    const files = Object.create(null);
    for (const [name, content] of Object.entries(parts)) files[name] = { name, type: 2, content };
    book = officeWorker.XLSX.parse_zip({ files }, options);
  }
  const sheets = [];
  let partial = book.SheetNames.length > MAX_SHEETS;
  let budget = 2 * MiB;
  for (const name of book.SheetNames.slice(0, MAX_SHEETS)) {
    const sheet = book.Sheets[name];
    if (!sheet) continue;
    const rows = [];
    if (sheet["!ref"]) {
      const range = officeWorker.XLSX.utils.decode_range(sheet["!ref"]);
      partial ||= Boolean(sheet["!fullref"]) || range.e.r >= MAX_ROWS || range.e.c >= MAX_COLS;
      for (let r = 0; r <= Math.min(range.e.r, MAX_ROWS - 1); r++) {
        const row = [];
        for (let c = 0; c <= Math.min(range.e.c, MAX_COLS - 1); c++) {
          const cell = sheet[officeWorker.XLSX.utils.encode_cell({ r, c })];
          const text = String(cell?.w ?? cell?.v ?? "");
          const value = text.slice(0, Math.min(4096, budget));
          partial ||= text.length !== value.length;
          budget -= value.length;
          row.push(value);
        }
        rows.push(row);
      }
    }
    sheets.push({ title: name, rows });
  }
  if (!sheets.length) throw new Error();
  return { sheets, partial };
}

/** @param {string} ext @param {Uint8Array} bytes @returns {Promise<object>} */
async function parseOffice(ext, bytes) {
  if (!bytes.length || bytes.length > 32 * MiB) throw new Error();
  if (ext === "rtf") {
    if (bytes.length > 4 * MiB) throw new Error();
    const { stripRtf } = await import("../vendor/office/rtf/index.mjs");
    const data = new TextDecoder().decode(bytes);
    if (!/^\s*\{\\rtf/i.test(data)) throw new Error();
    return { blocks: [{ text: stripRtf(data) }] };
  }
  const compound = isCompound(bytes);
  const zip = bytes[0] === 80 && bytes[1] === 75;
  if (!compound && !zip && !/^fod[tsp]$/.test(ext)) throw new Error();
  if (/^(?:ppt|pps|pot)[xm]?$/.test(ext)) return presentation(bytes);
  if (/^(?:xls[bxm]?|xlt[xm]?|numbers)$/.test(ext)) return spreadsheet(bytes, compound);
  if (compound && /^(doc|dot)$/.test(ext)) return legacyWord(bytes);
  // For XML documents, use the browser XML parser in the host, not a document WebView.
  if (zip) {
    const name = /^do[ct][xm]$/.test(ext) ? "word/document.xml" : "content.xml";
    const { safeUnzipSync } = await import("../vendor/office/web-ppt/zip.js");
    bytes = safeUnzipSync(bytes, { limits, filter: part => part.name === name })[name];
  }
  if (!bytes || bytes.length > 8 * MiB) throw new Error();
  const xml = new TextDecoder().decode(bytes);
  if (/<!DOCTYPE|<!ENTITY|<\?xml-stylesheet/i.test(xml) || xml.split("<", 180001).length > 180000) throw new Error();
  return { xml };
}

self.onmessage = async ({ data }) => {
  try {
    self.postMessage(await parseOffice(data.ext, new Uint8Array(data.buffer)));
  } catch {
    // Do not leak internal paths, raw document strings, or parser diagnostics to the host.
    self.postMessage(null);
  }
};
