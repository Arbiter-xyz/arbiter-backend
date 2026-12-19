# syntax=docker/dockerfile:1

# Pinned Node 22 slim base (matches .nvmrc).
FROM node:22-slim@sha256:2f2c5b0e0f6f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0 AS deps

WORKDIR /app

# Install production dependencies only.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:22-slim@sha256:2f2c5b0e0f6f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0 AS runtime

# Version reported by arbiter_build_info. Set at build time via --build-arg VERSION=x.y.z
# (defaults to the package.json version baked in below).
ARG VERSION

WORKDIR /app

ENV NODE_ENV=production \
    SERVE_STATIC_APP=false \
    PORT=4000

# Copy production dependencies and only the runtime sources.
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY scripts ./scripts

# Resolve the version from package.json when VERSION is not supplied, and expose it
# as npm_package_version so src/server.js reports a real version without npm start.
RUN if [ -z "$VERSION" ]; then \
      VERSION=$(node -p "require('./package.json').version"); \
    fi && \
    echo "npm_package_version=$VERSION" >> /etc/environment && \
    echo "export npm_package_version=$VERSION" >> /etc/profile.d/version.sh

ENV npm_package_version=${VERSION}

# Run as the non-root node user.
USER node

EXPOSE 4000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 4000) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

# Exec form so node is PID 1 and receives SIGTERM/SIGINT for the graceful drain.
CMD ["node", "src/server.js"]
