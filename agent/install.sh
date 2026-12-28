#!/bin/sh
# Ставит агента региона без Fly на чистую Ubuntu 24.04 (под root):
#   API_URL=https://api.capacitylab.dev REGION=mow AGENT_ID=mow-1 IDLE_POWEROFF_S=600 sh install.sh <каталог generator/> <каталог agent/>
# Токен агента установщик спрашивает или читает строкой со stdin: в команде он остался бы в истории оболочки и в списке
# процессов. При переустановке берёт прежний из /etc/capacitylab-agent.env; сменить токен — удалить файл и поставить заново.
# IDLE_POWEROFF_S — выключить машину после стольких секунд без прогонов (0 или пусто — не выключать);
# будит её Worker через API облака (AGENT_VMS в wrangler.jsonc).
# Каталог generator/ не используется (генератор приходит с Worker), аргумент оставлен для совместимости.
set -eu
GEN_SRC="${1:?каталог generator/}"
AGENT_SRC="${2:?каталог agent/}"
: "${API_URL:?}" "${REGION:?}"
CONF=/etc/capacitylab-agent.env
AGENT_TOKEN=""
if [ -f "$CONF" ]; then
  AGENT_TOKEN=$(sed -n 's/^AGENT_TOKEN=//p' "$CONF")
elif [ -t 0 ]; then
  printf 'AGENT_TOKEN: ' >&2
  stty -echo
  IFS= read -r AGENT_TOKEN || true
  stty echo
  echo >&2
else
  IFS= read -r AGENT_TOKEN || true
fi
[ -n "$AGENT_TOKEN" ] || { echo "no agent token: pass it on stdin" >&2; exit 1; }

apt-get update -qq && apt-get install -y -qq curl python3 >/dev/null

# Генератор агент скачивает сам под тегом образа (GET /agent/bundle/:tag) в /opt/capacitylab/gen-<тег>.
# Права явно: под umask 077 каталог вышел бы 0700, и временный пользователь юнита не прочитал бы генератор.
install -d -m 0755 /opt/capacitylab
# Архивы, распакованные прежним агентом (движок без права исполнения), агент скачает заново.
rm -rf /opt/capacitylab/gen-*

install -m 0755 "$AGENT_SRC/agent.py" /opt/capacitylab/agent.py
install -m 0644 "$AGENT_SRC/capacitylab-agent.service" /etc/systemd/system/capacitylab-agent.service
umask 077
cat > "$CONF" <<CONF
API_URL=$API_URL
AGENT_TOKEN=$AGENT_TOKEN
AGENT_ID=${AGENT_ID:-$REGION-1}
REGION=$REGION
SLOTS=${SLOTS:-1}
IDLE_POWEROFF_S=${IDLE_POWEROFF_S:-0}
CONF
systemctl daemon-reload
systemctl enable --now capacitylab-agent
systemctl restart capacitylab-agent
echo "agent installed"
