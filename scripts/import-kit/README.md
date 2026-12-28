# The import against the real programs

Every sample in `cli/test/import/samples` is played twice: by the real program (curl, Newman, k6, Artillery, JMeter) and by
the engine from the imported `LOAD/`. A local target writes down the requests and the kit compares them: method, address,
headers, body, order, and the number of iterations. A difference is exit code 1.

`links.sh` imports the recording of one session and plays it in a new one, `auth.sh` checks digest and JWT sign-in,
`visit.sh` checks hosts, environments, OAuth 2 and gRPC, `log-quick.sh` checks a load profile taken from an access log.

It needs [blood-loadgen](https://github.com/CapacityLove/blood-loadgen), Bun, Node.js, Python 3 and curl, and to install the
programs also npm, Go, Java and Maven.

```bash
bun install
scripts/import-kit/tools.sh                              # once: pinned programs into ~/.cache/import-kit, or $TOOLS
scripts/import-kit/all.sh ../blood-loadgen/loadgen       # everything; a second argument filters: 'postman|k6'
ENGINE=$(realpath ../blood-loadgen/loadgen) scripts/import-kit/k6.sh 02-users   # one program, one sample
```

`V=1` prints the report of the import. A program that is not installed is skipped, and `all.sh` says so. The output is in
Russian: «прошла» is passed, «УПАЛА» failed, «ПРОПУЩЕНА» skipped.
