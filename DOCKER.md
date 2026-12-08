# Deploy gturackle with Docker

Use Docker Engine on Linux or Docker Desktop in Linux containers mode on Windows. The image runs the bundled Node.js runtime as an unprivileged account and serves Oracle Net for Thin clients on TCP port 1521. Each database lives in the named volume so it survives container replacement.

## Build and start a classroom server

Run these commands from a checkout of the release you want to deploy. Commands are shown on a single line for Linux shells and PowerShell.

```text
docker build -t gturackle:0.3.0 .
docker volume create gturackle-data
docker run --rm -v gturackle-data:/var/lib/gturackle gturackle:0.3.0 init --seed /app/docs/classroom.sql
docker run --rm -v gturackle-data:/var/lib/gturackle gturackle:0.3.0 provision STUDENT01 --seed /app/docs/classroom.sql
docker run -d --name gturackle --restart unless-stopped --log-driver local --log-opt max-size=1m --log-opt max-file=4 -p 127.0.0.1:1521:1521 -v gturackle-data:/var/lib/gturackle gturackle:0.3.0
```

For an x64 Linux container host, the [GitHub release](https://github.com/gtu-advanced-things/gturackle/releases/tag/v0.3.0) also includes a prebuilt image. Load it with `docker load -i gturackle-0.3.0-docker-linux-amd64.tar.gz`, then start with the volume creation step. Build the image locally for an ARM64 host.

If you are reusing an initialized volume, skip `init` and provision only new services. The host binding in the example limits access to the Docker host. To serve a classroom network, replace `127.0.0.1` in `-p` with the host’s classroom interface address. Restrict inbound access to the classroom network because the bundled Oracle Net listener uses TCP without TLS. [Docker port publishing](https://docs.docker.com/engine/network/port-publishing/)

```text
docker exec gturackle node /app/src/cli.js --data-dir /var/lib/gturackle services
docker exec gturackle node /app/src/cli.js --data-dir /var/lib/gturackle credentials --database STUDENT01
docker logs gturackle
```

Connect as `APP` to `127.0.0.1:1521/STUDENT01` from the host, or use the classroom interface address from another machine. `ORCLPDB1` is the default service. Docker manages container restarts and rotates logs with the configured limits. [Docker restart policies](https://docs.docker.com/engine/containers/start-containers-automatically/), [Docker local log rotation](https://docs.docker.com/engine/logging/drivers/local/)

## Back up and restore a student database

Create a snapshot while the container is running. Keep exported snapshots in a private directory because they hold credentials and keys. Use a fresh file name for each backup.

```text
docker exec gturackle node /app/src/cli.js --data-dir /var/lib/gturackle backup /var/lib/gturackle/student01.db --database STUDENT01
docker cp gturackle:/var/lib/gturackle/student01.db ./student01.db
```

Stop the listener before restoring, provisioning, running offline SQL, or resetting an exercise. This example restores the snapshot still in the volume and starts the existing container again.

```text
docker stop gturackle
docker run --rm -v gturackle-data:/var/lib/gturackle gturackle:0.3.0 restore /var/lib/gturackle/student01.db --database STUDENT01 --yes
docker start gturackle
```

When updating, stop the container, build the new tag, and replace the container using the same `gturackle-data` volume. Keep exported backups outside the volume for recovery on a different host.
