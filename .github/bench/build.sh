#!/bin/sh
set -eux

if [ ! -f node.profdata ] && ! make -j4 pgo-profile NINJA_ARGS="-j4 node" PGO_CONFIG_FLAGS="--ninja $CONFIG_FLAGS"; then
  if [ "$(uname)" = Linux ]; then
    .github/bench/diagnose-training.sh
  fi
  exit 1
fi
rm -rf out/Release
./configure --ninja --enable-thin-lto --enable-pgo-use $CONFIG_FLAGS
make -j4 NINJA_ARGS="-j4 node"
