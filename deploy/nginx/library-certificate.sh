#!/usr/bin/env bash
# Called in a private directory by the installer and the renewal service.
set -euo pipefail
umask 077
ip=10.1.131.37
exec 9>.issue.lock
flock -n 9
case "$1" in
  init)
    if [[ ! -e ca.key && ! -e ca.crt && ! -e server.key && ! -e server.crt ]]; then
      openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -noenc \
        -sha256 -days 1825 -subj '/CN=MaMage Library Private CA' \
        -addext 'basicConstraints=critical,CA:TRUE,pathlen:0' \
        -addext 'keyUsage=critical,keyCertSign,cRLSign' \
        -addext "nameConstraints=critical,permitted;IP:$ip/255.255.255.255" \
        -keyout ca.key -out ca.crt
    fi
    ;;
  renew) test -s server.crt ;;
  *) exit 2 ;;
esac
test -s ca.key && test -s ca.crt || { echo "Missing CA, manual recovery required"; exit 1; }
chmod 600 ca.key
if [[ -f server.crt ]] && openssl x509 -in server.crt -noout -checkend 2592000; then
  test -s server.key
  openssl verify -purpose sslserver -verify_ip "$ip" -CAfile ca.crt server.crt
  exit 0
fi
# Do not silently replace the trust anchor. Schedule CA migration separately.
openssl x509 -in ca.crt -noout -checkend 34560000
if [[ ! -e server.key && ! -e server.crt ]]; then
  openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:prime256v1 -out server.key
fi
chmod 600 server.key
openssl req -new -key server.key -subj "/CN=$ip" |
  openssl x509 -req -CA ca.crt -CAkey ca.key -set_serial "0x$(openssl rand -hex 16)" \
    -sha256 -days 365 -out server.next -extfile <(cat <<EOF
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=serverAuth
subjectAltName=IP:$ip
subjectKeyIdentifier=hash
authorityKeyIdentifier=keyid,issuer
EOF
)
openssl verify -purpose sslserver -verify_ip "$ip" -CAfile ca.crt server.next
if [[ -f server.crt ]]; then cp -p server.crt server.previous; fi
mv -f server.next server.crt
if [[ "$1" == renew ]]; then
  if ! nginx -t || ! systemctl reload nginx; then
    mv -f server.previous server.crt
    exit 1
  fi
fi
