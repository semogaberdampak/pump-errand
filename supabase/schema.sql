/* ============================================================
   schema.sql — Database Supabase untuk Pencatatan Pameran
   ------------------------------------------------------------
   Jalankan SELURUH file ini sekali di Supabase:
     Dashboard → SQL Editor → New query → tempel → Run.

   Dijalankan di proyek Supabase aplikasi POS (yang sudah berjalan), dan
   AMAN untuk aplikasi POS tersebut:
     • semua tabel & fungsi pameran ada di schema sendiri: pameran
     • tabel POS (public.products, public.sales, dst.) tidak disentuh
     • satu-satunya objek kita di public adalah pintu RPC:
       public.pameran_rpc_call(...) → pameran.rpc_call(...)

   Akun & sandi TIDAK disimpan di sini. Login memakai Supabase Auth milik
   POS; identitas (nama, cabang, peran) dibaca dari public.profiles →
   public.roles / public.branches berdasarkan JWT yang dikirim klien.

   Tabel ditutup rapat dengan RLS (tanpa policy). Role `anon` tidak punya
   hak apa pun; hanya `authenticated` yang boleh memanggil pintu RPC.

   Aksi yang dilayani:
     profilSaya, listUsers, test, cariMaster, gabungEvent, getProdukPameran,
     simpanProdukPameran, hapusProdukPameran, getTransaksiPameran,
     simpanTransaksiPameran, batalkanTransaksiPameran

   Identitas pameran = judul (dinormalkan) + cabang, disimpan di pameran.event
   bersama periode tgl_mulai..tgl_selesai. Jadi beberapa perangkat dengan akun
   yang sama otomatis berbagi satu pameran, dan transaksi di luar periode itu
   ditolak server. Tidak perlu (dan tidak dibuat) satu tabel per pameran.
   ============================================================ */

create schema if not exists extensions;
create schema if not exists pameran;
create extension if not exists pgcrypto with schema extensions;

-- Pengaman: file ini hanya masuk akal di proyek yang punya tabel POS.
do $$
begin
  if to_regclass('public.profiles') is null
     or to_regclass('public.roles') is null
     or to_regclass('public.branches') is null then
    raise exception 'Tabel POS (public.profiles / public.roles / public.branches) tidak ada. Jalankan file ini di proyek Supabase aplikasi POS, bukan proyek lain.';
  end if;
end $$;

/* ---------------- Utilitas (harus ada sebelum kolom generated) ---------------- */

-- Samakan format kode: abaikan spasi/tanda hubung & huruf besar-kecil
create or replace function pameran.f_norm_kode(v text) returns text
language sql immutable as $$
  select upper(regexp_replace(coalesce(v, ''), '[^0-9A-Za-z]', '', 'g'));
$$;

-- Judul pameran dibandingkan tanpa peduli huruf besar/kecil & spasi ganda
create or replace function pameran.f_norm_event(v text) returns text
language sql immutable as $$
  select lower(btrim(regexp_replace(coalesce(v, ''), '\s+', ' ', 'g')));
$$;

create or replace function pameran.f_tgl(v text) returns date
language plpgsql immutable as $$
begin
  if coalesce(v, '') !~ '^\d{4}-\d{2}-\d{2}$' then
    raise exception 'Tanggal pameran tidak valid (format YYYY-MM-DD)';
  end if;
  return v::date;
exception when others then
  raise exception 'Tanggal pameran tidak valid (format YYYY-MM-DD)';
end $$;

