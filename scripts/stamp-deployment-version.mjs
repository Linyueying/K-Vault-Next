import { rm, writeFile } from 'node:fs/promises';

const file = new URL('./deployment-version.generated.json', import.meta.url);
const branch = process.env.CF_PAGES_BRANCH?.trim();
const commit = process.env.CF_PAGES_COMMIT_SHA?.trim().toLowerCase();

// Cloudflare injects these variables when building a Git deployment. Never
// infer a stable channel from a default branch, a URL, or a static release tag.
if (branch && /^[a-f0-9]{40}$/.test(commit || '') && !/^0{40}$/.test(commit)) {
  const channel = branch === 'main' || branch === 'dev' ? branch : 'other';
  await writeFile(file, JSON.stringify({ branch: channel, commit }) + '\n');
  console.log('Stamped deployment commit for ' + channel);
} else {
  // Do not accidentally reuse a marker from a previous local build.
  await rm(file, { force: true });
  console.log('No Cloudflare Git build metadata; deployment version check will show unknown.');
}
