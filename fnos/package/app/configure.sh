#!/bin/bash
set -eu
read -r port < "${TRIM_PKGETC:?}/installation"
[[ "$port" =~ ^[1-9][0-9]{3,4}$ ]] && (( port >= 1024 && port <= 65535 )) || exit 1
[[ "${TRIM_UID:?}" =~ ^[1-9][0-9]*$ && "${TRIM_GID:?}" =~ ^[1-9][0-9]*$ ]] || exit 1
cd "${TRIM_APPDEST:?}"
sed -i "s/18089:8080/$port:8080/;s|^    user:.*|    user: \"$TRIM_UID:$TRIM_GID\"|" docker/docker-compose.yaml
sed -i "s/\"18089\"/\"$port\"/" ui/config
docker load --input image.tar
