# 0051. Quota de volume livré par compte et alerte de sortie de données

- Statut : accepté (lot C de la grille ASVS 5.0 niveau 2, demandé par Thibaut le 2026-12-21 ;
  valeurs choisies par Claude dans le cadre de l'autonomie accordée, à régler par PR après
  observation). Complète l'ADR 0018 (livraison des fichiers) et l'ADR 0040 (alertes).
- Date : 2026-12-21

## Contexte

La grille ASVS ([docs/securite/asvs.md](../securite/asvs.md), 2.4.1 et 15.2.2) et l'étude de
capacité ([docs/securite/capacite.md](../securite/capacite.md)) relèvent que la vraie limite de
Lueur est la **sortie de données** (5 Go par mois sur le plan gratuit de Supabase Cloud). Or le
compteur `item_download` de `public.authorize_item_delivery` compte des **fichiers** (2 000 par
compte et 3 000 par IP sur 24 h) : depuis les vidéos (ADR 0037, 50 Mio au plus), un seul compte
peut vider en une journée la sortie du mois, sans rien déclencher, puisque l'alerte `downloads`
(ADR 0040) ne regarde, elle aussi, que des nombres de fichiers.

La limite de débit par IP à la passerelle (ADR 0039, D3) dépend de l'hébergement de la bêta
(lot D) : elle n'est pas traitée ici.

## Décision

### D1. Un quota de volume par compte : 1 Gio par 24 heures glissantes

- `public.authorize_item_delivery` additionne, pour le compte, la taille du fichier autorisé
  (`items.photo_size` ou `items.thumbnail_size` selon le rôle demandé, tailles vérifiées dans le
  stockage à la confirmation de l'envoi). Une livraison qui ferait dépasser **1 Gio sur les
  dernières 24 heures** est refusée avec le même refus que le quota de fichiers : le site affiche
  le message existant, sans détail.
- Seules les livraisons autorisées comptent : un refus ne fait sortir aucun octet.
- Le quota de fichiers reste en place : les deux s'appliquent.
- Pourquoi 1 Gio : une journée d'Avent chargée (une vidéo de 50 Mio revue trois fois, des photos
  et leurs miniatures) reste sous 300 Mio ; un compte qui moissonne tout ce qu'il peut voir est
  arrêté après quelques vidéos de plus. Valeur écrite une seule fois en base.

### D2. Une alerte de sortie de données

Deux signaux anonymes rejoignent `public.read_security_signals` (ADR 0040, D1), sur les
**24 dernières heures** (les autres portent sur la dernière heure) : le volume total livré et le
plus gros volume livré à un seul compte. Une nouvelle catégorie d'alerte `egress` se déclenche si :

- le volume total atteint **1 Gio** en 24 heures (le plan gratuit en permet environ 170 Mio par
  jour en moyenne ; une telle journée annonce un dépassement du mois) ;
- ou un compte atteint **512 Mio**, la moitié de son quota.

Mêmes règles d'envoi que les autres catégories (ADR 0040, D4) : email sans compte ni lien, au plus
toutes les 6 heures, sauf dépassement fort. Pour `egress`, les seuils forts sont fixés à la main
(relecture de sécurité du lot C, N2) : **2 Gio** au total ou **1 Gio** pour un compte. « 5 fois le
seuil » serait inatteignable pour un compte (borné par son quota de 1 Gio) et trop tardif au total
(5 Gio, toute la sortie du mois) : un attaquant pourrait occuper le créneau de 6 h avec un compte
à 512 Mio, puis faire sortir plusieurs gibioctets sans nouvel email.

## Alternatives écartées

- **Compter les octets réellement servis** (journaux du stockage) : propre au fournisseur, lu après
  coup ; la taille annoncée et vérifiée de chaque fichier suffit, car le serveur télécharge le
  fichier chiffré une fois par autorisation (ADR 0018) ; voir la limite des URL signées dans les
  conséquences.
- **Baisser le quota de fichiers** : ne distingue pas une photo de 200 Kio d'une vidéo de 50 Mio.
- **Quota global qui refuse les livraisons** au-delà d'un volume du mois : une attaque bloquerait
  tous les destinataires ; l'alerte laisse la décision à l'exploitant (procédure d'incident).

## Conséquences

- Le quota par compte protège la sortie du mois contre un seul compte ; plusieurs comptes ensemble
  restent visibles par l'alerte, pas bloqués. La limite par IP à la passerelle (lot D) complétera.
- **Le quota borne les autorisations, pas les octets servis, et ne protège pas contre un client
  scripté** (relecture de sécurité du lot C, N1, gravité élevée, antérieur à ce lot) : une URL
  signée de Supabase Storage reste valable 60 secondes (règle 3 de CLAUDE.md) et le stockage
  vérifie le jeton au début de chaque téléchargement, sans usage unique. Le site télécharge le
  fichier lui-même, une fois, sans jamais transmettre l'URL ; mais l'Edge Function de révélation
  répond à tout compte qui l'appelle directement avec son jeton, et lui renvoie le chemin signé.
  Pendant 60 secondes, ce client peut lancer autant de téléchargements parallèles qu'il veut : une
  vidéo de 50 Mio (la sienne suffit, l'aperçu de l'expéditeur est autorisé) téléchargée cent fois
  représente toute la sortie d'un mois du plan gratuit, pour une seule autorisation comptée. Ni le
  quota ni l'alerte `egress` ne le voient. Deux corrections possibles : réserver l'Edge Function
  au serveur du site tant que le mobile n'existe pas, ou lui faire servir le fichier elle-même
  plutôt que son chemin. Décision de Thibaut du 2026-12-21 : **réserver l'Edge Function au serveur
  Next.js**, dans une PR séparée, avant la bêta (ajoutée aux conditions de mise en ligne de la
  bêta dans SECURITY.md). Traité par l'[ADR 0052](0052-revelation-reservee-au-serveur.md) (secret
  partagé contrôlé en premier) : implémenté, pas encore déployé en production.
- `delivered_bytes_24h` ne mesure pas toute la sortie de Supabase (réponses de l'API, URL
  réutilisées) : c'est un indicateur d'anomalie, pas un compteur de facturation.
- Les seuils se règlent par une simple PR (base pour le quota, code pour l'alerte).
- Dans la grille ASVS, 2.4.1 et 15.2.2 restent « Partiel » : la partie « volume et alerte de
  sortie » est traitée, la limite de débit par IP à la passerelle reste au lot D.
