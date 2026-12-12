/* ============================================================
   app/auth.js — Login/logout, RBAC, pemulihan sesi, dan keluar
   otomatis setelah 1 jam tanpa aktivitas.
   ============================================================ */
(function (App) {
  'use strict';
  const S = App.state;
  // renderHome sengaja dipanggil lewat App: modul home dimuat setelah modul ini.
  const {
    $, toast, showModalBox, tutupModal, goScreen, SCREENS,
    K_AKTIF, K_LAYAR, K_PESAN, BATAS_IDLE_MS, PERINGATAN_MS,
  } = App;
  const { Store, DB, Sync } = window;

  /* ================= AUTH / RBAC (via Supabase) ================= */

  function tampilkanApp(user) {
    S.user = user;
    $('scr-login').classList.remove('active');
    // Add logged-in class to show navigation bar
    document.body.classList.add('logged-in');
    const navAdmin = $('navAdminBtn');
    if (navAdmin) navAdmin.style.display = (user.role === 'ADMIN' || user.role === 'SUPERADMIN' || user.superadmin) ? '' : 'none';
    const chip = $('admRoleChip');
    if (chip) chip.textContent = user.superadmin ? 'SUPERADMIN' : user.role;
    App.isiDbUrl();
    $('homeEventInfo').textContent = user.cabang + ' · ' + user.nama;
    goScreen('home');
    catatAktivitas();
    mulaiPemantauIdle();
    Sync.flush(); // kirim antrean yang tertinggal (mis. saat sesi sebelumnya habis / offline)
    if (window.Realtime) Realtime.mulai();   // sinyal perubahan antar perangkat
  }

  window.aksiLogin = async function (e) {
    e.preventDefault();
    const btn = $('btnLogin');
    btn.disabled = true; btn.textContent = 'Memeriksa…';
    try {
      const user = await DB.login($('loginEmail').value.trim(), $('loginPass').value);
      toast('Halo, ' + (user.nama || user.email));
      tampilkanApp(user);
    } catch (err) {
      toast('Login gagal: ' + err.message, 'error');
    } finally {
      btn.disabled = false; btn.textContent = 'Masuk';
    }
    return false;
  };

  window.keluarLogin = function () {
    try { localStorage.removeItem(K_AKTIF); localStorage.removeItem(K_LAYAR); } catch (e) { /* abaikan */ }
    if (window.Realtime) Realtime.hentikan();
    DB.logout();
    location.reload();
  };