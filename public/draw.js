// Host side of the draw.io embed protocol (embed=1&proto=json).
// draw.io posts {event:'init'} and shows its loading spinner until the
// parent page answers with {action:'load'}. Diagrams are kept in this
// browser's localStorage.
(function () {
  const frame = document.querySelector('iframe.draw-embed');
  if (!frame) return;

  const STORAGE_KEY = 'toolbox.drawio.diagram';
  const targetOrigin = new URL(frame.getAttribute('src'), location.href).origin;

  function send(msg) {
    frame.contentWindow.postMessage(JSON.stringify(msg), targetOrigin);
  }

  function store(xml) {
    try {
      localStorage.setItem(STORAGE_KEY, xml);
      return true;
    } catch (err) {
      console.error('Could not save diagram to localStorage', err);
      return false;
    }
  }

  window.addEventListener('message', (e) => {
    if (e.source !== frame.contentWindow || typeof e.data !== 'string') return;

    let msg;
    try {
      msg = JSON.parse(e.data);
    } catch {
      return;
    }

    switch (msg.event) {
      case 'init':
        send({
          action: 'load',
          xml: localStorage.getItem(STORAGE_KEY) || '',
          autosave: 1,
          title: 'Diagram',
        });
        break;

      case 'autosave':
        store(msg.xml);
        break;

      case 'save':
        if (store(msg.xml)) {
          send({ action: 'status', message: 'Saved in this browser', modified: false });
        } else {
          send({ action: 'status', message: 'Save failed (browser storage unavailable)', modified: true });
        }
        if (msg.exit) location.href = document.querySelector('a.brand')?.href || '/';
        break;

      case 'exit':
        location.href = document.querySelector('a.brand')?.href || '/';
        break;
    }
  });
})();
