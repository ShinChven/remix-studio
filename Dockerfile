# Build stage. It runs on the build machine's own platform: its output (the frontend, the
# server bundle and the WebAssembly-only Prisma client) is the same for every target, and
# Prisma's schema validator fails under QEMU arm64 emulation on Node 26.
FROM --platform=$BUILDPLATFORM node:26-bookworm-slim AS builder

# OpenSSL is required by Prisma
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Configure npm for better reliability in Docker
RUN npm config set registry https://registry.npmjs.org/ && \
    npm config set fetch-retries 5 && \
    npm config set fetch-retry-mintimeout 20000 && \
    npm config set fetch-retry-maxtimeout 120000

# Install dependencies first for better caching
COPY package*.json ./
RUN npm ci

# Copy Prisma schema and generate client
COPY prisma ./prisma/
RUN npx prisma generate

# Copy the rest of the application
COPY . .

# .git is excluded from the build context, so the commit is passed in explicitly.
ARG GIT_COMMIT=""
ENV VITE_GIT_COMMIT=$GIT_COMMIT

# Check translations before building the frontend and backend.
RUN npm run i18n:check && npm run test:i18n && npm run build

# Native Ultra HDR tools stage (runs on target platform so binaries match runner arch).
FROM node:26-bookworm-slim AS native-builder

RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential cmake ninja-build git ca-certificates libjpeg62-turbo-dev \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /native
COPY native/uhdr-itm/uhdr_itm.cpp ./uhdr_itm.cpp
RUN g++ -O3 -std=c++17 uhdr_itm.cpp -ljpeg -o /usr/local/bin/uhdr_itm

# libultrahdr refuses images over 8192 px per side unless built with a higher
# UHDR_MAX_DIMENSION. Packaging only splices the JPEGs, so allow libjpeg's own
# maximum.
RUN git clone --depth 1 --branch v1.4.0 https://github.com/google/libultrahdr.git /native/libultrahdr \
    && cmake -G Ninja -S /native/libultrahdr -B /native/libultrahdr/build \
         -DCMAKE_BUILD_TYPE=Release -DUHDR_BUILD_EXAMPLES=ON -DUHDR_BUILD_TESTS=OFF \
         -DCMAKE_CXX_FLAGS="-DUHDR_MAX_DIMENSION=65500" \
    && cmake --build /native/libultrahdr/build --target ultrahdr_app \
    && cp /native/libultrahdr/build/ultrahdr_app /usr/local/bin/ultrahdr_app

# Production stage
FROM node:26-bookworm-slim AS runner

RUN apt-get update && apt-get install -y --no-install-recommends \
      openssl ca-certificates postgresql-client libjpeg62-turbo \
      libheif-examples \
      fonts-dejavu-core fonts-noto-core fonts-noto-cjk fontconfig \
    && fc-cache -f \
    && rm -rf /var/lib/apt/lists/*

COPY --from=native-builder /usr/local/bin/uhdr_itm /usr/local/bin/uhdr_itm
COPY --from=native-builder /usr/local/bin/ultrahdr_app /usr/local/bin/ultrahdr_app

WORKDIR /app

# Set environment variable
ENV NODE_ENV=production
ENV PORT=3000

# Install dependencies needed at runtime.
# Prisma CLI is currently used by the container startup command.
COPY package*.json ./
RUN npm ci --include=dev && npm cache clean --force

# Copy generated Prisma client from builder
COPY --from=builder /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=builder /app/node_modules/@prisma/client ./node_modules/@prisma/client

# Copy built assets
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/dist-server ./dist-server
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/prisma.config.ts ./prisma.config.ts

# Copy backup/restore scripts and create backup directory
COPY docker/backup.sh /app/backup.sh
COPY docker/restore.sh /app/restore.sh
COPY docker-entrypoint.sh /app/docker-entrypoint.sh
RUN chmod +x /app/backup.sh /app/restore.sh /app/docker-entrypoint.sh && mkdir -p /app/backups

EXPOSE 3000

# Run migrations and start the server.
CMD ["/app/docker-entrypoint.sh"]
