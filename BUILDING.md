# Build and release gturackle locally

Install Git and Node.js 24.12 or later on the 24.x line, or Node.js 25.1 or later. npm ships with the standard Node.js installer. The app uses Node’s built-in SQLite module and has no npm dependencies or compilation step.

Clone the repo and run the tests from its root. These commands work in PowerShell and Linux shells.

```text
git clone https://github.com/gtu-advanced-things/gturackle.git
cd gturackle
node src/cli.js --version
npm test
```

The suite skips tests that require external Oracle drivers when those drivers are absent. Configure `ORACLE_LITE_TEST_PYTHON` with a Python executable containing `oracledb` to run Thin integration. On Linux, configure `ORACLE_LITE_TEST_OCI_PYTHON` with the adapter environment and `ORACLE_LITE_TEST_OCI_HOME` with the Oracle Instant Client SDK directory to run native tests. See the [OCI setup](README.md#connect-from-tora-and-other-oci-clients).

## Package the CLI

```text
mkdir dist
npm pack --pack-destination dist
```

The command writes `dist/gturackle-<version>.tgz`. This archive installs on Windows and Linux with a compatible Node.js runtime. From the repo root, install the example release into a local test directory and run it.

```text
npm install --prefix ./dist/smoke ./dist/gturackle-0.3.0.tgz
node dist/smoke/node_modules/gturackle/src/cli.js --version
node dist/smoke/node_modules/gturackle/src/cli.js --data-dir ./dist/smoke-data init --seed docs/classroom.sql
node dist/smoke/node_modules/gturackle/src/cli.js --data-dir ./dist/smoke-data backup ./dist/classroom-backup.db
```

The downloadable Windows and Linux student installers provide Node.js as part of installation. The Windows installer runs from an elevated PowerShell and makes the CLI available to all users. See the [installation guide](https://gtu-advanced-things.github.io/gturackle/cli.html).

## Publish a release

After pushing the tested commit, use an authenticated GitHub CLI from the repository. Use the version from `package.json` for the tag and file name. Run this from the checkout you tested.

```text
gh release create v0.3.0 dist/gturackle-0.3.0.tgz --target "$(git rev-parse HEAD)" --title "gturackle 0.3.0" --notes-file release-notes.md
```

Write the release notes into `release-notes.md` before running the upload command. Use the [Docker deployment guide](DOCKER.md) to build and test a container image. On Linux, export a locally built x64 image with `docker image save gturackle:0.3.0 | gzip -n > dist/gturackle-0.3.0-docker-linux-amd64.tar.gz`. Attach the image archive alongside the CLI package when publishing it. GitHub Pages serves the existing guides from `docs/`.
