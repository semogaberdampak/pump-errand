/* ============================================================
   app/home.js — Beranda: daftar agenda pameran, buat, buka,
   tandai selesai, dan hapus pameran.
   ============================================================ */
(function (App) {
  'use strict';
  const S = App.state;
  const { $, esc, toast, showModalBox, tutupModal, isAdmin, goScreen } = App;
  const { Store, Sync } = window;

  /* ================= HOME / EVENT ================= */
  function renderHome() {
    const list = Store.getEvents();
    const box = $('homeEventList');
    if (!list.length) {
      box.innerHTML = '<div class="empty-state">Belum ada pameran.<br>Buat pameran baru untuk mulai mencatat.</div>';
      return;
    }
    const saya = cabangSaya();
    box.innerHTML = list
      .slice()
      .sort((a, b) => (b.tanggal || '').localeCompare(a.tanggal || ''))
      .map((e) => {
        const aktif = e.id === Store.getActiveId();
        const nTrans = Store.getTransaksi(e.id).filter((t) => !t.deleted).length;
        // Pameran cabang lain hanya boleh dilihat: tanpa tombol ubah/hapus.
        const baca = !!e.hanyaBaca;
        const chip = e.selesai
          ? '<span class="chip chip-ok">Selesai</span>'
          : aktif ? '<span class="chip chip-teal">Aktif</span>' : '';
        const chipCabang = baca && e.cabang && e.cabang !== saya
          ? `<span class="chip">${esc(e.cabang)}</span>` : '';
        return `
        <div class="data-item ${aktif ? 'head' : ''}">
          <div class="data-top">
            <span class="data-nama">${esc(e.nama)}</span>
            <span class="data-time">${esc(e.tanggal)}</span>
          </div>
          <div class="data-meta">
            ${chipCabang}${chip}<span>${nTrans} transaksi</span>
            ${e.catatan ? '<span>· ' + esc(e.catatan) + '</span>' : ''}
          </div>
          <div class="btn-row" style="margin-top:8px">
            <button class="btn btn-pill btn-sm ${aktif ? 'btn-secondary' : 'btn-primary'}" onclick="bukaEvent('${e.id}')">${baca ? 'Lihat' : (aktif ? 'Lanjut' : 'Buka')}</button>
            ${baca ? '' : `<button class="btn btn-pill btn-sm btn-ghost" onclick="selesaiEvent('${e.id}')">${e.selesai ? 'Buka lagi' : 'Selesai'}</button>`}
            ${App.isAdmin() && !baca ? `<button class="btn btn-pill btn-sm btn-danger" onclick="hapusEvent('${e.id}')" aria-label="Hapus pameran">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg>
              Hapus
            </button>` : ''}
          </div>
        </div>`;
      })
      .join('');
  }

  window.buatEventBaru = function () {
    const hariIni = Store.tglWIB();
    showModalBox('Buat Agenda Pameran Baru', `
      <div class="form-group"><label class="form-label" for="evNama">Judul pameran</label>
        <input type="text" id="evNama" placeholder="pameran Buku Oktober 2026"></div>
      <div class="form-group"><label class="form-label" for="evTanggal">Tanggal mulai</label>
        <input type="date" id="evTanggal" value="${hariIni}"></div>
      <div class="form-group"><label class="form-label" for="evTanggalSelesai">Sampai tanggal selesai
        <small>(kosongkan bila hanya satu hari)</small></label>
        <input type="date" id="evTanggalSelesai" min="${hariIni}"></div>
      <div class="form-group"><label class="form-label" for="evCatatan">Catatan (opsional)</label>
        <input type="text" id="evCatatan" placeholder="Lokasi, booth, dll"></div>
    `, `<div class="btn-row">
        <button class="btn btn-secondary" onclick="tutupModal()">Batal</button>
        <button class="btn btn-primary" onclick="simpanEventBaru()">Simpan & Buka</button>
      </div>`);
    setTimeout(() => $('evNama') && $('evNama').focus(), 50);
  };

  window.simpanEventBaru = function () {
    const selesai = $('evTanggalSelesai').value;
    const tglLabel = selesai && selesai !== $('evTanggal').value
      ? $('evTanggal').value + ' s.d. ' + selesai
      : $('evTanggal').value;
    const ev = Store.buatEvent($('evNama').value, tglLabel, $('evCatatan').value);
    // simpan rentang terstruktur untuk gerbang sesi & nama database
    Store.updateEvent(ev.id, {
      tglMulai: $('evTanggal').value,
      tglSelesai: selesai || $('evTanggal').value,
      cabang: (function () { const c = cabangSaya(); return c && c !== CABANG_GLOBAL ? c : undefined; })(),
      pembuat: (S.user && S.user.email) ? S.user.email : '',
    });
    tutupModal();
    bukaEvent(ev.id);
    toast('Agenda "' + ev.nama + '" dibuat', 'ok');
  };

  const labelRentang = (mulai, selesai) =>
    selesai && selesai !== mulai ? mulai + ' s.d. ' + selesai : (mulai || '');

  /* Selaraskan agenda dengan database. Identitas pameran = judul + cabang,
     jadi perangkat lain dengan akun yang sama otomatis memakai agenda (dan
     periode tanggal) yang sama — bukan agenda terpisah. */
  async function gabungEventServer(ev, diam) {
    if (!ev || !window.DB || !DB.gabungEvent) return ev;
    // Pameran cabang lain hanya dibaca: jangan pernah didaftarkan ke cabang ini.
    if (ev.hanyaBaca) return ev;
    try {
      const r = await DB.gabungEvent({ event: ev.nama, tgl: ev.tglMulai, tglSelesai: ev.tglSelesai });
      if (!r || !r.tglMulai) return ev;
      // Agenda baru / periode melebar → beri tahu perangkat lain di cabang ini.
      if (window.Realtime && (!r.sudahAda || r.diperluas)) Realtime.kirim('agenda', { event: ev.nama });
      const mulai = r.tglMulai;
      const selesai = r.tglSelesai || r.tglMulai;
      const label = labelRentang(mulai, selesai);
      if (mulai !== ev.tglMulai || selesai !== ev.tglSelesai || ev.tanggal !== label) {
        Store.updateEvent(ev.id, { tglMulai: mulai, tglSelesai: selesai, tanggal: label });
        renderHome();
        const aktif = Store.getActiveEvent();
        if (aktif && $('homeEventInfo')) $('homeEventInfo').textContent = aktif.nama + ' · ' + aktif.tanggal;
        // Judul sesi Persiapan menampilkan rentang tanggal — perbarui tanpa
        // merender ulang seluruh layar (agar isian yang sedang berjalan aman).
        const sub = $('pspSub');
        if (sub && aktif && aktif.id === ev.id) sub.textContent = label + (aktif.catatan ? ' · ' + aktif.catatan : '');
        if (!diam) toast('Periode pameran diselaraskan dengan server: ' + label, 'ok');
      }
      return Store.getEvents().find((x) => x.id === ev.id) || ev;
    } catch (err) {
      if (/sudah dihapus/.test(err.message)) {
        const k = kunciAgenda(ev.nama);
        const dihapusLokal = Store.baca(K_EVENT_HAPUS, []);
        if (dihapusLokal.indexOf(k) < 0) { dihapusLokal.push(k); Store.tulis(K_EVENT_HAPUS, dihapusLokal); }
        Store.hapusEvent(ev.id);
        try { Sync.buangEvent(ev.id); } catch (e) { console.warn(e); }
        if (S.evtId === ev.id) { S.evtId = null; const info = $('homeEventInfo'); if (info) info.textContent = ''; }
        renderHome();
        if (!diam) toast('Pameran ini sudah dihapus di server', 'error');
        return null;
      }
      console.warn('Gabung agenda pameran gagal:', err.message);
      return ev;
    }
  }
  App.gabungEventServer = gabungEventServer;
  App.labelRentang = labelRentang;

  /* ---------------- Daftar agenda lintas perangkat ----------------
     Agenda dibuat di SATU perangkat, tetapi identitasnya di server
     (judul + cabang). Perangkat lain menarik daftar yang sama, sehingga
     pameran baru langsung muncul di beranda semua perangkat. */
  const K_EVENT_HAPUS = 'pameran.eventDihapus';
  const kunciAgenda = (nama) => String(nama == null ? '' : nama).trim().toLowerCase().replace(/\s+/g, ' ');
  const daftarEventDihapus = () => Store.baca(K_EVENT_HAPUS, []);
  // Agenda SUPERADMIN tanpa cabang tersimpan di server sebagai 'Semua cabang'.
  // Di perangkat, cabang itu dianggap belum ditentukan: server yang memilihkan
  // cabang sesi, sehingga admin cabang tidak menulis data ke agenda global.
  const CABANG_GLOBAL = 'Semua cabang';
  const cabangEvent = (c) => (c && String(c).trim() && c !== CABANG_GLOBAL ? String(c).trim() : undefined);
  // Cabang akun yang sedang login (dari sesi Supabase).
  const cabangSaya = () => {
    const s = (window.DB && DB.getSession && DB.getSession()) || {};
    return (s.user && s.user.cabang) || '';
  };
  const sayaSuper = () => {
    const s = (window.DB && DB.getSession && DB.getSession()) || {};
    return !!(s.user && s.user.superadmin);
  };
  // Kunci unik satu pameran: cabang + judul. Judul sama di cabang berbeda =
  // dua pameran berbeda, jadi keduanya tampil (dengan label cabang).
  const evKunci = (cabang, nama) => String(cabang == null ? '' : cabang).trim() + '::' + kunciAgenda(nama);
  const milikSaya = (ev) => !ev.dariServer;

  let sinkronEventJalan = false;
  async function sinkronDaftarEvent(diam) {
    if (sinkronEventJalan || !window.DB || !DB.daftarEvent || !DB.getSession()) return false;
    sinkronEventJalan = true;
    try {
      const saya = cabangSaya();
      const emailSaya = ((window.DB && DB.getSession && DB.getSession()) || {}).user?.email || '';
      const cabangSayaNorm = cabangEvent(saya);
      const server = await DB.daftarEvent();
      const daftar = Store.getEvents().slice();
      let berubah = false;
      // Agenda lokal milik cabang ini yang belum punya cabang (data lama) dianggap
      // milik cabang sesi ini, supaya tidak ganda dengan agenda yang sama dari server.
      for (const ev of daftar) {
        // Jangan salah atribut agenda kosong (data lama) ke cabang pengguna
        // lain: hanya milik pembuatnya (atau tanpa pencatat) yang dinormalisasi.
        const bolehNorm = !ev.pembuat || ev.pembuat === emailSaya;
        if (milikSaya(ev) && bolehNorm && (ev.cabang == null || String(ev.cabang).trim() === '')) {
          ev.cabang = cabangSayaNorm;
          berubah = true;
        }
      }
      // Rapikan cabang pada data lokal (spasi/beda kapitalisasi) agar kunci identitas stabil.
      for (const ev of daftar) {
        if (ev.cabang != null) {
          const c = String(ev.cabang).trim();
          ev.cabang = c === '' ? undefined : c;
        }
      }
      const dihapusLokal = new Set(daftarEventDihapus());
      // Tarik tombstone (best-effort; server lama belum punya RPC ini).
      let tombs = [];
      if (DB.daftarEventDihapus) {
        try { tombs = await DB.daftarEventDihapus(); } catch (e) { console.warn('Tarik tombstone server gagal:', e.message); }
      }
      const tombKeys = new Set();
      (Array.isArray(tombs) ? tombs : []).forEach((t) => {
        if (t && t.nama) tombKeys.add(evKunci(cabangEvent(t.cabang), t.nama));
      });
      /* Pameran dianggap terhapus bila:
         • ada di daftar hapusan lokal, atau
         • server mencatat hapusan judul itu di cabang yang sama, atau
         • server mencatat hapusan agenda global untuk judul itu, atau
         • pameran lokal belum punya cabang dan judulnya dihapus di cabang mana pun
           (bentuk data lama sebelum ada cabang di perangkat). */
      const isTombstone = (ev) => {
        const kn = kunciAgenda(ev.nama);
        const cb = ev.cabang || '';
        if (dihapusLokal.has(kn) || dihapusLokal.has(evKunci(cb, kn))) return true;
        if (tombKeys.has(evKunci(cb, kn))) return true;
        if (tombKeys.has(evKunci(CABANG_GLOBAL, kn)) && (!cb || cb === CABANG_GLOBAL)) return true;
        if (!ev.cabang) {
          for (const key of tombKeys) if (key.split('::')[1] === kn) return true;
        }
        return false;
      };

      // Peta agenda server, dikunci per cabang + judul.
      const peta = new Map();
      (server || []).forEach((s) => {
        if (s && s.nama) peta.set(evKunci(cabangEvent(s.cabang), s.nama), s);
      });

      // 0. Buang agenda lokal yang sudah dihapus di server — JANGAN daftarkan ulang.
      for (let i = daftar.length - 1; i >= 0; i--) {
        if (isTombstone(daftar[i])) {
          const ev = daftar[i];
          Store.hapusEvent(ev.id);
          try { Sync.buangEvent(ev.id); } catch (e) { console.warn(e); }
          if (S.evtId === ev.id) { S.evtId = null; }
          daftar.splice(i, 1);
          berubah = true;
        }
      }

      // 1. Agenda yang HANYA ada di perangkat ini dan milik cabang ini → daftarkan
      //    ke server. Agenda yang ditarik dari server tidak pernah didaftarkan ulang,
      //    jadi agenda cabang lain tidak bisa berubah menjadi agenda cabang ini.
      for (const ev of daftar) {
        if (!milikSaya(ev)) continue;
        // Agenda milik cabang lain (atau pembuat berbeda) tidak boleh didaftarkan
        // ulang ke cabang pengguna ini — itu sebab duplikasi lintas cabang.
        const milikCabangIni = !ev.cabang || ev.cabang === saya || ev.cabang === cabangSayaNorm;
        const milikPembuatIni = !ev.pembuat || ev.pembuat === emailSaya;
        if (!milikCabangIni || !milikPembuatIni) continue;
        const k = evKunci(ev.cabang, ev.nama);
        if (peta.has(k) || isTombstone(ev)) continue;
        try {
          const r = await DB.gabungEvent({ event: ev.nama, tgl: ev.tglMulai, tglSelesai: ev.tglSelesai });
          if (r && r.tglMulai) peta.set(k, r);
        } catch (err) {
          console.warn('Daftarkan agenda ke server gagal:', err.message);
        }
      }

      // 2. Agenda dari server → tambahkan (atau perbarui) di perangkat ini.
      //    Agenda cabang lain tetap tampil, tetapi ditandai hanya baca.
      peta.forEach((s, k) => {
        const cb = cabangEvent(s.cabang);
        if (isTombstone({ nama: s.nama, cabang: cb })) return;
        const mulai = s.tglMulai;
        const selesai = s.tglSelesai || s.tglMulai;
        const label = labelRentang(mulai, selesai);
        // Agenda global (cb kosong) juga hanya baca bagi pengguna cabang.
        const baca = cb !== saya && !sayaSuper();
        const ada = daftar.find((ev) => evKunci(ev.cabang, ev.nama) === k);
        if (!ada) {
          daftar.push({
            id: Store.uid(), nama: s.nama || k, tanggal: label,
            tglMulai: mulai, tglSelesai: selesai, catatan: '',
            dibuat: s.dibuat || new Date().toISOString(), selesai: null, dariServer: true,
            cabang: cb, hanyaBaca: baca,
          });
          berubah = true;
        } else if (ada.tglMulai !== mulai || ada.tglSelesai !== selesai || ada.tanggal !== label
                   || (ada.cabang || undefined) !== cb || !!ada.hanyaBaca !== baca) {
          ada.tglMulai = mulai;
          ada.tglSelesai = selesai;
          ada.tanggal = label;
          ada.cabang = cb;
          ada.hanyaBaca = baca;
          berubah = true;
        }
      });

      // 3. Agenda cabang lain yang sudah tidak ada di server → buang dari perangkat.
      for (let i = daftar.length - 1; i >= 0; i--) {
        const ev = daftar[i];
        if (ev.dariServer && !peta.has(evKunci(ev.cabang, ev.nama))) {
          Store.hapusEvent(ev.id);
          try { Sync.buangEvent(ev.id); } catch (e) { console.warn(e); }
          if (S.evtId === ev.id) { S.evtId = null; }
          daftar.splice(i, 1);
          berubah = true;
        }
      }

      // 4. Buang duplikat (cabang + judul sama): pertahankan yang lokal (bukan dari server)
      //    agar data perangkat tetap bisa diubah; sisanya dihapus dari perangkat.
      const hitung = new Map();
      daftar.forEach((ev) => {
        const k = evKunci(ev.cabang, ev.nama);
        hitung.set(k, (hitung.get(k) || 0) + 1);
      });
      for (let i = daftar.length - 1; i >= 0; i--) {
        const ev = daftar[i];
        const k = evKunci(ev.cabang, ev.nama);
        if ((hitung.get(k) || 0) <= 1) continue;
        const adaLokal = daftar.some((x) => x !== ev && evKunci(x.cabang, x.nama) === k && !x.dariServer);
        if (ev.dariServer && adaLokal) {
          Store.hapusEvent(ev.id);
          try { Sync.buangEvent(ev.id); } catch (e) { console.warn(e); }
          if (S.evtId === ev.id) { S.evtId = null; }
          daftar.splice(i, 1);
          hitung.set(k, hitung.get(k) - 1);
          berubah = true;
        }
      }
      const terlihat = new Set();
      for (let i = 0; i < daftar.length; ) {
        const k = evKunci(daftar[i].cabang, daftar[i].nama);
        if (terlihat.has(k)) {
          const ev = daftar[i];
          Store.hapusEvent(ev.id);
          try { Sync.buangEvent(ev.id); } catch (e) { console.warn(e); }
          if (S.evtId === ev.id) { S.evtId = null; }
          daftar.splice(i, 1);
          berubah = true;
          continue;
        }
        terlihat.add(k);
        i++;
      }

      if (berubah) {
        Store.setEvents(daftar);
        renderHome();
        const aktif = Store.getActiveEvent();
        if (aktif && $('homeEventInfo')) $('homeEventInfo').textContent = aktif.nama + ' · ' + aktif.tanggal;
        if (!diam) toast('Daftar pameran diselaraskan', 'ok');
      }
      return true;
    } catch (err) {
      console.warn('Sinkron daftar pameran gagal:', err.message);
      return false;
    } finally {
      sinkronEventJalan = false;
    }
  }
  App.sinkronDaftarEvent = sinkronDaftarEvent;

  window.bukaEvent = function (id) {
    Store.setActiveId(id);
    S.evtId = id;
    const ev = Store.getActiveEvent();
    $('homeEventInfo').textContent = ev ? ev.nama + ' · ' + ev.tanggal : '';
    renderHome();
    goScreen('persiapan');
    if (ev && !ev.hanyaBaca) gabungEventServer(ev);   // best-effort: samakan periode
  };



  window.hapusEvent = function (id) {
    if (!App.isAdmin()) { toast('Hanya Admin yang dapat menghapus pameran', 'error'); return; }
    const ev = Store.getEvents().find((e) => e.id === id);
    if (!ev) return;
    showModalBox('Hapus pameran?', `<p>“${esc(ev.nama)}” beserta seluruh datanya akan dihapus permanen.</p>`,
      `<div class="btn-row">
        <button class="btn btn-secondary" onclick="tutupModal()">Batal</button>
        <button class="btn btn-danger" onclick="konfirmasiHapusEvent('${id}')">Hapus</button>
      </div>`);
  };

  window.konfirmasiHapusEvent = async function (id) {
    if (!App.isAdmin()) { tutupModal(); toast('Hanya Admin yang dapat menghapus pameran', 'error'); return; }
    const evHapus = Store.getEvents().find((e) => e.id === id);
    if (!evHapus) { Store.hapusEvent(id); try { Sync.buangEvent(id); } catch (e) { console.warn(e); } if (S.evtId === id) { S.evtId = null; const info = $('homeEventInfo'); if (info) info.textContent = ''; } renderHome(); tutupModal(); toast('Pameran dihapus', 'ok'); return; }
    // Panggil RPC server dulu (hapusEvent) sebelum purge lokal mutlak
    let serverOk = false;
    let serverErr = '';
    try {
      // Jika DB.hapusEvent ada (schema baru sudah dijalankan), gunakan RPC
      await DB.hapusEvent({ event: evHapus.nama, cabang: evHapus.cabang || undefined });
      serverOk = true;
    } catch (err) {
      serverErr = err.message || '';
      // Jika tombstone/terdahulu di server atau offline/schema belum diperbarui,
      // tetap lakukan purge lokal dengan tombstone lokal untuk keamanan perangkat ini.
      if (/sudah dihapus|tidak ditemukan|tidak memiliki/.test(serverErr)) {
        // Sudah mutlak di server → jalur purge lokal saja
        serverOk = true;
      }
    }
    // Jalur purge lokal (akan tetap berjalan, baik server sukses maupun fallback lokal)
    if (serverOk) {
      Store.hapusEvent(evHapus.id);
      try { Sync.buangEvent(evHapus.id); } catch (e) { console.warn(e); }
      if (S.evtId === evHapus.id) { S.evtId = null; const info = $('homeEventInfo'); if (info) info.textContent = ''; }
      renderHome();
      if (serverOk && !/gagal/.test(serverErr.toLowerCase())) {
        toast('Pameran dihapus', 'ok');
      } else {
        toast('Pameran dihapus di perangkat ini. Gagal server: ' + serverErr, 'error');
      }
    } else {
      // fallback: hanya purge lokal, beri tahu user status
      Store.hapusEvent(evHapus.id);
      try { Sync.buangEvent(evHapus.id); } catch (e) { console.warn(e); }
      if (S.evtId === evHapus.id) { S.evtId = null; const info = $('homeEventInfo'); if (info) info.textContent = ''; }
      renderHome();
      toast('Pameran dihapus di perangkat ini. Jalankan ulang schema.sql di Supabase asli untuk menghapus mutlak di server.', 'error');
    }
    tutupModal();
  };

  window.selesaiEvent = function (id) {
    const ev = Store.getEvents().find((e) => e.id === id);
    if (!ev) return;
    if (ev.hanyaBaca) { toast('Pameran cabang lain — hanya bisa dilihat', 'error'); return; }
    // Gunakan undefined agar properti dihilangkan saat JSON.stringify (lebih bersih dari null)
    Store.updateEvent(id, { selesai: ev.selesai ? undefined : new Date().toISOString() });
    renderHome();
    toast(ev.selesai ? 'Dibuka kembali' : 'Ditandai selesai', 'ok');
  };


  App.renderHome = renderHome;
})(window.App = window.App || {});
