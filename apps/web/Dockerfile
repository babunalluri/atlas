FROM node:22-alpine AS base
WORKDIR /app
RUN apk add --no-cache libc6-compat

FROM base AS deps
COPY package.json ./
RUN npm install

FROM base AS development
ENV NODE_ENV=development
COPY --from=deps /app/node_modules ./node_modules
COPY . .
EXPOSE 3000
CMD ["npm", "run", "dev", "--", "--host", "0.0.0.0"]

FROM base AS builder
# VITE_* values are compiled into the bundle, so build with the deploy's
# real URLs; changing them later means rebuilding the image.
ARG VITE_API_URL
ARG VITE_APP_URL
ARG VITE_KEYCLOAK_ISSUER
ENV VITE_API_URL=$VITE_API_URL \
    VITE_APP_URL=$VITE_APP_URL \
    VITE_KEYCLOAK_ISSUER=$VITE_KEYCLOAK_ISSUER
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build

# Static files only: no Node in production.
FROM nginx:1.27-alpine AS production
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=builder /app/dist /usr/share/nginx/html
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --retries=6 CMD wget -qO- http://127.0.0.1:3000/healthz || exit 1
