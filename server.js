const fs = require('fs');
const path = require('path');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const multer = require('multer');
const { spawn } = require('child_process');
const { ZipArchive } = require('archiver'); // archiver 8 is ESM-only: needs Node 20.19+/22.12+ for require()

const PORT = process.env.PORT || 3000;
const DRAW_IO_URL = process.env.DRAW_IO_URL || 'http://127.0.0.1:8080/?embed=1&ui=atlas&spin=1&proto=json';

const app = express();
const server = http.createServer(app);
const io = new Server(server);

/* ------------ IMPORTANT: trust proxy when running behind a proxy ----------- */
app.set('trust proxy', 1); // adjust if you have more than one proxy hop

app.set('view engine', 'pug');
app.set('views', path.join(__dirname, 'views'));
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.urlencoded({ extended: false }));

// Page-relative prefix back to the app root ("./", "../", ...). Views build links/assets
// from it so the site also works when mounted under a sub-path (e.g. code-server /proxy/3000/).
app.use((req, res, next) => {
  const depth = req.path.split('/').length - 2;
  res.locals.base = depth > 0 ? '../'.repeat(depth) : './';
  res.locals.tool = findTool(req.path);
  next();
});

// Tool registry: drives the sidebar, the home page cards and each page's header.
// where: browser = runs locally in the page, server = processed on this server,
//        shared = visible to anyone with the same key.
const TOOLS = [
  { group: 'Collaborate', items: [
    { id: 'pad', href: 'pad', title: 'Shared Pad', icon: 'pad', where: 'shared',
      tagline: 'Realtime text pad and file drop',
      desc: 'Open a pad with a key and type together in real time. Attach files for anyone using the same key.' },
    { id: 'draw', href: 'tools/draw', title: 'Diagrams', icon: 'draw', where: 'browser',
      tagline: 'Self-hosted draw.io editor',
      desc: 'Network and system diagrams in a self-hosted diagrams.net editor. Work autosaves in this browser.' },
  ] },
  { group: 'Network', items: [
    { id: 'subnet', href: 'tools/subnet', title: 'Subnet Calculator', icon: 'subnet', where: 'browser',
      tagline: 'IPv4 & IPv6 subnetting',
      desc: 'Subnet details, splitting, route summarisation and a VLSM planner for IPv4 and IPv6.' },
    { id: 'config-diff', href: 'tools/config-diff', title: 'Config Diff', icon: 'configdiff', where: 'browser',
      tagline: 'Section-aware config compare',
      desc: 'Compare two device configs section by section, ignoring timestamps and other noise.' },
    { id: 'acl', href: 'tools/acl', title: 'ACL Checker', icon: 'acl', where: 'browser',
      tagline: 'Which line matches?',
      desc: 'Test a packet against Cisco ACLs: see the first matching line and spot shadowed rules.' },
  ] },
  { group: 'Text & files', items: [
    { id: 'compare', href: 'tools/compare', title: 'Text Compare', icon: 'compare', where: 'browser',
      tagline: 'Line-by-line diff',
      desc: 'Paste two blocks of text and see line-by-line differences, with edits highlighted inside each line.' },
    { id: 'pdf', href: 'tools/pdf-to-jpg', title: 'PDF → JPG', icon: 'image', where: 'server',
      tagline: 'Convert PDF pages to images',
      desc: 'Turn each page of a PDF into a JPG. Processed on the server and deleted after download.' },
  ] },
];
app.locals.TOOLS = TOOLS;
function findTool(p) {
  for (const g of TOOLS) {
    for (const t of g.items) {
      if (p === '/' + t.href || p.startsWith('/' + t.href + '/')) return t;
    }
  }
  return null;
}

// --- utils & storage dirs ---
const DATA_DIR = path.join(__dirname, 'data');
const PAD_DIR = path.join(DATA_DIR, 'pads');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const OUTPUT_DIR = path.join(DATA_DIR, 'outputs');
const FILES_DIR = path.join(DATA_DIR, 'files');   // per-pad files

for (const d of [DATA_DIR, PAD_DIR, UPLOAD_DIR, OUTPUT_DIR, FILES_DIR]) {
  fs.mkdirSync(d, { recursive: true });
}

