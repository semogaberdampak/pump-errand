'use strict';
/* Tes smoke aplikasi nyata: memuat index.html + semua skrip (core, audio,
   auth, home, persiapan, pameran, penginputan, admin, bootstrap) di jsdom,
   lalu menjalankan alur utama kasir: buat pameran → produk → transaksi.

   Tujuan: pemecahan js/app.js menjadi beberapa modul tidak memutus
   pemanggilan lintas modul, bukan sekadar lolos `node --check`.
   jsdom tidak punya IndexedDB/AudioContext/jaringan — Store memakai
   localStorage dan modul audio harus tetap jalan tanpa Web Audio. */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');

function daftarSkrip(html) {
  const hasil = [];
  const re = /<script[^>]*\ssrc="([^"]+)"[^>]*><\/script>/g;
  let m;
  while ((m = re.exec(html))) hasil.push(m[1]);
  return hasil;
}

const jendelaTerbuka = [];

async function boot(opsi = {}) {
  // Skrip dijalankan manual (bukan oleh jsdom) supaya urutannya persis index.html
  const dom = new JSDOM(HTML.replace(/<script[\s\S]*?<\/script>/g, ''), {
    url: 'https://pameran.test/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const w = dom.window;
  w.scrollTo = () => {};
  w.confirm = () => true;
  w.alert = () => {};
  // Tanpa jaringan: setiap permintaan ke Supabase dianggap gagal (offline)
  w.fetch = () => Promise.reject(new Error('offline (tes)'));
  if (opsi.AudioContext) w.AudioContext = opsi.AudioContext;
  if (opsi.vibrate) {
    try { w.navigator.vibrate = opsi.vibrate; } catch (e) { /* jsdom mengunci navigator */ }
  }

  for (const src of daftarSkrip(HTML)) {
    const berkas = path.join(ROOT, src);
    w.eval(fs.readFileSync(berkas, 'utf8') + '\n//# sourceURL=' + src);
  }

  // Tunggu DOMContentLoaded (bootstrap menunggu Store.siap sebelum render)
  await new Promise((r) => setTimeout(r, 150));
  if (!w.document.getElementById('scr-login').classList.contains('active')) {
    w.document.dispatchEvent(new w.Event('DOMContentLoaded'));
    await new Promise((r) => setTimeout(r, 150));
  }
  jendelaTerbuka.push(w);
  return w;
}

// Tutup jendela jsdom: menghentikan setInterval (idle timer, sinkron otomatis)
// agar proses tes tidak menggantung.
test.afterEach(() => {
  for (const w of jendelaTerbuka.splice(0)) {
    try { w.close(); } catch (e) { /* abaikan */ }
  }
});

test('modul app termuat dan aplikasi siap di layar login', async () => {
  const w = await boot();
  assert.ok(w.App, 'objek App ada');
  for (const nama of ['Store', 'Sync', 'DB', 'Scanner']) assert.ok(w[nama], nama + ' termuat');
  // Semua modul sudah menempelkan fungsinya ke App
  for (const fn of ['renderHome', 'renderPersiapan', 'renderPameran', 'renderPenginputan',
    'syncProdukPameran', 'pulihSesi', 'tampilkanApp', 'isiDbUrl', 'pasangScanGun',
    'renderSyncBar', 'renderRiwayatTransaksi', 'muaiUsers']) {
    assert.strictEqual(typeof w.App[fn], 'function', 'App.' + fn + ' ada');
  }
  assert.strictEqual(w.App.state.evtId, null);
  assert.ok(w.document.getElementById('scr-login').classList.contains('active'), 'layar login aktif');
  // pulihSesi() merender beranda lewat App.renderHome (modul home dimuat setelah auth).
  // Daftar pameran berisi contoh bawaan Store, jadi tidak boleh kosong setelah boot.
  assert.ok(w.document.getElementById('homeEventList').innerHTML.trim().length > 0, 'beranda terender setelah boot');

  // Setiap handler onclick di index.html harus tetap tersedia di window setelah
  // app.js dipecah — inilah yang paling mudah rusak saat memindahkan fungsi.
  const handler = new Set();
  const reOnclick = /on(?:click|change|input|keydown)="([a-zA-Z_$][\w$]*)\s*\(/g;
  let m;
  while ((m = reOnclick.exec(HTML))) handler.add(m[1]);
  assert.ok(handler.size > 10, 'ada handler inline yang terbaca');
  const kataKunci = new Set(['if', 'for', 'while', 'switch', 'return', 'event']);
  const hilang = [...handler].filter((nama) => !kataKunci.has(nama) && typeof w[nama] !== 'function');
  assert.deepStrictEqual(hilang, [], 'handler onclick tanpa fungsi global');
});

test('buat pameran → persiapan → transaksi tersimpan', async () => {
  const w = await boot();
  const { Store, App } = w;

  // 1. Buat agenda pameran hari ini
  w.buatEventBaru();
  w.document.getElementById('evNama').value = 'Pameran Uji';
  w.document.getElementById('evTanggal').value = Store.tglWIB();
  w.simpanEventBaru();
  const ev = Store.getActiveEvent();
  assert.ok(ev, 'pameran aktif dibuat');
  assert.strictEqual(App.state.evtId, ev.id);
  assert.strictEqual(ev.tglMulai, Store.tglWIB());
  assert.ok(w.document.getElementById('scr-persiapan').classList.contains('active'), 'masuk sesi Persiapan');

  // 2. Produk yang dibawa
  Store.setProdukPameran(ev.id, [
    { kode: 'LB0001', nama: 'Buku Uji', harga: 5000, jumlah: 10, kategori: 'KANISIUS' },
  ]);
  w.goScreen('pameran');
  assert.ok(w.document.getElementById('scr-pameran').classList.contains('active'), 'masuk sesi Pameran');

  // 3. Transaksi baru + scan kode
  await w.mulaiTransaksiBaru();
  assert.strictEqual(App.state.trxAktif, true, 'panel transaksi terbuka');
  assert.strictEqual(App.tambahDariKode('lb-0001'), true, 'kode produk dikenali');
  assert.strictEqual(App.state.keranjang.length, 1);
  assert.strictEqual(App.state.keranjang[0].qty, 1);
  App.tambahDariKode('LB0001');
  assert.strictEqual(App.state.keranjang[0].qty, 2, 'scan kode sama menambah qty');
  // Bilah total lengket muncul selama transaksi berjalan
  assert.notStrictEqual(w.document.getElementById('pmDock').style.display, 'none', 'bilah total tampil');

  // 4. Bayar non-tunai
  w.document.getElementById('pmMetode').value = 'QRIS';
  w.ubahMetode();
  w.simpanTransaksi();
  const trx = Store.getTransaksi(ev.id);
  assert.strictEqual(trx.length, 1);
  assert.strictEqual(trx[0].total, 10000);
  assert.strictEqual(trx[0].items[0].kode, 'LB0001');
  assert.strictEqual(App.state.keranjang.length, 0, 'keranjang dikosongkan setelah simpan'); // .length: larik lintas-realm jsdom
  assert.strictEqual(App.state.trxAktif, false);

  // 5. Sesi Penginputan memakai modul produk yang sama (produkEvent lintas modul)
  w.goScreen('penginputan');
  assert.ok(w.document.getElementById('scr-penginputan').classList.contains('active'), 'masuk sesi Penginputan');
  // Rekap Akhir harus jadi kartu pertama pada tab Penginputan.
  const judulPertama = w.document.querySelector('#scr-penginputan .screen-body .card .card-title');
  assert.strictEqual(judulPertama.textContent.trim(), 'Rekap Akhir', 'Rekap Akhir di urutan paling atas');
  w.tampilkanRekapTable();
  const rekap = w.document.getElementById('modalIsi').innerHTML;
  assert.ok(rekap.includes('LB0001'), 'rekap memuat produk yang dibawa');
  assert.ok(rekap.includes('Terjual'), 'rekap punya kolom penjualan');
});

test('pameran yang dibuat perangkat lain muncul di beranda perangkat ini', async () => {
  const w = await boot();
  const { Store, App } = w;
  w.DB.setSession({
    access: 'token-uji', refresh: 'refresh-uji', exp: Date.now() + 3600e3,
    user: { email: 'kasir@pos.id', nama: 'Kasir', cabang: 'Cabang A', role: 'USER' },
  });
  w.DB.daftarEvent = async () => ([
    { nama: 'Pameran Perangkat Lain', tglMulai: '2026-12-01', tglSelesai: '2026-12-03', dibuat: '2026-11-20T00:00:00Z' },
  ]);

  assert.strictEqual(await App.sinkronDaftarEvent(true), true);
  const ev = Store.getEvents().find((e) => e.nama === 'Pameran Perangkat Lain');
  assert.ok(ev, 'agenda dari server ditambahkan ke perangkat ini');
  assert.strictEqual(ev.tglMulai, '2026-12-01');
  assert.strictEqual(ev.tglSelesai, '2026-12-03');
  assert.strictEqual(ev.tanggal, '2026-12-01 s.d. 2026-12-03');
  assert.ok(w.document.getElementById('homeEventList').innerHTML.includes('Pameran Perangkat Lain'),
    'agenda tampil di beranda');

  // Tarik ulang tidak menggandakan agenda.
  await App.sinkronDaftarEvent(true);
  assert.strictEqual(Store.getEvents().filter((e) => e.nama === 'Pameran Perangkat Lain').length, 1);
});

test('scan kode tak dikenal ditolak tanpa mengubah keranjang', async () => {
  const w = await boot();
  const { Store, App } = w;
  w.buatEventBaru();
  w.document.getElementById('evNama').value = 'Pameran Gagal Scan';
  w.document.getElementById('evTanggal').value = Store.tglWIB();
  w.simpanEventBaru();
  const id = Store.getActiveEvent().id;
  Store.setProdukPameran(id, [{ kode: 'A1', nama: 'Produk A', harga: 1000, jumlah: 3 }]);
  await w.mulaiTransaksiBaru();
  assert.strictEqual(App.tambahDariKode('TIDAK-ADA'), false);
  assert.strictEqual(App.state.keranjang.length, 0);
});

test('scan sukses memicu nada + getar, kode asing memicu nada gagal', async () => {
  const nada = [];
  const getaran = [];

  class Gain {
    constructor() { this.gain = { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} }; }
    connect() {}
  }
  class Osc {
    constructor() { this.frequency = { setValueAtTime() {} }; }
    connect() {}
    start() { nada.push(this); }
    stop() {}
  }
  class AudioContextTiruan {
    constructor() { this.state = 'running'; this.currentTime = 0; this.destination = {}; }
    createOscillator() { return new Osc(); }
    createGain() { return new Gain(); }
    resume() { this.state = 'running'; return Promise.resolve(); }
  }

  const w = await boot({ AudioContext: AudioContextTiruan, vibrate: (pola) => getaran.push(pola) });
  const { Store, App } = w;

  w.buatEventBaru();
  w.document.getElementById('evNama').value = 'Pameran Bunyi';
  w.document.getElementById('evTanggal').value = Store.tglWIB();
  w.simpanEventBaru();
  Store.setProdukPameran(Store.getActiveEvent().id, [{ kode: 'A1', nama: 'Produk A', harga: 1000, jumlah: 5 }]);
  await w.mulaiTransaksiBaru();

  App.tambahDariKode('A1');
  assert.ok(nada.length > 0, 'nada diputar saat produk masuk keranjang');
  assert.strictEqual(App.suara.aktif(), true, 'AudioContext tiruan dibuat dan berjalan');
  assert.ok(getaran.length > 0, 'getar dipanggil');

  const sebelum = nada.length;
  assert.strictEqual(App.tambahDariKode('TIDAK-ADA'), false);
  assert.ok(nada.length > sebelum, 'nada gagal diputar untuk kode tak dikenal');
});

test('muat ulang: pameran aktif & daftar pulih tanpa galat', async () => {
  const w = await boot();
  const { Store, App } = w;

  w.buatEventBaru();
  w.document.getElementById('evNama').value = 'Pameran Pulih';
  w.document.getElementById('evTanggal').value = Store.tglWIB();
  w.simpanEventBaru();
  const id = Store.getActiveEvent().id;

  // Simulasikan refresh: state di memori kosong, lalu pulihSesi() dijalankan lagi.
  App.state.evtId = null;
  w.document.getElementById('homeEventList').innerHTML = '';
  assert.doesNotThrow(() => w.App.pulihSesi(), 'pulihSesi tidak boleh melempar galat');
  assert.strictEqual(App.state.evtId, id, 'pameran aktif dipulihkan');
  assert.ok(w.document.getElementById('homeEventList').innerHTML.includes('Pameran Pulih'),
    'daftar pameran tetap terender setelah refresh');
});

test('kamera scanner: mulai, jeda saat produk ditemukan, lanjut setelah modal', async () => {
  const w = await boot();
  const jejak = [];

  class QrTiruan {
    constructor(id) { this.id = id; QrTiruan.terakhir = this; jejak.push('baru'); }
    start(cam, opsi, cb) { this.cb = cb; jejak.push('mulai'); return Promise.resolve(); }
    stop() { jejak.push('berhenti'); return Promise.resolve(); }
    clear() { jejak.push('bersih'); }
    pause(v) { jejak.push(v ? 'jeda-video' : 'jeda'); }
    resume() { jejak.push('lanjut'); }
  }
  w.Html5Qrcode = QrTiruan;

  let ditemukan = 0;
  await w.Scanner.buka({ onKode: () => { ditemukan += 1; return true; } });
  assert.ok(jejak.includes('mulai'), 'kamera mulai tanpa ReferenceError');

  // Satu frame bisa salah baca barcode 1D (karakter hilang) → belum diproses.
  QrTiruan.terakhir.cb('KODE-');
  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(ditemukan, 0, 'pembacaan satu frame belum diteruskan');

  // Dua frame berurutan membaca teks yang sama → kode stabil, onKode menahan.
  QrTiruan.terakhir.cb('KODE-1');
  QrTiruan.terakhir.cb('KODE-1');
  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(ditemukan, 1, 'kode diteruskan ke pemanggil setelah stabil');
  assert.ok(jejak.includes('jeda-video'), 'kamera dijeda saat produk ditemukan');

  // Modal hasil temuan ditutup → kamera lanjut memindai.
  w.tutupModal();
  assert.ok(jejak.includes('lanjut'), 'kamera lanjut setelah produk diinput');

  await w.Scanner.tutup();
  assert.ok(jejak.includes('berhenti'), 'kamera berhenti saat scanner ditutup');
});

test('scanner: format 1D aktif dan kamera minta resolusi tinggi', async () => {
  const w = await boot();
  let cfg = null;
  let cam = null;
  let pindai = null;

  class QrTiruan {
    constructor(id, c) { cfg = c; }
    start(c, o, cb) { cam = c; pindai = o; return Promise.resolve(); }
    stop() { return Promise.resolve(); }
    clear() {}
    pause() {}
    resume() {}
  }
  w.Html5Qrcode = QrTiruan;
  // Vendor hanya dimuat saat scanner dipakai; di jsdom enum ini tidak ada,
  // jadi tiru nilai enum resmi html5-qrcode.
  w.Html5QrcodeSupportedFormats = {
    QR_CODE: 0, CODABAR: 2, CODE_39: 3, CODE_93: 4, CODE_128: 5, ITF: 8,
    EAN_13: 9, EAN_8: 10, UPC_A: 14, UPC_E: 15, UPC_EAN_EXTENSION: 16,
  };

  // Simulasikan track kamera: video ditaruh sebelum scanner dibuka agar
  // paskanFokus() menemukannya setelah qr.start() selesai.
  const track = {
    dipanggil: null,
    getCapabilities: () => ({ focusMode: ['continuous', 'single-shot'] }),
    getSettings: () => ({ focusMode: 'continuous' }),
    applyConstraints: (c) => { track.dipanggil = c; return Promise.resolve(); },
  };
  const video = w.document.createElement('video');
  Object.defineProperty(video, 'srcObject', { value: { getVideoTracks: () => [track] }, writable: true });
  w.document.getElementById('scanReader').appendChild(video);

  await w.Scanner.buka({ onKode: () => false });
  const fmt = w.Html5QrcodeSupportedFormats;
  for (const nama of ['QR_CODE', 'EAN_13', 'EAN_8', 'UPC_A', 'CODE_128', 'CODE_39']) {
    assert.ok(cfg.formatsToSupport.includes(fmt[nama]), 'format ' + nama + ' diminta');
  }
  // Objek kamera hanya boleh 1 kunci; resolusi lewat videoConstraints.
  assert.deepStrictEqual(Object.keys(cam), ['facingMode']);
  assert.strictEqual(cam.facingMode, 'environment');
  // Dua decoder (BarcodeDetector bawaan + ZXing) harus aktif bergantian:
  // label Code 128 hanya terbaca detektor bawaan, QR/EAN-13 oleh keduanya.
  assert.strictEqual(cfg.experimentalFeatures.useBarCodeDetectorIfSupported, true,
    'detector bawaan browser tetap dipakai bersama ZXing');
  assert.strictEqual(pindai.disableFlip, true, 'frame cermin tidak dipindai');
  assert.strictEqual(pindai.videoConstraints.width.ideal, 1920, 'kamera minta resolusi tinggi untuk 1D');
  assert.strictEqual(pindai.videoConstraints.facingMode, 'environment');
  assert.strictEqual(pindai.videoConstraints.advanced[0].focusMode, 'continuous',
    'autofokus kontinu diminta lewat advanced (best-effort)');
  assert.strictEqual(pindai.videoConstraints.aspectRatio.ideal, 16 / 9,
    'kamera diminta bingkai mendatar agar overlay tidak setinggi layar');
  assert.strictEqual(pindai.qrbox, undefined,
    'tanpa qrbox: seluruh frame dipindai karena video dipotong CSS');
  // Fokus kontinu juga diminta langsung ke track kamera, karena banyak
  // perangkat mengabaikan advanced pada getUserMedia.
  assert.strictEqual(track.dipanggil && track.dipanggil.advanced[0].focusMode, 'continuous',
    'track kamera diminta fokus kontinu');

  await w.Scanner.tutup();
});

test('vendor scanner: TRY_HARDER ZXing tetap menyala', () => {
  const vendor = fs.readFileSync(path.join(ROOT, 'vendor', 'html5-qrcode.min.js'), 'utf8');
  assert.match(vendor, /DecodeHintType\.TRY_HARDER,!0\)/,
    'tambalan TRY_HARDER hilang — barcode 1D akan sering gagal terbaca');
});

