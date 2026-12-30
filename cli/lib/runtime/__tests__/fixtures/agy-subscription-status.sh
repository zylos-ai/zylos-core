#!/bin/sh
[ "$1" = --gemini_dir ] && [ "$3" = login ] && [ "$4" = --status ] || exit 2
printf 'status\n' >> "$AGY_FIXTURE_LOG"
if [ "$AGY_FIXTURE_STATUS" = mismatch ]; then
  printf 'Signed in as other@example.test\n'
fi
