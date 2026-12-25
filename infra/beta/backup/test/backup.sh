#!/usr/bin/env bash
# Essai complet : sauvegarder une base et ses fichiers, restaurer dans une base
# vide, comparer (ADR 0055). Docker et la pile Supabase locale requis :
#   pnpm exec supabase start && bash infra/beta/backup/test/backup.sh
#
# La base locale est seulement LUE, pour en copier le schéma. Tout le reste vit
# dans des conteneurs jetables : ni Scaleway, ni projet Supabase réel.
set -euo pipefail
cd "$(dirname "$0")/.."
# Git Bash réécrirait les chemins des conteneurs.
export MSYS_NO_PATHCONV=1

DEV_DB="${LUEUR_DEV_DB:-supabase_db_lueur}"
P=lueur-backup-test
IMAGE=$P:latest
DB_IMAGE="$(docker inspect -f '{{.Config.Image}}' "$DEV_DB")"
TEST_DIR="$(cygpath -w "$PWD/test" 2>/dev/null || echo "$PWD/test")"
TMP="$(mktemp -d)"
cleanup() {
  docker rm -f -v $P-db $P-s3 $P-site $P-new >/dev/null 2>&1 || true
  docker volume rm $P-files $P-work >/dev/null 2>&1 || true
  docker network rm $P >/dev/null 2>&1 || true
}
# KEEP=1 garde les conteneurs, pour chercher la cause d'un échec.
trap 'rm -rf "$TMP"; [[ -n "${KEEP:-}" ]] || cleanup' EXIT
cleanup

failures=0
check() { # check <description> <attendu> <obtenu>
  if [[ "$2" == "$3" ]]; then echo "OK    $1"; else
    echo "ÉCHEC $1 : attendu « $2 », obtenu « $3 »"
    failures=$((failures + 1))
  fi
}
random() { openssl rand -hex 24; }
sql() { # sql <base> : requêtes lues sur l'entrée standard, en administrateur
  docker exec -i $P-db psql -XAtq -v ON_ERROR_STOP=1 -U supabase_admin -d "$1"
}
# Commande shell dans l'image de sauvegarde, avec les fichiers du test.
tool() { docker run --rm -i --network $P -v $P-files:/files --entrypoint sh $IMAGE -c "$1"; }

S3_USER=essai
S3_SECRET="$(random)"
DB_PASSWORD="$(random)"
ADMIN_PASSWORD="$(random)"
SITE_TOKEN="$(random)"
NEW_TOKEN="$(random)"

docker build -q -t $IMAGE . >/dev/null
docker network create $P >/dev/null
docker volume create $P-files >/dev/null
docker volume create $P-work >/dev/null
docker run --rm --user root -v $P-work:/work -v $P-files:/files --entrypoint chown $IMAGE 70:70 /work /files
docker run -d --name $P-db --network $P --network-alias db -e POSTGRES_PASSWORD="$(random)" "$DB_IMAGE" >/dev/null

# Certificats jetables : une autorité, le serveur, et une autorité étrangère
# (cas d'une interception).
docker run --rm -i --user root -v $P-files:/files --entrypoint sh $IMAGE -s >/dev/null 2>&1 <<'SH'
apk add -q openssl
cd /files
for name in ca other; do
  openssl req -x509 -newkey rsa:2048 -nodes -keyout "$name-private" -out "$name.crt" -subj "/CN=$name" -days 2
done
openssl req -newkey rsa:2048 -nodes -keyout db-private -out db.csr -subj /CN=db
echo subjectAltName=DNS:db > ext
openssl x509 -req -in db.csr -CA ca.crt -CAkey ca-private -CAcreateserial -extfile ext -out db.crt -days 2
cp ca.crt supabase-ca.crt
mkdir -p site new s3/lueur-beta-backups s3/lueur-beta-audit
age-keygen -o identity
age-keygen -o wrong
chown -R 70:70 /files
SH
identity_of() { tool "grep -o 'AGE-SECRET-KEY-.*' /files/$1"; }
RECIPIENT="$(tool 'age-keygen -y /files/identity')"

