-- Fichiers à restaurer (ADR 0055) et empreinte attendue, vide si aucune photo
-- prête ne correspond (envoi inachevé, ancienne révision pas encore purgée).
select
  o.name,
  coalesce(
    encode(
      case split_part(o.name, '/', 4) when 'photo' then i.photo_hash else i.thumbnail_hash end,
      'hex'
    ),
    ''
  ) as expected_hash
from storage.objects as o
left join public.items as i
  on i.calendar_id::text = split_part(o.name, '/', 1)
  and i.id::text = split_part(o.name, '/', 2)
  and i.revision::text = split_part(o.name, '/', 3)
  and i.status = 'ready'
where o.bucket_id = 'item-media'
order by o.name;