-- Angka bulat dari jsonb (menerima number maupun string)
create or replace function pameran.f_int(v jsonb, pesan text) returns bigint
language plpgsql immutable as $$
declare n numeric;
begin
  begin
    n := (v #>> '{}')::numeric;
  exception when others then
    raise exception '%', pesan;
  end;
  if n is null or n <> floor(n) then raise exception '%', pesan; end if;
  return n::bigint;
end $$;

-- Semua bentuk setara: apa adanya dan tanpa nol di depan (UPC-A ⇄ EAN-13)
create or replace function pameran.f_varian(v text) returns text[]
language plpgsql immutable as $$
declare n text; out_arr text[] := '{}'; t text;
begin
  n := pameran.f_norm_kode(v);
  if n = '' then return out_arr; end if;
  out_arr := array[n];
  if n ~ '^[0-9]+$' then
    t := regexp_replace(n, '^0+', '');
    if t <> '' and t <> n then out_arr := out_arr || t; end if;
  end if;
  return out_arr;
end $$;

-- Sumber produk (dulu sheet "Master": produk_id | nama_produk | harga)
create table if not exists pameran.master_produk (
  id    bigserial primary key,
  kode  text not null,
  nama  text not null,
  harga bigint not null default 0
);

-- Agenda pameran: SATU baris per (judul, cabang). Inilah identitas bersama
-- semua perangkat yang memakai akun/cabang yang sama — tidak lagi bergantung
-- pada tanggal mulai yang tersimpan di masing-masing perangkat.
-- tgl_mulai..tgl_selesai = periode berlangsung yang disetel pengguna; hanya
-- transaksi di dalam rentang ini yang diterima server.
create table if not exists pameran.event (
  event_norm   text not null,
  cabang       text not null,
  nama         text not null,
  tgl_mulai    date not null,
  tgl_selesai  date not null,
  user_email   text not null default '',
  dibuat       timestamptz not null default now(),
  diperbarui   timestamptz not null default now(),
  primary key (event_norm, cabang),
  constraint event_rentang check (tgl_selesai >= tgl_mulai)
);

-- Tombstone: catat DELETE fisik di Supabase (termasuk dari SQL Editor)
-- agar tidak bisa dikembalikan/ditolak ulang saat refresh/write-back.
create table if not exists pameran.event_dihapus (
  event_norm text not null,
  cabang     text not null,
  nama       text not null default '',
  dihapus_pada timestamptz not null default now(),
  primary key (event_norm, cabang)
);
create or replace function pameran.f_tombstone_event() returns trigger language plpgsql as $$
begin
  insert into pameran.event_dihapus(event_norm,cabang,nama)
    values (old.event_norm, old.cabang, old.nama)
  on conflict (event_norm, cabang) do nothing;
  return old;
end $$
;
drop trigger if exists trg_event_dihapus on pameran.event;
create trigger trg_event_dihapus after delete on pameran.event for each row execute function pameran.f_tombstone_event();

-- Produk yang dibawa ke pameran (dulu sheet produk_pameran_<tanggal>)
create table if not exists pameran.produk_pameran (
  id          bigserial primary key,
  event       text not null,
  event_norm  text generated always as (pameran.f_norm_event(event)) stored,
  cabang      text not null,
  tgl         date not null,
  kode        text not null,
  kode_norm   text generated always as (pameran.f_norm_kode(kode)) stored,
  nama        text not null,
  harga       bigint not null default 0,
  jumlah      integer not null,
  user_email  text not null default '',
  diperbarui  timestamptz not null default now(),
  constraint produk_pameran_unik unique (event_norm, cabang, tgl, kode_norm)
);
create index if not exists produk_pameran_cari_idx on pameran.produk_pameran (event_norm, cabang, tgl);

-- ISBN tidak dipakai sama sekali; kolom lama dibuang bila skema ini dijalankan ulang.
alter table pameran.master_produk drop column if exists isbn;
alter table pameran.produk_pameran drop column if exists isbn;

-- Header transaksi (dulu satu baris per item; kini dinormalisasi)
create table if not exists pameran.transaksi (
  id             text primary key,
  event          text not null,
  event_norm     text generated always as (pameran.f_norm_event(event)) stored,
  cabang         text not null,
  tgl            date not null,
  waktu          timestamptz not null default now(),
  kasir          text not null default '',
  metode         text not null check (metode in ('TUNAI', 'QRIS', 'DEBIT', 'TRANSFER')),
  total          bigint not null default 0,
  bayar          bigint not null default 0,
  kembali        bigint not null default 0,
  status         text not null default 'AKTIF' check (status in ('AKTIF', 'BATAL')),
  alasan_batal   text not null default '',
  dibatalkan_oleh text not null default '',
  waktu_batal    timestamptz,
  menggantikan   text not null default '',
  diperbarui     timestamptz not null default now()
);
create index if not exists transaksi_cari_idx on pameran.transaksi (event_norm, cabang, tgl);

create table if not exists pameran.transaksi_item (
  id           bigserial primary key,
  trx_id       text not null references pameran.transaksi(id) on delete cascade,
  urut         integer not null default 0,
  kode         text not null,
  kode_norm    text generated always as (pameran.f_norm_kode(kode)) stored,
  nama         text not null default '',
  harga        bigint not null,
  qty          integer not null,
  diskon_tipe  text not null default 'PERSEN',
  diskon_nilai numeric not null default 0,
  diskon_rp    bigint not null default 0,
  subtotal     bigint not null,
  net          bigint not null
);
create index if not exists transaksi_item_trx_idx on pameran.transaksi_item (trx_id);
create index if not exists transaksi_item_kode_idx on pameran.transaksi_item (kode_norm);

-- Data lama (sebelum ada tabel event) didaftarkan otomatis: satu agenda per
-- judul+cabang, rentangnya diambil dari tanggal data yang sudah tersimpan agar
-- tidak ada baris yang "hilang" setelah pembaruan.
insert into pameran.event (event_norm, cabang, nama, tgl_mulai, tgl_selesai)
select pameran.f_norm_event(x.event), x.cabang, min(x.event), min(x.tgl), max(x.tgl)
  from (
    select event, cabang, tgl from pameran.produk_pameran
    union all
    select event, cabang, tgl from pameran.transaksi
  ) x
 where not exists (select 1 from pameran.event_dihapus d where d.event_norm = pameran.f_norm_event(x.event) and d.cabang = x.cabang)
 group by pameran.f_norm_event(x.event), x.cabang
on conflict (event_norm, cabang) do nothing;

-- Ambil agenda (judul+cabang). Bila belum terdaftar, daftarkan sementara
-- dengan rentang satu hari dari tanggal yang dikirim; klien segera memanggil
-- f_gabung_event dengan periode sebenarnya sehingga rentangnya melebar.
create or replace function pameran.f_event_row(p_event text, p_cabang text, p_tgl date)
returns pameran.event
language plpgsql security definer set search_path = pameran, extensions as $$
declare
  v_event text := btrim(coalesce(p_event, ''));
  v_cabang text := btrim(coalesce(p_cabang, ''));
  v_tgl date := coalesce(p_tgl, (now() at time zone 'Asia/Jakarta')::date);
  e pameran.event%rowtype;
begin
  if v_event = '' then raise exception 'Judul pameran kosong'; end if;
  -- Judul yang sudah dihapus tidak bisa dihidupkan lagi: berlaku untuk cabang
  -- itu sendiri dan untuk agenda global yang dihapus superadmin.
  if exists (select 1 from pameran.event_dihapus d
              where d.event_norm = pameran.f_norm_event(v_event)
                and d.cabang in (v_cabang, 'Semua cabang')) then
    raise exception 'Pameran % sudah dihapus dan tidak dapat dipakai lagi', v_event;
  end if;
  select * into e from pameran.event
   where event_norm = pameran.f_norm_event(v_event) and cabang = v_cabang;
  if found then return e; end if;

  insert into pameran.event (event_norm, cabang, nama, tgl_mulai, tgl_selesai)
  values (pameran.f_norm_event(v_event), v_cabang, v_event, v_tgl, v_tgl)
  on conflict (event_norm, cabang) do nothing;

  select * into e from pameran.event
   where event_norm = pameran.f_norm_event(v_event) and cabang = v_cabang;
  return e;
end $$;

-- Daftarkan / gabungkan agenda dari perangkat mana pun. Judul yang sama
-- (tanpa peduli huruf besar-kecil & spasi ganda) pada cabang yang sama = satu
-- pameran yang sama. Rentang tanggal hanya bisa MELEBAR, tidak pernah menyempit,
-- supaya data yang sudah tercatat tetap sah.
create or replace function pameran.f_gabung_event(
  p_event text, p_cabang text, p_tgl_mulai date, p_tgl_selesai date, p_user text)
returns jsonb
language plpgsql security definer set search_path = pameran, extensions as $$
declare
  v_event text := btrim(coalesce(p_event, ''));
  v_cabang text := btrim(coalesce(p_cabang, ''));
  mulai date := coalesce(p_tgl_mulai, (now() at time zone 'Asia/Jakarta')::date);
  selesai date := coalesce(p_tgl_selesai, p_tgl_mulai, (now() at time zone 'Asia/Jakarta')::date);
  e pameran.event%rowtype;
  v_sudah boolean;
  v_diperluas boolean := false;
begin
  if v_event = '' then raise exception 'Judul pameran kosong'; end if;
  if selesai < mulai then raise exception 'Tanggal selesai tidak boleh sebelum tanggal mulai'; end if;
  if selesai - mulai > 366 then raise exception 'Periode pameran maksimal 366 hari'; end if;
  if exists (select 1 from pameran.event_dihapus d
              where d.event_norm = pameran.f_norm_event(v_event)
                and d.cabang in (v_cabang, 'Semua cabang')) then
    raise exception 'Pameran % sudah dihapus dan tidak dapat dipakai lagi', v_event;
  end if;

  select * into e from pameran.event
   where event_norm = pameran.f_norm_event(v_event) and cabang = v_cabang;
  v_sudah := found;

  if v_sudah then
    v_diperluas := (mulai < e.tgl_mulai or selesai > e.tgl_selesai);
    update pameran.event
       set tgl_mulai = least(tgl_mulai, mulai),
           tgl_selesai = greatest(tgl_selesai, selesai),
           diperbarui = now()
     where event_norm = e.event_norm and cabang = e.cabang
     returning * into e;
  else
    insert into pameran.event (event_norm, cabang, nama, tgl_mulai, tgl_selesai, user_email)
    values (pameran.f_norm_event(v_event), v_cabang, v_event, mulai, selesai, coalesce(p_user, ''))
    on conflict (event_norm, cabang) do nothing
    returning * into e;
    if e.event_norm is null then   -- balapan dengan perangkat lain: pakai baris yang menang
      v_sudah := true;
      select * into e from pameran.event
       where event_norm = pameran.f_norm_event(v_event) and cabang = v_cabang;
    end if;
  end if;

  return jsonb_build_object(
    'nama', e.nama, 'tglMulai', e.tgl_mulai, 'tglSelesai', e.tgl_selesai,
    'sudahAda', v_sudah, 'diperluas', v_diperluas);
end $$;

-- Daftar agenda dari SEMUA cabang. Setiap pengguna cabang boleh melihat
-- pameran yang dibuat cabang lain, tetapi hanya boleh membaca (hak tulis
-- diperiksa di rpc_call). Agenda buatan SUPERADMIN tanpa cabang tersimpan
-- sebagai 'Semua cabang'. Parameter p_cabang dipertahankan agar pemanggil
-- lama tidak rusak, tetapi tidak lagi menyaring.
create or replace function pameran.f_daftar_event(p_cabang text)
returns jsonb
language plpgsql security definer set search_path = pameran, extensions as $$
declare
  hasil jsonb;
begin
  select coalesce(jsonb_agg(jsonb_build_object(
           'cabang', e.cabang, 'nama', e.nama, 'tglMulai', e.tgl_mulai, 'tglSelesai', e.tgl_selesai, 'dibuat', e.dibuat)
           order by e.tgl_mulai desc, e.nama, e.cabang), '[]'::jsonb)
    into hasil
    from pameran.event e
   where not exists (select 1 from pameran.event_dihapus d
                      where d.event_norm = e.event_norm and d.cabang = e.cabang);
  return hasil;
end $$;

create or replace function pameran.f_daftar_semua_event() returns jsonb
language plpgsql security definer set search_path = pameran, extensions as $$
declare
  hasil jsonb;
begin
  select coalesce(jsonb_agg(jsonb_build_object(
           'cabang', e.cabang, 'nama', e.nama, 'tglMulai', e.tgl_mulai, 'tglSelesai', e.tgl_selesai, 'dibuat', e.dibuat)
           order by e.cabang, e.tgl_mulai desc, e.nama), '[]'::jsonb)
    into hasil
    from pameran.event e
   where not exists (select 1 from pameran.event_dihapus d
                      where d.event_norm = e.event_norm and d.cabang = e.cabang);
  return hasil;
end $$
;

-- Hapusan yang perlu diketahui perangkat: cabang sendiri + agenda global.
-- Semua pengguna boleh membaca daftar ini (isinya hanya judul, cabang, waktu),
-- supaya perangkat kasir ikut membuang agenda yang dihapus. Dibatasi 200 baris
-- terbaru agar respons tidak membengkak.
create or replace function pameran.f_daftar_dihapus(p_cabang text) returns jsonb
language plpgsql security definer set search_path = pameran, extensions as $$
declare
  v_cabang text := btrim(coalesce(p_cabang, ''));
  hasil jsonb;
begin
  select coalesce(jsonb_agg(jsonb_build_object(
           'cabang', cabang, 'nama', nama, 'dihapusPada', dihapus_pada)
           order by dihapus_pada desc), '[]'::jsonb)
    into hasil
    from (select cabang, nama, dihapus_pada
            from pameran.event_dihapus
           where v_cabang = '' or cabang in (v_cabang, 'Semua cabang')
           order by dihapus_pada desc
           limit 200) d;
  return hasil;
end $$
;

-- Hapus pameran secara mutlak: catat tombstone, buang produk pameran,
-- lalu DELETE baris event (trigger ikut mencatat). Transaksi dipertahankan
-- sebagai bukti — tidak dihapus diam-diam.
create or replace function pameran.f_hapus_event(p_event text, p_cabang text, p_user text)
returns jsonb
language plpgsql security definer set search_path = pameran, extensions as $$
declare
  v_event text := btrim(coalesce(p_event, ''));
  v_cabang text := btrim(coalesce(p_cabang, ''));
  v_norm text := pameran.f_norm_event(v_event);
begin
  if v_event = '' then raise exception 'Judul pameran kosong'; end if;
  if not exists (select 1 from pameran.event where event_norm = v_norm and cabang = v_cabang) then
    if exists (select 1 from pameran.event_dihapus where event_norm = v_norm and cabang = v_cabang) then
      return jsonb_build_object('dihapus', v_event, 'cabang', v_cabang, 'sudah', true);
    end if;
    raise exception 'Pameran tidak ditemukan di server';
  end if;
  insert into pameran.event_dihapus(event_norm, cabang, nama) values (v_norm, v_cabang, v_event)
    on conflict (event_norm, cabang) do nothing;
  delete from pameran.produk_pameran where event_norm = v_norm and cabang = v_cabang;
  delete from pameran.event where event_norm = v_norm and cabang = v_cabang;
  perform pameran.f_catat('hapusEvent', v_event || ' ' || v_cabang || ' oleh ' || coalesce(p_user, ''));
  return jsonb_build_object('dihapus', v_event, 'cabang', v_cabang, 'sudah', false);
end $$;

-- Pulihkan judul yang sudah dihapus (khusus superadmin): hapus tombstones-nya
-- sehingga judul itu bisa dipakai lagi. Dipakai bila penghapusan salah ketik.
create or replace function pameran.f_pulihkan_event(p_event text, p_cabang text)
returns jsonb
language plpgsql security definer set search_path = pameran, extensions as $$
declare
  v_event text := btrim(coalesce(p_event, ''));
  v_cabang text := btrim(coalesce(p_cabang, 'Semua cabang'));
  n integer;
begin
  if v_event = '' then raise exception 'Judul pameran kosong'; end if;
  delete from pameran.event_dihapus
   where event_norm = pameran.f_norm_event(v_event) and cabang = v_cabang;
  get diagnostics n = row_count;
  perform pameran.f_catat('pulihkanEvent', v_event || ' ' || v_cabang);
  return jsonb_build_object('dipulihkan', v_event, 'cabang', v_cabang, 'baris', n);
end $$;

create table if not exists pameran.log_aktivitas (
  id     bigserial primary key,
  waktu  timestamptz not null default now(),
  fungsi text not null,
  hasil  text not null default ''
);

create or replace function pameran.f_catat(fn text, hasil text) returns void
language sql security definer set search_path = pameran, extensions as $$
  insert into pameran.log_aktivitas (fungsi, hasil) values (fn, coalesce(hasil, ''));
$$;

/* ---------------- Master produk ----------------
   pameran.master_produk adalah salinan produk yang dipakai di pameran.
   Isinya bisa diisi manual ATAU ditarik otomatis dari tabel produk POS
   (`public.products`): saat kode tidak ditemukan, skema ini menyelaraskan
   produk POS ke master_produk lalu mencari lagi. Nama kolom POS dideteksi
   otomatis (code/kode/sku, name/nama, price/harga, dst.), jadi tidak perlu
   mengubah tabel POS sama sekali.                                       */

-- Nama kolom pertama yang ada di tabel, sesuai urutan kandidat
-- (null bila tidak satu pun cocok)
create or replace function pameran.f_kolom(p_tabel regclass, p_kandidat text[]) returns text
language sql stable as $$
  select a.attname::text
    from pg_attribute a
   where a.attrelid = p_tabel
     and a.attnum > 0
     and not a.attisdropped
     and a.attname = any (p_kandidat)
   order by array_position(p_kandidat, a.attname::text)
   limit 1;
$$;

-- Tipe kolom (mis. 'boolean'), null bila kolom tidak ada
create or replace function pameran.f_tipe_kolom(p_tabel regclass, p_nama text) returns text
language sql stable as $$
  select a.atttypid::regtype::text
    from pg_attribute a
   where a.attrelid = p_tabel
     and a.attname = p_nama
     and a.attnum > 0
     and not a.attisdropped;
$$;

-- Tarik produk dari tabel POS (public.products) ke pameran.master_produk.
-- Hanya membaca tabel POS dan hanya MENAMBAH baris yang belum ada, jadi data
-- master yang sudah diisi manual tidak tertimpa. Mengembalikan jumlah baris baru.
create or replace function pameran.f_sync_master_pos() returns integer
language plpgsql security definer set search_path = pameran, public, extensions as $$
declare
  v_rel regclass := to_regclass('public.products');
  c_kode text;
  c_nama text;
  c_harga text;
  v_harga text;
  v_saring text := '';
  v_sql text;
  n integer := 0;
begin
  if v_rel is null then return 0; end if;

  c_kode := pameran.f_kolom(v_rel, array['code', 'kode', 'sku', 'product_code', 'barcode']);
  c_nama := pameran.f_kolom(v_rel, array['name', 'nama', 'nama_produk', 'product_name', 'title', 'judul']);
  if c_kode is null or c_nama is null then return 0; end if;

  c_harga := pameran.f_kolom(v_rel, array['price', 'harga', 'harga_jual', 'sell_price', 'sale_price', 'unit_price']);

  v_harga := case when c_harga is null then quote_literal('0')
                  else format('coalesce(round(p.%I::numeric)::bigint, 0)', c_harga) end;

  if pameran.f_tipe_kolom(v_rel, 'is_active') = 'boolean' then
    v_saring := v_saring || format(' and coalesce(p.%I, true)', 'is_active');
  end if;
  if pameran.f_kolom(v_rel, array['deleted_at']) is not null then
    v_saring := v_saring || format(' and p.%I is null', 'deleted_at');
  end if;

  v_sql := format($f$
    insert into pameran.master_produk (kode, nama, harga)
    select distinct on (pameran.f_norm_kode(x.kode)) x.kode, x.nama, x.harga
      from (
        select btrim(p.%1$I::text) as kode,
               btrim(p.%2$I::text) as nama,
               %3$s as harga
          from public.products p
         where coalesce(btrim(p.%1$I::text), '') <> ''
           and coalesce(btrim(p.%2$I::text), '') <> ''
           %4$s
      ) x
     where not exists (
       select 1 from pameran.master_produk m
        where pameran.f_norm_kode(m.kode) = pameran.f_norm_kode(x.kode)
     )
     order by pameran.f_norm_kode(x.kode)
  $f$, c_kode, c_nama, v_harga, v_saring);

  execute v_sql;
  get diagnostics n = row_count;
  return n;
end $$;

-- Versi lama menelusuri kolom kode alternatif di tabel POS; logikanya keliru
-- karena "kode lama" 6 digit sebenarnya potongan (ekor) kode utuh di master.
-- Dibuang agar tidak meninggalkan fungsi yatim di database.
drop function if exists pameran.f_kode_pos_dari_kode_lama(text);

-- Cari persis (kode, toleran tanda hubung & nol di depan) lebih dulu;
-- lalu potongan 6 digit ekor kode utuh; bila tidak ada, cari kata kunci pada
-- nama/kode (maks. 50 hasil).
create or replace function pameran.cari_master(p_q text, p_exact boolean default false)
returns jsonb
language plpgsql security definer set search_path = pameran, extensions as $$
declare
  q text := btrim(coalesce(p_q, ''));
  vs text[];
  km text;
  kata1 text;
  m record;
  total bigint;
  hasil jsonb;
begin
  if q = '' then raise exception 'Kode atau kata kunci kosong'; end if;
  if length(q) > 100 then raise exception 'Kata kunci terlalu panjang'; end if;

  vs := pameran.f_varian(q);
  -- Utamakan kecocokan langsung: kode persis, lalu bentuk setara (nol depan).
  -- Tanpa urutan ini, produk lain yang kodenya mirip bisa menang karena id lebih kecil.
  select * into m from pameran.master_produk
   where pameran.f_varian(kode) && vs
   order by
     case
       when pameran.f_norm_kode(kode) = pameran.f_norm_kode(q) then 0
       when pameran.f_varian(kode) && vs then 1
       else 2
     end,
     id
   limit 1;

  -- Belum ada di master lokal: selaraskan dulu dengan tabel produk POS.
  -- Bila tabel POS tidak ada / kolomnya tak dikenali, cukup dilewati.
  if not found then
    begin
      perform pameran.f_sync_master_pos();
    exception when others then
      null;
    end;
    select * into m from pameran.master_produk
     where pameran.f_varian(kode) && vs
     order by
       case
         when pameran.f_norm_kode(kode) = pameran.f_norm_kode(q) then 0
         when pameran.f_varian(kode) && vs then 1
         else 2
       end,
       id
     limit 1;
  end if;

  -- Potongan kode: pengguna kadang memindai/mengetik 6 digit terakhir dari
  -- kode utuh (mis. 001045 untuk 1023001045). Bila kecocokan persis tidak ada,
  -- cari produk yang kodenya berakhiran potongan itu. Bila lebih
  -- dari satu produk memakai potongan yang sama, kembalikan semuanya agar
  -- pengguna memilih barang yang benar lewat modal pilihan.
  if not found and q ~ '^[0-9]{6}$' then
    select coalesce(jsonb_agg(jsonb_build_object(
             'kode', x.kode, 'nama', x.nama, 'harga', x.harga) order by x.id), '[]'::jsonb)
      into hasil
      from pameran.master_produk x
     where right(pameran.f_norm_kode(x.kode), 6) = pameran.f_norm_kode(q);
    if jsonb_array_length(hasil) = 1 then
      return jsonb_build_object('exact', hasil->0, 'hasil', '[]'::jsonb,
                                'total', 1, 'potongan', q);
    elsif jsonb_array_length(hasil) > 1 then
      return jsonb_build_object('exact', null, 'hasil', hasil,
                                'total', jsonb_array_length(hasil), 'potongan', q);
    end if;
  end if;

  -- Jangan memakai FOUND di sini: SELECT dengan agregat (jsonb_agg) selalu
  -- mengembalikan satu baris, sehingga FOUND bisa true walau tidak ada produk.
  if m.kode is not null then
    return jsonb_build_object(
      'exact', jsonb_build_object('kode', m.kode, 'nama', m.nama, 'harga', m.harga),
      'hasil', '[]'::jsonb, 'total', 1);
  end if;
  if coalesce(p_exact, false) then
    return jsonb_build_object('exact', null, 'hasil', '[]'::jsonb, 'total', 0);
  end if;
  if length(q) < 3 then
    return jsonb_build_object('exact', null, 'hasil', '[]'::jsonb, 'total', 0);
  end if;

  km := lower(regexp_replace(q, '\s+', ' ', 'g'));
  kata1 := split_part(km, ' ', 1);

  select count(*) into total
    from pameran.master_produk mm
   where not exists (
     select 1 from unnest(regexp_split_to_array(km, ' ')) k
      where k <> '' and position(k in lower(mm.nama || ' ' || mm.kode)) = 0);

  select coalesce(jsonb_agg(jsonb_build_object(
           'kode', x.kode, 'nama', x.nama, 'harga', x.harga) order by x.skor, x.id), '[]'::jsonb)
    into hasil
    from (
      select mm.id, mm.kode, mm.nama, mm.harga,
             case
               when lower(mm.nama) like kata1 || '%' then 0
               when position(kata1 in lower(mm.nama)) > 0 then 1
               else 2
             end as skor
        from pameran.master_produk mm
       where not exists (
         select 1 from unnest(regexp_split_to_array(km, ' ')) k
          where k <> '' and position(k in lower(mm.nama || ' ' || mm.kode)) = 0)
       order by skor, mm.id
       limit 50) x;

  return jsonb_build_object('exact', null, 'hasil', hasil, 'total', total);
end $$;

/* ---------------- Produk pameran ---------------- */

create or replace function pameran.f_get_produk_pameran(p_event text, p_cabang text, p_tgl date)
returns jsonb
language plpgsql security definer set search_path = pameran, extensions as $$
declare
  v_event text := btrim(coalesce(p_event, ''));
  v_cabang text := btrim(coalesce(p_cabang, ''));
  hasil jsonb;
begin
  if v_event = '' then raise exception 'Judul pameran kosong'; end if;
  -- Identitas data = judul + cabang, bukan tanggal: semua perangkat dengan
  -- akun/cabang sama melihat daftar produk yang sama. Membaca tidak perlu
  -- membuat agenda, jadi tidak ada penulisan saat sekadar membaca.
  select coalesce(jsonb_agg(jsonb_build_object(
           'kode', kode, 'nama', nama, 'harga', harga, 'jumlah', jumlah) order by id), '[]'::jsonb)
    into hasil
    from pameran.produk_pameran
   where event_norm = pameran.f_norm_event(v_event) and cabang = v_cabang;
  return hasil;
end $$;

-- Nama selalu diambil dari master_produk (bukan kiriman klien).
create or replace function pameran.f_simpan_produk_pameran(
  p_event text, p_cabang text, p_tgl date, p_kode text, p_harga jsonb, p_jumlah jsonb, p_user text)
returns jsonb
language plpgsql security definer set search_path = pameran, extensions as $$
declare
  v_event text := btrim(coalesce(p_event, ''));
  v_cabang text := btrim(coalesce(p_cabang, ''));
  v_kode text := btrim(coalesce(p_kode, ''));
  v_harga bigint;
  v_jumlah bigint;
  m record;
  e pameran.event%rowtype;
  sudah boolean;
begin
  if v_event = '' then raise exception 'Judul pameran kosong'; end if;
  v_harga := pameran.f_int(p_harga, 'Harga harus bilangan bulat ≥ 0');
  if v_harga < 0 then raise exception 'Harga harus bilangan bulat ≥ 0'; end if;
  v_jumlah := pameran.f_int(p_jumlah, 'Jumlah harus bilangan bulat ≥ 1');
  if v_jumlah < 1 or v_jumlah > 100000 then raise exception 'Jumlah harus bilangan bulat ≥ 1'; end if;

  -- Urutan prioritas HARUS sama dengan cari_master: kode persis → bentuk
  -- setara. Dengan `order by mp.id`, produk lain yang kodenya mirip bisa
  -- menang, sehingga kode tersimpan berbeda dari kode yang tampil di modal.
  select mp.* into m from pameran.master_produk mp
   where pameran.f_varian(mp.kode) && pameran.f_varian(v_kode)
   order by
     case
       when pameran.f_norm_kode(mp.kode) = pameran.f_norm_kode(v_kode) then 0
       when pameran.f_varian(mp.kode) && pameran.f_varian(v_kode) then 1
       else 2
     end,
     mp.id
   limit 1;

  -- Kode mungkin baru ada di tabel produk POS → selaraskan lalu cari lagi.
  if not found then
    begin
      perform pameran.f_sync_master_pos();
    exception when others then
      null;
    end;
    select mp.* into m from pameran.master_produk mp
     where pameran.f_varian(mp.kode) && pameran.f_varian(v_kode)
     order by
       case
         when pameran.f_norm_kode(mp.kode) = pameran.f_norm_kode(v_kode) then 0
         when pameran.f_varian(mp.kode) && pameran.f_varian(v_kode) then 1
         else 2
       end,
       mp.id
     limit 1;
  end if;

  if not found then
    raise exception 'Kode % tidak ada di tabel master_produk maupun produk POS', left(v_kode, 40);
  end if;

  -- Produk milik agenda (judul+cabang), bukan milik tanggal perangkat: dua
  -- perangkat yang membawa produk sama tetap memperbarui SATU baris yang sama.
  e := pameran.f_event_row(v_event, v_cabang, p_tgl);

  update pameran.produk_pameran pp
     set nama = m.nama, harga = v_harga, jumlah = v_jumlah,
         user_email = coalesce(p_user, ''), diperbarui = now()
   where pp.event_norm = e.event_norm and pp.cabang = e.cabang
     and pp.kode_norm = pameran.f_norm_kode(m.kode)
  returning true into sudah;

  if not coalesce(sudah, false) then
    insert into pameran.produk_pameran (event, cabang, tgl, kode, nama, harga, jumlah, user_email, diperbarui)
    values (e.nama, e.cabang, e.tgl_mulai, m.kode, m.nama, v_harga, v_jumlah, coalesce(p_user, ''), now());
  end if;

  return jsonb_build_object('diperbarui', coalesce(sudah, false),
    'produk', jsonb_build_object('kode', m.kode, 'nama', m.nama,
                                 'harga', v_harga, 'jumlah', v_jumlah));
end $$;

create or replace function pameran.f_hapus_produk_pameran(p_event text, p_cabang text, p_tgl date, p_kode text)
returns jsonb
language plpgsql security definer set search_path = pameran, extensions as $$
declare
  v_event text := btrim(coalesce(p_event, ''));
  v_cabang text := btrim(coalesce(p_cabang, ''));
  nk text := pameran.f_norm_kode(p_kode);
  kode_hapus text;
begin
  if v_event = '' then raise exception 'Judul pameran kosong'; end if;
  if exists (
    select 1 from pameran.transaksi t
      join pameran.transaksi_item i on i.trx_id = t.id
     where t.event_norm = pameran.f_norm_event(v_event) and t.cabang = v_cabang
       and t.status = 'AKTIF' and i.kode_norm = nk) then
    raise exception 'Produk sudah dipakai di transaksi aktif — batalkan transaksinya dulu';
  end if;

  delete from pameran.produk_pameran pp
   where pp.event_norm = pameran.f_norm_event(v_event) and pp.cabang = v_cabang
     and pp.kode_norm = nk
  returning pp.kode into kode_hapus;

  if kode_hapus is null then raise exception 'Produk tidak ditemukan di daftar pameran'; end if;
  perform pameran.f_catat('hapusProdukPameran', v_event || ' ' || v_cabang || ' ' || kode_hapus);
  return jsonb_build_object('dihapus', kode_hapus);
end $$;

/* ---------------- Transaksi pameran ---------------- */

-- Hitungan per item: sub = harga × qty; potongan = % dari sub atau nominal Rp (maks. sub); net = sub − potongan
create or replace function pameran.f_hitung_item(it jsonb) returns jsonb
language plpgsql immutable as $$
declare
  v_kode text := btrim(coalesce(it->>'kode', ''));
  v_harga bigint;
  v_qty bigint;
  v_tipe text;
  v_nilai numeric;
  v_sub bigint;
  v_pot bigint;
begin
  if v_kode = '' then raise exception 'Kode item kosong'; end if;
  v_harga := pameran.f_int(it->'harga', 'Harga item tidak valid');
  if v_harga < 0 then raise exception 'Harga item tidak valid'; end if;
  v_qty := pameran.f_int(it->'qty', 'Jumlah item tidak valid');
  if v_qty < 1 or v_qty > 100000 then raise exception 'Jumlah item tidak valid'; end if;
  v_tipe := case when it->>'diskonTipe' = 'RUPIAH' then 'RUPIAH' else 'PERSEN' end;
  begin
    v_nilai := coalesce((it->>'diskonNilai')::numeric, 0);
  exception when others then
    raise exception 'Diskon tidak valid';
  end;
  if v_nilai < 0 then raise exception 'Diskon tidak valid'; end if;
  v_sub := v_harga * v_qty;
  if v_tipe = 'PERSEN' then
    if v_nilai > 100 then raise exception 'Diskon persen maksimum 100%%'; end if;
    v_pot := round(v_sub * v_nilai / 100)::bigint;
  else
    v_pot := round(v_nilai)::bigint;
    if v_pot > v_sub then raise exception 'Potongan melebihi subtotal item'; end if;
  end if;
  return jsonb_build_object(
    'kode', left(v_kode, 40), 'nama', left(coalesce(it->>'nama', ''), 150),
    'harga', v_harga, 'qty', v_qty, 'tipe', v_tipe, 'nilai', v_nilai,
    'sub', v_sub, 'pot', v_pot, 'net', v_sub - v_pot);
end $$;

-- Tandai BATAL satu transaksi (tidak menghapus). Hanya pembuat atau ADMIN.
create or replace function pameran.f_batal_internal(
  p_event text, p_cabang text, p_tgl date, p_id text, p_alasan text, p_user text, p_role text)
returns jsonb
language plpgsql security definer set search_path = pameran, extensions as $$
declare t pameran.transaksi%rowtype;
begin
  -- p_tgl sengaja diabaikan: transaksi milik agenda (judul+cabang), bukan
  -- milik tanggal perangkat yang mengirim.
  select * into t from pameran.transaksi
   where id = p_id and event_norm = pameran.f_norm_event(p_event)
     and cabang = btrim(coalesce(p_cabang, ''))
   for update;
  if not found then return jsonb_build_object('ditemukan', false, 'sudah', false); end if;
  if not (upper(coalesce(p_role, '')) = 'ADMIN'
          or lower(t.kasir) = lower(coalesce(p_user, ''))) then
    raise exception 'Hanya pembuat transaksi atau admin yang boleh membatalkan';
  end if;
  if t.status = 'BATAL' then
    return jsonb_build_object('ditemukan', true, 'sudah', true);
  end if;
  update pameran.transaksi
     set status = 'BATAL', alasan_batal = p_alasan, dibatalkan_oleh = coalesce(p_user, ''),
         waktu_batal = now(), diperbarui = now()
   where id = t.id;
  return jsonb_build_object('ditemukan', true, 'sudah', false);
end $$;

-- p = {event, tgl, trx:{id, waktu, metode, items[], bayar, menggantikan?}}
-- Idempotent: ID yang sama dikirim ulang tidak menambah baris.
create or replace function pameran.f_simpan_transaksi(p jsonb, p_cabang text, p_user text, p_role text)
returns jsonb
language plpgsql security definer set search_path = pameran, extensions as $$
declare
  v_event text := btrim(coalesce(p->>'event', ''));
  tgl date;
  tgl_wib date;
  e pameran.event%rowtype;
  trx jsonb := coalesce(p->'trx', '{}'::jsonb);
  v_id text := coalesce(trx->>'id', '');
  metode text;
  items jsonb := coalesce(trx->'items', '[]'::jsonb);
  n integer;
  hits jsonb;
  it jsonb;
  i integer := 0;
  total bigint := 0;
  bayar numeric;
  waktu timestamptz := now();
  lama text;
  sudah boolean := false;
  lama_batal boolean := false;
  r jsonb;
begin
  if v_event = '' then raise exception 'Judul pameran kosong'; end if;
  tgl := case when coalesce(p->>'tgl', '') ~ '^\d{4}-\d{2}-\d{2}$'
              then pameran.f_tgl(p->>'tgl')
              else (now() at time zone 'Asia/Jakarta')::date end;
  -- Agenda menentukan periode pameran; tanggal dari perangkat hanya dipakai
  -- bila agenda belum pernah terdaftar.
  e := pameran.f_event_row(v_event, p_cabang, tgl);
  if v_id !~ '^[A-Za-z0-9_-]{6,40}$' then raise exception 'ID transaksi tidak valid'; end if;
  metode := upper(coalesce(trx->>'metode', ''));
  if metode not in ('TUNAI', 'QRIS', 'DEBIT', 'TRANSFER') then raise exception 'Metode bayar tidak valid'; end if;
  n := jsonb_array_length(items);
  if n < 1 or n > 100 then raise exception 'Item transaksi kosong atau terlalu banyak'; end if;
  begin
    waktu := coalesce((trx->>'waktu')::timestamptz, now());
  exception when others then
    waktu := now();
  end;

  -- Transaksi hanya boleh tercatat pada periode pameran yang disetel pengguna
  -- sejak awal (tanggal WIB, bukan zona waktu perangkat).
  tgl_wib := (waktu at time zone 'Asia/Jakarta')::date;
  if tgl_wib < e.tgl_mulai or tgl_wib > e.tgl_selesai then
    raise exception 'Tanggal transaksi % di luar periode pameran % s.d. %',
      tgl_wib, e.tgl_mulai, e.tgl_selesai;
  end if;
  tgl := tgl_wib;

  select jsonb_agg(pameran.f_hitung_item(x)) into hits from jsonb_array_elements(items) x;
  for it in select * from jsonb_array_elements(hits) loop
    total := total + (it->>'net')::bigint;
  end loop;

  begin
    bayar := (trx->>'bayar')::numeric;
  exception when others then
    bayar := null;
  end;
  if metode = 'TUNAI' then
    if bayar is null or bayar < total then raise exception 'Uang diterima kurang dari total'; end if;
  else
    bayar := total;
  end if;

  -- Kunci per ID agar dua perangkat yang mengirim ID sama tidak membuat baris dobel
  perform pg_advisory_xact_lock(hashtext(v_id));

  lama := nullif(btrim(coalesce(trx->>'menggantikan', '')), '');
  if lama is not null then
    r := pameran.f_batal_internal(v_event, p_cabang, tgl, lama, 'Dikoreksi → ' || v_id, p_user, p_role);
    lama_batal := coalesce((r->>'ditemukan')::boolean, false);
  end if;

  insert into pameran.transaksi
    (id, event, cabang, tgl, waktu, kasir, metode, total, bayar, kembali, status, menggantikan, diperbarui)
  values
    (v_id, v_event, btrim(coalesce(p_cabang, '')), tgl, waktu, coalesce(p_user, ''), metode,
     total, bayar::bigint, (bayar - total)::bigint, 'AKTIF', coalesce(lama, ''), now())
  on conflict (id) do nothing;

  if found then
    for it in select * from jsonb_array_elements(hits) loop
      insert into pameran.transaksi_item
        (trx_id, urut, kode, nama, harga, qty, diskon_tipe, diskon_nilai, diskon_rp, subtotal, net)
      values
        (v_id, i, it->>'kode', it->>'nama', (it->>'harga')::bigint, (it->>'qty')::integer,
         it->>'tipe', (it->>'nilai')::numeric, (it->>'pot')::bigint, (it->>'sub')::bigint, (it->>'net')::bigint);
      i := i + 1;
    end loop;
  else
    sudah := true;
  end if;

  return jsonb_build_object('tersimpan', v_id, 'sudah', sudah, 'total', total,
    'menggantikan', lama, 'menggantikanDibatalkan', lama_batal);
end $$;

create or replace function pameran.f_batalkan_transaksi(p jsonb, p_cabang text, p_user text, p_role text)
returns jsonb
language plpgsql security definer set search_path = pameran, extensions as $$
declare
  v_event text := btrim(coalesce(p->>'event', ''));
  v_id text := coalesce(p->>'id', '');
  alasan text := btrim(coalesce(p->>'alasan', ''));
  tgl date;
  r jsonb;
begin
  if v_event = '' then raise exception 'Judul pameran kosong'; end if;
  if length(alasan) < 3 or length(alasan) > 200 then raise exception 'Alasan pembatalan 3–200 karakter'; end if;
  tgl := pameran.f_tgl(p->>'tgl');
  r := pameran.f_batal_internal(v_event, p_cabang, tgl, v_id, alasan, p_user, p_role);
  if not coalesce((r->>'ditemukan')::boolean, false) then raise exception 'Transaksi tidak ditemukan'; end if;
  if not coalesce((r->>'sudah')::boolean, false) then
    perform pameran.f_catat('batalTransaksi', v_event || ' ' || btrim(p_cabang) || ' ' || v_id || ' — ' || alasan);
  end if;
  return jsonb_build_object('dibatalkan', v_id, 'sudah', coalesce((r->>'sudah')::boolean, false));
end $$;

-- p = {event, tgl} → daftar transaksi (aktif & batal) untuk cabang sesi
create or replace function pameran.f_get_transaksi(p_event text, p_cabang text, p_tgl date)
returns jsonb
language plpgsql security definer set search_path = pameran, extensions as $$
declare
  v_event text := btrim(coalesce(p_event, ''));
  v_cabang text := btrim(coalesce(p_cabang, ''));
  hasil jsonb;
begin
  if v_event = '' then raise exception 'Judul pameran kosong'; end if;
  select coalesce(jsonb_agg(x.j order by x.waktu, x.id), '[]'::jsonb) into hasil
    from (
      select t.id, t.waktu,
        jsonb_build_object(
          'id', t.id,
          'waktu', t.waktu,
          'kasirEmail', t.kasir,
          'metode', t.metode,
          'items', coalesce((
            select jsonb_agg(jsonb_build_object(
                     'kode', i.kode, 'nama', i.nama, 'harga', i.harga, 'qty', i.qty,
                     'diskonTipe', i.diskon_tipe, 'diskonNilai', i.diskon_nilai,
                     'diskon', i.diskon_rp, 'net', i.net, 'kategori', '', 'catatan', '')
                   order by i.urut, i.id)
              from pameran.transaksi_item i where i.trx_id = t.id), '[]'::jsonb),
          'subtotal', coalesce((select sum(i.subtotal) from pameran.transaksi_item i where i.trx_id = t.id), 0),
          'diskon', coalesce((select sum(i.diskon_rp) from pameran.transaksi_item i where i.trx_id = t.id), 0),
          'total', t.total,
          'bayar', t.bayar,
          'kembali', t.kembali,
          'deleted', t.status = 'BATAL',
          'batal', case when t.status = 'BATAL' then
                     jsonb_build_object('alasan', t.alasan_batal, 'oleh', t.dibatalkan_oleh, 'waktu', t.waktu_batal)
                   else null end,
          'menggantikan', t.menggantikan
        ) as j
        from pameran.transaksi t
       where t.event_norm = pameran.f_norm_event(v_event)
         and t.cabang = v_cabang
    ) x;
  return hasil;
end $$;

/* ---------------- Identitas: akun POS (Supabase Auth + profiles) ----------------
   Aplikasi pameran TIDAK menyimpan sandi sendiri. Pengguna login lewat
   Supabase Auth milik aplikasi POS, lalu setiap panggilan RPC membawa JWT.
   Identitas dibaca dari tabel POS:
     auth.users.id → public.profiles → public.roles, public.branches
   ------------------------------------------------------------------ */

-- Peran POS mana yang boleh membuka halaman Admin pameran?
-- Bila nama peran POS Anda lain (mis. "Pemilik Toko"), ubah pola di bawah.
create or replace function pameran.f_peran_admin(p_role text) returns boolean
language sql immutable as $$
  select coalesce(p_role, '') ~* '(admin|owner|manajer|manager|supervisor|superadmin)'
$$;
create or replace function pameran.f_peran_superadmin(p_role text) returns boolean
language sql immutable as $$
  select coalesce(p_role, '') ~* '(superadmin|super[_-]?admin|super admin)'
$$;

-- Identitas pemanggil, dari klaim JWT yang disetel PostgREST.
create or replace function pameran.f_akun() returns jsonb
language plpgsql security definer set search_path = pameran, public, extensions as $$
declare
  v_klaim jsonb;
  v_sub text;
  v_admin boolean;
  v_super boolean;
  r record;
begin
  begin
    v_klaim := nullif(current_setting('request.jwt.claims', true), '')::jsonb;
  exception when others then
    v_klaim := null;
  end;
  v_sub := coalesce(
    nullif(v_klaim->>'sub', ''),
    nullif(current_setting('request.jwt.claim.sub', true), ''));
  if v_sub is null then
    raise exception 'Sesi kedaluwarsa, silakan login ulang';
  end if;

  select p.id, u.email,
         coalesce(nullif(btrim(p.full_name), ''), split_part(coalesce(u.email, ''), '@', 1)) as nama,
         b.id as cabang_id,
         coalesce(b.name, 'Semua cabang') as cabang,
         coalesce(rn.name, '') as role_pos,
         p.is_active
    into r
    from public.profiles p
    left join auth.users u on u.id = p.id
    left join public.roles rn on rn.id = p.role_id
    left join public.branches b on b.id = p.branch_id
   where p.id::text = v_sub;

  if not found then
    raise exception 'Akun ini tidak memiliki profil di aplikasi POS';
  end if;
  if r.is_active is not true then
    raise exception 'Akun dinonaktifkan';
  end if;

  v_admin := pameran.f_peran_admin(r.role_pos);
  v_super := coalesce(r.role_pos, '') ~* '(superadmin|super[_-]?admin|super admin)';
  if not v_admin and not v_super and r.cabang_id is null then
    raise exception 'Akun belum ditetapkan ke cabang mana pun di POS';
  end if;

  return jsonb_build_object(
    'id', r.id, 'email', coalesce(r.email, ''), 'nama', r.nama,
    'cabang', r.cabang, 'cabang_id', r.cabang_id,
    'role', case when v_admin then 'ADMIN' else 'USER' end,
    'superadmin', coalesce(v_super, false), 'role_pos', coalesce(r.role_pos, ''));
end $$;

-- Daftar pengguna POS (baca saja; akun dibuat di aplikasi POS).
create or replace function pameran.f_list_users() returns jsonb
language plpgsql security definer set search_path = pameran, public, extensions as $$
declare hasil jsonb;
begin
  select coalesce(jsonb_agg(jsonb_build_object(
           'email', coalesce(u.email, ''),
           'nama', coalesce(p.full_name, ''),
           'cabang', coalesce(b.name, 'Semua cabang'),
           'role', case when pameran.f_peran_admin(rn.name) then 'ADMIN' else 'USER' end,
           'superadmin', pameran.f_peran_superadmin(rn.name),
           'role_pos', coalesce(rn.name, ''),
           'aktif', p.is_active) order by p.full_name, u.email),
         '[]'::jsonb)
    into hasil
    from public.profiles p
    left join auth.users u on u.id = p.id
    left join public.roles rn on rn.id = p.role_id
    left join public.branches b on b.id = p.branch_id;
  return hasil;
end $$;

create or replace function pameran.f_test(p_name text) returns jsonb
language plpgsql security definer set search_path = pameran, extensions as $$
declare v_id bigint;
begin
  if p_name = 'ping' then
    return jsonb_build_object(
      'pong', to_char(now() at time zone 'Asia/Jakarta', 'YYYY-MM-DD HH24:MI:SS'),
      'database', 'supabase');
  end if;
  if p_name = 'seedTest' then
    insert into pameran.master_produk (kode, nama, harga)
    values ('TEST-' || floor(extract(epoch from now()) * 1000)::text, 'Produk Tes', 10000)
    returning id into v_id;
    perform pameran.f_catat('seedTest', 'baris tes ditambahkan ke master_produk');
    return jsonb_build_object('barisDitambahkan', v_id);
  end if;
  raise exception 'Test tidak dikenal: %', coalesce(p_name, '');
end $$;

/* ---------------- Router RPC ----------------
   Satu pintu untuk semua aksi. Identitas selalu diambil dari JWT
   (tidak pernah dari payload), jadi pengguna tidak bisa mengaku
   sebagai akun/cabang lain.

   Aturan akses (versi 2):
     • SEMUA pengguna boleh MELIHAT agenda, produk, dan transaksi semua
       cabang (hanya baca). Cabang pada payload hanya dipakai untuk membaca.
     • Menulis (gabung agenda, produk, transaksi, hapus) hanya boleh pada
       cabang sendiri. SUPERADMIN boleh semua cabang.
     • Hapus agenda: admin cabang pemilik; agenda global 'Semua cabang'
       hanya superadmin.
     • Pulihkan judul yang dihapus: hanya superadmin.
   ------------------------------------------------------------------ */

create or replace function pameran.rpc_call(
  p_action text, p_payload jsonb default '{}'::jsonb)
returns jsonb
language plpgsql security definer set search_path = pameran, public, extensions as $$
declare
  a text := coalesce(p_action, '');
  p jsonb := coalesce(p_payload, '{}'::jsonb);
  akun jsonb;
  email text;
  peran text;
  v_super boolean;
  v_tulis text;         -- cabang tulis (milik sesi)
  v_baca text;          -- cabang baca (boleh disebut siapa pun)
  v_event text := btrim(coalesce(p->>'event', ''));
  v_norm text;
  v_pemilik text;
begin
  akun := pameran.f_akun();
  email := akun->>'email';
  peran := akun->>'role';
  v_super := coalesce((akun->>'superadmin')::boolean, false);

  if a = 'profilSaya' then
    return akun;
  end if;
  if a in ('listUsers', 'test') and peran <> 'ADMIN' then
    raise exception 'Halaman khusus Admin';
  end if;
  if a = 'pulihkanEvent' and not v_super then
    raise exception 'Hanya superadmin yang boleh memulihkan judul pameran';
  end if;

  -- Cabang tulis selalu dari profil POS; hanya superadmin yang boleh menyebut
  -- cabang lain. Cabang baca boleh disebut siapa saja (lihat saja).
  v_tulis := btrim(coalesce(akun->>'cabang', ''));
  v_baca := v_tulis;
  if nullif(btrim(coalesce(p->>'cabang', '')), '') is not null then
    v_baca := btrim(p->>'cabang');
    if v_super then v_tulis := v_baca; end if;
  end if;

  v_norm := pameran.f_norm_event(v_event);

  -- Agenda milik cabang lain hanya boleh dibaca.
  if a in ('simpanProdukPameran', 'hapusProdukPameran', 'simpanTransaksiPameran', 'batalkanTransaksiPameran')
     and not v_super
     and exists (select 1 from pameran.event e where e.event_norm = v_norm and e.cabang <> v_tulis)
     and not exists (select 1 from pameran.event e where e.event_norm = v_norm and e.cabang = v_tulis) then
    raise exception 'Pameran milik cabang lain — hanya bisa dilihat';
  end if;

  if a = 'hapusEvent' and not v_super then
    if peran <> 'ADMIN' then
      raise exception 'Hanya Admin yang boleh menghapus pameran';
    end if;
    if exists (select 1 from pameran.event e where e.event_norm = v_norm and e.cabang = 'Semua cabang') then
      raise exception 'Pameran global hanya boleh dihapus superadmin';
    end if;
    if exists (select 1 from pameran.event e where e.event_norm = v_norm and e.cabang <> v_tulis) then
      raise exception 'Pameran milik cabang lain — hanya bisa dilihat';
    end if;
  end if;

  -- Superadmin menghapus agenda cabang: tentukan cabang pemiliknya.
  if a = 'hapusEvent' and v_super and nullif(btrim(coalesce(p->>'cabang', '')), '') is null then
    select min(e.cabang) into v_pemilik from pameran.event e where e.event_norm = v_norm;
    v_tulis := coalesce(v_pemilik, btrim(coalesce(akun->>'cabang', '')));
  end if;

  case a
    when 'versiSkema' then return jsonb_build_object('versi', 2);
    when 'listUsers' then return pameran.f_list_users();
    when 'test' then return pameran.f_test(p->>'name');
    when 'cariMaster' then return pameran.cari_master(p->>'q', coalesce((p->>'exact')::boolean, false));
    when 'daftarEvent' then
      -- Semua cabang boleh melihat semua agenda.
      return pameran.f_daftar_event(v_tulis);
    when 'daftarEventDihapus' then
      return pameran.f_daftar_dihapus(case when v_super then '' else v_tulis end);
    when 'hapusEvent' then
      return pameran.f_hapus_event(v_event, v_tulis, email);
    when 'pulihkanEvent' then
      return pameran.f_pulihkan_event(v_event, coalesce(nullif(btrim(coalesce(p->>'cabang', '')), ''), 'Semua cabang'));
    when 'gabungEvent' then
      -- Identitas agenda = judul + cabang. Semua perangkat dengan akun/cabang
      -- sama otomatis memakai satu agenda (dan satu periode) yang sama.
      return pameran.f_gabung_event(v_event, v_tulis,
        pameran.f_tgl(p->>'tgl'),
        pameran.f_tgl(coalesce(nullif(btrim(coalesce(p->>'tglSelesai', '')), ''), p->>'tgl')),
        email);
    when 'getProdukPameran' then
      return pameran.f_get_produk_pameran(v_event, v_baca, pameran.f_tgl(p->>'tgl'));
    when 'simpanProdukPameran' then
      return pameran.f_simpan_produk_pameran(v_event, v_tulis, pameran.f_tgl(p->>'tgl'),
                                            p->>'kode', p->'harga', p->'jumlah', email);
    when 'hapusProdukPameran' then
      return pameran.f_hapus_produk_pameran(v_event, v_tulis, pameran.f_tgl(p->>'tgl'), p->>'kode');
    when 'getTransaksiPameran' then
      return pameran.f_get_transaksi(v_event, v_baca, pameran.f_tgl(p->>'tgl'));
    when 'simpanTransaksiPameran' then
      return pameran.f_simpan_transaksi(p, v_tulis, email, peran);
    when 'batalkanTransaksiPameran' then
      return pameran.f_batalkan_transaksi(p, v_tulis, email, peran);
    else
      raise exception 'Aksi tidak dikenal: %', a;
  end case;
end $$;

/* ---------------- Pintu masuk publik (dipanggil klien) ----------------
   PostgREST hanya mengekspos schema public secara default, jadi cukup
   satu pembungkus tipis di public. Isi schema pameran tetap tertutup.
   Tidak perlu mengubah "Exposed schemas" di dashboard — penting agar
   aplikasi POS yang memakai proyek ini tidak ikut berubah.            */

drop function if exists public.pameran_rpc_call(text, text, jsonb);

create or replace function public.pameran_rpc_call(
  p_action text, p_payload jsonb default '{}'::jsonb)
returns jsonb
language sql
security definer
set search_path = pameran, extensions
as $$ select pameran.rpc_call(p_action, p_payload) $$;

/* ---------------- Keamanan akses ----------------
   Semua tabel pameran tertutup: hanya fungsi SECURITY DEFINER di atas
   yang membacanya. Pengguna yang login (role `authenticated` Supabase)
   hanya boleh memanggil public.pameran_rpc_call; `anon` tidak boleh
   memanggil apa pun karena login memakai Supabase Auth.                  */

alter table pameran.master_produk    enable row level security;
alter table pameran.event            enable row level security;
alter table pameran.event_dihapus   enable row level security;
alter table pameran.produk_pameran   enable row level security;
alter table pameran.transaksi        enable row level security;
alter table pameran.transaksi_item   enable row level security;
alter table pameran.log_aktivitas    enable row level security;

revoke all on table pameran.master_produk    from anon, authenticated;
revoke all on table pameran.event            from anon, authenticated;
revoke all on table pameran.produk_pameran   from anon, authenticated;
revoke all on table pameran.transaksi        from anon, authenticated;
revoke all on table pameran.transaksi_item   from anon, authenticated;
revoke all on table pameran.log_aktivitas    from anon, authenticated;
revoke all on table pameran.event_dihapus    from anon, authenticated;
revoke all on sequence pameran.master_produk_id_seq, pameran.produk_pameran_id_seq,
  pameran.transaksi_item_id_seq, pameran.log_aktivitas_id_seq from anon, authenticated;

revoke execute on function pameran.rpc_call(text, jsonb) from public, anon, authenticated;
revoke execute on function pameran.f_akun() from public, anon, authenticated;
revoke execute on function pameran.f_peran_admin(text) from public, anon, authenticated;
revoke execute on function pameran.f_list_users() from public, anon, authenticated;
revoke execute on function pameran.f_test(text) from public, anon, authenticated;
revoke execute on function pameran.cari_master(text, boolean) from public, anon, authenticated;
revoke execute on function pameran.f_norm_kode(text) from public, anon, authenticated;
revoke execute on function pameran.f_kolom(regclass, text[]) from public, anon, authenticated;
revoke execute on function pameran.f_tipe_kolom(regclass, text) from public, anon, authenticated;
revoke execute on function pameran.f_sync_master_pos() from public, anon, authenticated;
revoke execute on function pameran.f_norm_event(text) from public, anon, authenticated;
revoke execute on function pameran.f_tgl(text) from public, anon, authenticated;
revoke execute on function pameran.f_int(jsonb, text) from public, anon, authenticated;
-- Fungsi ISBN dari skema lama dibuang; ISBN tidak dipakai aplikasi ini.
drop function if exists pameran.f_isbn13_dari10(text);
drop function if exists pameran.f_isbn10_dari13(text);
revoke execute on function pameran.f_varian(text) from public, anon, authenticated;
revoke execute on function pameran.f_catat(text, text) from public, anon, authenticated;
revoke execute on function pameran.f_event_row(text, text, date) from public, anon, authenticated;
revoke execute on function pameran.f_gabung_event(text, text, date, date, text) from public, anon, authenticated;
revoke execute on function pameran.f_daftar_event(text) from public, anon, authenticated;
revoke execute on function pameran.f_peran_superadmin(text) from public, anon, authenticated;
revoke execute on function pameran.f_daftar_semua_event() from public, anon, authenticated;
revoke execute on function pameran.f_daftar_dihapus(text) from public, anon, authenticated;
revoke execute on function pameran.f_hapus_event(text, text, text) from public, anon, authenticated;
revoke execute on function pameran.f_get_produk_pameran(text, text, date) from public, anon, authenticated;
revoke execute on function pameran.f_simpan_produk_pameran(text, text, date, text, jsonb, jsonb, text) from public, anon, authenticated;
revoke execute on function pameran.f_hapus_produk_pameran(text, text, date, text) from public, anon, authenticated;
revoke execute on function pameran.f_hitung_item(jsonb) from public, anon, authenticated;
revoke execute on function pameran.f_batal_internal(text, text, date, text, text, text, text) from public, anon, authenticated;
revoke execute on function pameran.f_simpan_transaksi(jsonb, text, text, text) from public, anon, authenticated;
revoke execute on function pameran.f_batalkan_transaksi(jsonb, text, text, text) from public, anon, authenticated;
revoke execute on function pameran.f_get_transaksi(text, text, date) from public, anon, authenticated;

-- Objek internal tidak boleh dijangkau lewat nama schema, bahkan bila
-- suatu saat ada fungsi yang lupa dicabut haknya.
revoke all on schema pameran from public, anon, authenticated;

-- Satu-satunya pintu untuk pengguna yang sudah login.
revoke execute on function public.pameran_rpc_call(text, jsonb) from public, anon;
grant execute on function public.pameran_rpc_call(text, jsonb) to authenticated;

/* ---------------- Berbagi tabel dengan aplikasi lain (opsional) ----------------
   Aplikasi POS tidak perlu ini: ia tidak menyentuh schema pameran.
   Bila nanti ada aplikasi lain yang harus MEMBACA data pameran:

     grant usage on schema pameran to app_lain;
     grant select on all tables in schema pameran to app_lain;

   Hanya baca — RLS tetap aktif dan tidak ada policy tulis untuk role itu.
   Jangan memberi `anon` akses apa pun ke schema ini.
   ------------------------------------------------------------------------------ */
