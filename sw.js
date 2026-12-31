// Keeps a copy of PDF Desk on the computer, so the installed app opens without internet.
// build.mjs fills in the version and the fingerprint of the page. PDFs never pass through here.
const CACHE = "pdf-desk-1.17.0-2deed7ec", PAGE = "2deed7ec3c993548a0d027c5bc6410de57dbc281dd53fdc475a6b58497eeb545";
const FILES = ["./", "manifest.webmanifest", "icons/icon-192.png", "icons/icon-512.png", "icons/maskable-512.png"];
const home = new URL("./", self.location).href;

self.addEventListener("install", (e) => e.waitUntil((async () => {
  const got = await Promise.all(FILES.map((f) => fetch(new Request(f, { cache: "reload" }))));
  if (got.some((r) => !r.ok)) throw new Error("A file is missing.");
  // Right after a release the server can still hand out the old page for a moment. Then this is tried again next time.
  const sum = await crypto.subtle.digest("SHA-256", await got[0].clone().arrayBuffer());
  if ([...new Uint8Array(sum)].map((b) => b.toString(16).padStart(2, "0")).join("") !== PAGE) throw new Error("The page does not match this version.");
  const c = await caches.open(CACHE);
  await Promise.all(FILES.map((f, i) => c.put(f, got[i])));
})()));

self.addEventListener("activate", (e) => e.waitUntil((async () => {
  // Other pages at this address may keep copies too, so only our own old ones go.
  for (const k of await caches.keys()) if (k.startsWith("pdf-desk-") && k !== CACHE) await caches.delete(k);
  await self.clients.claim();
})()));

self.addEventListener("message", (e) => { if (e.data === "use-new-version") self.skipWaiting(); });

self.addEventListener("fetch", (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET" || u.origin !== self.location.origin) return;
  const at = u.origin + u.pathname, key = at === home || at === home + "index.html" ? home : FILES.slice(1).map((f) => home + f).find((f) => f === at);
  if (key) e.respondWith(caches.open(CACHE).then((c) => c.match(key)).catch(() => null).then((r) => r || fetch(e.request)));
});
