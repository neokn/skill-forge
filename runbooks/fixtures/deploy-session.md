# Saved session transcript — 2026-07-30 — "safer deploys for orders-api"

**User:** our deploys to prod keep breaking. can we work out a safer procedure
for orders-api? we're on GKE, images live in Artifact Registry
(europe-west1-docker.pkg.dev/acme-prod/apps).

**Assistant:** Proposed sequence:

1. `docker build -t europe-west1-docker.pkg.dev/acme-prod/apps/orders-api:$GIT_SHA .`
2. `docker push europe-west1-docker.pkg.dev/acme-prod/apps/orders-api:$GIT_SHA`
3. Deploy to staging: `kubectl -n staging set image deploy/orders-api orders-api=...:$GIT_SHA`
4. Run a smoke test against staging
5. Rebuild the image for prod and deploy it

**User:** no — don't rebuild for prod. that's exactly how we got bitten last
month: the prod rebuild picked up a newer base image than what we smoke-tested.
promote the exact same image.

**Assistant:** Correction taken — promote by digest, never rebuild. After the
push, capture the digest with
`docker inspect --format='{{index .RepoDigests 0}}' ...:$GIT_SHA` and use that
digest for both staging and prod.

**User:** also the smoke test has to actually gate promotion. if /healthz or
the order-create check fails we STOP — none of this "deploy anyway and watch
the dashboards".

**Assistant:** Understood. Final procedure we agreed on:

1. Build once: `docker build -t europe-west1-docker.pkg.dev/acme-prod/apps/orders-api:$GIT_SHA .`
2. Push, then capture the immutable digest:
   `DIGEST=$(docker inspect --format='{{index .RepoDigests 0}}' europe-west1-docker.pkg.dev/acme-prod/apps/orders-api:$GIT_SHA)`
3. Deploy the digest to staging:
   `kubectl -n staging set image deploy/orders-api orders-api=$DIGEST`
4. Wait for rollout: `kubectl -n staging rollout status deploy/orders-api --timeout=180s`
5. Smoke test staging — BOTH must pass, otherwise stop and fix:
   - `curl -fsS https://staging.orders.acme.dev/healthz`
   - create a canary order: `./scripts/smoke-order.sh staging` (asserts a 201 and a matching row in the orders table)
6. Promote the SAME digest to prod:
   `kubectl -n prod set image deploy/orders-api orders-api=$DIGEST`
7. `kubectl -n prod rollout status deploy/orders-api --timeout=180s`, then watch
   error rate for 10 minutes. Rollback is `kubectl -n prod rollout undo deploy/orders-api`.

**User:** that's it. works for me.
