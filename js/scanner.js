/* ============================================================
   scanner.js — Overlay kamera untuk scan barcode / QR produk
   ------------------------------------------------------------
   Memakai html5-qrcode (vendor/html5-qrcode.min.js, tanpa CDN
   agar tetap jalan offline). Library 368 KB itu BARU dimuat saat
   scan pertama dibuka — tidak memperlambat pembukaan aplikasi.

   Catatan vendor: pada bundel ini DecodeHintType.TRY_HARDER diubah
   dari false → true (satu tempat, di shim ZXing) karena barcode 1D
   Code 128 di label produk sering gagal terbaca tanpa mode itu.
   Bila vendor diperbarui, tambal lagi baris tersebut.
   Autofokus: kamera HP kerap memulai stream dalam mode fokus tetap,
   sehingga barcode hanya tajam pada satu jarak. Kode ini meminta
   focusMode 'continuous' (best-effort) lalu mengawasi track dan
   memintanya ulang bila perangkat mengembalikan mode fokus lain.
   Kamera hanya jalan di HTTPS atau localhost. Selalu ada kolom
   ketik manual sebagai cadangan.

   Pemakaian:
     Scanner.buka({
       judul, petunjuk,
       onKode: async (teks, sumber) => { ...; return true|false; }
     });                       // sumber: 'kamera' | 'manual'
   Bila onKode mengembalikan true, pemindaian ditahan sampai
   Scanner.lanjut() dipanggil (mis. saat modal ditutup).
   Selain itu pemindaian otomatis lanjut.
   ============================================================ */
