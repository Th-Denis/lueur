#!/usr/bin/env python3
"""Copie du journal de sécurité vers un bucket verrouillé 90 jours (ADR 0056).

Lancé toutes les 15 minutes par l'unité `lueur-audit`. Le journal vit dans la même
base que l'application : qui en prend le contrôle peut l'effacer. Ces copies, non.

- Premier passage de la journée : tout le journal, sauf les derniers mois de sa
  conservation (common.AUDIT_COPIED). Un événement est donc couvert toute l'année.
- Passages suivants : l'heure qui précède le dernier dépôt, et la suite. Un passage
  manqué est rattrapé ; audit_check.py retire les doublons.
- Chaque passage dépose un fichier, même vide : une absence se remarque.
- Rien n'est gardé ici : le point de reprise est la date du dernier dépôt, donnée
  par le bucket.
"""

import json
import sys
from datetime import datetime, timezone
from pathlib import Path

import common
from common import AUDIT_COPIED, AUDIT_NAME, AUDIT_OVERLAP, AUDIT_ROWS, BackupError, Tools

CONFIG_FILE = Path("/run/lueur/backup.json")
# En mémoire : configuration, et fichier chiffré le temps de l'envoi.
WORK_DIR = Path("/tmp")


def start_of_copy(deposits, now):
    """Date à partir de laquelle copier, et s'il s'agit d'une copie complète."""
    # Date du bucket, jamais celle du nom : un nom daté du futur, déposé par un
    # attaquant, ferait sauter des événements.
    last = max(deposits, default=None)
    if last is None or last.date() != now.date():
        return now - AUDIT_COPIED, True
    return last - AUDIT_OVERLAP, False


def main():
    """Lit les événements, les chiffre et les dépose."""
    configuration = json.loads(CONFIG_FILE.read_text(encoding="utf-8"))
    tools = Tools(WORK_DIR, configuration["database"], configuration["s3"])
    now = datetime.now(timezone.utc)
    deposits = tools.deposits(f"{common.AUDIT_BUCKET}/log", AUDIT_NAME).values()
    start, complete = start_of_copy(deposits, now)

    path = WORK_DIR / f"{now:%Y%m%dT%H%M%SZ}.jsonl.gz.age"
    query = tools.query_command(
        f"{AUDIT_ROWS} where a.created_at > '{start.isoformat()}' order by a.id"
    )
    tools.encrypt(query, configuration["recipient"], path)
    size = path.stat().st_size
    tools.rclone("move", str(path), f"s3:{common.AUDIT_BUCKET}/log")
    kind = "copie complète" if complete else "derniers événements"
    print(f"Journal copié : {kind}, {size} octets chiffrés.")


if __name__ == "__main__":
    try:
        main()
    except BackupError as error:
        sys.exit(f"ERREUR : {error}")
    except Exception as error:  # pylint: disable=broad-except
        # Le type seulement : un message d'exception peut citer une valeur.
        sys.exit(f"ERREUR inattendue : {type(error).__name__}")
