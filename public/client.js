(() => {
  // connect relative to where client.js was served from, so it also works under a sub-path proxy
  const socket = io({ path: new URL('socket.io', document.currentScript.src).pathname });
  const pad = document.getElementById('pad');
  const users = document.getElementById('users');
  const sync = document.getElementById('sync');
  const fileList = document.getElementById('file-list');

  const room = pad ? pad.dataset.room : null;
  let applyingRemote = false;
  let lastAppliedVersion = 0;
  let pendingTimer = null;

  function setSync(state) {
    if (!sync) return;
    sync.classList.remove('ok', 'busy');
    if (state === 'busy') {
      sync.textContent = 'Syncing…';
      sync.classList.add('busy');
    } else {
      sync.textContent = 'Synced';
      sync.classList.add('ok');
    }
  }

  if (room) {
    socket.emit('join', { room });
  }

  socket.on('init', ({ text, version }) => {
    if (!pad) return;
    applyingRemote = true;
    pad.value = text || '';
    applyingRemote = false;
    lastAppliedVersion = version || 0;
    setSync('ok');
  });

  socket.on('user-count', (n) => {
    if (users) users.textContent = `${n} online`;
  });

  // Apply remote text changes only (we no longer echo to self)
  socket.on('text-apply', ({ text, version }) => {
    if (!pad || typeof text !== 'string') return;
    if (!version || version <= lastAppliedVersion) return;
    const start = pad.selectionStart, end = pad.selectionEnd;
    applyingRemote = true;
    pad.value = text;
    applyingRemote = false;
    lastAppliedVersion = version;
    try {
      const len = pad.value.length;
      pad.selectionStart = Math.min(start, len);
      pad.selectionEnd = Math.min(end, len);
    } catch {}
    setSync('ok');
  });

  // Sender-only ack
  socket.on('ack', ({ version }) => {
    if (typeof version === 'number') {
      lastAppliedVersion = Math.max(lastAppliedVersion, version);
    }
    setSync('ok');
  });

  function sendUpdate() {
    if (!pad || applyingRemote) return;
    setSync('busy');
    socket.emit('text-update', { room, text: pad.value });
  }

  if (pad) {
    // Slightly longer debounce to reduce churn and avoid races
    pad.addEventListener('input', () => {
      clearTimeout(pendingTimer);
      pendingTimer = setTimeout(sendUpdate, 150);
    });
  }

  // ---- Realtime file list with multi-select ----
  // Ticked files survive live refreshes (another tab uploading or deleting re-renders the list).

  const FILE_ICON = '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>';
  const TRASH_ICON = '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/></svg>';
  const fmtSize = (n) => n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB`
    : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1073741824).toFixed(2)} GB`;
  const esc = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const fileForm = document.getElementById('fileForm');
  const toolbar = document.getElementById('fileToolbar');
  const selectAll = document.getElementById('selectAll');
  const selCount = document.getElementById('selCount');
  const dlBtn = document.getElementById('dlSelected');
  const delBtn = document.getElementById('delSelected');
  const selected = new Set();
  let current = []; // [{ name, size }]

  function updateSelectionUI() {
    if (!toolbar) return;
    const n = selected.size;
    toolbar.hidden = current.length === 0;
    selectAll.checked = n > 0 && n === current.length;
    selectAll.indeterminate = n > 0 && n < current.length;
    if (n === 0) {
      selCount.textContent = 'Select all';
    } else {
      const bytes = current.filter(f => selected.has(f.name)).reduce((s, f) => s + f.size, 0);
      selCount.textContent = `${n} selected · ${fmtSize(bytes)}`;
    }
    dlBtn.disabled = delBtn.disabled = n === 0;
    dlBtn.title = n > 1 ? `Download ${n} files as one zip` : 'Download the selected file';
    fileList.querySelectorAll('li[data-file]').forEach(li => li.classList.toggle('selected', selected.has(li.dataset.file)));
  }

  function renderFiles(files) {
    current = files;
    const names = new Set(files.map(f => f.name));
    for (const n of [...selected]) if (!names.has(n)) selected.delete(n); // drop files that are gone
    if (!files.length) {
      fileList.innerHTML = '<li class="file-empty">No files uploaded yet.</li>';
    } else {
      fileList.innerHTML = files.map(f => {
        const ef = encodeURIComponent(f.name), sf = esc(f.name);
        return `
          <li data-file="${sf}">
            <input class="file-select" type="checkbox" name="files" value="${sf}" aria-label="Select ${sf}"${selected.has(f.name) ? ' checked' : ''}>
            <a class="file-name" href="/pad/${room}/files/${ef}" title="${sf}">${FILE_ICON}<span>${sf}</span></a>
            <span class="file-size">${fmtSize(f.size)}</span>
            <button class="icon-btn file-del" type="submit" formaction="/pad/${room}/files/${ef}/delete" data-file="${sf}" title="Delete ${sf}" aria-label="Delete ${sf}">${TRASH_ICON}</button>
          </li>`;
      }).join('');
    }
    updateSelectionUI();
  }

  async function refreshFiles() {
    if (!fileList || !room) return;
    try {
      const res = await fetch(`/pad/${room}/files.json`, { cache: 'no-store' });
      const data = await res.json();
      renderFiles((Array.isArray(data.files) ? data.files : []).filter(f => f && typeof f.name === 'string'));
    } catch {
      // ignore fetch errors; list will refresh next change or page reload
    }
  }

  async function deleteFiles(names) {
    const body = new URLSearchParams();
    names.forEach(n => body.append('files', n));
    try {
      const res = await fetch(`/pad/${room}/files/bulk-delete`, {
        method: 'POST', headers: { Accept: 'application/json' }, body,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      names.forEach(n => selected.delete(n));
    } catch (err) {
      alert(`Delete failed: ${err.message}`);
    }
    refreshFiles();
  }

  if (fileForm && fileList && room) {
    fileList.addEventListener('change', (e) => {
      if (!e.target.classList.contains('file-select')) return;
      if (e.target.checked) selected.add(e.target.value); else selected.delete(e.target.value);
      updateSelectionUI();
    });
    selectAll.addEventListener('change', () => {
      selected.clear();
      if (selectAll.checked) current.forEach(f => selected.add(f.name));
      fileList.querySelectorAll('.file-select').forEach(cb => { cb.checked = selectAll.checked; });
      updateSelectionUI();
    });
    // One handler for the list form's buttons (capture phase, so it runs before the browser submits)
    fileForm.addEventListener('click', (e) => {
      const btn = e.target.closest('button');
      if (!btn || !fileForm.contains(btn)) return;
      if (btn === dlBtn) {
        const names = [...selected];
        if (names.length === 1) {
          // a single file downloads as itself, not inside a zip
          e.preventDefault();
          const a = document.createElement('a');
          a.href = `/pad/${room}/files/${encodeURIComponent(names[0])}`;
          a.download = names[0];
          document.body.appendChild(a); a.click(); a.remove();
        }
        // several: let the form post to /files/zip; the response is a download, the page stays
        return;
      }
      e.preventDefault();
      if (btn === delBtn) {
        const names = [...selected];
        if (!names.length) return;
        const list = names.length <= 5 ? `\n\n${names.join('\n')}` : '';
        if (confirm(`Delete ${names.length} file${names.length === 1 ? '' : 's'}? This can't be undone.${list}`)) deleteFiles(names);
      } else if (btn.classList.contains('file-del')) {
        const name = btn.dataset.file;
        if (confirm(`Delete ${name}?`)) deleteFiles([name]);
      }
    }, true);
    // take over the server-rendered list (same markup) so sizes/selection state are tracked
    refreshFiles();
  }

  socket.on('files-changed', () => {
    refreshFiles();
  });

  // ---- Uploads: several files at once, by picker or drag & drop ----
  // Each file goes in its own request (so a proxy's body-size limit applies per file) with a
  // progress bar. Without this script the form still posts all selected files in one request.
  const uploadForm = document.querySelector('.upload-form');
  if (uploadForm && room) {
    const input = document.getElementById('fileInput');
    const chosen = document.getElementById('fileChosen');
    const btn = document.getElementById('uploadBtn');
    const status = document.getElementById('uploadStatus');
    const text = document.getElementById('uploadText');
    const bar = document.getElementById('uploadBar');
    const drop = document.querySelector('.pad-files');
    const chosenDefault = chosen.textContent;
    const maxBytes = Number(uploadForm.dataset.maxBytes) || Infinity;
    const maxLabel = uploadForm.dataset.maxLabel || '';
    let busy = false;

    function showChosen() {
      const files = Array.from(input.files);
      if (!files.length) { chosen.textContent = chosenDefault; return; }
      const total = files.reduce((s, f) => s + f.size, 0);
      chosen.textContent = files.length === 1
        ? `${files[0].name} (${fmtSize(total)})`
        : `${files.length} files selected (${fmtSize(total)})`;
    }

    function uploadOne(file, onProgress) {
      return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', `/pad/${room}/files`);
        xhr.setRequestHeader('Accept', 'application/json');
        xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded); };
        xhr.onload = () => (xhr.status >= 200 && xhr.status < 300)
          ? resolve()
          : reject(new Error(xhr.status === 413 ? 'too large' : (xhr.responseText || `HTTP ${xhr.status}`).slice(0, 120)));
        xhr.onerror = () => reject(new Error('network error'));
        const fd = new FormData();
        fd.append('file', file, file.name);
        xhr.send(fd);
      });
    }

    async function uploadAll(files) {
      if (busy || !files.length) return;
      busy = true;
      btn.disabled = true;
      status.hidden = false;
      status.classList.remove('error');
      bar.style.width = '0%';
      const total = files.reduce((s, f) => s + f.size, 0) || 1;
      let done = 0;
      const failed = [];
      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        const label = files.length > 1 ? `Uploading ${i + 1} of ${files.length}: ${f.name}` : `Uploading ${f.name}`;
        text.textContent = label;
        if (f.size > maxBytes) {
          // reject before sending: the server would refuse it after the whole upload
          failed.push(`${f.name} (over ${maxLabel})`);
          done += f.size;
          continue;
        }
        try {
          await uploadOne(f, (loaded) => { bar.style.width = `${Math.round(((done + loaded) / total) * 100)}%`; });
        } catch (err) {
          failed.push(`${f.name} (${err.message})`);
        }
        done += f.size;
        bar.style.width = `${Math.round((done / total) * 100)}%`;
      }
      const ok = files.length - failed.length;
      if (failed.length) {
        status.classList.add('error');
        text.textContent = `Uploaded ${ok} of ${files.length}. Failed: ${failed.join(', ')}`;
      } else {
        text.textContent = `Uploaded ${ok} file${ok === 1 ? '' : 's'}`;
        setTimeout(() => { if (!busy) status.hidden = true; }, 2500);
      }
      input.value = '';
      showChosen();
      busy = false;
      btn.disabled = false;
      refreshFiles();
    }

    input.addEventListener('change', showChosen);
    uploadForm.addEventListener('submit', (e) => {
      e.preventDefault();
      uploadAll(Array.from(input.files));
    });

    // Drag & drop onto the Files card uploads straight away. Dropping files anywhere else is
    // swallowed so a near-miss doesn't navigate away from the pad.
    const hasFiles = (e) => Array.from(e.dataTransfer?.types || []).includes('Files');
    let depth = 0;
    drop.addEventListener('dragenter', (e) => { if (hasFiles(e)) { depth++; drop.classList.add('dragging'); } });
    drop.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; drop.classList.remove('dragging'); } });
    window.addEventListener('dragover', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = drop.contains(e.target) ? 'copy' : 'none';
    });
    window.addEventListener('drop', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      drop.classList.remove('dragging');
      if (drop.contains(e.target)) uploadAll(Array.from(e.dataTransfer.files));
    });
  }

  // Optional: Esc to go home
  if (pad) {
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') window.location.href = '/';
    });
  }
})();
