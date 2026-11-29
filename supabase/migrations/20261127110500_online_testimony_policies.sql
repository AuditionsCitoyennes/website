-- The three policies on the testimonies of online auditions read the row
-- itself, and no longer a list of ids.
--
-- They are restrictive, for anon and authenticated, and say what they said:
--   read     an online testimony is public once validated; admins and super
--            admins read them all;
--   update, delete
--            an online testimony is changed and deleted by admins and super
--            admins only (the policies on authors still apply to them).
-- Each compared the row's id with the array online_testimony_ids() answers,
-- so every reader had to be able to call that function, and each row was
-- compared with every id. Now:
--   read     the testimony is validated, or its audition is an in-person one
--            the reader can see (the policies on auditions apply inside the
--            subquery: a draft's testimony stays with the draft's readers);
--   update, delete
--            the testimony's audition is not an online one
--            (is_online_audition, as the update policy's check already does).
-- The checks of the insert and update policies are unchanged.
--
-- online_testimony_ids(boolean) is then called by no policy and by neither
-- site: the public key and signed-in accounts lose it; the service role keeps
-- it.
--
-- To undo:
--   grant execute on function public.online_testimony_ids(boolean) to anon, authenticated;
--   alter policy "Online testimonies are public once verified" on public.testimonies
--     using ((select public.is_admin()) or (select public.is_super_admin())
--            or id <> all ((select public.online_testimony_ids(true))::uuid[]));
--   alter policy "Online testimonies are changed by admins only" on public.testimonies
--     using ((select public.is_admin()) or (select public.is_super_admin())
--            or id <> all ((select public.online_testimony_ids(false))::uuid[]));
--   alter policy "Online testimonies are deleted by admins only" on public.testimonies
--     using ((select public.is_admin()) or (select public.is_super_admin())
--            or id <> all ((select public.online_testimony_ids(false))::uuid[]));

-- The live site reads this table: fail fast rather than queue behind it.
set lock_timeout = '200ms';

alter policy "Online testimonies are public once verified" on public.testimonies
  using (
    (select public.is_admin())
    or (select public.is_super_admin())
    or verification_status = 'verified'
    or exists (
      select 1 from public.auditions a
       where a.id = testimonies.audition_id and not a.audition_en_ligne
    )
  );

alter policy "Online testimonies are changed by admins only" on public.testimonies
  using (
    (select public.is_admin())
    or (select public.is_super_admin())
    or not public.is_online_audition(audition_id)
  );

alter policy "Online testimonies are deleted by admins only" on public.testimonies
  using (
    (select public.is_admin())
    or (select public.is_super_admin())
    or not public.is_online_audition(audition_id)
  );

revoke execute on function public.online_testimony_ids(boolean) from public, anon, authenticated;