# rclone s'adresse à Scaleway par sous-domaine : <bucket>.<hôte>. Sans cache : le
# test modifie aussi le bucket directement.
docker run -d --name $P-s3 --network $P --network-alias s3 --network-alias lueur-beta-backups.s3 --network-alias lueur-beta-audit.s3 \
  -v $P-files:/files --entrypoint rclone $IMAGE \
  serve s3 --force-path-style=false --dir-cache-time 1ms --addr :9000 --auth-key "$S3_USER,$S3_SECRET" /files/s3 >/dev/null 2>&1
printf %s "$SITE_TOKEN" | tool 'cat > /files/site/token'
printf %s "$NEW_TOKEN" | tool 'cat > /files/new/token'
for site in site new; do
  docker run -d --name $P-$site --network $P --network-alias $site --user root -e SITE=$site \
    -v $P-files:/files -v "$TEST_DIR:/test:ro" $IMAGE /test/fake-storage.py >/dev/null
done

# Deux bases au schéma de Lueur : `site` remplie, `new` vide.
for _ in $(seq 1 60); do
  docker exec $P-db pg_isready -h 127.0.0.1 -q 2>/dev/null && break
  sleep 1
done
for file in db.crt db-private; do
  tool "cat /files/$file" | docker exec -i -u postgres $P-db sh -c "umask 077; cat > /var/lib/postgresql/$file"
done
sql postgres >/dev/null <<SQL
alter system set ssl_cert_file = '/var/lib/postgresql/db.crt';
alter system set ssl_key_file = '/var/lib/postgresql/db-private';
alter system set ssl = on;
select pg_reload_conf();
alter role postgres password '$ADMIN_PASSWORD';
create database site template template0;
create database new template template0;
SQL
docker exec "$DEV_DB" pg_dump -U supabase_admin --schema-only -d postgres |
  docker exec -i $P-db sh -c 'cat > /tmp/schema.sql'
for base in site new; do
  # Quelques objets propres à la base « postgres » n'y entrent pas : c'est la
  # comparaison du nombre de tables, juste après, qui tranche.
  docker exec $P-db psql -Xq -U supabase_admin -d $base -f /tmp/schema.sql >/dev/null 2>&1 || true
  sql $base <<'SQL'
insert into supabase_migrations.schema_migrations (version) values ('20261221203045');
insert into storage.buckets (id, name) values ('item-media', 'item-media');
SQL
done
TABLES="select count(*) from pg_tables where schemaname in ('public', 'private', 'audit', 'auth', 'storage')"
check 'schéma copié' "$(docker exec "$DEV_DB" psql -XAtq -U supabase_admin -d postgres -c "$TABLES")" "$(sql new <<<"$TABLES")"
docker exec -i $P-db psql -Xq -v ON_ERROR_STOP=1 -U supabase_admin -d postgres <backup-role.sql
sql postgres <<<"alter role lueur_backup password '$DB_PASSWORD'"

# Données : celles d'un test pgTAP existant, gardées au lieu d'être annulées.
sed 's/^rollback;$/commit;/' ../../../supabase/tests/046_item_reactions.test.sql | sql site >/dev/null
sql site <<'SQL'
insert into storage.objects (bucket_id, name, metadata)
select 'item-media', calendar_id || '/' || id || '/' || revision || '/' || part, jsonb_build_object('size', size)
from public.items
cross join lateral (values ('photo', photo_size), ('thumbnail', thumbnail_size)) as f (part, size)
where status = 'ready';
insert into auth.refresh_tokens (token) values ('jeton-a-ne-pas-sauvegarder');
SQL
sql site <<<"select name || ' ' || (metadata->>'size') from storage.objects" |
  tool 'cd /files/site; while read -r n s; do mkdir -p "${n%/*}"; head -c "$s" /dev/urandom > "$n"; done'
