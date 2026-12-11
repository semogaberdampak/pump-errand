/* ============================================================
   app.js — Bootstrap. Memuat modul sesi lebih dulu, lalu
   menyalakan aplikasi: tunggu penyimpanan siap, pulihkan sesi,
   pasang scan gun, shortcut papan tombol, dan sinkron otomatis.

   Urutan muat (index.html):
     core → audio → auth → home → persiapan → pameran →
     penginputan → admin → app.js
   ============================================================ */
(function (App) {
  'use strict';
  const { $, terapkanTheme, isiDbUrl, pulihSesi, tutupModal, toggleTheme } = App;
  const { Store, Sync } = window;

  document.addEventListener('DOMContentLoaded', async function () {
    // Sinkronkan posisi slider tema tanpa animasi
    terapkanTheme(document.documentElement.getAttribute('data-theme') === 'dark', false);
    isiDbUrl(); // URL proyek Supabase (dikunci di js/supabase.js) pada halaman Admin, hanya-baca

    // Data disimpan di IndexedDB: tunggu termuat ke memori sebelum layar dirender,
    // supaya pameran & transaksi tidak tampak kosong sesaat setelah aplikasi dibuka.
    if (Store.siap) { try { await Store.siap; } catch (e) { console.warn('Muat penyimpanan gagal:', e); } }

    pulihSesi(); // gate RBAC + auto logout + pulihkan pameran aktif & halaman terakhir

    // Selaraskan agenda yang sedang aktif dengan server: semua perangkat dengan
    // akun & cabang sama harus memakai satu pameran dan satu periode tanggal.
    if (App.state.evtId && App.gabungEventServer) App.gabungEventServer(Store.getActiveEvent(), true);

    if (App.pasangScanGun) App.pasangScanGun(); // scan gun (keyboard wedge) bekerja tanpa fokus ke kolom cari

    // Shortcut: "/" fokus ke kolom cari, Esc tutup modal, Ctrl+Shift+T tema, Ctrl+Shift+L logout
    document.addEventListener('keydown', function (e) {
      if (e.key === '/' && !/INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) {
        if (document.querySelector('#scr-pameran.active')) { e.preventDefault(); $('pmCari').focus(); }
      }
      if (e.key === 'Escape') {
        $('pmHasilCari').style.display = 'none';
        if (window.tutupModalKeranjang) window.tutupModalKeranjang();
        tutupModal();
      }
      if (e.ctrlKey && e.shiftKey && e.key === 'T') {
        e.preventDefault();
        toggleTheme();
      }
      if (e.ctrlKey && e.shiftKey && e.key === 'L') {
        e.preventDefault();
        window.keluarLogin();
      }
    });

    // Sinkron transaksi: render ulang saat antrean/data berubah; tarik data berkala saat layar Pameran terbuka
    Sync.onUbah(function () {
      if (App.renderSyncBar) App.renderSyncBar();
      if (document.querySelector('#scr-pameran.active') && App.state.evtId && App.renderRiwayatTransaksi) App.renderRiwayatTransaksi();
    });
    Sync.onTick = function () {
      if (document.querySelector('#scr-pameran.active')) return Sync.tarik(Store.getActiveEvent());
      // Di layar lain: segarkan daftar agenda agar pameran yang dibuat di
      // perangkat lain ikut muncul tanpa perlu muat ulang halaman.
      if (App.sinkronDaftarEvent) return App.sinkronDaftarEvent(true);
    };
    // Kembali ke aplikasi (layar dinyalakan / jendela difokuskan) → kirim
    // antrean lalu tarik transaksi terbaru dari perangkat lain.
    window.addEventListener('focus', function () {
      Sync.flush();
      if (App.sinkronDaftarEvent) App.sinkronDaftarEvent(true);
      if (Sync.onTick) Sync.onTick();
      if (window.Realtime) Realtime.mulai();
    });
    Sync.mulaiOtomatis();

    // Sinyal realtime: perangkat lain langsung menarik data begitu ada
    // perubahan (agenda, produk, atau transaksi). Bila realtime tidak
    // tersedia, sinkron berkala tetap berjalan seperti biasa.
    if (window.Realtime) {
      Realtime.onUbah(function (info) {
        const jenis = (info && info.jenis) || 'transaksi';
        if (jenis === 'agenda') {
          if (App.sinkronDaftarEvent) App.sinkronDaftarEvent(true);
          return;
        }
        const ev = Store.getActiveEvent();
        if (!ev) {
          if (App.sinkronDaftarEvent) App.sinkronDaftarEvent(true);
          return;
        }
        if (jenis === 'produk') {
          if (App.syncProdukPameran) App.syncProdukPameran(true);
          return;
        }
        Sync.tarik(ev);
      });
      Realtime.mulai();
    }

    // Klik luar modal menutup
    $('modalUmum').addEventListener('click', function (e) {
      if (e.target === this) tutupModal();
    });
    const modalKrj = $('modalKeranjang');
    if (modalKrj) modalKrj.addEventListener('click', function (e) {
      if (e.target === this && window.tutupModalKeranjang) window.tutupModalKeranjang();
    });
  });
})(window.App = window.App || {});
