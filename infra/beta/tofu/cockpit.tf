# Journaux et alertes de la bêta (ADR 0057). Les règles d'alerte, que le
# fournisseur ne sait pas créer, sont posées par ../cockpit/apply.sh.

resource "scaleway_cockpit_source" "logs" {
  project_id = var.project_id
  name       = "lueur-beta-logs"
  type       = "logs"
  # Assez pour enquêter ; 7 jours sont inclus, le reste est payé au volume.
  retention_days = 30
}

resource "scaleway_cockpit_alert_manager" "main" {
  project_id = var.project_id

  contact_points {
    email = var.alert_email
  }
}
