# Valeurs utiles après création. Aucune n'est secrète.

output "site_ipv4" {
  description = "Adresse publique de l'instance."
  value       = scaleway_instance_ip.site.address
}

output "site_hostname" {
  description = "Nom du site de la bêta."
  value       = "${var.dns_record_name}.${var.dns_zone}"
}

output "instance_application_id" {
  description = "Application IAM pour laquelle créer, à la main, la clé de lecture des secrets."
  value       = scaleway_iam_application.instance.id
}

output "backup_application_id" {
  description = "Application IAM pour laquelle créer, à la main, la clé du bucket des sauvegardes."
  value       = scaleway_iam_application.backup.id
}

output "cockpit_logs_url" {
  description = "Adresse des journaux : réglage LUEUR_COCKPIT_LOGS_URL et cockpit/apply.sh."
  value       = scaleway_cockpit_source.logs.url
}
