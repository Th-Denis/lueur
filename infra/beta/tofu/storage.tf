# Buckets de la bêta (ADR 0054, D5 ; sauvegardes : ADR 0055), dans leur propre
# projet : le droit d'écrire de la sauvegarde porte sur un projet entier. La copie
# du journal d'audit y est déposée toutes les 15 minutes (ADR 0056).

resource "scaleway_object_bucket" "backups" {
  name       = "lueur-beta-backups"
  project_id = var.storage_project_id
  tags       = local.bucket_tags

  # Ne peut être activé qu'à la création. Sans verrou, une clé volée
  # pourrait effacer toutes les sauvegardes, versions comprises.
  object_lock_enabled = true

  versioning {
    enabled = true
  }

  lifecycle_rule {
    id      = "expire-backups"
    enabled = true
    expiration {
      days = 30
    }
    # Une copie effacée, remplacée ou expirée reste récupérable 7 jours : une
    # donnée disparaît donc au bout de 37 jours environ.
    noncurrent_version_expiration {
      noncurrent_days = 7
    }
    # Un envoi interrompu ne doit pas occuper (et coûter) indéfiniment.
    abort_incomplete_multipart_upload_days = 2
  }

  lifecycle {
    prevent_destroy = true
  }
}

resource "scaleway_object_bucket_lock_configuration" "backups" {
  bucket     = scaleway_object_bucket.backups.id
  project_id = var.storage_project_id

  rule {
    default_retention {
      # Levable par l'administrateur seulement, par exemple pour effacer une
      # donnée sur demande.
      mode = "GOVERNANCE"
      days = 7
    }
  }
}

resource "scaleway_object_bucket" "audit" {
  name       = "lueur-beta-audit"
  project_id = var.storage_project_id
  tags       = local.bucket_tags

  # Ne peut être activé qu'à la création, et impose les versions.
  object_lock_enabled = true

  versioning {
    enabled = true
  }

  lifecycle_rule {
    id      = "expire-audit"
    enabled = true
    # Après le verrou de 90 jours, plus rien ne justifie de garder la copie.
    expiration {
      days = 91
    }
    noncurrent_version_expiration {
      noncurrent_days = 1
    }
  }

  lifecycle {
    prevent_destroy = true
  }
}

resource "scaleway_object_bucket_lock_configuration" "audit" {
  bucket     = scaleway_object_bucket.audit.id
  project_id = var.storage_project_id

  rule {
    default_retention {
      mode = var.audit_lock_mode
      days = 90
    }
  }
}
