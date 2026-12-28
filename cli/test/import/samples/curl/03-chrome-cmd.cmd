curl ^"https://shop.example.com/api/cart/items?lang=ru^&page=2^" ^
  -H ^"accept: application/json^" ^
  -H ^"content-type: application/json^" ^
  -H ^"sec-ch-ua: ^\^"Chromium^\^";v=^\^"142^\^"^" ^
  --data-raw ^"^{^\^"sku^\^":^\^"kettle-17^\^",^\^"qty^\^":2,^\^"path^\^":^\^"C:^\\tmp^\^"^}^"
