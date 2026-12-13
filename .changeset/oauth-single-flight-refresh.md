---
"@adaptivemcp/thin-client": patch
---

Concurrent calls share one OAuth refresh instead of rotating the grant twice.

Two calls that found the token inside the five-minute refresh buffer each POSTed the same refresh token. With refresh-token rotation the server accepts one and rejects the other (`invalid_grant`), so one call failed even though a fresh token existed by then:

```
refresh requests: 2
results: ok | rejected: No valid OAuth token for server: srv. Please authenticate first.
```

`refreshToken` now keeps one in-flight promise per server, joined by every caller that needs it and cleared when it settles, so a later expiry refreshes again rather than returning the finished promise.
