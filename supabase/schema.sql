-- ElectronPOS cloud database — Supabase schema (v3).
-- Paste into Supabase → SQL Editor → New query → Run. Safe to run again.
--
-- Supabase is the shop's main database; each till keeps a copy in SQLite so it
-- still works offline. Every till change is uploaded row by row into the
-- matching table below, and tills download each other's changes from here.
--
-- Every synced table has the till's columns (camelCase names become
-- snake_case: categoryId → category_id), plus:
--   sync_id            the row's id, the same on every till and here
--   shop_id            which shop the row belongs to
--   deleted            true once deleted on a till (rows are never removed)
--   device_id          which till changed it last
--   change_txid        the database transaction that last changed it
--   change_seq         a number that goes up on every change
--                      Tills download in (change_txid, change_seq) order,
--                      "everything after the last pair I saw", through
--                      sync_fetch(), which holds back rows that a transaction
--                      still running could overtake.
--   server_updated_at  when it last changed, by the server's clock
-- A product's stock is changed only by sync_stock(): tills send their stock
-- movements, so sales on two tills both count.
-- References between tables (a sale line's sale, a product's category) hold
-- the parent's sync_id.
--
-- sync_history keeps every version of every row, so anything changed or
-- deleted by mistake can be recovered.
--
-- Row Level Security: an account only sees and changes the shops it owns.

