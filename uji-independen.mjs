/* Uji independen — bukan bagian dari `npm test`.
   Tujuan: cek ulang aturan "semua cabang boleh melihat, cabang pemilik yang
   boleh mengubah" tanpa memakai helper tes repo. Perangkat tiruan: superadmin,
   cabang A (admin), cabang B (kasir).
   Server: PGlite + supabase/schema.sql. Klien: js/app/home.js asli di jsdom. */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { JSDOM } from 'jsdom';

const AKAR = path.dirname(new URL(import.meta.url).pathname);
const SCHEMA = fs.readFileSync(path.join(AKAR, 'supabase', 'schema.sql'), 'utf8')
  .replace(/^create extension if not exists pgcrypto.*$/m, '');
const HOME = fs.readFileSync(path.join(AKAR, 'js', 'app', 'home.js'), 'utf8');

const U_SUPER = '99999999-9999-4999-8999-999999999999';
const U_KA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const U_KB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const db = new PGlite();
const q = (sql, p = []) => db.query(sql, p);

async function jadi(uid) {
  await q(`select set_config('request.jwt.claims', $1, false)`,
    [uid ? JSON.stringify({ sub: uid, role: 'authenticated' }) : '']);
}
async function rpc(action, payload, uid) {
  await jadi(uid);
  const r = await q('select public.pameran_rpc_call($1::text, $2::jsonb) as r',
    [action, JSON.stringify(payload || {})]);
  return r.rows[0].r;
}
async function rpcGagal(action, payload, uid) {
  try { await rpc(action, payload, uid); } catch (e) { return String(e.message || e); }
  return '';
}

/* ---------- server ---------- */
await q(`do $$ begin
  if not exists (select 1 from pg_roles where rolname='anon') then create role anon; end if;
  if not exists (select 1 from pg_roles where rolname='authenticated') then create role authenticated; end if;
end $$;`);
await db.exec(`
  create schema auth;
  create table auth.users (id uuid primary key, email text);
  create table public.roles (id bigint primary key, name text, description text);
  create table public.branches (id bigint primary key, name text, code text, is_active boolean default true);
  create table public.profiles (id uuid primary key references auth.users(id) on delete cascade,
    full_name text, role_id bigint references public.roles(id), branch_id bigint references public.branches(id),
    is_active boolean default true);
  insert into public.roles values (1,'Admin',''),(2,'Kasir',''),(9,'Superadmin','');
  insert into public.branches values (1,'Pusat','PST',true),(2,'Cabang A','CBA',true),(3,'Cabang B','CBB',true);
  insert into auth.users values ('${U_SUPER}','super@pos.id'),('${U_KA}','ka@pos.id'),('${U_KB}','kb@pos.id');
  insert into public.profiles values
    ('${U_SUPER}','Super Admin',9,null,true),
    ('${U_KA}','Admin Cabang A',1,2,true),
    ('${U_KB}','Kasir B',2,3,true);
  create table public.products (id uuid primary key default gen_random_uuid(), code text, name text, price numeric);
  insert into public.products (code, name, price) values ('BK-001','Buku Uji', 25000);
`);
await db.exec(SCHEMA);

/* ---------- perangkat (klien) ---------- */
function buatStore() {
  let events = [];
  let aktif = null;
  const kv = {};
  const clone = (x) => JSON.parse(JSON.stringify(x));
  return {
    getEvents: () => events,
    setEvents: (e) => { events = e; },
    hapusEvent: (id) => { events = events.filter((x) => x.id !== id); },
    updateEvent: (id, patch) => {
      const e = events.find((x) => x.id === id);
      if (e) Object.keys(patch).forEach((k) => { if (patch[k] === undefined) delete e[k]; else e[k] = patch[k]; });
    },
    getActiveId: () => aktif,
    setActiveId: (id) => { aktif = id; },
    getActiveEvent: () => events.find((x) => x.id === aktif) || null,
    getTransaksi: () => [],
    uid: () => 'ev-' + Math.random().toString(36).slice(2, 8),
    baca: (k, d) => (k in kv ? clone(kv[k]) : d),
    tulis: (k, v) => { kv[k] = clone(v); },
    tglWIB: () => '2026-12-12',
  };
}

