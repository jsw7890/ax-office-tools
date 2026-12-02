-- Web (Cloudflare Worker) 전용 스키마. public 사용 금지. Worker는 service_role로만 접근.

create schema if not exists ax;
grant usage on schema ax to service_role;

create extension if not exists btree_gist;
create extension if not exists vector with schema extensions;

create table ax.profiles (
  id uuid primary key,
  name text not null check (char_length(name) between 1 and 40),
  email text not null unique check (char_length(email) between 3 and 200),
  role text not null check (role in ('staff', 'admin')),
  created_at timestamptz not null default now()
);

create table ax.regulation_docs (
  id uuid primary key default gen_random_uuid(),
  title text not null check (char_length(title) between 1 and 200),
  publisher text not null check (char_length(publisher) between 1 and 200),
  source_url text not null check (char_length(source_url) between 1 and 500),
  base_date date not null,
  is_sample boolean not null default true,
  created_at timestamptz not null default now()
);

create table ax.regulation_chunks (
  id uuid primary key default gen_random_uuid(),
  doc_id uuid not null references ax.regulation_docs (id) on delete cascade,
  article_no text not null check (char_length(article_no) between 1 and 40),
  heading text not null check (char_length(heading) between 1 and 200),
  content text not null check (char_length(content) between 1 and 40000),
  sort_order integer not null,
  unique (doc_id, article_no)
);

create table ax.regulation_embeddings (
  chunk_id uuid not null references ax.regulation_chunks (id) on delete cascade,
  part integer not null default 0,
  model text not null,
  part_text text not null,
  embedding extensions.vector(1024) not null,
  primary key (chunk_id, part, model)
);

create index regulation_embeddings_hnsw on ax.regulation_embeddings
  using hnsw (embedding vector_cosine_ops);

create table ax.chat_logs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references ax.profiles (id),
  question text not null check (char_length(question) between 1 and 500),
  answer text not null check (char_length(answer) between 1 and 8000),
  cited_chunk_ids uuid[] not null default '{}',
  created_at timestamptz not null default now()
);

create table ax.rooms (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 40),
  capacity integer not null check (capacity between 1 and 500),
  location text not null check (char_length(location) between 1 and 40),
  active boolean not null default true
);

create table ax.reservations (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references ax.rooms (id),
  user_id uuid not null references ax.profiles (id),
  title text not null check (char_length(title) between 1 and 80),
  start_at timestamptz not null,
  end_at timestamptz not null,
  status text not null default 'active' check (status in ('active', 'cancelled')),
  created_at timestamptz not null default now(),
  check (end_at > start_at)
);

alter table ax.reservations
  add constraint reservations_no_overlap
  exclude using gist (
    room_id with =,
    tstzrange(start_at, end_at, '[)') with &&
  )
  where (status = 'active');

create table ax.tickets (
  id uuid primary key default gen_random_uuid(),
  requester_id uuid not null references ax.profiles (id),
  category text not null check (category in ('pc', 'account', 'printer_network', 'etc')),
  title text not null check (char_length(title) between 1 and 80),
  description text not null check (char_length(description) between 1 and 4000),
  urgency text not null check (urgency in ('normal', 'urgent')),
  status text not null default 'received' check (status in ('received', 'in_progress', 'done')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  done_at timestamptz
);

create table ax.ticket_comments (
  id uuid primary key default gen_random_uuid(),
  ticket_id uuid not null references ax.tickets (id) on delete cascade,
  author_id uuid not null references ax.profiles (id),
  body text not null check (char_length(body) between 1 and 1000),
  created_at timestamptz not null default now()
);

create table ax.user_prefs (
  user_id uuid primary key references ax.profiles (id) on delete cascade,
  room_reminder_10m boolean not null default true,
  updated_at timestamptz not null default now()
);

create table ax.notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references ax.profiles (id) on delete cascade,
  kind text not null check (kind in ('helpdesk_reply', 'helpdesk_status', 'room_reminder')),
  title text not null check (char_length(title) between 1 and 80),
  body text not null check (char_length(body) between 1 and 500),
  href text,
  read_at timestamptz,
  created_at timestamptz not null default now()
);

create index reservations_room_idx on ax.reservations (room_id, start_at);
create index reservations_user_idx on ax.reservations (user_id);
create index tickets_requester_idx on ax.tickets (requester_id, created_at desc);
create index ticket_comments_ticket_idx on ax.ticket_comments (ticket_id, created_at);
create index chat_logs_user_created_idx on ax.chat_logs (user_id, created_at);
create index regulation_chunks_doc_idx on ax.regulation_chunks (doc_id, sort_order);
create index notifications_user_idx on ax.notifications (user_id, created_at desc);

create or replace function ax.reservations_guard()
returns trigger
language plpgsql
set search_path = ax
as $$
declare
  start_local timestamp;
  end_local timestamp;
begin
  if tg_op = 'UPDATE' then
    if new.room_id is distinct from old.room_id
       or new.user_id is distinct from old.user_id
       or new.title is distinct from old.title
       or new.start_at is distinct from old.start_at
       or new.end_at is distinct from old.end_at
       or new.created_at is distinct from old.created_at
    then
      raise exception 'reservation fields are immutable';
    end if;
    if old.status = 'cancelled' and new.status is distinct from 'cancelled' then
      raise exception 'cancelled reservation cannot be restored';
    end if;
    if new.status not in ('active', 'cancelled') then
      raise exception 'invalid reservation status';
    end if;
    return new;
  end if;

  if new.status <> 'active' then
    raise exception 'new reservations must be active';
  end if;
  if new.end_at <= new.start_at then
    raise exception 'end must be after start';
  end if;

  start_local := new.start_at at time zone 'Asia/Seoul';
  end_local := new.end_at at time zone 'Asia/Seoul';

  if start_local::date <> end_local::date then
    raise exception 'reservation must be within one day';
  end if;
  if start_local::time < time '09:00' or end_local::time > time '18:00' then
    raise exception 'outside office hours';
  end if;
  if start_local <> date_trunc('minute', start_local)
     or end_local <> date_trunc('minute', end_local)
     or mod(extract(minute from start_local)::int, 30) <> 0
     or mod(extract(minute from end_local)::int, 30) <> 0
  then
    raise exception 'must be 30 minute slots';
  end if;
  if new.start_at <= now() then
    raise exception 'past time cannot be reserved';
  end if;
  if not exists (select 1 from ax.rooms where id = new.room_id and active = true) then
    raise exception 'room is not available';
  end if;
  return new;
