FROM node:22-alpine
WORKDIR /app
COPY package.json pnpm-lock.yaml ./
RUN corepack enable && pnpm install --frozen-lockfile --prod
COPY . .
USER node
# Started directly, not through pnpm, so `docker compose stop` reaches it
CMD ["node", "--import", "tsx", "src/main.ts"]
