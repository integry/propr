# Stage 1: Build the React app
# NOTE: This Dockerfile should be built from the monorepo root with context set to include packages/shared
# Example: docker build -f propr-ui/Dockerfile .
FROM node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS build

ARG VITE_API_BASE_URL
ARG VITE_OAUTH_API_URL
ENV VITE_API_BASE_URL=$VITE_API_BASE_URL
ENV VITE_OAUTH_API_URL=$VITE_OAUTH_API_URL

WORKDIR /app

# Install build dependencies for native modules (better-sqlite3)
RUN apt-get update && apt-get install -y python3 make g++ && rm -rf /var/lib/apt/lists/*

# Copy root package files for workspace resolution
COPY package*.json ./
COPY packages/shared/package*.json ./packages/shared/
COPY packages/client/package*.json ./packages/client/
COPY propr-ui/package*.json ./propr-ui/
# Vendored braces tarball referenced by the root package.json overrides
COPY vendor ./vendor

RUN npm install

# Copy shared package source and build it
COPY packages/shared ./packages/shared
RUN cd packages/shared && npm run build

# The UI imports the shared client workspace source through its Vite alias.
COPY packages/client ./packages/client
RUN cd packages/client && npm run build

# Desktop presentation code imports the browser-safe deep-link validators from
# the desktop source boundary. Include that module's complete runtime-relative
# closure; type-only desktop setup imports are erased by Vite and stay outside
# the production UI image.
COPY apps/desktop/src/security.ts ./apps/desktop/src/security.ts
COPY apps/desktop/src/shared/contract.ts ./apps/desktop/src/shared/contract.ts

# Copy UI source and build it
COPY propr-ui ./propr-ui
RUN cd propr-ui && npm run build

# Stage 2: Serve the app with a lightweight server
FROM node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
WORKDIR /app
COPY --from=build /app/propr-ui/dist /app/dist
COPY propr-ui/serve.json /app/serve.json
COPY propr-ui/docker-entrypoint.sh /app/docker-entrypoint.sh
RUN npm install -g serve && chmod +x /app/docker-entrypoint.sh
EXPOSE 5173
# The entrypoint writes the runtime config (API / Socket.IO base URL) from
# PROPR_UI_PUBLIC_API_URL into dist/config.js before starting the static server.
ENTRYPOINT ["/app/docker-entrypoint.sh"]
CMD ["serve", "-s", "dist", "-l", "tcp://0.0.0.0:5173", "-c", "../serve.json"]
