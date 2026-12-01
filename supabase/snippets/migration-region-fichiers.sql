-- Cohérence des fichiers après le déménagement vers la région Paris
-- (docs/deploiement/migration-region-paris.md, étape 6).
--
-- À exécuter sur le NOUVEAU projet APRÈS la
-- copie des fichiers (copy-storage.mjs) : doit renvoyer 0. Compte les photos
-- prêtes dont la photo ou la miniature n'a pas, dans storage.objects, la
-- taille enregistrée par la base (même contrôle que la confirmation d'envoi).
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
