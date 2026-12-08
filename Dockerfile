FROM node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530

WORKDIR /app
COPY package.json LICENSE ./
COPY src/ ./src/
COPY docs/classroom.sql ./docs/classroom.sql

RUN install -d -m 0700 -o node -g node /var/lib/gturackle
USER node
EXPOSE 1521/tcp

ENTRYPOINT ["node", "/app/src/cli.js", "--data-dir", "/var/lib/gturackle"]
CMD ["start", "--foreground", "--no-autostart", "--host", "0.0.0.0"]