# Les vraies empreintes de ces fichiers, que la restauration vérifie.
tool 'cd /files/site; python3 -' <<'PY' | sql site
import hashlib, pathlib
print("set session_replication_role = replica;")
for path in pathlib.Path(".").glob("*/*/*/*"):
    calendar, item, revision, part = path.parts
    digest = hashlib.blake2b(path.read_bytes(), digest_size=32).hexdigest()
    print(f"update public.items set {part}_hash = '\\x{digest}' where id = '{item}' and revision = {revision};")
PY
FILES="$(sql site <<<'select count(*) from storage.objects')"
echo "      données de départ : $FILES fichiers, $(sql site <<<'select count(*) from auth.users') comptes"
check 'données de départ présentes' oui "$([[ $FILES -gt 3 ]] && echo oui || echo non)"

configure() { # configure <autorité> : la configuration écrite par fetch-secrets.py
  tool 'cat > /files/backup.json' <<JSON
{"recipient": "$RECIPIENT", "supabase_url": "http://site", "storage_key": "$SITE_TOKEN",
 "database": {"host": "db", "port": "5432", "dbname": "site", "user": "lueur_backup",
  "password": "$DB_PASSWORD", "sslmode": "verify-full", "sslrootcert": "/files/$1.crt"},
 "s3": {"region": "fr-par", "access_key": "$S3_USER", "secret_key": "$S3_SECRET"}}
JSON
}
all_output=''
backup() { # backup [script] : code de sortie dans $code, sortie dans $output
  code=0
  output="$(docker run --rm --network $P --read-only --tmpfs /tmp:uid=70,mode=700 --cap-drop ALL \
    -v $P-work:/work -v $P-files:/run/lueur:ro -v $P-files:/files:ro \
    -v "$TEST_DIR:/test:ro" $IMAGE /test/run.py "${1:-backup.py}" 2>&1)" || code=$?
  all_output+="$output"
}
restore() { # restore <confirmation> <clé age> [arguments]
  local confirmation="$1" identity="$2"
  shift 2
  run_restore "$(printf '%s\n' "$S3_SECRET" "$ADMIN_PASSWORD" "$confirmation" "$NEW_TOKEN" "$identity")" "$@"
}
run_restore() { # run_restore <réponses au clavier> [arguments]
  local answers="$1"
  shift
  code=0
  output="$(docker run --rm -i --network $P --read-only --tmpfs /tmp:uid=70,mode=700 -v "${RESTORE_WORK:-/work}" \
    -v "$TEST_DIR:/test:ro" -v $P-files:/restore:ro \
    -e LUEUR_RESTORE_DB_HOST=db -e LUEUR_RESTORE_PROJECT=new -e LUEUR_RESTORE_S3_ACCESS_KEY=$S3_USER \
    $IMAGE /test/run.py restore.py "$@" 2>&1 <<<"$answers")" || code=$?
  all_output+="$output"
}
said() { grep -qF -- "$1" <<<"$output" && echo oui || echo non; }
in_s3() { tool "cd /files/s3/lueur-beta-backups; $1"; }
counts() { grep -oE "$1" <<<"$output" || true; }

echo '--- Sauvegarde'
configure other
backup
check 'serveur de base non authentifié : refus' 1 "$code"
configure ca
backup
check 'sauvegarde' 0 "$code"
[[ $code == 0 ]] || echo "$output"
check 'tous les fichiers envoyés' "$FILES sur le site, $FILES envoyés" "$(counts '[0-9]+ sur le site, [0-9]+ envoyés')"
email="$(sql site <<<'select email from auth.users where email is not null order by email limit 1')"
check 'aucun email lisible dans le bucket' 0 "$(in_s3 "grep -rlF '$email' . | wc -l")"
check 'rien ne reste sur le disque' last-success \
  "$(docker run --rm -v $P-work:/work --entrypoint ls $IMAGE /work)"