test('master butuh internet: tanpa koneksi tampil galat + tombol coba lagi', async () => {
  const w = await boot();
  const { Store } = w;

  // Sesi berlaku; fetch di jsdom selalu gagal → galat jaringan.
  w.DB.setSession({ access: 'token-uji', refresh: 'refresh-uji', exp: Date.now() + 3600e3 });
  await new Promise((r) => setTimeout(r, 20)); // biarkan sinkron awal selesai

  w.buatEventBaru();
  w.document.getElementById('evNama').value = 'Pameran Online';
  w.document.getElementById('evTanggal').value = Store.tglWIB();
  w.simpanEventBaru();

  // Data lama di perangkat tidak boleh dipakai: aplikasi tidak punya mode offline.
  Store.setProducts([{ kode: 'BK-001', nama: 'Buku Lama', harga: 70000 }]);

  const inp = w.document.getElementById('pspCariMaster');
  inp.value = 'BK-001';
  await w.cariMasterManual();
  await new Promise((r) => setTimeout(r, 20));

  assert.strictEqual(w.document.getElementById('modalJudul').textContent, 'Gagal membaca master produk');
  assert.match(w.document.getElementById('modalIsi').innerHTML, /butuh koneksi internet/);
  assert.doesNotMatch(w.document.getElementById('modalIsi').innerHTML, /Buku Lama/,
    'produk dari cache perangkat tidak ditampilkan');
  assert.match(w.document.getElementById('modalKaki').innerHTML, /Coba lagi/,
    'pengguna bisa mencoba lagi setelah tersambung');
});

