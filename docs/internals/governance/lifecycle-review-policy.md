# Lifecycle review policy

Administrator's view of the artifact-lifecycle policy lattice: what an
organization can require or forbid, how a rule is keyed and matched, what wins
when several layers disagree, who may decide a review, and the activation
switches that decide whether any of it runs.

- Status: normative policy reference for the three lifecycle checkpoints.
- Audience: administrators configuring lifecycle policy, and engineers
  implementing against the policy store.

## 1. What policy decides

Core intercepts the artifact lifecycle at three checkpoints:

| Checkpoint | When it applies |
|---|---|
| `recommendation` | Pre-production, at run start — matching skills are recommended for the run's actual intent. |
| `review` | Post-production — a produced artifact gets a review gate, and its downstream effects are held until the decision. |
| `verification` | Post-change — a landed change is verified against what the review authorised. |

The lattice defines, per checkpoint, **whether that checkpoint fires**. Two of
the three are evaluated against it at runtime: the recommendation checkpoint at
run start, and the review checkpoint per produced event. The verification
checkpoint's verdict is defined the same way; the verification record itself is
written by the paths that hold both sides of a comparison — a landed repair, and
a remote-apply read-back.

Policy does not decide who reviews, or what the reviewer concludes.

## 2. The rule key

An organization expresses policy as **bounds**. A bound is a row in
`lifecycle_policy_rules`, keyed by five values:

```
(orgId, checkpoint, artifactType, destinationClass, originKind)
```

| Axis | Values |
|---|---|
| `checkpoint` | `recommendation`, `review`, `verification` |
| `artifactType` | The artifact's type string, or `*` for all types under the rest of the key |
| `destinationClass` | `none`, `external_publish`, `visibility_promotion`, `pipeline_handoff` |
| `originKind` | `agent_produced`, `user_provided`, `intermediate` |

A rule's value (`bound`) is either `required` — the gate **must** fire — or
`forbidden` — the gate **must not** fire.

Three matching rules matter:

- **Absence is silence.** There is no stored `silent` value. A key with no
  matching row is *unconstrained*, and the inner layers decide. Removing a bound
  means deleting the row.
- **Exact beats `*`.** For the same (checkpoint, destination class, origin kind),
  an exact `artifactType` match wins over the wildcard row.
- **One row per key.** A unique index over the five-value key makes a re-upsert
  of the same key an in-place update.

The policy store (`packages/agents/src/lifecycle-policy-store.ts`) owns those
operations: `upsertLifecyclePolicyRule` (idempotent on the key),
`deleteLifecyclePolicyRule` (the only way to return a key to silence) and
`resolveOrgPolicyRule`, which returns `silent` when no row matches. Any
configuration surface goes through them.

**Recommendation is keyed on the wildcard type.** It runs *before* production, so
the produced type is not yet known: an organization expresses "recommendation is
required for these runs" with an `artifactType` of `*`.

### The destination classes

| Class | Meaning |
|---|---|
| `none` | A plain durable local artifact with no external effect. |
| `external_publish` | An external publish or remote apply — for example a CMS write. |
| `visibility_promotion` | A promotion of the artifact's visibility. |
| `pipeline_handoff` | A hand-off to a downstream pipeline. |

The last three are the **external-effect** classes. They are the ones an async
gate holds, and the ones the fail-closed rules protect.

### The origin kinds

The policy axis is a coarse provenance classification derived from the physical
artifact origin: agent-generated output is `agent_produced`; uploads, email
attachments and external links are `user_provided`; live-generator output is
`intermediate`. An origin kind that is not yet classified falls to the
conservative `agent_produced`, so a novel producer is reviewed rather than
silently skipped.

## 3. Precedence

Five layers, outer beating inner (`evaluatePolicy`,
`src/lib/lifecycle/lifecycle-policy.ts`):

1. **Org bounds.** Absolute. `required` fires the gate and nothing below can
   weaken it; `forbidden` bars the gate and nothing below can fire it.
2. **Core defaults.** Apply only in the unconstrained (org-silent) region.
3. **Agent-manifest declarations.** An agent may request a checkpoint **skipped**
   (`requestedSkips` on its compiled lifecycle declarations). The request takes
   effect only where the org is silent, the default would otherwise fire, **and**
   the destination class is not an external-effect class. A manifest can never
   fire a forbidden gate nor skip a required one.
