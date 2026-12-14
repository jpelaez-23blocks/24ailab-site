/* Flapboard Remote (preview): the browser side of the pairing protocol. 2xAI Lab, 2026.
   The room secret is the write key. It arrives in the URL fragment (#room.secret), which browsers never send to a
   server; the inline script at the top of each page moves it into window.__fbrPair and wipes it from the address bar
   before analytics loads. From then on it only travels in an Authorization header or inside a WebSocket message. */
(function () {
  'use strict';
  const COLS = 8, ROWS = 2, MAX_TEXT = 200;
  const ROOM_RE = /^[a-z2-9]{16}$/, SECRET_RE = /^[A-Za-z0-9_-]{43}$/;
  const API = '/api/flapboard';

  // Same rules as the server: only the board's characters, accents folded, 2 lines of 8.
  function sanitize(input) {
    let t = String(input == null ? '' : input).slice(0, MAX_TEXT).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();
    t = t.replace(/\r/g, '').replace(/\|/g, '\n');
    let lines = t.split('\n').map(l => l.replace(/[^ A-Z0-9.,:\-\/!?&#]/g, ' ').replace(/\s+/g, ' ').trim()).filter((l, i, a) => l || a.length === 1);
    if (lines.length === 1 && lines[0].length > COLS) {
      const out = [''];
      for (const w of lines[0].split(' ')) { const c = out[out.length - 1]; if (!c) out[out.length - 1] = w; else if ((c + ' ' + w).length <= COLS) out[out.length - 1] = c + ' ' + w; else out.push(w); }
      lines = out;
    }
    lines = lines.slice(0, ROWS).map(l => l.slice(0, COLS));
    while (lines.length < ROWS) lines.push('');
    return lines;
  }
  function layout(lines, align) {          // 16 characters, as the flaps will show them
    return lines.map(t => { t = String(t || '').slice(0, COLS); const left = align === 'left' ? 0 : align === 'right' ? COLS - t.length : Math.floor((COLS - t.length) / 2); return (' '.repeat(left) + t).padEnd(COLS, ' '); }).join('');
  }
  const parsePair = s => { const m = /^([a-z2-9]{16})\.([A-Za-z0-9_-]{43})$/.exec(String(s || '')); return m ? { room: m[1], secret: m[2] } : null; };
  // The pairing is remembered in this browser (localStorage), so a returning visitor lands ready to send and a board
  // reopened on the same screen keeps its room (phones paired with it keep working). "Forget" clears it.
  const ss = () => { try { return window.localStorage; } catch (e) { return null; } };
  const store = {
    get(key) { try { return parsePair(ss().getItem(key)); } catch (e) { return null; } },
    set(key, p) { try { ss().setItem(key, p.room + '.' + p.secret); } catch (e) {} },
    clear(key) { try { ss().removeItem(key); sessionStorage.removeItem(key); } catch (e) {} },
  };
  function takeFragment() { const p = parsePair(window.__fbrPair); window.__fbrPair = null; return p; }

  async function api(path, opts) {
    opts = opts || {};
    const headers = { 'content-type': 'application/json' };
    if (opts.secret) headers.authorization = 'Bearer ' + opts.secret;
    let res, data = null;
    try {
      res = await fetch(API + path, { method: opts.method || 'POST', headers, body: opts.body ? JSON.stringify(opts.body) : undefined, cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' });
      data = await res.json();
    } catch (e) { return { ok: false, status: res ? res.status : 0, error: 'network', message: 'No connection. Check your internet and try again.' }; }
    return Object.assign({ status: res.status }, data);
  }
  const createRoom = () => api('/rooms');
  const redeemCode = code => api('/pair', { body: { code } });
  const newCode = p => api('/rooms/' + p.room + '/code', { secret: p.secret });
  const sendHttp = (p, msg) => api('/rooms/' + p.room + '/message', { secret: p.secret, body: msg });
  // End a room for good (a board closing). The secret goes in the body, never in the URL. sendBeacon survives page close.
  function endRoom(p) {
    const body = JSON.stringify({ secret: p.secret }), url = API + '/rooms/' + p.room + '/close';
    try { if (navigator.sendBeacon && navigator.sendBeacon(url, new Blob([body], { type: 'text/plain' }))) return; } catch (e) {}
    try { fetch(url, { method: 'POST', body, keepalive: true, credentials: 'omit', headers: { 'content-type': 'text/plain' } }); } catch (e) {}
  }

  // A WebSocket that says hello with the secret, keeps itself alive and reconnects.
  function connect(p, role, on) {
    let ws = null, stopped = false, tries = 0, ping = 0, seq = 0;
    const pending = new Map();
    function open() {
      if (stopped) return;
      on.status && on.status('connecting');
      const url = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + API + '/rooms/' + p.room + '/ws';
      try { ws = new WebSocket(url); } catch (e) { retry(); return; }
      ws.onopen = () => { ws.send(JSON.stringify({ type: 'hello', protocol: 1, role, secret: p.secret })); };
      ws.onmessage = ev => {
        let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
        if (m.type === 'pong') return;
        if (m.type === 'welcome') { tries = 0; clearInterval(ping); ping = setInterval(() => { try { ws.send('{"type":"ping"}'); } catch (e) {} }, 30000); on.status && on.status('open', m); }
        if ((m.type === 'ack' || m.type === 'error') && m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
        on.message && on.message(m);
      };
      ws.onclose = ev => {
        clearInterval(ping);
        if (stopped) return;
        if (ev.code === 4403 || ev.code === 4410) { stopped = true; on.status && on.status('gone', { code: ev.code }); return; }
        retry();
      };
      ws.onerror = () => {};
    }
    function retry() {
      on.status && on.status('offline');
      tries++; setTimeout(async () => {
        if (stopped) return;
        // a room that no longer exists answers 404 to the upgrade; check with a cheap status call after a few failures
        if (tries >= 1) { const s = await api('/rooms/' + p.room, { method: 'GET', secret: p.secret }); if (s.status === 404 || s.status === 403) { stopped = true; on.status && on.status('gone', s); return; } }
        open();
      }, Math.min(15000, 600 * Math.pow(1.7, tries)) + Math.random() * 400);
    }
    open();
    return {
      send(msg) {
        return new Promise(res => {
          if (!ws || ws.readyState !== 1) { sendHttp(p, msg).then(r => res(r.ok ? { type: 'ack' } : Object.assign({ type: 'error' }, r))); return; }
          const id = 'm' + (++seq); pending.set(id, res); ws.send(JSON.stringify(Object.assign({ type: 'message', id }, msg)));
          setTimeout(() => { if (pending.has(id)) { pending.delete(id); res({ type: 'error', message: 'No answer from the board. Try again.' }); } }, 8000);
        });
      },
      get open() { return !!ws && ws.readyState === 1; },
      sendRaw(obj) { try { if (ws && ws.readyState === 1) { ws.send(JSON.stringify(obj)); return true; } } catch (e) {} return false; },
      close() { stopped = true; clearInterval(ping); try { ws && ws.close(1000); } catch (e) {} },
    };
  }
  const fmtCode = c => c ? c.slice(0, 4) + '-' + c.slice(4) : '';
  const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many);

  window.FBR = { COLS, ROWS, sanitize, layout, parsePair, store, takeFragment, api, createRoom, redeemCode, newCode, sendHttp, endRoom, connect, fmtCode, plural, ROOM_RE, SECRET_RE };
})();