(function (global) {
  'use strict';

  const DEBOUNCE_MS = 1500; // kode yang sama dalam jeda ini diabaikan
  const LIB_SRC = 'vendor/html5-qrcode.min.js';
  let muatJanji = null;
  let aktif = false;
  let sibuk = false;
  let onKode = null;
  let onTutup = null;
  let kodeTerakhir = '';
  let waktuTerakhir = 0;
  let qr = null;          // instance Html5Qrcode (mulai saat overlay dibuka)
  let tertahan = false;   // kamera dijeda sementara saat produk ditemukan
  let kandidat = '';      // teks yang sedang diverifikasi dari kamera
  let kandidatHit = 0;    // berapa frame berurutan membaca teks yang sama
  let jamFokus = null;    // pengawas autofokus (dimatikan saat kamera ditutup)

  const $ = (id) => document.getElementById(id);

  function pesan(teks) { const el = $('scanPesan'); if (el) el.textContent = teks || ''; }

  // Muat library scanner sekali saja, saat benar-benar dipakai.
  // Resolve true bila Html5Qrcode siap, false bila gagal (offline & belum
  // pernah ter-cache). Kegagalan tidak diingat agar bisa dicoba lagi.
  function muatLibrary() {
    if (typeof global.Html5Qrcode !== 'undefined') return Promise.resolve(true);
    if (muatJanji) return muatJanji;
    muatJanji = new Promise((selesai) => {
      const s = document.createElement('script');
      s.src = LIB_SRC;
      s.async = true;
      s.onload = () => selesai(typeof global.Html5Qrcode !== 'undefined');
      s.onerror = () => { muatJanji = null; selesai(false); };
      document.head.appendChild(s);
    });
    return muatJanji;
  }

  async function terima(teks, sumber) {
    teks = String(teks || '').trim();
    if (!aktif || !teks || sibuk || !onKode) return;
    if (sumber === 'kamera') {
      // Satu frame bisa salah baca — barcode 1D paling rawan: karakter bisa
      // hilang (mis. 1023001045 terbaca 10230045) atau tertukar. Kode baru
      // diproses setelah 2 frame berurutan membaca teks yang sama.
      if (teks === kandidat) kandidatHit += 1;
      else { kandidat = teks; kandidatHit = 1; }
      if (kandidatHit < 2) return;   // tampilkan & proses hanya bila sudah stabil
    }
    const kini = Date.now();
    if (teks === kodeTerakhir && kini - waktuTerakhir < DEBOUNCE_MS) return;
    kodeTerakhir = teks;
    waktuTerakhir = kini;
    const info = $('scanTerakhir');
    if (info) info.textContent = 'Terbaca: ' + teks;
    sibuk = true;
    if (sumber === 'kamera') { try { navigator.vibrate && navigator.vibrate(60); } catch (e) { /* abaikan */ } }
    try {
      const tahan = await onKode(teks, sumber);
      if (tahan) jedakan();   // produk ditemukan → kamera berhenti sementara
      else sibuk = false;
    } catch (err) {
      sibuk = false;
      if (global.toast) global.toast((err && err.message) || 'Gagal memproses kode', 'error');
    }
  }

  // Autofokus kamera HP sering jatuh ke mode manual/tetap saat stream video
  // dimulai, sehingga barcode hanya tajam pada satu jarak tertentu. Minta
  // fokus kontinu ke track kamera, lalu awasi: bila perangkat mengembalikan
  // mode fokus ke selain 'continuous', minta lagi berkala.
  function trackKamera() {
    try {
      const video = document.querySelector('#scanReader video');
      const aliran = video && video.srcObject;
      return (aliran && aliran.getVideoTracks && aliran.getVideoTracks()[0]) || null;
    } catch (e) {
      return null;
    }
  }

  async function paskanFokus(track) {
    if (!track || !track.applyConstraints) return;
    try {
      const kemampuan = track.getCapabilities ? track.getCapabilities() : {};
      const mode = (kemampuan && kemampuan.focusMode) || [];
      if (mode.indexOf('continuous') >= 0) {
        await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
      } else if (mode.indexOf('auto') >= 0) {
        await track.applyConstraints({ advanced: [{ focusMode: 'auto' }] });
      }
    } catch (e) {
      /* perangkat tanpa kontrol fokus: biarkan kamera apa adanya */
    }
  }

  // Paksa ulang fokus hanya bila perangkat benar-benar melaporkan mode fokus
  // lain. Jangan memanggil applyConstraints terus-menerus tanpa perlu: setiap
  // permintaan fokus membuat kamera hunting (gambar sempat blur).
  function mulaiAwasiFokus() {
    hentikanAwasiFokus();
    jamFokus = setInterval(() => {
      if (!jamFokus) return;
      const track = trackKamera();
      if (!track || !track.getSettings) return;
      const kini = track.getSettings().focusMode;
      if (kini && kini !== 'continuous' && kini !== 'auto') paskanFokus(track);
    }, 2500);
  }

  function hentikanAwasiFokus() {
    if (jamFokus) { clearInterval(jamFokus); jamFokus = null; }
  }

  // Jeda kamera tanpa mematikannya: video berhenti sementara agar tidak
  // memindai produk lain saat pengguna mengisi hasil temuan.
  function jedakan() {
    if (!qr || tertahan) return;
    tertahan = true;
    try { qr.pause(true); } catch (e) { /* belum berjalan */ }
  }

  // Lanjutkan pemindaian setelah hasil temuan selesai diisi/ditutup.
  function lanjutkan() {
    if (!qr || !tertahan) return;
    tertahan = false;
    try { qr.resume(); } catch (e) { /* sudah berhenti */ }
  }

  async function buka(opsi) {
    opsi = opsi || {};
    onKode = opsi.onKode || null;
    onTutup = opsi.onTutup || null;
    sibuk = false;
    kodeTerakhir = '';
    waktuTerakhir = 0;
    tertahan = false;
    kandidat = '';
    kandidatHit = 0;
    aktif = true;
    $('scanJudul').textContent = opsi.judul || 'Scan produk';
    $('scanPetunjuk').textContent = opsi.petunjuk || '';
    $('scanManual').value = '';
    pesan('');
    $('scanTerakhir').textContent = '';
    $('scanOverlay').classList.add('open');
    $('scanOverlay').style.display = 'block';  // inline: tetap benar walau CSS lama masih ter-cache
    document.body.classList.add('scan-open');

    pesan('Menyiapkan kamera…');
    const siap = await muatLibrary();
    if (!aktif) return;                       // overlay sudah ditutup saat library dimuat
    if (!siap) {
      pesan('Kamera belum bisa dipakai (library scanner gagal dimuat). Gunakan kolom ketik di bawah.');
      return;
    }
    pesan('');
    try {
      // Bersihkan instance lama bila overlay dibuka ulang sebelum sempat ditutup
      if (qr) {
        const lama = qr; qr = null;
        try { await lama.stop(); } catch (e) { /* belum berjalan */ }
        try { lama.clear(); } catch (e) { /* abaikan */ }
      }
      const fmt = global.Html5QrcodeSupportedFormats;
      // Biarkan library memakai dua decoder secara bergantian: BarcodeDetector
      // bawaan Chrome dan ZXing. Label Code 128 di sini hanya terbaca oleh
      // detektor bawaan (ZXing murni gagal), sedangkan QR/EAN-13 lancar di
      // keduanya — jadi keduanya perlu aktif. Salah baca sesaat dari detektor
      // bawaan disaring oleh syarat 2 frame senada di terima().
      const cfg = { verbose: false, experimentalFeatures: { useBarCodeDetectorIfSupported: true } };
      if (fmt) {
        // Sertakan seluruh format 1D yang umum di barcode buku/produk,
        // bukan hanya QR. Format yang tidak dikenal library akan diabaikan.
        cfg.formatsToSupport = [fmt.QR_CODE, fmt.EAN_13, fmt.EAN_8, fmt.UPC_A, fmt.UPC_E,
                                fmt.UPC_EAN_EXTENSION, fmt.CODE_128, fmt.CODE_39, fmt.CODE_93,
                                fmt.CODABAR, fmt.ITF];
      }
      qr = new Html5Qrcode('scanReader', cfg);
      await qr.start(
        // Objek kamera HANYA boleh berisi satu kunci (facingMode/deviceId).
        // Resolusi kamera diletakkan di videoConstraints (argumen kedua),
        // kalau tidak html5-qrcode menolak: "should have exactly 1 key".
        { facingMode: 'environment' },
        {
          fps: 10,
          // Jangan pindai frame yang dibalik (mirror): barcode 1D pada label
          // putih tidak perlu dibalik, dan frame cermin hanya memperbesar
          // kemungkinan hasil baca ngawur sekaligus memakan waktu.
          disableFlip: true,
          // Resolusi lebih tinggi: barcode 1D (garis tipis) butuh ketajaman
          // lebih dari QR; kamera default 640×480 sering membuat garis kabur.
          // 1920×1080 memberi cukup piksel per garis walau barcode agak jauh.
          videoConstraints: {
            facingMode: 'environment',
            width: { ideal: 1920 },
            height: { ideal: 1080 },
            // Minta bingkai mendatar: kamera HP umumnya memberi video portrait
            // yang membuat area scanner setinggi layar. Bila diabaikan, CSS
            // overlay tetap membatasi tinggi videonya.
            aspectRatio: { ideal: 16 / 9 },
            // `advanced` bersifat best-effort: konstrain ini diabaikan bila
            // perangkat tidak mendukung, bukan menggagalkan kamera.
            advanced: [{ focusMode: 'continuous' }],
          },
          // Tanpa qrbox: seluruh frame dipindai. Kotak putih pemandu dilepas
          // karena area video kini dipotong (object-fit) agar overlay ringkas,
          // sehingga posisi kotak tidak lagi sepadan dengan frame yang dipindai.
          // Salah baca tetap disaring oleh syarat 2 frame senada di terima().
        },
        (teks) => { terima(teks, 'kamera'); },
        () => { /* frame tanpa kode: abaikan */ }
      );
      await paskanFokus(trackKamera());
      mulaiAwasiFokus();
    } catch (err) {
      qr = null;
      pesan('Kamera tidak bisa dibuka (' + ((err && err.message) || err) + '). Gunakan kolom ketik di bawah.');
    }
  }

  async function tutup() {
    aktif = false;
    hentikanAwasiFokus();
    sibuk = false;
    tertahan = false;
    onKode = null;
    const cb = onTutup;
    onTutup = null;
    if (cb) { try { cb(); } catch (e) { console.warn(e); } }
    const el = $('scanOverlay');
    if (el) { el.classList.remove('open'); el.style.display = 'none'; }
    document.body.classList.remove('scan-open');
    if (qr) {
      const q = qr;
      qr = null;
      try { await q.stop(); } catch (e) { /* belum berjalan */ }
      try { q.clear(); } catch (e) { /* abaikan */ }
    }
  }

  function lanjut() {
    if (!aktif) return;
    sibuk = false;
    lanjutkan();   // modal hasil temuan ditutup → kamera lanjut memindai
    // Sebagian kamera membekukan fokus saat pause/resume — minta fokus lagi.
    paskanFokus(trackKamera());
  }

  function kirimManual() {
    const inp = $('scanManual');
    const teks = (inp.value || '').trim();
    if (!teks) return;
    inp.value = '';
    kodeTerakhir = ''; // ketikan manual selalu diproses
    kandidat = '';
    kandidatHit = 0;
    terima(teks, 'manual');
  }

  global.Scanner = { buka, tutup, lanjut, kirimManual, sedangBuka: () => aktif };
})(window);
