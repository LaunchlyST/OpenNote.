#!/usr/bin/env bash
# Install a Cloud Power worker on a fresh remote Linux VM (e.g. Oracle Always Free A1).
# Usage on the VM:  CLOUDPOWER_WORKER_TOKEN=$(openssl rand -base64 32) bash deploy-worker.sh
set -euo pipefail
: "${CLOUDPOWER_WORKER_TOKEN:?set CLOUDPOWER_WORKER_TOKEN}"
DIR=/opt/cloudpower; sudo mkdir -p "$DIR"; sudo cp -r "$(dirname "$0")/../cloudpower" "$DIR/"
sudo useradd -r -m -d /var/lib/cloudpower cloudpower 2>/dev/null || true
sudo tee /etc/cloudpower-worker.env >/dev/null <<ENV
CLOUDPOWER_WORKER_TOKEN=$CLOUDPOWER_WORKER_TOKEN
CLOUDPOWER_WORKER_DATA=/var/lib/cloudpower
ENV
sudo chmod 600 /etc/cloudpower-worker.env
sudo tee /etc/systemd/system/cloudpower-worker.service >/dev/null <<UNIT
[Unit]
Description=Cloud Power worker
After=network-online.target
[Service]
User=cloudpower
EnvironmentFile=/etc/cloudpower-worker.env
WorkingDirectory=$DIR
ExecStart=/usr/bin/python3 -m cloudpower.automation.worker_agent
Environment=PORT=8787
Restart=always
NoNewPrivileges=true
[Install]
WantedBy=multi-user.target
UNIT
sudo systemctl daemon-reload && sudo systemctl enable --now cloudpower-worker
echo "Worker on :8787 (bind it behind HTTPS: e.g. 'caddy reverse-proxy --from worker.example.com --to :8787' or a Cloudflare Tunnel)."