4. **A person's review waiver.** A person may waive the `review` checkpoint for
   the scope a run belongs to, by agent, by artifact type, or both. It takes
   effect only where the org is silent and the destination class is not an
   external-effect class (see "A person's review waiver" below).
5. **Per-run elevation.** The evaluator's last layer accepts a per-run
   `forceOn` set, which turns a checkpoint on that the defaults or a manifest
   left off. There is deliberately no field that forces one off — a run choice
   can only strengthen, and it cannot resolve a fail-closed block.

Every verdict records which layer decided it (`org-bound`, `core-default`,
`manifest`, `waiver`, `elevation`, `fail-closed`) plus a stable reason, so a fired or
skipped checkpoint is always explainable.

### Core defaults

Normative, in the unconstrained region only:

| Checkpoint | Default |
|---|---|
| `recommendation` | Fires for a human-present run; skips for a headless run. |
| `review` | Fires for any external-effect class; fires for a durable `agent_produced` artifact; skips for `intermediate`; skips for a plain non-external `user_provided` artifact. |
| `verification` | Fires when changes were requested, and on `external_publish`; otherwise indeterminate at production time, because the deciding signal arrives later. |

### Fail-closed on external effects

Two rules protect the external-effect classes:

- **A manifest skip is ignored on an external-effect class.** An agent can never
  opt its own publish, promotion or hand-off out of review.
- **An unevaluable default on an external-effect class yields
  `policy_unresolved`.** The protected effect is *blocked* until an explicit
  later policy decision, and a per-run elevation cannot resolve it. On a
  non-external class the same unevaluable default proceeds ungated.

### A person's review waiver

A review always runs by default. A waiver (`artifact_review_waivers`,
`packages/agents/src/review-waiver-store.ts`) skips it for one exact scope: a
personal waiver binds that person, a team's binds everyone in the team. The
review is still asked when:

- the agent's flow (its instructions and its steps, not its version number) is
  another one than the waiver was given for, until a person approves a review
  asked for that reason; a waiver for a type alone names no agent and is not
  bound to one;
- the artifact type's automatic check finds a problem or cannot run;
- the run already has that artifact under review;
- the scope, the agent or the store cannot be read;
- a declared review step is reached on a resumed leg of the run: only the first
  dispatch can pass a waived step.

A person in the scope who may decide the review a waiver is given from may give
it; anyone in the scope may list and take back its waivers. Every artifact that
was not reviewed under a waiver is recorded for its run
(`readReviewsNotAskedForRun`), with who gave the waiver and when.

No screen gives a waiver yet.

## 4. Who may decide a review

A lifecycle review exists so a **human can control what the agent produced**. It
is not a human-workflow review system.

Any member of the scope the run belongs to — personal, project, team or
organization — may decide a review, **without limitation**, explicitly including
the person who started the run. There is no reviewer assignment, no
self-approval ban and no quorum.

A policy bound therefore controls exactly ONE thing: **whether a review is
required (or forbidden) for a class of work** — never who may decide it. The
lattice carries no reviewer-eligibility dimension, and no policy input can
introduce one.

Recording who decided is welcome bookkeeping; restricting who may decide is not.

**Re-authorization points.** Two later actions are defined as re-authorization
points rather than replays of a stored context: repair dispatch and a remote CMS
apply. Captured request context is provenance, never reusable authority, so an
authority revoked between the decision and the action must not carry the action
through. The repair submission expresses this contractually: it carries an
explicit re-authorization verdict, and the store refuses a response whose verdict
is false.

**An allowed publication is no such point.** Before a publishing step of a run, a
card asks a person of the run's organization. After "Allow", the decision
belongs to the run. It stays valid when that person leaves the organization
before the call (maintainer decision of 2026-12-28): at the check before the
call, at the use of the decision by a step or a model, and for a job that the
run queued. The other checks stay. The decision has to be released, and a step
or a model uses it once, or once for each item, in the attempt of the run that
asked. The person has to be able to read the items on the card. In this check, items
that are open to the organization count as readable for a person who has left.
A queued job runs in the name of the person who queued it, and that person is
checked again before it starts: the job of a person who has left does not run.

## 5. Gate lifetime

A review gate has no expiry: an automatically created gate, like a gate a flow
declares, waits for a person without end (maintainer decision of 2026-12-19).
Nothing counts as approved on its own: an optional review stays pending and its
effect stays held until a person decides, exactly like a required one. Expiry
schedules may be defined later; none exists now. A gate an earlier version
resolved when its seven-day expiry passed keeps its synthetic `expiry:<gateId>`
fingerprint, which tells it apart from a person's decision.

