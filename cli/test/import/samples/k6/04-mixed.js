// Два сценария с одинаковым расписанием и пакет запросов.
import http from "k6/http"
import { sleep, check } from "k6"

const HOST = "https://shop.example.com"
const get = (path) => http.get(HOST + path)

export const options = {
  scenarios: {
    browse: { executor: "constant-arrival-rate", rate: 90, timeUnit: "1m", duration: "5m", preAllocatedVUs: 10, exec: "browse" },
    buy: { executor: "constant-arrival-rate", rate: 30, timeUnit: "1m", duration: "5m", preAllocatedVUs: 10, exec: "buy" },
  },
  thresholds: {
    "http_req_duration{scenario:buy}": [{ threshold: "p(99)<900", abortOnFail: true }],
    "http_req_duration{status:200}": ["p(95)<400"],
    "http_req_duration{name:cart}": [{ threshold: "p(95)<700", abortOnFail: true }],
  },
}

export function browse() {
  const [home, products] = [get("/catalog"), get("/api/products?page=2")]
  for (let i = 0; i < 2; i++) {
    http.get(`${HOST}/api/products/${i}`)
    sleep(0.5)
  }
}

export function buy() {
  const responses = http.batch([
    ["GET", `${HOST}/api/products/1`],
    ["GET", `${HOST}/api/products/2`, null, { headers: { "X-Client": "k6" } }],
  ])
  check(responses[0], { "is ok": (r) => r.status === 200 || r.status === 304 })
  http.post(`${HOST}/cart`, { sku: "kettle-17", qty: "1" }, { tags: { name: "cart" } })
}
