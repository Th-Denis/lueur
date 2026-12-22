# Infrastructure de la bêta (ADR 0054) : versions, état distant et chiffrement.
#
# RIEN n'est créé par la lecture de ces fichiers : seule `tofu apply` crée des
# ressources, et elle demande l'accord explicite de Thibaut (ADR 0053).

terraform {
  required_version = ">= 1.13.0, < 2.0.0"

  required_providers {
    scaleway = {
      source = "scaleway/scaleway"
      # La version exacte et ses empreintes sont dans .terraform.lock.hcl.
      version = "~> 2.0"
    }
  }

  # Bucket créé à la main AVANT le premier `init` (README, « Amorçage ») : il ne
  # peut pas être décrit ici, puisqu'il contient cet état. Identifiants lus dans
  # AWS_ACCESS_KEY_ID et AWS_SECRET_ACCESS_KEY, jamais écrits ici.
  backend "s3" {
    bucket = "lueur-beta-tofu-state"
    key    = "beta/site.tfstate"
    region = "fr-par"
    endpoints = {
      s3 = "https://s3.fr-par.scw.cloud"
    }
    # Verrou par écriture conditionnelle : deux exécutions simultanées ne
    # peuvent pas écraser l'état l'une de l'autre.
    use_lockfile = true
    # Contrôles propres à AWS, sans équivalent chez Scaleway.
    skip_credentials_validation = true
    skip_region_validation      = true
    skip_requesting_account_id  = true
    skip_metadata_api_check     = true
    skip_s3_checksum            = true
  }

  # Chiffrement fait par OpenTofu avant tout envoi (ADR 0053).
  encryption {
    key_provider "pbkdf2" "passphrase" {
      passphrase = var.state_passphrase
    }

    method "aes_gcm" "state" {
      keys = key_provider.pbkdf2.passphrase
    }

    # `enforced` : refus d'écrire ou de lire un état ou un plan en clair, même
    # si quelqu'un retire la méthode par erreur.
    state {
      method   = method.aes_gcm.state
      enforced = true
    }

    plan {
      method   = method.aes_gcm.state
      enforced = true
    }
  }
}

# Identifiants lus dans SCW_ACCESS_KEY et SCW_SECRET_KEY.
provider "scaleway" {
  project_id = var.project_id
  region     = var.region
  zone       = var.zone
}
