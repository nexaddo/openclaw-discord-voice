# Discord voice implementation plan

The first milestone is an audible OpenClaw reply to a spoken question in a Discord test guild. The repository has the connection, audio, speech, pipeline, and command components. Several still simulate the behavior their callers need.

## 1. Live voice pilot

**In progress.** The connection manager now uses the Discord guild's voice gateway adapter and waits for the underlying connection to report readiness. Tests exercise the gateway boundary, join timeouts, overlapping joins, and cleanup.

1. Wire the Discord plugin to the connection manager. Register the voice commands through the OpenClaw Discord integration. Make start, stop, and status reflect the actual guild connection. Verify join and leave using a bot with the Guild Voice States intent and channel permissions in a test guild.
2. Receive Opus packets from the guild connection, decode them to PCM, and group frames by speaker and utterance. Feed complete utterances to the pipeline. Unsubscribe and release buffers on leave or disconnect.
3. Replace simulated Whisper requests with the live transcription API. Send audio in the supported format, bound request time, and exercise provider errors and silence handling. Use the existing HTTP agent path with an actual OpenClaw endpoint and verify that follow-up turns stay in the intended session.
4. Replace the default ElevenLabs stub and audio encoding mock. Convert the provider response to playable audio and subscribe a Discord audio player to the guild connection. Suppress bot playback from capture so a reply cannot retrigger the pipeline.

**Acceptance.** A tester starts voice mode, speaks, hears the agent reply, asks a follow-up, and stops voice mode. Verify that silence produces no request, that a failed provider call leaves the session usable, and that leaving releases the voice connection and audio subscriptions. Record round-trip latency against the original sub-three-second target.

## 2. CI and regression coverage

Can proceed alongside the pilot. The workflows now target supported Node versions, and the root test commands exclude compiled output. Restore passing lint and formatting checks and enforce the coverage and dependency audit gates. Add fixture-based coverage for audio conversion, a mocked transport test spanning the provider boundaries, and a reproducible test-guild smoke procedure. Recheck Dependabot PR #7 against green CI.

## 3. Staging deployment

Build a container that includes the source and build dependencies, emits a runnable entry point, and starts the app and its HTTP probes. Connect the release workflow to the staging environment and run health, readiness, metrics, and voice smoke checks against the deployed revision. Resolve the default health response on PR #6 before merging it. Verify that the previous image can be restored in under two minutes.

## 4. Observability and release validation

Populate metrics from real sessions and request timings. Add structured logs, error tracking, dashboards, and alert routing. Exercise 10 or more concurrent sessions, provider failures, reconnect and shutdown, and a rollback in staging. Finish the OpenClaw setup, configuration, troubleshooting, and operator guides. Run a small beta before production approval.

The [original implementation plan](../PLAN.md) documents the initial design, and the [deployment specification](../PHASE8_CICD_SPECIFICATIONS.md) records the production acceptance criteria.
