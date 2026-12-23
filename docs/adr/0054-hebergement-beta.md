# 0054. Hébergement de la bêta : une instance Scaleway dédiée

- Statut : accepté (décision de Thibaut du 2026-12-22 : « Oui, instance dédiée »). Remplace
  Scaleway Serverless Containers dans les specs (§ 3) pour la bêta, et révise l'ADR 0039 (D3)
  sur l'emplacement de la limite de débit. L'ADR 0025 reste valable pour l'alpha.
- Date : 2026-12-22

## Contexte

Les specs prévoyaient la bêta sur Serverless Containers, pour « quelques euros par mois », avec
une « passerelle Scaleway » qui limiterait le débit par IP (ADR 0039, D3, condition d'ouverture de
la bêta). La vérification des offres, le 2026-12-22, contredit ces deux points :

- **aucune offre gérée de Scaleway trouvée ne limite le débit par IP.** Edge Services (pare-feu
  applicatif) n'en documente pas ; un Load Balancer n'accepte pas un conteneur serverless ;
- **le conteneur ne s'éteindrait jamais** : il s'arrête après 15 minutes sans requête, or les
  notifications l'appellent toutes les 10 minutes. Avec le proxy qu'il faudrait lui ajouter, le
  coût calculé est de 22 à 39 € par mois ;
- la taille maximale d'une requête n'est pas documentée pour les conteneurs, alors qu'une vidéo
  chiffrée atteint 50 Mio (ADR 0037).

## Décision

### D1. Une instance dédiée au site

- Une instance `DEV1-S` (2 vCPU, 2 Go), à Paris, dans un **projet Scaleway réservé à la bêta** :
  aucun autre projet ne partage la machine ni les droits. C'est ce qui manquait à l'alpha
  (ADR 0025, « Conséquences » ; ASVS 13.3.1 et 13.3.2). Passage à `DEV1-M` (4 Go) si la mémoire
  manque : une variable à changer.
- Coût calculé d'après les tarifs publics : environ 12 € par mois (instance, IPv4, 20 Go de
  disque), 20 € en `DEV1-M`.
- Pare-feu fermé par défaut : 80 et 443 pour tous, 22 pour les seules adresses d'administration.
- IPv4 seulement au départ : derrière la publication de ports de Docker, l'adresse d'un client
  IPv6 pourrait être remplacée par une adresse interne, et la limite par IP deviendrait commune à
  tous. IPv6 pourra être ajouté après un test sur l'instance.

### D2. Caddy, puis HAProxy, puis le site

