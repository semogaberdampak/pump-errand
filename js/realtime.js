/* ============================================================
   realtime.js — Sinyal perubahan antar perangkat (Supabase Realtime)
   ------------------------------------------------------------
   Realtime di sini HANYA membawa sinyal "ada yang berubah", bukan data.
   Data tetap diambil lewat RPC ber-JWT (public.pameran_rpc_call), sehingga
   pembatasan cabang & peran tetap berlaku penuh. Channel broadcast bersifat
   publik: siapa pun yang memegang anon key bisa ikut mendengar ping, tetapi
   tidak mendapat data apa pun — ping palsu hanya memicu satu tarikan RPC
   yang tetap divalidasi server.

   Channel: realtime:pameran-<cabang> (satu channel per cabang).
     Kirim : {jenis: 'agenda'|'produk'|'transaksi'}
     Terima: listener dipanggil → aplikasi menarik data terbaru lewat RPC.

   Bila realtime tidak tersedia (WebSocket diblokir, channel ditolak,
   offline), sinkron berkala di js/sync.js tetap berjalan seperti biasa.
   ============================================================ */
(function (global) {
  'use strict';

  const AWALAN = 'pameran';
  const DETAK_MS = 25000;       // Supabase Realtime memutus koneksi tanpa heartbeat
  const ULANG_MAKS_MS = 30000;  // jeda maksimum percobaan sambung ulang

  let soket = null;
  let terbuka = false;
  let topik = '';
  let joinRef = '';
  let ref = 0;
  let timerDetak = null;
  let timerUlang = null;
  let percobaan = 0;
  let dihentikan = false;
  const pendengar = [];

  function sesi() {
    if (!global.DB) return null;
    const s = DB.getSession && DB.getSession();
    const url = DB.getUrl && DB.getUrl();
    const key = DB.getKey && DB.getKey();
    if (!s || !s.access || !url || !key) return null;
    return {
      ws: url.replace(/^http/i, 'ws') + '/realtime/v1/websocket?apikey=' + encodeURIComponent(key) + '&vsn=1.0.0',
      token: s.access,
      cabang: String((s.user && s.user.cabang) || 'semua').toLowerCase().replace(/[^a-z0-9]+/g, '-'),
    };
  }

  function kirimPesan(pesan) {
    if (!soket || soket.readyState !== 1) return false;
    try { soket.send(JSON.stringify(pesan)); return true; } catch (e) { return false; }
  }

  function umumkan(info) {
    pendengar.forEach(function (fn) {
      try { fn(info || {}); } catch (e) { console.warn('Realtime listener gagal:', e); }
    });
  }

  function hentikanDetak() {
    if (timerDetak) { clearInterval(timerDetak); timerDetak = null; }
  }

  function mulaiDetak() {
    hentikanDetak();
    timerDetak = setInterval(function () {
      kirimPesan({ topic: 'phoenix', event: 'heartbeat', payload: {}, ref: String(++ref) });
    }, DETAK_MS);
  }

  function gabung(k) {
    topik = 'realtime:' + AWALAN + '-' + k.cabang;
    joinRef = String(++ref);
    kirimPesan({
      topic: topik, event: 'phx_join', ref: joinRef, join_ref: joinRef,
      payload: {
        config: {
          broadcast: { ack: false, self: false },  // jangan terima ping buatan sendiri
          presence: { enabled: false },
          postgres_changes: [],
        },
        access_token: k.token,
      },
    });
  }

  function jadwalkanUlang() {
    if (dihentikan || timerUlang) return;
    const jeda = Math.min(ULANG_MAKS_MS, 1000 * Math.pow(2, Math.min(5, percobaan)));
    percobaan += 1;
    timerUlang = setTimeout(function () {
      timerUlang = null;
      sambung();
    }, jeda);
  }

  function sambung() {
    const k = sesi();
    if (!k) return false;
    if (typeof global.WebSocket !== 'function') return false;
    if (soket && (soket.readyState === 0 || soket.readyState === 1)) return true;

    let ws;
    try { ws = new global.WebSocket(k.ws); } catch (e) { jadwalkanUlang(); return false; }
    soket = ws;

    ws.onopen = function () {
      terbuka = true;
      percobaan = 0;
      gabung(k);
      mulaiDetak();
    };

    ws.onmessage = function (e) {
      let m;
      try { m = JSON.parse(e.data); } catch (err) { return; }
      if (!m) return;
      // Ping dari perangkat lain.
      if (m.event === 'broadcast' && m.payload && m.payload.event === 'ubah') {
        umumkan(m.payload.payload || {});
        return;
      }
      // Channel ditolak (mis. akses publik dimatikan) → berhenti & andalkan polling.
      if (m.event === 'phx_reply' && m.payload && m.payload.status === 'error') {
        console.warn('Realtime: channel ditolak, sinkron berkala tetap dipakai.');
        dihentikan = true;
        hentikanDetak();
        try { ws.close(); } catch (err) { /* abaikan */ }
      }
    };

    ws.onclose = function () {
      terbuka = false;
      hentikanDetak();
      soket = null;
      if (!dihentikan) jadwalkanUlang();
    };
    ws.onerror = function () {
      try { ws.close(); } catch (e) { /* abaikan */ }
    };
    return true;
  }

  // Nyalakan koneksi (aman dipanggil berulang). Tanpa sesi → diam, dicoba lagi saat login.
  function mulai() {
    dihentikan = false;
    if (terbuka) return true;
    if (soket && soket.readyState === 0) return true;
    return sambung();
  }

  function hentikan() {
    dihentikan = true;
    if (timerUlang) { clearTimeout(timerUlang); timerUlang = null; }
    hentikanDetak();
    if (soket) { try { soket.close(); } catch (e) { /* abaikan */ } soket = null; }
    terbuka = false;
  }

  // Umumkan perubahan ke perangkat lain di cabang yang sama.
  function kirim(jenis, data) {
    if (!terbuka || !topik) return false;
    return kirimPesan({
      topic: topik, event: 'broadcast', ref: String(++ref), join_ref: joinRef,
      payload: {
        type: 'broadcast', event: 'ubah',
        payload: Object.assign({ jenis: jenis || 'transaksi' }, data || {}),
      },
    });
  }

  function onUbah(fn) { if (typeof fn === 'function') pendengar.push(fn); }

  global.Realtime = {
    mulai, hentikan, kirim, onUbah,
    tersambung: function () { return terbuka; },
  };
})(window);
