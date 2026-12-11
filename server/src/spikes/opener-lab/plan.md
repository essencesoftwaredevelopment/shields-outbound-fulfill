# Opener lab: plan

## Goal

Find a system prompt that writes clearly better personalised cold-email
opening lines for Shopify founders than the current production prompt, within
the same single generation call.

The research spends extra inference (evaluation and optimisation) to find the
prompt. Production gains nothing new except the prompt itself.

**Deliverables**

1. The final optimised system prompt.
2. Baseline versus optimised results on held-out brands, scored automatically
   and reviewed blind by hand.
3. The full prompt iteration history.
4. Representative before-and-after examples.

**Out of scope:** live send tests, Decisions calls in production, multiple
generation calls or candidate selection in production, and new production
infrastructure.

## Baseline

The production baseline is `buildNewPrompt` in
`src/services/personalization/strategies/ecom.js`: `gpt-5-mini`, Shopify
products only, and a fixed structure ("I was taking a look at the {product}
and {observation}!"). Client 2 jobs in the last 60 days used it 20 times and
the older `gpt-5-nano` prompt 3 times.

The spike will export `buildNewPrompt` and `parseNewPromptResponse` from
`ecom.js` unchanged, so the baseline is the real code, not a copy.

**Consequence to accept up front:** production sends only product data today.
If the winning prompt depends on homepage or about-page content, shipping it
means production must also fetch that content through Context.dev for each
lead. The final report will show how much of the gain needs website content.
It will do that by also scoring the winning prompt with products only.

## 1. Data

**Sample.** 100 Shopify brands from client 2's lead bank (`companies`, where
`store_platform` is Shopify and Store Leads data is synced). Bias toward the
ideal customer profile (under $250k/month), drawn at random within it.

**Fetch once, cache, then freeze.**

- **Products:** the same `/products.json` sample production uses.
- **Website:** the homepage through Context.dev, plus the about or our-story
  page when the homepage links to one.

Each brand becomes one context bundle in `tmp/opener-lab/cache/<domain>.json`.
Every prompt sees exactly the same bundle.

**Information tiers.** Each brand is tagged `rich`, `medium` or `thin` by
product count, description length and whether an about page exists. Aim for
roughly a third of brands to be thin.

**Split by brand, stratified by tier.**

| Set | Brands | Used for |
|---|---|---|
| Optimisation | 70 | Calibration examples and the optimisation loop |
| Holdout | 30 | Final validation only. The optimiser never sees these brands. |

Brands that fail to fetch (password page, headless store, no products) are
replaced from the lead bank before the split, and the replacement rate is
recorded.

## 2. Output contract

Every candidate prompt returns `{ "opening_line": "string or null" }`. Code
rejects lines that aren't English, 8–30 words and at most two sentences, or
that have a greeting, sign-off or em dash; a rejected line counts as a fail. Factual grounding is
judged by the Decisions predicate against the source context. Prompts can
change anything else, but not this contract.

## 3. Evaluator

**Superseded: calibration now designs the evaluator (see Calibration below).**
The four predicates in this table were the starting point. Each returns a probability.

| Predicate | Sees | Statement |
|---|---|---|
| Genuine appreciation | line + brand name | The line reads like a sincere observation or appreciation a real person would send, not formulaic praise written to open a sales email. |
| Specific and meaningful | line + context bundle | The line refers to something distinctive about this business that would not fit most others in its category, and that is worth noticing rather than restating site copy. |
| Conversational naturalness | line only | The line uses plain, understated language a person would use in a one-to-one email, with no hype, corporate phrasing or elaborate wording. |
| Grounded and truthful | line + context bundle | Every claim in the line is supported by the supplied data. The line invents no personal experience, product use, relationship or founder motive. |

Originally a line passed when all four cleared their thresholds and the code
checks passed.

The request and response shape comes from `founderGrounding.js`
(`buildDecisionsRequest`, `parseDecisionsResponse`).

**Calibration set: about 50 lines, all from optimisation brands.**

