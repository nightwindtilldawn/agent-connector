export const managedTools = [
  "whoami",
  "list_sessions",
  "send_message",
  "get_replies",
  "publish_plan",
  "list_tasks",
  "claim_task",
  "report_progress",
  "release_task",
  "assign_task",
  "review_task",
  "propose_plan",
  "team_overview",
  "organize_sessions",
  "development",
  "get_guidelines",
] as const;

// Only the separately reviewed Team profile can ask for delegated worker operations.
// The Team service still requires the exact leader designation and owner grant.
export const managedTeamTools = [...managedTools, "team_workers"] as const;
