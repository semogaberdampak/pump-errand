# Rencana dan hasil: agenda pameran lintas cabang

Status: **sudah dikerjakan** (skema versi 2).
`node uji-independen.mjs` → 13 lulus, 0 gagal.
`npm test` → 54 lulus, 0 gagal.

## Aturan yang dipakai sekarang

1. Semua pengguna cabang boleh **melihat** pameran, produk, dan transaksi
   semua cabang. Data cabang lain **hanya baca**: tanpa tombol ubah, hapus,
   atau transaksi.
2. Cabang pembuat punya **hak penuh** atas pamerannya sendiri: buat, ubah,
   hapus, tambah/hapus produk, catat transaksi.
3. Agenda global (`Semua cabang`) hanya superadmin yang boleh menghapus.
4. Judul yang sudah dihapus tidak bisa dipakai lagi, kecuali superadmin
   memulihkannya (`pulihkanEvent`).
5. Daftar hapusan boleh dibaca semua pengguna (cabang sendiri + hapusan
   global), dibatasi 200 baris terbaru.

## Bug yang ditemukan tes independen (sudah tertutup)

### Bug A — agenda yang dihapus muncul lagi di perangkat yang menghapus

Dulu perangkat menarik agenda dari server lalu mendaftarkannya ulang sebagai
agenda cabang, sehingga hapusan tidak pernah tuntas.

Sekarang: sinkron hanya mendaftarkan agenda yang **dibuat di perangkat itu**
(`!ev.dariServer`). Agenda dari server hanya ditampilkan. Agenda yang dihapus
di server dibuang dari perangkat (langkah 0 dan 3 di `sinkronDaftarEvent`).

### Bug B — agenda terhapus hidup lagi sebagai agenda cabang lain

Dulu perangkat kasir tidak bisa membaca hapusan (khusus Admin), lalu langkah 1
sinkron mendaftarkan ulang agenda lokal.

Sekarang: hapusan bisa dibaca semua pengguna, dan agenda yang sudah dihapus di
server tidak pernah didaftarkan ulang.

### Bug C — membuka agenda terhapus tidak memberi pesan

Ikut hilang bersama Bug B. Server juga menolak judul yang sudah dihapus, jadi
tidak ada jalan untuk menghidupkannya lagi.

## Perubahan berkas

- `supabase/schema.sql`: `f_daftar_event` (semua cabang), `f_daftar_dihapus`
  (semua pengguna, 200 baris), `f_gabung_event`/`f_event_row` (tolak judul
  terhapus di cabang itu atau global), `f_pulihkan_event` baru, dan `rpc_call`
  (aturan baca/tulis per cabang, aksi `versiSkema`).
- `js/app/home.js`: kunci agenda = cabang + judul, tanda `hanyaBaca`,
  tombol hanya untuk pameran sendiri, label cabang di beranda.
- `js/app/persiapan.js` + `index.html`: mode hanya baca (checklist dan tombol
  tambah produk disembunyikan), produk cabang lain bisa dibaca.
- `js/app/core.js`: `eventHanyaBaca()`.
- `js/app/pameran.js`: transaksi baru ditolak untuk pameran cabang lain.
- `js/supabase.js`: `pulihkanEvent`, `versiSkema`.
- `sw.js`: `CACHE` → `pameran-v26`.

## Urutan deploy

1. Jalankan `supabase/schema.sql` di Supabase → SQL Editor (server dulu).
2. Unggah frontend baru (`sw.js` sudah naik ke v26), lalu muat ulang.
3. Bila `versiSkema` bukan 2, server belum diperbarui.

## Catatan

- Admin cabang tidak lagi bisa menulis ke cabang lain lewat payload `cabang`.
  Cabang pada payload hanya dipakai untuk **membaca**.
- Saran yang belum dibuat: tampilan khusus di halaman Admin untuk memulihkan
  judul (fungsinya sudah ada di server, belum ada tombolnya).
