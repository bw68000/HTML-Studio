# HTML-Studio
An HTML coding website aimed to work flawlessly on any web browser on any devices.

Write HTML, CSS and JavaScript in the browser (iPad, phone, PC) with a VS Code-style layout and a live preview: no install, no server.

**Open it:** https://bw68000.github.io/HTML-Studio/ (on iPad: Safari → Share → *Add to Home Screen*).

## Features
- **Split screen**: code and preview side by side (top / bottom on phones). Drag the divider to resize, double-tap it to reset.
- **Live preview**: updates as you type, only once the code is complete (no broken page while a tag is half typed). The dot shows **Live** or **Waiting**.
- **Live error checking** for HTML, CSS, JavaScript and JSON: a small dot next to the line number, a light tint on the line and a wavy underline, with the problem and how to fix it (hover, tap the dot, or tap the count in the status bar for the list). Problems on the line you are typing stay hidden until you leave that line.
- **W3C validators**: *Check with W3C* sends an HTML file to the official W3C validator and marks its results in the code; for CSS it opens the W3C CSS Validator with your code filled in. (W3C has no JSON validator; JSON is checked live.)
- **Explorer**: files and folders with create, rename and delete. Drag its edge to widen it (up to 1/6 of the screen); hover a name to see it in full.
- **Import**: files, a whole folder (PC/Mac), a `.zip` (best on iPad) or an old `.json` backup, either as a new project or added to the current one.
- **Export**: the whole project as a `.zip`, or the open file on its own.
- **Images, fonts, audio, video**: imported files work in the preview (`<img src="img/logo.png">`, CSS `url(...)`, `@font-face`).
- **Links between pages**: clicking `<a href="about.html">` in the preview opens that page.
- **Console**: `console.log()` output and errors appear under the preview.
- **Screen sizes**: preview as Phone, Tablet or Desktop.
- **Open in new tab**: view the page full screen.
- **Editor help**: auto-closing tags and brackets, matching tag highlight, suggestions while typing (Ctrl+Space), find / replace (search button or Ctrl/Cmd+F), `!` then Tab for an HTML skeleton.
- **iPad / phone symbol bar** above the keyboard: `< > / = " { } ;` and more, plus undo / redo.
- **Autosave** in the browser (IndexedDB).

## Hosting
Settings → Pages → *Deploy from a branch*, branch `main`, folder `/ (root)`.

## Limits
- Projects live in this browser only: clearing Safari's website data deletes them. Export a `.zip` regularly.
- Picking a whole folder does not work on iPad: zip the folder in the Files app (long-press → Compress) and import the `.zip`.
- The editor loads its libraries from cdnjs and jsDelivr, so it needs internet the first time. *Check with W3C* needs internet every time.
- Files over 15 MB are skipped on import.
- In the preview, `localStorage` works but is kept only until you reload HTML Studio. `fetch('file.json')` and `import` between JS modules don't work there.