tool 'age -d -i /files/identity /files/s3/lueur-beta-backups/db/* | gzip -dc' >"$TMP/clear"
check 'emails dans la sauvegarde ouverte' oui "$(grep -qF "$email" "$TMP/clear" && echo oui || echo non)"
check 'jetons de session exclus' non "$(grep -q 'jeton-a-ne-pas' "$TMP/clear" && echo oui || echo non)"
backup
check 'deuxième passage : aucun fichier renvoyé' "$FILES sur le site, 0 envoyés" "$(counts '[0-9]+ sur le site, [0-9]+ envoyés')"
# Une copie de 16 jours est renouvelée.
in_s3 'f=$(find media -name photo | head -1); touch -d "@$(($(date +%s) - 16 * 86400))" "$f"'
# Un fichier que le site décrit mais ne rend plus : le reste part, mais échec.
gone="$(tool 'cd /files/site; f=$(find . -name thumbnail | head -1); mv "$f" /files/kept; echo "${f#./}"')"
in_s3 "rm 'media/$gone'"
backup
check 'copie ancienne renouvelée' '1 envoyés' "$(counts '[0-9]+ envoyés')"
check 'fichier illisible : échec signalé' '1 1 fichier(s) illisible(s)' "$code $(counts '[0-9]+ fichier\(s\) illisible\(s\)')"
# Le même, supprimé du site pendant la sauvegarde : normal.
tool 'touch /files/race'
(
  tool 'until [ -e /files/requested ]; do sleep 0.1; done'
  sql site <<<"create table kept_object as select * from storage.objects where name = '$gone';
    set session_replication_role = replica; delete from storage.objects where name = '$gone'"
  tool 'touch /files/deleted'
) &
backup
wait $!
check 'fichier supprimé pendant la sauvegarde : toléré' '0 1 disparus' "$code $(counts '[0-9]+ disparus')"
tool "rm /files/race /files/requested /files/deleted; mv /files/kept '/files/site/$gone'"
sql site <<<"select format('insert into storage.objects (%s) select %s from kept_object', c, c) from (
  select string_agg(quote_ident(attname), ', ') as c from pg_attribute
  where attrelid = 'storage.objects'::regclass and attnum > 0 and not attisdropped and attgenerated = '') as x \\gexec
  drop table kept_object"
backup
check 'fichier revenu : envoyé' '0 1 envoyés' "$code $(counts '[0-9]+ envoyés')"
sql site <<<'create schema oubli; create table oubli.t ()'
backup
check 'schéma inconnu : échec signalé' '1 1 schéma(s) inconnu(s)' "$code $(counts '[0-9]+ schéma\(s\) inconnu\(s\)')"
sql site <<<'drop schema oubli cascade' 2>/dev/null
write="$(docker run --rm --network $P -e PGPASSWORD="$DB_PASSWORD" --entrypoint psql $IMAGE -XAtq -h db -U lueur_backup \
  -d site -c 'set default_transaction_read_only = off' -c 'delete from public.item_reactions' 2>&1 || true)"
check 'ni déchiffrer le coffre' f "$(docker exec "$DEV_DB" psql -XAtq -U supabase_admin -d postgres \
  -c "select has_function_privilege('pg_read_all_data', 'vault._crypto_aead_det_decrypt(bytea,bytea,bigint,bytea,bytea)', 'execute')")"
check 'le compte de sauvegarde ne peut rien modifier' oui "$(grep -q 'permission denied' <<<"$write" && echo oui || echo non)"

echo '--- Restauration'
accounts() { sql new <<<'select count(*) from auth.users'; }
good="$(identity_of identity)"
restore new "$(identity_of wrong)"
check 'mauvaise clé : refus, base intacte' '1 0' "$code $(accounts)"
restore autre "$good"
check 'projet mal confirmé : refus, base intacte' '1 0' "$code $(accounts)"

