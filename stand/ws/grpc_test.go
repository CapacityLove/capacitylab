package main

import (
	"bytes"
	"io"
	"net"
	"net/http"
	"testing"
)

func TestGRPCEchoesAndRefuses(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	server := grpcServer("", http.NotFoundHandler())
	go func() { _ = server.Serve(listener) }()
	defer server.Close()
	protocols := new(http.Protocols)
	protocols.SetUnencryptedHTTP2(true)
	client := &http.Client{Transport: &http.Transport{Protocols: protocols}}
	frame := append([]byte{0, 0, 0, 0, 2}, "{}"...)
	for method, want := range map[string]struct {
		status string
		body   []byte
	}{"Echo": {"0", frame}, "Refuse": {"8", nil}} {
		res, err := client.Post("http://"+listener.Addr().String()+"/stand.Echo/"+method, "application/grpc+json", bytes.NewReader(frame))
		if err != nil {
			t.Fatal(err)
		}
		body, err := io.ReadAll(res.Body)
		res.Body.Close()
		if err != nil || !bytes.Equal(body, want.body) || res.Trailer.Get("Grpc-Status") != want.status {
			t.Fatalf("%s: body %q, status %q, err %v", method, body, res.Trailer.Get("Grpc-Status"), err)
		}
	}
}
