// Обычный сценарий магазина: вход, каталог, заказ. Нагрузка и пороги в options.
import http from "k6/http"
import { check, fail, group, sleep } from "k6"
import { uuidv4, randomIntBetween } from "https://jslib.k6.io/k6-utils/1.4.0/index.js"

export const options = {
  scenarios: {
    checkout: {
      executor: "ramping-arrival-rate",
      startRate: 5,
      timeUnit: "1s",
      preAllocatedVUs: 50,
      maxVUs: 200,
      stages: [
        { duration: "1m", target: 20 },
        { duration: "3m", target: 20 },
        { duration: "30s", target: 0 },
      ],
    },
  },
  thresholds: {
    http_req_duration: ["p(95)<500", "avg<200"],
    http_req_failed: [{ threshold: "rate<0.01", abortOnFail: true, delayAbortEval: "10s" }],
    checks: ["rate>0.99"],
  },
  tags: { team: "shop" },
}

const BASE = __ENV.BASE_URL || "https://shop.example.com"
const params = { headers: { "Content-Type": "application/json", "X-Client": "k6" } }

export default function () {
  const login = http.post(
    `${BASE}/api/login`,
    JSON.stringify({ email: `user${__VU}@example.com`, password: "S3cret-pass-01" }),
    params,
  )
  check(login, {
    "logged in": (r) => r.status === 200,
    "has token": (r) => r.json("token") !== undefined,
  })
  const token = login.json("token")
  const auth = { headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, tags: { name: "create order" } }

  group("catalog", () => {
    const list = http.get(`${BASE}/api/products?page=1&sort=price`)
    check(list, { "catalog is fast": (r) => r.timings.duration < 300 })
    sleep(randomIntBetween(1, 3))
    http.get(`${BASE}/api/products/${list.json().items[0].id}`, { tags: { name: "product" } })
  })

  const order = http.post(`${BASE}/api/orders`, JSON.stringify({ sku: "kettle-17", qty: 2, ref: uuidv4() }), auth)
  if (!check(order, { created: (r) => r.status === 201 && r.json("status") === "new" })) {
    fail("no order")
  }
  sleep(Math.random() * 2 + 1)
}
