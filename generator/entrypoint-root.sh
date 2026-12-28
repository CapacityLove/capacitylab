#!/bin/sh
# Машина генератора стартует от root только ради лимитов:
# поднимает RLIMIT_NOFILE до 1M (иначе 10 240 стали бы вторым пределом сессий), расширяет диапазон
# исходящих портов и разрешает повторное использование TIME_WAIT, затем сбрасывает права до 1000:1000
# перед чтением задания. Машина облака — отдельная ВМ: sysctl действует только в ней. Если ядро что-то
# не дало, прогон идёт с прежними лимитами (как до движка), а лог машины говорит, что не применилось.
set -eu

ulimit -n 1048576 2>/dev/null || echo "machine: RLIMIT_NOFILE not raised, stays $(ulimit -n)" >&2
printf '1024 65535\n' 2>/dev/null > /proc/sys/net/ipv4/ip_local_port_range || echo "machine: ip_local_port_range not set" >&2
printf '1\n' 2>/dev/null > /proc/sys/net/ipv4/tcp_tw_reuse || echo "machine: tcp_tw_reuse not set" >&2
# Запись может пройти, а значение не встать: читаем обратно и только сообщаем, прогон идёт.
range=$(tr -s '[:space:]' ' ' < /proc/sys/net/ipv4/ip_local_port_range | sed 's/^ //; s/ $//')
reuse=$(tr -d '[:space:]' < /proc/sys/net/ipv4/tcp_tw_reuse)
[ "$range" = "1024 65535" ] || echo "machine: ip_local_port_range is '$range'" >&2
[ "$reuse" = "1" ] || echo "machine: tcp_tw_reuse is '$reuse'" >&2

exec su-exec 1000:1000 /entrypoint.sh "$@"
