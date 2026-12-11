// Room chat. In the auction it is a box on the page (#chatslot); on phones and on the other screens
// it is a button bottom right that opens a small panel. It lives outside #app, which is redrawn
// all the time, so typing and focus are never interrupted.
(() => {
  const KEEP = 100, PREVIEW_MS = 5000;
  let socket, inGame, myId;
  let room = null, me = null;      // the room this log belongs to, and my id in it
  let lastN = 0, readN = 0, unread = 0;
  const wide = window.matchMedia('(min-width: 861px)');
  let docked = false;
  let open = false, shown = false, sending = false, refocus = false, previewTimer = null;
  let root, btn, count, panel, list, empty, error, input, sendBtn, preview, live;

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function build() {
    root = el('div', 'chat');
    root.hidden = true;

    panel = el('section', 'chat-panel');
    panel.id = 'chat-panel';
    panel.hidden = true;
    panel.setAttribute('aria-label', 'Chat');
    const head = el('header', 'chat-head');
    const close = el('button', 'chat-close', 'Close');
    close.type = 'button';
    close.setAttribute('aria-label', 'Close chat');
    close.addEventListener('click', () => setOpen(false));
    head.append(el('h2', '', 'Chat'), close);

    list = el('div', 'chat-list');
    list.tabIndex = 0; // so the keyboard can scroll it
    list.setAttribute('role', 'log');
    list.setAttribute('aria-live', 'polite');
    list.setAttribute('aria-label', 'Messages');
    empty = el('p', 'chat-empty', 'No messages yet.');
    list.append(empty);

    error = el('p', 'chat-error');
    error.id = 'chat-error';
    error.setAttribute('role', 'alert');

    const row = el('form', 'chat-row');
    input = el('input', 'chat-input');
    input.type = 'text';
    input.maxLength = 200;
    input.placeholder = 'Message';
    input.autocomplete = 'off';
    input.enterKeyHint = 'send';
    input.setAttribute('aria-label', 'Message');
    input.setAttribute('aria-describedby', 'chat-error');
    input.addEventListener('input', () => { error.textContent = ''; });
    sendBtn = el('button', 'chat-send', 'Send');
    sendBtn.type = 'submit';
    row.append(input, sendBtn);
    row.addEventListener('submit', (ev) => { ev.preventDefault(); send(); });
    panel.append(head, list, error, row);

    btn = el('button', 'chat-btn');
    btn.type = 'button';
    btn.setAttribute('aria-controls', 'chat-panel');
    count = el('span', 'chat-count');
    count.hidden = true;
    btn.append(el('span', '', 'Chat'), count);
    btn.addEventListener('click', () => setOpen(!open));

    preview = el('div', 'chat-preview');
    preview.hidden = true;
    preview.setAttribute('aria-hidden', 'true'); // read out through the live region instead
    live = el('div', 'sr');
    live.setAttribute('aria-live', 'polite');

    root.append(panel, preview, btn, live);
    document.body.append(root);

    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape' && open && shown && !ev.isComposing) setOpen(false);
    });
    // Phones: keep the panel above the on-screen keyboard.
    const vv = window.visualViewport;
    if (vv) {
      const fit = () => {
        const hiddenPart = vv.scale > 1.05 ? 0 : Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
        root.style.setProperty('--chat-kb', hiddenPart + 'px');
        root.style.setProperty('--chat-vh', vv.height + 'px');
      };
      vv.addEventListener('resize', fit);
      vv.addEventListener('scroll', fit);
      fit();
    }
    wide.addEventListener('change', sync);
    drawCount();
  }

  // Moves the panel into the auction page's chat box when there is one, and back out when there isn't.
  function dock() {
    const slot = wide.matches && shown ? document.getElementById('chatslot') : null;
    if (slot ? panel.parentNode === slot : !docked && panel.parentNode === root) return;
    const at = list.scrollTop, end = nearBottom(), typing = document.activeElement === input;
    docked = !!slot;
    if (slot) { slot.replaceChildren(panel); open = false; unread = 0; readN = lastN; hidePreview(); }
    else root.insertBefore(panel, preview);
    root.classList.remove('open');
    panel.classList.toggle('docked', docked);
    panel.hidden = !docked && !open;
    btn.hidden = docked;
    if (end || !at) toBottom(); else list.scrollTop = at;
    if (typing && !panel.hidden) input.focus({ preventScroll: true });
    drawCount();
  }

  const isMine = (m) => m.id === me || (myId() != null && m.id === myId());
  const nearBottom = () => list.scrollHeight - list.scrollTop - list.clientHeight < 60;
  const toBottom = () => { list.scrollTop = list.scrollHeight; };

  function drawCount() {
    count.hidden = !unread;
    count.textContent = unread > 99 ? '99+' : String(unread);
    btn.setAttribute('aria-expanded', String(open));
    btn.setAttribute('aria-label', unread ? `Chat, ${unread} unread` : 'Chat');
  }

  function hidePreview() {
    clearTimeout(previewTimer);
    preview.hidden = true;
  }

  function showPreview(m) {
    clearTimeout(previewTimer);
    const name = el('b', '', m.name);
    if (m.color) name.style.color = m.color;
    preview.replaceChildren(name, ' ' + m.text);
    preview.hidden = false;
    live.textContent = `${m.name}: ${m.text}`;
    previewTimer = setTimeout(hidePreview, PREVIEW_MS);
  }

  function setOpen(v) {
    open = v;
    panel.hidden = !v;
    root.classList.toggle('open', v);
    document.body.classList.toggle('chat-open', v && shown);
    if (v) {
      hidePreview();
      live.textContent = '';
      readN = lastN;
      unread = 0;
      toBottom();
      input.focus({ preventScroll: true });
    } else if (shown) btn.focus({ preventScroll: true });
    drawCount();
  }

  // Adds one message to the list. Text from other people only ever goes in as plain text.
  function add(m) {
    const mine = isMine(m);
    const stick = mine || nearBottom();
    const row = el('div', 'chat-msg' + (mine ? ' mine' : '') + (m.spec ? ' spec' : ''));
    const name = el('span', 'chat-name', m.name);
    if (m.color) name.style.color = m.color;
    row.append(name);
    if (mine) row.append(el('span', 'chat-tag', 'You'));
    if (m.spec) row.append(el('span', 'chat-tag', 'Watching'));
    row.append(el('span', 'sr', ': '), el('span', 'chat-text', m.text));
    empty.hidden = true;
    list.append(row);
    while (list.childElementCount > KEEP + 1) list.children[1].remove(); // the first child is the empty note
    lastN = m.n;
    if (open || docked) {
      readN = lastN;
      if (stick) toBottom();
    } else if (mine) readN = lastN;
    else if (m.n > readN) unread++;
  }

  function reset() {
    list.replaceChildren(empty);
    empty.hidden = false;
    error.textContent = '';
    live.textContent = '';
    input.value = '';
    lastN = readN = unread = 0;
    sending = false;
    sendBtn.disabled = false;
    refocus = false;
    hidePreview();
    open = false;
    panel.hidden = !docked;
    root.classList.remove('open');
    document.body.classList.remove('chat-open');
    drawCount();
  }

  function onLog({ code, me: id, messages }) {
    const newest = messages.length ? messages[messages.length - 1].n : 0;
    const fresh = code !== room || newest < lastN;
    if (fresh) reset();
    room = code;
    me = id;
    // After a dropped connection only the messages missed in between are added.
    for (const m of messages) if (m.n > lastN) add(m);
    if (fresh) { readN = lastN; unread = 0; } // what was said before you came in isn't unread
    drawCount();
  }

  function onChat(m) {
    if (m.n <= lastN) return;
    add(m);
    if (!open && !docked && shown && !isMine(m)) showPreview(m);
    drawCount();
  }

  function send() {
    const text = input.value;
    if (sending || !text.trim()) return;
    if (!socket.connected) { error.textContent = 'Not sent. You are offline.'; return; }
    const sentIn = room;
    sending = true;
    sendBtn.disabled = true;
    error.textContent = '';
    socket.timeout(6000).emit('chat', { text }, (err, r) => {
      if (room !== sentIn) return; // moved to another room meanwhile
      sending = false;
      sendBtn.disabled = false;
      if (err) error.textContent = 'Not sent. Try again.';
      else if (r && r.error) error.textContent = r.error;
      // Keep anything typed while it was on its way.
      else input.value = input.value.startsWith(text) ? input.value.slice(text.length) : input.value;
    });
  }

  function sync() {
    if (!root) return;
    const show = !!inGame();
    if (show === shown) return dock();
    shown = show;
    if (!show) {
      // Hiding drops the focus: put it back if the game returns (e.g. after a reconnect).
      refocus = document.activeElement === input;
      hidePreview();
    }
    root.hidden = !show;
    document.body.classList.toggle('has-chat', show);
    document.body.classList.toggle('chat-open', show && open);
    if (show) {
      if (open) toBottom();
      if (open && refocus && (!document.activeElement || document.activeElement === document.body)) input.focus({ preventScroll: true });
      refocus = false;
    }
    dock();
  }

  function init(opts) {
    if (root) return;
    ({ socket, inGame, myId } = opts);
    build();
    socket.on('chatlog', onLog);
    socket.on('chat', onChat);
    sync();
  }

  window.PREM_CHAT = { init, sync };
})();