A checkpointed run parked behind a gate is released when that gate resolves by
a human decision, after any length of time: a park that waits for a person's
review decision has no deadline either. A park whose policy was unevaluable always resumes at its own deadline, leaving the protected effect
in a terminal blocked state rather than an abandoned strand; a park that is still
live may never be torn down without a resolution.

## 6. Activation

The machinery is governed by two environment switches. Both default **on**: an
installation that sets neither variable runs the full lifecycle — review gates
open on produced artifacts, the maintenance drains are seeded, and a
human-present run pauses at its recommendation chip row. This is the deliberate
posture: lifecycle interception is the product, not an add-on, so it is on
everywhere unless a deployment says otherwise.

Each switch is **deactivated only by the exact value `off`** (case-insensitive,
surrounding whitespace trimmed). Every other value — unset, empty, `on`, `true`,
`0` — leaves the switch active. Two consequences worth stating out loud: a
deployment that already set `on` while the switches were opt-in keeps working
unchanged, and a *mistyped* opt-out (`0ff`, `false`, `disabled`) fails **active**
rather than silently producing an inert installation. Each switch is read on
every call rather than memoised, so a boot-time change takes effect without a
module reload.

| Variable | What it governs | Default | Turn off with |
|---|---|---|---|
| `CINATRA_LIFECYCLE_REVIEW_ORCHESTRATION` | The review-orchestration slice: the produced-event emitters on the local write paths, the boot seeding of the two maintenance loops, and the orchestration consumer. | **on** | `CINATRA_LIFECYCLE_REVIEW_ORCHESTRATION=off` |
| `CINATRA_LIFECYCLE_RECOMMENDATION_CHIP_ROW` | The run-start recommendation hold — the pre-execution pause that lets a present human confirm or adjust the recommended skills. | **on** | `CINATRA_LIFECYCLE_RECOMMENDATION_CHIP_ROW=off` |

By default `CINATRA_LIFECYCLE_REVIEW_ORCHESTRATION` adds one idempotent insert
per enumerated write, and schedules two recurring drains: the
review-orchestration drain (~30s) that turns pending produced events into
policy-matched gates, and the gate-maintenance drain (~60s) that applies reject
tombstones, resolves expiries and releases parks. Set to `off`, the write paths
splice no produced-event insert (the transactions are unchanged), the boot phase
seeds no loop, and a manually enqueued tick short-circuits — three independent
short-circuits, so the slice is inert rather than merely quiet.

By default `CINATRA_LIFECYCLE_RECOMMENDATION_CHIP_ROW` holds a human-present run
at start whenever the recommendation checkpoint fires and the scorer returns at
least one candidate; the human's confirm/adjust/skip releases it. Set to `off`,
no run is held at start. The headless recommendation path is unaffected by this
switch either way: it is inert for a silent organization anyway, because the core
default for a run with no present human is to skip the checkpoint — a headless
run never pauses.

Note that both switches are global, not per-organization. Per-organization scope
is expressed through the bounds in §2, which the consumer honours; the switch
only decides whether the machinery runs at all. An organization that wants
review off for itself expresses that with a `forbidden` bound (§2), never by
turning the global switch off.

## 7. Worked examples

How common intentions are expressed as keys.

**Require review of every external publish, org-wide.**
One rule per origin kind that matters, with `artifactType` `*`,
`destinationClass` `external_publish`, `bound` `required`. Nothing can weaken it:
a manifest skip is ignored, and elevation only strengthens.

**Let an agent skip review of its own intermediate scratch output.**
Leave the org silent for that key and let the agent declare the skip. It is
honoured because the class is non-external and the org expressed no bound — and
it stops being honoured the moment a `required` bound is added to that key.

**Turn review off for one noisy artifact type.**
A `forbidden` bound on the exact type. Because exact beats `*`, this coexists
with a broader wildcard `required` rule for the same checkpoint and class, which
continues to govern every other type.

**Let a reviewer decide a review of their own work.**
Nothing to configure, on any gate. A bound decides whether a review is required,
never who may decide it — see §4.

## See also

- [Authoring guide — lifecycle producers](../workflows/authoring-lifecycle-producers.md)
  — what an agent may declare, and how those declarations meet these bounds.
