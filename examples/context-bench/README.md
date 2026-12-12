# context-bench

A small, offline benchmark for **context strategies**: does the model get the
information it needs, and what does it cost?

It exists because progressive disclosure is usually argued for and rarely measured
([ADR-005](../../docs/adr/005-context-orchestration.md)). Three strategies run over the
same corpus and tasks:

| Strategy                          | What the model sees                                                                                                                        |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `all-upfront`                     | every document body                                                                                                                        |
| `lexical(top3)`                   | the best 3 documents by term overlap with the question, zero-score ones excluded                                                           |
| `progressive`                     | an index (title + summary) and bodies read on demand, following pointers                                                                   |
| `compiled`                        | the same selection, rendered dense: only the fact-bearing sentences of each body (numbers, obligations, rules)                             |
| `index-ids`                       | dense bodies, but the index is **bare ids** — no summaries, nothing answerable to copy                                                     |
| `adaptive-select`                 | the same index and on-demand reads, ordered by what the store learned — pins, load counts, then relevance; **no** carry-over between tasks |
| `adaptive-cold` / `adaptive-warm` | `adaptive-select` plus a session working set: first pass, then a second pass over what the first learned                                   |

## The pack

11 tasks over 19 documents. Eight are answerable from a document whose vocabulary
overlaps the question; **three are not** — their answer lives in a document sharing no
term with the question, reachable only by following pointers:

| Hidden task                  | Route                                                                        | Hops  |
| ---------------------------- | ---------------------------------------------------------------------------- | ----- |
| payments API timeout change  | `api-payments` → `constraint-eu` ("p99 under 2s")                            | 1     |
| billing export format change | `billing-export` → `retention-policy` ("90 days")                            | 1     |
| catalog API batching change  | `catalog-api` → `catalog-constraints` → `catalog-approval` ("Two approvals") | **2** |

The last one is the second-hop case: the document the question matches points at a
constraint, which points at the rule that actually answers. A strategy that follows one
pointer and stops cannot reach it, and a test asserts the question-matching document does
**not** point at the answer directly.

Three `legacy` documents are deliberate vocabulary-overlap distractors: they repeat the
questions' words and hold retired values (`p99 5s`, `30 days`, a single sign-off), so
precision and pollution mean something and similarity alone is not enough. Tests assert
that each hidden answer document shares no term with its question, and that at least one
direct question is defeated by a distractor — a benchmark where similarity always wins
would not be testing anything.

## What it measures — and what it does not

The default run is **deterministic**: the reader is an oracle that knows which fact
answers the task and stops when it has it. That isolates _availability and cost_ from
sampling noise.

It does **not** measure model skill. `--model <baseURL>` adds a second table that asks
a real OpenAI-compatible model the same questions with the same contexts — that is the
half where pollution and extraction failures show up. Two different questions, two
tables.

| Metric           | Definition                                                                                   |
| ---------------- | -------------------------------------------------------------------------------------------- |
| `pass`           | the exact answering string is in the context (deterministic) / the answer matches it (model) |
| `tokens`         | estimated context tokens (chars/4) — the strategy's cost, not the model's usage              |
| `precision`      | required document loaded ? `1/loaded` : `0`                                                  |
| `recall`         | required document loaded                                                                     |
| `reads` / `hops` | retrieval calls, and how many were caused by a pointer                                       |
| `pollution`      | share of loaded documents that were not required                                             |

## Deterministic run

```bash
pnpm --filter @adaptivemcp/context-bench build
pnpm --filter @adaptivemcp/context-bench bench
```

