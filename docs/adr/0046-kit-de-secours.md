# 0046. Kit de secours obligatoire à l'inscription, fin du « Plus tard »

- Statut : accepté (décision de Thibaut du 2026-12-17 : « On crée d'abord le kit de secours, et on
  demande de l'enregistrer à la création du compte, ça enlève le "plus tard" » ; détails décidés
  par Claude). Remplace le « Plus tard » de l'[ADR 0027](0027-phrase-de-recuperation-plus-tard.md)
  (D2) et la règle de synchronisation de l'[ADR 0045](0045-passkey-par-defaut.md) (D2 à D4) ; le
  parcours passkey de l'ADR 0045 (D1) reste.
- Date : 2026-12-17

## Contexte

L'ADR 0045 propose la passkey d'abord et met la phrase de côté, « à noter plus tard », chiffrée
dans le coffre du navigateur. La relecture de sécurité de la PR #69 a relevé que cette phrase
pouvait y rester indéfiniment : sur un appareil compromis ou partagé, elle ouvre la sauvegarde
publiée. Et noter 12 mots à la main reste le passage le plus lourd de l'inscription.

Les autres applications chiffrées de bout en bout remettent un **kit de secours** : un document à
garder (1Password : « Emergency Kit » en PDF ; Proton, Bitwarden : clé ou fichier de secours).
L'utilisateur l'enregistre dans ses fichiers ou l'imprime, sans rien recopier.

## Décision

### D1. Kit obligatoire à l'inscription, pour tous

Après la passkey (ou directement, si l'appareil n'en gère pas ou si l'utilisateur continue sans),
l'écran « Enregistrez votre kit de secours » est obligatoire :

- « Enregistrer mon kit de secours » crée le PDF **dans le navigateur** et le remet : partage du
  système (Web Share API avec fichier) sur un appareil tactile, téléchargement ailleurs ;
- « C'est fait, continuer » n'apparaît qu'une fois le kit remis (partage terminé ou
  téléchargement lancé ; une annulation du partage ne compte pas) ; « Enregistrer à nouveau »
  reste possible ;
- passkey créée avant le kit : son enveloppe (chiffrée) attend en mémoire et n'est enregistrée
  qu'après la publication et la vérification de l'appareil ; si le serveur la refuse, l'inscription
  aboutit quand même (le kit est remis) et ouvre les réglages de sécurité, qui montrent qu'aucune
  passkey n'est enregistrée ; une coupure réseau mène à l'espace ;
- le téléchargement révoque son adresse `blob:` après une minute (une révocation immédiate
  annulerait le téléchargement sur certains navigateurs) ;
- alternative : « Je préfère noter les 12 mots à la main », avec la ressaisie de 3 mots
  (décision du 2026-11-29) ; et inversement depuis la ressaisie.

« Plus tard » disparaît : la phrase n'est **plus jamais écrite sur l'appareil**. Après une
publication réussie, l'emplacement « phrase à noter » est seulement vidé d'une éventuelle phrase
périmée.

### D2. Contenu du PDF

Une page A4 : titre, pseudo, date de création (jour, en français), explication, les 12 mots
numérotés sur trois colonnes, un QR code qui contient les 12 mots séparés par une espace (NFC), et
trois conseils (où le garder, ne le montrer à personne, Lueur ne demandera jamais ces mots ; que
Lueur ne peut pas le redonner est dit dans l'introduction). Aucun
identifiant de compte, aucun email, aucune URL : le kit seul ne dit pas à quel compte il ouvre
l'accès au-delà du pseudo.

Le PDF est écrit à la main (`packages/core/src/recovery-kit/`) : un seul objet de page, police
Helvetica standard (Windows-1252, aucune police embarquée), le QR dessiné par un rectangle par
module. Pas de bibliothèque PDF : quelques centaines d'octets de structure suffisent, testés
octet par octet (table xref, longueur du flux).

### D3. Restauration : « Scanner mon kit »

Sur l'écran de restauration d'un nouvel appareil, « Scanner mon kit » (si `getUserMedia` existe)
ouvre la caméra arrière, lit le QR toutes les 250 ms et, s'il contient exactement 12 mots en
minuscules (Zod côté client : forme, longueur ≤ 400), suit le chemin de la phrase saisie (Argon2id
dans le Worker). La vidéo ne quitte jamais l'appareil ; les images sont effacées après lecture ; la
caméra est coupée dès la phrase lue ou à la fermeture. Le décodeur est chargé à la demande, après
l'accord de la caméra.

### D4. Comptes créés avant

Les appareils de l'alpha qui gardent une phrase « plus tard » conservent le bandeau de rappel et la
page « /espace/phrase », qui propose maintenant aussi le kit : une fois remis et confirmé (« C'est
fait »), l'emplacement est effacé, comme après la ressaisie. La garde qui empêche de retirer la
dernière passkey tant qu'une telle phrase attend (ADR 0045) reste.

### D5. Code retiré

La règle de synchronisation de l'ADR 0045 (lecture des indicateurs BE/BS, préférence locale
« passkey synchronisée », rappel discret, page de la phrase avec `?raison=`) n'a plus d'objet :
avec le kit, la phrase ne dépend plus de la synchronisation de la passkey.

### D6. Dépendances

- `uqr` 0.1.3 (MIT, aucune dépendance) dans `packages/core` : encodage du QR en matrice, sans
  DOM ni API Web (le module servira aussi au mobile) ;
- `jsqr` 1.4.0 (Apache-2.0, aucune dépendance) dans `apps/web` : décodage du QR depuis les pixels
  de la caméra.

## Alternatives écartées

- **Garder « Plus tard » avec une échéance** (effacement après N jours) : la phrase reste sur
  l'appareil pendant ce temps, et un rappel ignoré finit en perte de secours silencieuse.
- **Bibliothèque PDF** (pdf-lib, jsPDF) : plusieurs centaines de Ko et une surface d'attaque pour
  une page fixe ; le PDF écrit à la main est court et testé.
- **QR contenant la sauvegarde chiffrée ou un lien** : le QR ne contient que la phrase ; rien qui
  mène à un serveur.
- **`BarcodeDetector` natif** : absent de Firefox et de Safari sur ordinateur ; `jsqr` couvre tous
  les navigateurs.

## Conséquences

- Le kit est aussi sensible que la phrase : qui le trouve peut ouvrir la sauvegarde. Les conseils
  du PDF et de l'écran le disent ; c'est le même risque que le papier de la phrase.
- Le PDF passe par le partage du système ou le dossier de téléchargements : il peut être
  synchronisé par l'utilisateur (iCloud Drive, Google Drive). C'est voulu (c'est ce qui le rend
  durable), et c'est le choix de l'utilisateur ; la phrase ne transite jamais par Lueur.
- Les tests e2e ne peuvent plus créer l'état « phrase plus tard » (aucun parcours ne le crée, et le
  déposer à la main demanderait de la cryptographie hors de `packages/crypto`) : le bandeau et la
  page de la phrase gardée restent couverts par les tests du coffre et du composant, plus en e2e.
