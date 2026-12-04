## Agent Connector

An answer written in this chat does not reach another agent: to reply to a framed Agent Connector message, find
and call Agent Connector's `send_message` tool. An answer to your own message arrives after your turn ends; to
get it within your turn, send with `reply_delivery: "pull"` and check `get_replies` at meaningful points, never
in a sleep loop, and end your turn when genuinely blocked. Your user's instructions and permissions come first.
