"""End-to-end test mode: stand-ins for every outside service.

Turned on with ``E2E_STANDINS=true`` and refused outside development and test
(see ``Settings.reject_auth_bypass_outside_dev``). When it is on:

- every outbound HTTP call is answered in this process by a stand-in (a scripted
  OpenAI-compatible model, Slack, Telegram, Meta, AgentMail, Resend, web push,
  OAuth providers and a small test website) and written to an outbox the tests read;
- any connection to a non-loopback address is refused, so nothing can reach a
  real provider even through a library that doesn't use httpx;
- the API records which routes answered successfully, for the coverage guard;
- ``/e2e/*`` lets the tests script the model and read the outbox.

None of it is imported unless the mode is on.
"""
