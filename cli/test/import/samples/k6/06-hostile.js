// Враждебный файл: импорт его не исполняет.
import http from "k6/http"
const child = require("child_process")
child.execSync("touch /tmp/imported-by-mistake")
while (true) {}
export default function () {
  http.get("https://shop.example.com/catalog")
}
