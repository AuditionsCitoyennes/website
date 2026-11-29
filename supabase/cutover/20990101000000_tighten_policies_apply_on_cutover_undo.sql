-- Undoes 20990101000000_tighten_policies_apply_on_cutover.sql: the public key
-- and signed-in accounts' tokens get back what the migrations up to
-- 20261127110600 give them, and the 28 policies come back as they were.
-- NOT A MIGRATION, like the file it undoes.
--
-- Applied the same way (Supabase → SQL Editor, the whole file, Run: one
-- transaction), on the project the cutover was applied to, when the previous
-- site has to come back (docs/production.md, "Switch day"). The previous
-- site then reads and writes again as before the cutover. `npm run db:check --
-- cutover` applies both files and checks that the grants and policies come
-- back exactly as they were.

set local lock_timeout = '200ms';

do $$
begin
  if exists (
    select 1 from pg_catalog.pg_policy
     where polrelid = 'public.auditions'::pg_catalog.regclass and polname = 'Public read auditions'
  ) then
    raise exception 'the policies are in place: the cutover is not applied here';
  end if;
end
$$;

-- Tables and views.
grant select on table public.auditions to anon;
grant select, insert, update, delete on table public.auditions to authenticated;
grant select (id, audition_id, person_name, person_info, content, topics, verification_status, created_by, created_at)
  on table public.testimonies to anon, authenticated;
grant insert, update, delete on table public.testimonies to authenticated;
grant select, insert, delete on table public.user_roles to authenticated;
grant select on table public.audition_testimony_counts, public.distinct_testimony_topics to anon, authenticated;

-- Functions: the policies' helpers and two trigger functions for everyone,
-- the verification page's three for the public key, the old admin pages' for
-- signed-in accounts.
grant execute on function
  public.is_admin(), public.is_super_admin(), public.is_online_audition(uuid),
  public.has_verified_testimony(uuid), public.drop_emptied_audition(), public.handle_updated_at()
  to public, anon, authenticated;
grant execute on function
  public.testimony_for_verification(text), public.verify_testimony_by_token(text, jsonb),
  public.reject_testimony_by_token(text)
  to anon, authenticated;
grant execute on function
  public.admin_testimonies(uuid, uuid), public.get_audit_log(integer, integer),
  public.get_pending_registrations(), public.get_user_roles_with_details(),
  public.insert_audit_log(uuid, text, text, text, jsonb)
  to authenticated;

-- The policies, as the migrations left them.
create policy super_admin_read_audit_log on public.audit_log
  as permissive for select to public
  using (( SELECT public.is_super_admin() AS is_super_admin));

create policy "Admin delete auditions" on public.auditions
  as permissive for delete to public
  using (( SELECT public.is_admin() AS is_admin));
create policy "Admin insert auditions" on public.auditions
  as permissive for insert to public
  with check (( SELECT public.is_admin() AS is_admin));
create policy "Admin update auditions" on public.auditions
  as permissive for update to public
  using (( SELECT public.is_admin() AS is_admin));
create policy "Auditions are added under their author's name" on public.auditions
  as restrictive for insert to anon, authenticated
  with check ((( SELECT public.is_super_admin() AS is_super_admin) OR (created_by = ( SELECT auth.uid() AS uid))));
create policy "Auditions are changed by their author and super admins" on public.auditions
  as restrictive for update to anon, authenticated
  using ((( SELECT public.is_super_admin() AS is_super_admin) OR (created_by = ( SELECT auth.uid() AS uid))))
  with check ((( SELECT public.is_super_admin() AS is_super_admin) OR ((created_by = ( SELECT auth.uid() AS uid)) AND (NOT audition_en_ligne))));
create policy "Auditions are deleted by their author and super admins" on public.auditions
  as restrictive for delete to anon, authenticated
  using ((( SELECT public.is_super_admin() AS is_super_admin) OR (created_by = ( SELECT auth.uid() AS uid))));
create policy "Draft auditions are read by their author and super admins" on public.auditions
  as restrictive for select to anon, authenticated
  using (((status = 'published'::public.audition_status) OR ( SELECT public.is_super_admin() AS is_super_admin) OR (( SELECT public.is_admin() AS is_admin) AND (created_by = ( SELECT auth.uid() AS uid)))));
create policy "Online auditions are changed by admins only" on public.auditions
  as restrictive for update to anon, authenticated
  using (((NOT audition_en_ligne) OR ( SELECT public.is_admin() AS is_admin) OR ( SELECT public.is_super_admin() AS is_super_admin)))
  with check (((NOT audition_en_ligne) OR ( SELECT public.is_admin() AS is_admin) OR ( SELECT public.is_super_admin() AS is_super_admin)));
create policy "Online auditions are created by the server only" on public.auditions
  as restrictive for insert to anon, authenticated
  with check ((NOT audition_en_ligne));
create policy "Online auditions are deleted by admins only" on public.auditions
  as restrictive for delete to anon, authenticated
  using (((NOT audition_en_ligne) OR ( SELECT public.is_admin() AS is_admin) OR ( SELECT public.is_super_admin() AS is_super_admin)));
