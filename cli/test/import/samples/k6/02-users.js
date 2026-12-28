// Данные из файла, setup и teardown, закрытая модель.
import http from "k6/http"
import { check, sleep } from "k6"
import { SharedArray } from "k6/data"
import exec from "k6/execution"

const users = new SharedArray("users", function () {
  return JSON.parse(open("./data/users.json"))
})

export const options = {
  stages: [
    { duration: "10s", target: 20 },
    { duration: "1m", target: 20 },
    { duration: "10s", target: 0 },
  ],
}

export function setup() {
  const res = http.post("https://shop.example.com/api/login", JSON.stringify({ email: "admin@example.com", password: __ENV.ADMIN_PASSWORD }), {
    headers: { "Content-Type": "application/json" },
  })
  return { token: res.json("token") }
}

export default function (data) {
  const user = users[exec.scenario.iterationInTest % users.length]
  http.post("https://shop.example.com/cart", { login: user.login, age: String(user.age) })
  const res = http.get("https://shop.example.com/api/orders", { headers: { Authorization: `Bearer ${data.token}` } })
  check(res, { "status is 200": (r) => r.status === 200, "has orders": (r) => r.body.includes("orders") })
  sleep(1)
}

export function teardown(data) {
  http.del("https://shop.example.com/api/orders/1001", null, { headers: { Authorization: `Bearer ${data.token}` } })
}
