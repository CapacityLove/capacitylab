// То, что известно только при исполнении: условие, свой модуль, WebSocket, цикл по ответу.
import http from "k6/http"
import ws from "k6/ws"
import { sleep } from "k6"
import { sign } from "./lib/sign.js"

export default function () {
  http.get("https://shop.example.com/catalog")
  if (__ITER % 2) {
    http.get("https://shop.example.com/old")
  }
  const signature = sign("payload")
  http.get("https://shop.example.com/api/products", { headers: { "X-Signature": signature } })
  ws.connect("wss://shop.example.com/live", null, function (socket) {
    socket.on("open", () => socket.send("hello"))
  })
  const list = http.get("https://shop.example.com/api/products")
  for (const item of list.json("items")) {
    http.get(`https://shop.example.com/api/products/${item.id}`)
  }
  sleep(1)
}
