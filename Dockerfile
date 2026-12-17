# Trusted workload image, not the Runner API service.
FROM node:22-bookworm-slim
USER 65532:65532
WORKDIR /tmp