| Source | Count | Why it's included |
|---|---|---|
| Historical production lines (`contacts.personalization_first_line`) | ~12 | What actually went out |
| Fresh baseline lines on the cached bundles | ~12 | The baseline the loop must beat |
| Lines from 2–3 rough seed prompts | ~13 | The kind of output the loop will produce |
| Deliberately poor lines | ~13 | Invented experiences ("my girlfriend…"), generic praise, marketing-copy paraphrase, overblown praise, a wrong fact |

**Round 2 (added after labelling).** All 50 lines in the first sheet failed, so
there were no positive examples to calibrate against. Five new prompts
(`prompts/v2-*.md`: founder story, deliberate decision, question, casual,
examples) were written from that feedback, and `calibration-round2.js` wrote 25
more lines from them: 5 per prompt, on optimisation brands the first sheet
didn't use. Calibration needs at least 10 pass labels across both sheets
before it runs.

**Round 3 (added after the reference examples).** The labeller supplied four
lines they consider good (`reference.json`). What those lines share is a
believable reason for being interested, written spontaneously, rather than a
comment on how a product looks. Five more prompts (`prompts/v3-*.md`: reason,
news, curious, shopper, examples) wrote 25 more lines (L76–L100). The prompts
never invite anecdotes, because the generator knows nothing about the sender.
The reference file also goes to the predicate reviser and to the optimiser.
Calibration may now restructure the predicates (2–4 predicates, at least one
that sees the store information), and the sentence limit is two, since two of
the reference lines are two sentences.

**Labelling.** You get a CSV with the brand, the line and a link to the cached
context. You mark pass or fail and add feedback where useful. Predicate scores
are hidden until labelling is done.

**Rounds 4–6.** Round 4: `prompts/v4-*.md`, L101–L125 (unlabelled). Round 5:
a blind comparison of four generation settings (gpt-5-mini minimal and low,
gpt-5 medium, gpt-6.1-terra medium) on the round-4 inputs, L126–L164, 9 passes.
The labeller's corrected near-misses are in `labels-edits.csv` as passes.
Round 6: `prompts/v5-*.md` in the same blind four-model format, L165–L203.
`model-compare.js --round N --report` gives pass rates per setting. Future
generation prompts describe principles only: the v5 and `*-examples` prompts
quote example wording, and the models copied it.

**Calibration (attempt 2: architecture search).** Attempt 1 tuned the wording
and thresholds of a fixed all-must-pass rule. It failed the held-back labels
(0 of 2 passes caught), and the rule itself may have been the limit. Now the
optimiser model designs the whole evaluator each round:

- a grounding gate: claims supported by the store information, no invented
  sender experience. It may be reworded, but never merged or dropped.
- 1–8 quality predicates, any wording, each seeing the line or the line plus
  store information, framed positively ("does X") or negatively ("does Y wrong";
  its score is 1 − probability).

Code then fits three ways of combining the quality predicates, each with the
gate threshold: all must clear their thresholds; at least k of n clear; or a
learned weighted score (class-balanced logistic regression). Each is judged by
5-fold cross-validation on the tuning labels, and the best is refitted on all
of them. Cross-validated mistakes and the labeller's feedback go back to the
optimiser for the next round.

- Targets: precision ≥ 0.8 (ideally 0.9), recall ≥ 0.7, false-pass rate ≤ 0.1.
- Lines that fail the code checks are left out, because code rejects them
  before the evaluator.
- 20% of the labels (at least 2 passes) are held back and scored once, at the end.
- Budget: 20 rounds or $15 of Decisions calls. Scores are cached per wording,
  so a predicate that doesn't change costs nothing to re-score.
- It stops at precision 0.9 with the other targets met, or three rounds after
  first meeting the targets.

Run it with `npm run opener-lab:calibrate`. It reports the predicates, the gate
and combiner thresholds or weights, and the cross-validated and held-back
confusion matrices.

**Freeze.** The evaluator is frozen only if it meets the targets on both
cross-validation and the held-back labels (`--freeze` overrides this). The
predicates, gate, combiner, model and a hash go into `evaluator.json`. The loop
refuses to run if the hash changes. A candidate that isn't frozen is kept in
`calibration/evaluator-candidate.json`.

