//! Inspect the default Claude Code instance using the same program locator
//! as native sessions. Keep Codeg-managed runtimes on the readiness updater.
use super::*;
use codeg_protocol::agent::AgentInstanceId;
use crate::acp::claude_local_cli::ClaudeUpdateTarget;
use crate::runtime_store::Cli;

#[codeg_macros::boxed_async]
pub async fn acp_inspect_claude_local_cli_core(
    check_latest: bool,
    db: &AppDatabase,
) -> Result<crate::acp::claude_local_cli::ClaudeLocalCliStatus, AcpError> {
    use crate::acp::claude_local_cli::{
        self, ClaudeLocalCliSource, ClaudeLocalCliStatus,
    };


    let instance = AgentInstanceId::default_for(AgentType::ClaudeCode);
    let settings = crate::readiness::load_binary_settings(&db.conn, &instance).await;
    let configured_path = settings.explicit_path.clone();
    let config_origin = if configured_path.is_some() {
        claude_local_cli::ClaudeLocalCliConfigOrigin::Program
    } else {
        claude_local_cli::ClaudeLocalCliConfigOrigin::None
    };
    let clis = crate::drivers::runtime::for_kind(AgentType::ClaudeCode)
        .ok_or_else(|| AcpError::protocol("The native Claude runtime is not ready"))?;
    let detection = clis.detect(&instance, &settings).await?;
    let located = detection.inspectable().ok_or_else(|| {
        AcpError::protocol("No local Claude Code CLI executable was found")
    })?;
    let managed = located.is_managed()
        || clis.in_managed_store(&located.path)
        || clis.in_managed_store(&located.program);
    let source = if configured_path.is_some() {
        Some(ClaudeLocalCliSource::Configured)
    } else {
        Some(ClaudeLocalCliSource::Detected)
    };
    let detected_path = configured_path.is_none().then(|| located.path.clone());
    let installed_version = Some(located.version.clone());
    let latest_version = if check_latest && !managed {
        claude_local_cli::fetch_latest_claude_cli_version().await
    } else {
        None
    };
    let (update_available, meets_min_version) =
        claude_local_cli::evaluate_versions(installed_version.as_deref(), latest_version.as_deref());
    let update_target = claude_local_cli::update_target(located, managed);
    let install_kind = update_target.as_ref().map(|target| target.install_kind);

    Ok(ClaudeLocalCliStatus {
        detected_path: detected_path.map(|p| p.to_string_lossy().to_string()),
        configured_path,
        config_origin,
        // Readiness displays the launcher as found, including Windows shims.
        effective_path: Some(located.path.to_string_lossy().into_owned()),
        update_target,
        source,
        installed_version,
        latest_version,
        update_available,
        min_supported_version: Cli::Claude.floor_version().unwrap_or_default().to_owned(),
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

/// The caller can attest only to what was shown. All executable paths
/// and package prefixes must come from a fresh server-side detection.
fn confirmed_target<'a>(
    actual: Option<&'a ClaudeUpdateTarget>,
    expected: &ClaudeUpdateTarget,
) -> Result<&'a ClaudeUpdateTarget, AcpError> {
    actual.filter(|target| *target == expected).ok_or_else(|| {
        AcpError::protocol("Claude Code or its package owner changed. Check again before updating.")
    })
}

/// Update the user's local Claude Code CLI (native `claude update` or global
/// npm upgrade for npm-managed installs), streaming output on the shared
/// `app://agent-install` event stream.
#[codeg_macros::boxed_async]
pub async fn acp_update_claude_local_cli_core(
    task_id: String,
    expected: ClaudeUpdateTarget,
    db: &AppDatabase,
    emitter: &EventEmitter,
) -> Result<crate::acp::claude_local_cli::ClaudeLocalCliStatus, AcpError> {
    use crate::acp::claude_local_cli::{
        ClaudeLocalCliInstallKind, CLAUDE_CODE_NPM_PACKAGE,
    };

    emit_agent_install_event(emitter, &task_id, AgentInstallEventKind::Started, "");

    let result: Result<crate::acp::claude_local_cli::ClaudeLocalCliStatus, AcpError> = async {
        let status = acp_inspect_claude_local_cli_core(false, db).await?;
        if status.managed {
            return Err(AcpError::protocol("Use the managed runtime updater for this Claude installation"));
        }
        let target = confirmed_target(status.update_target.as_ref(), &expected)?;
        let npm_pkg_latest = format!("{CLAUDE_CODE_NPM_PACKAGE}@latest");
        let npm_registry_arg = format!("--registry={NPM_OFFICIAL_REGISTRY}");
        let cli_path = Path::new(&target.program);

        let (success, stderr) = if target.install_kind == ClaudeLocalCliInstallKind::Npm {
            let Some(npm_path) = resolve_command_on_path("npm") else {
                return Err(AcpError::protocol(
                    "npm was not found on PATH; cannot auto-update this npm Claude Code CLI installation.",
                ));
            };
            let prefix = target.npm_prefix.as_deref().ok_or_else(|| {
                AcpError::protocol("No matching global npm prefix for Claude Code")
            })?;
            let args = [
                "install",
                "-g",
                "--prefix",
                prefix,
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
    expected: ClaudeUpdateTarget,
    db: State<'_, AppDatabase>,
    app: tauri::AppHandle,
) -> Result<crate::acp::claude_local_cli::ClaudeLocalCliStatus, AcpError> {
    let emitter = EventEmitter::from_app(&app);
    acp_update_claude_local_cli_core(task_id, expected, &db, &emitter).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acp::claude_local_cli::ClaudeLocalCliInstallKind;

    #[test]
    fn a_new_program_prefix_or_version_requires_a_new_confirmation() {
        let expected = ClaudeUpdateTarget {
            path: "prefix/claude.cmd".into(),
            program: "prefix/claude.exe".into(),
            version: "2.1.270".into(),
            install_kind: ClaudeLocalCliInstallKind::Npm,
            npm_prefix: Some("prefix".into()),
        };
        assert!(confirmed_target(None, &expected).is_err());
        assert!(confirmed_target(Some(&expected), &expected).is_ok());
        for changed in [
            ClaudeUpdateTarget { path: "other/claude.cmd".into(), ..expected.clone() },
            ClaudeUpdateTarget { program: "other/claude.exe".into(), ..expected.clone() },
            ClaudeUpdateTarget { version: "2.1.355".into(), ..expected.clone() },
            ClaudeUpdateTarget { npm_prefix: Some("other".into()), ..expected.clone() },
            ClaudeUpdateTarget { install_kind: ClaudeLocalCliInstallKind::Native, ..expected.clone() },
        ] {
            assert!(confirmed_target(Some(&changed), &expected).is_err());
        }
    }
}
