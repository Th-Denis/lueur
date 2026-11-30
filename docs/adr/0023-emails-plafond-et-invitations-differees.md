# 0023. Emails : plafond commun des alertes et email d'invitation différé (étape 8b-1)

- Statut : accepté (décisions prises en autonomie par Claude le 2026-12-01, selon la consigne de
  Thibaut du 2026-11-29 : options recommandées, consignées ici)
- Date : 2026-12-01

## Contexte

L'étape 8b reprend les points d'emails et de récupération reportés au durcissement. Elle est
découpée :

- **8b-1** (cette décision) : les emails ;
- **8b-2** : les deux points de récupération de l'ADR 0011 (reprise d'une inscription pendant la
  fenêtre d'une heure, déni de service par la limite de 10 nouveaux appareils).

Deux limites sont à lever ici.

1. **Alertes de sécurité sans plafond commun** (ADR 0011, relecture 3c-2, N1). Chaque alerte est
   bornée, au mieux, par le compteur de l'action qui la déclenche : 10 conflits de clés par
   15 minutes, 5 remises de sauvegarde par 24 h. Les déconnexions d'appareils, les codes de
   secours, la déconnexion générale ou les facteurs inconnus retirés n'ont aucun plafond propre à
   l'email. Un tiers qui a le mot de passe peut donc faire envoyer au titulaire une rafale
   d'emails, et faire de Lueur un relais de bruit.
2. **Email d'invitation envoyé à la première invitation** (ADR 0013, relectures 4a, N3 et 4b,
   N2). La base consomme le seul email quotidien de l'invité dès la première invitation, puis le
   serveur l'envoie après la réponse (`after()`).
   - Un compte malveillant peut consommer d'avance l'email du jour d'une cible : les invitations
     légitimes des 24 h suivantes n'en déclenchent aucun.
   - Si le processus s'arrête juste après la réponse, l'email est perdu et le compteur reste
     consommé.

Le planificateur des notifications (ADR 0020) passe toutes les 10 minutes.

## Décision

### D1. Un plafond par compte et par type d'alerte

- Nouvelle opération de compteur `security_email`, comptée **par compte et par type d'alerte**.
  Le sujet est l'empreinte à clé de `{compte}:{type}` (`hashAttemptSubject('account', …)`) ; un
  identifiant de compte est un UUID, sans deux-points, donc sans ambiguïté.