Your labelling feedback is also kept as plain notes the optimiser can read.

## 4. Optimisation loop

**Scoring a prompt.** One line per brand across all 70 optimisation brands,
followed by the four predicates and the code checks.

**Objective.** Pass rate over all 70 brands, with **a null counting as a
fail**. Returning null for hard brands therefore can't raise the score. Null
rate and per-tier pass rates are reported alongside.

**Noise floor.** Before the loop starts, the baseline is scored three times.
The spread across those runs is the noise floor. A challenger must beat the
champion by more than the noise floor to replace it.

**Each iteration**

1. The optimiser model receives:
   - the champion prompt and its outputs
   - the failed lines with their predicate scores, plus their source context
     (trimmed)
   - a few passing lines for contrast
   - the history of earlier iterations (hypothesis, approach, score)
   - your calibration notes
2. It names the systematic weaknesses and proposes 3 candidate prompts, each
   with a hypothesis and an approach label.
3. At least one candidate per iteration must use a different approach family
   from the champion:
   - direct appreciation
   - recognising a deliberate product or business decision
   - an interesting observation without explicit praise
   - something else of the optimiser's choosing
4. Each candidate is scored on the same 70 brands, and the best one becomes
   champion if it clears the noise floor.

**Generation 0** is the adapted baseline plus the ten v2 and v3 prompts. The optimiser isn't asked to keep the production prompt's structure.

**Guards**

- Candidate prompts that contain a dataset brand name or domain are rejected,
  so prompts can't memorise their examples.
- A prompt over a set token length is rejected, because longer prompts cost
  more on every production line.

**Stop when any of these happens**

- the pass-rate target is met (set after calibration)
- 3 iterations bring no gain above the noise floor
- 12 iterations have run
- the spend cap is reached

**Models.** The generator stays on `gpt-5-mini`, so the result drops into
production. The optimiser uses the strongest available reasoning model, since
it makes only a few calls.

**Tracked for every prompt:** mean predicate probability, pass rate, null rate,
per-tier pass rate, failures by type (which predicate or code check), tokens
and cost. Costs are split into research cost and estimated production cost
per line.

## 5. Final validation

On the 30 holdout brands, run:

- the baseline
- the winning prompt
- the runner-up, if it uses a different approach
- the winning prompt with products only, to separate prompt gain from context
  gain

Score each one with the frozen evaluator.

**Blind review.** For each brand, you see the baseline and winning lines in
random order and unlabelled. Mark each line pass or fail and pick the better
one.

**Success means:**

- your pass rate for the winner is clearly above the baseline's
- you prefer the winner on most brands
- the evaluator's improvement shows up in your review too

If the automated gain doesn't appear in the blind review, the loop learned to
fool the evaluator. The report will say so rather than ship the prompt.

## 6. Build order

| Step | Output | Blocks on |
|---|---|---|
| 1. Sample, fetch, cache, split | `cache/`, `split.json` | none |
| 2. Baseline and seed generation, calibration CSV | `calibration.csv` | 1 |
| 3. **Label the calibration set** | Your labels | 2 (you) |
| 4. Calibrate and freeze the evaluator | `evaluator.json`, agreement report | 3 |
| 5. Optimisation loop | `runs/<id>/iter-NN/…`, `leaderboard.json` | 4 |
| 6. Holdout run and blind review CSV | `review.csv` | 5 |
| 7. **Blind review** | Your labels | 6 (you) |
| 8. Report | `report.md`, final prompt | 7 |

All outputs go to `server/tmp/opener-lab/`. Spike code lives in this folder.
The only production change is exporting the two baseline functions.

## 7. Budget

This is a rough estimate.

- **Context.dev:** about 200 scrapes, run once.
- **Loop generation:** roughly 70 brands × 4 prompts × 12 iterations, about
  3,400 `gpt-5-mini` calls.
- **Loop evaluation:** about 13,000 Decisions calls.
- **Optimiser:** a few dozen calls.

Expected spend is tens of dollars. The run has a hard cap of $75 and stops
when it is reached.
