/* Flapboard Remote (preview): the board page. Uses the board engine (show, mode, wake, sound) defined just before it. */
(() => {
  const $ = id => document.getElementById(id);
  const l1 = $('l1'), l2 = $('l2'), snd = $('snd'), tip = $('tip');
  // A fresh start every time: a board never remembers its room. Clear anything an older version stored.
  try { localStorage.removeItem('fbr-board'); sessionStorage.removeItem('fbr-board'); } catch (e) {}
  const clean = v => v.toUpperCase().replace(/[^ A-Z0-9.,:\-\/!?&#]/g, '').slice(0, COLS);
  [l1, l2].forEach(inp => inp.addEventListener('input', () => { const c = clean(inp.value); if (c !== inp.value) inp.value = c; }));
  const paintSound = () => { snd.textContent = sound.on ? 'Sound on' : 'Sound off'; snd.setAttribute('aria-pressed', String(sound.on)); };
  const turnSoundOn = () => { if (!sound.on) sound.set(true); paintSound(); };
  snd.addEventListener('click', () => { sound.set(!sound.on); paintSound(); });
  addEventListener('pointerdown', () => setTimeout(paintSound, 0));
  paintSound();

  // ---- the remote link
  let owned = false;   // true when this page made the room (then closing the page ends it)
  let pair = null, conn = null, code = null, codeTimer = 0, counts = { boards: 1, senders: 0 }, lastTotal = 0;
  const tag = $('pairtag'), qrEl = $('qr'), rstat = $('rstat'), rstatT = $('rstat-t');
  const senderUrl = p => location.origin + '/preview/flapboard-remote/#' + p.room + '.' + p.secret;   // the control page

  function showRemote(lines, align) {          // a message from the room: flip it onto the board
    mode = 'stop'; sayLines = lines; show(lines, align); wake && wake();
  }
  function paintCounts() {
    const b = counts.boards, s = counts.senders;
    $('pt-n').textContent = FBR.plural(b, 'board', 'boards') + (s ? ' · ' + FBR.plural(s, 'phone', 'phones') : '');
    if (conn && conn.open) {
      rstat.className = 'rstat open';
      rstatT.innerHTML = '';
      const st = document.createElement('strong'); st.textContent = b > 1 ? 'Shared board' : 'Private board';
      rstatT.append(st, ' · ' + FBR.plural(b, 'board', 'boards') + ' connected' + (s ? ' · ' + FBR.plural(s, 'phone', 'phones') + ' ready to send' : ''));
    }
  }
  function paintQR() {
    if (!pair) return;
    const q = qrcode(0, 'L'); q.addData(senderUrl(pair)); q.make();
    qrEl.innerHTML = q.createSvgTag({ cellSize: 4, margin: 0, scalable: true });
    $('pt-code').textContent = code ? FBR.fmtCode(code) : '········';
    $('open-send').href = '../#' + pair.room + '.' + pair.secret;   // fragment only: never sent to the server
    if (!qrHidden) tag.hidden = false;
  }
  async function refreshCode() {
    clearTimeout(codeTimer);
    if (!pair) return;
    const r = await FBR.newCode(pair);
    if (r.ok) { code = r.code; codeTimer = setTimeout(refreshCode, Math.max(30000, r.expiresAt - Date.now() - 5000)); }
    else { code = null; codeTimer = setTimeout(refreshCode, 60000); }
    paintQR();
  }
  function status(s, info) {
    if (s === 'open') {
      counts = { boards: info.boards, senders: info.senders }; lastTotal = info.boards + info.senders;
      if (info.state && info.state.lines) showRemote(info.state.lines, info.state.align);
      paintCounts(); refreshCode();
    } else if (s === 'offline' || s === 'connecting') {
      if (s === 'offline') { rstat.className = 'rstat offline'; rstatT.textContent = 'Reconnecting…'; }
    } else if (s === 'gone') {
      rstat.className = 'rstat offline'; rstatT.textContent = 'This board’s room has closed. Starting a fresh one…';
      pair = null; owned = false; setTimeout(() => start(null), 800);
    }
  }
  function onMessage(m) {
    if (m.type === 'message') { counts = { boards: m.boards, senders: m.senders }; paintCounts(); showRemote(m.lines, m.align); if (m.sound === false && sound.on) {} }
    else if (m.type === 'peers') { const t = m.boards + m.senders; counts = { boards: m.boards, senders: m.senders }; paintCounts(); lastTotal = t; }
    else if (m.type === 'code-used') refreshCode();
  }
  function endOwned() {   // leaving a room this page made: end it on the server so its key stops working
    if (pair && owned) { if (conn) conn.sendRaw({ type: 'close' }); FBR.endRoom(pair); }
    owned = false;
  }
  async function start(p) {
    endOwned();
    if (conn) { conn.close(); conn = null; }
    if ($('keybox')) { $('keybox').hidden = true; $('keyroom').textContent = $('keysecret').textContent = ''; }
    clearTimeout(codeTimer); code = null; tag.hidden = true;
    rstat.className = 'rstat'; rstatT.textContent = p ? 'Joining the board…' : 'Setting up a private board…';
    if (!p) {
      const r = await FBR.createRoom();
      if (!r.ok) { rstat.className = 'rstat offline'; rstatT.textContent = r.message || 'Could not reach the remote service. The board still works here.'; setTimeout(() => start(null), 20000); return; }
      p = { room: r.room, secret: r.secret }; owned = true;
    } else owned = false;
    pair = p;
    paintQR();
    conn = FBR.connect(p, 'board', { status, message: onMessage });
  }
  start(FBR.takeFragment() || null);   // a #room.key link joins that room; otherwise always a brand-new room
  // closing or leaving the page ends the room it made; coming back (back/forward cache) starts a fresh one
  addEventListener('pagehide', () => { endOwned(); if (conn) { conn.close(); conn = null; } pair = null; });
  addEventListener('pageshow', e => { if (e.persisted) start(null); });

  // ---- typing here sends to the room (so every joined board shows it); offline it just shows here
  $('say').addEventListener('submit', async e => {
    e.preventDefault();
    const a = clean(l1.value).trim(), b = clean(l2.value).trim();
    if (!a && !b) { tip.textContent = 'Type a word on at least one line.'; l1.focus(); return; }
    turnSoundOn(); l1.blur(); l2.blur();
    if (conn && conn.open) {
      const r = await conn.send({ text: a + '\n' + b, align: 'center', sound: true });
      tip.textContent = r.type === 'ack' ? (counts.boards > 1 ? 'Showing your message on ' + FBR.plural(counts.boards, 'board', 'boards') + '.' : 'Showing your message.') : (r.message || 'Could not send.');
      if (r.type !== 'ack') showRemote([a, b], 'center');
    } else { showRemote([a, b], 'center'); tip.textContent = 'Showing your message here (offline).'; }
  });
  $('cycle').addEventListener('click', () => { turnSoundOn(); mode = 'cycle'; wake && wake(); tip.textContent = 'Playing the greeting.'; });

  // ---- QR tag: tap to shrink, tap again to show; the button hides it entirely
  let qrHidden = false;
  // tap: bigger (easy to scan) -> tiny dot -> back to normal
  tag.addEventListener('click', e => { e.stopPropagation(); if (tag.classList.contains('big')) { tag.classList.remove('big'); tag.classList.add('mini'); } else if (tag.classList.contains('mini')) tag.classList.remove('mini'); else tag.classList.add('big'); });
  $('qrbtn').addEventListener('click', () => { qrHidden = !qrHidden; tag.hidden = qrHidden || !pair; tag.classList.remove('mini', 'big'); $('qrbtn').textContent = qrHidden ? 'Show code' : 'Hide code'; $('qrbtn').setAttribute('aria-pressed', String(!qrHidden)); });
  $('newcode').addEventListener('click', () => { refreshCode(); tag.classList.remove('mini'); if (qrHidden) $('qrbtn').click(); });

  // ---- join another board with its one-time code
  const jmsg = $('jmsg');
  $('join').addEventListener('submit', async e => {
    e.preventDefault();
    const c = $('jcode').value.toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (c.length !== 8) { jmsg.className = 'msg bad'; jmsg.textContent = 'The code has 8 letters and numbers, like K7QM-X2PA.'; return; }
    jmsg.className = 'msg'; jmsg.textContent = 'Joining…';
    const r = await FBR.redeemCode(c);
    if (!r.ok) { jmsg.className = 'msg bad'; jmsg.textContent = r.message || 'That code did not work.'; return; }
    $('jcode').value = ''; jmsg.textContent = 'Joined. This board now shows the same messages.';
    start({ room: r.room, secret: r.secret });
  });
  // ---- key for an AI agent or a script: hidden until asked for, then copied
  const keyBox = $('keybox');
  function keyText() { return 'FLAPBOARD_ROOM=' + pair.room + '\nFLAPBOARD_KEY=' + pair.secret; }
  $('copykey').addEventListener('click', async () => {
    if (!pair) return;
    $('keyroom').textContent = pair.room; $('keysecret').textContent = pair.secret; keyBox.hidden = false;
    let done = false;
    try { await navigator.clipboard.writeText(keyText()); done = true; } catch (e) {}
    if (!done) { const r = document.createRange(); r.selectNodeContents($('keyvals')); const s = getSelection(); s.removeAllRanges(); s.addRange(r); try { done = document.execCommand('copy'); } catch (e) {} }
    $('keymsg').textContent = done ? 'Copied. Paste it into your agent or script settings, not into a chat or a public file.' : 'Select the two lines above and copy them.';
  });
  $('hidekey').addEventListener('click', () => { keyBox.hidden = true; $('keyroom').textContent = $('keysecret').textContent = ''; $('keymsg').textContent = ''; });

  // ---- full screen: the board fills the screen; iPhone gets the board-only view
  const stage = $('stage'), btn = $('fs'), x = $('fsx'), root = document.documentElement;
  const isIOSPhone = /iPhone|iPod/.test(navigator.userAgent);
  const reqFS = stage.requestFullscreen || stage.webkitRequestFullscreen;
  const nativeOK = !!reqFS && !isIOSPhone;
  const fsEl = () => document.fullscreenElement || document.webkitFullscreenElement || null;
  let fallback = false, lock = null, fadeT = 0;
  const isFull = () => fallback || fsEl() === stage;
  const refit = () => window.dispatchEvent(new Event('resize'));
  const theme = on => { const m = document.querySelector('meta[name="theme-color"]'); if (m) m.content = on ? '#000000' : '#ffffff'; };
  const black = on => { root.classList.toggle('fsblack', on); theme(on); };
  const wakeOn = async () => { try { if ('wakeLock' in navigator) lock = await navigator.wakeLock.request('screen'); } catch (e) {} };
  const wakeOff = () => { try { lock && lock.release(); } catch (e) {} lock = null; };
  const showX = () => { x.hidden = false; x.classList.remove('faded'); clearTimeout(fadeT); fadeT = setTimeout(() => x.classList.add('faded'), 3500); };
  const hideX = () => { clearTimeout(fadeT); x.hidden = true; x.classList.remove('faded'); };
  function enterFallback() { fallback = true; root.classList.add('boardonly'); black(true); showX(); wakeOn(); scrollTo(0, 0); setTimeout(refit, 60); }
  function exitFallback() { if (!fallback) return; fallback = false; root.classList.remove('boardonly'); black(false); hideX(); wakeOff(); setTimeout(refit, 60); }
  btn.addEventListener('click', async () => {
    if (isFull()) return;
    if (nativeOK) { try { const r = reqFS.call(stage); if (r && r.then) await r; return; } catch (e) {} }
    enterFallback();
  });
  const onFs = () => { if (fsEl() === stage) { black(true); showX(); wakeOn(); } else if (!fallback) { black(false); hideX(); wakeOff(); } setTimeout(refit, 60); };
  document.addEventListener('fullscreenchange', onFs); document.addEventListener('webkitfullscreenchange', onFs);
  x.addEventListener('click', e => { e.stopPropagation(); if (fallback) exitFallback(); else { const ex = document.exitFullscreen || document.webkitExitFullscreen; if (ex) try { ex.call(document); } catch (err) {} } });
  stage.addEventListener('pointerdown', e => { if (isFull() && e.target !== x) showX(); });
  addEventListener('keydown', e => { if (e.key === 'Escape' && fallback) exitFallback(); });
  addEventListener('orientationchange', () => setTimeout(refit, 150));
  if (window.visualViewport) visualViewport.addEventListener('resize', () => { if (isFull()) refit(); });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && isFull()) wakeOn(); });
  window.FBR_BOARD = { get room() { return pair && pair.room; }, get code() { return code; }, get counts() { return counts; }, enterFallback };
})();
