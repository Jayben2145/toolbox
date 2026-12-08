// Shared IPv4/IPv6 helpers for the network tools. Addresses are BigInt so
// both families use the same maths. Runs in the browser (window.IPLib) and
// in Node (module.exports) for tests.
(function (root) {
  'use strict';

  const BITS = { 4: 32n, 6: 128n };
  const ALL = { 4: (1n << 32n) - 1n, 6: (1n << 128n) - 1n };

  // ---------- parsing ----------

  function parseV4(s) {
    if (typeof s !== 'string') return null;
    const m = s.trim().match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!m) return null;
    let n = 0n;
    for (let i = 1; i <= 4; i++) {
      const o = Number(m[i]);
      if (o > 255) return null;
      n = (n << 8n) | BigInt(o);
    }
    return n;
  }

  function parseV6(s) {
    if (typeof s !== 'string') return null;
    s = s.trim().replace(/%.*$/, ''); // drop zone id (fe80::1%eth0)
    if (!/^[0-9a-fA-F:.]+$/.test(s) || !s.includes(':')) return null;

    // embedded IPv4 tail (::ffff:192.0.2.1)
    let tail = [];
    const lastColon = s.lastIndexOf(':');
    if (s.slice(lastColon + 1).includes('.')) {
      const v4 = parseV4(s.slice(lastColon + 1));
      if (v4 === null) return null;
      tail = [Number(v4 >> 16n), Number(v4 & 0xffffn)];
      s = s.slice(0, lastColon + 1) + '0'; // placeholder group, removed below
    }

    const halves = s.split('::');
    if (halves.length > 2) return null;
    const toGroups = (part) => (part === '' ? [] : part.split(':'));
    const head = toGroups(halves[0]);
    const rest = halves.length === 2 ? toGroups(halves[1]) : [];
    if (tail.length) {
      (halves.length === 2 ? rest : head).pop();
    }
    const groups = head.concat(rest);
    for (const g of groups) if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;

    const total = groups.length + tail.length;
    let words;
    if (halves.length === 2) {
      if (total > 7) return null;
      const zeros = new Array(8 - total).fill(0);
      words = head.map((g) => parseInt(g, 16)).concat(zeros, rest.map((g) => parseInt(g, 16)), tail);
    } else {
      if (total !== 8) return null;
      words = head.map((g) => parseInt(g, 16)).concat(tail);
    }
    let n = 0n;
    for (const w of words) n = (n << 16n) | BigInt(w);
    return n;
  }

  function parseIP(s) {
    const v4 = parseV4(s);
    if (v4 !== null) return { family: 4, value: v4 };
    const v6 = parseV6(s);
    if (v6 !== null) return { family: 6, value: v6 };
    return null;
  }

  // ---------- formatting ----------

  function formatV4(n) {
    return [24n, 16n, 8n, 0n].map((sh) => String((n >> sh) & 255n)).join('.');
  }

  function v6Words(n) {
    const w = [];
    for (let i = 7; i >= 0; i--) w.push(Number((n >> BigInt(i * 16)) & 0xffffn));
    return w;
  }

  // RFC 5952: lowercase, no leading zeros, longest run (>= 2) of zero groups as ::
  function formatV6(n) {
    const w = v6Words(n);
    let bestStart = -1, bestLen = 0;
    for (let i = 0; i < 8;) {
      if (w[i] !== 0) { i++; continue; }
      let j = i;
      while (j < 8 && w[j] === 0) j++;
      if (j - i > bestLen && j - i >= 2) { bestStart = i; bestLen = j - i; }
      i = j;
    }
    const hex = w.map((x) => x.toString(16));
    if (bestStart === -1) return hex.join(':');
    return hex.slice(0, bestStart).join(':') + '::' + hex.slice(bestStart + bestLen).join(':');
  }

  function expandV6(n) {
    return v6Words(n).map((x) => x.toString(16).padStart(4, '0')).join(':');
  }

  function formatIP(family, n) {
    return family === 4 ? formatV4(n) : formatV6(n);
  }

  // ---------- masks & prefixes ----------

  function prefixToMask(prefix, family) {
    const bits = BITS[family];
    const p = BigInt(prefix);
    return p === 0n ? 0n : (ALL[family] << (bits - p)) & ALL[family];
  }

  function hostMask(prefix, family) {
    return ALL[family] ^ prefixToMask(prefix, family);
  }

  // Returns prefix length for a contiguous netmask, else null
  function maskToPrefix(mask, family) {
    const bits = Number(BITS[family]);
    for (let p = 0; p <= bits; p++) if (prefixToMask(p, family) === mask) return p;
    return null;
  }

  // Wildcard (inverse) mask with contiguous host bits -> prefix, else null
  function wildcardToPrefix(wild, family) {
    return maskToPrefix(ALL[family] ^ wild, family);
  }

  // Parses "10.1.2.3/24", "10.1.2.3 255.255.255.0", "10.1.2.3 0.0.0.255",
  // "10.1.2.3/255.255.255.0", "2001:db8::1/64" or a bare address (host).
  // Returns { family, address, prefix } or { error }.
  function parseCidr(input) {
    const s = String(input || '').trim();
    if (!s) return { error: 'Enter an address' };
    let addrPart = s, maskPart = null;
    const slash = s.indexOf('/');
    if (slash !== -1) {
      addrPart = s.slice(0, slash).trim();
      maskPart = s.slice(slash + 1).trim();
    } else {
      const parts = s.split(/\s+/);
      if (parts.length === 2) { addrPart = parts[0]; maskPart = parts[1]; }
      else if (parts.length > 2) return { error: 'Use address/prefix or address mask' };
    }
    const ip = parseIP(addrPart);
    if (!ip) return { error: `"${addrPart}" is not a valid IPv4 or IPv6 address` };
    const bits = Number(BITS[ip.family]);
    let prefix = bits;
    if (maskPart !== null) {
      if (/^\d{1,3}$/.test(maskPart)) {
        prefix = Number(maskPart);
        if (prefix > bits) return { error: `Prefix must be 0–${bits} for IPv${ip.family}` };
      } else if (ip.family === 4 && parseV4(maskPart) !== null) {
        const m = parseV4(maskPart);
        let p = maskToPrefix(m, 4);
        if (p === null) p = wildcardToPrefix(m, 4);
        if (p === null) return { error: `${maskPart} is not a contiguous netmask or wildcard` };
        prefix = p;
      } else {
        return { error: `"${maskPart}" is not a valid prefix length or mask` };
      }
    }
    return { family: ip.family, address: ip.value, prefix };
  }

  function networkOf(family, address, prefix) {
    return address & prefixToMask(prefix, family);
  }

  function lastOf(family, network, prefix) {
    return network | hostMask(prefix, family);
  }

  // ---------- classification ----------

  const SPECIAL = {
    4: [
      ['0.0.0.0/8', '"This network" (RFC 791)'],
      ['10.0.0.0/8', 'Private (RFC 1918)'],
      ['100.64.0.0/10', 'Carrier-grade NAT (RFC 6598)'],
      ['127.0.0.0/8', 'Loopback'],
      ['169.254.0.0/16', 'Link-local / APIPA (RFC 3927)'],
      ['172.16.0.0/12', 'Private (RFC 1918)'],
      ['192.0.0.0/24', 'IETF protocol assignments (RFC 6890)'],
      ['192.0.2.0/24', 'Documentation TEST-NET-1 (RFC 5737)'],
      ['192.88.99.0/24', '6to4 relay anycast (deprecated)'],
      ['192.168.0.0/16', 'Private (RFC 1918)'],
      ['198.18.0.0/15', 'Benchmarking (RFC 2544)'],
      ['198.51.100.0/24', 'Documentation TEST-NET-2 (RFC 5737)'],
      ['203.0.113.0/24', 'Documentation TEST-NET-3 (RFC 5737)'],
      ['224.0.0.0/24', 'Multicast, local network control'],
      ['224.0.0.0/4', 'Multicast'],
      ['232.0.0.0/8', 'Source-specific multicast'],
      ['239.0.0.0/8', 'Multicast, administratively scoped'],
      ['240.0.0.0/4', 'Reserved (class E)'],
      ['255.255.255.255/32', 'Limited broadcast'],
    ],
    6: [
      ['::/128', 'Unspecified'],
      ['::1/128', 'Loopback'],
      ['::ffff:0:0/96', 'IPv4-mapped'],
      ['64:ff9b::/96', 'NAT64 well-known prefix (RFC 6052)'],
      ['64:ff9b:1::/48', 'NAT64 local-use (RFC 8215)'],
      ['100::/64', 'Discard-only (RFC 6666)'],
      ['2001::/32', 'Teredo'],
      ['2001:db8::/32', 'Documentation (RFC 3849)'],
      ['2002::/16', '6to4'],
      ['3fff::/20', 'Documentation (RFC 9637)'],
      ['fc00::/7', 'Unique local (ULA, RFC 4193)'],
      ['fe80::/10', 'Link-local'],
      ['ff00::/8', 'Multicast'],
      ['2000::/3', 'Global unicast'],
    ],
  };
  const SPECIAL_PARSED = {};
  for (const fam of [4, 6]) {
    SPECIAL_PARSED[fam] = SPECIAL[fam]
      .map(([c, label]) => ({ ...parseCidr(c), label }))
      .sort((a, b) => b.prefix - a.prefix); // most specific first
  }

  function classify(family, address) {
    for (const r of SPECIAL_PARSED[family]) {
      if (networkOf(family, address, r.prefix) === r.address) return r.label;
    }
    return family === 4 ? 'Public' : 'Reserved / unassigned';
  }

  function v4Class(address) {
    const o = Number(address >> 24n);
    if (o < 128) return 'A';
    if (o < 192) return 'B';
    if (o < 224) return 'C';
    if (o < 240) return 'D (multicast)';
    return 'E (reserved)';
  }

  // ---------- reverse DNS ----------

  function ptrName(family, address) {
    if (family === 4) {
      return formatV4(address).split('.').reverse().join('.') + '.in-addr.arpa';
    }
    return expandV6(address).replace(/:/g, '').split('').reverse().join('.') + '.ip6.arpa';
  }

  // Zone the network delegates under, rounded down to an octet/nibble boundary.
  function reverseZone(family, network, prefix) {
    if (family === 4) {
      const octets = Math.floor(prefix / 8);
      const parts = formatV4(network).split('.').slice(0, octets).reverse();
      return { zone: (parts.length ? parts.join('.') + '.' : '') + 'in-addr.arpa', exact: prefix % 8 === 0 };
    }
    const nibbles = Math.floor(prefix / 4);
    const hex = expandV6(network).replace(/:/g, '').slice(0, nibbles).split('').reverse();
    return { zone: (hex.length ? hex.join('.') + '.' : '') + 'ip6.arpa', exact: prefix % 4 === 0 };
  }

  // ---------- ranges, summaries, splitting ----------

  // Smallest set of CIDRs that exactly covers [start, end]
  function rangeToCidrs(family, start, end) {
    const bits = BITS[family];
    const out = [];
    let cur = start;
    while (cur <= end) {
      let size = 0n; // host bits of the block
      while (size < bits) {
        const next = size + 1n;
        const blockMask = (1n << next) - 1n;
        if ((cur & blockMask) !== 0n) break;            // not aligned for a bigger block
        if (cur + blockMask > end) break;                // would overshoot the range
        size = next;
      }
      out.push({ family, address: cur, prefix: Number(bits - size) });
      cur += 1n << size;
      if (cur > ALL[family]) break;
    }
    return out;
  }

  // Merges a list of { family, address, prefix } (or ranges with start/end)
  // into the minimal exact CIDR list per family.
  function summarize(items) {
    const byFam = { 4: [], 6: [] };
    for (const it of items) {
      if (it.start !== undefined) byFam[it.family].push([it.start, it.end]);
      else {
        const net = networkOf(it.family, it.address, it.prefix);
        byFam[it.family].push([net, lastOf(it.family, net, it.prefix)]);
      }
    }
    const result = { 4: [], 6: [] };
    for (const fam of [4, 6]) {
      const ranges = byFam[fam].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
      const merged = [];
      for (const r of ranges) {
        const last = merged[merged.length - 1];
        if (last && r[0] <= last[1] + 1n) { if (r[1] > last[1]) last[1] = r[1]; }
        else merged.push([r[0], r[1]]);
      }
      for (const [s, e] of merged) result[fam].push(...rangeToCidrs(fam, s, e));
    }
    return result;
  }

  // Smallest single prefix covering every item of one family
  function supernet(family, items) {
    if (!items.length) return null;
    let lo = null, hi = null;
    for (const it of items) {
      const net = networkOf(family, it.address, it.prefix);
      const last = lastOf(family, net, it.prefix);
      if (lo === null || net < lo) lo = net;
      if (hi === null || last > hi) hi = last;
    }
    const bits = Number(BITS[family]);
    let prefix = bits;
    while (prefix > 0 && networkOf(family, hi, prefix) !== networkOf(family, lo, prefix)) prefix--;
    const address = networkOf(family, lo, prefix);
    return { family, address, prefix };
  }

  // ---------- misc ----------

  function addressCount(family, prefix) {
    return 1n << (BITS[family] - BigInt(prefix));
  }

  // Formats a BigInt with thousands separators; huge numbers also as 2^n
  function formatCount(n) {
    const s = n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return s;
  }

  function cidrString(c) {
    return formatIP(c.family, c.address) + '/' + c.prefix;
  }

  const api = {
    BITS, ALL,
    parseV4, parseV6, parseIP, parseCidr,
    formatV4, formatV6, expandV6, formatIP, cidrString,
    prefixToMask, hostMask, maskToPrefix, wildcardToPrefix,
    networkOf, lastOf, classify, v4Class,
    ptrName, reverseZone,
    rangeToCidrs, summarize, supernet,
    addressCount, formatCount,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.IPLib = api;
})(typeof window !== 'undefined' ? window : globalThis);