- **5 emails par type et par 24 h**, verrou de 24 h au-delà. Pourquoi par type : une rafale d'un
  type (déconnexions d'appareils) ne doit pas faire taire une alerte d'un autre type (remise de la
  sauvegarde) ; la première alerte de chaque type passe toujours. 5 couvre l'usage légitime
  (au plus 5 remises de la sauvegarde par 24 h, quelques déconnexions d'appareils).
- Types concernés : six des sept alertes de sécurité du serveur web (`mfa_recovery_code_used`,
  `unknown_mfa_factor_removed`, `signed_out_everywhere`, `signup_reset`, `key_set_conflict`,
  `device_revoked`). **`key_backup_delivered` n'est pas plafonnée** (relecture 8b-1, N1) : c'est
  l'alerte la plus importante (un nouvel appareil reçoit la sauvegarde des clés), et chaque remise
  est déjà bornée en base (`deliver_key_backup`, 5 par 24 h) ; un second compteur aux fenêtres
  décalées pourrait laisser une remise réelle sans email. Les deux emails planifiés (`contact_invitation_received`,
  `item_opened_today`) sont déjà bornés par leur réservation en base (au plus un par jour).
- Un seul point d'envoi : `sendSecurityAlert` (couche application de l'authentification) lit
  l'adresse dans Supabase Auth, puis consomme le compteur, puis envoie. L'adresse est lue d'abord :
  une adresse illisible ne coûte pas de place (relecture 8b-1, N2). Les appelants n'appellent plus
  le mailer directement ; un test d'architecture l'interdit (N5).
- **Plafond atteint** : l'email ne part pas, l'action continue (une alerte ne bloque jamais une
  action de sécurité), et un code technique anonyme `security_mail_capped` est signalé.
- **Compteur en panne** : l'email part quand même (échec ouvert), signalé
  (`attempt_limiter_unavailable`). Pourquoi : perdre une alerte de sécurité coûte plus qu'un email
  de trop pendant une panne ; les bornes propres à chaque action restent en place.

### D2. Email d'invitation différé et regroupé, par le planificateur

- `send_contact_invitation` ne consomme plus de compteur d'email et ne désigne plus de compte à
  prévenir. L'action serveur n'envoie plus rien ; elle garde sa durée de réponse constante.
- Nouvelle fonction `service_role`, appelée par la route du planificateur des notifications
  (toutes les 10 minutes), qui **réserve avant l'envoi** les invités à prévenir :
  - au moins une invitation **en attente et visible** (invitant non inerte, non expirée) créée
    après le dernier email d'invitation de l'invité ;
  - aucun email d'invitation depuis 24 h ;
  - adresse confirmée, lue dans `auth.users` (jamais dans la saisie de l'invitant).
- Un état par invité (date du dernier email) est tenu en base, sans aucun droit pour les rôles de
  l'API, comme les réservations des notifications.
- Effet : toutes les invitations d'une fenêtre de 10 minutes donnent un seul email ; celles qui
  arrivent pendant les 24 h suivantes donnent un email **au bout des 24 h**, au lieu d'aucun. Une
  invitation consommée d'avance par un compte malveillant ne fait plus que retarder l'email
  suivant.
- Les trois envois de la route (email du jour, invitations, push) partagent un **seul budget de
  durée** par passage (relecture 8b-1, N4), pour ne jamais dépasser le pas de 10 minutes.
- L'invité doit lui-même rester invitable (`private.account_is_invitable` : confirmé, non
  supprimé, non anonyme, hors SSO, non banni ; N3).
- Le texte reste `contact_invitation_received` (fixe, sans pseudo ni nombre, règle 10). La
  préférence `notify_by_email` ne s'y applique pas : elle porte sur les cases ouvertes.
- L'ancien compteur `contact_invitation_email` n'est plus consommé ; ses règles restent en base
  (une valeur d'enum ne se retire pas simplement), signalées comme retirées.

## Alternatives écartées

- **Plafond global par compte, tous types confondus** : une rafale d'un type ferait taire les
  autres alertes, dont celle qui compte.
- **Plafond tenu par le mailer** : il ne connaît pas le compte, seulement l'adresse ; compter par
  adresse irait contre la règle 5 (adresse transmise à la base).
- **Échec fermé si le compteur est en panne** : une panne du compteur ferait perdre toutes les
  alertes.
- **Email d'invitation immédiat avec un délai de regroupement côté serveur** (`setTimeout`) :
  perdu si le processus s'arrête, comme `after()`.
- **Table d'envois en file d'attente** : la réservation par compte suffit, sans stocker chaque
  invitation à prévenir une seconde fois.

## Conséquences

- Un invité est prévenu au plus 10 minutes après une invitation (le pas du planificateur), au
  lieu d'immédiatement.
- Variables : aucune nouvelle ; la route des notifications envoie aussi les emails d'invitation.
- Réservation avant l'envoi, comme les notifications : une panne SMTP fait perdre un email, elle
  n'en fait jamais envoyer deux. L'invitation reste visible dans l'application.
- Au-delà de 5 alertes d'un type par 24 h, le titulaire n'est plus prévenu de ce type jusqu'à la
  fin du verrou ; le journal de sécurité garde chaque événement.

## Limites assumées

- **Alerte perdue sous rafale** : un tiers qui déclenche 5 alertes d'un type fait taire les
  suivantes de ce type pendant 24 h. Les 5 premières ont prévenu le titulaire.
- **Alerte en double pendant une panne du compteur** (échec ouvert, D1). L'échec ouvert est
  conforme à l'ASVS : le plafond protège contre un flot d'emails, ce n'est pas un contrôle
  d'accès, et l'ASVS V2.2.3 demande de prévenir le titulaire.
- **Email d'invitation perdu** : une panne SMTP, ou un lot réservé au-delà du budget, fait perdre
  l'email des invitations qu'il couvrait ; aucun autre ne part avant une nouvelle invitation. Les
  invitations restent visibles dans « Mes contacts ».
- Les emails envoyés par Supabase Auth lui-même (confirmation, lien magique, réinitialisation,
  alertes de changement de mot de passe et d'adresse, `supabase/config.jsonc`) ne passent pas par
  ce plafond : ils sont bornés par les compteurs `sign_up`, `password_reset` et `magic_link`.
