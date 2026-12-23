# Contrôles du plan SANS compte ni réseau : le fournisseur Scaleway est simulé,
# rien n'est créé. Lancer : tofu test (voir README).

mock_provider "scaleway" {
  # Le fournisseur exige un UUID ; la valeur simulée par défaut n'en est pas un.
  mock_resource "scaleway_iam_application" {
    defaults = {
      id = "22222222-2222-2222-2222-222222222222"
    }
  }
}

variables {
  state_passphrase     = "phrase-de-passe-de-test-sans-valeur-0000"
  project_id           = "11111111-1111-1111-1111-111111111111"
  storage_project_id   = "33333333-3333-3333-3333-333333333333"
  admin_ssh_public_key = "ssh-ed25519 AAAATEST test"
  admin_ip_ranges      = ["203.0.113.7/32"]
  alert_email          = "exploitation@example.org"
}

run "firewall_is_closed_by_default" {
  command = plan

  assert {
    condition     = scaleway_instance_security_group.site.inbound_default_policy == "drop"
    error_message = "Le pare-feu doit refuser ce qui n'est pas listé."
  }
  assert {
    condition = toset([
      for r in scaleway_instance_security_group.site.inbound_rule : r.port if r.ip_range == "0.0.0.0/0"
    ]) == toset([80, 443])
    error_message = "Seuls les ports 80 et 443 sont ouverts à tous."
  }
}

run "instance_only_reads_secrets" {
  command = plan

  assert {
    condition     = scaleway_iam_policy.instance_reads_secrets.rule[0].permission_set_names == toset(["SecretManagerSecretAccess"])
    error_message = "L'instance ne doit que lire les secrets."
  }
  assert {
    condition     = scaleway_iam_policy.instance_reads_secrets.rule[0].project_ids == tolist([var.project_id])
    error_message = "Les droits se limitent au projet de la bêta."
  }
}

run "backups_are_added_without_deleting" {
  command = plan

  assert {
    condition     = scaleway_iam_policy.backup_writes_objects.rule[0].permission_set_names == toset(["ObjectStorageObjectsRead", "ObjectStorageObjectsWrite"])
    error_message = "L'instance ne doit pas pouvoir effacer une sauvegarde."
  }
  assert {
    condition     = scaleway_iam_policy.backup_writes_objects.rule[0].project_ids == tolist([var.storage_project_id])
    error_message = "L'écriture se limite au projet de stockage."
  }
  assert {
    condition     = scaleway_object_bucket.backups.project_id == var.storage_project_id && scaleway_object_bucket.audit.project_id == var.storage_project_id
    error_message = "Les buckets vivent dans le projet de stockage."
  }
}

run "refuses_storage_in_the_instance_project" {
  command = plan
  variables {
    storage_project_id = "11111111-1111-1111-1111-111111111111"
  }
  expect_failures = [var.storage_project_id]
}

run "audit_copy_is_locked" {
  command = plan

  assert {
    condition     = scaleway_object_bucket.audit.object_lock_enabled && scaleway_object_bucket_lock_configuration.audit.rule[0].default_retention[0].days == 90
    error_message = "La copie du journal d'audit doit être verrouillée 90 jours."
  }
}

run "backups_resist_a_stolen_key" {
  command = plan

  assert {
    condition     = scaleway_object_bucket.backups.object_lock_enabled && scaleway_object_bucket_lock_configuration.backups.rule[0].default_retention[0].days == 7
    error_message = "Les sauvegardes doivent être verrouillées 7 jours."
  }
}

run "logs_are_kept_and_alerts_sent" {
  command = plan

  assert {
    condition     = scaleway_cockpit_source.logs.retention_days == 30
    error_message = "Les journaux doivent être gardés 30 jours."
  }
  assert {
    condition     = scaleway_cockpit_alert_manager.main.contact_points[0].email == var.alert_email
    error_message = "Les alertes doivent arriver à l'adresse d'exploitation."
  }
}

run "beta_leaves_the_main_name_alone" {
  command = plan

  assert {
    condition     = output.site_hostname == "beta.lueur.photo"
    error_message = "La bêta ne doit pas prendre le nom de l'alpha."
  }
}

run "refuses_ssh_open_to_the_internet" {
  command = plan
  variables {
    admin_ip_ranges = ["0.0.0.0/0"]
  }
  expect_failures = [var.admin_ip_ranges]
}

run "refuses_region_outside_eu" {
  command = plan
  variables {
    region = "us-east-1"
    zone   = "us-east-1-1"
  }
  expect_failures = [var.region]
}
