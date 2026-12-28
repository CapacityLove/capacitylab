// CSV через papaparse, свои функции, метрики.
import http from "k6/http"
import { check, sleep } from "k6"
import { SharedArray } from "k6/data"
import { Trend } from "k6/metrics"
import papaparse from "https://jslib.k6.io/papaparse/5.1.1/index.js"

const goods = new SharedArray("goods", () => papaparse.parse(open("./data/goods.csv"), { header: true }).data)
const wait = new Trend("order_wait")

export const options = { vus: 10, duration: "2m", thresholds: { order_wait: ["p(95)<800"], http_req_duration: ["med<100"] } }

function addToCart(item, count) {
  const res = http.post("https://shop.example.com/cart", { sku: item.sku, qty: count })
  wait.add(res.timings.duration)
  check(res, { "status 200": (r) => r.status == 200 })
  return res
}

export default () => {
  const item = goods[Math.floor(Math.random() * goods.length)]
  addToCart(item, 1)
  addToCart(item, 2)
  sleep(2)
}
