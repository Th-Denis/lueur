# syntax=docker/dockerfile:1
#
# Image de production du site web Lueur (alpha, ADR 0025).
#
# Construction, depuis la racine du monorepo :
#   docker build -f apps/web/Dockerfile -t lueur-web .
#
# Pourquoi ces choix :
# - image de base épinglée par empreinte (règle 9 : dépendances figées) ;
# - deux étapes : la construction (pnpm, sources, cache) ne part jamais en
#   production, seule la sortie autonome de Next.js (`output: 'standalone'`)
#   est copiée ;
# - aucune variable de configuration ni aucun secret dans l'image : tout est
#   fourni à l'exécution par l'hébergeur (variables et secrets du conteneur) ;
# - processus lancé par l'utilisateur non privilégié `node` de l'image.

ARG NODE_IMAGE=node:26-slim@sha256:abe7e5a82b61a8ef67b315b85497c9e65173387ccf2f4a029248184b8e020be5

# --- Construction --------------------------------------------------------------
FROM ${NODE_IMAGE} AS build
WORKDIR /repo
# pnpm à la version exacte du dépôt (`packageManager`) ; corepack n'est plus
# livré avec Node.js 26.
RUN npm install --global --no-fund --no-audit pnpm@12.23.0
COPY . .
# Lockfile obligatoire et respecté à la lettre (règle 9) ; seuls le site et
# ses paquets internes sont installés.
RUN pnpm install --frozen-lockfile --filter @lueur/web...
ENV NEXT_TELEMETRY_DISABLED=1 \
    LUEUR_STANDALONE_BUILD=1
RUN pnpm --filter @lueur/web build

# --- Exécution -----------------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=8080 \
    HOSTNAME=0.0.0.0
# Serveur autonome (monorepo : le point d'entrée est sous apps/web), puis les
# fichiers statiques que la sortie autonome ne copie pas d'elle-même.
COPY --from=build --chown=root:root /repo/apps/web/.next/standalone ./
COPY --from=build --chown=root:root /repo/apps/web/.next/static ./apps/web/.next/static
COPY --from=build --chown=root:root /repo/apps/web/public ./apps/web/public
USER node
EXPOSE 8080
CMD ["node", "apps/web/server.js"]
