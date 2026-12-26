FROM node:24-bookworm-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev && mkdir /data && chown node:node /data
COPY admin.html tag-admin.html order-tags.js tag-inbox.js reports-admin.html campaign-admin.html workspace-admin.html workspace-tools.js launches.js launch-admin.html stock-rules.js stock-admin.html inbound.js inbound-admin.html targeting.js targeting-admin.html mail-admin.html help-admin.html diagnostics-admin.html document-admin.html migration-admin.html mail.js campaigns.js placement-relay.js agreement.js db.js delays.js alerts.js alert-link.js privacy-export.mjs privacy-check.mjs inventory.js reports.js recovery.js billing.js shop.js registry.js feature-kit.js server.js ./
# One directory per feature. A new feature needs no change to this file.
COPY features ./features/
ARG PUBLIC_SUPPORT_EMAIL
ARG APPROVED_QA_CLIENT
COPY configure-build.cjs ./
RUN node configure-build.cjs && rm configure-build.cjs
ENV NODE_ENV=production DB_PATH=/data/app.db PORT=3000
COPY --chmod=755 mount.sh /app/mount.sh
# A private staging bundle may have a 0077 source umask. Only the explicit
# application files are readable by the runtime user. /data stays private.
# Feature directories are read-only and listable so their panels load at startup.
RUN command -v setpriv && chmod 0444 package*.json *.html *.js *.mjs && find features -type d -exec chmod 0555 {} + && find features -type f -exec chmod 0444 {} +
ENTRYPOINT ["/app/mount.sh"]
USER node
RUN node --check server.js && node --input-type=module -e "import {accessSync,constants,readdirSync} from 'node:fs'; for (const file of readdirSync('.')) if (file !== 'node_modules') accessSync(file,constants.R_OK); for (const file of readdirSync('features',{recursive:true})) accessSync('features/'+file,constants.R_OK)"
# Import every feature as the runtime user. A feature that does not parse or
# breaks the contract in features/README.md fails the build, not the deploy.
RUN node --input-type=module -e "const {loadFeatures}=await import('./registry.js'); await loadFeatures('features')"
EXPOSE 3000
HEALTHCHECK CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1))"
CMD ["node","server.js"]
