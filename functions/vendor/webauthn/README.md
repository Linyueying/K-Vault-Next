# SimpleWebAuthn verification bundle

The checked-in server bundle exports the registration and authentication option and verification functions from `@simplewebauthn/server` 14.1.0. It targets browser Web Crypto for Pages Functions. The browser asset is the upstream `@simplewebauthn/browser` 14.0.0 UMD bundle. Pages does not install dependencies or run a build step.

For a vendor update, install the pinned server and browser releases in a temporary directory. Bundle the four named exports from the server package with `esbuild 0.27.3 --bundle --platform=browser --target=es2022 --format=esm --minify --legal-comments=eof`. Use the metafile to collect the versions and license texts of the bundled packages. Copy the upstream browser package's `dist/bundle/index.umd.min.js` and license.

- Server SHA-256 `cfee790434f375e388cf1f3c70045a43f08b3f03ee6a79d8550070dc4e140a8f`
- Browser SHA-256 `29bb0699b45bc39a350d992a13bfc1a4d40d89531390581e1f57f1142c6e221d`
