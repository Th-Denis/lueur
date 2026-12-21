# Capacité de Lueur (étape 8d-2)

Ce document rassemble ce que les tests de charge mesurent ([ADR 0044](../adr/0044-tests-de-charge.md))
et ce qu'ils ne peuvent pas mesurer : les quotas de Supabase Cloud, qui bornent l'alpha et la bêta
bien avant la puissance de calcul. À relire avant la bêta, puis à chaque changement de plan ou
d'hébergement.

## 1. Mesures sous charge

Passe du 2026-12-09 (workflow `Charge`, commit `77a84a7`), sur la copie de la CI : application
(build de production), pile Supabase locale et k6 sur **la même machine de GitHub** (2 processeurs).
Ces durées servent à comparer les passes entre elles ; elles ne prédisent pas la production, où
Supabase tourne ailleurs et où le serveur web ne partage pas sa machine avec le générateur de charge.

Charge : 100 destinataires simultanés, répartis sur 4 calendriers de la même expéditrice, chacun 3
passages (liste, calendrier, aperçu, photo, tentative sur la case de demain), pendant une rafale de
10 connexions refusées par seconde sur 30 s et deux envois de photos par l'expéditrice.

| Étape                              | Médiane | p95   | p99   | Max   |
| ---------------------------------- | ------- | ----- | ----- | ----- |
| Liste des calendriers reçus (page) | 1,7 s   | 4,4 s | 4,6 s | 4,8 s |
| Calendrier reçu (page)             | 1,5 s   | 2,0 s | 2,2 s | 2,3 s |
| Révélation : aperçu                | 1,1 s   | 2,1 s | 2,3 s | 2,5 s |
| Révélation : photo                 | 0,8 s   | 1,6 s | 2,0 s | 2,2 s |
| Case de demain (refus 404)         | 0,5 s   | 0,7 s | 1,4 s | 1,8 s |
| Connexion refusée (rafale)         | 1,1 s   | 1,8 s | 3,2 s | 4,1 s |

- 1 795 requêtes en 30 s environ ; **aucune réponse 5xx** ; 1 795 vérifications réussies sur 1 795.
- La case de demain a été refusée 300 fois sur 300 ; elle n'a jamais été livrée ni gelée.
- Un seul événement de première livraison par case ouverte, malgré les accès simultanés.
- Envois de l'expéditrice pendant le pic (premier calendrier, photo enveloppée pour ses
  26 destinataires, modèle compris ; délai de 120 s) : 11 s et 8 s.

**Constat** : la liste des calendriers reçus est l'étape la plus lente sous charge (p95 à 4,4 s,
deux fois le calendrier lui-même). C'est la première page vue le matin ; piste d'optimisation à
examiner avant la bêta (nombre de requêtes à la base par affichage, rendu en flux).

## 2. Quotas de Supabase Cloud (plan gratuit)

L'alpha tourne sur le plan gratuit de Supabase Cloud ([guide de l'alpha](../deploiement/alpha.md)).
Quotas publiés par Supabase (vérifiés le 2026-12-09), communs à l'organisation :

| Ressource                    | Plan gratuit | Plan Pro                 |
| ---------------------------- | ------------ | ------------------------ |
| Sortie de données (egress)   | 5 Go / mois  | 250 Go / mois, puis payé |
| Stockage de fichiers         | 1 Go         | 100 Go, puis payé        |
| Base de données              | 500 Mo       | 8 Go, puis payé          |
| Invocations d'Edge Functions | 500 000/mois | 2 millions, puis payé    |
| Utilisateurs actifs mensuels | 50 000       | 100 000                  |

Le plan gratuit n'est jamais facturé au-delà : un quota atteint **dégrade ou coupe** le service.

## 3. Ce que coûte un usage

Ordres de grandeur, à partir des réglages du site : photo réduite à 2 048 px de côté
(`PHOTO_MAX_SIDE`), environ **1 Mio** chiffrée ; aperçu à 480 px, environ **60 Kio** ; vidéo
jusqu'à **50 Mio** (ADR 0037).

