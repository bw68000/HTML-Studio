(() => {
  'use strict';

  const DB_NAME = 'htmlstudio';
  const DB_STORE = 'kv';
  const LEGACY_KEY = 'htmlstudio.project.v1'; // older versions saved in localStorage
  const UI_KEY = 'htmlstudio.ui.v1';
  const MAX_IMPORT_BYTES = 15 * 1024 * 1024;
  const $ = (sel) => document.querySelector(sel);
  const body = document.body;

  const boilerplate = (title) => `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
</head>
<body>

</body>
</html>
`;

  const STARTER = {
    files: {
      'index.html': `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>My Page</title>
  <link rel="stylesheet" href="css/style.css">
</head>
<body>
  <h1>Hello from HTML Studio</h1>
  <p>Edit this file and watch the preview update.</p>
  <button id="btn">Click me</button>

  <script src="js/script.js"></script>
</body>
</html>
`,
      'css/style.css': `body {
  font-family: system-ui, sans-serif;
  text-align: center;
  padding: 2rem;
}

h1 {
  color: #007acc;
}
`,
      'js/script.js': `document.getElementById('btn').addEventListener('click', () => {
  console.log('Button clicked!');
  alert('It works!');
});
`
    },
    folders: []
  };

  const ICONS = {
    chevron: '<svg viewBox="0 0 24 24"><path d="m9 18 6-6-6-6"/></svg>',
    plus: '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>',
    rename: '<svg viewBox="0 0 24 24"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>',
    trash: '<svg viewBox="0 0 24 24"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>'
  };

  // Files with these extensions are stored as data: URLs; everything else is text.
  const MIME = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
    ico: 'image/x-icon', bmp: 'image/bmp', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', mp4: 'video/mp4',
    webm: 'video/webm', woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', pdf: 'application/pdf'
  };

  // ---------- State ----------
  let project = { files: {}, folders: [] }; // { files: { path: text or data URL }, folders: [path] }
  let storage = 'idb';
  const ui = loadUi();                      // { ratio, side, preview, device, console }
  const docs = new Map();                   // path -> CodeMirror.Doc (keeps undo history per file)
  let tabs = [];
  let active = null;
  const expanded = new Set();
  let switching = false;
  let saveTimer = null;
  let previewTimer = null;
  let typingLine = -1; // line being typed on: its problems stay hidden until you leave it
  let shown = [];       // problems currently displayed
  let lineMarks = [];   // [{ doc, handle, cls }]
  let w3c = null;       // { path, text, list } from the last W3C check

  // ---------- Path helpers ----------
  const basename = (p) => p.slice(p.lastIndexOf('/') + 1);
  const dirname = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
  const joinPath = (dir, name) => (dir ? dir + '/' + name : name);
  const extOf = (p) => (basename(p).includes('.') ? p.split('.').pop().toLowerCase() : '');
  const isBinary = (p) => MIME[extOf(p)] !== undefined;
  const isHtml = (p) => /\.html?$/i.test(p || '');

  function normalize(path) {
    const out = [];
    for (const part of String(path).replace(/\\/g, '/').split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') out.pop(); else out.push(part);
    }
    return out.join('/');
  }

  function allFolders() {
    const set = new Set(project.folders);
    for (const p of Object.keys(project.files)) {
      const parts = p.split('/');
      for (let i = 1; i < parts.length; i++) set.add(parts.slice(0, i).join('/'));
    }
    return [...set].sort();
  }

  const exists = (path) => project.files[path] !== undefined || allFolders().includes(path);

  function nameError(name, folder, current) {
    if (!name) return 'Enter a name.';
    if (name === '.' || name === '..' || /[\/\\:*?"<>|]/.test(name)) return 'A name cannot contain / \\ : * ? " < > |';
    const path = joinPath(folder, name);
    if (path !== current && exists(path)) return '"' + name + '" already exists here.';
    return null;
  }

  const LANGS = {
    html: ['htmlmixed', 'HTML'], htm: ['htmlmixed', 'HTML'], css: ['css', 'CSS'], js: ['javascript', 'JavaScript'],
    mjs: ['javascript', 'JavaScript'], json: [{ name: 'javascript', json: true }, 'JSON'], svg: ['xml', 'SVG'],
    xml: ['xml', 'XML'], md: ['text/plain', 'Markdown']
  };
  const modeFor = (path) => (LANGS[extOf(path)] || ['text/plain'])[0];
  const langName = (path) => (isBinary(path) ? extOf(path).toUpperCase() : (LANGS[extOf(path)] || [0, 'Plain Text'])[1]);

  // ---------- Storage (IndexedDB: room for images; localStorage as fallback) ----------
  let dbPromise = null;
  function db() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        if (!window.indexedDB) return reject(new Error('IndexedDB unavailable'));
        // Safari can leave indexedDB.open() hanging: give up after 4 s and use localStorage.
        const timer = setTimeout(() => reject(new Error('IndexedDB timed out')), 4000);
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => req.result.createObjectStore(DB_STORE);
        req.onsuccess = () => { clearTimeout(timer); resolve(req.result); };
        req.onerror = () => { clearTimeout(timer); reject(req.error); };
      });
    }
    return dbPromise;
  }

  // Every key/value in the store: 'meta' plus one 'f:<path>' entry per file.
  async function idbReadAll() {
    const d = await db();
    return new Promise((resolve, reject) => {
      const out = {};
      const req = d.transaction(DB_STORE).objectStore(DB_STORE).openCursor();
      req.onsuccess = () => {
        const c = req.result;
        if (c) { out[c.key] = c.value; c.continue(); } else resolve(out);
      };
      req.onerror = () => reject(req.error);
    });
  }

  // Each file is its own record, so a save only rewrites the files that changed
  // (not every image on every keystroke).
  let saved = new Map(); // path -> content as last written
  async function idbSaveChanges() {
    const d = await db();
    const snap = new Map(Object.entries(project.files));
    await new Promise((resolve, reject) => {
      const tx = d.transaction(DB_STORE, 'readwrite');
      const st = tx.objectStore(DB_STORE);
      for (const [p, c] of snap) if (saved.get(p) !== c) st.put(c, 'f:' + p);
      for (const p of saved.keys()) if (!snap.has(p)) st.delete('f:' + p);
      st.put({ v: 2, folders: project.folders }, 'meta');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    saved = snap;
  }

  function cleanProject(p) {
    if (!p || !p.files || typeof p.files !== 'object') return null;
    const files = {};
    for (const [k, v] of Object.entries(p.files)) {
      const path = normalize(k);
      if (path) files[path] = String(v ?? '');
    }
    const folders = Array.isArray(p.folders) ? p.folders.map(normalize).filter(Boolean) : [];
    return { files, folders };
  }

  async function loadProject() {
    try {
      const all = await idbReadAll();
      if (all.meta) {
        const files = {};
        for (const k of Object.keys(all)) if (k.startsWith('f:')) files[k.slice(2)] = all[k];
        const p = cleanProject({ files, folders: all.meta.folders });
        saved = new Map(Object.entries(p.files));
        return p;
      }
    } catch (e) {
      storage = 'local';
    }
    // First run after updating from the localStorage version: bring that project over.
    try {
      const raw = localStorage.getItem(LEGACY_KEY);
      if (raw) {
        let parsed = null;
        try { parsed = JSON.parse(raw); } catch (e) { /* handled below */ }
        const p = cleanProject(parsed);
        if (p) return p;
        localStorage.setItem(LEGACY_KEY + '.corrupt', raw); // never silently replace unreadable data
      }
    } catch (e) { /* storage unavailable */ }
    return JSON.parse(JSON.stringify(STARTER));
  }

  let loaded = false; // never save before the stored project has been read

  async function saveNow() {
    clearTimeout(saveTimer);
    saveTimer = null;
    if (!loaded) return;
    try {
      if (storage === 'idb') {
        await idbSaveChanges();
        // The old copy is no longer needed once the project is safely in IndexedDB.
        try { localStorage.removeItem(LEGACY_KEY); } catch (e) { /* ignore */ }
      } else {
        localStorage.setItem(LEGACY_KEY, JSON.stringify(project));
      }
      setStatus('✓ Saved');
    } catch (e) {
      setStatus('⚠ Save failed (storage full or blocked): export your project!');
    }
  }

  function save() {
    clearTimeout(saveTimer);
    setStatus('● Saving…');
    saveTimer = setTimeout(saveNow, 400);
  }

  function loadUi() {
    let u = {};
    try { u = JSON.parse(localStorage.getItem(UI_KEY)) || {}; } catch (e) { /* defaults */ }
    return {
      ratio: typeof u.ratio === 'number' ? u.ratio : 0.5,
      side: typeof u.side === 'number' ? u.side : 200,
      preview: u.preview !== false,
      device: typeof u.device === 'number' ? u.device : 0,
      console: !!u.console
    };
  }

  function saveUi() {
    try { localStorage.setItem(UI_KEY, JSON.stringify(ui)); } catch (e) { /* layout prefs are optional */ }
  }

  function setStatus(text) { $('#status').textContent = text; }

  // ---------- In-app popup (instead of the browser's prompt/confirm/alert) ----------
  let modalOpen = false;

  // buttons: [{ label, value, primary, danger, sub, action }]. "action" runs inside the click itself,
  // which iOS needs before it will open a file picker.
  function ask({ title, text = '', input = null, buttons, validate }) {
    return new Promise((resolve) => {
      const wrap = $('#modal');
      const form = $('#modal-form');
      const inp = $('#modal-input');
      const err = $('#modal-error');
      const box = $('#modal-buttons');
      const lastFocus = document.activeElement;

      $('#modal-title').textContent = title;
      $('#modal-text').textContent = text;
      err.textContent = '';
      inp.hidden = !input;
      if (input) {
        inp.value = input.value || '';
        inp.placeholder = input.placeholder || '';
      }

      const done = (value) => {
        if (!modalOpen) return;
        modalOpen = false;
        wrap.hidden = true;
        form.onsubmit = null;
        wrap.onkeydown = null;
        wrap.onclick = null;
        if (lastFocus && lastFocus.focus && lastFocus !== document.body) lastFocus.focus();
        resolve(value);
      };

      box.innerHTML = '';
      box.classList.toggle('stack', buttons.some((b) => b.sub));
      let primary = null;
      for (const b of buttons) {
        const el = document.createElement('button');
        el.type = b.primary ? 'submit' : 'button';
        el.className = 'btn' + (b.primary ? ' primary' : '') + (b.danger ? ' danger' : '');
        el.textContent = b.label;
        if (b.sub) {
          const small = document.createElement('small');
          small.textContent = b.sub;
          el.appendChild(small);
        }
        if (b.primary) primary = b;
        else el.addEventListener('click', () => { if (b.action) b.action(); done(b.value); });
        box.appendChild(el);
      }

      form.onsubmit = (e) => {
        e.preventDefault();
        if (!primary) return;
        const value = input ? inp.value.trim() : primary.value;
        const msg = input && validate ? validate(value) : null;
        if (msg) {
          err.textContent = msg;
          inp.focus();
          return;
        }
        if (primary.action) primary.action();
        done(input ? value : primary.value);
      };
      wrap.onkeydown = (e) => { if (e.key === 'Escape') { e.preventDefault(); done(null); } };
      wrap.onclick = (e) => { if (e.target === wrap) done(null); }; // tap outside = cancel

      modalOpen = true;
      wrap.hidden = false;
      // Focus right away (not in a timeout): iOS only opens the keyboard during the tap itself.
      if (input) {
        inp.focus();
        const dot = inp.value.lastIndexOf('.');
        inp.setSelectionRange(0, dot > 0 ? dot : inp.value.length);
      } else {
        (box.querySelector('.primary') || box.lastElementChild).focus();
      }
    });
  }

  const askName = (title, value, validate, ok) => ask({
    title,
    input: { value, placeholder: 'e.g. about.html, style.css, app.js' },
    validate,
    buttons: [{ label: 'Cancel', value: null }, { label: ok, primary: true }]
  });
  const confirmBox = (title, text, ok, danger) => ask({
    title, text, buttons: [{ label: 'Cancel', value: false }, { label: ok, value: true, primary: true, danger }]
  });
  const notice = (title, text) => ask({ title, text, buttons: [{ label: 'OK', value: true, primary: true }] });

  // ---------- Editor ----------
  function tabKey(ed) {
    if (ed.somethingSelected()) return ed.indentSelection('add');
    const c = ed.getCursor();
    const before = ed.getLine(c.line).slice(0, c.ch);
    // "!" then Tab in an HTML file = page skeleton, like Emmet in VS Code.
    if (isHtml(active) && before.trim() === '!') {
      const start = { line: c.line, ch: before.indexOf('!') };
      const text = boilerplate(basename(active).replace(/\.html?$/i, ''));
      ed.replaceRange(text, start, c);
      const bodyLine = start.line + text.split('\n').findIndex((l) => l.startsWith('<body>')) + 1;
      ed.setCursor({ line: bodyLine, ch: 2 });
      return;
    }
    ed.replaceSelection('  ', 'end');
  }

  const cm = CodeMirror($('#editor'), {
    value: '',
    lineNumbers: true,
    lineWrapping: true,
    indentUnit: 2,
    tabSize: 2,
    indentWithTabs: false,
    inputStyle: 'contenteditable', // better with iPad keyboards
    autoCloseTags: true,
    autoCloseBrackets: true,
    matchTags: { bothTags: true },
    matchBrackets: true,
    styleActiveLine: true,
    gutters: ['CodeMirror-linenumbers', 'CodeMirror-lint-markers'],
    lint: { getAnnotations: () => (loaded ? lintAnnotations() : []), delay: 500 }, // nothing to check before the project loads
    extraKeys: {
      'Ctrl-S': () => saveNow(),
      'Cmd-S': () => saveNow(),
      'Ctrl-Space': 'autocomplete',
      'Ctrl-F': 'findPersistent',
      'Cmd-F': 'findPersistent',
      'Ctrl-H': 'replace',
      'Cmd-Alt-F': 'replace',
      Tab: tabKey
    }
  });

  cm.on('change', (ed, change) => {
    if (switching || !active || isBinary(active)) return;
    // Your own typing (not code changes like undo or import): hide problems on that line until you leave it.
    if (change.origin && /^(\+input|\+delete|\*compose|paste)$/.test(change.origin)) typingLine = ed.getCursor().line;
    project.files[active] = cm.getValue();
    save();
    schedulePreview();
  });

  // Suggestions while typing: tags/attributes in HTML, properties in CSS, names in JS.
  cm.on('inputRead', (ed, change) => {
    if (ed.state.completionActive || change.origin !== '+input') return;
    const ch = change.text.join('');
    if (!/^[\w<-]$/.test(ch)) return;
    const pos = ed.getCursor();
    if (/comment|string/.test(ed.getTokenTypeAt(pos) || '')) return;
    const mode = ed.getModeAt(pos).name;
    if (mode === 'javascript' && !/^\w$/.test(ch)) return;
    ed.showHint({ completeSingle: false });
  });

  cm.on('cursorActivity', () => {
    const c = cm.getCursor();
    if (typingLine !== -1 && c.line !== typingLine) {
      typingLine = -1; // left the line: show its problems again
      cm.performLint();
    }
    $('#cursor').textContent = active && !isBinary(active) ? `Ln ${c.line + 1}, Col ${c.ch + 1}` : '';
  });

  const refreshEditor = () => requestAnimationFrame(() => { cm.refresh(); fitDevice(); });

  function getDoc(path) {
    let doc = docs.get(path);
    if (!doc) {
      doc = CodeMirror.Doc(project.files[path], modeFor(path));
      docs.set(path, doc);
    }
    return doc;
  }

  function showMedia(path) {
    const view = $('#media-view');
    view.innerHTML = '';
    view.classList.toggle('show', !!path);
    if (!path) return;
    const url = project.files[path];
    const kind = (MIME[extOf(path)] || '').split('/')[0];
    let el;
    if (kind === 'image') { el = document.createElement('img'); el.alt = basename(path); }
    else if (kind === 'video' || kind === 'audio') { el = document.createElement(kind); el.controls = true; }
    if (el && url.startsWith('data:')) { el.src = url; view.appendChild(el); }
    const info = document.createElement('div');
    const kb = Math.round((url.length - url.indexOf(',') - 1) * 0.75 / 1024);
    info.textContent = basename(path) + ' · ' + kb + ' KB' + (el ? '' : ' · This file type has no preview');
    view.appendChild(info);
  }

  function setActive(path) {
    active = path;
    switching = true;
    clearLineMarks();
    typingLine = -1;
    $('#w3c-note').textContent = '';
    const media = path && isBinary(path);
    if (path && !media) {
      cm.swapDoc(getDoc(path));
      cm.setOption('readOnly', false);
    } else {
      cm.swapDoc(CodeMirror.Doc(path ? '' : 'Open or create a file from the explorer.', 'text/plain'));
      cm.setOption('readOnly', 'nocursor');
    }
    switching = false;
    showMedia(media ? path : null);
    $('#crumb').textContent = path ? path.split('/').join('  ›  ') : '';
    $('#lang').textContent = path ? langName(path) : '';
    CodeMirror.signal(cm, 'cursorActivity', cm);
    cm.performLint();
    renderTabs();
    renderTree();
    schedulePreview();
  }

  function openFile(path) {
    if (!tabs.includes(path)) tabs.push(path);
    setActive(path);
    if (isNarrow()) setExplorer(false);
  }

  function closeTab(path) {
    const i = tabs.indexOf(path);
    if (i === -1) return;
    tabs.splice(i, 1);
    if (active === path) setActive(tabs[Math.min(i, tabs.length - 1)] || null);
    else renderTabs();
  }

  // ---------- Tabs ----------
  function badge(path) {
    const map = { html: ['<>', 'html'], htm: ['<>', 'html'], css: ['#', 'css'], js: ['JS', 'js'], mjs: ['JS', 'js'], json: ['{}', 'json'], svg: ['◇', 'svg'] };
    const [text, cls] = map[extOf(path)] || (isBinary(path) ? ['▣', 'img'] : ['≡', 'txt']);
    const el = document.createElement('span');
    el.className = 'badge b-' + cls;
    el.textContent = text;
    return el;
  }

  function renderTabs() {
    const el = $('#tabs');
    el.innerHTML = '';
    for (const p of tabs) {
      const tab = document.createElement('div');
      tab.className = 'tab' + (p === active ? ' active' : '');
      tab.title = p;
      const name = document.createElement('span');
      name.textContent = basename(p);
      const x = document.createElement('span');
      x.className = 'x';
      x.textContent = '×';
      x.title = 'Close';
      x.addEventListener('click', (e) => { e.stopPropagation(); closeTab(p); });
      tab.append(badge(p), name, x);
      tab.addEventListener('click', () => setActive(p));
      el.appendChild(tab);
    }
    const current = el.querySelector('.tab.active');
    if (current) current.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  // ---------- Explorer ----------
  function makeNode({ depth, label, title, lead, isActive, onClick, actions }) {
    const node = document.createElement('div');
    node.className = 'node' + (isActive ? ' active' : '');
    node.style.paddingLeft = 8 + depth * 14 + 'px';
    node.title = title; // full name, in case it is cut off

    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = label;

    const acts = document.createElement('span');
    acts.className = 'acts';
    for (const [icon, tip, fn] of actions) {
      const b = document.createElement('button');
      b.className = 'icon-btn sm';
      b.innerHTML = ICONS[icon];
      b.title = tip;
      b.setAttribute('aria-label', tip);
      b.addEventListener('click', (e) => { e.stopPropagation(); fn(); });
      acts.appendChild(b);
    }

    node.append(...lead, name, acts);
    node.addEventListener('click', onClick);
    return node;
  }

  function renderTree() {
    const tree = $('#tree');
    tree.innerHTML = '';
    const folders = allFolders();
    const files = Object.keys(project.files).sort();
    if (!folders.length && !files.length) {
      const empty = document.createElement('div');
      empty.className = 'log-empty';
      empty.textContent = 'No files yet. Create one with the buttons above, or import a folder or .zip.';
      tree.appendChild(empty);
      return;
    }
    const childrenOf = (list, parent) => {
      const prefix = parent ? parent + '/' : '';
      return list.filter((p) => p.startsWith(prefix) && p.length > prefix.length && !p.slice(prefix.length).includes('/'));
    };

    const build = (parent, depth) => {
      for (const folder of childrenOf(folders, parent)) {
        const open = expanded.has(folder);
        const chev = document.createElement('span');
        chev.className = 'chev' + (open ? ' open' : '');
        chev.innerHTML = ICONS.chevron;
        tree.appendChild(makeNode({
          depth, label: basename(folder), title: folder, lead: [chev],
          onClick: () => { open ? expanded.delete(folder) : expanded.add(folder); renderTree(); },
          actions: [
            ['plus', 'New file here', () => newFile(folder)],
            ['rename', 'Rename', () => renamePath(folder, true)],
            ['trash', 'Delete', () => deletePath(folder, true)]
          ]
        }));
        if (open) build(folder, depth + 1);
      }
      for (const file of childrenOf(files, parent)) {
        const spacer = document.createElement('span');
        spacer.className = 'chev';
        tree.appendChild(makeNode({
          depth, label: basename(file), title: file, lead: [spacer, badge(file)], isActive: file === active,
          onClick: () => openFile(file),
          actions: [
            ['rename', 'Rename', () => renamePath(file, false)],
            ['trash', 'Delete', () => deletePath(file, false)]
          ]
        }));
      }
    };
    build('', 0);
  }

  // ---------- File operations ----------
  async function newFile(folder) {
    const name = await askName(folder ? 'New file in ' + folder : 'New file', '', (n) => nameError(n, folder), 'Create');
    if (!name) return;
    const path = joinPath(folder, name);
    project.files[path] = isHtml(path) ? boilerplate(name.replace(/\.html?$/i, '')) : '';
    if (folder) expanded.add(folder);
    save();
    openFile(path);
  }

  async function newFolder(parent) {
    const name = await ask({
      title: 'New folder',
      input: { value: '', placeholder: 'e.g. images, css, pages' },
      validate: (n) => nameError(n, parent),
      buttons: [{ label: 'Cancel', value: null }, { label: 'Create', primary: true }]
    });
    if (!name) return;
    const path = joinPath(parent, name);
    project.folders.push(path);
    expanded.add(path);
    save();
    renderTree();
  }

  async function renamePath(oldPath, isFolder) {
    const folder = dirname(oldPath);
    const name = await askName('Rename', basename(oldPath), (n) => nameError(n, folder, oldPath), 'Rename');
    if (!name || name === basename(oldPath)) return;
    const newPath = joinPath(folder, name);

    const move = (p) => (isFolder ? newPath + p.slice(oldPath.length) : newPath);
    const affected = Object.keys(project.files).filter((p) => (isFolder ? p.startsWith(oldPath + '/') : p === oldPath));

    for (const p of affected) {
      const np = move(p);
      project.files[np] = project.files[p];
      delete project.files[p];
      docs.delete(p); // recreated on open, with the right syntax mode for the new extension
      tabs = tabs.map((t) => (t === p ? np : t));
      if (active === p) active = np;
    }
    if (isFolder) {
      project.folders = project.folders.map((f) => (f === oldPath || f.startsWith(oldPath + '/') ? move(f) : f));
      for (const f of [...expanded]) {
        if (f === oldPath || f.startsWith(oldPath + '/')) { expanded.delete(f); expanded.add(move(f)); }
      }
    }
    save();
    setActive(active);
  }

  async function deletePath(path, isFolder) {
    const what = isFolder ? 'the folder "' + path + '" and everything in it' : '"' + path + '"';
    if (!(await confirmBox('Delete?', 'Delete ' + what + '?\nThis cannot be undone.', 'Delete', true))) return;

    const gone = Object.keys(project.files).filter((p) => (isFolder ? p.startsWith(path + '/') : p === path));
    for (const p of gone) {
      delete project.files[p];
      docs.delete(p);
    }
    if (isFolder) project.folders = project.folders.filter((f) => f !== path && !f.startsWith(path + '/'));
    tabs = tabs.filter((t) => !gone.includes(t));
    save();
    setActive(gone.includes(active) ? tabs[0] || null : active);
  }

  // ---------- Download / export ----------
  function downloadUrl(filename, url) {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  function downloadBlob(filename, blob) {
    const url = URL.createObjectURL(blob);
    downloadUrl(filename, url);
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  function downloadActive() {
    if (!active) return notice('No file open', 'Open a file first, then download it.');
    const content = project.files[active];
    if (isBinary(active) && content.startsWith('data:')) downloadUrl(basename(active), content);
    else downloadBlob(basename(active), new Blob([content], { type: 'text/plain' }));
  }

  // Returns true only if the .zip was really produced.
  async function exportZip() {
    if (!window.JSZip) {
      await notice('Export unavailable', 'The zip tool did not load. Check your internet connection and reload.');
      return false;
    }
    try {
      const zip = new JSZip();
      for (const f of project.folders) zip.folder(f);
      for (const [p, content] of Object.entries(project.files)) {
        if (isBinary(p) && content.startsWith('data:')) zip.file(p, content.slice(content.indexOf(',') + 1), { base64: true });
        else zip.file(p, content);
      }
      const stamp = new Date().toISOString().slice(0, 10);
      downloadBlob('html-studio-' + stamp + '.zip', await zip.generateAsync({ type: 'blob' }));
      return true;
    } catch (e) {
      await notice('Export failed', String(e.message || e));
      return false;
    }
  }

  // ---------- Import ----------
  function readAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = () => reject(r.error);
      r.readAsDataURL(file);
    });
  }

  const skipName = (path) => path.split('/').some((part) => part === '__MACOSX' || part === '.DS_Store' || part === 'Thumbs.db');

  // entries: [{ path, read: () => Promise<string> , size }]
  async function loadEntries(entries) {
    const out = [];
    const skipped = [];
    for (const e of entries) {
      const path = normalize(e.path);
      if (!path || skipName(path)) continue;
      if (e.size > MAX_IMPORT_BYTES) { skipped.push(basename(path)); continue; }
      out.push({ path, content: await e.read() });
    }
    return { files: out, skipped };
  }

  // If every path starts with the same folder ("my-site/..."), return that folder name.
  function commonRoot(paths) {
    if (!paths.length || !paths.every((p) => p.includes('/'))) return null;
    const first = paths[0].split('/')[0];
    return paths.every((p) => p.split('/')[0] === first) ? first : null;
  }

  async function chooseImportMode(label) {
    return ask({
      title: 'Import ' + label,
      text: 'How do you want to bring it in?',
      buttons: [
        { label: 'Open as my project', sub: 'Replaces the files you have now', value: 'replace' },
        { label: 'Add to my project', sub: 'Keeps your files; same names get overwritten', value: 'add' },
        { label: 'Cancel', value: null }
      ]
    });
  }

  // opts.keepRoot: a backup's paths are exact, never strip a shared top folder. opts.folders: empty folders to keep.
  async function applyImport(files, mode, folderName, opts = {}) {
    if (!files.length) return notice('Nothing imported', 'No usable files were found.');
    const root = opts.keepRoot ? null : commonRoot(files.map((f) => f.path));

    if (mode === 'replace') {
      const choice = await ask({
        title: 'Replace your project?',
        text: 'Your current files will be removed. Export them first if you want to keep a copy.',
        buttons: [
          { label: 'Cancel', value: null },
          { label: 'Export first', value: 'export' },
          { label: 'Replace', value: 'replace', primary: true, danger: true }
        ]
      });
      if (!choice) return;
      if (choice === 'export' && !(await exportZip())) return;
      project = { files: {}, folders: [] };
      for (const f of files) project.files[root ? f.path.slice(root.length + 1) : f.path] = f.content;
      if (opts.folders) project.folders = opts.folders.slice();
      previewStore = {};
      docs.clear();
      tabs = [];
      expanded.clear();
      allFolders().forEach((f) => expanded.add(f));
      lastTarget = null;
      save();
      const start = project.files['index.html'] !== undefined ? 'index.html' : Object.keys(project.files).find(isHtml) || Object.keys(project.files)[0];
      if (start) openFile(start); else setActive(null);
      return;
    }

    // Add: files go into the open file's folder; a folder or zip keeps its own top folder.
    const base = folderName === undefined ? (active ? dirname(active) : '') : '';
    const target = (p) => joinPath(base, root || folderName === undefined ? p : joinPath(folderName, p));
    const clashes = files.filter((f) => project.files[target(f.path)] !== undefined);
    if (clashes.length && !(await confirmBox('Overwrite files?', clashes.length + ' file(s) already exist and will be replaced:\n' +
      clashes.slice(0, 5).map((f) => target(f.path)).join('\n') + (clashes.length > 5 ? '\n…' : ''), 'Overwrite', true))) return;
    for (const f of files) {
      const p = target(f.path);
      project.files[p] = f.content;
      docs.delete(p);
      for (let d = dirname(p); d; d = dirname(d)) expanded.add(d);
    }
    save();
    const firstHtml = files.map((f) => target(f.path)).find(isHtml);
    if (active && files.some((f) => target(f.path) === active)) setActive(active); // show the new content
    openFile(firstHtml || target(files[0].path));
  }

  const fileEntry = (file, path) => ({
    path, size: file.size,
    read: async () => (isBinary(path) ? readAsDataUrl(file) : (await file.text()).replace(/\r\n?/g, '\n'))
  });

  function reportSkipped(skipped) {
    if (skipped.length) notice('Some files were skipped', 'Files over 15 MB are not imported:\n' + skipped.join('\n'));
  }

  async function importPickedFiles(input) {
    const list = [...input.files];
    input.value = '';
    if (!list.length) return;
    const { files, skipped } = await loadEntries(list.map((f) => fileEntry(f, f.name)));
    await applyImport(files, 'add');
    reportSkipped(skipped);
  }

  async function importPickedFolder(input) {
    const list = [...input.files];
    input.value = '';
    if (!list.length) return;
    const { files, skipped } = await loadEntries(list.map((f) => fileEntry(f, f.webkitRelativePath || f.name)));
    const mode = await chooseImportMode('folder');
    if (!mode) return;
    await applyImport(files, mode, '');
    reportSkipped(skipped);
  }

  async function importArchive(input) {
    const file = input.files[0];
    input.value = '';
    if (!file) return;
    try {
      if (/\.json$/i.test(file.name)) {
        const p = cleanProject(JSON.parse(await file.text()));
        if (!p) return notice('Not a backup', 'This .json file is not an HTML Studio backup.');
        const mode = await chooseImportMode('backup');
        if (!mode) return;
        await applyImport(Object.entries(p.files).map(([path, content]) => ({ path, content })), mode, '', { keepRoot: true, folders: p.folders });
        return;
      }
      if (!window.JSZip) return notice('Import unavailable', 'The zip tool did not load. Check your internet connection and reload.');
      const zip = await JSZip.loadAsync(file);
      const entries = [];
      zip.forEach((path, entry) => {
        if (entry.dir) return;
        const ext = extOf(path);
        entries.push({
          path,
          size: 0, // size is checked after unzipping below
          read: async () => (isBinary(path)
            ? 'data:' + MIME[ext] + ';base64,' + (await entry.async('base64'))
            : (await entry.async('string')).replace(/\r\n?/g, '\n'))
        });
      });
      const { files, skipped } = await loadEntries(entries);
      const big = files.filter((f) => f.content.length > MAX_IMPORT_BYTES * 1.4);
      const kept = files.filter((f) => !big.includes(f));
      const mode = await chooseImportMode('.zip');
      if (!mode) return;
      await applyImport(kept, mode, '');
      reportSkipped(skipped.concat(big.map((f) => basename(f.path))));
    } catch (e) {
      notice('Import failed', 'This file could not be read: ' + (e.message || e));
    }
  }

  function importMenu() {
    ask({
      title: 'Import',
      text: 'Bring files from your device into HTML Studio.',
      buttons: [
        { label: 'Files', sub: 'One or more files: HTML, CSS, JS, images, fonts…', value: 1, action: () => $('#pick-files').click() },
        { label: 'Folder', sub: 'A whole site folder (PC / Mac). On iPad, use a .zip', value: 1, action: () => $('#pick-folder').click() },
        { label: '.zip or backup', sub: 'A zipped site, or a .json backup from HTML Studio', value: 1, action: () => $('#pick-archive').click() },
        { label: 'Cancel', value: null }
      ]
    });
  }

  // ---------- "Is the code finished?" checks ----------
  // The preview only refreshes when the code it uses is complete, so half-typed code never breaks it.
  // Each check returns null or { message, index, fix } (index = character position in the text, -1 = unknown).
  const blank = (text, re) => text.replace(re, (m) => m.replace(/[^\n]/g, ' ')); // same length, same lines

  function cssIssue(css) {
    const open = css.search(/\/\*(?![\s\S]*\*\/)/);
    if (open !== -1) return { message: 'Unclosed comment', index: open, fix: 'Close the comment with */' };
    const clean = blank(blank(css, /\/\*[\s\S]*?\*\//g), /"(\\.|[^"\\\n])*"|'(\\.|[^'\\\n])*'/g);
    const stack = [];
    for (let i = 0; i < clean.length; i++) {
      if (clean[i] === '{') stack.push(i);
      else if (clean[i] === '}') {
        if (!stack.length) return { message: 'Extra "}"', index: i, fix: 'Remove this } or add the { it should close.' };
        stack.pop();
      }
    }
    if (stack.length) return { message: 'Missing "}"', index: stack[stack.length - 1], fix: 'Add a } to close this rule.' };
    return null;
  }

  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

  function jsIssue(js) {
    try {
      new AsyncFunction(js); // parses only, never runs; async so top-level await is accepted
      return null;
    } catch (e) {
      if (/^\s*(import|export)\b/m.test(js)) return null; // module syntax: can't check here
      return { message: 'JS: ' + e.message, index: -1, fix: 'Check for a missing bracket, quote or comma.' };
    }
  }

  const isJsType = (attrs) => {
    const m = attrs.match(/\btype\s*=\s*["']?([^"'\s>]*)/i);
    return !m || !m[1] || /^(text|application)\/(javascript|ecmascript)$/i.test(m[1]);
  };

  // <script> and <style> blocks of an HTML file, with where their code starts.
  function blocksOf(html) {
    const blocks = [];
    const re = /<(script|style)\b([^>]*)>([\s\S]*?)<\/\1\s*>/gi;
    const visible = blank(html, /<!--[\s\S]*?-->/g); // a <script> inside a comment is not code
    for (let m; (m = re.exec(visible));) {
      const start = m.index + m[0].indexOf('>') + 1;
      const end = m.index + m[0].length;
      blocks.push({ tag: m[1].toLowerCase(), attrs: m[2], code: html.slice(start, start + m[3].length), tagStart: m.index, start, end });
    }
    return blocks;
  }

  function htmlIssue(html) {
    const blocks = blocksOf(html);
    // Hide code blocks and comments (same length, so positions stay right): "<" in code is not a tag.
    let rest = html;
    for (const b of blocks) {
      rest = rest.slice(0, b.tagStart) + '<' + rest.slice(b.tagStart + 1, b.end - 1).replace(/[^\n]/g, 'x') + '>' + rest.slice(b.end);
    }
    rest = blank(rest, /<!--[\s\S]*?-->/g);
    const c = rest.indexOf('<!--');
    if (c !== -1) return { message: 'Unclosed comment', index: c, fix: 'Close the comment with -->' };
    const open = /<(script|style)\b/i.exec(rest); // complete blocks were hidden above, so this one has no end
    if (open) {
      const tag = open[1].toLowerCase();
      return { message: 'Unclosed <' + tag + '>', index: open.index, fix: 'Add </' + tag + '> after the code.' };
    }
    // A tag that hits another "<" (or the end of the file) before its ">" is still being typed.
    // Finished quoted attribute values may contain "<", so blank them first.
    const noValues = rest.replace(/=\s*("[^"]*"|'[^']*')/g, (m) => m.replace(/[^\n]/g, '_'));
    const t = /<\/?[a-z][^<>]*(<|$)/i.exec(noValues);
    if (t) return { message: 'Unfinished tag', index: t.index, fix: 'Finish the tag with ">".' };
    for (const b of blocks) {
      if (b.tag === 'style') {
        const issue = cssIssue(b.code);
        if (issue) return { ...issue, index: issue.index + b.start };
      } else if (!/\bsrc\s*=/i.test(b.attrs) && isJsType(b.attrs)) {
        const issue = jsIssue(b.code);
        if (issue) return { ...issue, index: b.start };
      }
    }
    return null;
  }

  window.__issue = htmlIssue; // exposed for the browser tests
  window.__problems = (path, text) => problemsFor(path, text); // same

  function codeIssue(path, text) {
    const ext = extOf(path);
    if (ext === 'html' || ext === 'htm') return htmlIssue(text);
    if (ext === 'css') return cssIssue(text);
    if (ext === 'js') return jsIssue(text);
    return null;
  }

  // ---------- Problems: live checks shown in the code, next to the line numbers ----------
  // Each problem: { line, ch, endLine, endCh, severity: 'error' | 'warning', message, fix }.

  function lineCol(text, index) {
    const before = text.slice(0, Math.max(0, index));
    const line = (before.match(/\n/g) || []).length;
    return { line, ch: before.length - before.lastIndexOf('\n') - 1 };
  }

  // Turn { index, end } (character positions) into line/column positions.
  function placed(text, p) {
    const a = lineCol(text, p.index);
    const b = p.end != null && p.end > p.index ? lineCol(text, p.end) : { line: a.line, ch: a.ch + 1 };
    return { severity: p.severity || 'error', message: p.message, fix: p.fix || '', line: a.line, ch: a.ch, endLine: b.line, endCh: b.ch };
  }

  // -- CSS: checked with the browser's own CSS engine, so new properties are never flagged by mistake.
  const AT_RULES = new Set(['media', 'import', 'font-face', 'keyframes', 'supports', 'page', 'charset', 'namespace', 'layer',
    'container', 'property', 'counter-style', 'font-feature-values', 'font-palette-values', 'scope', 'starting-style',
    'view-transition', 'document', 'position-try']);
  const SHORTHANDS = ['margin', 'padding', 'border', 'background', 'font', 'flex', 'grid', 'gap', 'inset', 'transition',
    'animation', 'outline', 'list-style', 'border-radius', 'overflow', 'columns', 'text-decoration', 'place-items',
    'place-content', 'flex-flow', 'grid-template', 'grid-area', 'border-top', 'border-bottom', 'border-left', 'border-right'];
  let knownProps = null;
  function propNames() {
    if (!knownProps) {
      const s = new Set(SHORTHANDS);
      const st = getComputedStyle(document.documentElement);
      for (let i = 0; i < st.length; i++) if (!st[i].startsWith('-')) s.add(st[i]);
      knownProps = [...s];
    }
    return knownProps;
  }

  function distance(a, b) {
    const d = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      let prev = d[0];
      d[0] = i;
      for (let j = 1; j <= b.length; j++) {
        const tmp = d[j];
        d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
        prev = tmp;
      }
    }
    return d[b.length];
  }

  const closestMemo = new Map();
  function closest(word, words) {
    const key = word + '|' + words.length;
    if (closestMemo.has(key)) return closestMemo.get(key);
    let best = null;
    let bestD = 3; // only suggest close spellings
    for (const w of words) {
      const dd = distance(word, w);
      if (dd < bestD) { bestD = dd; best = w; }
    }
    closestMemo.set(key, best);
    return best;
  }

  const supports = (prop, value) => { try { return CSS.supports(prop, value); } catch (e) { return true; } };
  function selectorOk(sel) {
    sel = sel.replace(/^\s*[>+~]\s*/, ''); // nested rule starting with a combinator
    if (/&|-(moz|ms|webkit|o)-|^(from|to|\d+%)/i.test(sel)) return true; // nesting / vendor / keyframes: not checked
    try { document.createDocumentFragment().querySelector(sel); return true; } catch (e) { return false; }
  }
  const short = (s) => (s.length > 40 ? s.slice(0, 37) + '…' : s);

  function cssProblems(css) {
    const out = [];
    const add = (index, end, severity, message, fix) => out.push({ index, end, severity, message, fix });
    const real = blank(css, /\/\*[\s\S]*?\*\//g);
    // For finding ; { } only: strings and url(...) can contain them.
    const scan = blank(blank(real, /"(\\.|[^"\\\n])*"|'(\\.|[^'\\\n])*'/g), /url\([^)]*\)/gi);
    const stack = [];
    const kind = () => (stack.length ? stack[stack.length - 1] : 'rules');
    let segStart = 0;

    const checkDecl = (s, e) => {
      const raw = real.slice(s, e);
      const t = raw.trim();
      if (!t || t.startsWith('@')) return;
      const at = s + raw.indexOf(t);
      const colon = t.indexOf(':');
      if (colon < 0) return add(at, at + t.length, 'error', 'Missing ":" in "' + short(t) + '"', 'Write it as  property: value;  e.g.  color: red;');
      const prop = t.slice(0, colon).trim();
      const afterColon = t.slice(colon + 1);
      const value = afterColon.trim();
      const valueStart = at + colon + 1 + (afterColon.length - afterColon.trimStart().length);
      const next = /\n\s*[a-z-]+\s*:/i.exec(value);
      if (next) {
        const eol = valueStart + next.index;
        return add(eol - 1, eol, 'error', 'Missing ";" at the end of this line', 'End each declaration with ;  e.g.  color: red;');
      }
      if (!/^(--[\w-]+|-?[a-z][a-z0-9-]*)$/i.test(prop)) return add(at, at + colon, 'error', '"' + short(prop) + '" is not a property name', 'Property names use letters and -, e.g. background-color.');
      if (prop.startsWith('--')) return;
      if (!value) return add(at, at + colon + 1, 'error', 'No value for ' + prop, 'Add a value after the colon, e.g. ' + prop + ': …;');
      if (!supports(prop, 'inherit')) {
        if (/^-(webkit|moz|ms|o)-/i.test(prop)) return;
        const guess = closest(prop.toLowerCase(), propNames());
        return add(at, at + prop.length, 'warning', 'Unknown property "' + prop + '"', guess ? 'Did you mean "' + guess + '"?' : 'Check the spelling of the property name.');
      }
      const v = value.replace(/\s*!important\s*$/i, '');
      if (!supports(prop, v)) {
        const unitless = /^-?\d*\.?\d+$/.test(v) && Number(v) !== 0;
        add(valueStart, valueStart + value.length, 'warning', '"' + short(v) + '" is not a valid value for ' + prop,
          unitless ? 'Add a unit, e.g. ' + v + 'px or ' + v + 'rem.' : 'Check the spelling and format of the value.');
      }
    };

    for (let i = 0; i < scan.length; i++) {
      const c = scan[i];
      if (c === '{') {
        const pre = real.slice(segStart, i);
        const t = pre.trim();
        const at = segStart + pre.indexOf(t);
        let k = 'decls';
        if (t.startsWith('@')) {
          const name = ((/^@([\w-]+)/.exec(t) || [])[1] || '').toLowerCase();
          const base = name.replace(/^-(webkit|moz|ms|o)-/, '');
          if (!AT_RULES.has(base)) {
            const guess = closest(base, [...AT_RULES]);
            add(at, at + name.length + 1, 'warning', 'Unknown rule "@' + name + '"', guess ? 'Did you mean "@' + guess + '"?' : 'Check the spelling, e.g. @media or @keyframes.');
          }
          k = /keyframes$/.test(base) ? 'keyframes'
            : ['font-face', 'property', 'counter-style', 'font-palette-values', 'view-transition', 'font-feature-values'].includes(base) ? 'descriptors' // not CSS properties: not checked
            : base === 'page' ? 'decls' : 'rules';
        } else if (kind() !== 'keyframes' && t && !selectorOk(t)) {
          add(at, at + t.length, 'error', 'Invalid selector "' + short(t) + '"', 'Check for typos: a missing . or #, or an extra character.');
        }
        stack.push(k);
        segStart = i + 1;
      } else if (c === ';' || c === '}') {
        if (kind() === 'decls') checkDecl(segStart, i);
        if (c === '}') stack.pop();
        segStart = i + 1;
      }
    }
    return out;
  }

  // -- HTML: HTMLHint (if it loaded) with beginner-friendly rules and fixes.
  const HTML_FIX = {
    'tag-pair': 'Every opening tag needs its closing tag, e.g. <p> … </p>.',
    'doctype-first': 'Start the file with <!DOCTYPE html>.',
    'doctype-html5': 'Use the modern doctype: <!DOCTYPE html>.',
    'title-require': 'Add <title>Page name</title> inside <head>.',
    'alt-require': 'Add alt="short description" to the image, for people who can\'t see it.',
    'attr-value-double-quotes': 'Write attribute values in double quotes, e.g. class="box".',
    'tagname-lowercase': 'Write tag names in lowercase, e.g. <div>.',
    'attr-lowercase': 'Write attribute names in lowercase, e.g. onclick.',
    'spec-char-escape': 'In text, write &lt; for <, &gt; for > and &amp; for &.',
    'id-unique': 'An id can only be used once per page. Use a class for repeated styles.',
    'src-not-empty': 'Fill in src="…" or remove the attribute.',
    'attr-no-duplication': 'Remove the repeated attribute.',
    'attr-unsafe-chars': 'Remove invisible or unusual characters from this attribute value.'
  };

  function hintLib() {
    const H = window.HTMLHint;
    if (!H) return null;
    return H.verify ? H : H.HTMLHint || H.default || null;
  }

  function htmlProblems(html) {
    const H = hintLib();
    if (!H) return [];
    const full = /<html[\s>]/i.test(html);
    const rules = {
      'tag-pair': true, 'tagname-lowercase': true, 'attr-lowercase': true, 'attr-value-double-quotes': true,
      'spec-char-escape': true, 'id-unique': true, 'src-not-empty': true, 'attr-no-duplication': true,
      'alt-require': true, 'attr-unsafe-chars': true, 'doctype-first': full, 'doctype-html5': full, 'title-require': /<head[\s>]/i.test(html)
    };
    let messages = [];
    try { messages = H.verify(html, rules); } catch (e) { return []; }
    // Valid HTML that is only a style choice (or an allowed shortcut) is a warning, not an error.
    const STYLE_RULES = ['attr-value-double-quotes', 'tagname-lowercase', 'attr-lowercase'];
    const OPTIONAL = ['li', 'p', 'td', 'th', 'tr', 'dt', 'dd', 'option', 'thead', 'tbody', 'tfoot', 'colgroup', 'caption'];
    // "missing: [ </li></li> ]": only end tags that HTML lets you leave out.
    const onlyOptional = (msg) => {
      const m = /missing: \[ ((?:<\/[\w-]+>)+) \]/.exec(msg);
      return !!m && m[1].match(/[\w-]+/g).every((t) => OPTIONAL.includes(t.toLowerCase()));
    };
    // A bare ">" in text is valid HTML.
    return messages.filter((m) => !(m.rule && m.rule.id === 'spec-char-escape' && /\[ > \]/.test(m.message))).map((m) => {
      const line = Math.max(0, (m.line || 1) - 1);
      const ch = Math.max(0, (m.col || 1) - 1);
      const id = m.rule && m.rule.id;
      const soft = STYLE_RULES.includes(id) || (id === 'tag-pair' && onlyOptional(m.message));
      return {
        line, ch, endLine: line, endCh: ch + Math.max(1, (m.raw || '').length),
        severity: m.type === 'error' && !soft ? 'error' : 'warning',
        message: m.message.replace(/\s*on line \d+\.?$/, ''), fix: HTML_FIX[id] || ''
      };
    });
  }

  // -- JavaScript: JSHint (if it loaded). Functions and variables from the project's other .js files count as known.
  function projectGlobals() {
    const g = {};
    for (const [p, code] of Object.entries(project.files)) {
      if (!/\.m?js$/i.test(p)) continue;
      addGlobals(g, code);
    }
    return g;
  }

  function addGlobals(g, code) {
    const re = /^\s*(?:export\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)|^\s*(?:export\s+)?(?:let|const|var|class)\s+([A-Za-z_$][\w$]*)/gm;
    for (let m; (m = re.exec(code));) g[m[1] || m[2]] = true;
  }

  function jsFix(e) {
    if (e.code === 'W117') return 'Check the spelling, or create it first with let / const / function.';
    if (e.code === 'W030') return 'This line does nothing. Did you forget = or () ?';
    if (/^Expected|Unclosed|Unmatched|Missing/.test(e.reason)) return 'Check for a missing bracket ) } ], quote or comma near here.';
    return '';
  }

  // options.anyGlobal: the page loads outside libraries (jQuery, GSAP…), so unknown names are not reported.
  function jsProblems(code, globals, anyGlobal) {
    const J = window.JSHINT;
    if (!J) return [];
    const module = /^\s*(import|export)\b/m.test(code);
    // JSHint doesn't know the newest syntax (??=, 1_000, class fields): trust the browser when it accepts the code.
    const browserOk = !module && !jsIssue(code);
    try {
      J(code.replace(/\t/g, ' '), { // JSHint counts a tab as 4 columns; one space keeps positions right
        esversion: 11, module, browser: true, devel: true, undef: true,
        asi: true, expr: true, laxbreak: true, boss: true, loopfunc: true, evil: true, sub: true
      }, globals || projectGlobals());
    } catch (e) { return []; }
    return (J.errors || []).filter((e) => e && e.code !== 'E041' && e.line
      && !(browserOk && /^E/.test(e.code))
      && !(e.code === 'W117' && (anyGlobal || e.a in window))).map((e) => {
      const line = e.line - 1;
      const ch = Math.max(0, (e.character || 1) - 1);
      return { line, ch, endLine: line, endCh: ch + 1, severity: /^E/.test(e.code) ? 'error' : 'warning', message: e.reason, fix: jsFix(e) };
    });
  }

  // -- JSON: the browser's parser, with jsonlint (if it loaded) for the exact line.
  function jsonProblems(text) {
    if (!text.trim()) return [];
    try { JSON.parse(text); return []; } catch (e) {
      const fix = 'In JSON, keys and text need "double quotes", and there is no comma after the last item.';
      let line = 0;
      let message = e.message;
      if (window.jsonlint) {
        try { window.jsonlint.parse(text); } catch (err) {
          const m = /line (\d+)/.exec(err.message);
          if (m) line = Number(m[1]) - 1;
          message = err.message.split('\n').pop();
        }
      }
      return [{ line, ch: 0, endLine: line, endCh: 1, severity: 'error', message, fix }];
    }
  }

  // Every problem in one file, sorted by line.
  function problemsFor(path, text) {
    const ext = extOf(path);
    let list = [];
    const shiftTo = (start) => {
      const s = lineCol(text, start);
      return (p) => ({ ...p, line: p.line + s.line, endLine: p.endLine + s.line, ch: p.line === 0 ? p.ch + s.ch : p.ch, endCh: p.endLine === 0 ? p.endCh + s.ch : p.endCh });
    };
    if (ext === 'html' || ext === 'htm') {
      const gate = htmlIssue(text);
      if (gate && gate.index >= 0 && !(gate.message.startsWith('JS:') && window.JSHINT)) list.push(placed(text, { ...gate, severity: 'error' }));
      list = list.concat(htmlProblems(text));
      const globals = projectGlobals();
      const blocks = blocksOf(text);
      for (const b of blocks) if (b.tag === 'script') addGlobals(globals, b.code); // scripts on one page share names
      const external = /<script\b[^>]*\bsrc\s*=\s*["']?(https?:)?\/\//i.test(text);
      for (const b of blocks) {
        if (b.tag === 'style') list = list.concat(cssProblems(b.code).map((p) => placed(text, { ...p, index: p.index + b.start, end: p.end + b.start })));
        else if (!/\bsrc\s*=/i.test(b.attrs) && isJsType(b.attrs)) list = list.concat(jsProblems(b.code, globals, external).map(shiftTo(b.start)));
      }
    } else if (ext === 'css') {
      const gate = cssIssue(text);
      if (gate) list.push(placed(text, { ...gate, severity: 'error' }));
      list = list.concat(cssProblems(text).map((p) => placed(text, p)));
    } else if (ext === 'js' || ext === 'mjs') {
      list = jsProblems(text);
      if (!window.JSHINT) {
        const gate = jsIssue(text);
        if (gate) list.push({ line: 0, ch: 0, endLine: 0, endCh: 1, severity: 'error', message: gate.message, fix: gate.fix });
      }
    } else if (ext === 'json') {
      list = jsonProblems(text);
    }
    if (w3c && w3c.path === path && w3c.text === text) list = list.concat(w3c.list);
    const seen = new Set();
    return list.filter((p) => {
      const key = p.line + '|' + p.message;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).sort((a, b) => a.line - b.line || a.ch - b.ch);
  }

  // -- Showing problems: dot next to the line number, soft tint on the line, wavy underline, list panel.
  // A problem on the line you are typing on stays hidden until you leave that line.

  function visibleProblems() {
    if (!active || isBinary(active)) return [];
    return problemsFor(active, cm.getValue()).filter((p) => p.line !== typingLine);
  }

  function clearLineMarks() {
    for (const m of lineMarks) m.doc.removeLineClass(m.handle, 'background', m.cls);
    lineMarks = [];
  }

  function showProblems(list) {
    shown = list;
    clearLineMarks();
    const doc = cm.getDoc();
    for (const p of list) {
      if (p.line >= doc.lineCount()) continue;
      const cls = p.severity === 'error' ? 'hs-line-error' : 'hs-line-warning';
      lineMarks.push({ doc, handle: doc.addLineClass(p.line, 'background', cls), cls });
    }
    const errors = list.filter((p) => p.severity === 'error').length;
    const warnings = list.length - errors;
    const btn = $('#problem-count');
    btn.textContent = list.length ? '⊗ ' + errors + '  ⚠ ' + warnings : '✓ No problems';
    btn.classList.toggle('has-problems', list.length > 0);
    if (!$('#problems').hidden) renderProblemList();
  }

  function lintAnnotations() {
    const list = visibleProblems();
    showProblems(list);
    return list.map((p) => ({
      from: CodeMirror.Pos(p.line, p.ch),
      to: CodeMirror.Pos(p.endLine, Math.max(p.endCh, p.endLine === p.line ? p.ch + 1 : 0)),
      severity: p.severity,
      message: p.message + (p.fix ? '\n→ ' + p.fix : '')
    }));
  }

  function renderProblemList(focusLine) {
    const listEl = $('#problems-list');
    listEl.innerHTML = '';
    if (!shown.length) {
      const empty = document.createElement('div');
      empty.className = 'log-empty';
      empty.textContent = active ? 'No problems found in ' + basename(active) + '.' : 'Open a file to check it.';
      listEl.appendChild(empty);
    }
    for (const p of shown.slice(0, 200)) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'prob ' + p.severity + (p.line === focusLine ? ' focus' : '');
      const sev = document.createElement('span');
      sev.className = 'sev';
      const ln = document.createElement('span');
      ln.className = 'ln';
      ln.textContent = 'Ln ' + (p.line + 1);
      const text = document.createElement('span');
      text.className = 'msg';
      text.textContent = p.message;
      item.append(sev, ln, text);
      if (p.fix) {
        const fix = document.createElement('span');
        fix.className = 'fix';
        fix.textContent = p.fix;
        item.appendChild(fix);
      }
      // Jump to the line without opening the keyboard: the problem stays visible until you type there.
      item.addEventListener('click', () => {
        cm.setCursor({ line: p.line, ch: p.ch });
        cm.scrollIntoView({ line: p.line, ch: p.ch }, 80);
      });
      listEl.appendChild(item);
    }
    const target = listEl.querySelector('.prob.focus');
    if (target) target.scrollIntoView({ block: 'nearest' });
    updateW3cButton();
  }

  function setProblemsPanel(open, focusLine) {
    $('#problems').hidden = !open;
    if (open) renderProblemList(focusLine);
    refreshEditor();
  }

  // -- W3C: HTML is checked by the official validator from inside the app; CSS opens W3C's page.
  function updateW3cButton() {
    const btn = $('#btn-w3c');
    const ext = active ? extOf(active) : '';
    btn.hidden = !['html', 'htm', 'css', 'json'].includes(ext);
    btn.textContent = ext === 'css' ? 'Open in W3C CSS Validator ↗' : ext === 'json' ? 'W3C check?' : 'Check with W3C';
  }

  async function w3cCheck() {
    if (!active) return;
    const path = active;
    const text = project.files[path];
    const note = $('#w3c-note');
    if (isHtml(path)) {
      note.textContent = 'Sending ' + basename(path) + ' to validator.w3.org…';
      try {
        const res = await fetch('https://validator.w3.org/nu/?out=json', {
          method: 'POST', headers: { 'Content-Type': 'text/html; charset=utf-8' }, body: text
        });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        const list = (data.messages || []).filter((m) => m.type === 'error' || (m.subType || m.subtype) === 'warning').map((m) => {
          const last = Math.max(0, (m.lastLine || 1) - 1);
          const first = m.firstLine ? m.firstLine - 1 : last;
          return {
            line: first, ch: Math.max(0, (m.firstColumn || 1) - 1), endLine: last, endCh: m.lastColumn || 1,
            severity: m.type === 'error' ? 'error' : 'warning', message: 'W3C: ' + m.message, fix: ''
          };
        });
        w3c = { path, text, list };
        if (active !== path) return;
        note.textContent = list.length ? 'W3C found ' + list.length + ' problem(s), marked in the code.' : 'W3C: no errors or warnings ✓';
        cm.performLint();
      } catch (e) {
        if (active === path) note.textContent = 'Could not reach the W3C validator. Check your internet connection and try again.';
      }
    } else if (extOf(path) === 'css') {
      // W3C's CSS validator can't answer other websites directly, so open it with the code filled in.
      const form = document.createElement('form');
      form.method = 'post';
      form.enctype = 'multipart/form-data';
      form.action = 'https://jigsaw.w3.org/css-validator/validator';
      form.target = '_blank';
      for (const [name, value] of [['text', text], ['profile', 'css3svg'], ['usermedium', 'all'], ['warning', '1'], ['lang', 'en']]) {
        const field = document.createElement('textarea');
        field.name = name;
        field.value = value;
        form.appendChild(field);
      }
      form.hidden = true;
      document.body.appendChild(form);
      form.submit();
      form.remove();
      note.textContent = 'Opened the W3C CSS Validator in a new tab.';
    } else {
      note.textContent = 'W3C has no JSON validator. HTML Studio already checks JSON as you type.';
    }
  }

  // ---------- Live preview ----------
  const frames = [$('#preview-a'), $('#preview-b')];
  let front = 0;
  let lastHtml = null;
  let lastTarget = null;
  let previewScroll = 0;
  let runId = 0;

  // Runs inside the preview page: keeps the scroll spot, forwards console output and errors,
  // and turns clicks on links to other project pages into "open that page".
  // It is turned into text with toString(), so it must not use anything from this file.
  function previewRuntime(y, run, store) {
    var inStudio = run > 0 && window.parent !== window; // run 0 = the "open in new tab" copy
    function send(m) { if (!inStudio) return; m.hsRun = run; try { parent.postMessage(m, '*'); } catch (e) { /* ignore */ } }
    // The sandboxed preview has no real localStorage: give it one that lives in the studio
    // for this session, so to-do lists, scores and settings keep working while you edit.
    function makeStorage(data, synced) {
      function sync() { if (synced) send({ hsStore: data }); }
      return {
        getItem: function (k) { k = String(k); return Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null; },
        setItem: function (k, v) { data[String(k)] = String(v); sync(); },
        removeItem: function (k) { delete data[String(k)]; sync(); },
        clear: function () { for (var k in data) delete data[k]; sync(); },
        key: function (i) { var keys = Object.keys(data); return i < keys.length ? keys[i] : null; },
        get length() { return Object.keys(data).length; }
      };
    }
    var hasStorage = true;
    try { hasStorage = !!window.localStorage; } catch (e) { hasStorage = false; }
    if (!hasStorage) {
      try {
        Object.defineProperty(window, 'localStorage', { value: makeStorage(store || {}, true), configurable: true });
        Object.defineProperty(window, 'sessionStorage', { value: makeStorage({}, false), configurable: true });
      } catch (e) { /* leave it */ }
    }
    function go() { if (y) scrollTo(0, y); }
    document.addEventListener('DOMContentLoaded', go);
    addEventListener('load', go);
    addEventListener('scroll', function () { send({ hsScroll: scrollY }); }, { passive: true });
    function fmt(v) {
      if (typeof v === 'string') return v;
      if (v instanceof Error) return v.name + ': ' + v.message;
      if (typeof Element !== 'undefined' && v instanceof Element) return '<' + v.tagName.toLowerCase() + (v.id ? '#' + v.id : '') + '>';
      try { var s = JSON.stringify(v); return s === undefined ? String(v) : s; } catch (e) { return String(v); }
    }
    ['log', 'info', 'warn', 'error', 'debug'].forEach(function (k) {
      var original = console[k];
      console[k] = function () {
        var args = Array.prototype.slice.call(arguments);
        send({ hsLog: k === 'debug' ? 'log' : k, text: args.map(fmt).join(' ') });
        if (original) return original.apply(console, arguments);
      };
    });
    addEventListener('error', function (e) { send({ hsLog: 'error', text: e.message || 'Error' }); });
    addEventListener('unhandledrejection', function (e) { send({ hsLog: 'error', text: 'Uncaught (in promise) ' + fmt(e.reason) }); });
    document.addEventListener('click', function (e) {
      var a = e.target.closest && e.target.closest('a[href]');
      if (!inStudio || !a || e.defaultPrevented || a.target === '_blank') return;
      var href = a.getAttribute('href');
      if (!href || href.charAt(0) === '#' || /^([a-z][a-z0-9+.-]*:|\/\/)/i.test(href)) return;
      e.preventDefault();
      send({ hsNav: href });
    });
  }
  const RUNTIME = '(' + previewRuntime.toString() + ')(__HS_Y__,__HS_RUN__,__HS_STORE__);';
  let previewStore = {};
  // JSON is valid JS; "<" escaped so a stored "</script>" can't end the script tag.
  const withRuntime = (html, y, run, store) => html.replace('__HS_Y__,__HS_RUN__,__HS_STORE__', () =>
    Math.round(y) + ',' + run + ',' + JSON.stringify(store || {}).replace(/</g, '\\u003c'));

  window.addEventListener('message', (e) => {
    const d = e.data;
    if (!d || d.hsRun !== runId || !frames.some((f) => f.contentWindow === e.source)) return;
    if (typeof d.hsScroll === 'number') previewScroll = d.hsScroll;
    else if (typeof d.hsLog === 'string') addLog(d.hsLog, String(d.text));
    else if (typeof d.hsNav === 'string') followLink(d.hsNav);
    else if (d.hsStore && typeof d.hsStore === 'object') previewStore = d.hsStore;
  });

  // Draw into the hidden frame, then swap once it has loaded: no white flash between updates.
  function render(html) {
    if (html === lastHtml) return;
    lastHtml = html;
    runId++;
    clearLogs();
    const back = frames[1 - front];
    back.onload = () => {
      back.onload = null;
      const old = frames[front];
      old.classList.remove('front');
      back.classList.add('front');
      front = frames.indexOf(back);
      old.srcdoc = ''; // stop the previous page: no doubled timers, sound or animations
    };
    back.srcdoc = withRuntime(html, previewScroll, runId, previewStore);
  }

  function previewTarget() {
    if (isHtml(active)) return active;
    if (lastTarget && project.files[lastTarget] !== undefined) return lastTarget;
    if (project.files['index.html'] !== undefined) return 'index.html';
    return Object.keys(project.files).find(isHtml) || null;
  }

  function resolveFrom(dir, ref) {
    if (!ref || /^([a-z][a-z0-9+.-]*:|\/\/|#)/i.test(ref)) return null; // external URL, data:, anchor
    const clean = ref.split(/[?#]/)[0];
    let p = normalize(clean.startsWith('/') ? clean : joinPath(dir, clean));
    if ((clean.endsWith('/') || !p) && project.files[joinPath(p, 'index.html')] !== undefined) p = joinPath(p, 'index.html');
    return project.files[p] !== undefined ? p : null;
  }

  // A project file as a URL the preview can load (images, fonts, SVG).
  function fileUrl(p) {
    const c = project.files[p];
    if (isBinary(p)) return c.startsWith('data:') ? c : null;
    if (extOf(p) === 'svg') return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(c);
    return null;
  }

  const inlineCssUrls = (css, dir) => css.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (m, q, ref) => {
    const p = resolveFrom(dir, ref.trim());
    const url = p && fileUrl(p);
    return url ? 'url("' + url + '")' : m;
  });

  // Inline the project's own CSS/JS/images into the page so the preview needs no server.
  // Returns the page and the list of code files it pulled in.
  function buildPreview(htmlPath) {
    const dir = dirname(htmlPath);
    const used = [];
    const resolve = (ref) => {
      const p = resolveFrom(dir, ref);
      if (p) used.push(p);
      return p;
    };

    const doc = new DOMParser().parseFromString(project.files[htmlPath], 'text/html');

    doc.querySelectorAll('link[rel~="stylesheet"][href]').forEach((link) => {
      const p = resolve(link.getAttribute('href'));
      if (!p) return;
      const style = doc.createElement('style');
      if (link.hasAttribute('media')) style.setAttribute('media', link.getAttribute('media'));
      style.textContent = inlineCssUrls(project.files[p], dirname(p));
      link.replaceWith(style);
    });
    doc.querySelectorAll('style').forEach((s) => { s.textContent = inlineCssUrls(s.textContent, dir); });
    doc.querySelectorAll('[style]').forEach((el) => el.setAttribute('style', inlineCssUrls(el.getAttribute('style'), dir)));

    const deferred = [];
    doc.querySelectorAll('script[src]').forEach((script) => {
      const p = resolve(script.getAttribute('src'));
      if (!p) return;
      const inline = doc.createElement('script');
      for (const attr of script.attributes) if (attr.name !== 'src') inline.setAttribute(attr.name, attr.value);
      // Stop a "</script>" inside the JS from ending the inline tag early.
      inline.textContent = project.files[p].replace(/<\/script/gi, '<\\/script');
      // Inline scripts ignore defer/async, so run them after the page like the real file would.
      if ((script.defer || script.async) && script.type !== 'module') {
        script.remove();
        deferred.push(inline);
      } else {
        script.replaceWith(inline);
      }
    });
    deferred.forEach((s) => doc.body.appendChild(s));

    const media = [['img', 'src'], ['source', 'src'], ['video', 'src'], ['video', 'poster'], ['audio', 'src'],
      ['input', 'src'], ['link[rel~="icon"]', 'href'], ['object', 'data'], ['embed', 'src']];
    for (const [sel, attr] of media) {
      doc.querySelectorAll(sel + '[' + attr + ']').forEach((el) => {
        const p = resolveFrom(dir, el.getAttribute(attr));
        const url = p && fileUrl(p);
        if (url) el.setAttribute(attr, url);
      });
    }

    const runtime = doc.createElement('script');
    runtime.textContent = RUNTIME;
    doc.head.prepend(runtime);

    return { html: '<!DOCTYPE html>\n' + doc.documentElement.outerHTML, used };
  }

  // Small and quiet: the details are shown in the code itself.
  function setLive(issue) {
    const el = $('#live');
    el.className = 'live' + (issue ? ' wait' : '');
    el.textContent = issue ? (issue.file ? 'Waiting · ' + issue.file : 'Waiting') : 'Live';
    el.title = issue ? 'The preview updates once this is fixed: ' + (issue.file ? issue.file + ': ' : '') + issue.message : 'The preview updates as you type';
  }

  // First problem among the page and every file it uses, the file being edited first.
  function previewIssue(paths) {
    const order = [...new Set([active, ...paths].filter((p) => p && paths.includes(p)))];
    for (const p of order) {
      const issue = codeIssue(p, project.files[p]);
      if (issue) return { message: issue.message, file: p === active ? null : basename(p) };
    }
    return null;
  }

  function updatePreview(force) {
    if (!ui.preview) return;
    const target = previewTarget();
    $('#preview-file').textContent = target || '';
    if (!target) {
      setLive(null);
      render('<p style="font-family:system-ui;padding:16px;color:#666">No HTML file to preview yet.</p>');
      return;
    }
    const built = buildPreview(target);
    const issue = force ? null : previewIssue([target, ...built.used]);
    setLive(issue);
    if (issue) return; // keep showing the last good version
    if (target !== lastTarget) { previewScroll = 0; lastTarget = target; }
    if (force) lastHtml = null; // re-run the page's scripts even if nothing changed
    render(built.html);
  }

  function schedulePreview() {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(updatePreview, 150);
  }

  function followLink(href) {
    const base = dirname(previewTarget() || '');
    const p = resolveFrom(base, href);
    if (p && isHtml(p)) openFile(p);
    else addLog('warn', 'Link target not found in this project: ' + href);
  }

  function openInNewTab() {
    const target = previewTarget();
    if (!target) return notice('Nothing to open', 'Create an HTML file first.');
    const html = withRuntime(buildPreview(target).html, 0, 0, previewStore);
    // The page runs inside a sandboxed frame so its scripts can't reach HTML Studio's saved projects.
    const attr = html.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
    const wrapper = '<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
      '<title>' + basename(target).replace(/[<&]/g, '') + '</title><style>html,body,iframe{margin:0;border:0;width:100%;height:100%;display:block}</style>' +
      '</head><body><iframe sandbox="allow-scripts allow-forms allow-modals allow-popups" srcdoc="' + attr + '"></iframe></body></html>';
    const url = URL.createObjectURL(new Blob([wrapper], { type: 'text/html;charset=utf-8' }));
    if (!window.open(url, '_blank')) notice('Pop-up blocked', 'Allow pop-ups for this site to open the preview in a new tab.');
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  // Phone / tablet / desktop widths, scaled down to fit when the pane is narrower.
  function fitDevice() {
    const stage = $('#preview-stage');
    const w = ui.device;
    stage.classList.toggle('sized', !!w);
    const sw = stage.clientWidth;
    const sh = stage.clientHeight;
    for (const f of frames) {
      if (!w || !sw) {
        f.style.width = f.style.height = f.style.transform = f.style.left = '';
        continue;
      }
      const scale = Math.min(1, sw / w);
      f.style.width = w + 'px';
      f.style.height = sh / scale + 'px';
      f.style.transform = scale < 1 ? 'scale(' + scale + ')' : '';
      f.style.left = Math.max(0, (sw - w * scale) / 2) + 'px';
    }
  }

  // ---------- Console ----------
  let logCount = 0;
  let errCount = 0;

  function updateCount() {
    const c = $('#console-count');
    c.textContent = logCount ? String(logCount) : '';
    c.classList.toggle('has-err', errCount > 0);
  }

  function clearLogs() {
    logCount = errCount = 0;
    $('#console-body').innerHTML = '<div class="log-empty">Messages from console.log() and errors show up here.</div>';
    updateCount();
  }

  function addLog(level, text) {
    const bodyEl = $('#console-body');
    if (!logCount) bodyEl.innerHTML = '';
    if (logCount >= 500) bodyEl.firstChild.remove();
    const line = document.createElement('div');
    line.className = 'log ' + (['warn', 'error', 'info'].includes(level) ? level : 'log');
    line.textContent = text;
    bodyEl.appendChild(line);
    bodyEl.scrollTop = bodyEl.scrollHeight;
    logCount++;
    if (level === 'error') {
      errCount++;
      if (!ui.console) setConsole(true); // show errors right away
    }
    updateCount();
  }

  function setConsole(open) {
    ui.console = open;
    saveUi();
    $('#console').classList.toggle('open', open);
    $('#console-head').setAttribute('aria-expanded', String(open));
    refreshEditor();
  }

  // ---------- Symbol bar for on-screen keyboards ----------
  const KEYS = [
    ['Tab', (ed) => tabKey(ed)], ['<'], ['>'], ['/'], ['='], ['"'], ["'"], ['{'], ['}'], ['('], [')'], [';'], [':'],
    ['#'], ['.'], ['!'], ['-'], ['_'], ['['], [']'], ['`'], ['$'], ['&'], ['|'],
    ['←', (ed) => ed.execCommand('goCharLeft')], ['→', (ed) => ed.execCommand('goCharRight')],
    ['↶', (ed) => ed.undo()], ['↷', (ed) => ed.redo()]
  ];

  function buildKeybar() {
    const bar = $('#keybar');
    for (const [label, fn] of KEYS) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      const run = () => {
        if (cm.getOption('readOnly')) return;
        if (fn) fn(cm); else cm.replaceSelection(label);
        cm.focus();
        if (label === '<') cm.showHint({ completeSingle: false });
      };
      // Act on touchend (not touchstart) so the bar can still be scrolled sideways,
      // and cancel it so the editor keeps focus and the keyboard stays open.
      let startX = 0;
      let moved = false;
      b.addEventListener('touchstart', (e) => { startX = e.touches[0].clientX; moved = false; }, { passive: true });
      b.addEventListener('touchmove', (e) => { if (Math.abs(e.touches[0].clientX - startX) > 8) moved = true; }, { passive: true });
      b.addEventListener('touchend', (e) => { e.preventDefault(); if (!moved) run(); });
      b.addEventListener('mousedown', (e) => e.preventDefault());
      b.addEventListener('click', run);
      bar.appendChild(b);
    }
  }

  // ---------- Layout: explorer, preview, resizable panes ----------
  const mq = window.matchMedia('(max-width: 700px)');
  const isNarrow = () => mq.matches;
  const split = $('#split');

  function setExplorer(open) {
    body.classList.toggle('no-explorer', !open);
    $('#btn-explorer').classList.toggle('on', open);
    refreshEditor();
  }

  function setPreview(show) {
    ui.preview = show;
    saveUi();
    body.classList.toggle('no-preview', !show);
    $('#btn-preview').classList.toggle('on', show);
    if (show) updatePreview();
    refreshEditor();
  }

  function setRatio(r) {
    ui.ratio = Math.min(0.85, Math.max(0.15, r));
    split.style.setProperty('--ratio', ui.ratio);
  }

  // The explorer can be widened for long names, up to 1/6 of the screen.
  const sideMax = () => Math.max(140, Math.floor(window.innerWidth / 6));
  function setSide(w) {
    ui.side = Math.round(Math.min(sideMax(), Math.max(140, w)));
    $('#workbench').style.setProperty('--side-w', ui.side + 'px');
  }

  function dragHandle(el, onMove, onReset) {
    el.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      el.setPointerCapture(e.pointerId);
      body.classList.add('dragging');
      el.classList.add('drag');
      const move = (ev) => { onMove(ev); cm.refresh(); fitDevice(); };
      const end = () => {
        body.classList.remove('dragging');
        el.classList.remove('drag');
        el.removeEventListener('pointermove', move);
        el.removeEventListener('pointerup', end);
        el.removeEventListener('pointercancel', end);
        saveUi();
      };
      el.addEventListener('pointermove', move);
      el.addEventListener('pointerup', end);
      el.addEventListener('pointercancel', end);
    });
    el.addEventListener('dblclick', () => { onReset(); saveUi(); refreshEditor(); });
  }

  dragHandle($('#gutter'), (ev) => {
    const r = split.getBoundingClientRect();
    setRatio(isNarrow() ? (ev.clientY - r.top) / r.height : (ev.clientX - r.left) / r.width);
  }, () => setRatio(0.5));

  dragHandle($('#side-gutter'), (ev) => {
    setSide(ev.clientX - $('#workbench').getBoundingClientRect().left);
  }, () => setSide(200));

  mq.addEventListener('change', () => setExplorer(!isNarrow()));

  cm.on('blur', () => {
    if (typingLine !== -1) { typingLine = -1; cm.performLint(); }
  });

  // Tap a dot (or line number) next to a problem: open the list at that problem.
  cm.on('gutterClick', (ed, line) => {
    if (shown.some((p) => p.line === line)) setProblemsPanel(true, line);
  });

  // ---------- UI wiring ----------
  $('#problem-count').addEventListener('click', () => setProblemsPanel($('#problems').hidden));
  $('#problems-close').addEventListener('click', () => setProblemsPanel(false));
  $('#btn-w3c').addEventListener('click', w3cCheck);
  window.addEventListener('load', () => cm.performLint()); // the checkers load in the background
  $('#btn-new-file').addEventListener('click', () => newFile(active ? dirname(active) : ''));
  $('#btn-new-folder').addEventListener('click', () => newFolder(''));
  $('#btn-import').addEventListener('click', importMenu);
  $('#pick-files').addEventListener('change', (e) => importPickedFiles(e.target));
  $('#pick-folder').addEventListener('change', (e) => importPickedFolder(e.target));
  $('#pick-archive').addEventListener('change', (e) => importArchive(e.target));
  $('#btn-refresh').addEventListener('click', () => updatePreview(true));
  $('#btn-open-tab').addEventListener('click', openInNewTab);
  $('#btn-explorer').addEventListener('click', () => setExplorer(body.classList.contains('no-explorer')));
  $('#backdrop').addEventListener('click', () => setExplorer(false));
  $('#btn-preview').addEventListener('click', () => setPreview(!ui.preview));
  $('#btn-download').addEventListener('click', downloadActive);
  $('#btn-export').addEventListener('click', exportZip);
  $('#btn-search').addEventListener('click', () => { if (active && !isBinary(active)) { cm.focus(); cm.execCommand('findPersistent'); } });
  $('#device').addEventListener('change', (e) => { ui.device = Number(e.target.value); saveUi(); fitDevice(); });
  $('#console-head').addEventListener('click', (e) => {
    if (e.target.id === 'console-clear') return clearLogs();
    setConsole(!ui.console);
  });
  window.addEventListener('resize', () => { setSide(ui.side); refreshEditor(); });
  window.addEventListener('pagehide', saveNow);
  document.addEventListener('visibilitychange', () => { if (document.hidden) saveNow(); });

  // iOS keeps the layout height when the on-screen keyboard opens: shrink the app to the visible area instead.
  const vv = window.visualViewport;
  if (vv) {
    const fit = () => {
      document.documentElement.style.setProperty('--app-h', vv.height * vv.scale + 'px');
      if (window.scrollY) window.scrollTo(0, 0);
      refreshEditor();
    };
    vv.addEventListener('resize', fit);
    fit();
  }

  // ---------- Start ----------
  (async () => {
    setRatio(ui.ratio);
    setSide(ui.side);
    setExplorer(!isNarrow());
    $('#device').value = String(ui.device);
    setConsole(ui.console);
    clearLogs();
    buildKeybar();
    project = await loadProject();
    loaded = true;
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {}); // ask the browser not to evict it
    allFolders().forEach((f) => expanded.add(f));
    setPreview(ui.preview);
    const first = project.files['index.html'] !== undefined ? 'index.html' : Object.keys(project.files)[0];
    if (first) openFile(first); else setActive(null);
    updatePreview();
    setStatus('Ready');
  })();
})();
