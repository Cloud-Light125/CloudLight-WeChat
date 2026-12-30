ARG BASE=node:22-bookworm-slim
FROM ${BASE}
WORKDIR /app
COPY archive.mjs server.mjs devices.mjs media.mjs ilink.mjs analysis.mjs vault.mjs mcp.mjs vendor.cjs ./
COPY web ./web
ENV BIND=0.0.0.0
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s CMD node -e "fetch('http://127.0.0.1:8080/health').then(r=>process.exit(r.ok?0:1))"
CMD ["node","server.mjs"]
