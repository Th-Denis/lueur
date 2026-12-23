# Secrets du site et droits de l'instance (ADR 0054, D3).
#
# Seuls les CONTENANTS sont décrits. Les valeurs sont saisies hors d'OpenTofu :
# ne jamais ajouter de `scaleway_secret_version` ni de `scaleway_iam_api_key`,
# leur valeur entrerait dans l'état.
#
# L'instance peut lire TOUS les secrets de ce projet : n'y ranger ni la clé de
# déchiffrement des sauvegardes, ni aucun secret d'administration.

locals {
  from_the_instance = "request.ip == '${scaleway_instance_ip.site.address}'"

  # Une entrée par variable secrète du site (infra/alpha/runtime.conf.example).
  # Les réglages non secrets n'ont rien à faire ici : chaque version est payée.
  secret_names = toset([
    "SUPABASE_ANON_KEY",
    "SUPABASE_SERVICE_ROLE_KEY",
    "LUEUR_SERVER_SECRET",
    "LUEUR_NOTIFICATION_DISPATCH_SECRET",
    "LUEUR_REVEAL_CALLER_SECRET",
    "LUEUR_SMTP_PASSWORD",
    "LUEUR_VAPID_PRIVATE_KEY",
    "LUEUR_BACKUP_DB_PASSWORD",
    "LUEUR_BACKUP_S3_SECRET_KEY",
    "LUEUR_COCKPIT_TOKEN",
  ])
}

resource "scaleway_secret" "site" {
  for_each = local.secret_names

  name        = each.value
  path        = "/site"
  description = "Variable ${each.value} du site de la bêta (valeur saisie à la main)"
  tags        = local.tags
  # Refuse une suppression accidentelle.
  protected = true
}

resource "scaleway_iam_application" "instance" {
  name        = "lueur-beta-instance"
  description = "Lecture des secrets du site par l'instance de la bêta, rien d'autre"
  tags        = local.tags
}

resource "scaleway_iam_policy" "instance_reads_secrets" {
  name           = "lueur-beta-instance-secrets"
  description    = "L'instance lit les valeurs des secrets du projet de la bêta"
  application_id = scaleway_iam_application.instance.id
  tags           = local.tags

  rule {
    project_ids = [var.project_id]
    # Accès aux valeurs, sans droit de modifier ou supprimer.
    permission_set_names = ["SecretManagerSecretAccess"]
    # Une clé volée ne sert à rien depuis une autre machine.
    condition = local.from_the_instance
  }
}

# Application séparée : la sauvegarde ne reçoit pas la clé qui lit les secrets.
resource "scaleway_iam_application" "backup" {
  name        = "lueur-beta-backup"
  description = "Écriture des sauvegardes de la bêta, rien d'autre"
  tags        = local.tags
}

resource "scaleway_iam_policy" "backup_writes_objects" {
  name           = "lueur-beta-backup-objects"
  description    = "Ajout de sauvegardes, sans pouvoir en effacer"
  application_id = scaleway_iam_application.backup.id
  tags           = local.tags

  rule {
    project_ids = [var.storage_project_id]
    # Lecture : comparer ce qui est déjà sauvegardé. Aucun droit d'effacer ni de
    # changer les règles du bucket. Remplacer reste possible : l'ancienne version
    # est gardée 7 jours (ADR 0055, D4).
    permission_set_names = ["ObjectStorageObjectsRead", "ObjectStorageObjectsWrite"]
    condition            = local.from_the_instance
  }
}
