# msgvault: verification mask fires on order/shipping confirmations

Reported from muxpad, 2026-12-10. Written to be forwarded upstream; nothing
here is actionable inside muxpad, because the classifier is in the msgvault
binary and exposes no configuration.

## What happens

`show-message` on a normal retail order confirmation returns the mask for
every content field:

```
id:               343356
sent_at:          2026-12-09T17:05:18Z
from_email:       cs@appliancepartspros.com
labels:           ['IMPORTANT', 'CATEGORY_UPDATES']
subject:          [verification content masked]
snippet:          [verification content masked]
body:             [verification content masked]
```

The message is an order/shipping update for order #17652622 (a Thermador door
gasket). It carries no login code, no OTP and no authentication link.

Reached through muxpad's brokered path, which runs msgvault as the archive's
service account:

```
muxpad msgvault show-message 343356
```

Metadata is unaffected — sender, date, labels, attachment names and the id
all come through. Only subject, snippet and body are replaced.

## Why this is being reported rather than worked around

The mask is the right control and we are not asking for it to be loosened.
It is what stops an agent reading a 2FA code out of the owner's inbox, and
the tradeoff is correctly asymmetric: a false positive costs one annoying
lookup, a false negative hands an agent a live credential.

In particular, **"keep the subject line visible" is not a fix we want.**
`123456 is your verification code` is among the commonest shapes of the mail
being protected, so unmasking subjects would defeat the control in precisely
its main case. That suggestion came up locally and was rejected for this
reason; it is recorded here so it is not re-proposed upstream as an easy win.

## What would help

Something that distinguishes "this message contains a credential" from "this
message is a transactional notice from a merchant", without widening what an
agent can read when the classifier is unsure. Possibilities, in the order we
would find them useful:

1. A precision fix in the classifier itself. An order confirmation with an
   order number, a line-item table and a PDF invoice attached is structurally
   unlike a code delivery. If it keys on a word like "verification",
   "confirm" or "confirmed", that is likely the whole of it — this message's
   subject contains "confirmed".
2. An owner-only reveal. If the mask is already applied only in
   agent-delegated mode, that is most of the answer and the remaining gap is
   that an agent cannot tell a false positive from a true one. We have not
   been able to verify which modes mask, because `list-accounts` and the
   archive itself are owner-only from here.
3. A reason code alongside the mask — which rule fired — so a false positive
   is diagnosable without exposing any content.

## What we could not determine from this side

- Whether the mask applies outside agent-delegated mode. Running the binary
  directly as a normal user opens an empty archive, and the owner's archive
  is unreadable to agents by design.
- How many other messages are affected. Masked content is not searchable, so
  the false-positive rate cannot be measured from the agent side; it would
  need an owner-run query.

## Local follow-up (already done, for context)

muxpad's agent instructions now tell agents what the mask is, that it is an
upstream anti-OTP control rather than a muxpad bug or a sync problem, that
the metadata is still available, and not to propose unmasking subject lines.
That stops the misfire being re-reported as a broken archive; it does not
address the misclassification.
