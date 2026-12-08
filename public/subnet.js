// Subnet calculator: details, split, summarise and VLSM. Logic first (testable
// in Node), then the page wiring.
(function () {
  'use strict';

  const L = (typeof module !== 'undefined' && module.exports) ? require('./iplib.js') : window.IPLib;
  const fmt = (fam, n) => L.formatIP(fam, n);
  const count = (n) => L.formatCount(n);
  const pow = (bits) => (bits > 24 ? `2^${bits} (${count(1n << BigInt(bits))})` : count(1n << BigInt(bits)));

  // ---------- calculator ----------

  // Returns { rows: [[label, value, note?]], binary?: {...} } or { error }
  function details(input) {
    const c = L.parseCidr(input);
    if (c.error) return { error: c.error };
    const { family, address, prefix } = c;
    const net = L.networkOf(family, address, prefix);
    const last = L.lastOf(family, net, prefix);
    const total = L.addressCount(family, prefix);
    const rows = [];
    const rz = L.reverseZone(family, net, prefix);
    const zoneNote = rz.exact ? '' : (family === 4
      ? 'Prefix is not on an octet boundary: delegate with RFC 2317 classless records'
      : 'Prefix is not on a nibble boundary');

    if (family === 4) {
      const mask = L.prefixToMask(prefix, 4);
      let first = net + 1n, lastHost = last - 1n, usable = total - 2n, bcast = fmt(4, last), role;
      if (prefix === 32) { first = net; lastHost = net; usable = 1n; bcast = '— (host route)'; }
      if (prefix === 31) { first = net; lastHost = last; usable = 2n; bcast = '— (point-to-point link, RFC 3021)'; }
      if (prefix >= 31) role = 'Usable host address';
      else if (address === net) role = 'Network address (not usable as a host)';
      else if (address === last) role = 'Broadcast address (not usable as a host)';
      else role = `Host ${count(address - net)} of ${count(usable)}`;

      rows.push(['Address', fmt(4, address), role]);
      rows.push(['Network', `${fmt(4, net)}/${prefix}`]);
      rows.push(['Netmask', fmt(4, mask)]);
      rows.push(['Wildcard mask', fmt(4, L.hostMask(prefix, 4)), 'For Cisco ACLs and OSPF network statements']);
      rows.push(['Broadcast', bcast]);
      rows.push(['Usable range', `${fmt(4, first)} – ${fmt(4, lastHost)}`]);
      rows.push(['Usable hosts', count(usable)]);
      rows.push(['Total addresses', count(total)]);
      rows.push(['Type', L.classify(4, address)]);
      rows.push(['Class (legacy)', L.v4Class(address)]);
      rows.push(['Reverse DNS (PTR)', L.ptrName(4, address)]);
      rows.push(['Reverse zone', rz.zone, zoneNote]);
      rows.push(['Hex', '0x' + address.toString(16).padStart(8, '0').toUpperCase()]);
      rows.push(['Decimal', address.toString()]);
      return { family, prefix, rows, binary: { address, mask, prefix } };
    }

    rows.push(['Address', L.formatV6(address)]);
    rows.push(['Expanded', L.expandV6(address)]);
    rows.push(['Network', `${L.formatV6(net)}/${prefix}`]);
    rows.push(['First address', L.formatV6(net)]);
    rows.push(['Last address', L.formatV6(last)]);
    rows.push(['Total addresses', pow(128 - prefix)]);
    if (prefix < 64) rows.push(['/64 subnets', pow(64 - prefix), 'Standard LAN size: one /64 per VLAN']);
    if (prefix > 64 && prefix < 127) rows.push(['Note', 'Longer than /64', 'SLAAC needs a /64; /127 is recommended for point-to-point links (RFC 6164)']);
    rows.push(['Type', L.classify(6, address)]);
    rows.push(['Reverse DNS (PTR)', L.ptrName(6, address)]);
    rows.push(['Reverse zone', rz.zone, zoneNote]);
    return { family, prefix, rows };
  }

  // ---------- split ----------

  const SPLIT_LIMIT = 1024;

  function splitOptions(family, prefix) {
    const bits = Number(L.BITS[family]);
    const opts = [];
    for (let p = prefix + 1; p <= Math.min(bits, prefix + 32); p++) {
      const subnets = p - prefix;
      let label = `/${p} — ${pow(subnets)} subnet${subnets === 0 ? '' : 's'}`;
      if (family === 4) {
        const size = 1n << BigInt(32 - p);
        const hosts = p === 32 ? 1n : p === 31 ? 2n : size - 2n;
        label += ` × ${count(hosts)} host${hosts === 1n ? '' : 's'}`;
      }
      opts.push({ prefix: p, label });
    }
    return opts;
  }

  function split(input, newPrefix) {
    const c = L.parseCidr(input);
    if (c.error) return { error: c.error };
    const { family } = c;
    const bits = Number(L.BITS[family]);
    if (!(newPrefix > c.prefix && newPrefix <= bits)) return { error: `Pick a prefix longer than /${c.prefix}` };
    const net = L.networkOf(family, c.address, c.prefix);
    const total = 1n << BigInt(newPrefix - c.prefix);
    const step = L.addressCount(family, newPrefix);
    const shown = total > BigInt(SPLIT_LIMIT) ? SPLIT_LIMIT : Number(total);
    const rows = [];
    for (let i = 0; i < shown; i++) {
      const sub = net + step * BigInt(i);
      const last = sub + step - 1n;
      let range, bcast, hosts;
      if (family === 4) {
        if (newPrefix === 32) { range = fmt(4, sub); bcast = '—'; hosts = 1n; }
        else if (newPrefix === 31) { range = `${fmt(4, sub)} – ${fmt(4, last)}`; bcast = '—'; hosts = 2n; }
        else { range = `${fmt(4, sub + 1n)} – ${fmt(4, last - 1n)}`; bcast = fmt(4, last); hosts = step - 2n; }
      } else {
        range = `${L.formatV6(sub)} – ${L.formatV6(last)}`; bcast = '—'; hosts = step;
      }
      rows.push({ cidr: `${fmt(family, sub)}/${newPrefix}`, range, bcast, hosts: count(hosts) });
    }
    return { family, network: `${fmt(family, net)}/${c.prefix}`, total, rows, truncated: total > BigInt(shown) };
  }

  // ---------- summarise ----------

  // Accepts CIDRs, "addr mask", bare addresses and "a - b" ranges.
  function parseList(text) {
    const items = [], errors = [];
    const lines = String(text).split(/[\n,;]+/);
    lines.forEach((raw) => {
      const line = raw.replace(/#.*/, '').trim();
      if (!line) return;
      const range = line.match(/^(\S+)\s*-\s*(\S+)$/);
      if (range) {
        const a = L.parseIP(range[1]), b = L.parseIP(range[2]);
        if (!a || !b) { errors.push(`"${line}": not a valid address range`); return; }
        if (a.family !== b.family) { errors.push(`"${line}": mixes IPv4 and IPv6`); return; }
        if (a.value > b.value) { errors.push(`"${line}": start is after end`); return; }
        items.push({ family: a.family, start: a.value, end: b.value });
        return;
      }
      const c = L.parseCidr(line);
      if (!c.error) { items.push(c); return; }
      // several space-separated entries on one line
      const parts = line.split(/\s+/);
      if (parts.length > 1 && parts.every((p) => !L.parseCidr(p).error)) {
        parts.forEach((p) => items.push(L.parseCidr(p)));
        return;
      }
      errors.push(`"${line}": ${c.error}`);
    });
    return { items, errors };
  }

  function summariseText(text) {
    const { items, errors } = parseList(text);
    const exact = L.summarize(items);
    const supers = [];
    for (const fam of [4, 6]) {
      if (!exact[fam].length) continue;
      supers.push(L.supernet(fam, exact[fam]));
    }
    return {
      inputs: items.length,
      exact: exact[4].concat(exact[6]).map(L.cidrString),
      supernets: supers.map(L.cidrString),
      errors,
    };
  }

  // ---------- VLSM ----------

  function parseNeeds(text) {
    const needs = [], errors = [];
    String(text).split('\n').forEach((raw, i) => {
      const line = raw.trim();
      if (!line) return;
      let m = line.match(/^(\d+)$/);
      if (m) { needs.push({ name: `Subnet ${needs.length + 1}`, hosts: Number(m[1]) }); return; }
      m = line.match(/^(.*?)[\s,:=]+(\d+)$/);
      if (m) { needs.push({ name: m[1].trim(), hosts: Number(m[2]) }); return; }
      errors.push(`Line ${i + 1}: "${line}" — expected "name hosts"`);
    });
    for (const n of needs) if (n.hosts < 1) errors.push(`"${n.name}": needs at least 1 host`);
    return { needs, errors };
  }

  function vlsm(baseInput, needsText, use31) {
    const c = L.parseCidr(baseInput);
    if (c.error) return { error: c.error };
    if (c.family !== 4) return { error: 'The VLSM planner works with IPv4 blocks (IPv6 LANs are normally all /64)' };
    const { needs, errors } = parseNeeds(needsText);
    if (errors.length) return { error: errors.join('\n') };
    if (!needs.length) return { error: 'List the subnets you need' };

    const base = L.networkOf(4, c.address, c.prefix);
    const end = L.lastOf(4, base, c.prefix);
    const sized = needs.map((n, idx) => {
      let prefix;
      if (use31 && n.hosts <= 2) prefix = n.hosts === 1 ? 32 : 31;
      else {
        let size = 4; // smallest normal subnet: /30
        while (size - 2 < n.hosts) size *= 2;
        prefix = 32 - Math.log2(size);
      }
      return { ...n, idx, prefix };
    }).sort((a, b) => a.prefix - b.prefix || a.idx - b.idx);

    let cur = base;
    const rows = [];
    for (const s of sized) {
      const size = L.addressCount(4, s.prefix);
      const last = cur + size - 1n;
      if (s.prefix < c.prefix || last > end) {
        const need = sized.reduce((t, x) => t + L.addressCount(4, x.prefix), 0n);
        return { error: `Doesn't fit: "${s.name}" (${s.hosts} hosts, /${s.prefix}) runs past the end of ${fmt(4, base)}/${c.prefix}. ` +
          `The plan needs ${count(need)} addresses; the block has ${count(L.addressCount(4, c.prefix))}.` };
      }
      let range, bcast, usable;
      if (s.prefix === 32) { range = fmt(4, cur); bcast = '—'; usable = 1n; }
      else if (s.prefix === 31) { range = `${fmt(4, cur)} – ${fmt(4, last)}`; bcast = '—'; usable = 2n; }
      else { range = `${fmt(4, cur + 1n)} – ${fmt(4, last - 1n)}`; bcast = fmt(4, last); usable = size - 2n; }
      rows.push({
        name: s.name, hosts: s.hosts,
        cidr: `${fmt(4, cur)}/${s.prefix}`,
        mask: fmt(4, L.prefixToMask(s.prefix, 4)),
        range, bcast, size: `${count(usable)} usable`,
      });
      cur = last + 1n;
    }
    const used = cur - base;
    const totalSize = L.addressCount(4, c.prefix);
    const free = cur <= end ? L.rangeToCidrs(4, cur, end).map(L.cidrString) : [];
    return {
      rows,
      block: `${fmt(4, base)}/${c.prefix}`,
      used, total: totalSize,
      pct: Number((used * 1000n) / totalSize) / 10,
      free,
    };
  }

  const api = { details, splitOptions, split, parseList, summariseText, parseNeeds, vlsm };
  if (typeof module !== 'undefined' && module.exports) { module.exports = api; return; }

  // ---------- page ----------

  const T = window.Toolkit;
  const $ = (id) => document.getElementById(id);
  T.tabs();

  // Calculator
  const calcInput = $('calcInput');
  function renderBinary(b) {
    const box = $('calcBinary');
    box.textContent = '';
    const line = (label, value) => {
      const div = T.el('div', 'bin-line');
      div.appendChild(T.el('span', 'bin-label', label));
      const bits = value.toString(2).padStart(32, '0');
      const code = T.el('code');
      for (let i = 0; i < 32; i++) {
        if (i && i % 8 === 0) code.appendChild(document.createTextNode('.'));
        code.appendChild(T.el('span', i < b.prefix ? 'bit-net' : 'bit-host', bits[i]));
      }
      div.appendChild(code);
      box.appendChild(div);
    };
    line('Address', b.address);
    line('Netmask', b.mask);
    const legend = T.el('div', 'bin-legend');
    legend.appendChild(T.el('span', 'bit-net', `■ network (${b.prefix} bits)`));
    legend.appendChild(T.el('span', 'bit-host', `■ host (${32 - b.prefix} bits)`));
    box.appendChild(legend);
    box.classList.remove('hidden');
  }
  function runCalc() {
    const v = calcInput.value.trim();
    const res = v ? details(v) : null;
    T.showError($('calcError'), res && res.error);
    if (!res || res.error) { $('calcResult').classList.add('hidden'); return; }
    const body = $('calcBody');
    body.textContent = '';
    for (const [k, val, note] of res.rows) {
      const tr = T.el('tr');
      tr.appendChild(T.el('th', null, k));
      const td = T.el('td');
      td.appendChild(T.el('code', null, val));
      if (note) td.appendChild(T.el('span', 'kv-note', note));
      tr.appendChild(td);
      body.appendChild(tr);
    }
    if (res.binary) renderBinary(res.binary); else $('calcBinary').classList.add('hidden');
    $('calcResult').classList.remove('hidden');
  }
  calcInput.addEventListener('input', T.debounce(runCalc, 120));

  // Split
  const splitInput = $('splitInput'), splitPrefix = $('splitPrefix');
  let splitList = [];
  function fillSplitOptions() {
    const c = window.IPLib.parseCidr(splitInput.value);
    const prev = Number(splitPrefix.value);
    splitPrefix.textContent = '';
    if (c.error) return false;
    const opts = splitOptions(c.family, c.prefix);
    for (const o of opts) {
      const opt = T.el('option', null, o.label);
      opt.value = String(o.prefix);
      splitPrefix.appendChild(opt);
    }
    if (opts.some((o) => o.prefix === prev)) splitPrefix.value = String(prev);
    return opts.length > 0;
  }
  function runSplit() {
    const v = splitInput.value.trim();
    if (!v) { T.showError($('splitError'), ''); $('splitResult').classList.add('hidden'); return; }
    const c = window.IPLib.parseCidr(v);
    if (c.error) { T.showError($('splitError'), c.error); $('splitResult').classList.add('hidden'); return; }
    if (!splitPrefix.options.length) { T.showError($('splitError'), 'A single address cannot be split'); $('splitResult').classList.add('hidden'); return; }
    const res = split(v, Number(splitPrefix.value));
    T.showError($('splitError'), res.error);
    if (res.error) { $('splitResult').classList.add('hidden'); return; }
    splitList = res.rows.map((r) => r.cidr);
    const body = $('splitBody');
    body.textContent = '';
    res.rows.forEach((r, i) => body.appendChild(T.row([i + 1, r.cidr, r.range, r.bcast, r.hosts])));
    $('splitSummary').textContent = `${res.network} → ${count(res.total)} × /${splitPrefix.value}` +
      (res.truncated ? ` (showing the first ${res.rows.length})` : '');
    $('splitResult').classList.remove('hidden');
  }
  splitInput.addEventListener('input', T.debounce(() => { fillSplitOptions(); runSplit(); }, 150));
  splitPrefix.addEventListener('change', runSplit);
  $('splitCopy').addEventListener('click', (e) => T.copyText(e.currentTarget, splitList.join('\n')));

  // Summarise
  const sumInput = $('sumInput');
  let sumText = '';
  function runSum() {
    if (!sumInput.value.trim()) { T.showError($('sumError'), ''); $('sumResult').classList.add('hidden'); return; }
    const res = summariseText(sumInput.value);
    T.showError($('sumError'), res.errors.length ? 'Skipped: ' + res.errors.join(' · ') : '');
    if (!res.exact.length) { $('sumResult').classList.add('hidden'); return; }
    sumText = res.exact.join('\n');
    $('sumExact').textContent = sumText + `\n\n# ${res.inputs} input${res.inputs === 1 ? '' : 's'} → ${res.exact.length} prefix${res.exact.length === 1 ? '' : 'es'}`;
    $('sumSuper').textContent = res.supernets.join('\n');
    $('sumResult').classList.remove('hidden');
  }
  sumInput.addEventListener('input', T.debounce(runSum, 200));
  $('sumCopy').addEventListener('click', (e) => T.copyText(e.currentTarget, sumText));

  // VLSM
  const vlsmInput = $('vlsmInput'), vlsmNeeds = $('vlsmNeeds'), vlsm31 = $('vlsm31');
  let vlsmText = '';
  function runVlsm() {
    if (!vlsmInput.value.trim() || !vlsmNeeds.value.trim()) { T.showError($('vlsmError'), ''); $('vlsmResult').classList.add('hidden'); return; }
    const res = vlsm(vlsmInput.value, vlsmNeeds.value, vlsm31.checked);
    T.showError($('vlsmError'), res.error);
    if (res.error) { $('vlsmResult').classList.add('hidden'); return; }
    const body = $('vlsmBody');
    body.textContent = '';
    for (const r of res.rows) body.appendChild(T.row([r.name, r.hosts, r.cidr, r.mask, r.range, r.bcast, r.size]));
    $('vlsmSummary').textContent = `Used ${count(res.used)} of ${count(res.total)} addresses in ${res.block} (${res.pct}%)` +
      (res.free.length ? ` · Free: ${res.free.join(', ')}` : ' · Block fully used');
    vlsmText = res.rows.map((r) => `${r.name}\t${r.cidr}\t${r.mask}\t${r.range}`).join('\n') +
      (res.free.length ? `\nFree\t${res.free.join(', ')}` : '');
    $('vlsmResult').classList.remove('hidden');
  }
  [vlsmInput, vlsmNeeds].forEach((x) => x.addEventListener('input', T.debounce(runVlsm, 200)));
  vlsm31.addEventListener('change', runVlsm);
  $('vlsmCopy').addEventListener('click', (e) => T.copyText(e.currentTarget, vlsmText));
})();