function sanitizeRoom(input) {
  if (!input) return '';
  return String(input).toLowerCase().replace(/[^a-z0-9-_]/g, '').slice(0, 64);
}
function sanitizeFilename(input) {
  // keep basename, strip traversal, restrict chars
  const base = path.basename(String(input || ''));
  return base.replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 128);
}
function padFile(room) { return path.join(PAD_DIR, `${room}.json`); }
function padFilesDir(room) {
  const dir = path.join(FILES_DIR, room);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// list files helper (used for SSR and socket/JSON updates)
// [{ name, size }] sorted by name
function listPadFileDetails(room) {
  const dir = padFilesDir(room);
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    try {
      const st = fs.statSync(path.join(dir, name));
      if (st.isFile()) out.push({ name, size: st.size });
    } catch { /* removed while listing */ }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}
// Selected file names from a form/JSON body (field "files", one or many), limited to files that exist
function selectedPadFiles(room, body) {
  const raw = [].concat((body && body.files) || []);
  const dir = padFilesDir(room);
  const names = [...new Set(raw.map(sanitizeFilename).filter(Boolean))];
  return names.filter(n => fs.existsSync(path.join(dir, n)));
}

// --- pads state ---
const pads = Object.create(null);
const saveTimers = Object.create(null);
function loadPad(room) {
  if (pads[room]) return pads[room];
  const f = padFile(room);
  if (fs.existsSync(f)) {
    try {
      const { text = '', version = 0 } = JSON.parse(fs.readFileSync(f, 'utf8'));
      pads[room] = { text, version };
    } catch (err) {
      console.warn(`[${room}] pad data invalid or unreadable; resetting`, err);
      pads[room] = { text: '', version: 0 };
    }
  } else {
    pads[room] = { text: '', version: 0 };
  }
  return pads[room];
}
function scheduleSave(room) {
  clearTimeout(saveTimers[room]);
  saveTimers[room] = setTimeout(() => {
    const state = pads[room] || { text: '', version: 0 };
    fs.writeFile(padFile(room), JSON.stringify(state, null, 2), (err) => {
      if (err) console.error(`[${room}] persist error:`, err);
    });
  }, 250);
}

// --- multer (uploads) ---
const uploadPDF = multer({
  dest: UPLOAD_DIR,
  limits: { fileSize: 25 * 1024 * 1024 },
  fileFilter: (req, file, cb) => (/\.pdf$/i.test(file.originalname) ? cb(null, true) : cb(new Error('Only PDF files are allowed')))
});
// Per-file size limit for pad uploads (PAD_MAX_FILE_MB, default 1.5 GB). A proxy in front must allow
// request bodies at least this big (nginx: client_max_body_size).
const PAD_MAX_FILE_MB = Math.max(1, parseInt(process.env.PAD_MAX_FILE_MB || '1536', 10) || 1536);
const PAD_MAX_FILE_BYTES = PAD_MAX_FILE_MB * 1024 * 1024;
const PAD_MAX_FILE_LABEL = PAD_MAX_FILE_MB >= 1024 ? `${+(PAD_MAX_FILE_MB / 1024).toFixed(2)} GB` : `${PAD_MAX_FILE_MB} MB`;
app.locals.padMaxFileBytes = PAD_MAX_FILE_BYTES;
app.locals.padMaxFileLabel = PAD_MAX_FILE_LABEL;
const uploadAny = multer({
  dest: (req, file, cb) => cb(null, padFilesDir(sanitizeRoom(req.params.room))),
  limits: { fileSize: PAD_MAX_FILE_BYTES }
});

// --- converter (pdftoppm) ---
function pdfToJpg({ pdfPath, outPrefix, width, quality, dpi }) {
  return new Promise((resolve, reject) => {
    const args = ['-jpeg'];
    if (Number.isInteger(width) && width > 0) args.push('-scale-to', String(width));
    else if (Number.isInteger(dpi) && dpi > 0) args.push('-r', String(dpi));
    if (Number.isInteger(quality) && quality >= 1 && quality <= 100) args.push('-jpegopt', `quality=${quality}`);
    args.push(pdfPath, outPrefix);
    const proc = spawn('pdftoppm', args);
    let stderr = '';
    proc.stderr.on('data', d => (stderr += d.toString()));
    proc.on('error', err => reject(err));
    proc.on('close', code => code !== 0 ? reject(new Error(`pdftoppm exited ${code}: ${stderr}`)) : resolve());
  });
}
function safeCleanup(paths) { for (const p of paths) fs.unlink(p, () => {}); }

// ----------------------------- routes ------------------------------

// login
// Home (tools hub)
app.get('/', (_req, res) => {
  res.render('index', { title: 'Toolbox', home: true });
});

// Pads: index (enter key / generate) and handle ?room=XYZ
app.get('/pad', (req, res) => {
  const room = sanitizeRoom(req.query.room);
  if (room) return res.redirect(`/pad/${room}`);
  res.render('pad-index', { title: 'Shared Pad' });
});

// Specific pad
app.get('/pad/:room', (req, res) => {
  const room = sanitizeRoom(req.params.room);
  if (!room) return res.redirect('/pad');
  loadPad(room);
  const files = listPadFileDetails(room);
  res.render('pad', { title: `Pad: ${room}`, room, files });
});

// NEW: JSON list of files for a pad (for reliable live refresh)
app.get('/pad/:room/files.json', (req, res) => {
  const room = sanitizeRoom(req.params.room);
  if (!room) return res.status(400).json({ files: [] });
  try {
    return res.json({ files: listPadFileDetails(room) });
  } catch {
    return res.json({ files: [] });
  }
});

// Upload one or more files to a pad. The page's script sends one file per request (so a
// proxy body-size limit applies per file, with progress); the plain form posts them all at once.
const MAX_FILES_PER_UPLOAD = 20;
function receivePadFiles(req, res, next) {
  uploadAny.array('file', MAX_FILES_PER_UPLOAD)(req, res, (err) => {
    if (!err) return next();
    const msg = err.code === 'LIMIT_FILE_SIZE' ? `File too large (max ${PAD_MAX_FILE_LABEL} per file)`
      : err.code === 'LIMIT_UNEXPECTED_FILE' ? `Too many files (max ${MAX_FILES_PER_UPLOAD} per upload)`
      : 'Upload failed';
    if (!(err instanceof multer.MulterError)) console.error(err);
    res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).send(msg);
  });
}
function storePadFile(room, file) {
  const original = sanitizeFilename(file.originalname || 'file');
  const ext = path.extname(original) || '';
  const base = path.basename(original, ext) || 'file';
  let name = `${base}${ext}`;
  let i = 1;
  while (fs.existsSync(path.join(padFilesDir(room), name))) {
    name = `${base}_${i}${ext}`; i++;
  }
  fs.renameSync(file.path, path.join(padFilesDir(room), name));
  return name;
}
app.post('/pad/:room/files', receivePadFiles, (req, res) => {
  const files = req.files || [];
  const room = sanitizeRoom(req.params.room);
  const wantsJson = (req.get('accept') || '').includes('application/json');
  if (!room) {
    safeCleanup(files.map(f => f.path));
    return wantsJson ? res.status(400).json({ error: 'Invalid pad key' }) : res.redirect('/pad');
  }
  const stored = [];
  try {
    for (const f of files) stored.push(storePadFile(room, f));
  } catch (e) {
    console.error(e);
    safeCleanup(files.slice(stored.length).map(f => f.path));
    return res.status(400).send('Upload failed');
  } finally {
    // broadcast "files changed" (clients will fetch fresh list)
    if (stored.length) io.to(room).emit('files-changed', { room });
  }
  return wantsJson ? res.json({ files: stored }) : res.redirect(`/pad/${room}`);
});

