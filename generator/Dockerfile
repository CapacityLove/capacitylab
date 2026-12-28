# Генератор нагрузки: движок Blood (CapacityLove/blood-loadgen), готовый статический файл из его выпуска; версию и
# sha256 закрепляет fetch-engine.sh. Базовый образ закреплён digest (индекс под все архитектуры, 2026-12-22, тот же,
# что в enterprise/Dockerfile): тег и digest меняются вместе.
FROM alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f
RUN apk add --no-cache curl ca-certificates su-exec
COPY fetch-engine.sh /tmp/
RUN sh /tmp/fetch-engine.sh /usr/bin/capacitylab-engine && rm /tmp/fetch-engine.sh && capacitylab-engine version
COPY entrypoint.sh entrypoint-root.sh /
RUN chmod 0555 /entrypoint.sh /entrypoint-root.sh
# Стартует от root только ради лимитов и sysctl, права сбрасываются до 1000:1000 до чтения задания.
ENTRYPOINT ["/entrypoint-root.sh"]
