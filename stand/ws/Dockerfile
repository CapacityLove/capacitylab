FROM alpine:3.22
RUN apk add --no-cache ca-certificates
COPY ws-stand /server
EXPOSE 8080
ENTRYPOINT ["/server"]