```
strategy           pass   tokens   precision  recall  reads  hops  pollution
all-upfront        11/11  408      0.05       1.00    0.0    0.0   0.95
lexical(top3)      8/11   56       0.39       0.73    1.0    0.0   0.61
progressive        11/11  365      0.76       1.00    1.5    0.4   0.24
compiled           11/11  358      0.76       1.00    1.5    0.4   0.24
index-ids          11/11  124      0.76       1.00    1.5    0.4   0.24
adaptive-cold      11/11  442      0.29       1.00    1.0    0.2   0.71
adaptive-warm      11/11  440      0.30       1.00    1.2    0.4   0.70
adaptive-select    11/11  360      0.74       1.00    1.6    0.4   0.26
routed-everything  11/11  408      0.05       1.00    0.0    0.0   0.95
routed-retain      11/11  440      0.30       1.00    1.2    0.4   0.70
routed-fresh       11/11  365      0.76       1.00    1.5    0.4   0.24
```

Re-run 2026-11-07 against `@adaptivemcp/*` 0.7.0 (the release that shipped context-load
telemetry): every cell is identical, so the adaptive rows below are current, not a
pre-release snapshot. Re-run again 2026-12-10 after the repository's gates moved from a
hosted workflow to `pnpm ci` (the scripts moved, the numbers did not: 11 tasks, 19 documents,
the eight strategy rows identical). Re-run once more 2026-12-11 while pinning the docs
guard: identical cell for cell (11 tasks, 19 documents, all eleven rows). The three `routed`
rows were added on 2026-12-10, so the
policy itself is pinned and not only the strategies: a limited model with the default budget
loads everything (408 tokens), one token short of the corpus it retains (440), and a capable
model reads fresh (365). This table is **pinned by `deterministic.test.ts`** — the runner and
the test share `deterministicOutcomes()`, and the test also compares this block cell for cell,
so a strategy or policy change that is not reflected here fails `pnpm ci` instead of leaving
the docs describing a benchmark that no longer exists.

`lexical` reaches 8 of 11: it misses exactly the three hidden tasks and nothing else. It
used to lose a fourth — `deploy-rule` — to a `legacy` document that repeated the
question's words and sorted first; ranking now prefers a current document when two match
equally (see below). Everything else reaches all 11, including the two-hop chain.