latest="$(in_s3 'ls db | tail -1')"
migration="${latest#*_}"
now="$(date -u +%Y%m%dT%H%M%SZ)"
in_s3 "head -c -100 'db/$latest' > 'db/$now'_$migration"
restore new "$good" "${now}_$migration"
check 'sauvegarde coupée : refus, base intacte' '1 0' "$code $(accounts)"
in_s3 "cp 'db/$latest' 'db/20990101T000000Z_$migration'"
restore new "$good"
check 'nom daté du futur : refus' '1 oui' "$code $(said discordants)"
in_s3 'rm db/2099*'
# Une ancienne remplacée discrètement : la vérification la voit, même si la
# dernière est intacte.
oldest="$(in_s3 'ls db | head -1')"
in_s3 "touch -d '@$(($(date +%s) + 86400))' 'db/$oldest'"
run_restore "$(printf '%s\n' "$S3_SECRET" "$good")" --check
check 'ancienne sauvegarde remplacée : signalée' '1 1 sauvegarde(s)' "$code $(counts '^ERREUR.*' | grep -oE '[0-9]+ sauvegarde\(s\)')"
in_s3 "touch 'db/$oldest'"

# Fichiers fabriqués avec la clé publique, comme le pourrait une instance piratée.
forged() { # forged <description> <programme awk qui altère l'export>
  tool "awk '$2' | gzip | age -r $RECIPIENT > '/files/s3/lueur-beta-backups/db/${now}_$migration'" <"$TMP/clear"
  run_restore "$(printf '%s\n' "$S3_SECRET" "$good")" --check "${now}_$migration"
  check "sauvegarde fabriquée, $1 : refus" '1 oui' "$code $(said 'NE PAS')"
}
forged 'commande shell' '{ print } /^SET row_security/ { print "\\! touch /tmp/pwned" }'
forged 'commande après un réglage' '{ sub(/^SET row_security = off;/, "SET row_security = off; \\! id") } 1'
forged 'commande cachée dans un commentaire' '{ print } /^SET row_security/ { printf "-- a\r\\! id\n" }'
forged 'commande après une fausse fin de données' '{ print } /^COPY/ && !n++ { printf "\\.\r\n\\! id\n" }'
forged 'SQL ajouté' '{ print } /^SET row_security/ { print "DROP TABLE x;" }'
forged 'table interdite' '{ print } /^SET row_security/ { print "COPY \"auth\".\"sessions\" (\"id\") FROM stdin;"; print "\\." }'
# Celui-ci passe le filtre (colonne inconnue du serveur seul) : psql doit s'arrêter
# à l'erreur, au lieu de lire la suite comme des commandes.
{
  sed -n '1,/^SET row_security/p' "$TMP/clear"
  printf '%s\n' 'COPY "public"."devices" ("inconnue") FROM stdin;' '\! touch /work/pwned' '\.' \
    '-- PostgreSQL database dump complete'
} | tool "gzip | age -r $RECIPIENT > '/files/s3/lueur-beta-backups/db/${now}_$migration'"
RESTORE_WORK="$P-work:/work" restore new "$good" "${now}_$migration"
check 'commande cachée derrière une colonne inconnue : psql échoue' '1 oui 0' "$code $(said 'psql a échoué') $(accounts)"
check 'et rien ne s’exécute' 0 "$(docker run --rm -v $P-work:/work --entrypoint sh $IMAGE -c 'ls /work | grep -c pwned')"
in_s3 "rm 'db/${now}_$migration'"

