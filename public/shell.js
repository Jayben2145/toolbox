// App shell: sidebar toggle (collapse on desktop, drawer on mobile) and home-page tool search.
(function () {
  'use strict';
  const root = document.documentElement;
  const toggle = document.getElementById('navToggle');
  const backdrop = document.getElementById('navBackdrop');
  const mobile = window.matchMedia('(max-width: 900px)');

  function setOpen(open) { root.classList.toggle('nav-open', open); }

  if (toggle) {
    toggle.addEventListener('click', () => {
      if (mobile.matches) {
        setOpen(!root.classList.contains('nav-open'));
      } else {
        const collapsed = root.classList.toggle('nav-collapsed');
        try { localStorage.setItem('toolbox.nav', collapsed ? 'collapsed' : 'open'); } catch (e) { /* private mode */ }
      }
    });
  }
  if (backdrop) backdrop.addEventListener('click', () => setOpen(false));
  mobile.addEventListener('change', () => setOpen(false));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && root.classList.contains('nav-open')) setOpen(false);
  });

  // ---- Home: filter tool cards as you type; "/" focuses the search, Enter opens the first match ----
  const search = document.getElementById('toolSearch');
  if (!search) return;
  const cards = Array.from(document.querySelectorAll('.tool-card'));
  const groups = Array.from(document.querySelectorAll('.tool-group'));
  const empty = document.getElementById('toolEmpty');

  function filter() {
    const words = search.value.toLowerCase().split(/\s+/).filter(Boolean);
    let shown = 0;
    cards.forEach((c) => {
      const hay = c.dataset.search;
      const hit = words.every((w) => hay.includes(w));
      c.hidden = !hit;
      if (hit) shown++;
    });
    groups.forEach((g) => { g.hidden = !g.querySelector('.tool-card:not([hidden])'); });
    if (empty) empty.hidden = shown > 0;
  }
  search.addEventListener('input', filter);
  search.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      const first = cards.find((c) => !c.hidden);
      if (first) first.click();
    } else if (e.key === 'Escape') {
      search.value = '';
      filter();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === '/' && document.activeElement !== search && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName)) {
      e.preventDefault();
      search.focus();
    }
  });
})();
