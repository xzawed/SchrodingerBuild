#!/bin/bash
# In the arm64 machine, as root: Docker from the pinned static files only, Node, the repository, the images. No package
# of the distribution: a second containerd beside the static one broke every container (report 2027-01-02-m15-spikes.md).
#   provision.sh <proxy or empty> <language…>
set -euo pipefail
proxy=$1
shift
disk() { echo "/dev/disk/by-id/virtio-$1"; }
step() { echo "$(date -u +%T) $*"; }

command -v dockerd containerd && { echo 'this machine already has a Docker'; exit 1; }
step "kernel $(uname -r) $(uname -m)"
mkdir -p /opt/files /opt/node /usr/local/lib/docker/cli-plugins
tar -xf "$(disk files)" -C /opt/files
tar -xzf /opt/files/docker.tgz -C /usr/local/bin --strip-components=1
install -m 0755 /opt/files/docker-buildx /usr/local/lib/docker/cli-plugins/docker-buildx
tar -xJf /opt/files/node.tar.xz -C /opt/node --strip-components=1
ln -s /opt/node/bin/node /usr/local/bin/node
cat > /etc/systemd/system/dockerd.service <<EOT
[Unit]
Description=Docker (static binaries)
After=network-online.target
Wants=network-online.target
[Service]
Environment=HTTP_PROXY=$proxy HTTPS_PROXY=$proxy
ExecStart=/usr/local/bin/dockerd
Delegate=yes
LimitNOFILE=infinity
TimeoutStartSec=0
EOT
systemctl daemon-reload
systemctl start dockerd
for _ in $(seq 120); do docker info > /dev/null 2>&1 && break; sleep 5; done
step "docker $(docker version --format '{{.Server.Version}} {{.Server.Arch}}'), node $(node --version)"
tar -xf "$(disk payload)" -C /root
step 'repository unpacked'
docker load -q -i "$(disk images)"
for lang in "$@"; do docker tag "sbuild-e2e-m15-$lang:arm64" "sbuild-dev-$lang:test"; done
step 'images loaded'
