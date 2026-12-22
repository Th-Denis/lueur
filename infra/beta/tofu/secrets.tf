# Secrets du site et droits de l'instance (ADR 0054, D3).
#
# Seuls les CONTENANTS sont décrits. Les valeurs sont saisies hors d'OpenTofu :
# ne jamais ajouter de `scaleway_secret_version` ni de `scaleway_iam_api_key`,
# leur valeur entrerait dans l'état.
#
# L'instance peut lire TOUS les secrets de ce projet : n'y ranger ni la clé de
# déchiffrement des sauvegardes, ni aucun secret d'administration.

locals {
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
  }
}
