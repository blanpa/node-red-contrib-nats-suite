#!/bin/sh
# Generates the development TLS files used by docker-compose.yml: a CA
# (ca.pem) and a server certificate signed by it (server-cert.pem,
# server-key.pem) for the names the dev stack and the tests connect to.
# Development only. The CA key is deleted after signing, so renewing means
# running this again and restarting nats-server.
#
#   sh config/certs/generate.sh && docker compose restart nats-server
set -eu

cd "$(dirname "$0")"
days=3650
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

openssl req -x509 -newkey rsa:2048 -nodes -days "$days" \
  -keyout "$work/ca-key.pem" -out ca.pem \
  -subj "/CN=nats-suite dev CA" \
  -addext "basicConstraints=critical,CA:TRUE" \
  -addext "keyUsage=critical,keyCertSign,cRLSign"

openssl req -newkey rsa:2048 -nodes \
  -keyout server-key.pem -out "$work/server.csr" \
  -subj "/CN=localhost"

cat > "$work/server.ext" <<'EOF'
basicConstraints=CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=DNS:localhost,DNS:nats-server,IP:127.0.0.1
EOF

openssl x509 -req -in "$work/server.csr" -days "$days" \
  -CA ca.pem -CAkey "$work/ca-key.pem" -CAserial "$work/ca.srl" -CAcreateserial \
  -extfile "$work/server.ext" -out server-cert.pem

# The nats-server and Node-RED containers run as other users.
chmod 644 ca.pem server-cert.pem server-key.pem
openssl verify -CAfile ca.pem server-cert.pem
