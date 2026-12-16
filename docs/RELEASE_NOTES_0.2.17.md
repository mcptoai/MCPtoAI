# MCPtoAI 0.2.17

MCPtoAI 0.2.17 adds the local AI browser Developer Preview and hardens Desktop–Device Agent upgrade handling on macOS and Windows.

Release source: `f20565b4ed27e09c319d48e1386a889c605b07ce`.

## Local AI Browser — Developer Preview

- Browser tools are exposed to the model only when a local Desktop browser adapter is present and the local browser-model permission gate is enabled. The Desktop JSONL path installs that local adapter for the active browser turn and removes it afterwards.
  **Evidence:** `device-agent/mcptoai_agent/agent.py:190-199`; `device-agent/mcptoai_agent/__main__.py:497-511`, `529-531`.

- The dedicated browser profile is launched through MCPtoAI's authenticated loopback egress proxy. Browser destinations are DNS-resolved and rejected when they resolve outside the allowed public-IP policy; the browser context is launched with the proxy configuration and proxy enforcement probe.
  **Evidence:** `desktop/src/browser-egress-proxy.js:11-32`, `40-59`; `desktop/src/browser-local-bridge.js:472-492`.

- WebRTC is constrained in the dedicated profile with `disable_non_proxied_udp`, non-proxied UDP disabled, and an additional in-page WebRTC guard.
  **Evidence:** `desktop/src/browser-webrtc-policy.js:2-8`, `32-53`; `desktop/src/browser-local-bridge.js:475-484`.

- Password, payment, OTP/PIN/security and similar sensitive fields are marked or rejected by the browser DOM/semantic layer before semantic interaction.
  **Evidence:** `desktop/src/browser-dom-extractor.js:79-87`; `desktop/src/browser-semantic-executor.js:22-30`.

## Browser privacy boundary

- While browser-derived context is active, non-browser tools are blocked fail-closed before dispatch.
  **Evidence:** `device-agent/mcptoai_agent/browser_context.py:46-59`; `device-agent/mcptoai_agent/agent.py:600-605`.

- Browser-derived turns are marked `ephemeral:true` and `persist:false` while browser context is active or the turn has become browser-derived.
  **Evidence:** `device-agent/mcptoai_agent/agent.py:831-838`.

- Browser tool arguments are hidden from general event/approval/activity projections while browser context is active.
  **Evidence:** `device-agent/mcptoai_agent/browser_context.py:61-72`.

## Web access is not included in 0.2.17

Browser tools require the local Desktop adapter. Relay/Web or other sessions without that adapter are rejected as unavailable before browser dispatch. MCPtoAI Web browser access, DevTools, live browser streaming, remote Web takeover and secure credential relay are not part of 0.2.17.

**Evidence:** `device-agent/mcptoai_agent/browser_context.py:34-37`; `device-agent/mcptoai_agent/agent.py:568-577`; `device-agent/mcptoai_agent/__main__.py:497-511`.

## Windows upgrade reliability

- Windows upgrade status compares bundled and installed Agent versions, refuses downgrade behavior, and also checks installed payload integrity when versions match.
  **Evidence:** `desktop/src/agent-install-windows.js:135-152`.

- The Windows installation path suspends/stops the existing Agent tasks, keeps a recovery backup while replacing the Agent directory, validates both Agent executables and installed integrity, and restores the previous installation on failure.
  **Evidence:** `desktop/src/agent-install-windows.js:154-185`.

## macOS upgrade reliability

The macOS Agent status/upgrade path compares the bundled and installed versions, checks bundled Agent integrity, and runs replacement only when a legacy Agent or integrity mismatch requires it.

**Evidence:** `desktop/src/agent-install.js:105-114`.

## Release scope

Desktop and bundled Device Agent are version `0.2.17`. Linux Agent releases remain independently versioned.

No Web browser control, DevTools access, live browser streaming or secure Web credential transfer is included in this release.
