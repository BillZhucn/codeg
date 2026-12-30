//! Inspect the default Claude Code instance using the same program locator
//! as native sessions. Keep Codeg-managed runtimes on the readiness updater.
use super::*;
use codeg_protocol::agent::AgentInstanceId;

#[codeg_macros::boxed_async]
pub async fn acp_inspect_claude_local_cli_core(
    check_latest: bool,
    db: &AppDatabase,
) -> Result<crate::acp::claude_local_cli::ClaudeLocalCliStatus, AcpError> {
    use crate::acp::claude_local_cli::{
        self, ClaudeLocalCliSource, ClaudeLocalCliStatus, MIN_SUPPORTED_CLAUDE_CLI_VERSION,
    };


    let instance = AgentInstanceId::default_for(AgentType::ClaudeCode);
    let settings = crate::readiness::load_binary_settings(&db.conn, &instance).await;
    let configured_path = settings.explicit_path;
    let config_origin = if configured_path.is_some() {
        claude_local_cli::ClaudeLocalCliConfigOrigin::Program
    } else {
        claude_local_cli::ClaudeLocalCliConfigOrigin::None
    };
    let clis = crate::drivers::runtime::for_kind(AgentType::ClaudeCode)
        .ok_or_else(|| AcpError::protocol("The native Claude runtime is not ready"))?;
    let located = clis.locate(&instance).await?;
    let managed = located.managed || clis.in_managed_store(&located.program);
    let source = if configured_path.is_some() {
        Some(ClaudeLocalCliSource::Configured)
    } else {
        Some(ClaudeLocalCliSource::Detected)
    };
    let detected_path = configured_path.is_none().then(|| located.program.clone());
    let effective_path_buf = Some(located.program);
    let installed_version = Some(located.version);
    let latest_version = if check_latest && !managed {
        claude_local_cli::fetch_latest_claude_cli_version().await
    } else {
        None
    };
    let (update_available, meets_min_version) =
        claude_local_cli::evaluate_versions(installed_version.as_deref(), latest_version.as_deref());
    let install_kind = effective_path_buf
        .as_deref()
        .map(claude_local_cli::detect_install_kind_on_disk);

    Ok(ClaudeLocalCliStatus {
        detected_path: detected_path.map(|p| p.to_string_lossy().to_string()),
        configured_path,
        config_origin,
        effective_path: effective_path_buf.map(|p| p.to_string_lossy().to_string()),
        source,
        installed_version,
        latest_version,
        update_available,
        min_supported_version: MIN_SUPPORTED_CLAUDE_CLI_VERSION.to_string(),
        meets_min_version,
        install_kind,
        managed,
    })
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn acp_inspect_claude_local_cli(
    check_latest: Option<bool>,
    db: State<'_, AppDatabase>,
) -> Result<crate::acp::claude_local_cli::ClaudeLocalCliStatus, AcpError> {
    acp_inspect_claude_local_cli_core(check_latest.unwrap_or(true), &db).await
}

/// Update the user's local Claude Code CLI (native `claude update` or global
/// npm upgrade for npm-managed installs), streaming output on the shared
/// `app://agent-install` event stream.
#[codeg_macros::boxed_async]
pub async fn acp_update_claude_local_cli_core(
    task_id: String,
    db: &AppDatabase,
    emitter: &EventEmitter,
) -> Result<crate::acp::claude_local_cli::ClaudeLocalCliStatus, AcpError> {
    use crate::acp::claude_local_cli::{
        self, ClaudeLocalCliInstallKind, CLAUDE_CODE_NPM_PACKAGE,
    };

    emit_agent_install_event(emitter, &task_id, AgentInstallEventKind::Started, "");

    let result: Result<crate::acp::claude_local_cli::ClaudeLocalCliStatus, AcpError> = async {
        let status = acp_inspect_claude_local_cli_core(false, db).await?;
        if status.managed {
            return Err(AcpError::protocol("Use the managed runtime updater for this Claude installation"));
        }
        let Some(effective_path) = status.effective_path.as_deref() else {
            return Err(AcpError::protocol(
                "No local Claude Code CLI executable found to update.",
            ));
        };

        let npm_pkg_latest = format!("{CLAUDE_CODE_NPM_PACKAGE}@latest");
        let npm_registry_arg = format!("--registry={NPM_OFFICIAL_REGISTRY}");
        let cli_path = Path::new(effective_path);

        let (success, stderr) = if status.install_kind == Some(ClaudeLocalCliInstallKind::Npm) {
            let Some(npm_path) = resolve_command_on_path("npm") else {
                return Err(AcpError::protocol(
                    "npm was not found on PATH; cannot auto-update this npm Claude Code CLI installation.",
                ));
            };
            let Some(prefix) = claude_local_cli::infer_npm_global_prefix_on_disk(cli_path) else {
                return Err(AcpError::protocol(format!(
                    "Cannot auto-update npm Claude Code CLI at {}: its global npm prefix could not be determined (project-local or custom layout). Please update it with your package manager.",
                    cli_path.display()
                )));
            };
            let prefix_str = prefix.to_string_lossy().to_string();
            let args = [
                "install",
                "-g",
                "--prefix",
                prefix_str.as_str(),
                npm_pkg_latest.as_str(),
                npm_registry_arg.as_str(),
            ];
            emit_agent_install_event(
                emitter,
                &task_id,
                AgentInstallEventKind::Log,
                format!("$ {} {}", npm_path.display(), args.join(" ")),
            );
            run_streaming_command(&npm_path, &args, &task_id, emitter, SYSTEM_UPDATE_TIMEOUT)
                .await?
        } else {
            let args = ["update"];
            emit_agent_install_event(
                emitter,
                &task_id,
                AgentInstallEventKind::Log,
                format!("$ {} {}", cli_path.display(), args.join(" ")),
            );
            run_streaming_command(cli_path, &args, &task_id, emitter, SYSTEM_UPDATE_TIMEOUT).await?
        };

        if !success {
            let detail = stderr.trim();
            return Err(AcpError::protocol(if detail.is_empty() {
                "Claude Code CLI update failed".to_string()
            } else {
                format!("Claude Code CLI update failed: {detail}")
            }));
        }

        let refreshed = acp_inspect_claude_local_cli_core(true, db).await?;
        emit_acp_agents_updated(emitter, "claude_local_cli_updated", Some(AgentType::ClaudeCode));
        Ok(refreshed)
    }
    .await;

    match &result {
        Ok(refreshed) => emit_agent_install_event(
            emitter,
            &task_id,
            AgentInstallEventKind::Completed,
            match refreshed.installed_version.as_deref() {
                Some(version) => format!("Claude Code CLI {version}"),
                None => "Claude Code CLI".to_string(),
            },
        ),
        Err(err) => emit_agent_install_event(
            emitter,
            &task_id,
            AgentInstallEventKind::Failed,
            err.to_string(),
        ),
    }
    result
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn acp_update_claude_local_cli(
    task_id: String,
    db: State<'_, AppDatabase>,
    app: tauri::AppHandle,
) -> Result<crate::acp::claude_local_cli::ClaudeLocalCliStatus, AcpError> {
    let emitter = EventEmitter::from_app(&app);
    acp_update_claude_local_cli_core(task_id, &db, &emitter).await
}
