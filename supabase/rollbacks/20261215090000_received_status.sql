-- =============================================================================
-- Retour arrière de la migration 20261215090000_received_status
--
-- Annule exactement ce que crée la migration, dans l'ordre inverse. Vérifié
-- en CI par `pnpm db:check-rollbacks` : après ce script, la structure doit
-- être identique à celle d'avant la migration (état après 20261214090000).
--
-- À n'exécuter qu'avec un serveur web qui n'appelle plus
-- public.received_status (pastille de l'onglet « Reçus », actualisation en
-- arrière-plan).
--
-- Aucune garde : la migration ne crée que deux fonctions de lecture, aucune
-- donnée n'est perdue.
--
-- Pourquoi `restrict` : si un objet plus récent dépend encore de ces
-- fonctions, le retour arrière échoue au lieu de le supprimer en silence.
-- =============================================================================

-- 2. Enveloppe publique, puis 1. fonction privée.
drop function public.received_status() restrict;
drop function private.received_status() restrict;
