#!/bin/sh
set -ux

export LLVM_PROFILE_FILE=/dev/null PGO_TRAINING_DURATION=2000
node=out/Release/node
script=tools/pgo/pgo-json.js

sudo apt-get install -y gdb

run() {
  timeout 60 "$node" "$@" "$script"
  printf 'exit status %s with flags [%s]\n' "$?" "$*"
}

run
run --no-opt
run --no-opt --no-maglev
run --no-opt --no-maglev --no-sparkplug
run --jitless

"$node" --interpreted-frames-native-stack "$script" &
pid=$!
sleep 30
for _ in 1 2 3; do
  sudo gdb -p "$pid" -batch -ex 'thread 1' -ex 'bt 40' -ex 'x/12i $pc' -ex 'info registers'
  sleep 2
done
kill -9 "$pid"