function buatPerangkat(nama, uid, cabang, role) {
  const store = buatStore();
  const el = { innerHTML: '', textContent: '', value: '', focus() {}, setAttribute() {} };
  const dom = new JSDOM('<!doctype html><div id="homeEventList"></div><div id="homeEventInfo"></div>',
    { url: 'https://contoh.test/', runScripts: 'outside-only' });
  const w = dom.window;
  const pesan = [];
  w.App = {
    state: {}, isAdmin: () => role === 'ADMIN' || role === 'SUPER',
    $: () => el, esc: (s) => String(s == null ? '' : s),
    toast: (m) => pesan.push(nama + ': ' + m), showModalBox() {}, tutupModal() {},
    goScreen() {},
  };
  w.Store = store;
  w.Sync = { buangEvent() {}, onTick() {} };
  w.Realtime = { kirim: () => { throw new Error('realtime tidak dipakai di tes'); } };
  w.DB = {
    getSession: () => ({ access: 'x', user: { nama, cabang, role, superadmin: role === 'SUPER' } }),
    daftarEvent: () => rpc('daftarEvent', {}, uid),
    daftarEventDihapus: () => rpc('daftarEventDihapus', {}, uid),
    gabungEvent: (p) => rpc('gabungEvent', p, uid),
    hapusEvent: (p) => rpc('hapusEvent', p, uid),
  };
  w.eval(HOME);
  const sync = () => w.App.sinkronDaftarEvent(true);
  return {
    nama, store, sync, pesan, el,
    agenda: () => store.getEvents().map((e) => ({
      nama: e.nama, cabang: e.cabang, tanggal: e.tanggal, baca: !!e.hanyaBaca,
    })),
    buka: (id) => w.bukaEvent(id),
    gabung: (ev) => w.App.gabungEventServer(ev, true),
    hapus: (id) => w.konfirmasiHapusEvent(id),
    halaman: () => el.innerHTML,
  };
}

/* ---------- hasil ---------- */
const hasil = [];
function cek(nama, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => hasil.push({ nama, ok: true }))
    .catch((e) => hasil.push({ nama, ok: false, err: String(e.message || e) }));
}
const judul = (d) => d.agenda().map((a) => a.nama).sort();
const DEBUG = !!process.env.DEBUG;
async function debug(tag) {
  if (!DEBUG) return;
  const ev = await q('select cabang, nama, tgl_mulai, tgl_selesai from pameran.event order by nama, cabang');
  const td = await q('select cabang, nama from pameran.event_dihapus order by nama, cabang');
  console.log('\n[' + tag + ']');
  console.log('  event  :', ev.rows.map((r) => r.nama + '@' + r.cabang + ' ' + r.tgl_mulai + '..' + r.tgl_selesai).join(' | ') || '(kosong)');
  console.log('  hapus  :', td.rows.map((r) => r.nama + '@' + r.cabang).join(' | ') || '(kosong)');
  for (const d of [SUPER, A, B]) console.log('  ' + d.nama.padEnd(10) + ':', d.agenda().map((x) => x.nama + '[' + (x.cabang || '-') + (x.baca ? ',baca' : '') + ']').join(', ') || '(kosong)');
}

/* ================= SKENARIO ================= */
const SUPER = buatPerangkat('superadmin', U_SUPER, 'Semua cabang', 'SUPER');
const A = buatPerangkat('cabang A', U_KA, 'Cabang A', 'ADMIN');
const B = buatPerangkat('cabang B', U_KB, 'Cabang B', 'USER');

await cek('1. agenda global superadmin terlihat di semua cabang, hanya baca', async () => {
  const r = await rpc('gabungEvent', { event: 'Pameran Buku Desember', tgl: '2026-12-01', tglSelesai: '2026-12-05' }, U_SUPER);
  assert.equal(r.sudahAda, false);
  await SUPER.sync(); await A.sync(); await B.sync();
  for (const d of [A, B]) {
    assert.deepEqual(judul(d), ['Pameran Buku Desember'], d.nama + ' tidak melihat agenda superadmin');
    assert.equal(d.agenda()[0].tanggal, '2026-12-01 s.d. 2026-12-05');
    assert.equal(d.agenda()[0].baca, true, d.nama + ' harus melihat agenda global sebagai hanya baca');
  }
});

