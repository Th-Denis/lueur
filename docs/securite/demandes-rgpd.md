# Demandes des personnes (RGPD)

Procédure manuelle pour les droits que l'application n'offre pas encore elle-même, ou quand la
personne ne peut pas les exercer dans l'application ([ADR 0049](../adr/0049-suppression-du-compte.md),
D5). Responsable : **Thibaut** (seul exploitant). Délai légal de réponse : **un mois** à compter de
la demande (article 12 du RGPD), prolongeable de deux mois si la demande est complexe, en le
disant à la personne dans le premier mois.

> Comme pour les incidents ([incident.md](incident.md)) : ne jamais copier de donnée personnelle
> (email, IP, contenu) dans un ticket, un chat ou ce dépôt. Les requêtes ci-dessous ne manipulent
> que l'identifiant du compte.

## 1. Vérifier que la demande vient du titulaire

L'adresse d'expéditeur d'un email se falsifie facilement : un message qui semble venir de
l'adresse du compte **ne prouve rien** (relecture de sécurité de l'ADR 0049, B1). La vérification
est donc toujours faite à notre initiative :

- retrouver l'identifiant du compte dans le tableau de bord Supabase (Authentication → Users,
  recherche par l'adresse indiquée) ; ne noter que l'identifiant. Aucun compte : répondre la même
  phrase fixe que s'il existait (règle 12), sans autre suite ;
- envoyer un **nouveau** message (jamais « Répondre » au message reçu) à l'adresse lue dans
  Supabase Auth, qui décrit la demande et demande de la confirmer par retour ;
- n'agir qu'après la réponse à **ce** message, arrivée dans le fil que nous avons ouvert.

## 2. Suppression du compte

Cas normal : la personne supprime elle-même son compte dans **Réglages → Sécurité du compte →
Supprimer mon compte**. Lui indiquer ce chemin en premier : il exige un appareil vérifié et le mot
de passe, que la procédure manuelle ne peut pas vérifier.

Suppression manuelle, seulement quand la personne ne peut plus le faire (toutes ses clés perdues :
aucun appareil vérifié, ni phrase, ni kit de secours, ni passkey) :

1. vérifier la demande (§ 1). Si le compte a encore un appareil vérifié actif (requête
   ci-dessous), répondre que la suppression se fait depuis cet appareil et ne pas aller plus loin ;

   ```sql
   select count(*) from public.devices
   where user_id = '<identifiant>'::uuid and verified_at is not null
     and revoked_at is null and session_id is not null;
   ```

2. dans le message de confirmation, dire que la suppression est définitive, qu'elle emporte aussi
   les calendriers reçus par ses proches, et qu'elle aura lieu **7 jours** après la confirmation ;
   pendant ce délai, une réponse « annuler » arrête tout. Pourquoi un délai : si la boîte mail est
   elle-même compromise, le titulaire a le temps de le voir ;
3. 7 jours après la confirmation, refaire d'abord la requête de l'étape 1 : si un appareil
   vérifié actif est apparu entre-temps, ne pas supprimer et renvoyer la personne vers les
   réglages de cet appareil. Sinon, dans le SQL Editor du projet, en remplaçant `<identifiant>`
   par l’identifiant du compte (le bloc échoue et n'écrit rien si l'identifiant ne désigne pas
   exactement un compte) :

   ```sql
   -- Une seule transaction : journal, journal de GoTrue, puis suppression
   -- (mêmes cascades que public.delete_own_account, ADR 0049, D1).
   do $$
   declare
     v_id constant uuid := '<identifiant>'::uuid;
     v_email text;
     v_deleted integer;
   begin
     select email into v_email from auth.users where id = v_id for update;
     if not found then
       raise exception 'compte introuvable : rien n''a été écrit';
     end if;
     perform private.record_audit_event('account_deleted', null, v_id);
     delete from auth.audit_log_entries as e
     where e.payload ->> 'actor_id' = v_id::text
        or e.payload -> 'traits' ->> 'user_id' = v_id::text
        or (v_email is not null
            and (lower(e.payload ->> 'actor_username') = lower(v_email)
                 or lower(e.payload -> 'traits' ->> 'user_email') = lower(v_email)));
     delete from auth.flow_state where user_id = v_id or linking_target_id = v_id;
     delete from auth.users where id = v_id;
     get diagnostics v_deleted = row_count;
     if v_deleted <> 1 then
       raise exception 'suppression inattendue : tout est annulé';
     end if;
   end;
   $$;
   ```

   L'acteur est NULL : la suppression n'a pas été faite par le titulaire lui-même. Le pseudo est
   gelé 30 jours par le trigger `release_pseudo`, comme pour une suppression dans l'application ;

4. les fichiers chiffrés sont supprimés par la tâche de maintenance horaire (`list_orphan_media`) ;
   vérifier le lendemain que le journal de maintenance ne signale pas d'échec ;
5. écrire à la personne (nouveau message, même adresse) : compte supprimé, fichiers retirés sous
   quelques heures, sauvegardes de l'hébergeur expirées sous 30 jours au plus.

## 3. Export des données

L'application n'offre pas encore d'export : le serveur ne détient que des données chiffrées, et
l'export utile (photos et légendes en clair) ne peut être produit que sur un appareil qui détient
les clés. Une fonction d'export sur l'appareil fera l'objet d'une décision séparée.

Sur demande (après vérification, § 1, et envoi à l’adresse lue dans Supabase Auth seulement), fournir les données que le serveur détient **en clair**
pour ce compte, au format JSON, par email à l'adresse du compte :

- profil : pseudo, fuseau horaire, préférences de notification, dates de création ;
- appareils : nom, plateforme, dates d'ajout, de dernière activité et de vérification ;
- contacts : pseudos des contacts et dates ;
- calendriers et cases : identifiants, dates de révélation, nombre de destinataires (titres,
  photos et légendes sont chiffrés : expliquer qu'ils ne sont lisibles que dans l'application) ;
- journal de sécurité du compte : types d'événements et dates (sans les empreintes d'IP).

Les données des autres personnes (leurs calendriers, leurs réactions) ne sont pas exportées.

## 4. Autres droits

- **Accès et rectification** : pseudo, fuseau et préférences se consultent et se modifient dans
  les réglages ; le reste suit l'export (§ 3).
- **Opposition** : les emails du jour de révélation se désactivent dans les réglages
  (Notifications) ; les emails de sécurité sont nécessaires à la protection du compte.
- Toute autre demande : répondre dans le délai, et la consigner (date, nature, réponse, sans
  donnée personnelle) dans le tableau ci-dessous.

| Date | Nature | Réponse |
| ---- | ------ | ------- |
