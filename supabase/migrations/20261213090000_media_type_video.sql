-- =============================================================================
-- Migration 20261213090000_media_type_video
--
-- But (vidéos courtes, ADR 0037, D3, première partie) : ajouter la valeur
-- `video` à l'enum public.media_type et corriger son commentaire (la vidéo
-- est chiffrée en un seul bloc, comme une photo, et non en flux
-- secretstream : ADR 0037, D1).
--
-- Pourquoi une migration à part : une valeur ajoutée par ALTER TYPE … ADD
-- VALUE ne peut pas servir dans la transaction qui l'ajoute (« unsafe use of
-- new value »). Or la migration suivante (20261213091000_video_media_sizes)
-- l'utilise dans une contrainte CHECK et dans des corps de fonctions SQL,
-- analysés à la création. Les deux migrations sont donc deux transactions.
--
-- Entre les deux migrations, public.create_item (qui caste p_media_type vers
-- public.media_type) accepterait déjà une vidéo, mais avec la borne de taille
-- d'une photo (domaine public.media_envelope_size inchangé ici : 25 Mio + 41)
-- et sans pouvoir la remplacer (replace_item_media garde le type). Sans
-- risque : une telle ligne respecte les bornes posées par la migration
-- suivante. Les deux migrations sont appliquées ensemble (même déploiement).
--
-- Retour arrière : supabase/rollbacks/20261213090000_media_type_video.sql
-- (enum reconstruit sans `video` ; refusé si un item est une vidéo).
-- Tests : supabase/tests/047_videos.test.sql (pgTAP).
-- ADR : docs/adr/0037-videos-courtes.md.
-- =============================================================================

alter type public.media_type add value 'video';

comment on type public.media_type is
  'Type de média d''un item (specs, section 5 ; ADR 0037) : photo (JPEG ou WebP après traitement sur '
  'l''appareil) ou video (MP4 ou MOV de 30 s au plus, métadonnées neutralisées sur l''appareil). Les deux sont '
  'chiffrés en un seul bloc au format v1 (XChaCha20-Poly1305, ADR 0007) ; plafond du contenu en clair : 25 Mio '
  'pour une photo et pour toute miniature, 50 Mio pour une vidéo. Valeur signée par l''expéditeur '
  '(public.items.media_type).';