await cek('2. cabang A membuat pameran + produk; cabang B melihatnya, tidak bisa mengubah', async () => {
  await rpc('gabungEvent', { event: 'Bazar Cabang A', tgl: '2026-12-10' }, U_KA);
  await rpc('simpanProdukPameran', { event: 'Bazar Cabang A', tgl: '2026-12-10', kode: 'BK-001', harga: 24000, jumlah: 5 }, U_KA);
  await A.sync(); await B.sync();

  const diB = B.agenda().find((e) => e.nama === 'Bazar Cabang A');
  assert.ok(diB, 'cabang B tidak melihat pameran cabang A');
  assert.equal(diB.cabang, 'Cabang A');
  assert.equal(diB.baca, true, 'pameran cabang A harus hanya baca di cabang B');
  const produkB = await rpc('getProdukPameran', { event: 'Bazar Cabang A', tgl: '2026-12-10', cabang: 'Cabang A' }, U_KB);
  assert.equal(produkB.length, 1, 'cabang B tidak bisa membaca produk pameran cabang A');
  assert.equal(produkB[0].jumlah, 5);

  const diA = A.agenda().find((e) => e.nama === 'Bazar Cabang A');
  assert.equal(diA.baca, false, 'pameran sendiri tidak boleh ditandai hanya baca');
  assert.match(await rpcGagal('simpanProdukPameran', { event: 'Bazar Cabang A', tgl: '2026-12-10', kode: 'BK-001', harga: 1, jumlah: 1 }, U_KB),
    /hanya bisa dilihat/);
});

await cek('3. perangkat cabang lain tidak mendaftarkan ulang agenda yang hanya dibaca', async () => {
  const evB = B.store.getEvents().find((e) => e.nama === 'Pameran Buku Desember');
  B.store.setActiveId(evB.id);
  await B.gabung(evB);
  const evA = A.store.getEvents().find((e) => e.nama === 'Pameran Buku Desember');
  A.store.setActiveId(evA.id);
  await A.gabung(evA);
  const rows = await q(`select cabang, count(*)::int as n from pameran.event where event_norm = 'pameran buku desember' group by cabang order by cabang`);
  assert.deepEqual(rows.rows.map((r) => r.cabang), ['Semua cabang'], 'agenda global berubah jadi agenda cabang');
});

await cek('4. admin cabang A menghapus pamerannya sendiri; perangkat lain ikut membuangnya', async () => {
  const idA = A.store.getEvents().find((e) => e.nama === 'Bazar Cabang A').id;
  await A.hapus(idA);
  await A.sync(); await B.sync();
  await debug('tes 4 setelah hapus cabang A');
  assert.ok(!judul(A).includes('Bazar Cabang A'), 'pameran hapus masih tampil di cabang A');
  assert.ok(!judul(B).includes('Bazar Cabang A'), 'salinan pameran terhapus masih tampil di cabang B');
  // Agenda global tidak ikut terhapus.
  assert.ok(judul(B).includes('Pameran Buku Desember'), 'agenda global ikut terhapus');
});

await cek('5. judul yang sudah dihapus tidak bisa dibuat lagi (bug C)', async () => {
  assert.match(await rpcGagal('gabungEvent', { event: 'Bazar Cabang A', tgl: '2026-12-11' }, U_KA),
    /sudah dihapus/);
});

await cek('6. superadmin menghapus agenda global: hilang di superadmin dan tidak hidup lagi di cabang', async () => {
  const ev = SUPER.store.getEvents().find((e) => e.nama === 'Pameran Buku Desember');
  assert.ok(ev, 'agenda global tidak ada di superadmin');
  await SUPER.hapus(ev.id);
  await SUPER.sync(); await A.sync(); await B.sync();
  await debug('tes 6 setelah superadmin hapus');
  for (const d of [SUPER, A, B]) {
    assert.ok(!judul(d).includes('Pameran Buku Desember'),
      'BUG: agenda terhapus masih tampil di ' + d.nama);
  }
  const hidup = await q(`select cabang from pameran.event where event_norm = 'pameran buku desember'`);
  assert.deepEqual(hidup.rows, [], 'agenda terhapus dihidupkan lagi sebagai agenda cabang');
});

await cek('7. cabang tidak bisa menghapus agenda global', async () => {
  await rpc('gabungEvent', { event: 'Pameran Global Dua', tgl: '2026-12-15', tglSelesai: '2026-12-16' }, U_SUPER);
  await A.sync();
  const ev = A.store.getEvents().find((e) => e.nama === 'Pameran Global Dua');
  assert.ok(ev);
  assert.match(await rpcGagal('hapusEvent', { event: 'Pameran Global Dua' }, U_KA),
    /global hanya boleh dihapus superadmin/);
  await A.hapus(ev.id);
  await A.sync();
  assert.ok(judul(A).includes('Pameran Global Dua'), 'agenda global hilang karena dihapus cabang');
});

