// Учебный магазин demo.capacitylab.dev: каталог, вход с CSRF, корзина, оформление с узким местом 12 запр./с,
// медленный адрес, поток SSE и сокет. Всё состояние — на прогон (заголовок x-capacitylab-load-run-id): чужие
// корзины не видны, узкое место у каждого прогона своё. Почты, платежей и настоящих данных нет.
package main

import (
	"log"
	"net/http"
	"os"
	"time"
)

func main() {
	addr := os.Getenv("LISTEN_ADDR")
	if addr == "" {
		addr = "127.0.0.1:8080"
	}
	shop := newShop(time.Now)
	go shop.watch()
	server := &http.Server{
		Addr:              addr,
		Handler:           shop.handler(),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		IdleTimeout:       2 * time.Minute,
		MaxHeaderBytes:    16 << 10,
	}
	log.Printf("demo shop on %s", addr)
	log.Fatal(server.ListenAndServe())
}
