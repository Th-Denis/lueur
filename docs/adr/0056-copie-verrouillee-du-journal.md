# 0056. Copie verrouillée du journal de sécurité

- Statut : accepté. Met en œuvre l'ADR 0054 (D5, « copie en ajout seul, verrouillée 90 jours »,
  ASVS 16.4.3), avec l'image et les clés de l'ADR 0055.
- Date : 2026-12-23

## Contexte

`audit.audit_log` refuse les modifications, même à son propriétaire, mais vit dans la même base que
l'application : qui contrôle la base peut retirer cette protection et effacer ses traces. Il faut une
copie ailleurs, que ni la base ni l'instance ne puissent réécrire.

## Décision

### D1. Un fichier toutes les 15 minutes

- Un conteneur séparé lit les nouveaux événements, les chiffre avec la clé publique age des
  sauvegardes, et dépose un fichier daté dans `lueur-beta-audit`, verrouillé 90 jours.
- 15 minutes : c'est le temps dont disposerait un attaquant pour effacer une trace avant sa copie.
  Plus court ne changerait pas grand-chose, et chaque passage coûte une connexion à la base.
- Un fichier est déposé même sans événement : un silence se remarque.
- **Le premier fichier de chaque jour contient tout le journal**, les suivants seulement la dernière
  heure et la suite. Sans copie complète, un événement ne serait protégé que 91 jours, alors que la
  base le garde un an : ses traces anciennes s'effaceraient sans bruit.
- Un événement n'est plus copié après 273 jours : sa dernière copie expire alors avant ses 12 mois, la
  durée annoncée aux utilisateurs.
- Le point de reprise est la date du dernier dépôt, donnée **par le bucket**. Aucun état sur
  l'instance ; un passage manqué est rattrapé par le suivant.

### D2. Contenu

Toutes les colonnes : identifiants, nature, date, empreinte à clé de l'adresse IP. Ni email ni texte
libre. Chiffré quand même : l'instance peut lire le bucket, et la suite des événements d'une personne
en dit déjà beaucoup.

### D3. Mêmes compte de base, clé de bucket et paire age que les sauvegardes

Une séparation n'apporterait rien : les deux tournent sur la même instance, et le droit d'écrire de
Scaleway porte sur le projet entier. Cette clé ne peut ni effacer ni raccourcir un verrou.

### D4. Une copie ne vaut que si on la compare

`audit_check.py`, depuis un poste d'administration, ouvre les copies et les compare à la base. Il
signale les événements **effacés, modifiés ou jamais copiés**, avec leur contenu d'origine, les
périodes de plus d'une heure sans copie, l'absence de copie complète récente, et les copies
remplacées ou au nom trompeur.

**Une copie n'est pas digne de confiance** : une instance piratée peut en déposer de fausses, que le
verrou empêche ensuite de retirer. Un nom ou un contenu piégé est donc une anomalie nommée, jamais un
arrêt.
Les lectures sont bornées, et la première copie d'un événement fait foi : une fausse, déposée plus
tard, est signalée comme contradictoire.

## Alternatives écartées

- **Envoyer chaque événement en direct** : une panne du bucket ralentirait ou ferait échouer les
  connexions, et il faudrait une file d'attente.
- **Réplication de la base** : une suppression serait répliquée aussi.
- **Chaîner les événements par empreinte dans la base** : qui contrôle la base recalcule la chaîne.
- **Seulement une copie complète par jour** : une journée entière effaçable.

## Conséquences

- **Limites, pour un attaquant qui tient la base** : un événement effacé moins de 15 minutes après
  avoir été écrit échappe à la copie. Il peut aussi montrer au compte de lecture une vue différente de
  la réalité, trompant copie et vérification à partir de ce moment.
- **Limites, pour un attaquant qui tient l'instance** : il peut cesser de copier, ou déposer des
  fichiers vides à l'heure dite. Tant que la base est intacte, la comparaison le montre. S'il tient les
  deux, les traces qu'il laisse ensuite sont perdues ; celles déjà copiées restent.
- Un fichier déposé peut être masqué par un autre du même nom ; l'original reste verrouillé, et la
  vérification lit toutes les versions.
- Une copie vit 91 jours. La suppression d'un compte ne l'efface pas, comme en base (intérêt
  légitime, `PRIVACY.md`).
- Le journal technique du site, lui, partira vers Cockpit.
- À essayer sur le vrai bucket : verrou `COMPLIANCE`, expiration, droits de la clé, et lecture des
  anciennes versions, que le faux bucket des essais ne sait pas reproduire.
