# company-logo

Authenticated, same-origin cached favicon proxy (`GET /api/company-logo?domain=<host>`) for OKF Company records in Knowledge & Memory.

- Validates public hostnames strictly and never fetches arbitrary domains directly (only queries Google's public favicon cache with redirect-host pinning, 2.5s timeout, raster-only MIME allowlist, and 128 KB size cap).
- Honors `meetingsOnly()` and `TINA_DISABLE_EXTERNAL_LOGOS=1` for VPC / air-gapped deployments; returns `404` cleanly on miss so `<CompanyLogo>` falls back to its square monogram without layout shift.
