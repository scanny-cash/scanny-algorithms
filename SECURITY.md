# Security Policy

## Reporting a Vulnerability

**Please do not open public GitHub issues for security vulnerabilities.**

Use GitHub's Private Vulnerability Reporting for this repository:

- [Report a vulnerability privately](https://github.com/scanny-cash/scanny-algorithms/security/advisories/new)

Include affected files, reproduction steps, and expected vs. actual security impact (for example, risk-gate bypasses, swap instruction verification flaws, settlement accounting errors, data-leakage flaws in ML splits, or reward attribution bugs).

## Security Boundaries

- This repository contains **source-available algorithm code only** under `FSL-1.1-MIT`.
- No private keys, production secrets, operational deployment configs, internal service URLs, or trained model weights are stored here.
- Automated CI checks reject tracked `.env*` files, private keys, SQLite databases, and model weight artifacts (`*.cbm`, `*.joblib`, `*.pkl`).

## Response Targets

- **Acknowledgment:** within 72 hours
- **Triage:** within 5 business days
- **Coordinated disclosure:** please allow reasonable time to ship and verify fixes before public disclosure
