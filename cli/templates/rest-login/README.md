---
capacitylab: "load-folder/1"
application: "{{app}}"
arazzo: "scenario.arazzo.yaml"
openapi:
  kind: "none"
secrets:
  - LOGIN_PASSWORD
---

Log in, then read the orders with the token of that login. The password of the test user is the
secret LOGIN_PASSWORD, supplied at run time.
