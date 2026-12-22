# Instance dédiée, adresse, pare-feu et nom DNS (ADR 0054, D1).

resource "scaleway_instance_ip" "site" {
  # IPv4 seulement (ADR 0054, D1) : la limite de débit compte des adresses.
  type = "routed_ipv4"
  tags = local.tags
}

resource "scaleway_instance_security_group" "site" {
  name        = "lueur-beta-site"
  description = "Bêta de Lueur : HTTP(S) public, SSH restreint"
  tags        = local.tags

  # Tout ce qui n'est pas listé est refusé. `stateful` laisse revenir les
  # réponses aux connexions que l'instance ouvre elle-même.
  stateful                = true
  inbound_default_policy  = "drop"
  outbound_default_policy = "accept"
  # Garde le blocage par défaut des ports SMTP sortants (25, 465, 587) : les
  # emails passent par TEM sur 2465.
  enable_default_security = true

  # Port 80 : redirection vers HTTPS et validation des certificats.
  dynamic "inbound_rule" {
    for_each = [80, 443]
    content {
      action   = "accept"
      protocol = "TCP"
      port     = inbound_rule.value
      ip_range = "0.0.0.0/0"
    }
  }

  dynamic "inbound_rule" {
    for_each = var.admin_ip_ranges
    content {
      action   = "accept"
      protocol = "TCP"
      port     = 22
      ip_range = inbound_rule.value
    }
  }
}

# Scaleway installe sur l'instance les clés SSH du projet.
resource "scaleway_iam_ssh_key" "admin" {
  name       = "lueur-beta-admin"
  public_key = var.admin_ssh_public_key
}

resource "scaleway_instance_server" "site" {
  name  = "lueur-beta-site"
  type  = var.instance_type
  image = "ubuntu_noble"
  tags  = local.tags

  ip_ids            = [scaleway_instance_ip.site.id]
  security_group_id = scaleway_instance_security_group.site.id

  root_volume {
    volume_type = "sbs_volume"
    size_in_gb  = 20
    # Le disque ne contient aucune donnée unique : base et fichiers sont chez
    # Supabase, les secrets dans Secret Manager.
    delete_on_termination = true
  }

  # Aucun secret ici : ces données restent lisibles depuis l'instance.
  cloud_init = file("${path.module}/cloud-init.yaml")

  # La clé doit exister avant le premier démarrage, sinon personne n'entre.
  depends_on = [scaleway_iam_ssh_key.admin]
}

resource "scaleway_domain_record" "site" {
  dns_zone = var.dns_zone
  name     = var.dns_record_name
  type     = "A"
  data     = scaleway_instance_ip.site.address
  # Court pendant l'essai, pour corriger vite une erreur.
  ttl = 300
}
