# PDF Desk for Windows

The same page as the website, in a window of its own (Electron). It adds PDF Desk to "Open with" for PDFs.

Get it from [Releases](https://github.com/SagarKushwa/pdf-desk/releases/latest): download the .exe and open it. It isn't signed, so Windows may warn about an unknown publisher: choose "More info", then "Run anyway".

## What it connects to

Only GitHub, to look for a new version when it starts. If there is one, it asks. Only after a yes does it download the update, which is installed when PDF Desk is closed. PDFs are never sent anywhere, and the page itself can't reach any server.

## How it is made

- `page.mjs` builds `app/index.html` from the editor's source in the folder above and rewords the sentences that speak of a browser. It stops if that text or the version no longer fits.
- `main.js`: windows, files opened from Windows, updates, and what may connect where. `preload.js` hands the page the PDFs it was opened with.
- `res/openwith.nsh`: "Open with" and Windows' list of default apps. It never makes itself the default.

## A new version

Set `version` in `package.json` (and `npm install --package-lock-only`) and push to `main`. The first two numbers must be the editor's; the third is free for changes to the Windows program alone. GitHub then builds it, tests it on Windows (`check/windows.mjs`: install, use, update, uninstall) and publishes the release that installed copies then offer. If a test fails, nothing is published.

Keep `appId`, `name`, `productName` and the address `app://pdf-desk/` as they are: installed copies find their updates, signatures and unsaved work by them.

Build it yourself with `npm ci` here and in the folder above, then `npm run build`.