// Download several pad files as one zip (streamed, stored uncompressed so big files are fast)
app.post('/pad/:room/files/zip', (req, res) => {
  const room = sanitizeRoom(req.params.room);
  if (!room) return res.status(400).send('Invalid pad key');
  const names = selectedPadFiles(room, req.body);
  if (!names.length) return res.status(400).send('No files selected');
  const dir = padFilesDir(room);
  res.attachment(`${room}-files.zip`);
  const archive = new ZipArchive({ store: true });
  archive.on('warning', err => console.warn('zip warning:', err.message));
  archive.on('error', err => { console.error('zip failed:', err); res.destroy(err); });
  archive.pipe(res);
  for (const n of names) archive.file(path.join(dir, n), { name: n });
  archive.finalize();
});

// Delete several pad files at once
app.post('/pad/:room/files/bulk-delete', (req, res) => {
  const room = sanitizeRoom(req.params.room);
  const wantsJson = (req.get('accept') || '').includes('application/json');
  if (!room) return wantsJson ? res.status(400).json({ error: 'Invalid pad key' }) : res.redirect('/pad');
  const dir = padFilesDir(room);
  const deleted = [];
  for (const n of selectedPadFiles(room, req.body)) {
    try { fs.unlinkSync(path.join(dir, n)); deleted.push(n); } catch (e) { console.error(e); }
  }
  if (deleted.length) io.to(room).emit('files-changed', { room });
  return wantsJson ? res.json({ deleted }) : res.redirect(`/pad/${room}`);
});

// Download a file from pad
app.get('/pad/:room/files/:file', (req, res) => {
  const room = sanitizeRoom(req.params.room);
  const file = sanitizeFilename(req.params.file);
  const full = path.join(padFilesDir(room), file);
  if (!fs.existsSync(full)) return res.status(404).send('Not found');
  res.download(full, { dotfiles: 'allow' }); // names are sanitised; allow e.g. ".env" uploads
});

