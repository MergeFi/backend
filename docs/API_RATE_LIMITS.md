# API rate limits

The API registers four named throttlers in `src/app.module.ts`:

| Throttler | Window | App default limit |
| --- | --- | --- |
| `default` | 60 seconds | 120 requests |
| `short` | 1 second | 20 requests |
| `medium` | 60 seconds | 120 requests |
| `long` | 1 hour | 5000 requests |

`ThrottlerGuard` checks every request against all four throttlers. A route with
no override is therefore limited by each of them. A `@Throttle` decorator on a
route replaces only the named throttler it names. The other throttlers keep
their app defaults, so the effective limit of a route is the strictest of them.

## Per-route overrides

| Route | Override |
| --- | --- |
| `GET /api/auth/github` | `short`: 3 per second |
| `GET /api/auth/github/callback` | `medium`: 20 per minute |
| `POST /api/auth/handoff`, `POST /api/auth/exchange` | `medium`: 10 per minute |
| `POST /api/bounties` | `short`: 1 per second |
| `GET /api/bounties` | `long`: 1000 per hour |
| `GET /api/bounties/:id` | `default`: 120 per minute |
| `POST /api/bounties/:id/fund`, `/claim`, `/refund` | `short`: 1 per second |
| `POST /api/escrow/:id/release`, `/refund` | `short`: 1 per second |
| `POST /api/github/sync/:owner/:repo` | `short`: 1 per second |
| `POST /api/reputation/:userId/recompute` | `long`: 10 per hour |
| `GET /api/maintenance-pools` | `long`: 1000 per hour |
| `GET /api/maintenance-pools/:id` | `default`: 120 per minute |
| `POST /api/maintenance-pools/:id/assign-reward` | `short`: 1 per second |
| `GET /api/milestones` | `long`: 1000 per hour |
| `GET /api/milestones/:id` | `default`: 120 per minute |
| `POST /api/milestones/:id/fund` | `short`: 1 per second |

Routes not listed use the app defaults above.

## When you are rate limited

A limited request gets HTTP `429`. The response includes a `Retry-After` header
in seconds and a JSON `message`. Wait for `Retry-After` before retrying.

When you change a limit in `src/app.module.ts` or in a controller, update this
table in the same pull request.
