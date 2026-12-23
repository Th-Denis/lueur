# 0057. Journaux et alertes de la bêta dans Cockpit

- Statut : accepté (choix de Claude le 2026-12-23, dans le cadre de l'autonomie accordée par
  Thibaut). Rien n'est créé chez Scaleway : cela demande son accord.
- Date : 2026-12-23

## Contexte

Les alertes de l'[ADR 0040](0040-alertes-comportements-anormaux.md) partent du site lui-même : si
l'instance s'arrête, elles s'arrêtent avec elle. Rien ne signale non plus une sauvegarde ou une copie
du journal de sécurité qui ne se fait plus. Enfin, les journaux vivent sur l'instance, où un
attaquant peut les effacer (ASVS 16.4.3).

## Décision

### D1. Un script sur l'instance, les alertes chez Cockpit

Chaque minute, `instance/watch.py` envoie à Cockpit (Scaleway, Paris) :

- **les journaux utiles à une enquête** : site, Caddy, HAProxy, unités de Lueur, connexions SSH. Ils ne
  contiennent aucun compte (règle 5). Le script y retire les adresses IP et les paramètres d'adresse
  web, sauf pour SSH, limité à l'administrateur : certaines erreurs de Caddy citent l'IP d'un
  visiteur. Conservation : 30 jours ;
- **un signe de vie**, et le nom de chaque problème constaté.

| Problème                 | Signalé si                                                  |
| ------------------------ | ----------------------------------------------------------- |
| `site`                   | la page d'accueil ne répond pas, à travers Caddy et HAProxy |
| `certificate`            | certificat invalide, ou expirant dans moins de 14 jours     |
| `backup`                 | aucune sauvegarde réussie depuis 26 heures                  |
| `audit`                  | aucune copie du journal de sécurité depuis une heure        |
| `maintenance`            | aucune maintenance réussie depuis 2 h 30                    |
| `notifications-dispatch` | aucun envoi de notifications réussi depuis 25 minutes       |
| `disk`                   | disque rempli à plus de 85 %                                |
| `keys`                   | une clé de l'instance expire dans moins de 14 jours         |
| `logs`                   | des journaux n'ont pas pu partir, ou sont trop nombreux     |

### D2. Trois alertes, par email

`cockpit/alerts.yaml`, évaluées par Cockpit :

- **silence** : aucun signe de vie depuis 15 minutes ;
- **problème** : le même problème cinq fois en dix minutes (un déploiement n'alerte pas) ;
- **erreurs** : plus de dix erreurs du site en 15 minutes, prévues ou non.

L'email ne porte que le nom de l'alerte et du problème (règle 10). Celles de l'ADR 0040 restent
envoyées par le site.

### D3. Des droits réduits

- Le jeton de l'instance ne permet que **d'envoyer** des journaux : ni les lire, ni les effacer, ni
  toucher aux alertes. C'est un jeton Cockpit et non une clé IAM, car le seul droit IAM qui permet
  l'envoi donne aussi tout le reste.
- `watch.py` tourne sans droits root et ne voit aucun autre secret.
- Les règles d'alerte s'installent depuis un poste d'administration, avec une clé temporaire.

## Alternatives écartées

- **Agent du commerce** (Grafana Alloy, Fluent Bit) : une dépendance de plus à suivre, avec un accès
  large à la machine, pour un script de 250 lignes sans dépendance.
- **Calculer « pas de sauvegarde depuis 26 heures » dans Cockpit** : ses alertes ne regardent qu'une
  heure en arrière.
- **Métriques système** (processeur, mémoire) : à ajouter si un besoin apparaît.

## Conséquences

- **Coût** : environ 1,50 € par mois hors taxes (0,015 € par jour et par alerte, 0,35 € par Go de
  journaux), d'après les tarifs trouvés par un moteur de recherche. La page officielle n'a pas pu être
  lue : à vérifier avant la création.
- **Le jeton n'est pas limité à l'adresse de l'instance**, faute de réglage : volé, il permettrait
  d'envoyer de faux signes de vie d'ailleurs. À renouveler après tout incident.
- Un visiteur peut provoquer beaucoup de lignes : au-delà de 20 000 par minute, un problème `logs`
  est signalé.
- **Limites** : un attaquant qui tient l'instance peut effacer la dernière minute de journaux, puis
  envoyer de faux signes de vie. Ce qui est déjà parti reste. Le site est essayé depuis l'instance :
  une panne du nom de domaine ou du réseau de Scaleway ne se verrait pas.
- Une panne de Cockpit coupe les alertes, sans prévenir. Les journaux partent à son retour.
- Une ancienne version dans `db/` (sauvegarde remplacée) se cherche chaque semaine depuis le poste
  d'administration : une instance piratée ne se dénoncerait pas elle-même.
