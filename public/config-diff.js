// Config Diff: compares two device configs section by section. Configs are
// parsed into a tree (indentation, Junos braces, RouterOS "/section" and
// INI "[section]" headers), noise is filtered, then each level is diffed with
// the Compare tool's engine. Logic first (testable in Node), then the page.
(function () {
  'use strict';

  const isNode = typeof module !== 'undefined' && module.exports;
  const D = isNode ? require('./compare.js') : window.TextDiff;

  // Lines that change between two backups of the same config.
  const VOLATILE = [
    [/^Building configuration/i, 'Cisco "Building configuration..."'],
    [/^Current configuration\s*:/i, 'Cisco "Current configuration : N bytes"'],
    [/^!\s*(Last configuration change|NVRAM config last updated|No configuration change since)/i, 'Cisco change timestamps'],
    [/^!\s*Time:/i, 'NX-OS "!Time:" header'],
    [/^!\s*(Command|Running configuration last done at)\b/i, 'NX-OS / Arista command header'],
    [/^!\s*device:/i, 'Arista "! device:" header'],
    [/^ntp clock-period/i, 'Cisco "ntp clock-period" (drifts by itself)'],
    [/^##\s*Last (commit|changed):/i, 'Junos "## Last commit/changed"'],
    [/^#(config-version|conf_file_ver|buildno|global_vdom)=/i, 'FortiOS backup header'],
    [/\sENC\s+\S+/, 'FortiOS ENC secrets (re-encrypted on every backup)'],
    [/^#.*\bby RouterOS\b/i, 'MikroTik export timestamp'],
    [/^\S+[#>]\s*(show|sh|display|dis)\s/i, 'CLI prompt + show command'],
  ];

  const CLOSERS = new Set(['}', '};', 'exit', 'exit-address-family', 'exit-peer-policy', 'exit-peer-session',
    'exit-af-interface', 'exit-af-topology', 'exit-sf-interface', 'exit-sf-topology', 'exit-service-family',
    'exit-vrf', 'quit', 'next', 'end']);

  function normKey(text, opts) {
    let k = text.replace(/\s*\{\s*$/, '').replace(/;\s*$/, '').replace(/\s+/g, ' ').trim();
    if (opts.ignoreCase) k = k.toLowerCase();
    return k;
  }

  function indentWidth(raw) {
    let w = 0;
    for (const ch of raw) {
      if (ch === ' ') w++;
      else if (ch === '\t') w += 4;
      else break;
    }
    return w;
  }

  // Returns { root, ignored } where root.children is the parsed tree.
  function parseConfig(text, opts) {
    opts = opts || {};
    const ignore = opts.ignore || [];
    const rawLines = String(text).split(/\r\n|\r|\n/);

    // join RouterOS line continuations ("...\" + next line)
    const lines = [];
    for (let i = 0; i < rawLines.length; i++) {
      let line = rawLines[i];
      const start = i;
      while (/\\$/.test(line) && i + 1 < rawLines.length) line = line.slice(0, -1) + rawLines[++i].trim();
      lines.push({ raw: line, no: start + 1 });
    }

    const braceMode = lines.some((l) => /\{\s*$/.test(l.raw)) && lines.some((l) => /^\s*\}\s*;?\s*$/.test(l.raw));
    const root = { text: '', key: '', children: [], line: 0 };
    const stack = [{ indent: -1, node: root }];
    let flatSection = null; // RouterOS "/ip address" or INI "[section]" header
    let depth = 0;          // brace depth in braceMode
    let ignored = 0;

    for (let i = 0; i < lines.length; i++) {
      const { raw, no } = lines[i];
      const trimmed = raw.trim();
      if (!trimmed) continue;

      if (braceMode && /^\}\s*;?$/.test(trimmed)) { depth = Math.max(0, depth - 1); continue; }
      if (/^!+$/.test(trimmed) || CLOSERS.has(trimmed.toLowerCase())) continue;
      const isComment = /^[!#]/.test(trimmed);
      if ((opts.ignoreVolatile !== false && VOLATILE.some(([re]) => re.test(trimmed))) ||
          (opts.ignoreComments && isComment) ||
          ignore.some((re) => re.test(trimmed))) {
        ignored++;
        if (braceMode && /\{\s*$/.test(trimmed)) depth++;
        continue;
      }

      let indent = braceMode ? depth : indentWidth(raw);
      const isHeader = indent === 0 && (/^\/[a-z]/i.test(trimmed) || /^\[[^\]]+\]$/.test(trimmed));
      if (indent === 0) {
        if (isHeader) flatSection = true;
        else if (flatSection) indent = 1;
      }

      while (stack.length > 1 && stack[stack.length - 1].indent >= indent) stack.pop();
      const parent = stack[stack.length - 1].node;
      const node = { text: trimmed.replace(/\s*\{\s*$/, ''), key: normKey(trimmed, opts), children: [], line: no };
      parent.children.push(node);
      stack.push({ indent, node });
      if (braceMode && /\{\s*$/.test(trimmed)) depth++;

      // Cisco multi-line banner: everything up to the closing delimiter belongs to it
      const banner = !braceMode && trimmed.match(/^banner\s+\S+\s+(\^C|\S)(.*)$/i);
      if (banner && !banner[2].includes(banner[1])) {
        const delim = banner[1];
        while (++i < lines.length) {
          const b = lines[i];
          node.children.push({ text: b.raw.trimEnd(), key: b.raw.trimEnd(), children: [], line: b.no });
          if (b.raw.includes(delim)) break;
        }
      }
    }
    return { root, ignored };
  }

  // Keys made unique among siblings ("line", "line#2", ...)
  function siblingKeys(nodes) {
    const seen = new Map();
    return nodes.map((n) => {
      const c = (seen.get(n.key) || 0) + 1;
      seen.set(n.key, c);
      return c === 1 ? n.key : `${n.key}\u0001${c}`;
    });
  }

  function whole(node, status) {
    return { status, text: node.text, line: node.line, children: node.children.map((c) => whole(c, status)) };
  }

  function compareNode(a, b) {
    const children = diffChildren(a.children, b.children);
    const changed = children.some((c) => c.status !== 'same' || c.moved);
    return { status: changed ? 'mod' : 'same', text: b.text, lineA: a.line, lineB: b.line, children };
  }

  function diffChildren(aKids, bKids) {
    const ka = siblingKeys(aKids), kb = siblingKeys(bKids);
    const ops = D.diffSeq(ka, kb);
    const delByKey = new Map(), insKeys = new Set();
    for (const op of ops) {
      if (op.t === 'del') delByKey.set(ka[op.i], aKids[op.i]);
      else if (op.t === 'ins') insKeys.add(kb[op.j]);
    }
    const out = [];
    for (const op of ops) {
      if (op.t === 'eq') out.push(compareNode(aKids[op.i], bKids[op.j]));
      else if (op.t === 'del') {
        if (!insKeys.has(ka[op.i])) out.push({ ...whole(aKids[op.i], 'del'), lineA: aKids[op.i].line });
      } else {
        const key = kb[op.j];
        if (delByKey.has(key)) out.push({ ...compareNode(delByKey.get(key), bKids[op.j]), moved: true });
        else out.push({ ...whole(bKids[op.j], 'add'), lineB: bKids[op.j].line });
      }
    }
    return out;
  }

  function subtreeSize(n) {
    return 1 + n.children.reduce((t, c) => t + subtreeSize(c), 0);
  }

  function stats(nodes) {
    const s = { added: 0, removed: 0, moved: 0, sections: 0 };
    const walk = (list) => {
      for (const n of list) {
        if (n.status === 'add') { s.added += subtreeSize(n); continue; }
        if (n.status === 'del') { s.removed += subtreeSize(n); continue; }
        if (n.moved) s.moved++;
        walk(n.children);
      }
    };
    walk(nodes);
    s.sections = nodes.filter((n) => n.status !== 'same' || n.moved).length;
    return s;
  }

  function diffConfigs(aText, bText, opts) {
    const a = parseConfig(aText, opts), b = parseConfig(bText, opts);
    const tree = diffChildren(a.root.children, b.root.children);
    return { tree, stats: stats(tree), ignored: { base: a.ignored, compared: b.ignored } };
  }

  // Flattens the diff tree into display rows; unchanged runs collapse in onlyChanges mode.
  function flatten(nodes, onlyChanges, depth, out) {
    depth = depth || 0;
    out = out || [];
    let skipped = 0;
    const flush = () => { if (skipped) { out.push({ skip: skipped, depth }); skipped = 0; } };
    for (const n of nodes) {
      if (onlyChanges && n.status === 'same' && !n.moved) { skipped += subtreeSize(n); continue; }
      flush();
      out.push({ depth, status: n.status, moved: !!n.moved, text: n.text, lineA: n.lineA, lineB: n.lineB });
      if (n.status === 'add' || n.status === 'del') {
        const all = (list, d) => list.forEach((c) => {
          out.push({ depth: d, status: n.status, moved: false, text: c.text, lineA: n.status === 'del' ? c.line : undefined, lineB: n.status === 'add' ? c.line : undefined });
          all(c.children, d + 1);
        });
        all(n.children, depth + 1);
      } else {
        flatten(n.children, onlyChanges, depth + 1, out);
      }
    }
    flush();
    return out;
  }

  function asText(rows) {
    return rows.map((r) => {
      const pad = '  '.repeat(r.depth);
      if (r.skip) return `  ${pad}⋯ ${r.skip} unchanged line${r.skip === 1 ? '' : 's'}`;
      const mark = r.status === 'add' ? '+' : r.status === 'del' ? '-' : r.moved ? '>' : ' ';
      return `${mark} ${pad}${r.text}`;
    }).join('\n');
  }

  const api = { parseConfig, diffConfigs, flatten, asText, VOLATILE };
  if (isNode) { module.exports = api; return; }

  // ---------- page ----------

  const T = window.Toolkit;
  const $ = (id) => document.getElementById(id);
  const base = $('cfgBase'), other = $('cfgOther');
  const optVolatile = $('cfgVolatile'), optComments = $('cfgComments'), optCase = $('cfgCase'), optOnly = $('cfgOnly');
  const customBox = $('cfgIgnore');
  let last = null;

  // list the built-in volatile patterns in the help panel
  const volList = $('cfgVolatileList');
  for (const [, label] of VOLATILE) volList.appendChild(T.el('li', null, label));

  function customPatterns() {
    const res = [], bad = [];
    customBox.value.split('\n').map((s) => s.trim()).filter(Boolean).forEach((p) => {
      try { res.push(new RegExp(p, 'i')); } catch { bad.push(p); }
    });
    return { res, bad };
  }

  function render() {
    const rows = flatten(last.tree, optOnly.checked);
    const out = $('cfgTree');
    out.textContent = '';
    const s = last.stats;
    const summary = $('cfgSummary');
    summary.textContent = '';
    if (!s.added && !s.removed && !s.moved) {
      summary.appendChild(T.el('strong', 'ok', 'No configuration differences'));
    } else {
      summary.appendChild(T.el('span', 'chip chip-edit', `${s.sections} top-level section${s.sections === 1 ? '' : 's'} changed`));
      summary.appendChild(T.el('span', 'chip chip-del', `${s.removed} removed`));
      summary.appendChild(T.el('span', 'chip chip-ins', `${s.added} added`));
      if (s.moved) summary.appendChild(T.el('span', 'chip chip-move', `${s.moved} moved`));
    }
    const ign = last.ignored.base + last.ignored.compared;
    if (ign) summary.appendChild(T.el('span', 'text-muted', `${ign} noise line${ign === 1 ? '' : 's'} ignored`));

    if (!rows.length) out.appendChild(T.el('div', 'cfg-row cfg-skip', 'Both configs are empty after filtering.'));
    const frag = document.createDocumentFragment();
    for (const r of rows) {
      const div = T.el('div', 'cfg-row');
      div.style.setProperty('--depth', r.depth);
      if (r.skip) {
        div.classList.add('cfg-skip');
        div.appendChild(T.el('span', 'cfg-mark', ''));
        div.appendChild(T.el('span', 'cfg-text', `⋯ ${r.skip} unchanged line${r.skip === 1 ? '' : 's'}`));
      } else {
        const cls = r.status === 'add' ? 'cfg-add' : r.status === 'del' ? 'cfg-del' : r.moved ? 'cfg-moved' : r.status === 'mod' ? 'cfg-mod' : 'cfg-same';
        div.classList.add(cls);
        const mark = r.status === 'add' ? '+' : r.status === 'del' ? '−' : r.moved ? '↕' : '';
        div.appendChild(T.el('span', 'cfg-mark', mark));
        div.appendChild(T.el('span', 'cfg-text', r.text));
        const where = [r.lineA != null ? `base line ${r.lineA}` : null, r.lineB != null ? `compared line ${r.lineB}` : null].filter(Boolean).join(' · ');
        if (where) div.title = where + (r.moved ? ' · moved within its section' : '');
      }
      frag.appendChild(div);
    }
    out.appendChild(frag);
    $('cfgResult').classList.remove('hidden');
  }

  function run() {
    const custom = customPatterns();
    T.showError($('cfgError'), custom.bad.length ? `Invalid pattern${custom.bad.length > 1 ? 's' : ''} skipped: ${custom.bad.join(', ')}` : '');
    last = diffConfigs(base.value, other.value, {
      ignoreVolatile: optVolatile.checked,
      ignoreComments: optComments.checked,
      ignoreCase: optCase.checked,
      ignore: custom.res,
    });
    render();
  }

  $('cfgRun').addEventListener('click', run);
  $('cfgSwap').addEventListener('click', () => {
    const t = base.value; base.value = other.value; other.value = t;
    if (last) run();
  });
  $('cfgClear').addEventListener('click', () => {
    base.value = ''; other.value = ''; last = null;
    $('cfgResult').classList.add('hidden');
    base.focus();
  });
  $('cfgCopy').addEventListener('click', (e) => { if (last) T.copyText(e.currentTarget, asText(flatten(last.tree, optOnly.checked))); });
  [optVolatile, optComments, optCase].forEach((o) => o.addEventListener('change', () => { if (last) run(); }));
  customBox.addEventListener('input', T.debounce(() => { if (last) run(); }, 300));
  optOnly.addEventListener('change', () => { if (last) render(); });
  [base, other].forEach((t) => t.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); run(); }
  }));
})();
