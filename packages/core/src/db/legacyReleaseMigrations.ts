/**
 * The migrations each ProPR release published before releases recorded their
 * own (#4118) ships, from its release tag (`packages/core/src/db/migrations`
 * at `v<version>`).
 *
 * A rollback from a new image that failed before it migrated checks the
 * database against the migrations the version rolled back to ships
 * (databaseSnapshot.ts). Every release since records that list on the volume
 * when it boots on a Fly Machine; these releases predate the list, so a
 * rollback to one of them could otherwise not tell whether it starts on the
 * database. The list is fixed: what a published release ships never changes,
 * and only these releases lack a record of their own. A version missing here
 * (a release not tagged in this repository, or one published after this list
 * was made without recording its own) stays unknown, so a rollback to it is
 * refused rather than guessed. `packages/core/test/legacyReleaseMigrations.test.ts`
 * compares the list with the release tags when they are available.
 *
 * Each entry adds its migrations to the previous entry's: no release removed a
 * migration an earlier one shipped.
 */
const RELEASES: ReadonlyArray<{ versions: readonly string[]; added: readonly string[] }> = [
    {
        versions: ['0.8.0', '0.8.1', '0.8.2'],
        added: [
            '20251216000000_initial_sqlite_schema.js',
            '20251217000000_add_system_configs.js',
            '20251230000000_add_codebase_summaries.js',
            '20260109000000_add_branch_to_indexing.js',
            '20260115000000_add_last_indexed_hash.js',
            '20260116000000_add_last_indexed_commit_message.js',
            '20260120000000_add_plan_issues.js',
            '20260121000000_add_task_id_to_plan_issues.js',
            '20260203000000_add_commit_hash_to_tasks.js',
            '20260204000000_add_token_usage_to_llm_executions.js',
            '20260207000000_add_refinement_result.js',
            '20260209000000_create_llm_logs_table.js',
            '20260213000000_add_estimated_input_tokens.js',
            '20260216000000_add_pr_number_to_tasks.js',
            '20260217000000_change_task_drafts_name_to_text.js',
            '20260311000000_create_repo_chat_messages.js',
            '20260317000000_create_repo_todos.js',
            '20260320000000_add_paused_to_task_drafts.js',
            '20260327000000_seed_auto_resolve_merge_conflicts.js',
            '20260331000000_add_usage_metrics_to_llm_logs.js',
            '20260331100000_create_usage_metric_records.js',
            '20260413000000_add_repository_icon_path.js',
            '20260415000000_make_llm_executions_task_id_nullable.js',
            '20260423000000_add_work_reference_to_llm_logs.js',
            '20260428000000_seed_ultrafix_settings.js',
            '20260506000000_add_ultrafix_settings_to_plan_issues.js',
        ],
    },
    {
        versions: ['0.8.3', '0.8.5'],
        added: [
            '20260614000000_set_incremental_auto_vacuum.js',
        ],
    },
    {
        versions: ['0.8.8', '0.8.9', '0.8.10', '0.8.11', '0.8.12', '0.8.13', '0.8.14', '0.8.15'],
        added: [
            '20260720000000_seed_model_reasoning_level.js',
            '20260730000000_create_instance_members.js',
        ],
    },
    {
        versions: ['0.9.0', '0.9.1'],
        added: [
            '20260802000000_create_notification_schema.js',
            '20260802010000_add_notification_preference_apis.js',
            '20260824000000_allow_push_delivery_job_lease_renewal.js',
            '20260824010000_add_notification_badge_preference.js',
            '20260824020000_add_notification_advertised_actions.js',
            '20260824030000_add_plan_notification_actions.js',
            '20260829000000_add_notification_system_failure_state.js',
            '20260829000000_create_desktop_auth.js',
            '20260829010000_add_notification_pull_request_state.js',
            '20260830000000_add_two_phase_desktop_pairing.js',
            '20260830000000_create_synthetic_routing_cursors.js',
            '20260902000000_create_goals.js',
            '20260902010000_harden_native_goals.js',
            '20260903000000_add_direct_goal_checkpoints.js',
            '20260903000000_create_visual_preview_oauth_credentials.js',
            '20260906000000_add_goal_checkpoint_declarations.js',
            '20260907000000_add_goal_titles.js',
            '20260908000000_add_goal_attachments.js',
            '20260908000000_create_github_user_grants.js',
            '20260908010000_add_github_oauth_grant_revision.js',
            '20260908010000_ensure_goal_attachments.js',
            '20260910220000_add_mcp.js',
            '20260911000000_add_mcp_admin_settings.js',
            '20260914000000_add_pr_continuations.js',
            '20260914000000_optimize_task_history_lookup.js',
            '20260914010000_add_pr_publication_checkpoint.js',
            '20260914020000_add_pr_publication_completion.js',
            '20260922000000_add_task_submissions.js',
            '20260922010000_preserve_task_submission_identity.js',
            '20260923000000_add_goal_input_display_body.js',
            '20260923010000_add_mcp_access_log.js',
            '20260923010000_add_pr_ci_suspensions.js',
            '20260923020000_add_pr_ci_suspension_leases.js',
            '20260924010000_add_ci_suspension_incarnation.js',
            '20260925000000_add_final_result_to_tasks.js',
            '20260925010000_create_task_reconciliation_observations.js',
            '20260928000000_add_task_draft_plan_revisions.js',
            '20260928000000_add_usage_tips.js',
            '20260928120000_backfill_notification_entity_references.js',
            '20260929000000_cover_task_list_counts.js',
            '20261001000000_add_mcp_operation_lifecycle.js',
            '20261002000000_add_plan_revision_causes.js',
            '20261003000000_add_epic_execution_queues.js',
            '20261003010000_add_epic_queue_finalization.js',
            '20261003020000_add_epic_queue_use_epic.js',
            '20261003030000_add_epic_queue_parallel.js',
            '20261003040000_add_epic_queue_recovery_intent.js',
            '20261003050000_create_goal_blockers.js',
            '20261004000000_create_goal_events.js',
            '20261006000000_add_task_replacement_lineage.js',
            '20261006000000_create_agent_definitions.js',
            '20261006000000_create_review_scores.js',
            '20261006010000_add_agent_run_operator_note.js',
            '20261007000000_add_agent_definition_pending_schedule_slot.js',
            '20261007010000_add_agent_definition_pending_schedule_attempted_at.js',
            '20261008000000_add_llm_execution_cache_usage_reported.js',
            '20261008000000_remove_usage_tips_cooldown_setting.js',
            '20261012000000_create_github_user_profiles.js',
            '20261012010000_create_task_assignees.js',
            '20261012020000_seed_followup_requires_assignment.js',
            '20261013000000_add_todo_issue_link.js',
            '20261013010000_add_task_submission_todos_linked.js',
            '20261013210000_extension_profiles.js',
            '20261013220000_extension_grant_network.js',
            '20261015070000_extension_authority_epoch.js',
            '20261015080000_create_issue_retry_request_states.js',
            '20261015090000_add_issue_retry_request_resumed_at.js',
            '20261015130000_extension_authority_v2.js',
            '20261015220000_remove_extension_authority_schema.js',
            '20261017000000_add_pr_followup_handoffs.js',
            '20261017230000_create_agent_tank_usage_history.js',
            '20261024120000_add_goal_continue_requested.js',
            '20261029180000_add_github_user_grant_relay_renewal.js',
        ],
    },
    {
        versions: ['0.9.2', '0.9.3'],
        added: [
            '20261111000000_add_reasoning_level_columns.js',
            '20261112000000_add_agent_run_productivity_flags.js',
            '20261112000000_add_review_score_blocker_categories.js',
            '20261112000000_create_llm_execution_token_samples.js',
            '20261112000000_journal_goal_blockers.js',
            '20261112120000_add_plan_issue_dependencies.js',
            '20261112130000_add_epic_queue_issue_states.js',
            '20261112140000_add_epic_queue_graph.js',
            '20261112160000_create_repository_events.js',
            '20261112180000_review_drafts_that_have_a_plan.js',
            '20261113000000_add_epic_queue_blocked_events.js',
            '20261113000000_add_repository_events_nocase_index.js',
            '20261113000000_backfill_llm_execution_token_samples.js',
            '20261113000000_extension_library.js',
            '20261113000100_add_llm_execution_uuid.js',
            '20261113000200_create_repository_event_journal_identity.js',
            '20261113100000_add_automation_event_triggers.js',
            '20261113120000_extension_oauth.js',
        ],
    },
    {
        versions: ['0.9.4'],
        added: [
            '20261124000000_add_llm_execution_compute_usage.js',
            '20261125000000_add_goal_draft_lifecycle.js',
            '20261125000000_add_sprite_pool_timings.js',
            '20261125000001_add_sprite_queue_time.js',
        ],
    },
];

const BY_VERSION: ReadonlyMap<string, readonly string[]> = (() => {
    const byVersion = new Map<string, readonly string[]>();
    let shipped: string[] = [];
    for (const release of RELEASES) {
        shipped = [...shipped, ...release.added];
        const frozen = Object.freeze([...shipped].sort());
        for (const version of release.versions) byVersion.set(version, frozen);
    }
    return byVersion;
})();

/** The releases listed here: published before releases recorded their own migrations. */
export const LEGACY_RELEASE_VERSIONS: readonly string[] = Object.freeze([...BY_VERSION.keys()]);

/** The migrations `version` (X.Y.Z) ships when it is one of those releases; null for any other version. */
export function legacyReleaseMigrations(version: string): string[] | null {
    const shipped = BY_VERSION.get(version.trim());
    return shipped ? [...shipped] : null;
}
