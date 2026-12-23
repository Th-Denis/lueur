"""Lance un script de l'image contre le faux bucket du test."""

import runpy
import sys

sys.path.insert(0, "/opt/backup")
import common  # noqa: E402

common.S3_ENDPOINT = "http://s3:9000"
common.PROJECT = "new"
common.AUDITED_DATABASE = "site"
# Le faux bucket ne garde pas les versions : le test en fabrique le nom.
common.ALL_VERSIONS = []
common.SUPABASE_URL = "http://{project}"
common.RESTORE_USER = "postgres"
common.RESTORE_DATABASE = "new"
sys.argv = sys.argv[1:]
runpy.run_path(f"/opt/backup/{sys.argv[0]}", run_name="__main__")