test('potongan kode 6 digit: beberapa produk → modal pilihan, lalu modal jumlah', async () => {
  const w = await boot();
  const { Store } = w;
  w.DB.setSession({ access: 'token-uji', refresh: 'refresh-uji', exp: Date.now() + 3600e3 });
  await new Promise((r) => setTimeout(r, 20));

  w.buatEventBaru();
  w.document.getElementById('evNama').value = 'Pameran Kode Lama';
  w.document.getElementById('evTanggal').value = Store.tglWIB();
  w.simpanEventBaru();

  // Database mengembalikan dua produk yang berakhiran potongan 6 digit sama.
  w.DB.cariMaster = async () => ({
    exact: null, total: 2, potongan: '001045',
    hasil: [
      { kode: '1023001045', nama: 'Produk Fragmen A', harga: 12000 },
      { kode: '1123001045', nama: 'Produk Fragmen B', harga: 15000 },
    ],
  });

  const inp = w.document.getElementById('pspCariMaster');
  inp.value = '001045';
  await w.cariMasterManual();

  assert.strictEqual(w.document.getElementById('modalJudul').textContent, 'Pilih produk');
  const isi = w.document.getElementById('modalIsi').innerHTML;
  assert.match(isi, /Potongan kode/, 'pengguna tahu ini potongan kode');
  assert.match(isi, /Produk Fragmen A/);
  assert.match(isi, /Produk Fragmen B/);

  // Pengguna memilih satu produk → modal jumlah memakai produk pilihan itu.
  w.pilihDariMaster('1123001045');
  assert.match(w.document.getElementById('modalIsi').innerHTML, /Ditemukan dari potongan kode/);
  assert.strictEqual(w.document.getElementById('ppKode').value, '1123001045');
  assert.strictEqual(w.document.getElementById('ppNama').value, 'Produk Fragmen B');
});

