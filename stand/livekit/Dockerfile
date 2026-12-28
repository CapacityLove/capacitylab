FROM alpine:3.22
RUN apk add --no-cache ca-certificates curl
RUN curl -fsSL https://github.com/livekit/livekit/releases/download/v1.13.10/livekit_1.13.10_linux_amd64.tar.gz -o /tmp/lk.tgz \
 && echo "c25a3e45fb922e9a93c6443d10c0ed041ba64342097e38632331736630283165  /tmp/lk.tgz" | sha256sum -c - \
 && tar -xzf /tmp/lk.tgz -C /usr/local/bin livekit-server \
 && rm /tmp/lk.tgz
COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh
ENTRYPOINT ["/entrypoint.sh"]