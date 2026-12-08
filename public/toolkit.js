// Small UI helpers shared by the browser-side tools (window.Toolkit).
(function () {
  'use strict';

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function row(cells, cls) {
    const tr = el('tr', cls);
    for (const c of cells) {
      const td = el('td');
      if (c instanceof Node) td.appendChild(c);
      else td.textContent = c == null ? '' : String(c);
      tr.appendChild(td);
    }
    return tr;
  }

  // Copies text, with a fallback for plain HTTP (the clipboard API needs HTTPS).
  async function copyText(btn, text) {
    const label = btn.textContent;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = el('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        ta.remove();
        if (!ok) throw new Error('copy failed');
      }
      btn.textContent = 'Copied!';
    } catch {
      btn.textContent = 'Copy failed';
    }
    setTimeout(() => { btn.textContent = label; }, 1500);
  }

  function debounce(fn, ms) {
    let t;
    return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
  }

  // Tabs: buttons [data-tab=x] show section [data-panel=x]; the URL hash remembers the tab.
  function tabs(onChange) {
    const buttons = document.querySelectorAll('.tool-tabs .tab');
    const panels = document.querySelectorAll('.tool-panel[data-panel]');
    function show(name, focus) {
      let found = false;
      buttons.forEach((b) => {
        const on = b.dataset.tab === name;
        found = found || on;
        b.classList.toggle('active', on);
        b.setAttribute('aria-selected', on ? 'true' : 'false');
      });
      if (!found) return show(buttons[0].dataset.tab, focus);
      panels.forEach((p) => { p.hidden = p.dataset.panel !== name; });
      if (focus) {
        const first = document.querySelector(`.tool-panel[data-panel="${name}"] input, .tool-panel[data-panel="${name}"] textarea`);
        if (first) first.focus();
      }
      if (onChange) onChange(name);
    }
    buttons.forEach((b) => b.addEventListener('click', () => {
      history.replaceState(null, '', '#' + b.dataset.tab);
      show(b.dataset.tab, true);
    }));
    show(location.hash.slice(1) || buttons[0].dataset.tab, false);
    return show;
  }

  function showError(node, msg) {
    if (!node) return;
    node.textContent = msg || '';
    node.classList.toggle('hidden', !msg);
  }

  window.Toolkit = { el, row, copyText, debounce, tabs, showError };
})();
