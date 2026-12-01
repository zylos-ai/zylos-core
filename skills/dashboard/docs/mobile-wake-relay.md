# Mobile Wake Relay Protocol

A client registers its push token and HTTPS relay with
[Dashboard](api.md#mobile-push-targets). The Zylos App uses
`https://push.zylos.ai/v1/wake`. Other clients can register a relay for their own
Firebase project.

After Dashboard accepts an outbound agent reply, it groups tokens with active
logins by their registered relay URL. System notices, controls, inbound user
messages and traffic on other channels do not trigger a wake. Logouts, idle or
absolute session expiry, and a password reset all make the associated targets
ineligible for the next wake. Dashboard removes those entries when selecting
targets for a reply.

Dashboard sends an HTTPS POST to each registered relay. Each request contains
at most 100 tokens and has a three-second deadline, including the response
body. Dashboard does not follow redirects.

```http
POST /v1/wake HTTP/1.1
Content-Type: application/json

{"tokens":["example-token","another-token"]}
```

The request includes only the tokens. The relay sends a wake signal and the
client checks Dashboard for new replies.

Return HTTP 200 with a JSON object containing an `invalid` array of strings.
Include only tokens from that request that the push provider has reported as
permanently invalid. Return an empty array if there are none.

```http
HTTP/1.1 200 OK
Content-Type: application/json

{"invalid":["example-token"]}
```

Dashboard removes the reported tokens from that batch if their registrations
are still current. A timeout, connection error, other HTTP status or malformed
response leaves the registrations in place. Dashboard logs the failure once
per request and continues with the accepted reply.
