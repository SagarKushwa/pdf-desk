# PDF Desk

A free PDF editor that runs in your browser. Your files stay on your computer: nothing is uploaded.

## What it does

- Edit PDF, "Edit text": type over the text on the page, with wrapping, bold, italic, underline, alignment, size and colour
- Edit PDF, "Edit objects": move, resize, turn or delete what is already on a page: logos, pictures, drawings, blocks of text, comments, on one page or wherever the same thing repeats
- Edit PDF, "Remove for good": take words and pictures out of the copy you save
- Select text to copy, highlight or edit it
- Add text, dates and signatures
- Fill in forms
- Mark up: highlight, box, cloud, arrow, pen, stamps
- Measure distances, paths and areas on scaled drawings
- Reorder, turn, delete, combine and split pages
- Compress, or fit under a size you choose
- Find, go to a page by its number, and print
- Zoom by typing a number, or fit the width, height or whole page
- Light, dark or system theme, and side bars that fold away

The first save makes a new copy, and later saves go to that same copy. Your original is never changed, unless you pick the original itself in the Save window.

## Use it

Open `index.html` in a current version of Chrome or Edge. It is one file, so you can also download it and use it offline.

Several PDFs can be open at once, each in its own tab. "Compare" shows two PDFs side by side, or on top of each other, and lists what was added, removed or changed.

On the website, "Install app" on the start screen gives PDF Desk its own window and icon. It then also opens without internet and updates itself. In Windows it also appears under "Open with" when you right-click a PDF.

## Good to know

- "Remove for good" removes the words and pictures under the box from the copy you save. Lines and shapes that reach outside the box are only covered with white.
- "Edit objects" can't move form fields. On a scanned page the whole scan is one picture.
- Edited text does not flow on to the next page.
- Text can only be written in languages that use Latin letters.
- Unsaved work is kept in this browser for up to 14 days, so it can be brought back after a crash. Saving or discarding it removes it. Take care on shared computers.
- PDF Desk comes with no warranty. Check important documents before you send them.

## Build it

Needs Node.js 22 or later.

```
npm ci
npm run build
```

This writes `index.html`, `dist/PDF Desk.html`, `manifest.webmanifest` and `sw.js`. The code is in `src`.

## Licence

GNU Affero General Public License, version 3 or later. See [LICENSE](LICENSE). Other people's work used here is listed in [THIRD-PARTY.md](THIRD-PARTY.md).
