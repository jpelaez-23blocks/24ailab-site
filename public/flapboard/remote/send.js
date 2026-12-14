/* Flapboard Remote: the control page (pair, type, send) and its help. */
(() => {
  const $ = id => document.getElementById(id);
  const KEY = 'fbr-send';
  const GONE = 'That board has closed. Scan the new code on the board to pair again.';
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
    if (state === 'open') conn$.textContent = counts.boards ? 'Paired · on ' + FBR.plural(counts.boards, 'board', 'boards') : 'Paired · no board open right now';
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
    else if (r.status === 403 || r.status === 404 || r.error === 'no_room' || r.error === 'forbidden') { FBR.store.clear(KEY); showPairing(GONE); }
    else { sstat.className = 'sstat bad'; sstat.textContent = r.message || 'Could not send. Try again.'; }
  }
  $('sendf').addEventListener('submit', e => { e.preventDefault(); [s1, s2].forEach(x => x.blur()); send(); });

  function status(s, info) {
    if (s === 'open') { counts = { boards: info.boards, senders: info.senders }; paintConn('open'); if (info.state && info.state.lines && !s1.value && !s2.value) { paintMini(FBR.layout(info.state.lines, info.state.align)); $('mini-l').textContent = 'On the board now'; } }
    else if (s === 'gone') { FBR.store.clear(KEY); showPairing(GONE); }
    else paintConn(s);
  }
  function onMessage(m) {
    if (m.type === 'message' || m.type === 'peers') { counts = { boards: m.boards, senders: m.senders }; paintConn('open'); }
    if (m.type === 'message' && document.activeElement !== s1 && document.activeElement !== s2) { paintMini(FBR.layout(m.lines, m.align)); $('mini-l').textContent = 'On the board now'; }
  }
  function begin(p) {
    pair = p; FBR.store.set(KEY, p);
    $('pairbox').hidden = true; $('sender').hidden = false; $('lead').textContent = 'Type two short lines and watch them flip into place.'; paintKey();
    $('asboard').href = 'board/#' + p.room + '.' + p.secret;    // fragment only
    if (conn) conn.close();
    conn = FBR.connect(p, 'sender', { status, message: onMessage });
    preview();
  }
  function showPairing(msg) {
    if (conn) { conn.close(); conn = null; } pair = null;
    $('sender').hidden = true; $('pairbox').hidden = false; $('lead').textContent = 'Pair with a board, type two short lines, and watch them flip into place.'; paintKey();
    $('pmsg').className = msg ? 'sstat note' : 'sstat'; $('pmsg').textContent = msg || '';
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
  // ---- key for an agent (help section): only shown when asked for
  function paintKey() {
    const b = $('copykey2'); if (!b) return;
    b.disabled = !pair; $('keybox2').hidden = true; $('keyvals2').textContent = ''; $('keymsg2').textContent = ''; $('toolmsg').textContent = '';
  }
  $('copykey2').addEventListener('click', async () => {
    if (!pair) return;
    const txt = 'FLAPBOARD_ROOM=' + pair.room + '\n' + 'FLAPBOARD_KEY=' + pair.secret;
    $('keyvals2').textContent = txt; $('keybox2').hidden = false;
    let done = false; try { await navigator.clipboard.writeText(txt); done = true; } catch (e) {}
    $('keymsg2').textContent = done ? 'Copied. Paste it into your agent or script settings, not into a chat or a public file.' : 'Copy the two lines above.';
  });
  // ---- "Add a phone": the board shows a fresh QR code and pairing code (for 10 minutes, or until the next pairing)
  $('addphone').addEventListener('click', async () => {
    if (!pair) return;
    const tm = $('toolmsg'); tm.className = 'sstat'; tm.textContent = 'Asking the board…';
    const r = await FBR.api('/rooms/' + pair.room + '/show-code', { secret: pair.secret });
    if (r.ok) tm.textContent = r.boards ? 'The board is showing a fresh code. Scan it with the other phone within 10 minutes.' : 'No board is open right now.';
    else if (r.status === 403 || r.status === 404) { FBR.store.clear(KEY); showPairing(GONE); }
    else { tm.className = 'sstat bad'; tm.textContent = r.message || 'Could not reach the board. Try again.'; }
  });
  // ---- help: closed by default; #help (or #help-agents, …) opens it
  const help = $('help');
  function openHelp() {
    const h = location.hash; if (!/^#help/.test(h)) return;
    help.open = true;
    const t = document.getElementById(h.slice(1)); if (t) setTimeout(() => t.scrollIntoView({ block: 'start' }), 30);
  }
  addEventListener('hashchange', openHelp); openHelp();
  const p = FBR.takeFragment() || FBR.store.get(KEY);
  if (p) begin(p); else showPairing('');
})();