- **Caddy** termine HTTPS et renouvelle les certificats, comme en alpha.
- **HAProxy** limite le débit : 300 requêtes par minute et par IP (seuil de l'ADR 0039), réponse
  429 sans détail. Une IPv6 est comptée par préfixe /64, comme dans `client-ip.ts`.
- Les fichiers statiques versionnés (`/_next/static/`) ont leur propre compteur, 1 500 par minute :
  une page en charge plusieurs dizaines, et une famille ou un opérateur mobile partage souvent une
  seule adresse. Ils ne touchent ni la base ni le stockage.
- **Requêtes simultanées** bornées elles aussi par adresse (50, et 100 pour les fichiers statiques),
  car le débit par minute ne voit pas une requête qui reste ouverte. Avant Caddy, le système borne à
  100 les connexions ouvertes par adresse ; des délais ferment les clients trop lents.
- Un corps de plus de 2 Mo n'est accepté que pour l'envoi des fichiers chiffrés (55 Mo).
- Ni l'adresse demandée ni l'IP du client n'entrent dans les journaux des proxys.
- Caddy **remplace** `X-Forwarded-For` par l'adresse vue sur la connexion ; HAProxy ne lit que
  cette valeur et refuse une requête qui ne la porte pas. Le client ne peut donc pas choisir son
  adresse, et `LUEUR_TRUSTED_PROXY_HOPS=1` reste exact.
- Pourquoi deux proxys : Caddy n'a pas de limite de débit sans module tiers à compiler
  (ADR 0039), et confier les certificats à HAProxy ajouterait un outil de renouvellement.

### D3. Secrets dans Scaleway Secret Manager

- OpenTofu crée des secrets **vides**. Leurs valeurs sont saisies hors d'OpenTofu : elles
  n'entrent ni dans l'état, ni dans un plan, ni dans le dépôt.
- L'instance lit ces secrets avec une application IAM limitée à cette lecture, dans ce seul
  projet. La clé de cette application est créée hors d'OpenTofu et déposée par SSH, jamais dans
  les données de démarrage de l'instance, lisibles par tout processus local.
- Les valeurs sont écrites en mémoire (`/run`), et le site les lit lui-même au démarrage. Elles ne
  passent pas par les variables d'environnement de Docker, qui les recopierait sur le disque.
- Limite assumée : la clé de lecture reste sur le disque de l'instance (root, mode 600). Une
  compromission root donne accès aux secrets, comme sur tout serveur qui doit les utiliser.
- **Mise en œuvre (2026-12-23)** : `infra/beta/instance/fetch-secrets.py`, lancé avant Docker à
  chaque démarrage. Il vérifie la forme de chaque valeur, refuse deux clés Supabase inversées (les
  requêtes des utilisateurs échapperaient à la RLS), et n'écrit rien si une seule manque. Si Secret
  Manager ne répond pas, il réessaie sans limite : le site revient seul après la panne.
- Cette clé aura une date d'expiration, et sera limitée à l'adresse de l'instance si Scaleway le
  permet (à vérifier).

### D4. Supabase Pro, sur le projet existant

- Le projet Supabase de l'alpha passe au plan Pro (25 $ par mois) **au moment de la bascule** :
  comptes, clés et calendriers sont conservés. Sortie de 250 Go par mois au lieu de 5, plafond de
  dépense laissé actif.
- Les sauvegardes de Supabase (7 jours) ne suffisent pas à la condition de la bêta : des
  sauvegardes chiffrées, fichiers compris, iront dans un bucket Scaleway, et une restauration sera
  testée.

### D5. Deux buckets

- **Sauvegardes** : verrouillées 7 jours contre l'effacement par une clé volée, puis supprimées
  automatiquement ; une donnée effacée du site en disparaît au bout de 37 jours environ.
- **Journal d'audit** : copie en ajout seul, verrouillée 90 jours (ASVS 16.4.3). Le mode
  `GOVERNANCE` sert aux essais ; `COMPLIANCE`, que personne ne peut lever avant l'échéance, sera
  activé à l'ouverture de la bêta.
- 90 jours, et non l'année de conservation en base : c'est le temps d'une enquête, et une donnée
  verrouillée ne peut pas être effacée sur demande.

### D6. État d'OpenTofu

- Bucket séparé, créé à la main avant tout le reste, versions activées ; état et plans chiffrés
  par OpenTofu (ADR 0053), chiffrement **imposé** par la configuration.
- La phrase de passe est gardée par Thibaut dans son gestionnaire de mots de passe, avec une copie
  hors ligne. Elle n'est pas dans Secret Manager : l'état décrit ce service, et la perte du compte
  Scaleway emporterait alors les deux.
- Scaleway documente les écritures conditionnelles dont dépend le verrou de l'état
  (`use_lockfile`) ; un essai reste à faire sur le bucket réel.

### D7. Mise en place à côté de l'alpha

- La bêta est montée sur `beta.lueur.photo`, sans toucher à l'alpha, puis le nom principal est
  basculé.
- **L'essai utilise un projet Supabase distinct, gratuit, avec des comptes fictifs** : les specs
  (§ 7 bis) interdisent les données réelles hors production. Le projet réel n'est branché qu'à la
  bascule.
- **À la bascule, l'alpha est arrêtée, sa configuration effacée et ses secrets renouvelés**
  (`service_role`, SMTP, appels internes, révélation) : son instance est partagée, et une ancienne
  clé encore valide annulerait l'intérêt de l'instance dédiée. Pour `LUEUR_SERVER_SECRET` et la clé
  des notifications push, les effets sur les compteurs et les abonnements sont à mesurer avant.

## Alternatives écartées

- **Serverless Containers, avec un proxy limiteur dans un second conteneur** : plus cher pour un
  site toujours allumé, et la limite dépendrait de l'adresse transmise par Scaleway. À reconsidérer
  si la bêta grandit ou si une coupure devient gênante.
- **Espacer les notifications à 2 heures pour laisser le conteneur s'éteindre** : 3 à 7 € par mois
  selon notre estimation, mais des photos annoncées en retard, des alertes de sécurité retardées
  et un démarrage lent pour le premier visiteur.
- **Garder l'instance de l'alpha** : partagée avec d'autres projets, secrets lisibles par leur
  administrateur.
- **Limiteur dans Next.js ou en base** : déjà écarté par l'ADR 0039.

## Conséquences

- Une seule machine : une panne ou un redémarrage coupe le site. Accepté pour une bêta entre amis.
- Le système est à notre charge : correctifs de sécurité installés automatiquement, avec un
  redémarrage nocturne si nécessaire. Les images de Caddy et de HAProxy, épinglées, sont suivies
  par Dependabot, et la CI rejoue les tests de `infra/beta/` à chaque PR (accord de Thibaut du
  2026-12-23).
- **Adresse partagée** : derrière un même opérateur mobile ou Wi-Fi, une personne qui insiste peut
  faire bloquer les autres pendant une minute. Inhérent à une limite par IP.
- **Le filtrage sortant (ASVS 13.2.5) reste ouvert** : le pare-feu de Scaleway filtre des
  adresses, pas des noms, et celles de Supabase ou des services push changent.
- Livré ici : description de l'infrastructure et chaîne de proxys, testées sans rien créer.
  Ajoutés le 2026-12-23 : déploiement depuis `main` seulement, avec retour automatique à la version
  précédente, lecture des secrets, puis sauvegardes chiffrées (ADR 0055) et copie du
  journal d'audit (ADR 0056), journaux et alertes (ADR 0057). **Restent à faire avant l'ouverture** : première
  sauvegarde et restauration réelles, première copie du journal, premières alertes,
  essai de la limite sur l'instance réelle.

## Références (consultées le 2026-12-22)

- Limites des conteneurs : <https://www.scaleway.com/en/docs/serverless-containers/concepts/containers-limitations/>
- FAQ des conteneurs (Load Balancer) : <https://www.scaleway.com/en/docs/serverless-containers/faq/>
- Pare-feu applicatif : <https://www.scaleway.com/en/docs/edge-services/how-to/configure-waf/>
- Tarifs des instances : <https://www.scaleway.com/en/pricing/virtual-instances/>
- Tarifs de Supabase : <https://supabase.com/pricing>
