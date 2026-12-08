FROM node:24-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-venv && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY pyproject.toml uv.lock ./
RUN python3 -m venv /app/.venv && /app/.venv/bin/pip install --no-cache-dir uv==0.11.7 && /app/.venv/bin/uv sync --frozen --no-dev
COPY src ./src
COPY crew_app ./crew_app

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3000
EXPOSE 3000

CMD ["npm", "run", "start:http"]
