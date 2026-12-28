#!/bin/bash
# все шаги включены, тела и параметры на проводе проверяет ajv по схеме из описания; 1 и 4 потока
. "$(dirname "$0")/env.sh"; need ajv/node_modules/ajv; P=18975; F=$SAMPLES/openapi/shop-3.1.json
load "$F"; sed -i '/x-capacitylab-load:$/{N;/disabled:/d}' "$W/LOAD/scenario.arazzo.yaml"
for t in 1 4; do LOADGEN_THREADS=$t blood "$W/LOAD" $P "$W/log" --smoke; NODE_PATH=$TOOLS/ajv/node_modules node "$KIT/openapi-check.cjs" "$F" "$W/log" "потоков $t" || bad=1; done; exit $bad
