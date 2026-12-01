# eezee-radius FreeRADIUS image: the official FreeRADIUS 3.2 image plus the
# supervisor script that validates and installs the config the app generates.
# Baking the script in means a release needs nothing but docker-compose.yml.
FROM freeradius/freeradius-server:latest-3.2

ARG VERSION=dev
LABEL org.opencontainers.image.title="eezee-radius FreeRADIUS" \
      org.opencontainers.image.description="FreeRADIUS 3.2 with the eezee-radius config supervisor" \
      org.opencontainers.image.source="https://github.com/SuperBluw/eezee-radius-gui" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.version="${VERSION}"

COPY supervisor.sh /opt/eezee/supervisor.sh
ENTRYPOINT ["/bin/sh", "/opt/eezee/supervisor.sh"]
