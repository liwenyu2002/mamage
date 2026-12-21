#!/usr/bin/env bash
# Apply from the verified release directory on the single school K3s node.
set -euo pipefail
umask 077
cd "$(dirname "$0")"
test "$(id -u)" = 0
gateway=10.1.131.37
story=${1:?Pass the approved PhotoStory backend IPv4 address}
python3 - "$story" <<'PY'
import ipaddress, sys
peer = ipaddress.IPv4Address(sys.argv[1])
if peer not in ipaddress.ip_network("10.0.0.0/8") or str(peer) != sys.argv[1]:
    raise SystemExit("Expected one canonical campus IPv4 address")
PY
state=/etc/mamage-library-tls
site=/etc/nginx/conf.d/mamage-library.conf
systemctl is-active --quiet nginx
ufw status | grep -q '^Status: active'
iface=$(ip -o -4 addr show | awk -v ip="$gateway" 'split($4,a,"/") && a[1]==ip {print $2}')
[[ "$iface" =~ ^[a-zA-Z0-9._-]+$ ]]
api=$(k3s kubectl -n mamage get svc school-mamage-api -o jsonpath='{.spec.clusterIP}')
[[ "$api" =~ ^10\.43\.[0-9]{1,3}\.[0-9]{1,3}$ ]]
curl --noproxy '*' -fsS --max-time 5 "http://$api:8080/api/health/live" | grep -q '"status":"ok"'
if [[ -f "$site" ]]; then
  grep -q '^# MaMage library TLS gateway\.' "$site"
  grep -Fxq "    allow $story;" "$site" || { echo "Different peer already installed; review existing firewall grant" >&2; exit 1; }
elif [[ -n "$(ss -H -ltn 'sport = :8443')" ]]; then
  echo 'Port 8443 is already in use' >&2
  exit 1
fi

install -d -m 0700 "$state"
install -m 0700 library-certificate.sh "$state/issue"
(cd "$state" && ./issue init)
if [[ -f "$site" ]]; then cp -p "$site" "$state/site.previous"; fi
sed -e "s/MAMAGE_GATEWAY_IP/$gateway/g" -e "s/MAMAGE_PEER_IP/$story/g" \
    -e "s/MAMAGE_API_CLUSTER_IP/$api/g" library-service.conf.example > "$site.next"
mv -f "$site.next" "$site"
rollback() {
  if [[ -f "$state/site.previous" ]]; then
    cp -p "$state/site.previous" "$site"
  else
    mv "$site" "$state/site.failed"
  fi
  nginx -t && systemctl reload nginx
}
if ! nginx -t || ! systemctl reload nginx; then rollback; exit 1; fi

# An authenticated TLS handshake from the node must succeed, but its IP must not have access.
for attempt in {1..10}; do
  code=$(curl -s --noproxy '*' --cacert "$state/ca.crt" --max-time 3 \
    -o /dev/null -w '%{http_code}' "https://$gateway:8443/healthz") || code=000
  [[ "$code" == 403 ]] && break
  sleep 1
done
if [[ "$code" != 403 ]]; then rollback; echo "Unexpected TLS/ACL result $code" >&2; exit 1; fi

install -m 0644 mamage-library-renew.service mamage-library-renew.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now mamage-library-renew.timer
ufw allow in on "$iface" proto tcp from "$story" to "$gateway" port 8443 comment 'mamage-library-story'
openssl x509 -in "$state/ca.crt" -noout -fingerprint -sha256 -enddate
openssl x509 -in "$state/server.crt" -noout -ext subjectAltName -enddate
