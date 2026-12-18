# Diagrammes

Diagrammes de la documentation, produits avec [Archify](https://github.com/tt-a1i/archify)
(skill installé côté développeur, hors du dépôt). Pour chacun, le dépôt garde :

- la **source** `*.archify.json` : composants, relations, et pour chaque composant le fichier et
  les lignes du code qui le justifient, épinglés sur un commit (`meta.repository.revision`) ;
- l'**image** `*.svg`, affichée dans la documentation (thème clair ou sombre selon le lecteur).

Les pages HTML interactives et les reçus de contrôle sont régénérables et ignorés par git.

| Diagramme                                                    | Utilisé dans                                           |
| ------------------------------------------------------------ | ------------------------------------------------------ |
| [Architecture d'ensemble (alpha)](architecture-ensemble.svg) | [ARCHITECTURE.md](../../ARCHITECTURE.md#vue-densemble) |

## Mettre à jour un diagramme

Quand l'architecture change, modifier la source (et, si les fichiers cités ont bougé, les lignes
et `meta.repository.revision` au nouveau commit), puis depuis la racine du dépôt :

```sh
node <skill archify>/bin/archify.mjs finalize architecture docs/diagrammes/architecture-ensemble.archify.json docs/diagrammes/architecture-ensemble.html --repo-root . --quality showcase
node <skill archify>/bin/export-svg.mjs docs/diagrammes/architecture-ensemble.html docs/diagrammes/architecture-ensemble.svg auto
```

`finalize` vérifie que chaque référence au code existe bien au commit épinglé, la lisibilité du
dessin et son rendu dans un vrai navigateur ; ne publier le SVG que si tous les contrôles passent.

Aucune donnée sensible dans un diagramme : uniquement des noms de composants, de fichiers et de
fonctions, jamais de secret, d'adresse ou d'identifiant d'environnement autre que publics.
