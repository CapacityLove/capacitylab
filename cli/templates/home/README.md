---
capacitylab: "load-folder/1"
application: "{{app}}"
arazzo: "scenario.arazzo.yaml"
openapi:
  kind: "none"
secrets: []
---

Load-test scenario for {{app}}.

Edit `scenario.arazzo.yaml` to describe your real user workflows (GET/POST, JSON bodies,
extracted tokens/IDs between steps, weights under `x-capacitylab-load.mix`).
