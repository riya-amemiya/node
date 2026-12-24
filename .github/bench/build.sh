#!/bin/sh
set -eux

./configure --ninja $CONFIG_FLAGS
make -j4
