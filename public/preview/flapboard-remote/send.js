/* Flapboard Remote (preview): the phone sender. */
(() => {
  const $ = id => document.getElementById(id);
  const KEY = 'fbr-send';
  const s1 = $('s1'), s2 = $('s2'), mini = $('mini'), sstat = $('sstat'), conn$ = $('conn');
  let pair = null, conn = null, align = 'center', counts = { boards: 0, senders: 0 }, shown = ' '.repeat(16), sending = false;
  const cells = [];
  for (let i = 0; i < 16; i++) { const c = document.createElement('div'); c.className = 'mc'; const s = document.createElement('span'); s.textContent = ' '; c.appendChild(s); mini.appendChild(c); cells.push(c); }
  function paintMini(str) {
    for (let i = 0; i < 16; i++) { const ch = str[i] || ' '; if (shown[i] !== ch) { const c = cells[i]; c.firstChild.textContent = ch; c.classList.remove('flip'); void c.offsetWidth; c.classList.add('flip'); } }
    shown = str;
  }
  const typed = () => FBR.sanitize(s1.value + '\n' + s2.value);
  const preview = () => { paintMini(FBR.layout(typed(), align)); $('mini-l').textContent = 'Preview'; };
  const clean = v => v.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^ A-Z0-9.,:\-\/!?&#]/g, '').slice(0, 8);
  [s1, s2].forEach(inp => inp.addEventListener('input', () => { const c = clean(inp.value); if (c !== inp.value) inp.value = c; preview(); }));
  s1.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); s2.focus(); } });
  document.querySelectorAll('.seg button').forEach(b => b.addEventListener('click', () => {
    align = b.dataset.a; document.querySelectorAll('.seg button').forEach(x => x.setAttribute('aria-pressed', String(x === b))); preview();
  }));
  $('chips').addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    const [a, c] = b.dataset.t.split('|'); s1.value = a; s2.value = c || ''; preview(); send();
  });
  function paintConn(state) {
    if (state === 'open') conn$.textContent = counts.boards ? 'On ' + FBR.plural(counts.boards, 'board', 'boards') : 'No board open right now';
    else if (state === 'offline') conn$.textContent = 'Reconnecting…';
    else conn$.textContent = 'Connecting…';
  }
  async function send() {
    if (sending || !pair) return;
    const lines = typed();
    if (!lines[0] && !lines[1]) { sstat.className = 'sstat bad'; sstat.textContent = 'Type a word on at least one line.'; s1.focus(); return; }
    sending = true; $('sendb').disabled = true; sstat.className = 'sstat'; sstat.textContent = 'Sending…';
    const msg = { text: lines.join('\n'), align, sound: $('clatter').checked };
    const r = conn ? await conn.send(msg) : await FBR.sendHttp(pair, msg).then(x => x.ok ? { type: 'ack' } : x);
    sending = false; $('sendb').disabled = false;
    if (r.type === 'ack') { sstat.textContent = counts.boards ? 'Sent. It is flipping onto ' + (counts.boards > 1 ? FBR.plural(counts.boards, 'board', 'boards') : 'the board') + ' now.' : 'Sent. The board will show it when it opens.'; if (navigator.vibrate) navigator.vibrate(15); }
    else { sstat.className = 'sstat bad'; sstat.textContent = r.message || 'Could not send. Try again.'; }
  }
  $('sendf').addEventListener('submit', e => { e.preventDefault(); [s1, s2].forEach(x => x.blur()); send(); });

  function status(s, info) {
    if (s === 'open') { counts = { boards: info.boards, senders: info.senders }; paintConn('open'); if (info.state && info.state.lines && !s1.value && !s2.value) { paintMini(FBR.layout(info.state.lines, info.state.align)); $('mini-l').textContent = 'On the board now'; } }
    else if (s === 'gone') { FBR.store.clear(KEY); showPairing('That board is no longer open. Ask for a new code.'); }
    else paintConn(s);
  }
  function onMessage(m) {
    if (m.type === 'message' || m.type === 'peers') { counts = { boards: m.boards, senders: m.senders }; paintConn('open'); }
    if (m.type === 'message' && document.activeElement !== s1 && document.activeElement !== s2) { paintMini(FBR.layout(m.lines, m.align)); $('mini-l').textContent = 'On the board now'; }
  }
  function begin(p) {
    pair = p; FBR.store.set(KEY, p);
    $('pairbox').hidden = true; $('sender').hidden = false;
    $('asboard').href = '../#' + p.room + '.' + p.secret;    // fragment only
    if (conn) conn.close();
    conn = FBR.connect(p, 'sender', { status, message: onMessage });
    preview();
  }
  function showPairing(msg) {
    if (conn) { conn.close(); conn = null; } pair = null;
    $('sender').hidden = true; $('pairbox').hidden = false; $('lead').textContent = 'Connect to a board first.';
    $('pmsg').className = msg ? 'sstat bad' : 'sstat'; $('pmsg').textContent = msg || '';
  }
  $('pairf').addEventListener('submit', async e => {
    e.preventDefault();
    const c = $('pcode').value.toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (c.length !== 8) { $('pmsg').className = 'sstat bad'; $('pmsg').textContent = 'The code has 8 letters and numbers, like K7QM-X2PA.'; return; }
    $('pmsg').className = 'sstat'; $('pmsg').textContent = 'Connecting…';
    const r = await FBR.redeemCode(c);
    if (!r.ok) { $('pmsg').className = 'sstat bad'; $('pmsg').textContent = r.message || 'That code did not work.'; return; }
    $('pcode').value = ''; $('lead').textContent = 'Type two short lines and they flip onto the board.'; begin({ room: r.room, secret: r.secret });
  });
  $('forget').addEventListener('click', () => { FBR.store.clear(KEY); showPairing(''); });
  const p = FBR.takeFragment() || FBR.store.get(KEY);
  if (p) begin(p); else showPairing('');
})();
