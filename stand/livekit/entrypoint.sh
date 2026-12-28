#!/bin/sh
set -eu
NODE_IP="${LIVEKIT_NODE_IP:?LIVEKIT_NODE_IP is required}"
API_KEY="${LIVEKIT_API_KEY:?LIVEKIT_API_KEY is required}"
API_SECRET="${LIVEKIT_API_SECRET:?LIVEKIT_API_SECRET is required}"
PORT="${LIVEKIT_PORT:-7880}"
TCP_PORT="${LIVEKIT_TCP_PORT:-7881}"
echo "livekit starting node_ip=$NODE_IP port=$PORT tcp_port=$TCP_PORT"
cat > /tmp/livekit.yaml <<CONF
port: $PORT
bind_addresses:
  - 0.0.0.0
rtc:
  node_ip: $NODE_IP
  use_external_ip: false
  force_tcp: true
  tcp_port: $TCP_PORT
keys:
  $API_KEY: $API_SECRET
logging:
  level: info
CONF
exec livekit-server --config /tmp/livekit.yaml