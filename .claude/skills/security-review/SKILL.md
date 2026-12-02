---
name: security-review
description: Security checklist for code that handles secrets, user input, queries, authentication, files, payments or third-party packages. Use when adding an endpoint, a form, a query, a login or an upload, and before shipping.
---

# Security review

Work through each section that applies to the change. Anything marked CRITICAL is fixed before continuing.

## 1. Secrets Management
- Keys, passwords and tokens come from environment variables or a secret manager, never from source or history.
- A secret that may have been exposed is rotated, not just deleted.
- Logs, error messages and URLs never contain a secret.

## 2. Input Validation
- Validate every input on the server: type, length, range and format, with an allowlist where possible.
- Reject unexpected fields. Never trust the client, headers or file names.
- Check file uploads for size, type and name; store them outside the web root.

## 3. SQL Injection Prevention
- Use parameterised queries or an ORM's bound parameters. Never build SQL by joining strings with user input.
- The same applies to shell commands, LDAP, NoSQL operators and template engines.

## 4. Authentication & Authorization
- Check authorization on the server for every request, on the object being accessed, not only at login.
- Hash passwords with a slow, salted algorithm. Sessions expire; cookies are `HttpOnly`, `Secure` and `SameSite`.
- Sign-in is throttled, and responses do not reveal whether an account exists.

## 5. XSS Prevention
- Encode output for its context (HTML, attribute, URL, script). Prefer frameworks that escape by default.
- Never insert user input with `innerHTML` or the equivalent; sanitise HTML you must accept.
- Set a Content-Security-Policy.

## 6. CSRF Protection
- State-changing requests need a CSRF token, or a `SameSite` cookie plus an origin check.
- Never change state on a GET request.

## 7. Rate Limiting
- Limit sign-in, password reset, sign-up, email sending and any expensive endpoint, per account and per address.
- Return 429 with a retry hint; log repeated hits.

## 8. Sensitive Data Exposure
- Error responses are generic; details go to the server log.
- No secrets, tokens or personal data in logs. Encrypt sensitive data in transit (HTTPS only) and at rest.
- Return only the fields a caller needs.

## 9. CORS and Security Headers
- CORS uses an explicit allowlist of origins, never `*` with credentials.
- Set `Strict-Transport-Security`, `X-Content-Type-Options`, a frame policy and a referrer policy.

## 10. Dependency Security
- Commit the lockfile, install from it (`npm ci`), and audit for known vulnerabilities in CI.
- Add a package deliberately: check who maintains it and what it pulls in. No install scripts from unknown packages.

## Pre-Deployment Security Checklist
- [ ] No secrets in source or history (run `node .claude/harness/bin/scan-secrets.js`).
- [ ] Inputs validated on the server; queries parameterised; output encoded.
- [ ] Authorization checked per request; sessions expire; sign-in throttled.
- [ ] CSRF protection, CORS allowlist and security headers in place.
- [ ] Errors generic; logs free of secrets and personal data.
- [ ] Dependencies locked and free of known vulnerabilities.

## Anti-Patterns to Avoid
- Checking permissions only in the user interface.
- Catching an error and returning its message to the caller.
- Disabling a check (TLS verification, a lint rule, a test) to make something work.
- Rolling your own cryptography.
