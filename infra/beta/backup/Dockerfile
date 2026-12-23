# Sauvegarde et restauration de la bêta (ADR 0055), copie du journal (ADR 0056). La même image sauvegarde
# depuis l'instance et restaure depuis un poste d'administration : ce qui sert le
# jour d'un sinistre est ce qui tourne chaque nuit.
#
# Outils figés par empreinte (CLAUDE.md, règle 9). Dependabot suit les images, mais
# PAS age, à surveiller à la main. Pour changer sa version : reprendre l'empreinte publiée avec la version sur GitHub.
FROM rclone/rclone:1.76.1@sha256:62dae32d3bf7a5d665b6bdb184ae8a154f94a4ef3481de0172d9f25768166134 AS rclone

# Outils PostgreSQL 17, la version majeure de Supabase.
FROM postgres:17-alpine@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325 AS base

FROM base AS age
ADD --checksum=sha256:63d2f666efd5456eff86c956449ecb322f2b6eb6c5a5af4714ebb318650867cd \
  https://github.com/FiloSottile/age/releases/download/v1.4.0/age-v1.4.0-linux-amd64.tar.gz /age.tar.gz
RUN tar -xzf /age.tar.gz -C /

FROM base
COPY --from=rclone /usr/local/bin/rclone /usr/local/bin/
COPY --from=age /age/age /age/age-keygen /usr/local/bin/
# Paquet signé d'Alpine, pour la version d'Alpine figée ci-dessus.
RUN apk add --no-cache python3
# Le volume de travail hérite de ce propriétaire.
RUN install -d -o postgres -g postgres -m 700 /work
WORKDIR /opt/backup
COPY common.py backup.py restore.py audit_export.py audit_check.py ./
COPY sql ./sql
USER postgres
ENTRYPOINT ["python3", "-B"]
CMD ["backup.py"]