-- ---------------------------------------------------------------- shops
create table if not exists public.shops (
  id          uuid primary key,                    -- the shop's sync_id on the till
  owner_id    uuid not null default auth.uid()
              references auth.users (id) on delete cascade,
  name        text not null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

alter table public.shops enable row level security;

drop policy if exists "Owners read their shops" on public.shops;
create policy "Owners read their shops" on public.shops
  for select to authenticated
  using (owner_id = (select auth.uid()));

drop policy if exists "Owners create their shops" on public.shops;
create policy "Owners create their shops" on public.shops
  for insert to authenticated
  with check (owner_id = (select auth.uid()));

drop policy if exists "Owners update their shops" on public.shops;
create policy "Owners update their shops" on public.shops
  for update to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

grant select, insert, update on public.shops to authenticated;

-- Does the signed-in account own this shop? Used by every table's policies.
create or replace function public.owns_shop(p_shop uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.shops s
    where s.id = p_shop and s.owner_id = (select auth.uid())
  );
$$;
revoke all on function public.owns_shop(uuid) from public, anon;
grant execute on function public.owns_shop(uuid) to authenticated;

-- ------------------------------------------------- remove the v1 design
drop table if exists public.sync_rows;
drop function if exists public.sync_rows_touch();
drop sequence if exists public.sync_rows_seq;

-- ---------------------------------------------------------------- tables
-- Columns mirror the till's SQLite tables (src/db/db.ts). Dates stay as the
-- text the till wrote, so they come back exactly as they went up.

create table if not exists public.categories (
  sync_id     uuid primary key,
  shop_id     uuid not null references public.shops (id) on delete cascade,
  name        text not null,
  created_at  text not null
);

create table if not exists public.products (
  sync_id        uuid primary key,
  shop_id        uuid not null references public.shops (id) on delete cascade,
  name           text not null,
  sku            text not null,
  category_id    uuid not null references public.categories (sync_id),
  description    text not null default '',
  cost           numeric not null default 0,
  price          numeric not null default 0,
  unit           text not null default 'Each',
  tax_group      text not null default '15%',
  stock          numeric not null default 0,
  reorder_level  numeric not null default 0
);

create table if not exists public.customers (
  sync_id               uuid primary key,
  shop_id               uuid not null references public.shops (id) on delete cascade,
  customer_name         text not null,
  code                  text not null default '',
  customer_tinnumber    text not null default '',
  customer_vatnumber    text not null default '',
  customer_address      text not null default '',
  customer_phonenumber  text not null default '',
  customer_status       text not null default 'Active',
  created_at            text,
  updated_at            text
);

create table if not exists public.suppliers (
  sync_id                       uuid primary key,
  shop_id                       uuid not null references public.shops (id) on delete cascade,
  supplier_name                 text not null,
  supplier_tinnumber            text not null default '',
  supplier_vatnumber            text not null default '',
  supplier_address              text not null default '',
  supplier_phonenumber          text not null default '',
  supplier_contactperson        text not null default '',
  supplier_contactpersonnumber  text not null default '',
  type                          text not null default 'NA',
  created_at                    text,
  updated_at                    text
);

create table if not exists public.purchase_orders (
  sync_id                 uuid primary key,
  shop_id                 uuid not null references public.shops (id) on delete cascade,
  supplier_id             uuid references public.suppliers (sync_id),
  purchaseorder_date      text not null,
  payment_method          text not null default 'Credit',
  expected_date           text,
  delivery_instructions   text,
  supplier_invoicenumber  text,
  total                   numeric not null default 0,
  status                  text not null default 'pending',
  created_at              text,
  updated_at              text
);

create table if not exists public.purchase_order_item (
  sync_id            uuid primary key,
  shop_id            uuid not null references public.shops (id) on delete cascade,
  purchase_order_id  uuid not null references public.purchase_orders (sync_id),
  product_id         uuid references public.products (sync_id),
  product_name       text not null,
  measurement        text not null default 'Each',
  quantity           numeric not null default 0,
  unit_cost          numeric not null default 0,
  total_cost         numeric not null default 0,
  created_at         text,
  updated_at         text
);

create table if not exists public.g_r_v_s (
  sync_id                 uuid primary key,
  shop_id                 uuid not null references public.shops (id) on delete cascade,
  supplier_id             uuid references public.suppliers (sync_id),
  purchase_order_id       uuid references public.purchase_orders (sync_id),
  grn_date                text not null,
  payment_method          text not null default 'Credit',
  total                   text not null default '0',
  supplier_invoicenumber  text not null default '',
  status                  text not null default 'published',
  created_at              text,
  updated_at              text
);

create table if not exists public.stocks (
  sync_id       uuid primary key,
  shop_id       uuid not null references public.shops (id) on delete cascade,
  grv_id        uuid not null references public.g_r_v_s (sync_id),
  product_id    uuid references public.products (sync_id),
  product_name  text not null,
  measurement   text not null default 'Each',
  quantity      numeric not null default 0,
  unit_cost     numeric not null default 0,
  total_cost    numeric not null default 0,
  created_at    text,
  updated_at    text
);

create table if not exists public.sales (
  sync_id         uuid primary key,
  shop_id         uuid not null references public.shops (id) on delete cascade,
  subtotal        numeric not null default 0,
  tax             numeric not null default 0,
  total           numeric not null default 0,
  amount_paid     numeric not null default 0,
  change          numeric not null default 0,
  payment_method  text not null default 'Cash',
  user_name       text,
  customer_id     uuid references public.customers (sync_id),
  created_at      text not null,
  reversed        integer not null default 0,
  reversed_at     text
);

create table if not exists public.sale_items (
  sync_id       uuid primary key,
  shop_id       uuid not null references public.shops (id) on delete cascade,
  sale_id       uuid not null references public.sales (sync_id),
  product_id    uuid references public.products (sync_id),
  product_name  text not null,
  category_id   uuid references public.categories (sync_id),
  quantity      numeric not null default 0,
  unit_price    numeric not null default 0,
  line_total    numeric not null default 0
);

create table if not exists public.stock_adjustments (
  sync_id     uuid primary key,
  shop_id     uuid not null references public.shops (id) on delete cascade,
  product_id  uuid references public.products (sync_id),  -- null once the product is deleted
  type        text not null,          -- 'add' (received) | 'writeoff'
  quantity    numeric not null,       -- always positive
  note        text,
  created_at  text
);

-- Older versions required a product; a deleted product now keeps its history.
alter table public.stock_adjustments alter column product_id drop not null;

-- ---------------------------------------------------------------- history
create table if not exists public.sync_history (
  id          bigserial primary key,
  shop_id     uuid not null references public.shops (id) on delete cascade,
  table_name  text not null,
  sync_id     uuid not null,
  op          text not null,          -- 'insert' | 'update' | 'delete'
  row_data    jsonb not null,         -- the whole row as it was after the change
  device_id   text,
  changed_at  timestamptz not null default now()
);

create index if not exists sync_history_row_idx
  on public.sync_history (shop_id, table_name, sync_id, changed_at);

alter table public.sync_history enable row level security;

drop policy if exists "Owners read their history" on public.sync_history;
create policy "Owners read their history" on public.sync_history
  for select to authenticated
  using (public.owns_shop(shop_id));

-- Read-only for the app: history is only ever written by the trigger below.
grant select on public.sync_history to authenticated;

-- -------------------------------------------------------------- triggers
create sequence if not exists public.sync_change_seq;
grant usage on sequence public.sync_change_seq to authenticated;

-- Every write gets a fresh change number and the server's clock, and a row
-- can't be moved to another shop.
create or replace function public.sync_touch()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.change_seq := nextval('public.sync_change_seq');
  new.change_txid := pg_current_xact_id()::text::bigint;
  new.server_updated_at := now();
  if tg_op = 'UPDATE' then
    new.shop_id := old.shop_id;
  end if;
  return new;
end;
$$;

-- Keep a copy of every version in sync_history.
create or replace function public.sync_record_history()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.sync_history (shop_id, table_name, sync_id, op, row_data, device_id)
  values (
    new.shop_id,
    tg_table_name,
    new.sync_id,
    case
      when tg_op = 'INSERT' then 'insert'
      when new.deleted and not old.deleted then 'delete'
      else 'update'
    end,
    to_jsonb(new),
    new.device_id
  );
  return null;
end;
$$;

-- ------------------------------------------- shared setup for every table
do $$
declare
  t text;
begin
  foreach t in array array[
    'categories', 'products', 'customers', 'suppliers', 'purchase_orders',
    'purchase_order_item', 'g_r_v_s', 'stocks', 'sales', 'sale_items',
    'stock_adjustments'
  ] loop
    execute format('alter table public.%I add column if not exists deleted boolean not null default false', t);
    execute format('alter table public.%I add column if not exists device_id text', t);
    execute format('alter table public.%I add column if not exists change_seq bigint not null default nextval(%L)', t, 'public.sync_change_seq');
    execute format('alter table public.%I add column if not exists server_updated_at timestamptz not null default now()', t);
    execute format('alter table public.%I add column if not exists change_txid bigint not null default 0', t);
    execute format('create index if not exists %I on public.%I (shop_id, change_seq)', t || '_shop_seq_idx', t);
    execute format('create index if not exists %I on public.%I (shop_id, change_txid, change_seq)', t || '_shop_txid_idx', t);

    execute format('drop trigger if exists sync_touch on public.%I', t);
    execute format('create trigger sync_touch before insert or update on public.%I for each row execute function public.sync_touch()', t);
    execute format('drop trigger if exists sync_history on public.%I', t);
    execute format('create trigger sync_history after insert or update on public.%I for each row execute function public.sync_record_history()', t);

    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists "Owners read" on public.%I', t);
    execute format('create policy "Owners read" on public.%I for select to authenticated using (public.owns_shop(shop_id))', t);
    execute format('drop policy if exists "Owners add" on public.%I', t);
    execute format('create policy "Owners add" on public.%I for insert to authenticated with check (public.owns_shop(shop_id))', t);
    execute format('drop policy if exists "Owners change" on public.%I', t);
    execute format('create policy "Owners change" on public.%I for update to authenticated using (public.owns_shop(shop_id)) with check (public.owns_shop(shop_id))', t);

    -- No delete: deletions arrive as deleted = true and rows are kept.
    execute format('grant select, insert, update on public.%I to authenticated', t);
  end loop;
end;
$$;

-- -------------------------------------------------------------- download
-- Rows of one table after the till's (change_txid, change_seq) position.
-- Only rows from transactions older than every transaction still running are
-- returned: one still running can't commit a row before them, so a till that
-- moves its position past them never misses one. Row Level Security applies
-- (security invoker). p_skip_device leaves out the asking till's own changes.
create or replace function public.sync_fetch(
  p_table text,
  p_shop uuid,
  p_after_txid bigint,
  p_after_seq bigint,
  p_skip_device text,
  p_limit integer
)
returns setof jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  horizon bigint := pg_snapshot_xmin(pg_current_snapshot())::text::bigint;
begin
  if p_table not in (
    'categories', 'products', 'customers', 'suppliers', 'purchase_orders',
    'purchase_order_item', 'g_r_v_s', 'stocks', 'sales', 'sale_items',
    'stock_adjustments'
  ) then
    raise exception 'not a synced table: %', p_table using errcode = '42P01';
  end if;
  return query execute format(
    'select to_jsonb(t) from public.%I t
     where t.shop_id = $1
       and t.change_txid < $2
       and (t.change_txid > $3 or (t.change_txid = $3 and t.change_seq > $4))
       and ($5::text is null or t.device_id is null or t.device_id <> $5)
     order by t.change_txid, t.change_seq
     limit $6',
    p_table
  ) using p_shop, horizon, p_after_txid, p_after_seq, p_skip_device, least(p_limit, 1000);
end;
$$;
revoke all on function public.sync_fetch(text, uuid, bigint, bigint, text, integer) from public, anon;
grant execute on function public.sync_fetch(text, uuid, bigint, bigint, text, integer) to authenticated;

-- ----------------------------------------------------------------- stock
-- How much of each till's movement total has been applied, per product.
-- `counter` is the till's stock key (a new one after a restore).
create table if not exists public.sync_stock_totals (
  product_id  uuid not null references public.products (sync_id) on delete cascade,
  counter     text not null,
  total       numeric not null default 0,
  primary key (product_id, counter)
);
-- No policies: only sync_stock() below reads or writes it.
alter table public.sync_stock_totals enable row level security;
revoke all on public.sync_stock_totals from anon, authenticated;

-- Stock only changes through sync_stock(). A till uploading a product it
-- already has here can't overwrite another till's sales with an old number.
create or replace function public.sync_keep_stock()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if coalesce(current_setting('sync.stock_write', true), '') <> 'on' then
    new.stock := old.stock;
  end if;
  return new;
end;
$$;
drop trigger if exists sync_keep_stock on public.products;
create trigger sync_keep_stock before update on public.products
  for each row execute function public.sync_keep_stock();

-- p_rows: [{ "sync_id", "total", "stock" }]. Normally adds the difference
-- between each product's movement total and the last total received under
-- p_counter (sending the same total twice changes nothing). With p_set, sets
-- the stock outright (a shop's first upload to this project). Returns the
-- products changed; ones not uploaded yet are skipped and sent again later.
create or replace function public.sync_stock(
  p_shop uuid,
  p_counter text,
  p_rows jsonb,
  p_set boolean
)
returns setof uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  r record;
  prev numeric;
begin
  if not public.owns_shop(p_shop) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  perform set_config('sync.stock_write', 'on', true);
  for r in
    select (e ->> 'sync_id')::uuid as id,
           coalesce((e ->> 'total')::numeric, 0) as total,
           (e ->> 'stock')::numeric as stock
    from jsonb_array_elements(p_rows) e
  loop
    perform 1 from public.products p
      where p.sync_id = r.id and p.shop_id = p_shop
      for update;
    if not found then
      continue;
    end if;
    if p_set then
      update public.products p
        set stock = coalesce(r.stock, p.stock), device_id = null
        where p.sync_id = r.id;
    else
      select t.total into prev from public.sync_stock_totals t
        where t.product_id = r.id and t.counter = p_counter;
      -- device_id = null: every till downloads the new figure, this one too.
      update public.products p
        set stock = p.stock + (r.total - coalesce(prev, 0)), device_id = null
        where p.sync_id = r.id;
    end if;
    insert into public.sync_stock_totals (product_id, counter, total)
      values (r.id, p_counter, r.total)
      on conflict (product_id, counter) do update set total = excluded.total;
    return next r.id;
  end loop;
  perform set_config('sync.stock_write', 'off', true);
end;
$$;
revoke all on function public.sync_stock(uuid, text, jsonb, boolean) from public, anon;
grant execute on function public.sync_stock(uuid, text, jsonb, boolean) to authenticated;

-- Make the API see the new functions straight away.
notify pgrst, 'reload schema';