run_restore "$(printf '%s\n' "$S3_SECRET" "$good")" --check
check 'vérification sans restaurer' '0 oui 0' "$code $(said 'lisible et complète') $(accounts)"
in_s3 'touch db/ancienne-version'
run_restore "$(printf '%s\n' "$S3_SECRET" "$good")" --check
check 'fichier étranger parmi les sauvegardes : signalé, la dernière vérifiée quand même' '1 oui oui' "$code $(said '1 fichier(s) remplacé(s)') $(said 'lisible et complète')"
in_s3 'rm db/ancienne-version'
# Ancienne version, telle que rclone la nomme : normale après l'expiration seulement.
old_version() { echo "db/$(date -u -d "-$1" +%Y%m%dT%H%M%SZ)_$migration" | sed 's/\.age$/-v2026-01-01-000000-000.age/'; }
in_s3 "touch '$(old_version '31 days')'"
run_restore "$(printf '%s\n' "$S3_SECRET" "$good")" --check
check 'ancienne version expirée : normale' '0 oui' "$code $(said 'lisible et complète')"
in_s3 "touch '$(old_version '5 days')'"
run_restore "$(printf '%s\n' "$S3_SECRET" "$good")" --check
check 'ancienne version récente : signalée' '1 oui' "$code $(said '1 fichier(s) remplacé(s)')"
in_s3 'rm db/*-v2026*'
altered="$(in_s3 'f=$(find media -name photo | head -1); cp "$f" /files/intact; head -c "$(stat -c %s "$f")" /dev/zero > "$f"; echo "$f"')"
# Remise en place à la main : son dépôt n'a plus la date de son nom.
in_s3 "touch -d '@$(($(date +%s) + 86400))' 'db/$latest'"
restore new "$good" "$latest"
check 'sauvegarde remise en place : refus sans option' '1 0' "$code $(accounts)"
restore new "$good" --ignore-date "$latest"
check 'base restaurée, fichier altéré signalé' '1 1 altéré(s)' "$code $(counts '[0-9]+ altéré\(s\)')"
in_s3 "touch 'db/$latest'"
in_s3 "cp /files/intact '$altered'"
run_restore "$(printf '%s\n' "$S3_SECRET" "$ADMIN_PASSWORD" new "$NEW_TOKEN")" --media-only
check 'reprise des fichiers seuls' 0 "$code"
[[ $code == 0 ]] || echo "$output"

