# CI/CD

GitHub Actions tests every pull request, deploys it to a preview, and merges it when everything passes. Each merge to `main` then goes to production, and production rolls back on its own if the live site fails its smoke test.

## What runs

**On a pull request** ([ci.yml](../.github/workflows/ci.yml))

| Check | What it does | Needs secrets |
|---|---|---|
| `Lint, types, unit tests, build` | `npm run lint`, `npm run typecheck`, `npm test` (vitest), `npm run build` | no |
| `Supabase migrations apply` | Applies every `supabase/migrations/*.sql` to an empty Postgres twice ([script](../scripts/check-migrations.sh)), so a broken or non-re-runnable migration fails here and not in the Supabase SQL editor | no |
| `Dependency review` | Blocks PRs that add a package with a high-severity advisory | no |
| `Secret scan` | gitleaks over the branch's commits (Gemini, Twilio, Supabase keys…) | no |
| `CodeQL` | Static security analysis ([codeql.yml](../.github/workflows/codeql.yml)), also weekly | no |
| `Deploy preview` | `vercel build` + `vercel deploy` with Vercel's Preview env vars, and comments the URL on the PR | yes |
| `End-to-end tests` | Playwright ([e2e/](../e2e)) against the preview URL. The report is uploaded when it fails | yes |
| `Lighthouse` | Scores `/`, `/pricing`, `/insights` on the preview and comments them on the PR ([budgets](../lighthouserc.json)) | yes |
| `Enable auto-merge` | Turns on squash auto-merge, but only once `main` has required checks and `AUTOMERGE_TOKEN` is set. Label a PR `no-automerge` to merge it by hand | yes |

PRs from forks get only the checks that need no secrets.

**On a push to `main`** ([deploy-prod.yml](../.github/workflows/deploy-prod.yml))

1. The same checks again.
2. Build with Production env vars, deploy with `--skip-domain` (built but not live yet).
3. Run the `@smoke` tests against that deployment's own URL. If they fail, production is untouched.
4. `vercel promote` it to the production domain.
5. Run `@smoke` against `PRODUCTION_URL`. If that fails, `vercel rollback` to the deployment that was live before, and open an issue.

You can also start it by hand from the Actions tab. Its `force_smoke_failure` input is a drill that checks the rollback still works.

## One-time setup

### Vercel
1. Link the project locally: `npx vercel link`, then read `orgId` and `projectId` from `.vercel/project.json`.
2. Git auto-deploys are off in [vercel.json](../vercel.json) (`git.deploymentEnabled: false`), since Actions does the deploying.
3. Create a token at vercel.com/account/tokens.
4. Environment variables: put the real keys (Supabase, Gemini, Twilio, Telegram, `CRON_SECRET`, `PRIVACY_CONTACT_EMAIL`) under **Production** only. Under **Preview**, set only `SESSION_SECRET` (a different random string from production). With no Supabase vars, previews run on the in-memory demo store and never touch real shop data.
5. Deployment Protection: either turn it off for previews, or turn on "Protection Bypass for Automation" and save its secret as `VERCEL_AUTOMATION_BYPASS_SECRET` below. Lighthouse can't send the bypass header, so with protection on it scores the Vercel login page. Turn protection off for previews if you want useful Lighthouse numbers.

### GitHub (Settings of the repo)
- **Secrets → Actions**: `VERCEL_TOKEN`, `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID`, and optionally `VERCEL_AUTOMATION_BYPASS_SECRET`.
- **`AUTOMERGE_TOKEN`** (secret): a fine-grained personal access token for this repo with *Contents: read and write* and *Pull requests: read and write*. Auto-merge needs it because a merge made with the built-in `GITHUB_TOKEN` doesn't start other workflows, so production would never deploy. Without it, auto-merge stays off and you merge by hand (that merge does trigger the deploy). Add `GITLEAKS_LICENSE` only if the repo moves to an organization (a free key from gitleaks.io).
- **Variables → Actions**: `PRODUCTION_URL`, e.g. `https://dukaan-saathi.vercel.app` (no trailing slash).
- **Environments**: create `preview` and `production`. Add yourself as a required reviewer on `production` if you want to approve each prod deploy.
- **Code security → Dependency graph**: turn it on. `Dependency review` fails without it.
- **General → Pull Requests**: tick "Allow auto-merge" (and "Automatically delete head branches").
- **Rules → Rulesets** (or Branch protection) on `main`: require a pull request; require these status checks: `checks / Lint, types, unit tests, build`, `checks / Supabase migrations apply`, `Dependency review`, `Secret scan`, `CodeQL`, `End-to-end tests`; require branches to be up to date; block force pushes. Add `Lighthouse` as required once its scores are steady. A check only appears in the picker after it has run once, so open a first PR before setting this up.

## Running things locally

```bash
npm run e2e                                   # starts the dev server, runs all Playwright tests
npx playwright test --grep @smoke             # just the read-only smoke tests
BASE_URL=https://<preview>.vercel.app npm run e2e   # against a deployment
DATABASE_URL=postgres://… ./scripts/check-migrations.sh   # needs psql and an empty database
```

## Writing tests

- `tests/` holds vitest unit tests, and `e2e/` holds Playwright tests. They are kept apart so neither runner picks up the other's files.
- Tag a test `@smoke` only if it is read-only, because smoke tests run against production. Opening a demo shop is fine. Signing up or changing stock is not.
- On previews, every serverless instance has its own in-memory store. A test that writes in one request and reads in the next can land on a different instance and fail. Keep each write-then-check inside one request, or test it in vitest instead.
- Migrations still need to be run by hand in the Supabase SQL editor. CI only checks that they apply.