- **Ouvrir une case** : une invocation de l'Edge Function par fichier (aperçu, puis photo), et la
  sortie de données correspondante, car le serveur web télécharge le fichier chiffré depuis le
  stockage pour le relayer : environ 1,1 Mio par photo vue, bien plus pour une vidéo.
- **Revoir une case** : la visionneuse garde en mémoire les 8 derniers médias ; un rechargement de
  la page refait le téléchargement.
- **Envoyer une photo** : un dépôt (stockage, pas de sortie de données) et une clé enveloppée de
  80 octets par destinataire en base.

## 4. Ce que cela permet

Hypothèse « calendrier de l'Avent » : 25 photos, chacune vue en moyenne deux fois (dont un
rechargement) par chacun de ses destinataires.

| Quota                 | Calcul                                                 | Limite approximative                     |
| --------------------- | ------------------------------------------------------ | ---------------------------------------- |
| Sortie de 5 Go / mois | 25 photos × 2 vues × 1,1 Mio = 55 Mio par destinataire | **environ 90 destinataires** en décembre |
| Stockage de 1 Go      | 25 photos × 1,1 Mio = 28 Mio par calendrier            | environ 35 calendriers de photos         |
| 500 000 invocations   | 25 × 2 vues × 2 fichiers = 100 par destinataire        | environ 5 000 destinataires              |
| Base de 500 Mo        | quelques Ko par photo et par destinataire              | sans objet à cette échelle               |

Conséquences :

- **La sortie de données est la vraie limite** : une centaine de destinataires actifs en décembre
  sur le plan gratuit, beaucoup moins avec des vidéos (une vidéo de 50 Mio vue deux fois par
  25 personnes consomme à elle seule 2,5 Go). Pour la bêta, passer au plan Pro (250 Go) ou à
  l'hébergement Scaleway prévu après la bêta, où la sortie du stockage objet est facturée à part.
- La même limite est un levier de déni de service : un compte destinataire qui télécharge en
  boucle peut l'épuiser. Risque accepté pendant l'alpha ; limite de débit sur les
  téléchargements et alerte sur la sortie de données exigées avant la bêta (SECURITY.md,
  « Conditions de mise en ligne de la bêta »). Réponses en place depuis le 2026-12-21
  ([ADR 0051](../adr/0051-quota-de-volume.md), lot C de la revue 8d-3) :
  - **quota de volume par compte** : 1 Gio livré par 24 heures glissantes, refusé au-delà comme
    le quota de fichiers. Un seul compte ne peut donc consommer qu'environ un cinquième de la
    sortie mensuelle du plan gratuit par jour, contre près de 100 Gio avec le seul compteur de
    2 000 fichiers ;
  - **alerte `egress`** à l'adresse d'exploitation : 1 Gio livré au total sur 24 h (le plan
    gratuit en permet environ 170 Mio par jour en moyenne) ou 512 Mio pour un seul compte ;
    relancée à chaque passage horaire au-delà de 2 Gio au total ou d'un compte au quota.
    Plusieurs comptes ensemble sont signalés, pas bloqués.

  Restent : la limite par IP à la passerelle (lot D) et la réserve N1 : un compte qui appelle
  directement l'Edge Function de révélation reçoit un chemin signé réutilisable pendant 60 s,
  sans limite de téléchargements parallèles, et contourne le quota comme l'alerte. Réserver la
  fonction au serveur du site est une condition de la bêta. Les volumes comptés sont ceux des
  autorisations (taille des fichiers), pas la sortie facturée par Supabase.

- Le stockage suit : une trentaine de calendriers de photos, quelques-uns s'ils contiennent des
  vidéos.
- La puissance mesurée en section 1 n'est pas le facteur limitant à l'échelle d'une bêta entre amis.

## 5. Limites de l'exercice

- Les photos des tests de charge font quelques dizaines de Kio : le relais de fichiers de 1 à
  50 Mio sous charge n'est pas encore mesuré (8d-3, ou avec l'infrastructure de la bêta).
- Le pooler de connexions de Supabase Cloud (réglé à 15 connexions par utilisateur de pool et
  200 clients) n'existe pas dans la pile locale : sa saturation n'est pas testée.
- Les quotas ci-dessus sont ceux publiés par Supabase à la date indiquée ; ils peuvent changer.
