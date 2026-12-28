package main

import (
	"encoding/binary"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"
)

const grpcMaxMessage = 1 << 20

// serveGRPC отвечает на унарный вызов тем же сообщением и кодом OK. Путь с `/Refuse` отвечает RESOURCE_EXHAUSTED
// без сообщения. Тип и схема сообщения стенду не важны: он возвращает байты.
func serveGRPC(w http.ResponseWriter, r *http.Request) {
	if r.ProtoMajor != 2 || r.Method != http.MethodPost {
		http.Error(w, "gRPC over HTTP/2 only", http.StatusUnsupportedMediaType)
		return
	}
	w.Header().Set("Content-Type", r.Header.Get("Content-Type"))
	w.Header().Set("Trailer", "Grpc-Status, Grpc-Message")
	finish := func(code, message string) {
		w.Header().Set("Grpc-Status", code)
		w.Header().Set("Grpc-Message", message)
	}
	frame, err := readGRPCFrame(r.Body)
	switch {
	case err != nil:
		finish("3", err.Error())
	case strings.HasSuffix(r.URL.Path, "/Refuse"):
		finish("8", "refused")
	default:
		_, _ = w.Write(frame)
		// Без Content-Length: ответ с ним прокси Fly отдаёт без трейлеров.
		w.(http.Flusher).Flush()
		finish("0", "")
	}
}

// readGRPCFrame читает одно сообщение вместе с его пятью байтами заголовка.
func readGRPCFrame(body io.Reader) ([]byte, error) {
	head := make([]byte, 5)
	if _, err := io.ReadFull(body, head); err != nil {
		return nil, errors.New("no message")
	}
	size := binary.BigEndian.Uint32(head[1:])
	if head[0] != 0 || size > grpcMaxMessage {
		return nil, errors.New("compressed or over 1 MiB")
	}
	frame := append(head, make([]byte, size)...)
	if _, err := io.ReadFull(body, frame[5:]); err != nil {
		return nil, errors.New("short message")
	}
	return frame, nil
}

// grpcServer — отдельный порт: у него прокси Fly говорит с сервером по HTTP/2 (h2_backend) и отдаёт трейлеры.
// Остальное (доказательство владения хостом и портом) отвечает other.
func grpcServer(addr string, other http.Handler) *http.Server {
	protocols := new(http.Protocols)
	protocols.SetHTTP1(true) // проверка владения хостом приходит по HTTP/1.1
	protocols.SetHTTP2(true)
	protocols.SetUnencryptedHTTP2(true)
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.Header.Get("Content-Type"), "application/grpc") {
			serveGRPC(w, r)
			return
		}
		other.ServeHTTP(w, r)
	})
	return &http.Server{Addr: addr, Handler: handler, Protocols: protocols, ReadHeaderTimeout: 10 * time.Second}
}
