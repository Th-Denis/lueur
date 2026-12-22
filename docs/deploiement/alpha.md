# Mise en ligne de l'alpha

Pas-à-pas de l'alpha sur l'instance Scaleway « dev » existante, avec le projet Supabase Cloud
existant. Décisions : [ADR 0025](../adr/0025-hebergement-alpha.md).

Déjà fait par Claude : image du site, installation dans `/opt/lueur` (compose, unités systemd,
bloc Caddy), secrets du site générés sur le serveur. **Reste à Thibaut** : le domaine des emails,
Supabase Cloud, puis compléter la configuration du site.

Règles qui valent pour tout le guide :

- un secret ne se saisit que dans la console de l'hébergeur ou dans `/opt/lueur/runtime.conf` sur
  l'instance (root, mode 600) : jamais dans un fichier du dépôt, un ticket ou une conversation ;
- efface l'historique du terminal après avoir saisi un secret.

## 1. Emails : un domaine vérifié chez Scaleway TEM

Sans lui, aucun email ne part (confirmation d'inscription, lien de connexion, alertes) : c'est le
prérequis du démarrage.

1. Achète un nom de domaine (Scaleway Domains : la vérification DNS y est la plus simple).
2. Console Scaleway, **Transactional Email** (Paris) : ajoute le domaine, pose les enregistrements
   DNS affichés (SPF, DKIM, MX de retour, DMARC conseillé), attends l'état **vérifié**.
3. Crée une **application IAM** « lueur-alpha-smtp », avec une politique limitée à l'envoi
   d'emails transactionnels du projet, puis une **clé d'API** pour elle :
   - identifiant SMTP = l'identifiant du projet Scaleway ;
   - mot de passe SMTP = la clé secrète de cette clé d'API.

## 2. Supabase Cloud

Depuis la racine du dépôt (le mot de passe de la base t'est demandé par `link`) :

```sh
pnpm exec supabase login
pnpm exec supabase link --project-ref <ref-du-projet>
pnpm exec supabase db push
# LUEUR_REVEAL_CALLER_SECRET d'abord (voir ci-dessous), puis :
pnpm exec supabase functions deploy reveal-item
pnpm exec supabase config diff
pnpm exec supabase config push
```

**Secret de la fonction** ([ADR 0052](../adr/0052-revelation-reservee-au-serveur.md)) :
`reveal-item` ne démarre pas sans `LUEUR_REVEAL_CALLER_SECRET`. `infra/alpha/deploy.sh` le génère
sur l'instance s'il manque. Copie-le dans le projet avant de déployer la fonction, sans l'afficher
(Git Bash, depuis la racine du dépôt) :

```sh
f="$(mktemp)"
ssh -i <clé> <instance> "grep '^LUEUR_REVEAL_CALLER_SECRET=' /opt/lueur/runtime.conf" > "$f"
grep -Eq '^LUEUR_REVEAL_CALLER_SECRET=[A-Za-z0-9_-]{32,}$' "$f" &&
  pnpm exec supabase secrets set --env-file "$f" --remote=<ref> ||
  echo 'ÉCHEC : rien de valable à envoyer, ou envoi refusé'
rm -f "$f"
```

Le contrôle du fichier compte : `supabase secrets set` envoie aussi la valeur de développement de `supabase/config.jsonc`
si la variable n'est pas fournie : la fonction refuse alors de démarrer.

**Juste après `config push`**, dans la console Supabase :

1. **Authentication, URL Configuration** : _Site URL_ = `https://lueur.photo` ;
   _Redirect URLs_ = `https://lueur.photo/auth/callback**` seulement (retire
   les adresses `127.0.0.1` que `config push` vient d'envoyer).
2. **Authentication, SMTP Settings** : SMTP personnalisé avec TEM — hôte
   `smtp.tem.scaleway.com`, port 465, identifiants de l'étape 1, expéditeur
   `noreply@<ton-domaine>`, nom « Lueur ».
3. **Authentication, Rate Limits** : emails envoyés = **30 par heure** (la configuration du dépôt
   en met 2, valeur de développement : inscription et liens échoueraient sans message).
4. Vérifie (liste complète de la relecture de sécurité) :
   - confirmation de l'email, double confirmation du changement d'email, changement de mot de
     passe sécurisé et exigeant le mot de passe actuel : **actifs** ;
   - téléphone (fournisseur et MFA par SMS), connexions anonymes, liaison manuelle, tout
     fournisseur OAuth : **désactivés** ; TOTP : actif ;
   - durée des jetons 900 s, rotation des jetons de rafraîchissement active (réutilisation 10 s),
     expiration des codes email 600 s, mot de passe de 12 caractères au moins ;
   - les quatre modèles d'alertes de sécurité présents et activés ;
   - **Authentication, Emails** : les huit modèles mis en forme (ADR 0041) — quatre alertes et
     les quatre emails à lien (confirmation, lien magique, réinitialisation, changement d'adresse)
     — ont exactement le sujet de `supabase/config.jsonc` et le contenu du fichier
     `supabase/templates/*.html` correspondant (fichiers générés, à copier tels quels) ; puis
     demande une réinitialisation de mot de passe et vérifie l'email reçu (français, mis en forme,
     aucune adresse dans le corps). À refaire à chaque changement de ces fichiers ;
   - **API, Exposed schemas** = `public` seul ; Realtime désactivé ;
   - **Database** : « Enforce SSL » actif ; accès direct à la base restreint à ton IP (le site ne
     parle jamais directement à Postgres).
5. **SQL Editor** : les droits dont dépendent la révocation des appareils et la preuve par email
   (ADR 0008, N6) doivent tous valoir `true` :

   ```sql
   select has_table_privilege('postgres', 'auth.sessions', 'REFERENCES')
      and has_table_privilege('postgres', 'auth.sessions', 'DELETE')
      and has_table_privilege('postgres', 'auth.mfa_factors', 'SELECT')
      and has_table_privilege('postgres', 'auth.mfa_amr_claims', 'SELECT') as droits_ok;
   ```

   Puis **Advisors, Security** : aucune table de `public` sans RLS.

> Ne relance jamais `config push` sans `config diff` : il rétablirait les adresses `127.0.0.1` et
> la limite de 2 emails par heure (relecture, N1 à N3).

## 3. Configuration du site sur l'instance

```sh
ssh -i ~/.ssh/scaleway_dev root@78.232.60.241
nano /opt/lueur/runtime.conf
```

Remplace chaque `REMPLACER` : URL et clés `anon` et `service_role` de Supabase
(**Project Settings, API**), identifiant et mot de passe SMTP, `LUEUR_MAIL_FROM`. Ne touche pas aux
secrets déjà générés. Web push facultatif (paire VAPID : commande du
[README](../../README.md)).

Alertes d'exploitation ([ADR 0040](../adr/0040-alertes-comportements-anormaux.md)) : décommente
`LUEUR_OPS_ALERT_EMAIL` et renseigne l'adresse qui doit recevoir les alertes sur comportements
anormaux (la tienne, jamais celle d'un utilisateur). Ne la laisse jamais présente mais vide : la
configuration serait refusée et le site ne démarrerait pas. Commentée, aucune alerte ne part par
email, seul le journal technique (`journalctl`) les signale.

Puis, depuis ton poste, à la racine du dépôt :

```sh
bash infra/alpha/deploy.sh
```

Le script démarre le site et les deux minuteries dès que la configuration est complète. Chaque
nouvelle version se déploie de la même façon.

## 4. Vérifications avant d'inviter ton ami

1. `https://lueur.photo/connexion` s'affiche ; `curl -I http://…` redirige vers
   https ; les en-têtes contiennent `Strict-Transport-Security` et `Content-Security-Policy`.
2. Routes internes non publiées : `curl -X POST https://…/api/internal/maintenance` répond 404,
   avec ou sans en-tête `Authorization`.
3. Minuteries : `systemctl list-timers 'lueur-*'` sur l'instance, puis
   `journalctl -u 'lueur-internal@*' -n 5` : des réponses `200`.
4. Inscription avec ton adresse : l'email de confirmation arrive, expéditeur de ton domaine.
5. Création des clés, phrase de récupération notée hors ligne.
6. Un second compte (une autre de tes adresses) : invitation, acceptation, vérification des
   empreintes.
7. Calendrier avec une photo datée d'aujourd'hui : elle s'ouvre chez le second compte ; une photo
   datée de demain reste verrouillée. Essaie aussi une grande photo (proche de 25 Mio).
8. Dans les 10 minutes : l'email « une case s'est ouverte » arrive au second compte.
9. `LUEUR_IMAGE_TAG=x docker compose -f /opt/lueur/compose.yaml logs web` (la variable n'existe
   que pendant `deploy.sh` ; sa valeur importe peu ici) : aucun email, jeton ni adresse IP en clair.
10. Une fois le compte de ton ami créé : désactive les inscriptions dans Supabase
    (**Authentication, Sign In / Providers**) pour que personne d'autre ne consomme le quota
    d'emails.

## 5. Limites de l'alpha (à lever avant la bêta)

- Instance partagée avec d'autres projets : la configuration du site (clé `service_role`
  comprise) est lisible par root sur cette instance.
- Supervision par alertes en place (8c-1, ADR 0040), procédure d'incident écrite (8c-2) ; revue
  de sécurité (8d-3) à faire, pas de textes juridiques. Le scan OWASP ZAP (8d-1, ADR 0043) et les
  tests de charge k6 (8d-2, ADR 0044) visent la copie de l'application démarrée par la CI, jamais
  cette instance : aucune charge n'a été mesurée sur lueur.photo.
- Quotas du plan gratuit de Supabase Cloud : la sortie de données (5 Go par mois) suffit pour une
  centaine de destinataires actifs en décembre, bien moins avec des vidéos ; un quota atteint
  dégrade ou coupe le service (calcul dans
  [docs/securite/capacite.md](../securite/capacite.md)).
- Infrastructure hors Terraform.
- Sauvegardes : celles de ton plan Supabase (le plan gratuit n'en garantit pas) : n'utilise que
  des photos que tu peux perdre.
