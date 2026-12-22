# One image for the four Payline services: the API, the sandbox anchor, the
# naira feed publisher and the MCP server. Stellar testnet only. The start command picks the service:
#   API     node --import tsx services/api/src/main.ts      (default)
#   anchor  node --import tsx services/anchor/src/main.ts
#   feed    node --import tsx services/feed/src/main.ts
#   MCP     node --import tsx services/mcp/src/main.ts
# Every secret comes from the host's variables at run time, never from the image.
# See DEPLOY.md.
FROM node:22-bookworm-slim

ENV CI=true COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable

WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile \
  && pnpm -F "./packages/**" build \
  && pnpm store prune

ENV STELLAR_NETWORK=testnet
USER node
EXPOSE 8787 8788 8789
CMD ["node", "--import", "tsx", "services/api/src/main.ts"]
