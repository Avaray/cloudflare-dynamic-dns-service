# Project ideas

Unsorted backlog of future improvements. Each entry describes the problem, possible directions, and open questions — not commitments.

## Limit endpoint spam (batching / grouping of log messages)

**Problem:** The log endpoint (Discord/Slack/Telegram/generic webhook) currently receives one HTTP POST per log record. On a chatty day (or during an outage with repeated failures) this means dozens or hundreds of messages spamming the channel, and risks hitting Discord/Slack webhook rate limits.

**Possible directions:**

- **Time-window batching**: buffer endpoint-bound records and flush one combined message every N seconds/minutes (configurable, e.g. `CDDS_ENDPOINT_BATCH_SECONDS`), or flush immediately on `ip_change` records and batch the rest.
- **Grouping by category/tag**: coalesce consecutive records of the same category into one summary line (e.g. `dns_updates ×4: …`), including a dedupe mode for repeated identical messages (print once, append `(repeated N times)`).
- **Rate limiting**: cap sends per minute with a bounded queue (drop-oldest vs drop-newest policy), plus a periodic digest (`N records suppressed in the last hour`) so silence never looks like downtime.
- **Outage-friendly summaries**: during repeated failures, send the first failure immediately, then only a periodic still-failing heartbeat instead of every retry.

**Open questions:**

- Should batching also apply to the file/console sinks, or endpoints only?
- Flush triggers: timer only, or also on `ip_change`/errors?
- Interaction with `CDDS_ENDPOINT_CATEGORIES` (batching presumably respects the existing per-output toggles).