await cek('8. judul sama di cabang berbeda tampil sebagai dua pameran', async () => {
  await rpc('gabungEvent', { event: 'Pameran Bersama', tgl: '2026-12-17' }, U_KA);
  await rpc('gabungEvent', { event: 'Pameran Bersama', tgl: '2026-12-17' }, U_KB);
  await B.sync();
  const n = B.agenda().filter((a) => a.nama === 'Pameran Bersama');
  assert.equal(n.length, 2, 'judul sama di dua cabang harus tampil dua baris');
  assert.deepEqual(n.map((x) => x.cabang).sort(), ['Cabang A', 'Cabang B']);
  assert.equal(n.find((x) => x.cabang === 'Cabang B').baca, false);
  assert.equal(n.find((x) => x.cabang === 'Cabang A').baca, true);
});

await cek('9. judul beda spasi/huruf dianggap agenda yang sama', async () => {
  const r1 = await rpc('gabungEvent', { event: '  Pameran   Spasi  ', tgl: '2026-12-20' }, U_KA);
  const r2 = await rpc('gabungEvent', { event: 'pameran spasi', tgl: '2026-12-21' }, U_KA);
  assert.equal(r1.sudahAda, false);
  assert.equal(r2.sudahAda, true);
  assert.equal(r2.tglMulai, '2026-12-20');
  assert.equal(r2.tglSelesai, '2026-12-21');
});

await cek('10. kasir boleh membaca daftar hapusan (termasuk hapusan global), tetapi tidak boleh menghapus', async () => {
  const tombs = await rpc('daftarEventDihapus', {}, U_KB);
  assert.ok(Array.isArray(tombs), 'kasir ditolak membaca daftar hapusan');
  assert.ok(tombs.some((t) => t.nama === 'Pameran Buku Desember' && t.cabang === 'Semua cabang'),
    'hapusan agenda global tidak terbaca oleh kasir');
  assert.match(await rpcGagal('hapusEvent', { event: 'Pameran Spasi' }, U_KB), /Hanya Admin/);
});

await cek('11. superadmin bisa memulihkan judul yang salah dihapus', async () => {
  const r = await rpc('pulihkanEvent', { event: 'Bazar Cabang A', cabang: 'Cabang A' }, U_SUPER);
  assert.equal(r.baris, 1);
  const g = await rpc('gabungEvent', { event: 'Bazar Cabang A', tgl: '2026-12-22' }, U_KA);
  assert.equal(g.sudahAda, false, 'judul tidak bisa dipakai setelah dipulihkan');
  assert.match(await rpcGagal('pulihkanEvent', { event: 'Bazar Cabang A' }, U_KA), /Hanya superadmin/);
});

await cek('12. klien tahu versi skema server', async () => {
  assert.equal((await rpc('versiSkema', {}, U_KB)).versi, 2);
});

await cek('13. beranda menandai pameran cabang lain dan menyembunyikan tombolnya', async () => {
  await B.sync();
  const html = B.halaman();
  assert.ok(html.includes('Cabang A'), 'label cabang tidak tampil di beranda');
  // Kasir tidak boleh menghapus pameran siapa pun.
  assert.ok(!/hapusEvent\('/.test(html), 'tombol hapus tampil di beranda kasir');
  // Tombol selesai hanya untuk pameran milik sendiri (cabang B punya satu).
  const nSelesai = (html.match(/selesaiEvent\('/g) || []).length;
  assert.equal(nSelesai, 1, 'tombol selesai tampil untuk pameran cabang lain');
});

/* ---------- laporan ---------- */
console.log('\n=== HASIL UJI INDEPENDEN ===');
for (const h of hasil) console.log((h.ok ? 'LULUS ' : 'GAGAL ') + h.nama + (h.ok ? '' : '\n        → ' + h.err));
const gagal = hasil.filter((h) => !h.ok).length;
console.log(`\nringkas: ${hasil.length - gagal} lulus, ${gagal} gagal`);
await db.close();
process.exit(gagal ? 1 : 0);
