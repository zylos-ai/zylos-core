#!/bin/sh
[ "$1" = --gemini_dir ] && [ "$3" = login ] || exit 2

case "$4" in
  --status)
    printf 'status%s%s\n' "${HTTPS_PROXY:+:$HTTPS_PROXY}" "${GEMINI_API_KEY:+:key}" >> "$AGY_FIXTURE_LOG"
    case "$AGY_FIXTURE_STATUS" in
      mismatch) printf 'Signed in as other@example.test (Google OAuth).\n' ;;
      match) printf 'Signed in as saved@example.test (Google OAuth).\n' ;;
    esac
    ;;
  --no-browser)
    printf 'login:%s\n' "$HTTPS_PROXY${GEMINI_API_KEY:+:key}" >> "$AGY_FIXTURE_LOG"
    printf '%s\n' 'https://accounts.google.com/o/oauth2/auth' 'Paste the authorization code (or full callback URL) and press Enter:'
    read -r code
    ;;
  *) exit 2 ;;
esac
