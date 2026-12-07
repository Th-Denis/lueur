# 0040. Alertes sur comportements anormaux

- Statut : accepté (décisions prises par Claude le 2026-12-07, dans le cadre de l'autonomie accordée par
  Thibaut ; étape 8c du plan, partie 1). Sentry reste écarté pour l'instant (décision de Thibaut du
  2026-12-07).
- Date : 2026-12-07

## Contexte

Les specs (§ 7, Infrastructure) demandent des « alertes sur comportements anormaux : pics de
téléchargements, d'échecs de connexion, de refus d'accès avant date ». Aujourd'hui :

- les échecs et les blocages de connexion sont écrits dans le journal de sécurité (`audit.audit_log`,
  actions `sign_in_failed` et `sign_in_throttled`) ;
- les compteurs de tentatives (`private.auth_attempts`) tiennent les verrous de connexion et le plafond
  de téléchargements par compte (`item_download`, 2 000 par 24 h) et par IP ;
- un refus de livraison (`public.authorize_item_delivery` renvoie NULL : case pas encore ouverte, autre
  compte, item inconnu) ne laisse **aucune trace** en dehors du compteur du compte : il n'est pas
  possible de dire combien il y en a eu ;
- personne n'est prévenu de quoi que ce soit : le journal technique (`reportTechnicalEvent`) n'écrit que
  dans les logs de l'hébergeur, que personne ne lit en continu.

Contraintes : aucune donnée sensible dans les logs ni les emails (règles 5 et 10), aucune nouvelle
dépendance ni service tiers (pas de Sentry pour l'instant), rien de propre au cloud Supabase.

## Décision

### D1. Des nombres, jamais des personnes

La base expose au seul serveur (`service_role`) une fonction `public.read_security_signals()` qui
renvoie **une ligne d'entiers** sur la dernière heure :

| Signal                    | Source                                                                                 |
| ------------------------- | -------------------------------------------------------------------------------------- |
| `sign_in_failed_count`    | journal de sécurité, `sign_in_failed`                                                  |
| `sign_in_throttled_count` | journal de sécurité, `sign_in_throttled`                                               |
| `sign_in_locked_count`    | compteurs `sign_in` (identifiant ou IP) verrouillés en ce moment                       |
| `download_heavy_count`    | comptes à 1 000 téléchargements ou plus dans leur fenêtre de 24 h, actifs dans l'heure |
| `download_locked_count`   | compteurs `item_download` (compte ou IP) verrouillés en ce moment                      |
| `access_refused_count`    | refus de livraison comptés (D2)                                                        |

Aucun identifiant de compte, aucune empreinte d'email ou d'IP ne sort de la base : l'alerte dit
« quelque chose d'anormal se passe », l'enquête se fait ensuite dans le journal de sécurité, selon la
procédure d'incident (8c-2).

### D2. Les refus de livraison sont comptés, anonymement

`public.authorize_item_delivery` incrémente, à chaque refus, un compteur **par tranche de 5 minutes**
(`private.security_signal_counts`), sans compte, sans item, sans IP. Les tranches de plus de 7 jours sont
purgées par la maintenance horaire.

Pourquoi tous les refus et pas seulement « avant la date » : distinguer les cas obligerait à écrire une
seconde règle d'accès à côté de `can_access_item`, ce que CLAUDE.md interdit. Et l'interface ne demande
jamais le fichier d'une case fermée : tout refus est donc anormal, à part de rares courses (photo
remplacée ou retirée pendant l'affichage), absorbées par le seuil.

Pourquoi pas une écriture du journal de sécurité par refus : une ligne nominative par tentative ferait
grossir le journal au rythme d'une attaque, et l'alerte n'a pas besoin du compte.

### D3. Seuils, vérifiés à chaque passage de la maintenance horaire

La route interne `POST /api/internal/maintenance` (déjà appelée une fois par heure) lit les signaux
après les purges et les compare à des seuils fixés dans le code (`security-alerts` du domaine, testés) :

| Catégorie        | Déclenchée si                                                                         |
| ---------------- | ------------------------------------------------------------------------------------- |
| `sign_in`        | au moins 50 échecs, ou 20 blocages, ou 5 compteurs de connexion verrouillés           |
| `downloads`      | au moins 1 compte à 1 000 téléchargements, ou 1 compteur de téléchargement verrouillé |
| `access_refused` | au moins 20 refus de livraison                                                        |

Valeurs choisies pour l'alpha et la bêta (quelques dizaines de comptes) : un utilisateur qui se trompe
de mot de passe ne déclenche rien, un essai de mots de passe en masse ou une moisson de fichiers, si.
Elles se règlent par une simple PR après observation.

### D4. Un email sans contenu, au plus toutes les 6 heures par catégorie

- Une catégorie déclenchée est d'abord **réservée en base** (`public.claim_security_alerts`, état dans
  `private.security_alert_state`) : au plus un email par catégorie toutes les 6 h, même si deux passages
  se chevauchent. Une catégorie réservée dont l'email échoue n'est pas renvoyée avant 6 h : le journal
  technique en garde la trace (`security_alert_mail_failed`).
