# Local, read-only Office preview assets

Pinned static files, not runtime npm dependencies. Only the document worker imports
these resources. No remote engine fallback, document URL, CDN font or installer is
required to use the local preview. Preserve these licenses and notices when copying.

| Directory | Original distribution and license | Selection / provenance |
| --- | --- | --- |
| web-ppt | [unStone/web-ppt](https://github.com/unStone/web-ppt), @web-ppt/core 0.8.0, MIT (unStone). Includes fflate, MIT (Arjun Barrett). See LICENSE and LICENSE-fflate. | Unmodified dist/core.js, geometry.js, parser-C9d4nRaU.js, zip.js, zip-dBMiX7Zm.js and comment-export-CpTHwH59.js. PPT and PPTX read-only slides, bounded ZIP reader. |
| sheetjs | [SheetJS CE 0.20.3](https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js), Apache-2.0. Copyright 2013-present SheetJS. | Unmodified official xlsx.full.min.js, verified byte-for-byte against @e965/xlsx 0.20.3. Only saved cell values are shown. No HTML export or calculation. |
| msdoc | [flyfish-dev/file-viewer](https://github.com/flyfish-dev/file-viewer), @file-viewer/doc 3.4.1, MIT (msdoc-viewer contributors). | Only dist/core/{binary,cfb,utils}.js and the dist/msdoc parser dependency graph. **Local change:** msdoc/parser.js replaces the objects.js import with no-op object and image extraction. Deliberately omits OLE, vector, deflate, HTML rendering, viewer and attachment code. No dependency on DOMPurify in the retained modules. |
| rtf | [vinsonconsulting/rtf-to-text](https://github.com/vinsonconsulting/rtf-to-text), rtf-to-text 0.1.1, Apache-2.0 (Jim Vinson). | Unmodified dist/index.mjs. Extract text only. |

SHA-256 of upstream downloads (npm tarballs obtained with npm pack --ignore-scripts):

    9a9bd498b3fe478a27a5d16ca1b3e23107de78f68351797d968b5d193ee97373  web-ppt-core-0.8.0.tgz
    61fd5061e2fc8e5e3e3129f7f2fec7bd78a313e1bf4becbf1cc1cc9998d141dc  fflate-0.8.2.tgz (license text)
    cc015130aa8521e7f088f88898eba949ccdcbfb38df0bd129b44b7273c3a6f41  xlsx.full.min.js
    f93cd23533d5356f34d4b24ea48431f8cf8945d1ae1bd2045ab5d92163c82bb2  e965-xlsx-0.20.3.tgz (license text)
    d92bc511735b93d10308151593cd26254162579b0242e9832d5237e06774542d  file-viewer-doc-3.4.1.tgz
    afbafd2e46314141d444a7630b54c83eaba260e988fd0b90add5dfd67fc3b18d  rtf-to-text-0.1.1.tgz

When upgrading, recheck the worker CSP, the no-object patch, the loader graph,
the ZIP bounds, and the real-entry fixtures in scripts/test-preview-office-browser.mjs.
Do not enable library HTML rendering or use active SVG as a document.
