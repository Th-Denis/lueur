# Étiquettes communes : retrouver d'un coup d'œil ce que coûte la bêta.

locals {
  tags        = ["lueur", "beta", "opentofu"]
  bucket_tags = { app = "lueur", env = "beta", managed_by = "opentofu" }
}
