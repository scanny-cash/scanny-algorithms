# Scanny Algorithms (Source-Available)

Publicly scrutinizable scoring, risk-gating, exit-policy, settlement-verification, ML training, and caller reward attribution algorithms for [Scanny](https://scanny.cash).

This repository is published under the **[Functional Source License, Version 1.1, MIT Future License (`FSL-1.1-MIT`)](LICENSE)** so the community, callers, and security researchers can inspect and audit the exact math, risk checks, and ML leakage guards—without granting competing commercial use. Operational infrastructure, runtime secrets, wallet keys, deployment manifests, and trained model weights remain strictly private.

For the MIT-licensed scanner bots, dashboard, and read-only analytics API, see [`scanny-cash/scanny`](https://github.com/scanny-cash/scanny).

## What is published here for scrutiny

| Path | Purpose |
| :--- | :--- |
| [`src/picker/`](src/picker) | Deterministic risk gates (`gates.ts`), scoring & sizing policy (`policy.ts`), model scoring interface (`model.ts`), and semantic evaluation (`jevScorer.ts`) |
| [`src/execution/`](src/execution) | Stop-loss and trailing-stop exit ladder (`exitPolicy.ts`), exit model interface (`exitModel.ts`), paper simulator (`paper.ts`, `paperQuoteMonitor.ts`), Pump.fun instruction verification (`pumpPortal.ts`), swap routing (`swapRouter.ts`), and on-chain payer balance settlement (`settlement.ts`) |
| [`ml/`](ml) | Leakage-guarded feature engineering (`features.py`), chronological 24h-embargo entry training (`train.py`), exit-timing training (`exit_train.py`), caller reward attribution & suspension/recovery math (`rewards.py`), and authenticated inference server (`serve.py`) |

## Verify locally

### TypeScript checks & unit tests

Requires Node.js 24+:

```sh
npm ci
npm run typecheck
npm test
npm run build
```

### Python ML & reward tests

Requires Python 3.12:

```sh
python -m pip install -e 'ml[dev]'
pytest -q ml/tests
ruff check ml
```

## Security

Please report vulnerabilities privately through [GitHub Security Advisories](https://github.com/scanny-cash/scanny-algorithms/security/advisories/new). See [SECURITY.md](SECURITY.md) for scope and security boundaries.

## License

Licensed under **FSL-1.1-MIT** (Functional Source License, Version 1.1, MIT Future License). See [LICENSE](LICENSE) for full terms. You may read, audit, test, and use this code for non-competing Permitted Purposes; competing commercial use is prohibited until two years after each release, when that release converts to MIT.
