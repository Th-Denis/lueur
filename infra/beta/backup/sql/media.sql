-- Photos prêtes sans fichier conforme après une restauration (ADR 0055) : doit
-- renvoyer 0. Compare la taille enregistrée par la base à celle du stockage.
select count(*) as photos_sans_fichier_conforme
from public.items as i
where i.status = 'ready'
  and (
    not exists (
      select 1 from storage.objects as o
      where o.bucket_id = 'item-media'
        and o.name = i.calendar_id || '/' || i.id || '/' || i.revision || '/photo'
        and o.metadata ->> 'size' = i.photo_size::text
    )
    or not exists (
      select 1 from storage.objects as o
      where o.bucket_id = 'item-media'
        and o.name = i.calendar_id || '/' || i.id || '/' || i.revision || '/thumbnail'
        and o.metadata ->> 'size' = i.thumbnail_size::text
    )
  );
