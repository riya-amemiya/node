#!/bin/sh
set -eux

./configure --ninja "$@"
make -j4
