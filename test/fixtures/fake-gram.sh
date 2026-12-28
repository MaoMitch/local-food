#!/bin/sh
# Fake gram binary for tests. Appends one line to $GRAM_COUNTER (when set),
# then prints the fixture file at $GRAM_FIXTURE to stdout.
if [ -n "$GRAM_COUNTER" ]; then
  echo call >> "$GRAM_COUNTER"
fi
cat "$GRAM_FIXTURE"
