# Opener lab (spike)

An automated experimentation engine that searches for the system prompt that
writes the best cold-email opening lines for Shopify founders: genuine,
natural, and personal to the one store.

Status: planned (see plan.md). Nothing is implemented yet.

## Inputs

- **Shopify product data:** the store's public catalog (`/products.json`).
  `src/services/shoppingAudit/shopifyCatalog.js` already samples it.
- **Website page data:** pages scraped through Context.dev
  (`https://api.context.dev/v1/web/scrape`). `src/services/metaAds.js` shows
  the call shape.

Fetched inputs are cached under `server/tmp/opener-lab/cache/` so experiments
don't pay for the same scrape twice.

## Services

- **OpenAI LLMs:** generate openers, and propose and mutate system prompts.
- **OpenAI Decisions API:** judge openers with yes/no predicates
  (for example "reads as written by a person who looked at this store").
  `src/services/founderGrounding.js` has a working request and parser to copy.

## Keys

`keys.js` reads env vars first, then the `agency_settings` vault:

| Key | Env var | Vault |
|---|---|---|
| OpenAI | `OPENAI_API_KEY` (in `server/.secrets/.env`) | `openai_key` |
| Context.dev | `CONTEXT_DEV_API_KEY` (not set) | `context_dev_key`, set only for client 2's agency |

Client 2 (ESSENCE Retention) is the default. Check that both keys resolve
(this makes no paid calls):

```
npm run opener-lab:check
```

## Layout

```
src/spikes/opener-lab/
  README.md     this file
  plan.md       the research plan
  config.js     paths, endpoints, model placeholders
  keys.js       key resolution (env, then agency vault)
  check.js      confirms keys resolve
  prompts/      seed system prompts (committed)
  datasets/     domain lists to experiment on (committed)
server/tmp/opener-lab/
  cache/        fetched Shopify and Context.dev data
  runs/         one folder per experiment run
```

## Plan

See [plan.md](plan.md): data, evaluator calibration, the optimisation loop,
holdout validation and build order.
