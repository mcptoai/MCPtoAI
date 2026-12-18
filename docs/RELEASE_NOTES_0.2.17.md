# MCPtoAI 0.2.17

MCPtoAI 0.2.17 adds the local AI browser Developer Preview and improves Desktop–Device Agent upgrade handling on macOS and Windows.

Release source: dc51ee5f85038798908a1958914c5bb506692a35.

## Local AI Browser — Developer Preview

- Browser tools are exposed only with a local Desktop adapter and the local browser-model permission enabled.
  **Evidence:** device-agent/mcptoai_agent/agent.py:155-163,190-199; device-agent/mcptoai_agent/__main__.py:500-511,529-531.

- The dedicated browser uses the authenticated loopback proxy. Destination resolution rejects non-public IP addresses, and the browser launch checks proxy enforcement.
  **Evidence:** desktop/src/browser-egress-proxy.js:16-32,70-75; desktop/src/browser-local-bridge.js:475-492.

- The dedicated profile disables non-proxied WebRTC UDP and adds an in-page WebRTC guard.
  **Evidence:** desktop/src/browser-webrtc-policy.js:8,48-53; desktop/src/browser-egress-proxy.js:11.

- The DOM extractor marks sensitive fields. Semantic interaction rejects fields matching sensitive metadata.
  **Evidence:** desktop/src/browser-dom-extractor.js:79-87; desktop/src/browser-semantic-executor.js:24-31.

## Browser privacy boundary

- While browser context is active, non-browser tools are blocked before dispatch.
  **Evidence:** device-agent/mcptoai_agent/browser_context.py:53-59; device-agent/mcptoai_agent/agent.py:638.

- Browser-derived turns are marked ephemeral and excluded from persistence. Browser tool arguments are hidden from general event projections.
  **Evidence:** device-agent/mcptoai_agent/agent.py:814-818,838-842; device-agent/mcptoai_agent/browser_context.py:61-72.

## Provider schema compatibility

- PR #200 fixes the G9 provider rejection by removing root composition from browser navigation and tab schemas. JSONL validation still enforces exactly one navigation destination and valid tab arguments.
  **Evidence:** device-agent/mcptoai_agent/browser_model_specs.py:11-22; device-agent/mcptoai_agent/browser_jsonl.py:75-88; device-agent/tests/test_browser_s1c_registration.py:57-75.

- Provider adapters validate tool schema roots and skip unsupported schemas with a warning. SIWC explicitly uses non-strict schemas for optional arguments.
  **Evidence:** device-agent/mcptoai_agent/providers/tool_schemas.py:6-24,45-55; device-agent/mcptoai_agent/providers/openai_provider.py:104-112; device-agent/mcptoai_agent/providers/anthropic_provider.py:88-95; device-agent/mcptoai_agent/providers/siwc_responses.py:56-63.

## Desktop navigation reliability

- Bare public domains in user messages receive current-turn HTTPS references. Query and fragment URLs are excluded.
  **Evidence:** desktop/src/browser-turn-refs.js:11-32; device-agent/mcptoai_agent/agent.py:434-444.
- Proxy egress blocks are recorded separately from navigation warnings, so background requests do not falsely report a navigation failure.
  **Evidence:** desktop/src/browser-local-bridge.js:477; desktop/src/main.js:274-277; desktop/src/browser-security-activity.js:15-24.

## Web access is not included in 0.2.17

Browser tools require the local Desktop adapter. Relay/Web or other sessions without that adapter are rejected before browser dispatch. MCPtoAI Web browser access, DevTools, live browser streaming, remote Web takeover and secure credential relay are not part of 0.2.17.

**Evidence:** device-agent/mcptoai_agent/agent.py:564-577,603-605; device-agent/mcptoai_agent/__main__.py:509-511.

## Windows upgrade reliability

- Windows upgrade status checks bundled and installed versions and payload integrity.
  **Evidence:** desktop/src/agent-install-windows.js:142-152.

- The Windows installation path stops existing tasks, keeps a recovery backup during replacement, verifies the Agent executables and integrity, and restores the previous installation on failure.
  **Evidence:** desktop/src/agent-install-windows.js:154-182.

## macOS upgrade reliability

- The macOS Agent status path checks bundled integrity and detects legacy installations requiring an upgrade.
  **Evidence:** desktop/src/agent-install.js:105-114.

## Release scope

Desktop and bundled Device Agent are version 0.2.17. Linux Agent releases remain independently versioned.

No Web browser control, DevTools access, live browser streaming or secure Web credential transfer is included in this release.