// Delete a file from pad
app.post('/pad/:room/files/:file/delete', (req, res) => {
  const room = sanitizeRoom(req.params.room);
  const file = sanitizeFilename(req.params.file);
  const full = path.join(padFilesDir(room), file);
  try {
    if (fs.existsSync(full)) fs.unlinkSync(full);

    // broadcast "files changed" (clients will fetch fresh list)
    io.to(room).emit('files-changed', { room });

    return res.redirect(`/pad/${room}`);
  } catch (e) {
    console.error(e);
    return res.status(400).send('Delete failed');
  }
});

// Tools: Diagram workspace
app.get('/tools/draw', (_req, res) => {
  res.render('draw', { title: 'Diagram Workspace', drawIoUrl: DRAW_IO_URL });
});
// Tools: Text compare (diff runs entirely in the browser — nothing is sent to the server)
app.get('/tools/compare', (_req, res) => {
  res.render('tool_compare', { title: 'Compare' });
});
// Network tools (all run entirely in the browser)
app.get('/tools/subnet', (_req, res) => {
  res.render('tool_subnet', { title: 'Subnet Calculator' });
});
app.get('/tools/config-diff', (_req, res) => {
  res.render('tool_config_diff', { title: 'Config Diff' });
});
app.get('/tools/acl', (_req, res) => {
  res.render('tool_acl', { title: 'ACL Checker' });
});
// Tools: PDF -> JPG
app.get('/tools/pdf-to-jpg', (_req, res) => {
  res.render('tool_pdf_to_jpg', { title: 'PDF → JPG' });
});
app.post('/tools/pdf-to-jpg', uploadPDF.single('pdf'), async (req, res) => {
  try {
    const quality = Math.min(100, Math.max(1, parseInt(req.body.quality || '85', 10)));
    const width = req.body.width && req.body.width !== 'auto' ? Math.min(4096, Math.max(300, parseInt(req.body.width, 10))) : null;
    const dpi = req.body.dpi ? Math.min(600, Math.max(72, parseInt(req.body.dpi, 10))) : null;

    const pdfPath = req.file.path;
    const base = path.basename(req.file.filename);
    const workPrefix = path.join(OUTPUT_DIR, `pdf_${base}`);

    await pdfToJpg({ pdfPath, outPrefix: workPrefix, width, quality, dpi });

    const dir = path.dirname(workPrefix);
    const stem = path.basename(workPrefix);
    const files = fs.readdirSync(dir)
      .filter(f => f.startsWith(stem + '-') && f.endsWith('.jpg'))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    if (files.length === 0) throw new Error('No pages produced');

    if (files.length === 1) {
      const imgPath = path.join(dir, files[0]);
      res.download(imgPath, files[0], () => safeCleanup([pdfPath, imgPath]));
    } else {
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', 'attachment; filename="pages.zip"');
      const archive = new ZipArchive({ zlib: { level: 9 } });
      archive.on('error', err => { throw err; });
      archive.pipe(res);
      for (const f of files) archive.file(path.join(dir, f), { name: f });
      archive.finalize();
      res.on('finish', () => safeCleanup([pdfPath, ...files.map(f => path.join(dir, f))]));
    }
  } catch (e) {
    if (e.code === 'ENOENT') return res.status(500).send('Converter not available: pdftoppm not found.');
    console.error(e);
    res.status(400).send('Conversion failed: ' + e.message);
  }
});

// health
app.get('/health', (_req, res) => res.json({ ok: true, pads: Object.keys(pads).length }));

/* --------------------------- sockets (pads) ------------------------ */
io.on('connection', (socket) => {
  let currentRoom = null;
  socket.on('join', ({ room }) => {
    const r = sanitizeRoom(room);
    if (!r) return;
    if (currentRoom) socket.leave(currentRoom);
    currentRoom = r;
    socket.join(r);
    const state = loadPad(r);
    socket.emit('init', { text: state.text, version: state.version, room: r });
    const count = io.sockets.adapter.rooms.get(r)?.size || 0;
    io.to(r).emit('user-count', count);
  });

  // IMPORTANT: don't echo the update back to the sender (prevents clobbering)
  socket.on('text-update', ({ room, text }) => {
    const r = sanitizeRoom(room);
    if (!r || typeof text !== 'string') return;
    const state = loadPad(r);
    state.text = text;
    state.version++;
    scheduleSave(r);
    socket.to(r).emit('text-apply', { text: state.text, version: state.version, room: r });
    socket.emit('ack', { version: state.version }); // let sender know we're synced
  });

  socket.on('disconnect', () => {
    if (!currentRoom) return;
    const count = io.sockets.adapter.rooms.get(currentRoom)?.size || 0;
    io.to(currentRoom).emit('user-count', count);
  });
});

server.listen(PORT, () => {
  console.log(`Tools + Shared Pad running on http://localhost:${PORT}`);
});
