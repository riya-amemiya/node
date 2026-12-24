#!/bin/sh
set -eux

make -j4 pgo-profile NINJA_ARGS="-j4 node" PGO_CONFIG_FLAGS="--ninja $CONFIG_FLAGS"
rm -rf out/Release
./configure --ninja --enable-thin-lto --enable-pgo-use $CONFIG_FLAGS
make -j4 NINJA_ARGS="-j4 node"
