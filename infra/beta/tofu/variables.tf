# Réglages de la bêta. Aucune valeur secrète n'a de défaut ; les valeurs réelles
# viennent de variables d'environnement TF_VAR_* ou d'un fichier .tfvars, ignoré
# par git (modèle : terraform.tfvars.example).

variable "state_passphrase" {
  description = "Phrase de passe qui chiffre l'état et les plans (ADR 0054, D6). À donner par TF_VAR_state_passphrase, jamais dans un fichier."
  type        = string
  sensitive   = true

  validation {
    condition     = length(var.state_passphrase) >= 32
    error_message = "La phrase de passe de l'état doit compter au moins 32 caractères."
  }
}

variable "project_id" {
  description = "Projet Scaleway RÉSERVÉ à la bêta : les droits de l'instance portent sur tout le projet."
  type        = string

  validation {
    condition     = can(regex("^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$", var.project_id))
    error_message = "L'identifiant de projet doit être un UUID."
  }
}

variable "storage_project_id" {
  description = "Projet Scaleway des sauvegardes et du journal d'audit, DISTINCT : l'instance y écrit, sans atteindre l'état d'OpenTofu (ADR 0055, D4)."
  type        = string

  validation {
    condition     = can(regex("^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$", var.storage_project_id))
    error_message = "L'identifiant de projet doit être un UUID."
  }
  validation {
    condition     = var.storage_project_id != var.project_id
    error_message = "Le projet de stockage doit être distinct de celui de l'instance."
  }
}

variable "region" {
  description = "Région Scaleway (Union européenne, specs § 3)."
  type        = string
  default     = "fr-par"

  validation {
    condition     = contains(["fr-par", "nl-ams", "pl-waw", "it-mil"], var.region)
    error_message = "La région doit être dans l'Union européenne."
  }
}

variable "zone" {
  description = "Zone de l'instance, dans la région."
  type        = string
  default     = "fr-par-1"

  validation {
    condition     = startswith(var.zone, "${var.region}-")
    error_message = "La zone doit appartenir à la région."
  }
}

variable "instance_type" {
  description = "Gabarit : DEV1-S (2 Go) par défaut, DEV1-M (4 Go) si la mémoire manque."
  type        = string
  default     = "DEV1-S"

  validation {
    condition     = contains(["DEV1-S", "DEV1-M"], var.instance_type)
    error_message = "Gabarit prévu : DEV1-S ou DEV1-M (budget de l'ADR 0054)."
  }
}

variable "admin_ssh_public_key" {
  description = "Clé publique SSH d'administration (la clé privée ne quitte pas le poste de Thibaut)."
  type        = string

  validation {
    condition     = can(regex("^ssh-ed25519 ", var.admin_ssh_public_key))
    error_message = "Une clé publique ed25519 est attendue."
  }
}

variable "admin_ip_ranges" {
  description = "Seules adresses IPv4 autorisées à joindre SSH, en notation CIDR (/24 ou plus précis)."
  type        = list(string)

  validation {
    condition = length(var.admin_ip_ranges) > 0 && alltrue([
      for range in var.admin_ip_ranges :
      can(cidrnetmask(range)) && try(tonumber(split("/", range)[1]) >= 24, false)
    ])
    error_message = "Donner au moins une plage IPv4 précise (/24 à /32) : SSH ne s'ouvre jamais à tout Internet."
  }
}

variable "dns_zone" {
  description = "Zone DNS du domaine."
  type        = string
  default     = "lueur.photo"
}

variable "dns_record_name" {
  description = "Nom de la bêta dans la zone. Le nom principal reste à l'alpha jusqu'à la bascule (ADR 0054, D7)."
  type        = string
  default     = "beta"

  validation {
    condition     = length(var.dns_record_name) > 0
    error_message = "Le nom principal du domaine sert l'alpha : la bascule se fera par une modification relue."
  }
}

variable "audit_lock_mode" {
  description = "Verrou du journal d'audit : GOVERNANCE pour les essais, COMPLIANCE (irréversible) à l'ouverture."
  type        = string
  default     = "GOVERNANCE"

  validation {
    condition     = contains(["GOVERNANCE", "COMPLIANCE"], var.audit_lock_mode)
    error_message = "Mode attendu : GOVERNANCE ou COMPLIANCE."
  }
}

variable "alert_email" {
  description = "Adresse d'exploitation qui reçoit les alertes de Cockpit (ADR 0057)."
  type        = string

  validation {
    condition     = can(regex("^[^@\\s]+@[^@\\s]+$", var.alert_email))
    error_message = "Une adresse email est attendue."
  }
}