# Empreinte de chaque table, sauf le lien d'un appareil vers sa session : les
# sessions ne sont pas sauvegardées.
fingerprint() {
  sql "$1" <<'SQL'
select format(
  'select %L, count(*), md5(coalesce(string_agg(j::text, chr(10) order by j::text), '''')) from %I.%I as t, lateral (select to_jsonb(t) - %L::text[]) as s (j);',
  schemaname || '.' || tablename, schemaname, tablename,
  case tablename when 'devices' then '{session_id}' else '{}' end)
from pg_tables
where schemaname in ('public', 'private', 'audit')
  or (schemaname, tablename) in (('auth', 'users'), ('auth', 'identities'), ('auth', 'mfa_factors'), ('storage', 'objects'))
order by 1 \gexec
SQL
}
fingerprint site >"$TMP/site"
fingerprint new >"$TMP/new"
echo "      $(wc -l <"$TMP/site") tables comparées, $(grep -vc '|0|' "$TMP/site") non vides"
check 'toutes les tables identiques' '' "$(diff "$TMP/site" "$TMP/new" | sed -nE 's/^[<>] ([a-z_.]+)\|.*/\1/p' | sort -u | xargs || true)"
check 'fichiers identiques octet pour octet' identiques \
  "$(tool 'cd /files; diff -rq site new | grep -v token | grep -q . && echo différents || echo identiques')"
restore new "$good"
check 'base déjà remplie : refus' '1 oui' "$code $(said 'contient déjà des comptes')"
check 'aucune session restaurée' '0 0' "$(sql new <<<"select (select count(*) from auth.sessions) || ' ' || (select count(*) from public.devices where session_id is not null)")"

echo '--- Journal de sécurité'
in_log() { tool "cd /files/s3/lueur-beta-audit/log; $1"; }
event() { # event <base> <ancienneté> : ajoute un événement antidaté, renvoie son id
  sql site <<<"set session_replication_role = replica; insert into audit.audit_log (action, created_at)
    values ('sign_in_failed', now() - interval '$1') returning id"
}
audit() { # audit [clé age] [arguments]
  local identity="${1:-$good}"
  shift || true
  code=0
  output="$(docker run --rm -i --network $P --read-only --tmpfs /tmp:uid=70,mode=700 -v /work \
    -v "$TEST_DIR:/test:ro" -v $P-files:/restore:ro \
    -e LUEUR_AUDIT_DB_HOST=db -e LUEUR_AUDIT_DB_USER=lueur_backup -e LUEUR_RESTORE_S3_ACCESS_KEY=$S3_USER \
    $IMAGE /test/run.py audit_check.py "$@" 2>&1 <<<"$(printf '%s\n' "$S3_SECRET" "$DB_PASSWORD" "$identity")")" || code=$?
  all_output+="$output"
}
# Nombre d'événements dans la dernière copie.
copied() { in_log 'age -d -i /files/identity "$(ls -t | head -1)" | gzip -dc | wc -l'; }
# Décale une copie dans le passé, nom et date : age_copy <fichier> <ancienneté>
age_copy() { in_log "mv '$1' '$(date -u -d "-$2" +%Y%m%dT%H%M%SZ).jsonl.gz.age'; touch -d '@$(date -d "-$2" +%s)' '$(date -u -d "-$2" +%Y%m%dT%H%M%SZ).jsonl.gz.age'"; }
old="$(event '100 days')"
expired="$(event '300 days')"
total="$(sql site <<<"select count(*) from audit.audit_log where id <> '$expired'")"
backup audit_export.py
check 'première copie : complète, sans les derniers mois' "0 oui $total" "$code $(said 'copie complète') $(copied)"
[[ $code == 0 ]] || echo "$output"
check 'copie chiffrée' 0 "$(in_log "cat * | grep -c 'sign_in' || true")"
recent="$(event '5 minutes')"
sleep 1
backup audit_export.py
check 'copie suivante : seulement le récent' "0 non $total" "$code $(said 'copie complète') $(copied)"
audit
check 'journal intact' '0 oui' "$code $(said 'Journal intact')"
[[ $code == 0 ]] || echo "$output"
audit "$(identity_of wrong)"
check 'mauvaise clé : dit comme telle' '1 oui' "$code $(said 'mauvaise clé')"

# Le lendemain, premières copies expirées : l'événement ancien reste couvert.
in_log 'rm "$(ls | tail -1)"'
age_copy "$(in_log ls)" '26 hours'
backup audit_export.py
check 'le lendemain : nouvelle copie complète' "0 oui $((total + 1))" "$code $(said 'copie complète') $(copied)"
in_log 'rm "$(ls | head -1)"'
sql site <<<"set session_replication_role = replica; delete from audit.audit_log where id = '$old';
  update audit.audit_log set action = 'sign_out' where id = '$recent'"
audit
check 'événement ancien effacé : retrouvé' '1 1' "$code $(grep -c "EFFACÉ DE LA BASE : .*$old" <<<"$output")"
check 'événement modifié : original retrouvé' 1 "$(grep "MODIFIÉ EN BASE : .*$recent" <<<"$output" | grep -c sign_in_failed)"

# Copies fabriquées par une instance piratée : signalées, sans rien masquer.
# Deux minutes d'avance : jamais le nom d'une vraie copie, qu'elles écraseraient.
in_log "
  forge() { gzip | age -r $RECIPIENT > \"\$1\"; }
  n=$(date -u -d '+2 minutes' +%Y%m%dT%H%M)
  echo rebut > \${n}01Z.jsonl.gz.age
  echo pas-du-gzip | age -r $RECIPIENT > \${n}02Z.jsonl.gz.age
  printf '{\"a\":1}\n[]\n{\"id\":[1]}\n' | forge \${n}03Z.jsonl.gz.age
  yes | head -c 300000000 | forge \${n}04Z.jsonl.gz.age
  head -c 300000000 /dev/zero | forge \${n}05Z.jsonl.gz.age
  yes '[' | tr -d '\n' | head -c 9000 | { cat; echo; } | forge \${n}06Z.jsonl.gz.age
  : | forge 20261399T000000Z.jsonl.gz.age
  : | forge 20990101T000000Z.jsonl.gz.age
  : | forge \${n}07Z.jsonl.gz-v$(date -u +%Y-%m-%d-%H%M%S)-000.age
  printf '{\"id\":\"%s\",\"created_at\":\"%s\",\"action\":\"faux\",\"actor_id\":null,\"target_id\":null,\"ip_hash\":null}\n' $old $(date -u -d '-100 days' +%Y-%m-%dT%H:%M:%S+00:00) | forge \${n}08Z.jsonl.gz.age
  printf '{\"id\":\"%s\",\"created_at\":\"2026-12-01T00:00:00+00:00\"}\n' $old | forge \${n}09Z.jsonl.gz.age
  : | forge \${n}10Z.jsonl.gz.age; chmod 000 \${n}10Z.jsonl.gz.age
  mkdir dossier; echo x > dossier/x; echo x > $(printf 'x%.0s' $(seq 200))"
audit
check 'copies fabriquées : effacement toujours affiché, tel que copié d’abord' 1 \
  "$(grep "EFFACÉ DE LA BASE : .*$old" <<<"$output" | grep -c sign_in_failed)"
for name in '01Z' '02Z' '03Z' '04Z' '05Z' '06Z' '20261399' '20990101' '07Z.jsonl.gz-v' \
  '09Z' '10Z' 'dossier/x' 'xxxxxxxx'; do
  check "copie suspecte nommée : $name" oui "$(grep -q "COPIE SUSPECTE : .*$name" <<<"$output" && echo oui || echo non)"
done
check 'copies contradictoires signalées' 1 "$(grep -c "COPIES CONTRADICTOIRES : $old" <<<"$output")"

fake="$(in_log 'ls | grep 08Z.jsonl.gz.age')"
audit "$good" --ignore "$fake" --ignore dossier/x
check 'copies écartées : dites, et sans contradiction' 'oui oui 0' "$(said "Ignorée à la demande : $fake") $(said 'Ignorée à la demande : dossier/x') $(grep -c 'COPIES CONTRADICTOIRES : ' <<<"$output" || true)"
sql site <<<'alter table audit.audit_log rename to renamed'
audit
sql site <<<'alter table audit.renamed rename to audit_log'
check 'journal retiré de la base : contenu des copies affiché' 'oui 1' \
  "$(said 'BASE ILLISIBLE') $(grep "EFFACÉ DE LA BASE : .*$old" <<<"$output" | grep -c sign_in_failed)"

# Copie empêchée pendant cinq heures, et événement jamais copié.
in_log 'rm -r *'
ancient="$(event '10 days')"
backup audit_export.py
age_copy "$(in_log ls)" '5 hours'
missed="$(event '3 hours')"
sleep 1
backup audit_export.py
# L'événement ancien est retiré aussi : entre 0 h et 5 h UTC, la copie d'il y a cinq
# heures date de la veille, donc celle-ci est complète et le protégerait encore.
in_log "f=\$(ls | tail -1); age -d -i /files/identity \$f | gzip -dc | grep -v -e $missed -e $ancient | gzip | age -r $RECIPIENT > /files/filtered; cat /files/filtered > \$f"
audit
check 'période sans copie : signalée' 1 "$(grep -c 'AUCUNE COPIE : du ' <<<"$output")"
check 'événement jamais copié : signalé' 1 "$(grep -c "ABSENT DES COPIES : .*$missed" <<<"$output")"
# Plus de copie complète depuis trois jours.
in_log "f=\$(ls | head -1); mv \$f '$(date -u -d '-3 days' +%Y%m%dT%H%M%SZ).jsonl.gz.age'; touch -d '@$(date -d '-3 days' +%s)' '$(date -u -d '-3 days' +%Y%m%dT%H%M%SZ).jsonl.gz.age'"
audit
check 'copies complètes arrêtées : signalé' 1 "$(grep -c 'AUCUNE COPIE : complète récente' <<<"$output")"

leaked=0
for value in "$S3_SECRET" "$DB_PASSWORD" "$ADMIN_PASSWORD" "$SITE_TOKEN" "$NEW_TOKEN" "$good" "$email"; do
  if grep -qF -- "$value" <<<"$all_output"; then leaked=$((leaked + 1)); fi
done
check 'aucun secret ni email dans les sorties' 0 "$leaked"
[[ $failures == 0 ]] || exit 1
echo 'Tous les contrôles passent.'
