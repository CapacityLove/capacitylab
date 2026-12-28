---
capacitylab: "load-folder/1"
application: "{{app}}"
arazzo: "scenario.arazzo.yaml"
openapi:
  kind: "none"
secrets: []
---

A purchase in the training shop demo.capacitylab.dev: any key may load it without a proof, up to
20 iterations/s for 2 minutes, one run of an account at a time. Its checkout serves about 12
orders/s; `run ./LOAD --profile find` finds that. The shop has no real accounts, mail or payments.
