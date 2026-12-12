# Read-only public site by default: serves the seeded example inspections (run `npm run seed-demo` first).
# Live inspections need CUSTOMS_ADMIN_TOKEN plus SANDCOVERY_API_KEY (no Docker inside this container).
FROM node:24-slim
WORKDIR /app
# The issuer's public key id (printed by `npm run seed-demo`), so /verify can check who signed a certificate.
ARG CUSTOMS_TRUSTED_KEY_ID=
ENV NODE_ENV=production PORT=8787 CUSTOMS_READONLY=1 CUSTOMS_TRUSTED_KEY_ID=$CUSTOMS_TRUSTED_KEY_ID
COPY package.json package-lock.json ./
RUN npm ci --include=dev && npm cache clean --force  # esbuild bundles the runner at startup
COPY tsconfig.json policy.yaml ./
COPY src ./src
COPY probe ./probe
COPY fixtures ./fixtures
COPY scripts ./scripts
COPY web ./web
COPY demo/inspections ./data/inspections
COPY demo/sweeps ./data/sweeps
RUN node scripts/bundle.mjs && chown -R node:node /app
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/api/config').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "src/cli.ts", "serve"]