**The adaptive rows reach the second hop now, and getting there fixed three bugs rather
than tuning a ranking** ([#79](https://github.com/kemalelmizan/adaptive-mcp/issues/79)):

1. `context_edges` had no ordinal, so it returned a document's pointers in `(relation,
target)` order. `catalog-constraints` declares the answer first and the distractor
   second; the strategy followed the distractor and spent its budget. Migration 9 adds an
   `ordinal`, and recording appends when none is given.
2. The strategy stopped early because its "answer is present" check used a plain
   `includes`, so `"5 minutes"` matched inside `"15 minutes"` — the same trap the scorer
   fixed, missed in the stop condition.
3. With a session working set, a document already in context had its pointers ignored, so
   a follow-up question could not reach the document it named.

The result is a real trade rather than a win: adaptive reads less than progressive (1.1
vs 1.5 per task, averaged over `adaptive-cold` and `adaptive-warm`) and carries more (441
vs 365 tokens), because the working set keeps what earlier tasks loaded.

### Preferring the current document over a retired one

The distractors are named for it — `legacy`, `deprecated`, `retired`, `superseded` — and a
retired document that repeats the question's words is the most expensive kind of
distractor: it matches, it is plausible, and its answer is wrong. Ranking now breaks an
equal-relevance tie in favour of the document that does not advertise itself as
superseded, in all three selecting strategies.

```
before (top-3 for "the rule about tagging a release"):
  approval-rules-legacy, catalog-approval, catalog-constraints   → MISS
after:
  catalog-approval, catalog-constraints, runbook-deploy          → hit
```

It is a **tie-break, not a filter**: a genuinely better match still wins, and a corpus
without such labels gets no benefit. That is deliberate — the signal is a naming
convention, not an understanding of versions, and pretending otherwise would be the kind
of heuristic that looks clever and ages badly. The measured effect is one direct task
(`lexical` 7 → 8 of 11) plus fewer tokens for progressive (367 → 365) and `index-ids`
(126 → 124), because two stale documents drop out of the read set.

## Live-model runs

```bash
# a keyed server (llama.cpp --api-key) takes the token from the environment, so it does not
# appear in the command line or the shell history
CONTEXT_BENCH_API_KEY=… \
  pnpm --filter @adaptivemcp/context-bench bench -- \
    --model http://127.0.0.1:8080/v1 --model-name qwen3-coder --no-think
```

`--model-profile capable|limited` picks the `routed` arm, and `--context-budget <tokens>`
declares the window the "load everything" arm has to fit in. Both matter: the same model scores
differently under the two profiles, and a run that forgets a flag reports the wrong row.

Recorded 2026-11-06, llama.cpp, temperature 0, one run per model. `--no-think` sets
`chat_template_kwargs: { enable_thinking: false }`, without which Qwen3 spends the
whole budget on `reasoning_content` and returns empty content — a 0/10 that measures
the template, not the strategy.

### Re-measured 2026-11-07 (CPU)

The 2026-11-06 tables were a snapshot. Re-running the **8B** on CPU (`llama.cpp` built without
CUDA, `Qwen3-8B-Q4_K_M.gguf`, 16 threads, temperature 0, `--no-think`,
`--model-profile limited`) reproduced the pass counts:

```
strategy           pass   tokens   mean ms
all-upfront        10/11  408      3254
lexical(top3)      8/11   56       1573
progressive        8/11   365      2025
compiled           8/11   358      5073
index-ids          8/11   124      4613
adaptive-warm      9/11   440      3661
routed             9/11   440      3439      (limited → retain)
```

What this confirms, and what it does not:

- **The pass/fail pattern is stable**: all-upfront misses one hidden task, progressive and
  the dense variants miss one, and `adaptive-warm` recovers it — which is why `routed`
  (limited → retain) takes that arm. That is the pattern the deterministic table is built on.
  Whether `routed` is the _best_ arm is a separate claim, and it was too strong; see the
  correction under [Routing on capability](#routing-on-capability).
- **`lexical` moved 7/11 → 8/11.** At temperature 0 llama.cpp is still not bit-reproducible
  across builds (batching and kernel differences), so a one-task swing is measurement noise,
  not a regression. Treat pass counts as ±1.
- **Latency is not comparable** across machines or builds; the millisecond column only orders
  strategies within one run.
- **The 30B was not re-run on CPU**: 30B on 16 threads is hours rather than minutes. The GPU
  table below _was_ re-measured the same day, after rebuilding `llama.cpp` against CUDA 13
  (the prebuilt server linked `libcudart.so.12`, which this host no longer ships).

### Re-measured 2026-12-10 (two runs)

Re-ran the 8B twice after the repository's gates moved from a hosted workflow to a local
script, same host and flags. Both runs agree with the 2026-11-07 pass counts on every row
except `lexical`, which is the ±1 the section above describes:

| run           | all-upfront | lexical | progressive | compiled | index-ids | adaptive-warm | routed |
| ------------- | ----------- | ------- | ----------- | -------- | --------- | ------------- | ------ |
| 2026-12-10 #1 | 10/11       | 7/11    | 8/11        | 8/11     | 8/11      | 9/11          | 9/11   |
| 2026-12-10 #2 | 10/11       | 8/11    | 8/11        | 8/11     | 8/11      | 9/11          | 9/11   |

`all-upfront` at 10/11 against `routed` at 9/11 in both runs is why the routing seam grew a
third arm (see [Routing on capability](#routing-on-capability)). After that change the same
host scores `routed` 10/11 at 408 tokens, with the 30B unchanged.

**Qwen3-Coder-30B-A3B (GPU, re-measured 2026-11-07):**

```
strategy           pass   tokens   mean ms
all-upfront        9/11   408      935
lexical(top3)      8/11   56       1452
progressive        11/11  365      1414
compiled           10/11  358      1437
index-ids          11/11  124      1580
adaptive-warm      9/11   440      806
routed             11/11  365      1171      (capable → fresh)
```

Host: `llama.cpp` built against CUDA 13 (`-DGGML_CUDA=ON -DCMAKE_CUDA_ARCHITECTURES=86
-DLLAMA_UI_GZIP=OFF`; the latter because the checked-out UI assets include a file the gzip
step cannot read), RTX 3060 Ti 8 GB, `Qwen3-Coder-30B-A3B-Instruct-Q4_K_M` partially offloaded
(fit automatically; 17.7 GB does not fit in 8 GB), context 8192, temperature 0, `--no-think`,
`--model-profile capable`.

What changed against the 2026-11-06 snapshot: `all-upfront` 10→9, `compiled` 11→10,
`index-ids` 10→11. Those are **one-task swings**, the same ±1 seen on the CPU re-run and the
consequence of temperature 0 not being bit-reproducible across builds. The claims that matter
survive: **progressive answers all 11**, and **routed matches the best fixed arm (11/11 @365)**.
Latency is lower on this build than the earlier snapshot, but cross-build latencies are not
comparable — the column orders strategies within one run.

**Qwen3-8B (CPU, re-measured 2026-11-07):**

```
strategy           pass   tokens   mean ms
all-upfront        10/11  408      3254
lexical(top3)      8/11   56       1573
progressive        8/11   365      2025
compiled           8/11   358      5073
index-ids          8/11   124      4613
adaptive-warm      9/11   440      3661
routed             9/11   440      3439      (limited → retain)
```

The 2026-11-06 CPU snapshot agreed on every pass count except `lexical` (7/11 then, 8/11 now).

### Routing on capability

The last two tables disagree about retention, so the harness routes rather than picks.
`--model-profile capable|limited` declares what the host knows about the model, and a corpus
token budget bounds the cheapest policy. The `routed` row takes the policy those two select:

| Profile   | Corpus                 | Policy                     | Why                                                                                                      |
| --------- | ---------------------- | -------------------------- | -------------------------------------------------------------------------------------------------------- |
| `capable` | any                    | fresh working set per task | it reads more per task and is not distracted by earlier documents; loading everything costs it two tasks |
| `limited` | fits the budget (8192) | load everything            | no retrieval problem is left to solve: one more hidden task than retention, for fewer tokens             |
| `limited` | larger than the budget | retain the working set     | it reads less, and the documents stay where a small model can reuse them                                 |

The budget is the host's declared context window and it is an argument, not a constant buried
in the predicate: a host with a smaller window passes its own, and the "load everything" arm
disappears when the corpus does not fit. Declare it with `--context-budget <tokens>` or
`CONTEXT_BENCH_CONTEXT_BUDGET` (flag wins); a malformed value is an error rather than a silent
fallback to the default, which is 8192 to match the harness's `-c 8192`.

```
qwen3-coder-30b  --model-profile capable                    routed 11/11 @365   (fresh: progressive 11/11 @365)
qwen3-8b         --model-profile limited                    routed 10/11 @408   (everything: corpus 408 ≤ budget 8192)
qwen3-8b         --model-profile limited --context-budget 200 routed  9/11 @440   (retain: corpus 408 > budget 200)
```

All three rows were measured on 2026-12-10 on the hosts below. With the default budget the 8B
gains a task and 32 fewer tokens over retention (`routed` was 9/11 @440 before the third arm);
the 30B is unchanged at 11/11 @365, because the capable profile never takes the new arm.
Declaring a 200-token budget on the same 8B makes the fallback visible end to end: the log
reads `routed: limited → retain the working set (corpus 408 tokens > budget 200)` and the row
returns to retention's 9/11 @440. The 2026-11-07 runs already showed `all-upfront` at 10/11 on
the 8B, so this is the seam choosing an arm that was already better, not a new measurement.

`routed` matches the best arm available to the model it serves, and no single policy wins
both: retention beats fresh on the 8B and loses to it on the 30B, and loading everything wins
on the 8B only because the corpus fits. A host that declares the wrong profile, or the wrong
budget, shows up as the wrong arm's score.

Guessing capability from a model name is deliberately **not** done — a host that knows its
model declares it.

### With the answer constraint (`--strict`)

The same prompts, with an instruction that forbids quoting a list item, a line, or a
document title and demands the exact value:

```
qwen3-coder-30b        qwen3-8b
all-upfront   9/11     all-upfront   8/11
lexical       9/11     lexical       7/11
progressive   9/11     progressive   8/11
compiled      9/11     compiled      8/11
index-ids     9/11     index-ids     8/11
adaptive      7/11     adaptive      7/11
```

**The constraint makes things worse.** The 30B drops from 11/11 to 9/11; every hidden
task now answers a nearby value with confidence (`"900ms"`, `"api-payments"`,
`"retention-policy"`) instead of reasoning to the constraint. Forcing brevity removed the
explanation that was carrying the right answer. (Lexical is the exception: it goes 7 →
9 on the 30B, because a one-word answer from the wrong document is still wrong — the
constraint does not fix retrieval, it just changes the failure text.)

### Reading the tables together

- The deterministic table says the information is **available**: every strategy except
  lexical reaches 11/11, including the two-hop chain.
- **The 30B gets the second hop** when the chain is supplied: progressive and `index-ids`
  both reach 11/11, while volume (`all-upfront` 9/11) misses two and `compiled` (10/11) one.
  The pointer chain does work that neither size nor brevity does.
- **The 8B is the counter-case**: all-upfront 10/11 beats progressive 8/11. Its misses are
  copies of index entries (`"catalog-constraints, catalog-approval"`) rather than the
  fact, so its bottleneck is extraction, not availability.
- **The working set flips sign with model size, so the policy is routed.** `adaptive-warm`
  is 9/11 on the 30B — worse than progressive — but 9/11 on the 8B, better than progressive
  and the dense variants there. Loading everything is better still on the 8B (10/11) while
  the corpus fits its budget, so `--model-profile limited` takes that arm and falls back to
  retention only when it does not; `capable` keeps the fresh policy. `routed` therefore scores
  11/11 on the 30B and 10/11 on the 8B: the best arm available to each model. That is the
  first positive result for retention, and the reason the harness no longer pretends one
  strategy is right for every model.
- **Vocabulary-overlap distractors cost lexical, and only lexical**: it reaches 8/11 on
  both models, and its three misses are the hidden-dependency tasks, where no document
  repeats the question's words. Similarity is neither necessary nor sufficient here (the
  `deploy-rule` loss to a `legacy` document was fixed by the tie-break above).
- **Model-aware representation buys tokens, not accuracy.** `compiled` selects exactly
  what `progressive` selects and renders it densely (88% of the body characters): 10/11 on
  the 30B for 7 fewer tokens (358 vs 365), and the same 8/11 on the 8B.
- **The index shape remains the cheap win for the capable model**: `index-ids` reaches
  11/11 on the 30B at **124 tokens against 365** — a third of the prompt — so the ID index
  carries the second hop too. For the 8B it is 8/11 at 124, the same as progressive.
- **The answer constraint is counter-productive** on both models (30B 11 → 9), measured
  twice with the same direction.
- So the gain from progressive disclosure is **model-dependent**, and the corollary is
  sharper now: the same retention policy helps a small model and hurts a large one. A
  selection policy that ignores the model it serves is _worse_ than no policy, which is
  why ADR-005 puts measurement before retrieval.

## Deciding from the tables

The benchmark exists to answer one conditional question — does adaptive selection (or
model-aware representation) earn its place? — and the answer is recorded in
[ADR-005](../../docs/adr/005-context-orchestration.md): **no, and the phase is closed.**
What the tables do support is narrower and worth using:

| Question                          | Answer from the tables                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Should selection be learned?      | No. `adaptive-select` ties `progressive` and pollutes more; retention loses on the capable model. The lexical ranking is already right on this corpus.                                                                                                                                                                                                                                                                                    |
| Should bodies be compacted?       | Only to save tokens. `compiled` is ~3% cheaper at identical accuracy; it does not fix extraction.                                                                                                                                                                                                                                                                                                                                         |
| Should the index carry summaries? | **Opt-in, not default.** A bare-id index is a third of the prompt at equal deterministic accuracy, and it matched `progressive`'s pass count on the capable model in the latest run (11/11; an earlier snapshot had 10/11, a ±1 swing). It stays opt-in because the deterministic reader is an oracle — it cannot measure whether a model can _choose_ what to read from ids alone — and the small model gains nothing (8/11 either way). |
| Should answers be constrained?    | No. `--strict` costs the capable model tasks; the explanation is the reasoning.                                                                                                                                                                                                                                                                                                                                                           |
| Which retention policy?           | Neither, universally. Route on the declared model profile: retention helps the small model, freshness helps the capable one, and "load everything" wins the small model when the corpus fits the declared window.                                                                                                                                                                                                                         |

To measure one shape instead of all seven, name it: `--strategy index-ids` (or
`--strategy progressive,index-ids` to compare two) on a live run. A name that matches nothing is
an error rather than an empty table, and the names are the ones in the tables above.

A strategy change here is a measurement, not a recommendation to ship: the tables describe
what each shape costs and buys on _this_ pack. Re-open the question only with a corpus that
breaks the lexical ranking (several plausible matches per question, top-k over budget, or a
second hidden hop) — more documents on this one add precision nobody is acting on.

## Caveats

10 tasks, one corpus, one run per model, temperature 0. The matcher is exact
(case- and number-word-insensitive: "ten minutes" = "10 minutes") and rewards the
fact, not a paraphrase — which is why one task's key is a number ("5 minutes") rather
than a sentence: an imperative sentence was measuring paraphrasing, not retrieval.
Treat the tables as a direction to test further, not a conclusion.

**A structural fix recorded with these tables:** each body is now labelled with its id
(`api-payments:` above the text). Before, the model saw a pile of unattributed prose, and
with an id-only index it had no way to connect a name to a body at all. That is a defect
rather than a representation choice, and fixing it is why the `progressive` row moved
from 249 to 254 tokens — the numbers here supersede the earlier tables.

**A matcher bug this pass fixed:** success used to be a plain substring test, so
`"5 minutes"` matched inside `"15 minutes"` and a document about token lifetimes
counted as answering a question about paging. Matching now requires token boundaries
on both sides (`textIncludesAnswer`). That correction is what turned the adaptive
session rows from a false 10/10 into the 9/10 above — a reminder that a benchmark's
matcher is part of the benchmark.

## Design notes

- The corpus and tasks are data (`src/corpus.ts`, `src/tasks.ts`); a task owns its
  answer, so one document can answer several questions.
- Zero-score documents are not returned by `lexical`; padding the top-k would inflate
  recall and pollution by accident.
- The model mode is opt-in: it needs a server, is not deterministic, and the gates stay
  offline.
- `representation` (`src/representation.ts`) is rule-based on purpose: a summariser
  would make every table incomparable with the ones before it. `dense` keeps sentences
  with a number or an obligation and drops narrative; a document with no such sentence
  is kept whole, and numbered lists are not shredded into bare ordinals. A test asserts
  every answering fact survives the render — otherwise the tables would be measuring
  the renderer's omissions.
- `compiled` and `index-ids` reuse `progressive`'s selection exactly, so a difference
  between those rows is attributable to representation rather than to what was chosen.
  A test asserts the loaded set, reads and hops are identical across them.
- `--strict` is an instruction change only, so it is reported as a second table rather
  than a strategy: the prompt and the selection stay the same across the two runs.
- `adaptive` (`src/adaptive.ts`) is a _policy over the store's records_, not a new
  subsystem: it reads `contextEdges`/`contextStats`/`contextLifecycle` and writes
  `recordContext`/`setContextLifecycle` after each task, so learning never influences
  the task that produced it. That is the P1 machinery exercised by a real consumer.
- `tokens` for a session variant is the whole working set, not this task's reads,
  because that is the prompt the model actually receives. Comparing it to a per-task
  strategy is the point: retention costs tokens.
