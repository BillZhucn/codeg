use std::sync::Arc;

use axum::{extract::Extension, Json};
use serde::Deserialize;

use crate::app_error::AppCommandError;
use crate::app_state::AppState;
use crate::commands::bounded_search::batch::{search_conversation_page_core, SearchPage, SearchResults};
use crate::commands::conversations as conv_commands;
use crate::models::*;

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ListAllConversationsParams {
    pub folder_ids: Option<Vec<i32>>,
    pub agent_type: Option<AgentType>,
    pub search: Option<String>,
    pub sort_by: Option<String>,
    pub status: Option<String>,
    pub include_children: Option<bool>,
}

pub async fn list_all_conversations(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<ListAllConversationsParams>,
) -> Result<Json<Vec<DbConversationSummary>>, AppCommandError> {
    Ok(Json(
        conv_commands::list_all_conversations_core(
            &state.db.conn,
            &state.emitter,
            &state.chat_channel_manager,
            conv_commands::ListAllConversationsOptions {
                folder_ids: params.folder_ids,
                agent_type: params.agent_type,
                search: params.search,
                sort_by: params.sort_by,
                status: params.status,
                include_children: params.include_children.unwrap_or(false),
            },
        )
        .await?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListConversationSummariesParams {
    pub conversation_ids: Vec<i32>,
}

pub async fn list_conversation_summaries(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<ListConversationSummariesParams>,
) -> Result<Json<Vec<DbConversationSummary>>, AppCommandError> {
    Ok(Json(
        conv_commands::list_conversation_summaries_core(&state.db.conn, &params.conversation_ids)
            .await?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListChildConversationsParams {
    pub parent_conversation_id: i32,
}

pub async fn list_child_conversations(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<ListChildConversationsParams>,
) -> Result<Json<Vec<DbConversationSummary>>, AppCommandError> {
    Ok(Json(
        conv_commands::list_child_conversations_core(&state.db.conn, params.parent_conversation_id)
            .await?,
    ))
}

#[derive(Deserialize)]
pub struct SearchPageParams {
    request: SearchPage,
}

pub async fn search_conversation_page(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<SearchPageParams>,
) -> Result<Json<SearchResults>, AppCommandError> {
    Ok(Json(search_conversation_page_core(&state.db.conn, params.request).await?))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchConversationContentsParams {
    pub query: String,
    pub folder_ids: Option<Vec<i32>>,
    pub agent_type: Option<AgentType>,
    pub include_children: Option<bool>,
    pub exclude_conversation_ids: Option<Vec<i32>>,
    pub limit: Option<usize>,
}

pub async fn search_conversation_contents(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<SearchConversationContentsParams>,
) -> Result<Json<crate::commands::bounded_search::ConversationContentSearchResult>, AppCommandError> {
    Ok(Json(
        crate::commands::bounded_search::search_conversation_contents_core(
            &state.db.conn,
            crate::commands::bounded_search::SearchConversationContentsOptions {
                query: params.query,
                folder_ids: params.folder_ids,
                agent_type: params.agent_type,
                include_children: params.include_children.unwrap_or(true),
                exclude_conversation_ids: params.exclude_conversation_ids.unwrap_or_default(),
                limit: params.limit,
            },
        )
        .await?,
    ))
}

pub async fn list_opened_tabs(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<OpenedTabsSnapshot>, AppCommandError> {
    Ok(Json(
        conv_commands::list_opened_tabs_core(&state.db.conn).await?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveOpenedTabsParams {
    pub items: Vec<OpenedTab>,
    pub expected_version: i64,
    pub origin: String,
}

pub async fn save_opened_tabs(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<SaveOpenedTabsParams>,
) -> Result<Json<SaveTabsOutcome>, AppCommandError> {
    Ok(Json(
        conv_commands::save_opened_tabs_core(
            &state.db.conn,
            &state.emitter,
            params.items,
            params.expected_version,
            params.origin,
        )
        .await?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListConversationsParams {
    pub agent_type: Option<AgentType>,
    pub search: Option<String>,
    pub sort_by: Option<String>,
    pub folder_path: Option<String>,
}

pub async fn list_conversations(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<ListConversationsParams>,
) -> Result<Json<Vec<ConversationSummary>>, AppCommandError> {
    let result = conv_commands::list_conversations_core(
        &state.db.conn,
        params.agent_type,
        params.search,
        params.sort_by,
        params.folder_path,
    )
    .await?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GetConversationParams {
    pub agent_type: AgentType,
    pub conversation_id: String,
}

pub async fn get_conversation(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<GetConversationParams>,
) -> Result<Json<ConversationDetail>, AppCommandError> {
    let result = conv_commands::get_conversation_core(
        &state.db.conn,
        params.agent_type,
        params.conversation_id,
    )
    .await?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GetAntigravitySwarmBoardParams {
    pub session_id: String,
    #[serde(default)]
    pub posts_limit: Option<usize>,
}

pub async fn get_antigravity_swarm_board(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<GetAntigravitySwarmBoardParams>,
) -> Result<Json<Option<crate::parsers::antigravity::AntigravitySwarmBoard>>, AppCommandError> {
    let result = conv_commands::get_antigravity_swarm_board_core(
        &state.db.conn,
        params.session_id,
        params.posts_limit,
    )
    .await?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GetAntigravityTeamworkBoardParams {
    pub session_id: String,
    #[serde(default)]
    pub include_docs: Option<bool>,
}

pub async fn get_antigravity_teamwork_board(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<GetAntigravityTeamworkBoardParams>,
) -> Result<Json<Option<crate::parsers::antigravity::AntigravityTeamworkBoard>>, AppCommandError> {
    let result = conv_commands::get_antigravity_teamwork_board_core(
        &state.db.conn,
        params.session_id,
        params.include_docs,
    )
    .await?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GetFolderConversationParams {
    pub conversation_id: i32,
    /// Optional turn-window selectors (mutually exclusive). Absent = legacy
    /// full response.
    #[serde(default)]
    pub tail_turns: Option<usize>,
    #[serde(default)]
    pub from_index: Option<usize>,
    #[serde(default)]
    pub compact_tools: Option<bool>,
    /// Leave out what the agent said (the transcript has it).
    #[serde(default)]
    pub without_replies: bool,
}

pub async fn get_folder_conversation(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<GetFolderConversationParams>,
) -> Result<Json<conv_commands::WindowResponse<DbConversationDetail>>, AppCommandError> {
    let db = &state.db;
    let window = conv_commands::resolve_turn_window_req(params.tail_turns, params.from_index)?;
    let result = conv_commands::get_folder_conversation_with_live_core(
        &db.conn,
        &state.connection_manager,
        &state.chat_channel_manager,
        &state.emitter,
        params.conversation_id,
        window,
        params.without_replies,
    )
    .await?;
    Ok(Json(conv_commands::WindowResponse::detail(
        result,
        params.compact_tools,
    )))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GetFolderConversationTurnsParams {
    pub conversation_id: i32,
    pub before_index: usize,
    pub limit: usize,
    #[serde(default)]
    pub compact_tools: Option<bool>,
}

pub async fn get_folder_conversation_turns(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<GetFolderConversationTurnsParams>,
) -> Result<Json<conv_commands::WindowResponse<ConversationTurnsPage>>, AppCommandError> {
    let result = conv_commands::get_folder_conversation_turns_core(
        &state.db.conn,
        params.conversation_id,
        params.before_index,
        params.limit,
    )
    .await?;
    Ok(Json(conv_commands::WindowResponse::page(
        result,
        params.compact_tools,
    )))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GetFolderConversationOutlineParams {
    pub conversation_id: i32,
    pub before_index: usize,
}

pub async fn get_folder_conversation_outline(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<GetFolderConversationOutlineParams>,
) -> Result<Json<ConversationOutline>, AppCommandError> {
    let result = conv_commands::get_folder_conversation_outline_core(
        &state.db.conn,
        params.conversation_id,
        params.before_index,
    )
    .await?;
    Ok(Json(result))
}

pub async fn list_folders(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<Vec<FolderInfo>>, AppCommandError> {
    let result = conv_commands::list_folders_core(&state.db.conn).await?;
    Ok(Json(result))
}

pub async fn get_stats(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<AgentStats>, AppCommandError> {
    let result = conv_commands::get_stats_core(&state.db.conn).await?;
    Ok(Json(result))
}

pub async fn get_sidebar_data(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<SidebarData>, AppCommandError> {
    let result = conv_commands::get_sidebar_data_core(&state.db.conn).await?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportLocalConversationsParams {
    pub folder_id: i32,
}

pub async fn import_local_conversations(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<ImportLocalConversationsParams>,
) -> Result<Json<ImportResult>, AppCommandError> {
    Ok(Json(
        conv_commands::import_local_conversations_core(
            &state.db.conn,
            &state.emitter,
            &state.chat_channel_manager,
            params.folder_id,
        )
        .await?,
    ))
}

pub async fn scan_importable_sessions(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<ScanResult>, AppCommandError> {
    Ok(Json(
        conv_commands::scan_importable_sessions_core(
            &state.db.conn,
            &state.emitter,
            &state.chat_channel_manager,
        )
        .await?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportSelectedSessionsParams {
    pub selections: Vec<SelectedSessionKey>,
}

pub async fn import_selected_sessions(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<ImportSelectedSessionsParams>,
) -> Result<Json<ImportSelectedResult>, AppCommandError> {
    Ok(Json(
        conv_commands::import_selected_sessions_core(
            &state.db.conn,
            &state.emitter,
            params.selections,
        )
        .await?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateConversationParams {
    pub folder_id: i32,
    pub agent_type: AgentType,
    pub title: Option<String>,
    /// The source the user picked, if they did; else the conversation begins
    /// on the one of the connection its first message goes out on.
    #[serde(default)]
    pub agent_instance: Option<codeg_protocol::agent::AgentInstanceId>,
}

pub async fn create_conversation(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<CreateConversationParams>,
) -> Result<Json<i32>, AppCommandError> {
    let db = &state.db;
    let result = conv_commands::create_conversation_core_on(
        &db.conn,
        params.folder_id,
        params.agent_type,
        params.agent_instance.as_ref(),
        params.title,
        None,
    )
    .await?;
    conv_commands::begins_by_hand(&db.conn, result, params.agent_instance.as_ref()).await?;
    conv_commands::emit_conversation_upsert(&state.emitter, &db.conn, result).await;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateAskConversationParams {
    pub parent_conversation_id: i32,
    pub folder_id: i32,
    pub agent_type: AgentType,
    pub title: Option<String>,
    /// The source the user picked, if they did; else the conversation begins
    /// on the one of the connection its first message goes out on.
    #[serde(default)]
    pub agent_instance: Option<codeg_protocol::agent::AgentInstanceId>,
}

pub async fn create_ask_conversation(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<CreateAskConversationParams>,
) -> Result<Json<conv_commands::AskConversationCreated>, AppCommandError> {
    let created = conv_commands::create_ask_conversation_core(
        &state.emitter,
        &state.db.conn,
        params.parent_conversation_id,
        params.folder_id,
        params.agent_type,
        params.agent_instance.as_ref(),
        params.title,
    )
    .await?;
    Ok(Json(created))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListAskConversationsParams {
    pub parent_conversation_id: i32,
}

pub async fn list_ask_conversations(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<ListAskConversationsParams>,
) -> Result<Json<Vec<DbConversationSummary>>, AppCommandError> {
    let rows =
        conv_commands::list_ask_conversations_core(&state.db.conn, params.parent_conversation_id)
            .await?;
    Ok(Json(rows))
}

pub async fn list_check_conversations(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<ListAskConversationsParams>,
) -> Result<Json<Vec<DbConversationSummary>>, AppCommandError> {
    let rows =
        conv_commands::list_check_conversations_core(&state.db.conn, params.parent_conversation_id)
            .await?;
    Ok(Json(rows))
}

pub async fn list_delegated_conversations(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<ListAskConversationsParams>,
) -> Result<Json<Vec<DbConversationSummary>>, AppCommandError> {
    let rows = conv_commands::list_delegated_conversations_core(
        &state.db.conn,
        params.parent_conversation_id,
    )
    .await?;
    Ok(Json(rows))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetachAskConversationParams {
    pub conversation_id: i32,
}

pub async fn detach_ask_conversation(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<DetachAskConversationParams>,
) -> Result<Json<()>, AppCommandError> {
    conv_commands::detach_ask_conversation_core(
        &state.emitter,
        &state.db.conn,
        params.conversation_id,
    )
    .await?;
    Ok(Json(()))
}

pub async fn detach_delegated_conversation(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<DetachAskConversationParams>,
) -> Result<Json<()>, AppCommandError> {
    conv_commands::detach_delegated_conversation_core(
        &state.emitter,
        &state.db.conn,
        Some(state.delegation_broker.as_ref()),
        params.conversation_id,
    )
    .await?;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachAskConversationParams {
    pub conversation_id: i32,
    pub parent_conversation_id: i32,
}

pub async fn attach_ask_conversation(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AttachAskConversationParams>,
) -> Result<Json<Option<i32>>, AppCommandError> {
    let parent_id = conv_commands::attach_ask_conversation_core(
        &state.emitter,
        &state.db.conn,
        params.conversation_id,
        params.parent_conversation_id,
    )
    .await?;
    Ok(Json(parent_id))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateChatConversationParams {
    pub agent_type: AgentType,
    pub title: Option<String>,
    /// Reuse an eagerly-created scratch dir (from `create_chat_dir`) instead of
    /// minting a new one, so the ACP cwd stays put across the first send.
    pub existing_dir: Option<String>,
    /// The source the user picked, if they did; else the conversation begins
    /// on the one of the connection its first message goes out on.
    #[serde(default)]
    pub agent_instance: Option<codeg_protocol::agent::AgentInstanceId>,
}

pub async fn create_chat_conversation(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<CreateChatConversationParams>,
) -> Result<Json<conv_commands::CreateChatConversationResult>, AppCommandError> {
    let result = conv_commands::create_chat_conversation_and_broadcast_core(
        &state.emitter,
        &state.db.conn,
        &state.data_dir,
        params.agent_type,
        params.agent_instance.as_ref(),
        params.title,
        params.existing_dir.as_deref(),
    )
    .await?;
    Ok(Json(result))
}

/// Eagerly create a chat-mode scratch directory (no DB rows) and return its
/// path. Web twin of the `create_chat_dir` Tauri command — lets the browser
/// client connect ACP at a real cwd the instant "no-folder mode" is selected.
pub async fn create_chat_dir(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<conv_commands::CreateChatDirResult>, AppCommandError> {
    let path = conv_commands::create_chat_dir_core(&state.data_dir)?;
    Ok(Json(conv_commands::CreateChatDirResult { path }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateConversationStatusParams {
    pub conversation_id: i32,
    pub status: String,
}

pub async fn update_conversation_status(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<UpdateConversationStatusParams>,
) -> Result<Json<()>, AppCommandError> {
    conv_commands::update_conversation_status_core(
        &state.db.conn,
        params.conversation_id,
        params.status,
    )
    .await?;
    conv_commands::emit_conversation_upsert(&state.emitter, &state.db.conn, params.conversation_id)
        .await;
    conv_commands::emit_ancestor_sidebar_upserts(
        &state.emitter,
        &state.db.conn,
        params.conversation_id,
    )
    .await;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateConversationTitleParams {
    pub conversation_id: i32,
    pub title: String,
}

pub async fn update_conversation_title(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<UpdateConversationTitleParams>,
) -> Result<Json<()>, AppCommandError> {
    conv_commands::update_conversation_title_core(
        &state.db.conn,
        params.conversation_id,
        params.title.clone(),
    )
    .await?;
    state
        .connection_manager
        .rename_live_session(params.conversation_id, &params.title)
        .await;
    conv_commands::emit_conversation_upsert(&state.emitter, &state.db.conn, params.conversation_id)
        .await;
    conv_commands::emit_ancestor_sidebar_upserts(
        &state.emitter,
        &state.db.conn,
        params.conversation_id,
    )
    .await;
    conv_commands::sync_conversation_title_to_channels_core(
        &state.db.conn,
        &state.chat_channel_manager,
        params.conversation_id,
    )
    .await;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateConversationPinnedParams {
    pub conversation_id: i32,
    pub pinned: bool,
}

pub async fn update_conversation_pinned(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<UpdateConversationPinnedParams>,
) -> Result<Json<()>, AppCommandError> {
    conv_commands::update_conversation_pinned_core(
        &state.db.conn,
        params.conversation_id,
        params.pinned,
    )
    .await?;
    conv_commands::emit_conversation_upsert(&state.emitter, &state.db.conn, params.conversation_id)
        .await;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarkConversationReadParams {
    pub conversation_id: i32,
    pub seen_turn_ended_at: i64,
}

pub async fn mark_conversation_read(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<MarkConversationReadParams>,
) -> Result<Json<()>, AppCommandError> {
    conv_commands::mark_conversation_read_core(
        &state.db.conn,
        &state.emitter,
        params.conversation_id,
        params.seen_turn_ended_at,
    )
    .await?;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteConversationParams {
    pub conversation_id: i32,
}

pub async fn delete_conversation(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<DeleteConversationParams>,
) -> Result<Json<()>, AppCommandError> {
    conv_commands::delete_conversation_with_cleanup_core(
        &state.emitter,
        &state.db.conn,
        &state.connection_manager,
        params.conversation_id,
    )
    .await?;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MoveConversationsParams {
    pub conversation_ids: Vec<i32>,
    pub target_folder_id: i32,
}

pub async fn move_conversations(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<MoveConversationsParams>,
) -> Result<Json<conv_commands::MoveConversationsResult>, AppCommandError> {
    let result = conv_commands::move_conversations_core(
        &state.emitter,
        &state.db.conn,
        &state.connection_manager,
        params.conversation_ids,
        params.target_folder_id,
    )
    .await?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewConversationHandoffParams {
    pub source_conversation_id: i32,
    pub budget_chars: Option<usize>,
}

pub async fn preview_conversation_handoff(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<PreviewConversationHandoffParams>,
) -> Result<Json<crate::commands::portable_handoff::PortableHandoffPreview>, AppCommandError> {
    let preview = crate::commands::portable_handoff::preview_conversation_handoff_core(
        &state.db.conn,
        &state.connection_manager,
        params.source_conversation_id,
        params.budget_chars,
    )
    .await?;
    Ok(Json(preview))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateConversationHandoffParams {
    pub input: crate::commands::portable_handoff::CreateConversationHandoffInput,
}

pub async fn create_conversation_handoff(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<CreateConversationHandoffParams>,
) -> Result<Json<crate::commands::portable_handoff::CreateConversationHandoffResult>, AppCommandError>
{
    let created = crate::commands::portable_handoff::create_conversation_handoff_core(
        &state.db.conn,
        &state.emitter,
        &state.connection_manager,
        &state.data_dir,
        params.input,
    )
    .await?;
    Ok(Json(created))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GetConversationHandoffsParams {
    pub conversation_id: i32,
}

pub async fn get_conversation_handoffs(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<GetConversationHandoffsParams>,
) -> Result<
    Json<crate::db::service::conversation_handoff_service::ConversationHandoffTrail>,
    AppCommandError,
> {
    let trail = crate::commands::portable_handoff::get_conversation_handoffs_core(
        &state.db.conn,
        params.conversation_id,
    )
    .await?;
    Ok(Json(trail))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewWorktreeCheckpointRestoreParams {
    pub input: crate::commands::worktree_checkpoints::PreviewWorktreeCheckpointRestoreInput,
}

pub async fn preview_worktree_checkpoint_restore(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<PreviewWorktreeCheckpointRestoreParams>,
) -> Result<
    Json<crate::worktree_checkpoint::WorktreeCheckpointRestorePreview>,
    AppCommandError,
> {
    let preview =
        crate::commands::worktree_checkpoints::preview_worktree_checkpoint_restore_core(
            &state.db.conn,
            &state.connection_manager,
            params.input,
        )
        .await?;
    Ok(Json(preview))
}