- Exception (relecture de sécurité, N3) : une catégorie dont un signal atteint **5 fois son seuil**
  part même si elle a déjà eu un email depuis moins de 6 h. Sans cela, un attaquant pourrait
  déclencher exprès une catégorie (20 refus sur des items inconnus) pour occuper le créneau, puis
  lancer la vraie attaque en silence. Le passage étant horaire, ce rappel envoie au plus un email par
  heure.
- L'email part à l'adresse d'exploitation `LUEUR_OPS_ALERT_EMAIL` (variable facultative ; absente,
  aucune alerte n'est envoyée mais le journal technique signale chaque catégorie déclenchée). Il ne
  contient que la catégorie, les nombres et la fenêtre : ni compte, ni email, ni IP, ni lien.
- Chaque catégorie déclenchée est aussi écrite dans le journal technique (`security_alert_sign_in`,
  `security_alert_downloads`, `security_alert_access_refused`), qu'un email parte ou non.
- La route ajoute à sa réponse le nombre d'alertes envoyées (`alerts`), sans autre détail.
- Une panne de lecture des signaux ne fait pas échouer la maintenance : elle est signalée
  (`security_signals_unavailable`) et la route répond comme avant.

## Alternatives écartées

- **Sentry ou un service de supervision tiers** : écarté pour l'instant par Thibaut ; une nouvelle
  dépendance et un nouveau sous-traitant pour quelques compteurs.
- **Alertes envoyées au fil de l'eau par chaque action** : une alerte par tentative, impossible à
  plafonner proprement, et un email envoyé pendant une attaque à chaque requête.
- **Seuils en base** : la décision « alerter ou non » n'a pas d'effet sur la sécurité des données ; dans
  le code, elle se teste unitairement et se lit plus facilement. La base ne fournit que des nombres.
- **Lecture des logs de l'hébergeur** (Scaleway Cockpit) : propre à l'hébergeur et sans les refus de
  livraison, qui ne sont journalisés nulle part.

## Conséquences

- Migration `20261217090000_security_signals` (table de compteurs, état des alertes, deux fonctions
  réservées au serveur, `authorize_item_delivery` et la purge horaire modifiées), retour arrière et test
  pgTAP 052 ; docs/DATA_MODEL.md.
- `public.authorize_item_delivery` écrit une ligne de plus par refus : une mise à jour du compteur de
  la tranche de 5 minutes, tous comptes confondus, dont le verrou est tenu jusqu'à la fin de la
  transaction. Limite acceptée (relecture de sécurité, N2) : sous une attaque concurrente menée depuis
  de nombreux comptes vérifiés, l'attente sur cette ligne pourrait dépasser un délai d'exécution ; la
  transaction serait alors annulée, et avec elle la consommation du compteur `item_download` de ce
  refus. L'attaquant n'obtient ni fichier ni distinction nouvelle (l'erreur n'arrive que sur un refus) ;
  un même compte reste sérialisé sur sa propre ligne de compteur. Si cela s'observe, répartir le
  compteur sur quelques sous-lignes tirées au hasard (la lecture fait la somme).
- Le fournisseur d'emails et la boîte d'exploitation voient le rythme des alertes (des nombres, aucune
  donnée personnelle) : métadonnées d'exploitation, notées dans SECURITY.md.
- Variable `LUEUR_OPS_ALERT_EMAIL` à renseigner au déploiement (adresse d'exploitation, pas celle d'un
  utilisateur).
- SECURITY.md (supervision) et ARCHITECTURE.md (maintenance horaire) renvoient ici.
- Procédure d'incident (8c-2) : que faire à la réception d'une alerte. Le texte de l'email renvoie
  déjà à `docs/securite/incident.md`, qui reste à écrire dans la partie 2.
