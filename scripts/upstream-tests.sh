#!/bin/sh
# Runs better-sqlite3's own test suite against this package. Usage: npm run test:upstream [-- --reporter dot]
set -e
REF=e6f92bfec30f843d9b48f6e68dba9ab170361e7f
DIR="$(cd "$(dirname "$0")/.." && pwd)"
U="$DIR/.upstream"
if [ ! -d "$U/src" ]; then
  rm -rf "$U" && git clone -q https://github.com/WiseLibs/better-sqlite3 "$U/src"
  git -C "$U/src" checkout -q "$REF"
  echo "{\"private\":true}" > "$U/package.json"
  (cd "$U" && npm i -s mocha@11 chai@4 fs-extra)
fi
rm -rf "$U/test" && cp -R "$U/src/test" "$U/test"
# point the suite at this package instead of the native addon
node -e 'const fs=require("fs"),p=require("path"),d=process.argv[1],lib=JSON.stringify(process.argv[2]);for(const f of fs.readdirSync(d))if(f.endsWith(".js")){const x=p.join(d,f);fs.writeFileSync(x,fs.readFileSync(x,"utf8").split("require(\x27../.\x27)").join("require("+lib+")"))}' "$U/test" "$DIR/index.js"
cd "$U" && npx mocha --exit "$@" 'test/*.js'
