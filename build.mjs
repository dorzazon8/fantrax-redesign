// Bundles styles/fantrax.css + scripts/*.js into one userscript for iOS Safari
// (Userscripts app / Tampermonkey). Usage: node build.mjs -> dist/fantrax-redesign.user.js
// FX_CHANNEL=dev and FX_UPDATE_URL build the dev-preview variant.
import { readFileSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs';

const css = readFileSync('styles/fantrax.css', 'utf8');
const scripts = readdirSync('scripts')
  .filter((f) => f.endsWith('.js'))
  .map((f) => `// --- ${f}\n${readFileSync(`scripts/${f}`, 'utf8')}`)
  .join('\n');

const REPO = 'dorzazon8/fantrax-redesign';
const releaseUrl = `https://github.com/${REPO}/releases/latest/download/fantrax-redesign.user.js`;
const isDev = process.env.FX_CHANNEL === 'dev';
const name = isDev ? 'Fantrax Mobile Redesign (Dev)' : 'Fantrax Mobile Redesign';
const updateUrl = process.env.FX_UPDATE_URL ?? releaseUrl;
// CI passes FX_VERSION for release and dev builds; local builds fall back to the date.
const version = process.env.FX_VERSION ?? new Date().toISOString().slice(0, 10).replaceAll('-', '.');

const out = `// ==UserScript==
// @name         ${name}
// @description  Cleaner Fantrax NBA mobile UI
// @version      ${version}
// @updateURL    ${updateUrl}
// @downloadURL  ${updateUrl}
// @match        https://www.fantrax.com/*
// @run-at       document-end
// @grant        none
// ==/UserScript==

(() => {
  const style = document.createElement('style');
  style.id = 'fx-redesign';
  style.textContent = ${JSON.stringify(css)};
  document.head.append(style);
})();

${scripts}
`;

mkdirSync('dist', { recursive: true });
writeFileSync('dist/fantrax-redesign.user.js', out);
console.log('dist/fantrax-redesign.user.js', out.length, 'bytes');
