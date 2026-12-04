# Build from the repo root:  docker build -f deploy/Dockerfile -t eks-lens:0.5.0 .
# Debian (not Alpine) because AWS ships the Session Manager plugin, used for private clusters, as a .deb.
FROM node:22-bookworm-slim
ARG KUBECTL_VERSION=v1.31.2
ARG TARGETARCH
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl \
 && curl -fsSLo /usr/local/bin/kubectl "https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/${TARGETARCH}/kubectl" \
 && chmod +x /usr/local/bin/kubectl \
 && SMP=$([ "$TARGETARCH" = "arm64" ] && echo ubuntu_arm64 || echo ubuntu_64bit) \
 && curl -fsSLo /tmp/smp.deb "https://s3.amazonaws.com/session-manager-downloads/plugin/latest/${SMP}/session-manager-plugin.deb" \
 && dpkg -i /tmp/smp.deb && rm /tmp/smp.deb \
 && apt-get purge -y curl && apt-get autoremove -y && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server ./server
COPY public ./public
COPY config/accounts.example.yaml ./config/accounts.example.yaml
COPY docs ./docs
COPY deploy/cloudformation ./deploy/cloudformation
RUN mkdir -p /app/data && chown node:node /app/data
USER node
ENV NODE_ENV=production PORT=8080 HOST=0.0.0.0 DEPLOYMENT_MODE=hosted
EXPOSE 8080
HEALTHCHECK CMD node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server/index.js"]
