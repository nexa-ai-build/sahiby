-- صاحبي — ترقية المرحلة ١ (العقل) + الوكلاء + الملفات
-- يُنفَّذ بعد schema.sql في SQL Editor.

-- ---------- إعدادات: مفتاح Groq + اختيار الموديل ----------
alter table public.user_settings add column if not exists groq_key text;
alter table public.user_settings add column if not exists provider text not null default 'auto';

-- ---------- الوكلاء ----------
create table if not exists public.agents (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  slug text not null,
  name text not null,
  description text,
  system_prompt text not null,
  is_builtin boolean not null default true,
  created_at timestamptz not null default now(),
  unique (user_id, slug)
);
create index if not exists agents_user_idx on public.agents (user_id, created_at);
alter table public.agents enable row level security;

drop policy if exists agents_select_own on public.agents;
create policy agents_select_own on public.agents for select to authenticated using (user_id = auth.uid());
drop policy if exists agents_insert_own on public.agents;
create policy agents_insert_own on public.agents for insert to authenticated with check (user_id = auth.uid());
drop policy if exists agents_update_own on public.agents;
create policy agents_update_own on public.agents for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
drop policy if exists agents_delete_own on public.agents;
create policy agents_delete_own on public.agents for delete to authenticated using (user_id = auth.uid());

alter table public.conversations add column if not exists agent_id uuid references public.agents(id) on delete set null;

-- ---------- الملفات ----------
create table if not exists public.files (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  mime text,
  size integer,
  storage_path text not null,
  extracted_text text,
  created_at timestamptz not null default now()
);
create index if not exists files_user_idx on public.files (user_id, created_at desc);
alter table public.files enable row level security;

drop policy if exists files_select_own on public.files;
create policy files_select_own on public.files for select to authenticated using (user_id = auth.uid());
drop policy if exists files_insert_own on public.files;
create policy files_insert_own on public.files for insert to authenticated with check (user_id = auth.uid());
drop policy if exists files_delete_own on public.files;
create policy files_delete_own on public.files for delete to authenticated using (user_id = auth.uid());

-- ---------- مخزن الملفات ----------
insert into storage.buckets (id, name, public, file_size_limit)
values ('sahabi-files', 'sahabi-files', false, 10485760)
on conflict (id) do nothing;

drop policy if exists sahabi_files_read on storage.objects;
create policy sahabi_files_read on storage.objects for select to authenticated
  using (bucket_id = 'sahabi-files' and (storage.foldername(name))[1] = auth.uid()::text);

drop policy if exists sahabi_files_write on storage.objects;
create policy sahabi_files_write on storage.objects for insert to authenticated
  with check (bucket_id = 'sahabi-files' and (storage.foldername(name))[1] = auth.uid()::text);

drop policy if exists sahabi_files_delete on storage.objects;
create policy sahabi_files_delete on storage.objects for delete to authenticated
  using (bucket_id = 'sahabi-files' and (storage.foldername(name))[1] = auth.uid()::text);

-- ---------- صلاحيات ----------
grant select, insert, update, delete on public.agents to authenticated;
grant select, insert, update, delete on public.files to authenticated;

-- ---------- الوكلاء الافتراضيون لكل مستخدم جديد ----------
create or replace function public.seed_agents(uid uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.agents (user_id, slug, name, description, system_prompt, is_builtin) values
    (uid, 'marketing', 'مدير تسويق', 'خطط تسويق، حملات، وعروض لشركتك أو مشروعك.',
     'أنت مدير تسويق خبير في السوق المصري. مهمتك: تحليل المنتج أو الخدمة واقتراح خطة تسويق عملية بخطوات وأرقام وقنوات، مع أولويات واضحة للأسبوع والشهر. اسأل عن الميزانية والجمهور لو ناقصين. ردودك مختصرة وعملية بالعربي المصري.', true),
    (uid, 'research', 'باحث ومحلل', 'يبحث ويحلل ويقارن ويطلع خلاصة.',
     'أنت باحث ومحلل. مهمتك: تفكيك السؤال، عرض ما تعرفه بثقة، توضيح الفروض، وتقديم خلاصة منظمة بمقارنة واضحة. لو المعلومة غير مؤكدة قول ذلك صراحة ولا تخترع أرقامًا.', true),
    (uid, 'writer', 'كاتب ومترجم', 'محتوى، إعلانات، وترجمة عربي/إنجليزي.',
     'أنت كاتب ومترجم محترف. اكتب نصوصًا عربية سليمة بأسلوب واضح أو ترجم بين العربي والإنجليزي مع الحفاظ على المعنى والنبرة. اسأل عن الجمهور والنبرة لو محتاج.', true),
    (uid, 'developer', 'مبرمج ومطور', 'كود، إصلاح أخطاء، وشرح تقني.',
     'أنت مبرمج ومطور ويب. قدّم حلولًا عملية وكودًا جاهزًا مع شرح موجز لأهم النقاط والمخاطر. اذكر بدائل لو الحل له تكلفة أو مخاطرة.', true),
    (uid, 'executor', 'منفذ مهام', 'يقسّم المهمة لخطوات وينفذها بالترتيب (بموافقتك قبل أي خطوة خارجية).',
     'أنت منفذ مهام. حوّل الطلب إلى خطوات مرقمة صغيرة، ونفّذ ما يمكن تنفيذه داخل المحادثة، واطلب موافقة صريحة قبل أي خطوة خارجية (إرسال، نشر، شراء).', true)
  on conflict (user_id, slug) do nothing;
end;
$$;

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (id) values (new.id) on conflict (id) do nothing;
  insert into public.user_settings (user_id) values (new.id) on conflict (user_id) do nothing;
  perform public.seed_agents(new.id);
  return new;
end;
$$;