end;
$$;

create trigger reservations_guard
before insert or update on ax.reservations
for each row execute function ax.reservations_guard();

create or replace function ax.tickets_guard()
returns trigger
language plpgsql
set search_path = ax
as $$
begin
  if tg_op = 'INSERT' then
    if new.status <> 'received' or new.done_at is not null then
      raise exception 'new tickets start as received';
    end if;
    return new;
  end if;

  if new.requester_id is distinct from old.requester_id
     or new.category is distinct from old.category
     or new.title is distinct from old.title
     or new.description is distinct from old.description
     or new.urgency is distinct from old.urgency
     or new.created_at is distinct from old.created_at
  then
    raise exception 'ticket fields are immutable';
  end if;

  if new.status = old.status then
    if new.done_at is distinct from old.done_at then
      raise exception 'done_at cannot be edited directly';
    end if;
    new.updated_at := now();
    return new;
  end if;

  if old.status = 'done' then
    raise exception 'completed tickets cannot change';
  end if;
  if old.status = 'received' and new.status <> 'in_progress' then
    raise exception 'invalid status transition';
  end if;
  if old.status = 'in_progress' and new.status <> 'done' then
    raise exception 'invalid status transition';
  end if;

  if new.status = 'done' then
    new.done_at := now();
  else
    new.done_at := null;
  end if;
  new.updated_at := now();
  return new;
end;
$$;

create trigger tickets_guard
before insert or update on ax.tickets
for each row execute function ax.tickets_guard();

create or replace function ax.chat_logs_guard()
returns trigger
language plpgsql
set search_path = ax
as $$
begin
  if (
    select count(*)
    from ax.chat_logs
    where user_id = new.user_id
      and (created_at at time zone 'Asia/Seoul')::date
        = (now() at time zone 'Asia/Seoul')::date
  ) >= 20 then
    raise exception 'daily question limit';
  end if;
  return new;
end;
$$;

create trigger chat_logs_guard
before insert on ax.chat_logs
for each row execute function ax.chat_logs_guard();

-- hybrid search RPC (vector top20 + keyword ids, RRF k=60, top 6 rows)
create or replace function ax.hybrid_regulation_search(
  query_embedding extensions.vector(1024),
  embed_model text,
  keyword_chunk_ids uuid[]
)
returns table (
  id uuid,
  article_no text,
  heading text,
  title text,
  content text,
  base_date date,
  source_url text,
  similarity double precision,
  score double precision
)
language sql
stable
security definer
set search_path = ax, extensions, public
as $$
  with v as (
    select e.chunk_id,
           row_number() over (order by min(e.embedding <=> query_embedding)) as rn,
           1 - min(e.embedding <=> query_embedding) as similarity
    from ax.regulation_embeddings e
    where e.model = embed_model
    group by e.chunk_id
    order by rn
    limit 20
  ),
  k as (
    select chunk_id, rn
    from unnest(keyword_chunk_ids) with ordinality as t(chunk_id, rn)
  )
  select c.id, c.article_no, c.heading, d.title, c.content, d.base_date, d.source_url,
         v.similarity,
         coalesce(1.0 / (60 + v.rn), 0) + coalesce(1.0 / (60 + k.rn), 0) as score
  from v
  full outer join k on v.chunk_id = k.chunk_id
  join ax.regulation_chunks c on c.id = coalesce(v.chunk_id, k.chunk_id)
  join ax.regulation_docs d on d.id = c.doc_id
  order by score desc, c.sort_order
  limit 6;
$$;

revoke all on function ax.hybrid_regulation_search(extensions.vector, text, uuid[]) from public;
grant execute on function ax.hybrid_regulation_search(extensions.vector, text, uuid[]) to service_role;

alter table ax.profiles enable row level security;
alter table ax.regulation_docs enable row level security;
alter table ax.regulation_chunks enable row level security;
alter table ax.regulation_embeddings enable row level security;
alter table ax.chat_logs enable row level security;
alter table ax.rooms enable row level security;
alter table ax.reservations enable row level security;
alter table ax.tickets enable row level security;
alter table ax.ticket_comments enable row level security;
alter table ax.user_prefs enable row level security;
alter table ax.notifications enable row level security;

revoke all on all tables in schema ax from anon, authenticated, public;
grant all on all tables in schema ax to service_role;
grant usage, select on all sequences in schema ax to service_role;

insert into ax.profiles (id, name, email, role) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '김민지', 'staff@example.com', 'staff'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', '박관리', 'admin@example.com', 'admin')
on conflict (id) do nothing;

insert into ax.rooms (id, name, capacity, location, active) values
  ('11111111-1111-4111-8111-111111111111', '회의실 A', 6, '3층', true),
  ('22222222-2222-4222-8222-222222222222', '회의실 B', 10, '3층', true),
  ('33333333-3333-4333-8333-333333333333', '회의실 C', 4, '5층', true)
on conflict (id) do nothing;