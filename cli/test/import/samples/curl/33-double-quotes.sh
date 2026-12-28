curl "https://shop.example.com/dq" -H "X-Quote: \"a\" \\ \$5" --data-raw "{\"n\": \"line\\nnext\"}" -H "Content-Type: application/json"
