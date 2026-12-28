#!/bin/sh
# Одна машина — один прогон. В окружении только адрес задания, адрес результата и
# одноразовый токен прогона: других ключей здесь нет.
set -eu

umask 077

# Тест образа: движок сообщает, с какими правами и лимитами запущен (uid 1000 после entrypoint-root.sh).
if [ "${1:-}" = "engine-check" ]; then
  exec capacitylab-engine check
fi
# Прогон: задание, общий старт, нагрузку и сводку движок ведёт сам; токен прогона он держит в памяти и не печатает.
# Движок лежит рядом с этим файлом или, как в образе, в /usr/bin.
engine="$(dirname "$0")/capacitylab-engine"
if [ -f "$engine" ] && [ ! -x "$engine" ]; then
  # Старый агент региона распаковывает архив без права исполнения на движок: копия во временный каталог юнита.
  copy=$(mktemp "${TMPDIR:-/tmp}/capacitylab-engine.XXXXXX")
  cp "$engine" "$copy" && chmod 0755 "$copy" && engine="$copy"
fi
if [ ! -x "$engine" ]; then
  engine=$(command -v capacitylab-engine || true)
fi
if [ -z "$engine" ]; then
  echo "capacitylab-engine not found next to $0 or on PATH: no load" >&2
  exit 1
fi
# Срок самой машины: через MAX_SECONDS + 120 с процесс убит, даже если движок завис, и машина останавливается. Обычный
# прогон движок кончает сам раньше. Срок не число — откажет движок.
case "${MAX_SECONDS:-}" in
  ''|*[!0-9]*) exec "$engine" run ;;
esac
command -v timeout >/dev/null || exec "$engine" run
exec timeout -s KILL $((MAX_SECONDS + 120)) "$engine" run
