# Генератор нагрузки: собственный движок generator/engine (Go). Внешние модули — github.com/gorilla/websocket и
# OTel Go SDK с экспортёрами OTLP/HTTP; версии и хеши зафиксированы в go.mod и go.sum, модули скачиваются при сборке,
# во время прогона ничего не скачивается.
# Базовые образы закреплены digest (индекс под все архитектуры, 2026-12-22, те же, что в enterprise/Dockerfile):
# тег и digest меняются вместе.
FROM golang:1.27.5-alpine3.24@sha256:73ccbb50bd7aee45389a12248d61e76f144a841429551fd6208201b535b09868 AS engine
WORKDIR /src
COPY engine/ ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /tmp/capacitylab-engine ./cmd/capacitylab-engine \
  && /tmp/capacitylab-engine version

FROM alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f
RUN apk add --no-cache curl ca-certificates su-exec
COPY --from=engine /tmp/capacitylab-engine /usr/bin/capacitylab-engine
COPY entrypoint.sh entrypoint-root.sh /
RUN chmod 0555 /entrypoint.sh /entrypoint-root.sh
# Стартует от root только ради лимитов и sysctl, права сбрасываются до 1000:1000 до чтения задания.
ENTRYPOINT ["/entrypoint-root.sh"]
