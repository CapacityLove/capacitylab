package main

import (
	"log"
	"net/http"
	"strings"
	"time"
)

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	path := r.URL.Path
	switch {
	case path == "/healthz" || path == "/ready":
		s.handleHealth(w, r)
	case path == "/.well-known/capacitylab-verify.txt":
		s.handleProof(w, r)
	case path == "/__control":
		s.handleControl(w, r)
	case path == "/__reset":
		s.handleReset(w, r)
	case path == "/__status":
		s.handleStatus(w, r)
	case path == "/api/work" || path == "/api/ok" || path == "/api/phases":
		s.handleWork(w, r)
	case path == "/api/cache":
		s.handleCache(w, r)
	case path == "/api/payload":
		s.handlePayload(w, r)
	case path == "/v1/chat/completions":
		s.handleOpenAI(w, r)
	case path == "/api/chat":
		s.handleOllama(w, r)
	case path == "/generic/stream":
		s.handleGenericStream(w, r)
	case path == "/api/v1/public/embed/init":
		s.handleDograhInit(w, r)
	case strings.HasPrefix(path, "/api/v1/public/embed/chat/"):
		rest := strings.TrimPrefix(path, "/api/v1/public/embed/chat/")
		token, ok := strings.CutSuffix(rest, "/messages/stream")
		if !ok || token == "" || strings.Contains(token, "/") {
			http.NotFound(w, r)
			return
		}
		s.handleDograhChat(w, r, token)
	case path == "/api/events/stream":
		s.handleEventsStream(w, r)
	case path == "/mcp/sse":
		s.handleMCPSSE(w, r)
	case strings.HasPrefix(path, "/mcp/messages/"):
		session := strings.TrimPrefix(path, "/mcp/messages/")
		if session == "" || strings.Contains(session, "/") {
			http.NotFound(w, r)
			return
		}
		s.handleMCPMessage(w, r, session)
	default:
		http.NotFound(w, r)
	}
}

func main() {
	cfg, err := ConfigFromEnv()
	if err != nil {
		log.Fatal(err)
	}
	srv := NewServer(cfg)
	server := &http.Server{
		Addr:              cfg.ListenAddr,
		Handler:           srv,
		ReadHeaderTimeout: 10 * time.Second,
	}
	log.Printf("synthetic stand listening on %s", cfg.ListenAddr)
	if err := server.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Fatal(err)
	}
}
