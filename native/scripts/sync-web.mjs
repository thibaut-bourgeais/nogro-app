// Copies the PWA files from the repo root into native/www, which Capacitor packages.
// The root stays the single source of truth: never edit native/www by hand.
import { cpSync, mkdirSync, rmSync } from "node:fs";

const root = new URL("../../", import.meta.url);
const www = new URL("../www/", import.meta.url);

// sw.js is left out on purpose: the service worker is for the browser, the app already ships its files.
const FILES = ["index.html", "app.js", "style.css", "manifest.webmanifest", "icon.svg", "icon-192.png", "icon-512.png", "privacypolicy.html"];

rmSync(www, { recursive: true, force: true });
mkdirSync(www, { recursive: true });
for (const f of FILES) cpSync(new URL(f, root), new URL(f, www));
console.log(`Copied ${FILES.length} files to native/www`);
