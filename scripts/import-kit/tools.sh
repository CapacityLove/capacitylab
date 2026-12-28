#!/bin/bash
# Настоящие программы для сверки, закреплённые версии, в $TOOLS; что не поставилось — названо, остальное работает
set -u; TOOLS=${TOOLS:-$HOME/.cache/import-kit}; mkdir -p "$TOOLS"; cd "$TOOLS" || exit 2
npm_tool() { local dir=$1; shift; [ -d "$dir/node_modules" ] || { mkdir -p "$dir"; (cd "$dir" && npm init -y > /dev/null && PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm i --ignore-scripts --no-fund --no-audit "$@" > npm.log 2>&1); } && echo "есть $dir" || { rm -rf "$dir"; echo "НЕ ПОСТАВЛЕНО $dir"; }; }
npm_tool newman newman@6
npm_tool ajv ajv@8 ajv-formats@3
npm_tool artillery artillery@2 artillery-plugin-expect@2
[ -x k6 ] || GOBIN=$TOOLS go install go.k6.io/k6@v1.3.0; [ -x k6 ] && echo "есть k6" || echo "НЕ ПОСТАВЛЕНО k6"
if [ ! -e jmeter/bin/ApacheJMeter.jar ]; then
  V=5.6.3; mkdir -p jmeter/lib/ext jmeter/jars; cd jmeter || exit 2
  bom='<exclusions><exclusion><groupId>org.apache.jmeter</groupId><artifactId>bom</artifactId></exclusion></exclusions>'
  { echo '<project xmlns="http://maven.apache.org/POM/4.0.0"><modelVersion>4.0.0</modelVersion><groupId>x</groupId><artifactId>x</artifactId><version>1</version><dependencies>'
    for a in core http components java functions config; do echo "<dependency><groupId>org.apache.jmeter</groupId><artifactId>ApacheJMeter_$a</artifactId><version>$V</version>$bom</dependency>"; done; echo '</dependencies></project>'; } > pom.xml
  mvn -q dependency:copy-dependencies -DoutputDirectory=jars -DincludeScope=runtime > mvn.log 2>&1
  python3 -I -m zipfile -e jars/ApacheJMeter_config-$V.jar . && mv jars/ApacheJMeter_*.jar lib/ext/ && mv jars/ApacheJMeter-$V.jar bin/ApacheJMeter.jar && mv jars/*.jar lib/; cd ..
fi
[ -e jmeter/bin/ApacheJMeter.jar ] && echo "есть jmeter" || echo "НЕ ПОСТАВЛЕНО jmeter"
