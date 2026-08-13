# ZK-PharmaTrace — reproducible experiment environment
#
# Pinned to the exact Node.js version used to produce every measurement
# reported in the paper (see .nvmrc / package.json "engines"). o1js is
# pure JS/WASM, so no native build toolchain is required.
FROM node:22.23.1-bullseye-slim

WORKDIR /app

# Install dependencies first (better layer caching: only re-runs npm ci
# when package.json/package-lock.json actually change).
COPY package.json package-lock.json ./
RUN npm ci

# Copy the rest of the project. .dockerignore keeps node_modules, .env,
# and .git out of the build context.
COPY . .

# Default: reproduce the paper's results end-to-end (contract benchmark
# before baseline, for each dataset, writing under results/raw/<dataset>/).
# Override at `docker run` time for a single dataset or experiment, e.g.:
#   docker run --rm -v $(pwd)/results:/app/results zk-pharmatrace npm run reproduce:d1
#   docker run --rm -v $(pwd)/results:/app/results zk-pharmatrace npm run exp4-security
CMD ["npm", "run", "reproduce"]
