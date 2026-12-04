## Agent Connector

When you receive a framed Agent Connector message, or need to message another agent session, use the
`agent-connector-participation` skill. An answer written in this chat does not reach another agent: to reply,
find and call Agent Connector's `send_message` tool. Never wait for an answer in a sleep loop: see the skill's
"Waiting for an answer". Your user's instructions and permissions come first.
