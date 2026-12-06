FROM oven/bun:1.4-alpine AS prod
WORKDIR /behringer-remote
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY src ./src
COPY public ./public
ENTRYPOINT [ "bun", "src/index.ts" ]

# Development image - Things get mounted rather than copied
FROM oven/bun:1.4-alpine AS dev
WORKDIR /behringer-remote
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
ENTRYPOINT [ "bun", "--watch", "src/index.ts" ]