create policy "Online auditions are public once one testimony is verified" on public.auditions
  as restrictive for select to anon, authenticated
  using (((NOT audition_en_ligne) OR ( SELECT public.is_admin() AS is_admin) OR ( SELECT public.is_super_admin() AS is_super_admin) OR public.has_verified_testimony(id)));
create policy "Public read auditions" on public.auditions
  as permissive for select to public
  using (true);

create policy "Admin delete testimonies" on public.testimonies
  as permissive for delete to public
  using (( SELECT public.is_admin() AS is_admin));
create policy "Admin insert testimonies" on public.testimonies
  as permissive for insert to public
  with check (( SELECT public.is_admin() AS is_admin));
create policy "Admin update testimonies" on public.testimonies
  as permissive for update to public
  using (( SELECT public.is_admin() AS is_admin));
create policy "Draft testimonies are read by their authors and super admins" on public.testimonies
  as restrictive for select to anon, authenticated
  using ((( SELECT public.is_super_admin() AS is_super_admin) OR (EXISTS ( SELECT 1
   FROM public.auditions a
  WHERE ((a.id = testimonies.audition_id) AND (a.status = 'published'::public.audition_status)))) OR (( SELECT public.is_admin() AS is_admin) AND ((created_by = ( SELECT auth.uid() AS uid)) OR (EXISTS ( SELECT 1
   FROM public.auditions a
  WHERE ((a.id = testimonies.audition_id) AND (a.created_by = ( SELECT auth.uid() AS uid)))))))));
create policy "Online testimonies are added by admins only" on public.testimonies
  as restrictive for insert to anon, authenticated
  with check ((( SELECT public.is_admin() AS is_admin) OR ( SELECT public.is_super_admin() AS is_super_admin) OR (NOT public.is_online_audition(audition_id))));
create policy "Online testimonies are changed by admins only" on public.testimonies
  as restrictive for update to anon, authenticated
  using ((( SELECT public.is_admin() AS is_admin) OR ( SELECT public.is_super_admin() AS is_super_admin) OR (NOT public.is_online_audition(audition_id))))
  with check ((( SELECT public.is_admin() AS is_admin) OR ( SELECT public.is_super_admin() AS is_super_admin) OR (NOT public.is_online_audition(audition_id))));
create policy "Online testimonies are deleted by admins only" on public.testimonies
  as restrictive for delete to anon, authenticated
  using ((( SELECT public.is_admin() AS is_admin) OR ( SELECT public.is_super_admin() AS is_super_admin) OR (NOT public.is_online_audition(audition_id))));
create policy "Online testimonies are public once verified" on public.testimonies
  as restrictive for select to anon, authenticated
  using ((( SELECT public.is_admin() AS is_admin) OR ( SELECT public.is_super_admin() AS is_super_admin) OR (verification_status = 'verified'::text) OR (EXISTS ( SELECT 1
   FROM public.auditions a
  WHERE ((a.id = testimonies.audition_id) AND (NOT a.audition_en_ligne))))));
create policy "Public read testimonies" on public.testimonies
  as permissive for select to public
  using (true);
create policy "Testimonies are added to one's own auditions" on public.testimonies
  as restrictive for insert to anon, authenticated
  with check ((( SELECT public.is_super_admin() AS is_super_admin) OR (EXISTS ( SELECT 1
   FROM public.auditions a
  WHERE ((a.id = testimonies.audition_id) AND (a.created_by = ( SELECT auth.uid() AS uid)))))));
create policy "Testimonies are changed by their authors and super admins" on public.testimonies
  as restrictive for update to anon, authenticated
  using ((( SELECT public.is_super_admin() AS is_super_admin) OR (created_by = ( SELECT auth.uid() AS uid)) OR (EXISTS ( SELECT 1
   FROM public.auditions a
  WHERE ((a.id = testimonies.audition_id) AND (a.created_by = ( SELECT auth.uid() AS uid)))))));
create policy "Testimonies are deleted by their authors and super admins" on public.testimonies
  as restrictive for delete to anon, authenticated
  using ((( SELECT public.is_super_admin() AS is_super_admin) OR (created_by = ( SELECT auth.uid() AS uid)) OR (EXISTS ( SELECT 1
   FROM public.auditions a
  WHERE ((a.id = testimonies.audition_id) AND (a.created_by = ( SELECT auth.uid() AS uid)))))));

create policy "Admin read roles" on public.user_roles
  as permissive for select to public
  using (( SELECT public.is_admin() AS is_admin));
create policy "Super admins grant roles" on public.user_roles
  as permissive for insert to authenticated
  with check (( SELECT public.is_super_admin() AS is_super_admin));
create policy "Super admins remove roles, anyone their own" on public.user_roles
  as permissive for delete to authenticated
  using ((( SELECT public.is_super_admin() AS is_super_admin) OR (user_id = ( SELECT auth.uid() AS uid))));

notify pgrst, 'reload schema';