test('realtime: aman tanpa sesi / koneksi dan tidak mengganggu sinkron berkala', async () => {
  const w = await boot();
  assert.ok(w.Realtime, 'modul realtime termuat');
  assert.strictEqual(w.Realtime.tersambung(), false);
  assert.strictEqual(w.Realtime.mulai(), false, 'tanpa sesi tidak mencoba menyambung');
  assert.strictEqual(w.Realtime.kirim('agenda'), false, 'tanpa koneksi, kirim mengembalikan false');
  let dipanggil = 0;
  w.Realtime.onUbah(() => { dipanggil += 1; });
  assert.doesNotThrow(() => w.Realtime.hentikan());
  assert.strictEqual(dipanggil, 0, 'listener hanya dipanggil saat ada ping masuk');
});

test('modul audio tetap aman tanpa Web Audio (fungsi tidak melempar galat)', async () => {
  const w = await boot();
  assert.ok(w.App.suara, 'App.suara tersedia');
  for (const jenis of ['ok', 'stok', 'gagal', 'klik']) {
    assert.doesNotThrow(() => w.App.suara.mainkan(jenis));
  }
  assert.doesNotThrow(() => w.App.suara.bangunkan());
  assert.strictEqual(w.App.suara.aktif(), false, 'tanpa AudioContext dianggap tidak aktif');
});
test('diskon FIX: checklist aktif → semua item + transaksi berikutnya otomatis diskon; lepas → kembali manual', async () => {
  const w = await boot();
  const { Store, App } = w;
  w.buatEventBaru();
  w.document.getElementById('evNama').value = 'Pameran Diskon FIX';
  w.document.getElementById('evTanggal').value = Store.tglWIB();
  w.simpanEventBaru();
  const ev = Store.getActiveEvent();
  Store.setProdukPameran(ev.id, [
    { kode: 'DF01', nama: 'Buku DF Satu', harga: 10000, jumlah: 10 },
    { kode: 'DF02', nama: 'Buku DF Dua', harga: 5000, jumlah: 10 },
  ]);
  await w.mulaiTransaksiBaru();
  // Tetapkan diskon FIX 20% lalu centang checklist.
  w.ubahDiskonFixNilai('20');
  w.ubahDiskonFix(true);
  assert.strictEqual(w.document.getElementById('pmDiskonFixCek').checked, true, 'checklist terisi');
  assert.strictEqual(Store.getDiskonFix(ev.id).aktif, true);
  // Semua jalur tambah item memakai diskon FIX: scan kode dan tambah manual.
  App.tambahDariKode('DF01');
  assert.strictEqual(App.state.keranjang[0].diskonTipe, 'PERSEN');
  assert.strictEqual(App.state.keranjang[0].diskonNilai, 20);
  w.pilihKode('DF02');
  w.tambahKeKeranjang();
  assert.strictEqual(App.state.keranjang.length, 2);
  assert.strictEqual(App.state.keranjang[1].diskonNilai, 20);
  assert.strictEqual(w.document.getElementById('pmTotRp').textContent, 'Rp 12.000', 'total sesudah diskon 20%');
  assert.strictEqual(w.document.getElementById('pmDiskonRp').textContent, '− Rp 3.000');
  // Simpan transaksi; checklist tetap terisi untuk transaksi selanjutnya.
  w.document.getElementById('pmMetode').value = 'QRIS';
  w.ubahMetode();
  w.simpanTransaksi();
  assert.strictEqual(App.state.trxAktif, false);
  await w.mulaiTransaksiBaru();
  assert.strictEqual(w.document.getElementById('pmDiskonFixCek').checked, true, 'checklist tetap terisi pada transaksi baru');
  App.tambahDariKode('DF01');
  assert.strictEqual(App.state.keranjang[0].diskonNilai, 20, 'transaksi berikutnya otomatis diskon 20%');
  assert.strictEqual(w.document.getElementById('pmTotRp').textContent, 'Rp 8.000');
  // Lepas checklist → diskon keranjang kembali 0 (manual lagi).
  w.ubahDiskonFix(false);
  assert.strictEqual(App.state.keranjang[0].diskonNilai, 0);
  assert.strictEqual(w.document.getElementById('pmTotRp').textContent, 'Rp 10.000');
  assert.strictEqual(Store.getDiskonFix(ev.id).aktif, false);
});

