FROM gturackle:migration-20261208
USER root
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-venv git ca-certificates \
    && python3 -m venv /opt/oci \
    && /opt/oci/bin/pip install --no-cache-dir 'seerdb @ git+https://github.com/seerdb/seerdb.git@51a6cd058abbcc360a98b8616cb185c409e1b2fb' \
    && apt-get purge -y git && apt-get autoremove -y && rm -rf /var/lib/apt/lists/*
COPY src/ /app/src/
COPY deployment/ /app/deployment/
USER node
ENTRYPOINT ["node", "/app/deployment/start.js"]
CMD []
