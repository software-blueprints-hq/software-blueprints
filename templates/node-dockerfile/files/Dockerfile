# One place to change the Node.js version
FROM node:26.15.1-trixie-slim AS base
WORKDIR /app

# Build stage: install everything, compile, then remove development packages
FROM base AS build
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci
COPY . .
RUN npm run build --if-present && npm prune --omit=dev

# Final image: only what the app needs to run
FROM base
ENV NODE_ENV=production PORT=3000
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist

# The node user comes with the image and has no admin rights
USER node
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --start-interval=1s \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT}/health`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

# Start node directly, not through npm, so it receives the stop signal
CMD ["node", "dist/server.js"]