test('modal keranjang: tambah manual membuka pop-up, scan tidak, simpan menutup', async () => {
  const w = await boot();
  const { Store, App } = w;
  const d = w.document;
  // id lama masih persis satu (tidak duplikat saat dipindah ke modal)
  for (const id of ['pmKeranjang','pmTotItem','pmSubtotal','pmDiskonRow','pmDiskonRp','pmTotRp','pmBayarRow','pmMetode','pmTunai','pmKembalian'])
    assert.strictEqual(d.querySelectorAll('#'+id).length, 1, 'id tunggal: '+id);
  const modal = d.getElementById('modalKeranjang');
  assert.ok(modal, 'modalKeranjang ada');
  assert.strictEqual(modal.parentElement, d.body, 'modal di level body agar halaman belakang diam');

  w.buatEventBaru();
  d.getElementById('evNama').value = 'Pameran Modal';
  d.getElementById('evTanggal').value = Store.tglWIB();
  w.simpanEventBaru();
  Store.setProdukPameran(Store.getActiveEvent().id, [{ kode:'M1', nama:'Buku Modal', harga:10000, jumlah:5 }]);
  await w.mulaiTransaksiBaru();

  // Jalur scan gun: item masuk tanpa membuka modal (pemindaian tetap cepat)
  App.tambahDariKode('M1');
  assert.strictEqual(App.state.keranjang.length, 1);
  assert.strictEqual(modal.classList.contains('open'), false, 'scan tidak membuka modal');
  assert.strictEqual(d.getElementById('pmBtnKeranjang').disabled, false, 'tombol ringkas aktif setelah ada isi');

  // Tombol ringkas membuka modal
  w.bukaModalKeranjang();
  assert.strictEqual(modal.classList.contains('open'), true);
  assert.strictEqual(d.body.classList.contains('keranjang-open'), true, 'body terkunci scroll');
  w.tutupModalKeranjang();
  assert.strictEqual(modal.classList.contains('open'), false);
  assert.strictEqual(d.body.classList.contains('keranjang-open'), false);
  assert.strictEqual(App.state.keranjang.length, 1, 'menutup modal tidak mengosongkan keranjang');

  // Klik "Tambah ke Keranjang" manual -> modal langsung terbuka
  w.pilihKode('M1');
  w.tambahKeKeranjang();
  assert.strictEqual(modal.classList.contains('open'), true, 'tambah manual membuka modal');
  assert.strictEqual(App.state.keranjang.length, 1, 'produk sama digabung qty-nya'); // qty jadi 2 pada item sama

  // Dock "Bayar" dengan tunai kosong membuka modal + tidak error
  d.getElementById('pmMetode').value = 'TUNAI'; d.getElementById('pmTunai').value = '';
  w.tutupModalKeranjang(); w.dockBayar();
  assert.strictEqual(modal.classList.contains('open'), true, 'dock bayar tunai kosong membuka modal');

  // Bayar dari dalam modal tetap jalan dan menutup modal
  d.getElementById('pmMetode').value = 'QRIS'; w.ubahMetode(); w.simpanTransaksi();
  assert.strictEqual(Store.getTransaksi(Store.getActiveEvent().id).length, 1);
  assert.strictEqual(modal.classList.contains('open'), false, 'modal tertutup setelah tersimpan');
});
