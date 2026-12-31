# tla/

A model of the software factory's line, and the checks that hold the design and the code to it.

| Model | What it covers | Code |
| --- | --- | --- |
| `factory/` | One task between a lead, a builder and two verifiers that nobody is watching: messages lost on the way there or back, workers killed and started again, the task parked or sent back during a run | `src/room/task-ops.ts`, `src/client/work.ts` |

```sh
python3 tla/check.py promises    # what the factory promises, in plain English
python3 tla/check.py design      # does the design keep the promises? Needs Python 3.9 and Java 11
./tla/record-steps.sh && python3 tla/check.py trace --strict tla/*/steps/*.jsonl   # does the code follow the design?
```

The checker downloads itself the first time. GitHub runs both on every pull request. They report; they do not hold up a
merge or a deploy until branch protection lists them.

| File | What it is | Who may change it |
| --- | --- | --- |
| `Factory.tla` | What is remembered, and every step that can happen, bad ones included | the agent |
| `FactoryProps.tla` | The promises, each with a `PROMISE:` line in plain English | sealed |
| `good.cfg` | The design as intended | sealed |
| `found-*.cfg` | A fault this model found in 0.10.0, kept so that it stays caught | sealed |
| `broken-*.cfg` | The design with one rule switched off. Each must break the promise it names | sealed |
| `FactoryTrace.tla`, `trace.cfg` | Replay what the code did. `MUST-SEE` lists the steps the walks have to cover | the agent, sealed |
| `out/feedback.md` | After a failure: which promise broke, and the steps that broke it | written by `check.py` |

`check.py` exits 0 when all is well, 1 when a check failed and 2 when it could not run. Sealed files change only on a pull
request with the label `promises-approved`, which a person adds.

The steps come from random walks in `tests/factory-line.test.ts`. They drive the real worker and the real task operations
over a `MemoryStore`, stopping each worker wherever something can go wrong. Claude Code and git are stand-ins.

## What this does not cover

- **A worker that never comes back.** Its task stays claimed until the lead parks and releases it, as ADR 0056 says.
  Claims that expire are the next step there, and would start with a change to this model.
- **A verdict given without `rev`,** by an agent or an older worker. It still lands on whatever the task holds by then.
- **Two workers started on one seat,** and two factories in one checkout.
- **Whether a verdict is right.** The model checks that the commit was judged, not how well.
- **Rooms, seats, decisions, room files, billing and sign-in.** Each could get a folder of its own here.
