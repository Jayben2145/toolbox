// ACL Checker: parses Cisco IOS / IOS-XE / NX-OS / ASA access lists (config or
// "show access-lists" output), finds the first entry a test packet matches,
// and flags entries that can never match because an earlier entry covers them.
// Logic first (testable in Node), then the page.
(function () {
  'use strict';

  const isNode = typeof module !== 'undefined' && module.exports;
  const L = isNode ? require('./iplib.js') : window.IPLib;

  // ---------- reference data ----------

  const PROTOCOLS = {
    ip: 'any', ipv6: 'any', tcp: 6, udp: 17, icmp: 1, icmp6: 58, 'ipv6-icmp': 58, igmp: 2,
    ipinip: 4, gre: 47, esp: 50, ahp: 51, ah: 51, eigrp: 88, ospf: 89, nos: 94, pim: 103,
    pcp: 108, vrrp: 112, sctp: 132,
  };
  const PROTO_NAMES = { 1: 'icmp', 2: 'igmp', 4: 'ipinip', 6: 'tcp', 17: 'udp', 47: 'gre', 50: 'esp', 51: 'ah', 58: 'icmpv6', 88: 'eigrp', 89: 'ospf', 103: 'pim', 112: 'vrrp', 132: 'sctp' };

  // Cisco port keywords
  const PORTS = {
    echo: 7, discard: 9, daytime: 13, chargen: 19, 'ftp-data': 20, ftp: 21, ssh: 22, telnet: 23,
    smtp: 25, time: 37, nameserver: 42, whois: 43, tacacs: 49, 'tacacs-ds': 65, domain: 53, dnsix: 195,
    bootps: 67, bootpc: 68, tftp: 69, gopher: 70, finger: 79, www: 80, http: 80, hostname: 101,
    pop2: 109, pop3: 110, sunrpc: 111, ident: 113, nntp: 119, ntp: 123, 'netbios-ns': 137,
    'netbios-dgm': 138, 'netbios-ss': 139, imap4: 143, imap: 143, snmp: 161, snmptrap: 162, xdmcp: 177,
    bgp: 179, irc: 194, ldap: 389, https: 443, isakmp: 500, biff: 512, exec: 512, login: 513, who: 513,
    cmd: 514, rsh: 514, syslog: 514, lpd: 515, talk: 517, rip: 520, uucp: 540, klogin: 543, kshell: 544,
    rtsp: 554, ldaps: 636, kerberos: 750, 'mobile-ip': 434, 'pim-auto-rp': 496, 'non500-isakmp': 4500,
    radius: 1645, 'radius-acct': 1646, lotusnotes: 1352, 'citrix-ica': 1494, sqlnet: 1521, pptp: 1723,
    h323: 1720, nfs: 2049, ctiqbe: 2748, cifs: 3020, rdp: 3389, sip: 5060, aol: 5190, 'pcanywhere-data': 5631,
    'pcanywhere-status': 5632, 'secureid-udp': 5510, 'onep-plain': 15001, 'onep-tls': 15002,
  };

  // ICMP keywords -> [type, code?]
  const ICMP4 = {
    'echo-reply': [0], unreachable: [3], 'net-unreachable': [3, 0], 'host-unreachable': [3, 1],
    'protocol-unreachable': [3, 2], 'port-unreachable': [3, 3], 'packet-too-big': [3, 4],
    'source-route-failed': [3, 5], 'administratively-prohibited': [3, 13], 'source-quench': [4],
    redirect: [5], 'alternate-address': [6], echo: [8], 'router-advertisement': [9],
    'router-solicitation': [10], 'time-exceeded': [11], 'ttl-exceeded': [11, 0],
    'reassembly-timeout': [11, 1], 'parameter-problem': [12], 'timestamp-request': [13],
    'timestamp-reply': [14], 'information-request': [15], 'information-reply': [16],
    'mask-request': [17], 'mask-reply': [18], traceroute: [30],
  };
  const ICMP6 = {
    unreachable: [1], 'destination-unreachable': [1], 'packet-too-big': [2], 'time-exceeded': [3],
    'parameter-problem': [4], 'echo-request': [128], echo: [128], 'echo-reply': [129],
    'mld-query': [130], 'mld-report': [131], 'mld-reduction': [132], 'router-solicitation': [133],
    'router-advertisement': [134], 'nd-ns': [135], 'nd-na': [136], redirect: [137],
  };

  const PORT_OPS = new Set(['eq', 'neq', 'lt', 'gt', 'range']);
  const LOG_WORDS = new Set(['log', 'log-input', 'log-update', 'interval', 'disable', 'default', 'emergencies', 'alerts',
    'critical', 'errors', 'warnings', 'notifications', 'informational', 'debugging']);
  const COND_WITH_ARG = new Set(['dscp', 'precedence', 'tos', 'option', 'flow-label', 'routing-type', 'packet-length', 'ttl']);
  const TCP_FLAGS = /^[+-]?(syn|ack|fin|psh|rst|urg)$|^match-(any|all)$/;

  // ---------- parsing ----------

  function parsePortValue(tok) {
    if (tok == null) return null;
    if (/^\d+$/.test(tok)) { const n = Number(tok); return n <= 65535 ? n : null; }
    const v = PORTS[tok.toLowerCase()];
    return v === undefined ? null : v;
  }

  function mergeRanges(ranges) {
    const s = ranges.slice().sort((a, b) => a[0] - b[0]);
    const out = [];
    for (const r of s) {
      const last = out[out.length - 1];
      if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
      else out.push([r[0], r[1]]);
    }
    return out;
  }

  function complement(ranges) {
    const out = [];
    let cur = 0;
    for (const [s, e] of mergeRanges(ranges)) {
      if (s > cur) out.push([cur, s - 1]);
      cur = e + 1;
    }
    if (cur <= 65535) out.push([cur, 65535]);
    return out;
  }

  // Parses "eq 80 443", "range 1000 2000", ... at tokens[i]; returns { spec, next } or null if no operator.
  function parsePorts(tokens, i) {
    const op = (tokens[i] || '').toLowerCase();
    if (!PORT_OPS.has(op)) return null;
    const vals = [];
    let j = i + 1;
    if (op === 'range') {
      const a = parsePortValue(tokens[j]), b = parsePortValue(tokens[j + 1]);
      if (a === null || b === null) return { error: `bad port range "${tokens.slice(i, i + 3).join(' ')}"`, next: j + 2 };
      return { spec: { text: `range ${tokens[j]} ${tokens[j + 1]}`, ranges: [[Math.min(a, b), Math.max(a, b)]] }, next: j + 2 };
    }
    while (j < tokens.length) {
      const v = parsePortValue(tokens[j]);
      if (v === null) break;
      vals.push(v);
      j++;
      if (op !== 'eq' && op !== 'neq') break;
    }
    if (!vals.length) return { error: `"${op}" needs a port (unknown port name "${tokens[i + 1] || ''}")`, next: i + 2 };
    let ranges;
    if (op === 'eq') ranges = vals.map((v) => [v, v]);
    else if (op === 'neq') ranges = complement(vals.map((v) => [v, v]));
    else if (op === 'lt') ranges = vals[0] > 0 ? [[0, vals[0] - 1]] : [];
    else ranges = vals[0] < 65535 ? [[vals[0] + 1, 65535]] : [];
    return { spec: { text: `${op} ${tokens.slice(i + 1, j).join(' ')}`, ranges: mergeRanges(ranges) }, next: j };
  }

  function netAddr(family, value, wild, text) {
    return { kind: 'net', family, value, wild, text };
  }

  // Parses an address spec at tokens[i]. ASA uses netmasks where IOS uses wildcards.
  function parseAddress(tokens, i, acl) {
    const tok = tokens[i];
    if (tok == null) return { error: 'missing address', next: i };
    const low = tok.toLowerCase();
    const anyOf = (fam) => netAddr(fam, 0n, L.ALL[fam], fam === 4 ? 'any4' : 'any6');
    if (low === 'any') {
      if (acl.family) return { addr: { ...anyOf(acl.family), text: 'any' }, next: i + 1 };
      return { addr: { kind: 'any', text: 'any' }, next: i + 1 };
    }
    if (low === 'any4') return { addr: anyOf(4), next: i + 1 };
    if (low === 'any6') return { addr: anyOf(6), next: i + 1 };
    if (low === 'host') {
      const ip = L.parseIP(tokens[i + 1] || '');
      if (!ip) return { error: `"host" needs an address, got "${tokens[i + 1] || ''}"`, next: i + 2 };
      return { addr: netAddr(ip.family, ip.value, 0n, `host ${tokens[i + 1]}`), next: i + 2 };
    }
    if (['object', 'object-group', 'addrgroup', 'interface'].includes(low)) {
      return { addr: { kind: 'unresolved', text: `${tok} ${tokens[i + 1] || ''}`.trim() }, next: i + 2 };
    }
    if (tok.includes('/')) {
      const c = L.parseCidr(tok);
      if (c.error) return { error: `bad prefix "${tok}"`, next: i + 1 };
      return { addr: netAddr(c.family, c.address, L.hostMask(c.prefix, c.family), tok), next: i + 1 };
    }
    const ip = L.parseIP(tok);
    if (!ip) return { error: `unrecognised address "${tok}"`, next: i + 1 };
    const maskTok = tokens[i + 1];
    const maskVal = ip.family === 4 && maskTok ? L.parseV4(maskTok) : null;
    if (maskVal !== null) {
      const wild = acl.dialect === 'asa' ? (L.ALL[4] ^ maskVal) : maskVal;
      return { addr: netAddr(4, ip.value, wild, `${tok} ${maskTok}`), next: i + 2 };
    }
    // a lone address: standard ACLs and ASA hosts
    return { addr: netAddr(ip.family, ip.value, 0n, tok), next: i + 1 };
  }

  function stripCounters(t) {
    return t
      .replace(/\s*\((\d+ matches?|hitcnt=\d+)[^)]*\)/gi, '')
      .replace(/\s*\[match=\d+\]/gi, '')
      .replace(/\s+0x[0-9a-f]{6,}\s*$/i, '')
      .trim();
  }

  // Parses one entry's tokens (starting at the optional sequence number).
  function parseEntry(text, acl, lineNo) {
    const entry = { line: lineNo, text, conds: [], notes: [], unresolved: [] };
    const tokens = stripCounters(text).split(/\s+/);
    let i = 0;
    if (/^\d+$/.test(tokens[0])) entry.seq = Number(tokens[i++]);
    const action = (tokens[i++] || '').toLowerCase();
    if (action === 'remark' || action === 'description') { entry.remark = tokens.slice(i).join(' '); return entry; }
    if (action !== 'permit' && action !== 'deny') { entry.error = `expected permit or deny, got "${action}"`; return entry; }
    entry.action = action;

    let standard = acl.kind === 'standard';
    if (acl.kind === 'auto') {
      const t = (tokens[i] || '').toLowerCase();
      standard = !(t in PROTOCOLS || /^\d{1,3}$/.test(t) || t === 'object-group' || t === 'object');
    }
    entry.standard = standard;

    const fail = (msg) => { entry.error = msg; return entry; };

    if (standard) {
      entry.proto = 'any';
      const a = parseAddress(tokens, i, acl);
      if (a.error) return fail(a.error);
      entry.src = a.addr; i = a.next;
      entry.dst = { kind: 'any', text: 'any' };
    } else {
      const p = (tokens[i++] || '').toLowerCase();
      if (p === 'object-group' || p === 'object') {
        entry.proto = 'unresolved'; entry.unresolved.push(`${p} ${tokens[i]}`); i++;
      } else if (p in PROTOCOLS) {
        entry.proto = PROTOCOLS[p];
        if (p === 'icmp' && acl.family === 6) entry.proto = 58;
      } else if (/^\d{1,3}$/.test(p) && Number(p) <= 255) {
        entry.proto = Number(p) === 0 ? 'any' : Number(p);
      } else return fail(`unknown protocol "${p}"`);
      entry.protoText = p;

      const s = parseAddress(tokens, i, acl);
      if (s.error) return fail(s.error);
      entry.src = s.addr; i = s.next;
      const sp = parsePorts(tokens, i);
      if (sp) { if (sp.error) return fail(sp.error); entry.sport = sp.spec; i = sp.next; }

      const d = parseAddress(tokens, i, acl);
      if (d.error) return fail(d.error);
      entry.dst = d.addr; i = d.next;
      const dp = parsePorts(tokens, i);
      if (dp) { if (dp.error) return fail(dp.error); entry.dport = dp.spec; i = dp.next; }
      if ((entry.sport || entry.dport) && entry.proto !== 6 && entry.proto !== 17 && entry.proto !== 132) {
        return fail('ports are only valid with tcp, udp or sctp');
      }
    }
    for (const a of [entry.src, entry.dst]) if (a && a.kind === 'unresolved') entry.unresolved.push(a.text);

    // trailing options
    while (i < tokens.length) {
      const tok = tokens[i], low = tok.toLowerCase();
      if (LOG_WORDS.has(low) || (/^\d+$/.test(tok) && /^(log|interval)/i.test(tokens[i - 1] || ''))) { i++; continue; }
      if (low === 'established') { entry.conds.push('established'); i++; continue; }
      if (low === 'fragments') { entry.conds.push('fragments'); i++; continue; }
      if (low === 'inactive') { entry.inactive = true; i++; continue; }
      if (low === 'sequence' && /^\d+$/.test(tokens[i + 1] || '')) { entry.seq = Number(tokens[i + 1]); i += 2; continue; }
      if (low === 'time-range') { entry.notes.push(`assumes time-range ${tokens[i + 1]} is active`); i += 2; continue; }
      if (low === 'reflect' || low === 'timeout') { i += 2; continue; }
      if (low === 'object-group' && !entry.dport) { entry.unresolved.push(`service ${tokens[i + 1]}`); i += 2; continue; }
      if ((entry.proto === 1 || entry.proto === 58) && !entry.conds.some((c) => c.startsWith('icmp:'))) {
        const table = entry.proto === 58 ? ICMP6 : ICMP4;
        if (table[low]) { entry.conds.push(`icmp:${table[low].join('/')}`); entry.icmpText = low; i++; continue; }
        if (/^\d+$/.test(tok)) {
          let c = `icmp:${tok}`, used = 1;
          if (/^\d+$/.test(tokens[i + 1] || '')) { c += `/${tokens[i + 1]}`; used = 2; }
          entry.conds.push(c); entry.icmpText = tokens.slice(i, i + used).join(' '); i += used; continue;
        }
      }
      if (COND_WITH_ARG.has(low)) {
        let used = 2;
        if (low === 'ttl' && PORT_OPS.has((tokens[i + 1] || '').toLowerCase())) used = tokens[i + 1].toLowerCase() === 'range' ? 4 : 3;
        entry.conds.push(tokens.slice(i, i + used).join(' ').toLowerCase()); i += used; continue;
      }
      if (TCP_FLAGS.test(low)) { entry.conds.push(`tcp-flag ${low}`); i++; continue; }
      entry.conds.push(`option ${low}`);
      i++;
    }
    return entry;
  }

  // Parses pasted text into ACLs: [{ name, kind, family, dialect, entries }]
  function parseAcls(text) {
    const acls = [], byKey = new Map();
    let current = null, skipped = 0;
    const getAcl = (name, props) => {
      const key = `${props.dialect}|${props.family || 'any'}|${name}`;
      if (byKey.has(key)) return byKey.get(key);
      const acl = { name, entries: [], ...props };
      byKey.set(key, acl);
      acls.push(acl);
      return acl;
    };

    String(text).split(/\r\n|\r|\n/).forEach((raw, idx) => {
      const no = idx + 1;
      const t = raw.trim();
      if (!t) return;
      const indented = /^\s/.test(raw);
      let m;

      // config headers: ip access-list [standard|extended] NAME / ipv6 access-list NAME
      m = t.match(/^(ip|ipv6)\s+access-list\s+(?:(standard|extended)\s+)?(\S+)\s*$/i);
      if (m && !/^(resequence|logging|log-update|role-based|match-local-traffic|persistent)$/i.test(m[3])) {
        const v6 = m[1].toLowerCase() === 'ipv6';
        current = getAcl(m[3], { kind: (m[2] || '').toLowerCase() === 'standard' ? 'standard' : 'extended', family: v6 ? 6 : 4, dialect: 'ios' });
        return;
      }
      // show output headers
      m = t.match(/^(Standard|Extended|Reflexive)\s+IP\s+access\s+list\s+(\S+)/i);
      if (m) { current = getAcl(m[2], { kind: m[1].toLowerCase() === 'standard' ? 'standard' : 'extended', family: 4, dialect: 'ios' }); return; }
      m = t.match(/^IPv6\s+access\s+list\s+(\S+)/i);
      if (m) { current = getAcl(m[1], { kind: 'extended', family: 6, dialect: 'ios' }); return; }
      m = t.match(/^IP\s+access\s+list\s+(\S+)/i);
      if (m) { current = getAcl(m[1], { kind: 'extended', family: 4, dialect: 'ios' }); return; }

      // single-line forms: access-list 101 permit ... / ASA access-list NAME [line N] extended ...
      m = t.match(/^access-list\s+(\S+)\s+(.*)$/i);
      if (m) {
        let name = m[1], rest = m[2].replace(/^line\s+\d+\s+/i, '');
        if (name.endsWith(';') || /^(cached|alert-interval|deny-flow-max)$/i.test(name)) { skipped++; return; }
        let props;
        if (/^\d+$/.test(name)) {
          const n = Number(name);
          if ((n >= 1 && n <= 99) || (n >= 1300 && n <= 1999)) props = { kind: 'standard', family: 4, dialect: 'ios' };
          else if ((n >= 100 && n <= 199) || (n >= 2000 && n <= 2699)) props = { kind: 'extended', family: 4, dialect: 'ios' };
          else { skipped++; return; } // MAC / protocol-type lists
          if (/^dynamic\s/i.test(rest)) { skipped++; return; }
        } else {
          const kw = (rest.split(/\s+/)[0] || '').toLowerCase();
          if (kw === 'webtype' || kw === 'ethertype') { skipped++; return; }
          props = { kind: kw === 'standard' ? 'standard' : 'extended', family: null, dialect: 'asa' };
          if (kw === 'extended' || kw === 'standard') rest = rest.replace(/^\S+\s+/, '');
        }
        const acl = getAcl(name, props);
        const entry = parseEntry(rest, acl, no);
        entry.text = t;
        if (indented && acl.entries.length) {
          // ASA show output expands object-groups into indented lines below the original
          const parent = [...acl.entries].reverse().find((e) => !e.expanded);
          if (parent && parent.unresolved.length) parent.expandedBelow = true;
          entry.expanded = true;
        }
        acl.entries.push(entry);
        current = null;
        return;
      }

      // entries inside a named ACL (or bare entries with no header)
      if (/^(\d+\s+)?(permit|deny|remark)\b/i.test(t)) {
        if (!current) current = getAcl('(unnamed)', { kind: 'auto', family: null, dialect: 'ios' });
        current.entries.push(parseEntry(t, current, no));
        return;
      }
      if (!indented) current = null;
      skipped++;
    });

    for (const acl of acls) lint(acl);
    return { acls, skipped };
  }

  // ---------- matching ----------

  function addrMatch(a, family, ip) {
    if (a.kind === 'any') return { r: 'match' };
    if (a.kind === 'unresolved') return { r: 'unknown', why: `depends on ${a.text} (not resolved)` };
    if (a.family !== family) return { r: 'nomatch', why: `rule is IPv${a.family}` };
    const care = L.ALL[family] ^ a.wild;
    return ((ip ^ a.value) & care) === 0n ? { r: 'match' } : { r: 'nomatch', why: `not in ${a.text}` };
  }

  function portIn(ranges, p) {
    return ranges.some(([s, e]) => p >= s && p <= e);
  }

  // pkt: { family, proto, src, dst, sport, dport, icmpType, icmpCode, established }
  function matchEntry(e, pkt) {
    if (e.inactive) return { r: 'nomatch', why: 'entry is inactive' };
    if (e.error) return { r: 'unknown', why: `could not parse: ${e.error}` };
    const fails = [], unknowns = [];
    const check = (res, label) => {
      if (res.r === 'nomatch') fails.push(`${label} ${res.why}`.trim());
      else if (res.r === 'unknown') unknowns.push(res.why);
    };

    if (e.proto === 'unresolved') unknowns.push(`protocol depends on ${e.unresolved[0]}`);
    else if (e.proto !== 'any' && e.proto !== pkt.proto) {
      fails.push(`protocol is ${PROTO_NAMES[pkt.proto] || pkt.proto}, rule needs ${e.protoText}`);
    }
    check(addrMatch(e.src, pkt.family, pkt.src), 'source');
    if (e.dst) check(addrMatch(e.dst, pkt.family, pkt.dst), 'destination');
    const portCheck = (spec, val, label) => {
      if (!spec) return;
      if (val == null) unknowns.push(`depends on ${label} port (${spec.text})`);
      else if (!portIn(spec.ranges, val)) fails.push(`${label} port ${val} not ${spec.text}`);
    };
    if (e.proto === pkt.proto) {
      portCheck(e.sport, pkt.sport, 'source');
      portCheck(e.dport, pkt.dport, 'destination');
    }
    for (const c of e.conds) {
      if (c === 'established') {
        if (!pkt.established) fails.push('only matches established TCP (ACK or RST set)');
      } else if (c === 'fragments') {
        fails.push('only matches non-initial fragments');
      } else if (c.startsWith('icmp:')) {
        const [type, code] = c.slice(5).split('/').map(Number);
        if (pkt.icmpType == null) unknowns.push(`depends on ICMP type (${e.icmpText})`);
        else if (pkt.icmpType !== type) fails.push(`ICMP type ${pkt.icmpType} is not ${e.icmpText} (${type})`);
        else if (code !== undefined) {
          if (pkt.icmpCode == null) unknowns.push(`depends on ICMP code (${e.icmpText})`);
          else if (pkt.icmpCode !== code) fails.push(`ICMP code ${pkt.icmpCode} is not ${code}`);
        }
      } else {
        unknowns.push(`depends on ${c}`);
      }
    }
    for (const u of e.unresolved) if (u.startsWith('service ')) unknowns.push(`depends on ${u} (not resolved)`);
    if (fails.length) return { r: 'nomatch', why: fails.join('; ') };
    if (unknowns.length) return { r: 'unknown', why: [...new Set(unknowns)].join('; ') };
    return { r: 'match' };
  }

  function evaluateAcl(acl, pkt) {
    if (acl.family && acl.family !== pkt.family) {
      return { applicable: false, why: `IPv${acl.family} access list; the test packet is IPv${pkt.family}` };
    }
    const results = [];
    let decided = null;
    const unknownBefore = [];
    acl.entries.forEach((e, idx) => {
      if (e.remark !== undefined) { results.push({ r: 'remark' }); return; }
      if (e.expandedBelow) { results.push({ r: 'group', why: 'object-group expanded on the lines below' }); return; }
      const res = matchEntry(e, pkt);
      if (decided === null) {
        if (res.r === 'match') { decided = idx; res.decides = true; }
        else if (res.r === 'unknown') unknownBefore.push(idx);
      } else if (res.r === 'match') {
        res.r = 'later';
      }
      results.push(res);
    });
    let verdict, detail;
    if (decided !== null) {
      verdict = unknownBefore.length ? 'uncertain' : acl.entries[decided].action;
      detail = { action: acl.entries[decided].action, entry: acl.entries[decided] };
    } else {
      verdict = unknownBefore.length ? 'uncertain' : 'deny';
      detail = { action: 'deny', implicit: true };
    }
    return { applicable: true, verdict, detail, results, unknownBefore: unknownBefore.map((i) => acl.entries[i]) };
  }

  // ---------- shadowing ----------

  function addrCovers(a, b) {
    if (a.kind === 'any') return true;
    if (b.kind === 'any' || a.kind !== 'net' || b.kind !== 'net') return false;
    if (a.family !== b.family) return false;
    const care = L.ALL[a.family] ^ a.wild;
    return (a.wild & b.wild) === b.wild && ((a.value ^ b.value) & care) === 0n;
  }

  function portsCover(a, b) {
    if (!a) return true;
    if (!b) return false;
    const A = mergeRanges(a.ranges);
    return b.ranges.every(([s, e]) => A.some(([as, ae]) => s >= as && e <= ae));
  }

  function covers(a, b) {
    if (a.proto !== 'any' && a.proto !== b.proto) return false;
    if (!addrCovers(a.src, b.src) || !addrCovers(a.dst, b.dst)) return false;
    if (!portsCover(a.sport, b.sport) || !portsCover(a.dport, b.dport)) return false;
    return a.conds.every((c) => b.conds.includes(c));
  }

  function lint(acl) {
    const usable = (e) => e.remark === undefined && !e.error && !e.inactive && !e.unresolved.length && !e.expandedBelow;
    acl.entries.forEach((b, j) => {
      if (!usable(b)) return;
      for (let i = 0; i < j; i++) {
        const a = acl.entries[i];
        if (!usable(a)) continue;
        if (covers(a, b)) {
          b.lint = { type: a.action === b.action ? 'redundant' : 'shadowed', by: a };
          break;
        }
      }
    });
  }

  // ---------- test packet ----------

  function parsePacket(f) {
    const errors = [];
    const src = L.parseIP(f.src || ''), dst = L.parseIP(f.dst || '');
    if (!f.src) errors.push('source address is empty');
    else if (!src) errors.push(`"${f.src}" is not a valid address`);
    if (!f.dst) errors.push('destination address is empty');
    else if (!dst) errors.push(`"${f.dst}" is not a valid address`);
    if (src && dst && src.family !== dst.family) errors.push('source and destination must both be IPv4 or both IPv6');
    const family = src ? src.family : dst ? dst.family : 4;
    let proto;
    if (f.proto === 'tcp') proto = 6;
    else if (f.proto === 'udp') proto = 17;
    else if (f.proto === 'icmp') proto = family === 6 ? 58 : 1;
    else {
      proto = Number(f.protoNum);
      if (!/^\d+$/.test(String(f.protoNum || '')) || proto > 255) errors.push('enter an IP protocol number (0–255)');
    }
    const port = (v, label) => {
      if (v == null || String(v).trim() === '') return null;
      const p = parsePortValue(String(v).trim());
      if (p === null) errors.push(`${label} port "${v}" is not a number or known name`);
      return p;
    };
    const tcpUdp = proto === 6 || proto === 17;
    const sport = tcpUdp ? port(f.sport, 'source') : null;
    const dport = tcpUdp ? port(f.dport, 'destination') : null;
    let icmpType = null, icmpCode = null;
    if (f.proto === 'icmp' && String(f.icmpType || '').trim()) {
      const v = String(f.icmpType).trim().toLowerCase();
      const table = family === 6 ? ICMP6 : ICMP4;
      if (/^\d+$/.test(v)) icmpType = Number(v);
      else if (table[v]) { icmpType = table[v][0]; if (table[v][1] !== undefined) icmpCode = table[v][1]; }
      else errors.push(`unknown ICMP type "${f.icmpType}"`);
    }
    if (f.proto === 'icmp' && String(f.icmpCode || '').trim() !== '') icmpCode = Number(f.icmpCode);
    const established = proto === 6 && !!f.established;
    if (errors.length) return { errors };
    return { pkt: { family, proto, src: src.value, dst: dst.value, sport, dport, icmpType, icmpCode, established } };
  }

  const api = { parseAcls, parseEntry, evaluateAcl, matchEntry, parsePacket, covers, PORTS, ICMP4, ICMP6 };
  if (isNode) { module.exports = api; return; }

  // ---------- page ----------

  const T = window.Toolkit;
  const $ = (id) => document.getElementById(id);
  const aclText = $('aclText');
  const fields = {
    proto: $('pktProto'), protoNum: $('pktProtoNum'), src: $('pktSrc'), sport: $('pktSport'),
    dst: $('pktDst'), dport: $('pktDport'), icmpType: $('pktIcmpType'), icmpCode: $('pktIcmpCode'),
    established: $('pktEstablished'),
  };

  // datalist of ICMP names for the type box
  const icmpList = $('icmpNames');
  for (const n of new Set([...Object.keys(ICMP4), ...Object.keys(ICMP6)])) {
    const o = document.createElement('option');
    o.value = n;
    icmpList.appendChild(o);
  }

  function syncProtoFields() {
    const p = fields.proto.value;
    document.querySelectorAll('[data-for]').forEach((n) => {
      n.hidden = !n.dataset.for.split(' ').includes(p);
    });
  }

  const verdictText = { permit: 'PERMIT', deny: 'DENY', uncertain: 'UNCERTAIN' };

  function renderAcl(acl, ev) {
    const card = T.el('section', 'acl-card');
    const head = T.el('div', 'acl-head');
    const title = T.el('h3', null, acl.name);
    head.appendChild(title);
    const fam = acl.family ? `IPv${acl.family}` : 'IPv4/IPv6';
    const kind = acl.kind === 'auto' ? '' : `${acl.kind} · `;
    const dialect = acl.dialect === 'asa' ? 'ASA (netmasks)' : 'IOS (wildcards)';
    head.appendChild(T.el('span', 'text-muted', `${kind}${fam} · ${dialect} · ${acl.entries.filter((e) => e.remark === undefined).length} entries`));

    const msg = T.el('p', 'acl-verdict-text');
    if (ev && ev.applicable) {
      head.appendChild(T.el('span', `verdict verdict-${ev.verdict}`, verdictText[ev.verdict]));
      const d = ev.detail;
      const where = (e) => `line ${e.line}${e.seq != null ? ` (seq ${e.seq})` : ''}`;
      if (ev.verdict === 'uncertain') {
        const base = d.implicit ? 'Implicit deny' : `${d.action.toUpperCase()} by ${where(d.entry)}`;
        msg.textContent = `${base} — unless ${ev.unknownBefore.map(where).join(', ')} match${ev.unknownBefore.length === 1 ? 'es' : ''} first (see the amber rows).`;
      } else if (d.implicit) {
        msg.textContent = 'No entry matches, so the implicit "deny any" at the end of every ACL drops it.' +
          (acl.family === 6 ? ' (IOS IPv6 ACLs implicitly permit neighbour discovery before that deny.)' : '');
      } else {
        msg.textContent = `First match is ${where(d.entry)}.` + (d.entry.notes.length ? ` Note: ${d.entry.notes.join('; ')}.` : '');
      }
    } else if (ev && !ev.applicable) {
      head.appendChild(T.el('span', 'verdict verdict-na', 'N/A'));
      msg.textContent = ev.why;
    } else {
      msg.textContent = 'Fill in the test packet to see which entry matches.';
    }
    card.appendChild(head);
    card.appendChild(msg);

    const wrap = T.el('div', 'table-wrap');
    const table = T.el('table', 'data-table acl-table');
    const thead = T.el('thead');
    thead.appendChild(T.row(['Line', 'Entry', 'Result', 'Analysis']));
    table.appendChild(thead);
    const body = T.el('tbody');
    acl.entries.forEach((e, idx) => {
      const res = ev && ev.applicable ? ev.results[idx] : null;
      let cls = '', resultText = '';
      if (e.remark !== undefined) cls = 'acl-remark';
      if (res) {
        if (res.r === 'match' && res.decides) { cls = `acl-hit acl-hit-${e.action}`; resultText = `✔ ${e.action.toUpperCase()} — first match`; }
        else if (res.r === 'later') { cls = 'acl-later'; resultText = 'Would match, but never reached'; }
        else if (res.r === 'nomatch') resultText = `✗ ${res.why}`;
        else if (res.r === 'unknown') { cls = 'acl-unknown'; resultText = `? ${res.why}`; }
        else if (res.r === 'group') resultText = res.why;
      }
      let analysis = '';
      if (e.error) { analysis = `⚠ ${e.error}`; cls += ' acl-error'; }
      else if (e.lint) {
        const by = `line ${e.lint.by.line}${e.lint.by.seq != null ? ` (seq ${e.lint.by.seq})` : ''}`;
        analysis = e.lint.type === 'shadowed'
          ? `⚠ Shadowed: ${by} (${e.lint.by.action}) already matches all of this traffic — this ${e.action} never takes effect`
          : `Redundant: ${by} already ${e.action}s all of this traffic`;
        cls += e.lint.type === 'shadowed' ? ' acl-shadowed' : ' acl-redundant';
      } else if (e.unresolved && e.unresolved.length && !e.expandedBelow) {
        analysis = `Uses ${e.unresolved.join(', ')} — paste "show access-list" output to see it expanded`;
      } else if (e.inactive) analysis = 'Inactive';
      else if (e.conds && e.conds.some((c) => c.startsWith('option '))) {
        analysis = `Unrecognised option${e.conds.filter((c) => c.startsWith('option ')).length > 1 ? 's' : ''} ` +
          e.conds.filter((c) => c.startsWith('option ')).map((c) => `"${c.slice(7)}"`).join(', ') + ' — results for this line are marked uncertain';
      }
      const tr = T.row([e.line, e.text, resultText, analysis], cls.trim());
      tr.children[1].className = 'code';
      if (e.expanded) tr.children[1].classList.add('acl-expanded');
      body.appendChild(tr);
    });
    table.appendChild(body);
    wrap.appendChild(table);
    card.appendChild(wrap);
    return card;
  }

  function run() {
    syncProtoFields();
    const out = $('aclResults');
    out.textContent = '';
    if (!aclText.value.trim()) { $('aclInfo').textContent = ''; T.showError($('pktError'), ''); return; }
    const { acls, skipped } = parseAcls(aclText.value);
    const entries = acls.reduce((t, a) => t + a.entries.length, 0);
    const shadowed = acls.reduce((t, a) => t + a.entries.filter((e) => e.lint && e.lint.type === 'shadowed').length, 0);
    const redundant = acls.reduce((t, a) => t + a.entries.filter((e) => e.lint && e.lint.type === 'redundant').length, 0);
    const errors = acls.reduce((t, a) => t + a.entries.filter((e) => e.error).length, 0);
    const info = $('aclInfo');
    info.textContent = '';
    info.appendChild(T.el('span', null, `${acls.length} ACL${acls.length === 1 ? '' : 's'}, ${entries} line${entries === 1 ? '' : 's'}`));
    if (shadowed) info.appendChild(T.el('span', 'chip chip-del', `${shadowed} shadowed`));
    if (redundant) info.appendChild(T.el('span', 'chip chip-edit', `${redundant} redundant`));
    if (errors) info.appendChild(T.el('span', 'chip chip-warn', `${errors} not understood`));
    if (skipped) info.appendChild(T.el('span', 'text-muted', `${skipped} other line${skipped === 1 ? '' : 's'} ignored`));
    if (!acls.length) {
      out.appendChild(T.el('p', 'tool-error', 'No access lists found. Paste ACL config (access-list …, ip access-list …) or "show access-lists" output.'));
      return;
    }

    const anyPacket = fields.src.value.trim() || fields.dst.value.trim();
    const parsed = anyPacket ? parsePacket({
      proto: fields.proto.value, protoNum: fields.protoNum.value, src: fields.src.value.trim(), dst: fields.dst.value.trim(),
      sport: fields.sport.value, dport: fields.dport.value, icmpType: fields.icmpType.value, icmpCode: fields.icmpCode.value,
      established: fields.established.checked,
    }) : null;
    T.showError($('pktError'), parsed && parsed.errors ? parsed.errors.join(' · ') : '');
    const pkt = parsed && parsed.pkt;
    for (const acl of acls) out.appendChild(renderAcl(acl, pkt ? evaluateAcl(acl, pkt) : null));
  }

  const later = T.debounce(run, 200);
  aclText.addEventListener('input', later);
  Object.values(fields).forEach((f) => f.addEventListener(f.type === 'checkbox' || f.tagName === 'SELECT' ? 'change' : 'input', later));
  $('aclClear').addEventListener('click', () => { aclText.value = ''; run(); aclText.focus(); });
  $('aclSample').addEventListener('click', () => {
    aclText.value = [
      'ip access-list extended OUTSIDE-IN',
      ' remark --- web servers ---',
      ' 10 permit tcp any host 203.0.113.10 eq www 443',
      ' 20 permit tcp any 203.0.113.0 0.0.0.255 eq 443',
      ' 30 deny   tcp any host 203.0.113.10 eq 443',
      ' 40 permit udp any host 203.0.113.53 eq domain',
      ' 50 permit icmp any any echo-reply',
      ' 60 permit tcp any any established',
      ' 70 deny   ip any any log',
      ' 80 permit tcp any host 203.0.113.25 eq smtp',
    ].join('\n');
    fields.proto.value = 'tcp';
    fields.src.value = '198.51.100.7';
    fields.sport.value = '';
    fields.dst.value = '203.0.113.10';
    fields.dport.value = '443';
    run();
  });
  run();
})();
