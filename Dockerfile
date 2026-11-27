FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --chown=node:node . /app
RUN mkdir -p /var/data && chown -R node:node /var/data
USER node
ENV HOST=0.0.0.0
ENV PORT=3000
ENV MK_DATA_FILE=/var/data/license-data.json
EXPOSE 3000
CMD ["node", "server.mjs"]
